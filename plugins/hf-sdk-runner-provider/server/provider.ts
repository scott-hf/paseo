import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderConfigState,
  type ProviderInput,
  type ProviderModel,
  type ProviderPermissionRequest,
  type ProviderRegistration,
  type ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { TranscriptMapper } from "./mapping.js";
import { usageFromRow } from "./usage.js";
import {
  DEFAULT_DASHBOARD_URL,
  RunnerClient,
  namedWorkId,
  RunnerError,
  type Fetch,
  type PendingApproval,
  type RunnerImage,
  type RunnerRef,
  type Roster,
  type SessionRow,
} from "./runner.js";

// Paseo provider over the HF sdk-runner HTTP API (hf-spooler sdk_runner/server.py, DOC-0751, DOC-0781).
//
// The sdk-runner owns every run. This provider lists live runs of every fleet machine, follows one by polling
// its transcript, and forwards steer and interrupt. A Paseo "new agent" (Scott, 2026-12-16) starts a run: its
// first message POSTs /sessions (a work item only when the message names a WI-####, GS-0.36; else an ad hoc chat),
// on this machine's runner with the picker's model and the agent's cwd, then the run is followed like an
// imported one. It never resumes a transcript with `claude --resume` and never stops a run (session.close only
// stops following), so an imported run never gets a second writer.

export const PROVIDER_ID = "hf-sdk-runner";
const SUPPORTED = [
  "prompt.message",
  "prompt.image",
  "prompt.steer",
  "session.list",
  "session.persistence",
  "permission",
  "session.configure",
] as const;
const LIVE_CHECK_EVERY = 5; // polls between `GET /sessions/{id}` liveness checks

/** Id of the catalog entry that keeps whatever model the run already has (selecting it changes nothing). */
export const KEEP_MODEL = "runner";

/** Models a run can be switched to: the Claude provider's set plus the aliases the SDK resolves (Claude Code
 * `model` setting such as "sonnet"). The ids are what `POST /sessions/{id}/model` takes. Override per daemon with
 * `HF_SDK_RUNNER_MODELS` (`id=Label,id=Label`). */
export const DEFAULT_MODELS: readonly ProviderModel[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-fable-5-1", label: "Fable 5.1" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "opus", label: "opus (alias)" },
  { id: "fable", label: "fable (alias)" },
  { id: "sonnet", label: "sonnet (alias)" },
  { id: "haiku", label: "haiku (alias)" },
];

export function parseModels(text: string | undefined): ProviderModel[] | undefined {
  const out: ProviderModel[] = [];
  for (const part of (text ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const eq = part.indexOf("=");
    const id = (eq > 0 ? part.slice(0, eq) : part).trim();
    if (id) out.push({ id, label: eq > 0 ? part.slice(eq + 1).trim() || id : id });
  }
  return out.length > 0 ? out : undefined;
}

const KEEP: ProviderModel = {
  id: KEEP_MODEL,
  label: "sdk-runner (runner default; an imported run keeps its model)",
  isDefault: true,
};

export interface ProviderDeps {
  /** Selectable models (default `DEFAULT_MODELS`). */
  models?: readonly ProviderModel[];
  roster: Roster;
  fetchImpl?: Fetch;
  pollMs?: number;
  /** Finished runs listed per machine next to every live one (opened read-only). */
  finishedPerMachine?: number;
  /** Whether a directory exists on the daemon host (tests inject; default is a real stat). */
  dirExists?: (path: string) => boolean;
  /** Tool profiles (default: hf-settings `sdk_runner.tool_profiles`). */
  profiles?: () => Promise<ProfileInfo>;
  /** The runner a new run starts on (default: the first roster entry, the local runner on a fleet daemon). */
  startRunner?: () => Promise<RunnerRef>;
  /** How long an unreachable runner is retried quietly before the "Runner unreachable" banner (default: hf-settings `paseo.runner_restart_grace`, else 90 s). */
  restartGraceMs?: () => Promise<number> | number;
}

const DEFAULT_RESTART_GRACE_MS = 90_000;
const GRACE_SETTING = "paseo.runner_restart_grace";

/** The grace read from the dashboard's settings row `{seconds: n}`, cached for a minute; any failure keeps the default. */
function dashboardGrace(baseUrl: string, fetchImpl: Fetch = fetch): () => Promise<number> {
  let value = DEFAULT_RESTART_GRACE_MS;
  let readAt = 0;
  return async () => {
    if (Date.now() - readAt < 60_000) return value;
    readAt = Date.now();
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/settings/${GRACE_SETTING}`, {
        signal: AbortSignal.timeout(3000),
      });
      const body: any = await res.json().catch(() => ({}));
      const n = Number(body?.value?.seconds);
      if (res.ok && Number.isFinite(n) && n >= 0) value = n * 1000;
    } catch {
      /* keep the last value */
    }
    return value;
  };
}

const PROFILES_SETTING = "sdk_runner.tool_profiles";
const FALLBACK_PROFILES: ProfileInfo = { default: "attach", names: ["attach"] };

/** The sdk-runner tool profiles: names from hf-settings `sdk_runner.tool_profiles` (the row sdk_host reads), cached a minute. */
export interface ProfileInfo {
  default: string;
  names: string[];
}

export function dashboardProfiles(
  baseUrl: string,
  fetchImpl: Fetch = fetch,
): () => Promise<ProfileInfo> {
  let value: ProfileInfo = FALLBACK_PROFILES;
  let readAt = 0;
  return async () => {
    if (Date.now() - readAt < 60_000) return value;
    readAt = Date.now();
    try {
      const res = await fetchImpl(
        `${baseUrl.replace(/\/+$/, "")}/api/settings/${PROFILES_SETTING}`,
        { signal: AbortSignal.timeout(3000) },
      );
      const body: any = await res.json().catch(() => ({}));
      const names = Object.keys(body?.value?.profiles ?? {});
      if (res.ok && names.length) {
        const d = String(body.value.default ?? "");
        value = { default: names.includes(d) ? d : names[0], names };
      }
    } catch {
      /* keep the last value */
    }
    return value;
  };
}

/** A Paseo "new agent" whose run starts with its first message. */
interface Pending {
  cwd: string;
  model: string | null;
  /** The chosen tool profile (the Paseo mode); null = the runner's own default. */
  profile: string | null;
  starting: boolean;
}

function realDirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Paseo core refuses a session whose cwd is not a directory on the daemon host. The run lives on another machine
 * (often another OS), so its cwd is only usable when it also exists here; otherwise report the daemon's home. The
 * remote cwd stays visible in the description and persistence data. Never throws. */
function localCwd(remote: string | undefined, dirExists: (path: string) => boolean): string {
  try {
    if (remote && dirExists(remote)) return remote;
  } catch {
    // fall through
  }
  return homedir();
}

function remoteNote(ref: RunnerRef, row: SessionRow): string {
  return row.cwd ? ` @ ${ref.machine}:${row.cwd}` : ` @ ${ref.machine}`;
}

interface Persisted {
  runnerSessionId: string;
  runnerUrl?: string;
  machine?: string;
}

interface Attached {
  client: RunnerClient;
  runnerId: string;
  mapper: TranscriptMapper;
  since: number;
  live: boolean;
  turnCounter: number;
  activeTurnId: string | null;
  pendingTurnId: string | null;
  timer: ReturnType<typeof setInterval> | null;
  busy: boolean;
  ticks: number;
  /** The run's model as last read from the runner or set from Paseo. */
  model: string | null;
  down: boolean;
  /** When the runner first failed to answer in the current outage (null while it answers). */
  downSince: number | null;
  /** Texts steered from Paseo: Paseo already shows them, so the runner's echo of each is not published again. */
  echo: string[];
  /** Runner approval ids shown to Paseo as an open permission prompt, not yet resolved. */
  prompts: Set<string>;
  /** Ids answered from Paseo: a poll that read the list before the answer must not re-open them. */
  answered: Set<string>;
  /** JSON of the last `session.usage` published; a poll publishes only a changed value. */
  usageKey: string;
  /** Polls left to re-read the runner row after a turn ended (its context numbers are written by a hook that may lag the ResultMessage). */
  usagePolls: number;
}

function parseInput(excerpt: string | undefined): Record<string, unknown> {
  // The runner sends a scrubbed, 400-char excerpt of the tool input: whole JSON when short, cut text when not.
  try {
    const parsed = JSON.parse(excerpt ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // truncated
  }
  return excerpt ? { excerpt } : {};
}

function permissionRequest(row: PendingApproval, machine: string): ProviderPermissionRequest {
  const tool = row.tool || "tool";
  return {
    id: row.request_id,
    name: tool,
    kind: "tool",
    title: `Allow ${tool}?`,
    description: row.input_excerpt || undefined,
    input: parseInput(row.input_excerpt) as ProviderPermissionRequest["input"],
    metadata: {
      machine,
      ...(typeof row.created === "number" ? { created: row.created } : {}),
      ...(typeof row.deny_at === "number" ? { denyAt: row.deny_at } : {}),
    },
  };
}

function title(ref: RunnerRef, row: SessionRow): string {
  const label = [row.work_id, row.todo_id].filter(Boolean).join(" ") || "sdk run";
  return `${ref.machine} ${label} [${String(row.session_id).slice(0, 8)}]`;
}

// The runner's `live` flag (sdk_host `is_live`) is true only once the index row says "live", which the SDK's
// SystemMessage(init) writes; `start()` writes "starting" and already holds the run in memory, so a just-started
// run takes a steer but reads `live: false`. Such a run is not a finished one and is not opened read-only.
// "starting" is the only pre-live status the runner writes. A row still "starting" long after its last write is a
// launch whose runner died before init (the restart sweep resumes only "live" rows), so it counts only while young.
export const STARTING_GRACE_MS = 10 * 60_000;

export function isLive(row: SessionRow | undefined, now: number = Date.now()): boolean {
  if (row?.live) return true;
  if (row?.status !== "starting") return false;
  const at = Date.parse(String(row.updated_at ?? row.created_at ?? ""));
  return !Number.isFinite(at) || now - at < STARTING_GRACE_MS;
}

export function createHfSdkRunnerProvider(deps: ProviderDeps): ProviderRegistration {
  return {
    id: PROVIDER_ID,
    label: "HF sdk-runner",
    description:
      "Follow and steer the fleet's sdk-runner sessions; a new agent starts a run (ad hoc chat, no work item).",
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("hf-sdk-runner needs provider protocol 1");
      return createConnection(deps, negotiateProviderCapabilities(request.capabilities, SUPPORTED));
    },
  };
}

function createConnection(deps: ProviderDeps, capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const attached = new Map<string, Attached>();
  const pending = new Map<string, Pending>();
  const restartGraceMs = async () =>
    deps.restartGraceMs
      ? deps.restartGraceMs()
      : (graceReader ??= dashboardGrace(
          process.env.HF_DASHBOARD_URL || DEFAULT_DASHBOARD_URL,
          deps.fetchImpl,
        ))();
  let graceReader: (() => Promise<number>) | undefined;
  const startRunner =
    deps.startRunner ??
    (async () => {
      const [first] = await deps.roster.runners();
      if (!first) throw new Error("no sdk-runner is known on this machine");
      return first;
    });
  const pollMs = deps.pollMs ?? 1000;
  const dirExists = deps.dirExists ?? realDirExists;
  const models: readonly ProviderModel[] = [KEEP, ...(deps.models ?? DEFAULT_MODELS)];
  const readProfiles =
    deps.profiles ??
    dashboardProfiles(process.env.HF_DASHBOARD_URL || DEFAULT_DASHBOARD_URL, deps.fetchImpl);
  let profileInfo: ProfileInfo = FALLBACK_PROFILES;
  const refreshProfiles = async () => {
    profileInfo = await readProfiles().catch(() => profileInfo);
  };
  let closed = false;

  /** Catalog models plus the run's own model when it is not listed, so the picker always shows the real one. */
  function configState(
    current: string | null | undefined,
    profile?: string | null,
  ): ProviderConfigState {
    const known = !current || models.some((m) => m.id === current);
    return {
      model: current || KEEP_MODEL,
      models: known ? models : [...models, { id: current!, label: current! }],
      modes: profileInfo.names.map((id) => ({ id, label: id })),
      mode: profile && profileInfo.names.includes(profile) ? profile : profileInfo.default,
      thinkingOptions: [],
    };
  }

  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };
  const fail = (requestId: string, error: unknown) =>
    emit({
      type: "request.failed",
      requestId,
      error: { message: String((error as Error)?.message ?? error) },
    });
  const notice = (
    sessionId: string,
    id: string,
    severity: "info" | "warning",
    text: string,
    dismissed = false,
  ) =>
    emit({ type: "session.notice", sessionId, notice: { id, severity, title: text, dismissed } });

  async function locate(data: Persisted): Promise<RunnerClient> {
    const make = (ref: RunnerRef) => new RunnerClient(ref, deps.fetchImpl);
    if (data.runnerUrl) {
      return make({
        machine: data.machine ?? new URL(data.runnerUrl).hostname,
        url: data.runnerUrl,
      });
    }
    const refs = await deps.roster.runners();
    const named = refs.find((ref) => ref.machine === data.machine);
    if (named) return make(named);
    for (const ref of refs) {
      try {
        await make(ref).session(data.runnerSessionId);
        return make(ref);
      } catch {
        // not on this runner
      }
    }
    throw new Error(`session ${data.runnerSessionId} is not on any known runner`);
  }

  async function listSessions(
    input: Extract<ProviderInput, { type: "sessions" }>,
  ): Promise<ProviderSessionSummary[]> {
    const refs = await deps.roster.runners();
    const settled = await Promise.allSettled(
      refs.map((ref) => new RunnerClient(ref, deps.fetchImpl).listSessions()),
    );
    const finishedCap = deps.finishedPerMachine ?? 5;
    const rows: Array<{ ref: RunnerRef; row: SessionRow }> = [];
    settled.forEach((result, index) => {
      if (result.status !== "fulfilled") return; // an unreachable runner is simply absent
      const byRecent = [...result.value].sort((a, b) =>
        String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")),
      );
      let finished = 0;
      for (const row of byRecent) {
        if (isLive(row) || finished++ < finishedCap) rows.push({ ref: refs[index]!, row });
      }
    });
    rows.sort(
      (a, b) =>
        Number(isLive(b.row)) - Number(isLive(a.row)) ||
        String(b.row.updated_at ?? "").localeCompare(String(a.row.updated_at ?? "")),
    );
    const query = input.query?.toLowerCase();
    return rows
      .map(({ ref, row }) => ({
        persistence: {
          version: 1,
          data: {
            runnerSessionId: row.session_id,
            runnerUrl: ref.url,
            machine: ref.machine,
            remoteCwd: row.cwd,
          },
        },
        cwd: localCwd(row.cwd, dirExists),
        title: title(ref, row),
        description:
          (isLive(row) ? "live" : `ended (${row.status ?? "done"})`) + remoteNote(ref, row),
        ...(typeof row.updated_at === "string" ? { updatedAt: row.updated_at } : {}),
      }))
      .filter(
        (summary) =>
          !query || `${summary.title} ${summary.description}`.toLowerCase().includes(query),
      )
      .slice(0, input.limit ?? 50);
  }

  /** Pull new transcript records and publish them. Turn state follows the records: any record opens a turn,
   * a ResultMessage ends it. */
  async function pump(sessionId: string, st: Attached): Promise<void> {
    const { records, maxSeq } = await st.client.transcript(st.runnerId, st.since);
    for (const rec of records) {
      if (rec.seq <= st.since) continue;
      for (const mapped of st.mapper.map(rec)) {
        if (mapped.kind === "item") {
          if (mapped.item.type === "user_message") {
            const echoed = st.echo.indexOf(mapped.item.text.trim());
            if (echoed >= 0) {
              st.echo.splice(echoed, 1);
              continue;
            }
          }
          if (!st.activeTurnId) {
            st.turnCounter += 1;
            st.activeTurnId = st.pendingTurnId ?? `turn-${st.turnCounter}`;
            st.pendingTurnId = null;
            emit({ type: "session.turn", sessionId, turnId: st.activeTurnId, state: "started" });
          }
          emit({
            type: "timeline.item",
            sessionId,
            item: mapped.item,
            ...(mapped.timestamp ? { timestamp: mapped.timestamp } : {}),
          });
        } else if (st.activeTurnId) {
          emit({
            type: "session.turn",
            sessionId,
            turnId: st.activeTurnId,
            state: mapped.failed ? "failed" : "completed",
            ...(mapped.failed ? { error: { message: `run ended with ${mapped.subtype}` } } : {}),
            metrics: mapped.metrics,
          });
          st.activeTurnId = null;
          st.usagePolls = 4;
        }
      }
    }
    st.since = Math.max(st.since, maxSeq, ...records.map((r) => r.seq));
  }

  /** Publish the run's context usage when it changed (Paseo's "Context window" popover reads it). */
  function publishUsage(sessionId: string, st: Attached, row: SessionRow): void {
    const usage = usageFromRow(row);
    if (!usage) return;
    const key = JSON.stringify(usage);
    if (key === st.usageKey) return;
    st.usageKey = key;
    emit({ type: "session.usage", sessionId, usage });
  }

  function closePrompt(sessionId: string, st: Attached, id: string) {
    if (!st.prompts.delete(id)) return;
    emit({ type: "session.permission_resolved", sessionId, permissionId: id });
  }

  /**
   * Mirror this run's pending runner approvals as Paseo permission prompts. A prompt that left the runner's list
   * (answered by the dashboard card, timed out, or run ended) is closed with permission_resolved, never an error.
   */
  async function syncApprovals(sessionId: string, st: Attached): Promise<void> {
    let pending: PendingApproval[] = [];
    try {
      pending = await st.client.approvals();
    } catch (error) {
      if (!(error instanceof RunnerError && error.status === 404)) throw error; // a runner without /approvals has none
    }
    const rows = pending.filter((row) => row.session_id === st.runnerId);
    const open = new Set(rows.map((row) => row.request_id));
    for (const row of rows) {
      if (st.prompts.has(row.request_id) || st.answered.has(row.request_id)) continue;
      st.prompts.add(row.request_id);
      emit({
        type: "session.permission",
        sessionId,
        request: permissionRequest(row, st.client.ref.machine),
      });
    }
    for (const id of [...st.prompts]) if (!open.has(id)) closePrompt(sessionId, st, id);
    for (const id of [...st.answered]) if (!open.has(id)) st.answered.delete(id);
  }

  async function permission(
    input: Extract<ProviderInput, { type: "session.permission" }>,
  ): Promise<void> {
    const st = attached.get(input.sessionId);
    if (!st) return;
    const id = input.permissionId;
    const { response } = input;
    try {
      // "already" (HTTP 404/409) means the dashboard or the deny timeout answered first: close the prompt quietly.
      await st.client.decide(
        id,
        response.behavior,
        response.behavior === "deny" ? response.message : undefined,
      );
      st.answered.add(id);
      closePrompt(input.sessionId, st, id);
    } catch (error) {
      // The runner was unreachable or refused the answer: the prompt stays open so it can be answered again.
      notice(
        input.sessionId,
        `permission-${id}`,
        "warning",
        `Answer not delivered, try again: ${(error as Error).message}`,
      );
    }
  }

  function stopPolling(st: Attached) {
    if (st.timer) clearInterval(st.timer);
    st.timer = null;
  }

  function finish(sessionId: string, st: Attached) {
    st.live = false;
    stopPolling(st);
    for (const id of [...st.prompts]) closePrompt(sessionId, st, id);
    if (st.activeTurnId) {
      emit({ type: "session.turn", sessionId, turnId: st.activeTurnId, state: "canceled" });
      st.activeTurnId = null;
    }
    notice(sessionId, "run-ended", "info", "The run has ended: this session is read-only.");
  }

  async function tick(sessionId: string, st: Attached): Promise<void> {
    if (st.busy || closed) return;
    st.busy = true;
    try {
      let ended = false;
      let row: SessionRow | null = null;
      if (++st.ticks % LIVE_CHECK_EVERY === 0 || st.usagePolls > 0) {
        row = (await st.client.session(st.runnerId)).session;
        if (st.ticks % LIVE_CHECK_EVERY === 0) ended = !isLive(row);
      }
      await pump(sessionId, st);
      if (row) {
        publishUsage(sessionId, st, row);
        if (st.usagePolls > 0) st.usagePolls -= 1;
      }
      if (!ended) await syncApprovals(sessionId, st);
      st.downSince = null;
      if (st.down) {
        st.down = false;
        notice(sessionId, "runner-down", "info", "Runner reachable again.", true);
      }
      if (ended) finish(sessionId, st);
    } catch (error) {
      if (error instanceof RunnerError && error.status === 404) {
        stopPolling(st);
        notice(sessionId, "run-gone", "warning", "The runner no longer knows this session.");
      } else if (!st.down) {
        // A planned runner restart (auto-deploy) cuts the runner off for seconds: keep retrying quietly, and show the
        // banner only when it is still unreachable after the grace window (hf-settings paseo.runner_restart_grace).
        st.downSince ??= Date.now();
        if (Date.now() - st.downSince >= (await restartGraceMs())) {
          st.down = true;
          notice(
            sessionId,
            "runner-down",
            "warning",
            `Runner unreachable, retrying: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      st.busy = false;
    }
  }

  function newAttached(client: RunnerClient, runnerId: string, session: SessionRow): Attached {
    return {
      client,
      runnerId,
      mapper: new TranscriptMapper(),
      since: 0,
      live: isLive(session),
      turnCounter: 0,
      activeTurnId: null,
      pendingTurnId: null,
      timer: null,
      busy: false,
      ticks: 0,
      model: session.model ?? null,
      down: false,
      downSince: null,
      echo: [],
      prompts: new Set(),
      answered: new Set(),
      usageKey: "",
      usagePolls: 1,
    };
  }

  /** A "new agent": no run yet. It opens empty; its first message starts the run (`startRun`). */
  async function openNew(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    const model =
      input.config.model && input.config.model !== KEEP_MODEL ? input.config.model : null;
    await refreshProfiles();
    const profile =
      input.config.mode && profileInfo.names.includes(input.config.mode) ? input.config.mode : null;
    pending.set(input.sessionId, { cwd: input.config.cwd, model, profile, starting: false });
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities,
      restoration: "core",
      title: "new sdk run",
      description: "new sdk run: the first message starts the run; no work item is created",
      cwd: localCwd(input.config.cwd, dirExists),
    });
    emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    emit({
      type: "session.config",
      sessionId: input.sessionId,
      config: configState(model, profile),
    });
  }

  /** First message of a new agent: POST /sessions with the picker's model, then follow the run. */
  async function startRun(
    sessionId: string,
    pend: Pending,
    text: string,
    clientMessageId: string,
    images: RunnerImage[],
  ): Promise<void> {
    const reply = (message: string) =>
      emit({
        type: "session.prompt_result",
        sessionId,
        clientMessageId,
        result: { type: "failed", error: { message } },
      });
    if (pend.starting)
      return reply("the run is still starting: send this again once it has started");
    pend.starting = true;
    try {
      const ref = await startRunner();
      const client = new RunnerClient(ref, deps.fetchImpl);
      // GS-0.36: Paseo never creates a work item. Only one the owner names in the first message tracks the run;
      // otherwise it is an ad hoc chat (`launcher: paseo`, accepted by the runner without a work_id).
      const workId = namedWorkId(text);
      const { sessionId: runnerId } = await client.start({
        ...(workId ? { workId } : { launcher: "paseo" }),
        prompt: text,
        ...(images.length ? { images } : {}),
        cwd: pend.cwd,
        ...(pend.model ? { model: pend.model } : {}),
        ...(pend.profile && pend.profile !== "attach" ? { toolProfile: pend.profile } : {}),
        launchId: `paseo-${sessionId}`,
      });
      const { session } = await client.session(runnerId);
      const st = newAttached(client, runnerId, { ...session, live: true }); // a just-started run reads "starting"
      st.model = session.model ?? pend.model;
      st.echo.push(text); // Paseo already shows the first message
      st.pendingTurnId = "turn-1";
      pending.delete(sessionId);
      attached.set(sessionId, st);
      emit({
        type: "session.persistence",
        sessionId,
        persistence: {
          version: 1,
          data: {
            runnerSessionId: runnerId,
            runnerUrl: ref.url,
            machine: ref.machine,
            ...(workId ? { workId } : {}),
          },
        },
      });
      emit({
        type: "session.prompt_result",
        sessionId,
        clientMessageId,
        result: { type: "turn", turnId: "turn-1" },
      });
      notice(
        sessionId,
        "run-started",
        "info",
        `Started sdk run ${runnerId.slice(0, 8)} on ${ref.machine}, ${workId ? `tracked on ${workId}` : "no work item (ad hoc chat)"}.`,
      );
      emit({ type: "session.config", sessionId, config: configState(st.model, pend.profile) });
      st.timer = setInterval(() => void tick(sessionId, st), pollMs);
    } catch (error) {
      pend.starting = false;
      reply(`run not started: ${(error as Error).message ?? error}`);
    }
  }

  async function open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    const data = input.persistence?.data as Persisted | undefined;
    if (!data?.runnerSessionId) return openNew(input);
    const client = await locate(data);
    const { session } = await client.session(data.runnerSessionId);
    const persistence = {
      version: 1,
      data: {
        runnerSessionId: data.runnerSessionId,
        runnerUrl: client.ref.url,
        machine: client.ref.machine,
      },
    };
    const st = newAttached(client, data.runnerSessionId, session);
    attached.set(input.sessionId, st);
    emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities,
      restoration: "core",
      persistence,
      title: title(client.ref, session),
      description:
        (st.live ? "live sdk run" : "ended sdk run (read-only)") + remoteNote(client.ref, session),
      cwd: localCwd(session.cwd || input.config.cwd, dirExists),
    });
    if (input.history === "skip") {
      st.since = (await client.transcript(st.runnerId, 0)).maxSeq; // follow only what comes next
    } else {
      await pump(input.sessionId, st);
    }
    emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    emit({ type: "session.config", sessionId: input.sessionId, config: configState(st.model) });
    if (st.live) await syncApprovals(input.sessionId, st).catch(() => undefined); // a prompt already waiting shows at once
    if (st.live) st.timer = setInterval(() => void tick(input.sessionId, st), pollMs);
    else finish(input.sessionId, st);
  }

  async function prompt(input: Extract<ProviderInput, { type: "session.prompt" }>): Promise<void> {
    const { clientMessageId } = input.prompt;
    const reply = (message: string) =>
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId,
        result: { type: "failed", error: { message } },
      });
    const st = attached.get(input.sessionId);
    const pend = pending.get(input.sessionId);
    if (!st && !pend) return reply("session is not attached");
    if (input.prompt.input.type !== "message")
      return reply("commands are not supported by an attached run");
    const parts = input.prompt.input.content;
    const images: RunnerImage[] = parts.flatMap((part) =>
      part.type === "image" ? [{ media_type: part.mimeType, data: part.data }] : [],
    );
    const typed = parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
      .trim();
    if (!typed && !images.length)
      return reply("only text and image messages can be sent to an attached run");
    const text = typed || "(see the attached image)"; // the runner needs non-empty text beside the image blocks
    if (!st) return startRun(input.sessionId, pend!, text, clientMessageId, images);
    if (!st.live) return reply("the run has ended: this session is read-only");
    try {
      // Always mode=queue: it runs as the next turn, never injected into (or interrupting) the running turn.
      await st.client.steer(st.runnerId, text, images);
      st.echo.push(text);
      // A turn in flight (running, or accepted and still starting) owns this message: answer "steer" for that turn.
      // Any other answer makes Paseo core read the steer as refused, interrupt the turn and send the prompt again
      // ("[Request interrupted by user]", then error_during_execution; the message ran twice). The queued text runs
      // as the runner's next turn, which the pump numbers when its events arrive.
      const inFlight = st.activeTurnId ?? st.pendingTurnId;
      if (inFlight) {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId,
          result: { type: "steer", turnId: inFlight },
        });
      } else {
        st.pendingTurnId = `turn-${st.turnCounter + 1}`;
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId,
          result: { type: "turn", turnId: st.pendingTurnId },
        });
      }
    } catch (error) {
      reply(`steer refused: ${(error as Error).message}`);
    }
  }

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        await refreshProfiles();
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [...models],
            modes: profileInfo.names.map((id) => ({ id, label: id })),
            defaultModel: KEEP_MODEL,
            defaultMode: profileInfo.default,
          },
        });
        return;
      case "sessions":
        emit({ type: "sessions", requestId: input.requestId, sessions: await listSessions(input) });
        return;
      case "session.open":
        await open(input);
        return;
      case "session.prompt":
        await prompt(input);
        return;
      case "session.permission":
        await permission(input);
        return;
      case "session.interrupt": {
        const st = attached.get(input.sessionId);
        if (!st) throw new Error("session is not attached");
        if (!st.live) throw new Error("the run has ended: nothing to interrupt");
        await st.client.interrupt(st.runnerId);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.configure": {
        const st = attached.get(input.sessionId);
        const pend = pending.get(input.sessionId);
        if (!st && !pend) throw new Error("session is not attached");
        const { model, mode } = input.changes;
        if ((mode && st) || input.changes.thinkingOption || input.changes.providerOptions) {
          throw new Error(
            "a started run only takes a model change (its tool profile is fixed at start)",
          );
        }
        if (!st) {
          // before the first message: the model the run will start with
          if (model !== undefined) pend!.model = model && model !== KEEP_MODEL ? model : null;
          if (mode) {
            await refreshProfiles();
            if (!profileInfo.names.includes(mode)) throw new Error(`unknown tool profile ${mode}`);
            pend!.profile = mode;
          }
          emit({
            type: "session.config",
            sessionId: input.sessionId,
            config: configState(pend!.model, pend!.profile),
          });
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        if (model !== undefined && model !== KEEP_MODEL) {
          if (!st.live) throw new Error("the run has ended: its model cannot change");
          await st.client.setModel(st.runnerId, model); // the runner persists it on the index row (a resume keeps it)
          st.model = model;
        }
        emit({ type: "session.config", sessionId: input.sessionId, config: configState(st.model) });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.close": {
        // Stops following only: the run itself is never stopped from Paseo.
        const st = attached.get(input.sessionId);
        if (st) stopPolling(st);
        attached.delete(input.sessionId);
        pending.delete(input.sessionId);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      default:
        if ("requestId" in input) emit({ type: "request.completed", requestId: input.requestId });
    }
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("hf-sdk-runner connection is closed");
      queueMicrotask(() => {
        dispatch(input).catch((error) => {
          if ("requestId" in input) fail(input.requestId, error);
          else if ("sessionId" in input) {
            emit({
              type: "session.runtime_failed",
              sessionId: (input as { sessionId: string }).sessionId,
              error: { message: String((error as Error).message ?? error) },
            });
          }
        });
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closed = true;
      for (const st of attached.values()) stopPolling(st);
      pending.clear();
      attached.clear();
      listeners.clear();
    },
  };
}
