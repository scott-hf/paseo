import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// An in-process fake of the sdk-runner HTTP API (sdk_runner/server.py): the routes the provider uses, an
// ephemeral port per instance, and a log of every request so a test can prove what was (not) called.

export interface FakeSession {
  session_id: string;
  live: boolean;
  status?: string;
  cwd?: string;
  work_id?: string;
  todo_id?: string;
  model?: string | null;
  updated_at?: string;
  records: Array<{ seq: number; py_type: string; raw: Record<string, unknown>; ts?: string }>;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
}

export class FakeRunner {
  readonly sessions = new Map<string, FakeSession>();
  readonly requests: FakeRequest[] = [];
  /** Forced reply for a route suffix, e.g. `{ steer: { status: 409, message: "not accepting" } }`. */
  readonly forced = new Map<string, { status: number; message: string }>();
  steerInjected = true;
  /** Pending permission requests, as `GET /approvals` returns them (sdk_runner/approvals.py). */
  readonly approvals: Array<{
    request_id: string;
    session_id: string;
    tool: string;
    input_excerpt: string;
    created: number;
    deny_at: number;
  }> = [];
  readonly decisions: Array<{ request_id: string; decision: string; message?: string }> = [];
  decideDown = false;
  readonly launches = new Map<string, string>();
  url = "";
  private server: Server | null = null;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () =>
        this.handle(req.method ?? "GET", req.url ?? "/", Buffer.concat(chunks).toString(), res),
      );
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
    this.server = null;
  }

  add(session: Partial<FakeSession> & { session_id: string }): FakeSession {
    // The runner's index statuses are starting, live, ended, error and orphaned (fleet_dashboard/sdk_host.py).
    const full: FakeSession = { live: true, records: [], status: "live", ...session };
    this.sessions.set(full.session_id, full);
    return full;
  }

  append(id: string, py_type: string, raw: Record<string, unknown>): number {
    const session = this.sessions.get(id)!;
    const seq = (session.records.at(-1)?.seq ?? 0) + 1;
    session.records.push({ seq, py_type, raw, ts: "2026-12-16T00:00:00Z" });
    return seq;
  }

  calls(method: string, suffix: string): FakeRequest[] {
    return this.requests.filter((r) => r.method === method && r.path.endsWith(suffix));
  }

  private row(s: FakeSession) {
    const { records: _records, ...row } = s;
    return row;
  }

  private handle(
    method: string,
    rawUrl: string,
    bodyText: string,
    res: import("node:http").ServerResponse,
  ) {
    const url = new URL(rawUrl, "http://fake");
    let body: any = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      body = {};
    }
    const request: FakeRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    };
    this.requests.push(request);
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const parts = url.pathname.split("/").filter(Boolean);
    const forced = this.forced.get(parts[2] ?? "");
    if (forced) return send(forced.status, { ok: false, message: forced.message });
    // The dashboard's item route (fleet_dashboard api_item_new): recorded so a test can prove Paseo never calls it (GS-0.36).
    if (method === "POST" && url.pathname === "/api/items/new") {
      return send(200, {
        ok: true,
        work_id: `WI-9${String(this.calls("POST", "/api/items/new").length).padStart(3, "0")}`,
      });
    }
    // The dashboard's one local-model decision (silence.is_local_model); the fake treats `qwen*` as local.
    if (method === "GET" && url.pathname === "/api/silence/local-model") {
      const model = url.searchParams.get("model") ?? "";
      return send(200, { ok: true, model, local: model.startsWith("qwen") });
    }
    // POST /sessions (sdk_runner/server.py _start): work_id (a local model needs none) and prompt required; a known launch_id is idempotent.
    if (method === "POST" && url.pathname === "/sessions") {
      // sdk_runner/server.py _start: no work_id only for a local model or an NO_ITEM_LAUNCHERS launcher (paseo)
      if (
        !body.work_id &&
        body.launcher !== "paseo" &&
        !String(body.model ?? "").startsWith("qwen")
      )
        return send(400, { ok: false, message: "work_id is required" });
      if (!String(body.prompt ?? "").trim())
        return send(400, { ok: false, message: "prompt is required" });
      const known = body.launch_id ? this.launches.get(body.launch_id) : undefined;
      if (known) return send(200, { ok: true, session_id: known, duplicate: true });
      const id = `run-${this.sessions.size + 1}`;
      this.add({
        session_id: id,
        status: "starting",
        live: false,
        cwd: body.cwd,
        work_id: body.work_id,
        model: body.model ?? null,
      });
      this.append(id, "UserMessage", { content: [{ text: body.prompt }] });
      if (body.launch_id) this.launches.set(body.launch_id, id);
      return send(200, { ok: true, session_id: id });
    }
    if (method === "GET" && url.pathname === "/sessions") {
      return send(200, { ok: true, sessions: [...this.sessions.values()].map((s) => this.row(s)) });
    }
    if (parts[0] === "approvals") {
      if (method === "GET") return send(200, { ok: true, pending: this.approvals });
      if (method === "POST" && parts[1]) {
        if (this.decideDown) return send(500, { ok: false, message: "runner broke" });
        const index = this.approvals.findIndex((a) => a.request_id === parts[1]);
        // the real runner: non-ok control is HTTP 409 (sdk_runner/server.py _result), here for an id already gone
        if (index < 0)
          return send(409, {
            ok: false,
            message: `no pending approval ${parts[1]} (answered, timed out or unknown)`,
          });
        const [row] = this.approvals.splice(index, 1);
        this.decisions.push({
          request_id: row!.request_id,
          decision: body.decision,
          message: body.message,
        });
        return send(200, { ok: true, request_id: row!.request_id, decision: body.decision });
      }
    }
    const session = parts[0] === "sessions" ? this.sessions.get(parts[1] ?? "") : undefined;
    if (parts[0] !== "sessions" || !session)
      return send(404, { ok: false, message: `unknown ${url.pathname}` });
    if (method === "GET" && parts.length === 2)
      return send(200, { ok: true, session: this.row(session) });
    if (method === "GET" && parts[2] === "transcript") {
      const since = Number(request.query.since_seq ?? 0);
      const records = session.records.filter((r) => r.seq > since);
      return send(200, { ok: true, records, max_seq: session.records.at(-1)?.seq ?? 0 });
    }
    if (method === "POST" && parts[2] === "steer") {
      if (!String(body.text ?? "").trim())
        return send(400, { ok: false, message: "text is required" });
      // a run that is still starting accepts a steer and queues it (sdk-runner-ts SessionTurns.steer)
      if (!session.live && session.status !== "starting")
        return send(409, { ok: false, message: "session not live" });
      return send(200, { ok: true, injected: session.live ? this.steerInjected : false });
    }
    if (method === "POST" && parts[2] === "model") {
      if (!session.live)
        return send(409, {
          ok: false,
          message: `no live in-process session ${session.session_id}`,
        });
      session.model = body.model ?? null;
      return send(200, { ok: true, model: session.model });
    }
    if (method === "POST" && parts[2] === "interrupt") {
      return session.live
        ? send(200, { ok: true })
        : send(409, { ok: false, message: "session not live" });
    }
    return send(404, { ok: false, message: "no such route" });
  }
}
