// HTTP client for the HF sdk-runner (hf-spooler sdk_runner/server.py), the fleet roster that says where the
// runners are, and the dashboard's item route a new run is tracked on. `start` (POST /sessions) is called only
// for a Paseo "new agent" (Scott, 2026-12-16): that run is Paseo's own, so Paseo is its first writer, never a
// second one; an imported run is still attach-only.

export type Fetch = typeof fetch;

export interface RunnerRef {
  machine: string;
  url: string;
}

/** `status` is the HTTP status, or 0 when the runner could not be reached. */
export class RunnerError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RunnerError";
  }
}

export interface TranscriptRecord {
  seq: number;
  ts?: string;
  py_type: string;
  raw?: Record<string, any>;
}

export interface SessionRow {
  session_id: string;
  status?: string;
  live?: boolean;
  cwd?: string;
  work_id?: string;
  todo_id?: string;
  model?: string | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export class RunnerClient {
  constructor(
    readonly ref: RunnerRef,
    private readonly fetchImpl: Fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.ref.url}${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new RunnerError(
        `runner ${this.ref.machine} unreachable: ${(error as Error).message ?? error}`,
        0,
      );
    }
    const parsed = await res.json().catch(() => ({}));
    const payload = parsed && typeof parsed === "object" ? (parsed as any) : {};
    if (!res.ok || payload.ok === false) {
      throw new RunnerError(
        String(payload.message ?? `HTTP ${res.status} from ${this.ref.machine}`),
        res.status,
      );
    }
    return payload;
  }

  async listSessions(): Promise<SessionRow[]> {
    const body = await this.call("GET", "/sessions");
    return Array.isArray(body.sessions) ? body.sessions : [];
  }

  /**
   * Start a run (`POST /sessions`). The runner needs `work_id` and `prompt`; `model` omitted = the runner's
   * default. `launch_id` makes a retry return the run it already started (runner launch-id idempotency).
   */
  async start(request: StartRequest): Promise<{ sessionId: string; duplicate: boolean }> {
    const body = await this.call("POST", "/sessions", {
      ...(request.workId ? { work_id: request.workId } : {}), // none: a local-model ad hoc chat (runner accepts it)
      prompt: request.prompt,
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.toolProfile ? { tool_profile: request.toolProfile } : {}),
      ...(request.launchId ? { launch_id: request.launchId } : {}),
    });
    const sessionId = String(body.session_id ?? "");
    if (!sessionId) throw new RunnerError(`runner ${this.ref.machine} started no session`, 502);
    return { sessionId, duplicate: Boolean(body.duplicate) };
  }

  async session(id: string): Promise<{ session: SessionRow }> {
    return this.call("GET", `/sessions/${encodeURIComponent(id)}`);
  }

  /** `limit=0` is the whole file; without it the runner returns a capped tail, not records from seq 0. */
  async transcript(
    id: string,
    sinceSeq: number,
  ): Promise<{ records: TranscriptRecord[]; maxSeq: number }> {
    const body = await this.call(
      "GET",
      `/sessions/${encodeURIComponent(id)}/transcript?since_seq=${sinceSeq}&limit=0`,
    );
    return {
      records: Array.isArray(body.records) ? body.records : [],
      maxSeq: Number(body.max_seq ?? sinceSeq),
    };
  }

  async steer(id: string, text: string): Promise<{ injected: boolean }> {
    const body = await this.call("POST", `/sessions/${encodeURIComponent(id)}/steer`, { text });
    return { injected: Boolean(body.injected) };
  }

  async interrupt(id: string): Promise<void> {
    await this.call("POST", `/sessions/${encodeURIComponent(id)}/interrupt`);
  }

  /** Switch the model of a live run (`ClaudeSDKClient.set_model`); `null` returns it to the runner default. */
  async setModel(id: string, model: string | null): Promise<void> {
    await this.call("POST", `/sessions/${encodeURIComponent(id)}/model`, { model });
  }

  /** The machine's pending tool-permission requests (all sessions of the runner; callers filter by session_id). */
  async approvals(): Promise<PendingApproval[]> {
    const body = await this.call("GET", "/approvals");
    return Array.isArray(body.pending)
      ? body.pending.filter((p: any) => p && typeof p.request_id === "string" && typeof p.session_id === "string")
      : [];
  }

  /**
   * Answer one pending request. `already` is the runner's 404 (answered, timed out or unknown) or 409: another
   * decider (the dashboard's ApprovalRelay) won the race, which is a normal outcome and never an error.
   */
  async decide(requestId: string, decision: "allow" | "deny", message?: string): Promise<"decided" | "already"> {
    try {
      await this.call("POST", `/approvals/${encodeURIComponent(requestId)}`, {
        decision,
        ...(message ? { message } : {}),
      });
      return "decided";
    } catch (error) {
      if (error instanceof RunnerError && (error.status === 404 || error.status === 409)) return "already";
      throw error;
    }
  }
}

export interface StartRequest {
  workId?: string;
  prompt: string;
  cwd?: string;
  model?: string;
  /** sdk-runner tool profile (hf-settings sdk_runner.tool_profiles); omitted = the runner decides. */
  toolProfile?: string;
  launchId?: string;
}

// ------------------------------------------------------------------------------------- ad hoc work item

/** The fleet dashboard (hub) the work item of a new run is created on; override with `HF_DASHBOARD_URL`. */
export const DEFAULT_DASHBOARD_URL = "http://192.168.12.201:8789"; // machine-ok: hub fallback, like resident_agent digest_toast
export const ITEM_TITLE_PREFIX = "Ad hoc (Paseo): ";
/** The tracker project of an item whose folder is no tracker project (framework repos); override `HF_ADHOC_PROJECT`. */
export const DEFAULT_ADHOC_PROJECT = "AutomationPortal";

export interface AdhocItemRequest {
  /** The user's first message: the item's brief. */
  prompt: string;
  /** The folder the run starts in, on the runner's machine. */
  cwd: string;
  machine: string;
}

/** Creates the tracked work item a new run needs (the runner refuses `POST /sessions` without a work_id). */
export interface ItemCreator {
  create(request: AdhocItemRequest): Promise<{ workId: string }>;
}

function folderName(cwd: string): string {
  return cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "git";
}

/**
 * The dashboard's one item-creation route, `POST /api/items/new` (the route the fleet connector's `item_new`
 * uses; hf-spooler fleet_dashboard/routes/design_tasks_docs.py `api_item_new`): no private tracker write. The
 * project is the folder's name resolved by the dashboard (`derive_workspace`), else the fallback project (a folder
 * the tracker's project select does not know, e.g. a framework repo); the folder itself is always the item's
 * workspace (`path_override`), and the first message is the item's summary.
 */
export class DashboardItems implements ItemCreator {
  constructor(
    private readonly baseUrl: string = DEFAULT_DASHBOARD_URL,
    private readonly fetchImpl: Fetch = fetch,
    private readonly timeoutMs = 30_000,
    private readonly fallbackProject: string = DEFAULT_ADHOC_PROJECT,
  ) {}

  async create(request: AdhocItemRequest): Promise<{ workId: string }> {
    const project = folderName(request.cwd);
    const first = await this.post(request, project);
    if (first.workId) return { workId: first.workId };
    // A folder that is no tracker project (a framework repo such as hf-spooler): the tracker's `project` select
    // refuses it, so the item goes on the fallback project with the folder still its workspace (`path_override`).
    if (this.fallbackProject && project.toLowerCase() !== this.fallbackProject.toLowerCase()
        && /not an option|not a known project/i.test(first.message)) {
      const second = await this.post(request, this.fallbackProject);
      if (second.workId) return { workId: second.workId };
      throw new Error(`work item not created: ${second.message}`);
    }
    throw new Error(`work item not created: ${first.message}`);
  }

  private async post(request: AdhocItemRequest, project: string): Promise<{ workId?: string; message: string }> {
    const firstLine = request.prompt.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "ad hoc run";
    const title = ITEM_TITLE_PREFIX + (firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/api/items/new`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title,
          project,
          derive_workspace: true,
          path_override: request.cwd,
          summary: request.prompt.slice(0, 8000),
          acceptance_criteria: [firstLine.slice(0, 300)],
          origin: "owner", // typed by the owner in Paseo
          created_from: "paseo",
          created_by_role: "paseo",
          created_by_machine: request.machine,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`dashboard ${this.baseUrl} unreachable: ${(error as Error).message ?? error}`);
    }
    const body: any = await res.json().catch(() => ({}));
    const workId = String(body?.work_id ?? "");
    if (!res.ok || body?.ok === false || !/^WI-\w+$/.test(workId)) {
      return { message: String(body?.message ?? `HTTP ${res.status}`) };
    }
    return { workId, message: "" };
  }
}

/** "Is this model a local one?": a run on a local model is an ad hoc chat and gets no work item (Scott 2026-12-17). */
export interface LocalModelCheck {
  isLocal(model: string | null | undefined): Promise<boolean>;
}

/**
 * The dashboard's one decision `silence.is_local_model` (`GET /api/silence/local-model`; the `llm.ollama` models plus
 * the `silence.local_models` prefixes): no private model list here (GS-0.28). A dashboard that cannot answer reads
 * "not local", so a Claude run keeps its tracked item.
 */
export class DashboardLocalModels implements LocalModelCheck {
  constructor(
    private readonly baseUrl: string = DEFAULT_DASHBOARD_URL,
    private readonly fetchImpl: Fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  async isLocal(model: string | null | undefined): Promise<boolean> {
    if (!model) return false;
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl.replace(/\/+$/, "")}/api/silence/local-model?model=${encodeURIComponent(model)}`,
        { signal: AbortSignal.timeout(this.timeoutMs) },
      );
      const body: any = await res.json().catch(() => ({}));
      return res.ok && body?.ok !== false && body?.local === true;
    } catch {
      return false;
    }
  }
}

/** One row of `GET /approvals`(sdk_runner/approvals.py ApprovalBroker.pending). Times are epoch seconds. */
export interface PendingApproval {
  request_id: string;
  session_id: string;
  tool?: string;
  input_excerpt?: string;
  created?: number;
  deny_at?: number;
}

// ---------------------------------------------------------------------------------------------- roster

export const DEFAULT_RUNNER_PORT = 8796;
const LOCAL_FALLBACK: RunnerRef = { machine: "local", url: `http://127.0.0.1:${DEFAULT_RUNNER_PORT}` };

export interface RosterOptions {
  /** `name=url,name=url` (or bare urls): an explicit runner list that skips the dashboard. */
  explicit?: string;
  /** The fleet dashboard (hub) base URL; its `/api/machines` is the machine roster. */
  dashboardUrl?: string;
  runnerPort?: number;
  fetchImpl?: Fetch;
  ttlMs?: number;
  now?: () => number;
}

export function rosterOptionsFromEnv(env: Record<string, string | undefined>): RosterOptions {
  const port = Number(env.HF_SDK_RUNNER_PORT);
  return {
    explicit: env.HF_SDK_RUNNER_URLS,
    dashboardUrl: env.HF_FLEET_DASHBOARD_URL,
    runnerPort: Number.isInteger(port) && port > 0 ? port : DEFAULT_RUNNER_PORT,
  };
}

export function parseExplicitRunners(text: string): RunnerRef[] {
  const out: RunnerRef[] = [];
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const eq = part.indexOf("=");
    const hasName = eq > 0 && !part.slice(0, eq).includes("/") && !part.slice(0, eq).includes(":");
    const url = (hasName ? part.slice(eq + 1) : part).replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ machine: hasName ? part.slice(0, eq) : new URL(url).hostname, url });
  }
  return out;
}

/** Where the runners are: explicit list, else the hub's machine roster, else the local runner. Cached. */
export class Roster {
  private cache: { at: number; refs: RunnerRef[] } | null = null;

  constructor(private readonly options: RosterOptions = {}) {}

  async runners(): Promise<RunnerRef[]> {
    const now = (this.options.now ?? Date.now)();
    const ttl = this.options.ttlMs ?? 60_000;
    if (this.cache && now - this.cache.at < ttl) return this.cache.refs;
    const refs = await this.load();
    this.cache = { at: now, refs };
    return refs;
  }

  private async load(): Promise<RunnerRef[]> {
    const { explicit, dashboardUrl } = this.options;
    if (explicit?.trim()) {
      const refs = parseExplicitRunners(explicit);
      if (refs.length > 0) return refs;
    }
    if (dashboardUrl?.trim()) {
      try {
        const res = await (this.options.fetchImpl ?? fetch)(
          `${dashboardUrl.replace(/\/+$/, "")}/api/machines`,
          { signal: AbortSignal.timeout(15_000) },
        );
        const body: any = await res.json();
        const port = this.options.runnerPort ?? DEFAULT_RUNNER_PORT;
        const seen = new Set<string>();
        const refs: RunnerRef[] = [];
        for (const row of Array.isArray(body?.rows) ? body.rows : []) {
          const host = String(row?.host ?? "").trim();
          const machine = String(row?.machine ?? host).trim();
          if (!host || seen.has(host)) continue;
          seen.add(host);
          refs.push({ machine, url: `http://${host}:${port}` });
        }
        if (refs.length > 0) return refs;
      } catch {
        // dashboard down: keep the last roster if there is one, else the local runner
        if (this.cache) return this.cache.refs;
      }
    }
    return [LOCAL_FALLBACK];
  }
}
