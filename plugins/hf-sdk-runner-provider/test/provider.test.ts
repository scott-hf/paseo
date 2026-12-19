import { setTimeout as delay } from "node:timers/promises";
import { homedir } from "node:os";
import { afterEach, expect, test } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import contribute from "../index.server.js";
import {
  KEEP_MODEL,
  type ProviderDeps,
  STARTING_GRACE_MS,
  createHfSdkRunnerProvider,
  isLive,
} from "../server/provider.js";
import { TranscriptMapper } from "../server/mapping.js";
import { Roster, namedWorkId, parseExplicitRunners } from "../server/runner.js";
import { FakeRunner } from "./fake-runner.js";

const runners: FakeRunner[] = [];
const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((c) => c.close()));
  await Promise.all(runners.splice(0).map((r) => r.stop()));
});

async function fakeRunner(): Promise<FakeRunner> {
  const runner = await new FakeRunner().start();
  runners.push(runner);
  return runner;
}

const CONFIG = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false } as const;
const text = (t: string) => ({ type: "text" as const, text: t });

async function harness(
  refs: Array<{ machine: string; url: string }>,
  dirExists?: (p: string) => boolean,
  extra: Partial<ProviderDeps> = {},
) {
  const roster = new Roster({ explicit: refs.map((r) => `${r.machine}=${r.url}`).join(",") });
  const provider = createHfSdkRunnerProvider({
    roster,
    pollMs: 15,
    restartGraceMs: () => 0,
    profiles: async () => ({ default: "bare", names: ["bare", "hf-core", "full"] }),
    ...(dirExists ? { dirExists } : {}),
    ...extra,
  });
  const connection = await provider.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const waitFor = async (
    predicate: (e: ProviderEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<ProviderEvent> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await delay(5);
    }
    throw new Error(`event not seen: ${JSON.stringify(events.map((e) => e.type))}`);
  };
  const send = (input: ProviderInput) => connection.send(input);
  return { connection, events, waitFor, send };
}

function seed(runner: FakeRunner, id = "sess-1", extra: Record<string, unknown> = {}) {
  runner.add({
    session_id: id,
    work_id: "WI-1",
    todo_id: "t1",
    cwd: "/repo",
    updated_at: "2026-12-16T00:00:00Z",
    ...extra,
  });
  runner.append(id, "UserMessage", { content: [{ text: "do the thing" }] });
  runner.append(id, "AssistantMessage", {
    content: [
      { thinking: "", signature: "x" },
      { text: "on it" },
      { id: "toolu_1", name: "Bash", input: { command: "ls" } },
    ],
  });
  runner.append(id, "UserMessage", {
    content: [{ tool_use_id: "toolu_1", content: "a.txt", is_error: false }],
  });
  runner.append(id, "TaskProgressMessage", { subtype: "task_progress" });
}

function openInput(
  id: string,
  runner: FakeRunner,
  machine = "m1",
  history: "replay" | "skip" = "replay",
): ProviderInput {
  return {
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: CONFIG,
    persistence: { version: 1, data: { runnerSessionId: id, runnerUrl: runner.url, machine } },
    history,
  };
}

test("lists live sessions merged across machines, finished ones after them, an unreachable runner absent", async () => {
  const a = await fakeRunner();
  const b = await fakeRunner();
  a.add({
    session_id: "live-a",
    live: true,
    work_id: "WI-1",
    updated_at: "2026-12-16T00:00:01Z",
    cwd: "/a",
  });
  a.add({
    session_id: "done-a",
    live: false,
    status: "ended",
    updated_at: "2026-12-16T00:00:09Z",
    cwd: "/a",
  });
  b.add({
    session_id: "live-b",
    live: true,
    work_id: "WI-2",
    updated_at: "2026-12-16T00:00:02Z",
    cwd: "/b",
  });
  const h = await harness([
    { machine: "alpha", url: a.url },
    { machine: "beta", url: b.url },
    { machine: "dead", url: "http://127.0.0.1:1" },
  ]);
  await h.send({ type: "sessions", requestId: "list-1" });
  const reply = (await h.waitFor((e) => e.type === "sessions")) as Extract<
    ProviderEvent,
    { type: "sessions" }
  >;
  const ids = reply.sessions.map((s) => (s.persistence.data as any).runnerSessionId);
  expect(ids).toEqual(["live-b", "live-a", "done-a"]);
  expect(reply.sessions[0]!.title).toContain("beta WI-2");
  expect(reply.sessions[0]!.persistence.data).toMatchObject({ machine: "beta", runnerUrl: b.url });
  expect(reply.sessions[2]!.description).toContain("ended");
});

test("a remote cwd missing on the daemon host is reported as the daemon home; remote machine and cwd stay visible", async () => {
  const runner = await fakeRunner();
  runner.add({ session_id: "lin-1", live: true, cwd: "/home/x/repo" });
  runner.add({ session_id: "win-1", live: true, cwd: "/exists-here" });
  const h = await harness([{ machine: "gn100", url: runner.url }], (p) => p === "/exists-here");
  await h.send({ type: "sessions", requestId: "list-1" });
  const reply = (await h.waitFor((e) => e.type === "sessions")) as Extract<
    ProviderEvent,
    { type: "sessions" }
  >;
  const lin = reply.sessions.find((s) => (s.persistence.data as any).runnerSessionId === "lin-1")!;
  const win = reply.sessions.find((s) => (s.persistence.data as any).runnerSessionId === "win-1")!;
  expect(lin.cwd).toBe(homedir());
  expect(lin.description).toContain("gn100:/home/x/repo");
  expect(lin.persistence.data).toMatchObject({ remoteCwd: "/home/x/repo" });
  expect(win.cwd).toBe("/exists-here");

  await h.send(openInput("lin-1", runner, "gn100", "skip"));
  const opened = (await h.waitFor((e) => e.type === "session.opened")) as Extract<
    ProviderEvent,
    { type: "session.opened" }
  >;
  expect(opened.cwd).toBe(homedir());
  expect(opened.description).toContain("gn100:/home/x/repo");
});

test("open replays the whole transcript as timeline items and follows new records", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  const items = h.events.filter((e) => e.type === "timeline.item").map((e) => (e as any).item);
  expect(items.map((i) => i.type)).toEqual([
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_call",
  ]);
  expect(items[0]).toMatchObject({ text: "do the thing" });
  // the running tool call is completed in place: same id, status completed, output attached
  expect(items[2]).toMatchObject({ id: "call-toolu_1", status: "running" });
  expect(items[3]).toMatchObject({
    id: "call-toolu_1",
    status: "completed",
    detail: { type: "shell", command: "ls", output: "a.txt" },
  });
  expect(runner.calls("GET", "/transcript")[0]!.query).toMatchObject({
    since_seq: "0",
    limit: "0",
  });

  const seq = runner.append("sess-1", "AssistantMessage", { content: [{ text: "all done" }] });
  runner.append("sess-1", "ResultMessage", {
    subtype: "success",
    num_turns: 2,
    total_cost_usd: 1.5,
    is_error: false,
  });
  await h.waitFor((e) => e.type === "timeline.item" && (e as any).item.text === "all done");
  const turn = await h.waitFor((e) => e.type === "session.turn" && e.state === "completed");
  expect((turn as any).metrics).toEqual([
    { label: "Turns", value: "2" },
    { label: "Cost", value: "$1.50" },
  ]);
  await delay(60);
  const later = runner.calls("GET", "/transcript").at(-1)!;
  expect(Number(later.query.since_seq)).toBeGreaterThanOrEqual(seq);
});

test("a steer goes to the runner: injected mid-turn, queued when idle, runner refusal reported", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  const prompt = (id: string) =>
    h.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: id,
        delivery: "auto",
        input: { type: "message", content: [text("go left")] },
      },
    });
  const result = (id: string) =>
    h.waitFor((e) => e.type === "session.prompt_result" && e.clientMessageId === id) as Promise<
      Extract<ProviderEvent, { type: "session.prompt_result" }>
    >;

  await prompt("m1"); // seeded transcript has no ResultMessage: a turn is active -> injected
  expect((await result("m1")).result).toMatchObject({ type: "steer" });
  expect(runner.calls("POST", "/steer")[0]!.body).toEqual({ text: "go left", mode: "queue" }); // never injected mid-turn

  runner.steerInjected = false;
  runner.append("sess-1", "ResultMessage", { subtype: "success", num_turns: 1, is_error: false });
  await h.waitFor((e) => e.type === "session.turn" && e.state === "completed");
  await prompt("m2");
  expect((await result("m2")).result).toMatchObject({ type: "turn", turnId: "turn-2" });

  runner.forced.set("steer", { status: 409, message: "session not accepting input" });
  await prompt("m3");
  const refused = await result("m3");
  expect(refused.result).toMatchObject({ type: "failed" });
  expect((refused.result as any).error.message).toContain("session not accepting input");
});

test("interrupt posts to the runner and a runner refusal fails the request", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  await h.send({ type: "session.interrupt", requestId: "int-1", sessionId: "paseo-1" });
  await h.waitFor((e) => e.type === "request.completed" && e.requestId === "int-1");
  expect(runner.calls("POST", "/interrupt")).toHaveLength(1);

  runner.forced.set("interrupt", { status: 409, message: "nothing running" });
  await h.send({ type: "session.interrupt", requestId: "int-2", sessionId: "paseo-1" });
  const failed = (await h.waitFor(
    (e) => e.type === "request.failed" && e.requestId === "int-2",
  )) as any;
  expect(failed.error.message).toContain("nothing running");
});

test("a finished session opens read-only: transcript shown, steer refused without calling the runner", async () => {
  const runner = await fakeRunner();
  seed(runner, "old-1", { live: false, status: "ended" });
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("old-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  await h.waitFor((e) => e.type === "session.notice" && e.notice.id === "run-ended");
  expect(h.events.some((e) => e.type === "timeline.item")).toBe(true);
  await h.send({
    type: "session.prompt",
    sessionId: "paseo-1",
    prompt: {
      clientMessageId: "x",
      delivery: "auto",
      input: { type: "message", content: [text("hi")] },
    },
  });
  const refused = (await h.waitFor((e) => e.type === "session.prompt_result")) as any;
  expect(refused.result.type).toBe("failed");
  expect(runner.calls("POST", "/steer")).toHaveLength(0);
  await h.send({ type: "session.interrupt", requestId: "int-1", sessionId: "paseo-1" });
  await h.waitFor((e) => e.type === "request.failed" && e.requestId === "int-1");
  expect(runner.calls("POST", "/interrupt")).toHaveLength(0);
});

test("a run that ends while followed turns read-only and cancels the active turn", async () => {
  const runner = await fakeRunner();
  const session = seed(runner) ?? runner.sessions.get("sess-1")!;
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  runner.sessions.get("sess-1")!.live = false;
  void session;
  await h.waitFor((e) => e.type === "session.notice" && e.notice.id === "run-ended", 4000);
  expect(h.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
});

const newAgent = (model?: string): ProviderInput => ({
  type: "session.open",
  requestId: "new-1",
  sessionId: "paseo-2",
  config: { ...CONFIG, cwd: "E:/git/hf-spooler", ...(model ? { model } : {}) },
  history: "skip",
});
const firstMessage = (t: string, id = "m-1"): ProviderInput => ({
  type: "session.prompt",
  sessionId: "paseo-2",
  prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [text(t)] } },
});

test("namedWorkId: only a first message that opens with a WI id names a work item", () => {
  expect(namedWorkId("wi-1234 fix the test")).toBe("WI-1234");
  expect(namedWorkId("  WI-99999: go")).toBe("WI-99999");
  expect(namedWorkId("fix the flaky test (see WI-1234)")).toBeUndefined();
  expect(namedWorkId("WI-12 too short")).toBeUndefined();
});

test("new agent: no work item is created (GS-0.36); the run starts as a paseo ad hoc chat with the picker's model and is followed", async () => {
  const runner = await fakeRunner();
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(newAgent("claude-sonnet-5-5"));
  await h.waitFor((e) => e.type === "session.ready" && e.sessionId === "paseo-2");
  expect(runner.calls("POST", "/sessions")).toHaveLength(0); // nothing starts before the first message
  await h.send(firstMessage("fix the flaky test\nmore detail"));
  const result = (await h.waitFor(
    (e) => e.type === "session.prompt_result" && e.sessionId === "paseo-2",
  )) as any;
  expect(result.result.type).toBe("turn");
  expect(runner.calls("POST", "/api/items/new")).toHaveLength(0);
  const [start] = runner.calls("POST", "/sessions");
  expect(start!.body).not.toHaveProperty("work_id");
  expect(start!.body).toMatchObject({
    launcher: "paseo",
    prompt: "fix the flaky test\nmore detail",
    model: "claude-sonnet-5-5",
    launch_id: "paseo-paseo-2",
  });
  const saved = (await h.waitFor((e) => e.type === "session.persistence")) as any;
  expect(saved.persistence.data).toMatchObject({
    runnerSessionId: "run-1",
    runnerUrl: runner.url,
    machine: "m1",
  });
  expect(saved.persistence.data).not.toHaveProperty("workId");
  // the run is followed: its reply reaches Paseo, the echoed first message does not
  runner.append("run-1", "AssistantMessage", { content: [{ text: "looking" }] });
  await h.waitFor(
    (e) =>
      e.type === "timeline.item" && e.sessionId === "paseo-2" && (e.item as any).text === "looking",
  );
  expect(h.events.some((e) => e.type === "timeline.item" && e.item.type === "user_message")).toBe(
    false,
  );
  // a second message steers the started run
  await h.send(firstMessage("also check CI", "m-2"));
  const steered = (await h.waitFor(
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "m-2",
  )) as any;
  // queued on the runner, but answered as a steer of the turn in flight: any other answer makes Paseo core interrupt
  // that turn and resend ("[Request interrupted by user]" + error_during_execution, 2026-12-18)
  expect(steered.result).toEqual({ type: "steer", turnId: "turn-1" });
  expect(runner.calls("POST", "/run-1/steer")[0]!.body).toEqual({
    text: "also check CI",
    mode: "queue",
  });
  // an image beside text is sent as a base64 image, and the provider advertises prompt.image
  await h.send({
    type: "session.prompt",
    sessionId: "paseo-2",
    prompt: {
      clientMessageId: "m-3",
      delivery: "auto",
      input: {
        type: "message",
        content: [text("what is this"), { type: "image", data: "AAAA", mimeType: "image/png" }],
      },
    },
  });
  await h.waitFor((e) => e.type === "session.prompt_result" && e.clientMessageId === "m-3");
  expect(runner.calls("POST", "/run-1/steer")[1]!.body).toEqual({
    text: "what is this",
    mode: "queue",
    images: [{ media_type: "image/png", data: "AAAA" }],
  });
  expect(runner.calls("POST", "/sessions")).toHaveLength(1);
});

test("new agent: a first message that names a work item starts the run on it, still creating none", async () => {
  const runner = await fakeRunner();
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(newAgent("claude-sonnet-5-5"));
  await h.waitFor((e) => e.type === "session.ready" && e.sessionId === "paseo-2");
  await h.send(firstMessage("WI-1234 continue the fix"));
  const saved = (await h.waitFor((e) => e.type === "session.persistence")) as any;
  expect(runner.calls("POST", "/api/items/new")).toHaveLength(0);
  const [start] = runner.calls("POST", "/sessions");
  expect(start!.body).toMatchObject({ work_id: "WI-1234" });
  expect(start!.body).not.toHaveProperty("launcher");
  expect(saved.persistence.data).toMatchObject({ workId: "WI-1234" });
});

test("new agent: the default picker entry starts the run on the runner's default model (no model sent)", async () => {
  const runner = await fakeRunner();
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(newAgent(KEEP_MODEL));
  await h.waitFor((e) => e.type === "session.ready" && e.sessionId === "paseo-2");
  await h.send(firstMessage("hello"));
  await h.waitFor((e) => e.type === "session.persistence");
  expect(runner.calls("POST", "/sessions")[0]!.body).not.toHaveProperty("model");
});

test("new agent: a model picked before the first message is the one the run starts with", async () => {
  const runner = await fakeRunner();
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(newAgent());
  await h.waitFor((e) => e.type === "session.ready" && e.sessionId === "paseo-2");
  await h.send({
    type: "session.configure",
    requestId: "cfg-1",
    sessionId: "paseo-2",
    changes: { model: "claude-opus-5-5" },
  });
  await h.waitFor((e) => e.type === "request.completed" && e.requestId === "cfg-1");
  expect(runner.calls("POST", "/model")).toHaveLength(0);
  await h.send(firstMessage("hello"));
  await h.waitFor((e) => e.type === "session.persistence");
  expect(runner.calls("POST", "/sessions")[0]!.body.model).toBe("claude-opus-5-5");
});

test("attach: an imported run is never started or stopped from Paseo", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  await h.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-1" });
  await h.waitFor((e) => e.type === "request.completed" && e.requestId === "close-1");
  expect(
    runner.requests.filter(
      (r) => r.method === "POST" && !/\/(steer|interrupt|model)$/.test(r.path),
    ),
  ).toEqual([]);
  expect(runner.calls("POST", "/stop")).toHaveLength(0);
});

test("a runner down inside the restart grace raises no notice and recovers silently", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }], undefined, {
    restartGraceMs: () => 60_000,
  });
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  runner.forced.set("transcript", { status: 500, message: "boom" });
  await delay(150);
  runner.forced.delete("transcript");
  await delay(100);
  expect(
    h.events.filter((e) => e.type === "session.notice" && e.notice.id === "runner-down"),
  ).toEqual([]);
});

test("a runner that goes down raises a notice, a transcript 404 stops following", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  runner.forced.set("transcript", { status: 0 + 500, message: "boom" });
  await h.waitFor(
    (e) =>
      e.type === "session.notice" &&
      e.notice.id === "runner-down" &&
      e.notice.severity === "warning",
  );
  runner.forced.set("transcript", { status: 404, message: "unknown session" });
  await h.waitFor((e) => e.type === "session.notice" && e.notice.id === "run-gone");
});

test("a subagent record is marked and the tool_result of an error fails its call", async () => {
  const runner = await fakeRunner();
  runner.add({ session_id: "sess-1", cwd: "/repo" });
  runner.append("sess-1", "AssistantMessage", {
    parent_tool_use_id: "toolu_p",
    content: [{ text: "child thinking" }, { id: "t9", name: "Read", input: { file_path: "/x" } }],
  });
  runner.append("sess-1", "UserMessage", {
    content: [{ tool_use_id: "t9", content: [{ text: "no such file" }], is_error: true }],
  });
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  const items = h.events.filter((e) => e.type === "timeline.item").map((e) => (e as any).item);
  expect(items[0].text).toBe("[subagent] child thinking");
  expect(items.at(-1)).toMatchObject({
    status: "failed",
    error: "no such file",
    detail: { type: "read", filePath: "/x" },
  });
});

test("roster: explicit list, dashboard /api/machines, cache, fallback to the local runner", async () => {
  expect(parseExplicitRunners("a=http://h1:8796, http://h2:8796/ junk")).toEqual([
    { machine: "a", url: "http://h1:8796" },
    { machine: "h2", url: "http://h2:8796" },
  ]);
  let hits = 0;
  const fetchImpl = (async (url: string) => {
    hits += 1;
    expect(url).toBe("http://hub:8789/api/machines");
    return new Response(
      JSON.stringify({
        rows: [
          { machine: "one", host: "10.0.0.1" },
          { machine: "dup", host: "10.0.0.1" },
          { machine: "two", host: "10.0.0.2" },
        ],
      }),
    );
  }) as unknown as typeof fetch;
  const roster = new Roster({ dashboardUrl: "http://hub:8789/", fetchImpl, runnerPort: 8796 });
  expect(await roster.runners()).toEqual([
    { machine: "one", url: "http://10.0.0.1:8796" },
    { machine: "two", url: "http://10.0.0.2:8796" },
  ]);
  await roster.runners();
  expect(hits).toBe(1);
  const down = new Roster({
    dashboardUrl: "http://hub:8789",
    fetchImpl: (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch,
  });
  expect(await down.runners()).toEqual([{ machine: "local", url: "http://127.0.0.1:8796" }]);
});

test("the plugin registers one provider", () => {
  const registered: string[] = [];
  contribute({ registerProvider: (reg: any) => void registered.push(reg.id) } as any);
  expect(registered).toEqual(["hf-sdk-runner"]);
});

test("a run that is still starting is not opened read-only", async () => {
  const runner = await fakeRunner();
  runner.add({ session_id: "new-1", live: false, status: "starting", cwd: "/repo" });
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("new-1", runner));
  const opened = (await h.waitFor((e) => e.type === "session.opened")) as any;
  expect(opened.description).toContain("live sdk run");
  await delay(60);
  expect(h.events.some((e) => e.type === "session.notice")).toBe(false);
});

test("only a young 'starting' row counts as live: a launch whose runner died before init is ended", async () => {
  const now = Date.parse("2026-12-16T00:30:00Z");
  const young = new Date(now - 30_000).toISOString();
  const stale = new Date(now - STARTING_GRACE_MS - 1).toISOString();
  expect(isLive({ session_id: "s", live: false, status: "starting", updated_at: young }, now)).toBe(
    true,
  );
  expect(isLive({ session_id: "s", live: false, status: "starting", updated_at: stale }, now)).toBe(
    false,
  );
  expect(isLive({ session_id: "s", live: false, status: "queued" }, now)).toBe(false);
  expect(isLive({ session_id: "s", live: true, status: "live", updated_at: stale }, now)).toBe(
    true,
  );

  const runner = await fakeRunner();
  runner.add({
    session_id: "dead-1",
    live: false,
    status: "starting",
    updated_at: "2026-01-01T00:00:00.000Z",
    cwd: "/repo",
  });
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("dead-1", runner));
  const opened = (await h.waitFor((e) => e.type === "session.opened")) as any;
  expect(opened.description).toContain("ended sdk run (read-only)");
});

test("the runner's echo of a steer sent from Paseo is not published a second time", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  await h.send({
    type: "session.prompt",
    sessionId: "paseo-1",
    prompt: {
      clientMessageId: "e1",
      delivery: "auto",
      input: { type: "message", content: [text("turn left")] },
    },
  });
  await h.waitFor((e) => e.type === "session.prompt_result");
  runner.append("sess-1", "UserMessage", { content: [{ text: "turn left" }] });
  runner.append("sess-1", "UserMessage", { content: [{ text: "typed in the terminal" }] });
  await h.waitFor(
    (e) => e.type === "timeline.item" && (e as any).item.text === "typed in the terminal",
  );
  const users = h.events
    .filter((e) => e.type === "timeline.item" && (e as any).item.type === "user_message")
    .map((e) => (e as any).item.text);
  expect(users).toEqual(["do the thing", "typed in the terminal"]);
});

function pendingApproval(runner: FakeRunner, id: string, session = "sess-1", tool = "Bash") {
  runner.approvals.push({
    request_id: id,
    session_id: session,
    tool,
    input_excerpt: '{"command":"rm -rf x"}',
    created: 1,
    deny_at: 1801,
  });
}
const permissionEvents = (
  events: ProviderEvent[],
  type: "session.permission" | "session.permission_resolved",
) => events.filter((e) => e.type === type);
const noFailures = (events: ProviderEvent[]) =>
  events.every(
    (e) =>
      e.type !== "session.notice" &&
      e.type !== "request.failed" &&
      e.type !== "session.runtime_failed",
  );

test("a pending runner approval of the followed run becomes a Paseo permission prompt; another run's is ignored", async () => {
  const runner = await fakeRunner();
  seed(runner);
  pendingApproval(runner, "req-1");
  pendingApproval(runner, "req-other", "other-session");
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  const shown = (await h.waitFor((e) => e.type === "session.permission")) as any;
  expect(shown.request).toMatchObject({
    id: "req-1",
    name: "Bash",
    kind: "tool",
    input: { command: "rm -rf x" },
    metadata: { machine: "m1", denyAt: 1801 },
  });
  pendingApproval(runner, "req-2", "sess-1", "Edit");
  await h.waitFor((e) => e.type === "session.permission" && e.request.id === "req-2");
  await delay(60);
  expect(permissionEvents(h.events, "session.permission").map((e: any) => e.request.id)).toEqual([
    "req-1",
    "req-2",
  ]);
});

test("answering in Paseo decides in the runner, closes the prompt once and never re-opens it", async () => {
  const runner = await fakeRunner();
  seed(runner);
  pendingApproval(runner, "req-1");
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.permission");
  await h.send({
    type: "session.permission",
    sessionId: "paseo-1",
    permissionId: "req-1",
    response: { behavior: "deny", message: "not that" },
  });
  await h.waitFor((e) => e.type === "session.permission_resolved" && e.permissionId === "req-1");
  expect(runner.decisions).toEqual([
    { request_id: "req-1", decision: "deny", message: "not that" },
  ]);
  await delay(80);
  expect(permissionEvents(h.events, "session.permission")).toHaveLength(1);
  expect(permissionEvents(h.events, "session.permission_resolved")).toHaveLength(1);
  expect(noFailures(h.events)).toBe(true);
});

test("the dashboard answering first closes the Paseo prompt with no error, and a late Paseo answer (409) is quiet", async () => {
  const runner = await fakeRunner();
  seed(runner);
  pendingApproval(runner, "req-1");
  pendingApproval(runner, "req-2");
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.permission" && e.request.id === "req-2");
  // the dashboard card decides req-1: it leaves the runner's pending list
  runner.approvals.splice(0, 1);
  await h.waitFor((e) => e.type === "session.permission_resolved" && e.permissionId === "req-1");
  // req-2 is decided by the dashboard just before the Paseo click arrives: the runner answers 409
  runner.approvals.splice(0, 1);
  await h.send({
    type: "session.permission",
    sessionId: "paseo-1",
    permissionId: "req-2",
    response: { behavior: "allow" },
  });
  await h.waitFor((e) => e.type === "session.permission_resolved" && e.permissionId === "req-2");
  expect(runner.calls("POST", "/approvals/req-2")).toHaveLength(1);
  expect(runner.decisions).toEqual([]);
  await delay(60);
  expect(permissionEvents(h.events, "session.permission_resolved")).toHaveLength(2);
  expect(noFailures(h.events)).toBe(true);
});

test("a decision the runner could not take keeps the prompt open with a warning; the run ending closes open prompts", async () => {
  const runner = await fakeRunner();
  seed(runner);
  pendingApproval(runner, "req-1");
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.permission");
  runner.decideDown = true;
  await h.send({
    type: "session.permission",
    sessionId: "paseo-1",
    permissionId: "req-1",
    response: { behavior: "allow" },
  });
  const warn = (await h.waitFor(
    (e) => e.type === "session.notice" && e.notice.id === "permission-req-1",
  )) as any;
  expect(warn.notice.severity).toBe("warning");
  expect(permissionEvents(h.events, "session.permission_resolved")).toHaveLength(0);
  runner.sessions.get("sess-1")!.live = false;
  await h.waitFor(
    (e) => e.type === "session.permission_resolved" && e.permissionId === "req-1",
    4000,
  );
});

test("the catalog lists the Claude models and a model change reaches the runner", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send({ type: "catalog", requestId: "cat-1" });
  const cat = (await h.waitFor((e) => e.type === "catalog")) as any;
  const ids = cat.catalog.models.map((m: any) => m.id);
  expect(ids).toEqual(
    expect.arrayContaining([
      "runner",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "sonnet",
    ]),
  );
  expect(cat.catalog.defaultModel).toBe("runner");

  await h.send(openInput("sess-1", runner));
  await h.waitFor((e) => e.type === "session.ready");
  await h.send({
    type: "session.configure",
    requestId: "cfg-1",
    sessionId: "paseo-1",
    changes: { model: "claude-opus-5-5" },
  });
  await h.waitFor((e) => e.type === "request.completed" && e.requestId === "cfg-1");
  expect(runner.calls("POST", "/model")[0]?.body).toEqual({ model: "claude-opus-5-5" });
  expect(runner.sessions.get("sess-1")!.model).toBe("claude-opus-5-5");
  const cfg = h.events.filter((e) => e.type === "session.config").at(-1) as any;
  expect(cfg.config.model).toBe("claude-opus-5-5");

  await h.send({
    type: "session.configure",
    requestId: "cfg-2",
    sessionId: "paseo-1",
    changes: { model: "runner" },
  });
  await h.waitFor((e) => e.type === "request.completed" && e.requestId === "cfg-2");
  expect(runner.calls("POST", "/model")).toHaveLength(1);

  runner.sessions.get("sess-1")!.live = false;
  await h.send({
    type: "session.configure",
    requestId: "cfg-3",
    sessionId: "paseo-1",
    changes: { model: "sonnet" },
  });
  await h.waitFor((e) => e.type === "request.failed" && e.requestId === "cfg-3");
});

test("the runner row's context numbers reach Paseo as session.usage (local-model context popover)", async () => {
  const runner = await fakeRunner();
  seed(runner);
  const session = runner.add({ session_id: "ctx-1", live: true, model: "qwen3-coder:30b" }) as any;
  session.context_tokens = 57136;
  session.context_max_tokens = 100000;
  session.last_usage = { input_tokens: 57136, cache_read_input_tokens: 0, output_tokens: 246 };
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send(openInput("ctx-1", runner));
  const usage = (await h.waitFor((e) => e.type === "session.usage")) as any;
  expect(usage.usage).toMatchObject({
    contextWindowUsedTokens: 57136,
    contextWindowMaxTokens: 100000,
    inputTokens: 57136,
    outputTokens: 246,
  });
});

test("transcript mapping hides the CLI interrupt placeholder but keeps real user text", () => {
  const mapper = new TranscriptMapper();
  const texts = (raw: Record<string, unknown>) =>
    mapper
      .map({ seq: 1, py_type: "UserMessage", raw, ts: "2026-12-16T00:00:00Z" } as any)
      .map((m: any) => m.item?.text);
  expect(texts({ content: [{ text: "[Request interrupted by user]" }] })).toEqual([]);
  expect(texts({ content: "[Request interrupted by user for tool use]" })).toEqual([]);
  expect(texts({ content: [{ text: "please [Request interrupted by user] explain" }] })).toEqual([
    "please [Request interrupted by user] explain",
  ]);
});

test("new agent: the chosen mode is the sdk-runner tool profile, sent as tool_profile; the catalog lists the settings profiles", async () => {
  const runner = await fakeRunner();
  const h = await harness([{ machine: "m1", url: runner.url }]);
  await h.send({ type: "catalog", requestId: "cat-1" } as any);
  const cat = (await h.waitFor((e) => e.type === "catalog")) as any;
  expect(cat.catalog.modes.map((m: any) => m.id)).toEqual(["bare", "hf-core", "full"]);
  expect(cat.catalog.defaultMode).toBe("bare");
  const open = newAgent(KEEP_MODEL) as any;
  open.config.mode = "hf-core";
  await h.send(open);
  await h.waitFor((e) => e.type === "session.ready" && e.sessionId === "paseo-2");
  await h.send(firstMessage("hello"));
  await h.waitFor((e) => e.type === "session.prompt_result" && e.sessionId === "paseo-2");
  expect((runner.calls("POST", "/sessions")[0]!.body as any).tool_profile).toBe("hf-core");
});
