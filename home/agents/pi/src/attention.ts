/**
 * Notifies when pi waits on a prompt or finishes a run, and reports prompts to herdr and Rex as
 * blocked. herdr shows a turn that ends on a question as done, so this tells the agent to ask with
 * ask_user_question. It reports a run that ends while background work is pending to Rex as
 * working, not done. The `attention` key in settings.json configures it.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { multiplexer } from "./lib/multiplexer.ts";
import { describePending, pendingWork, type PendingWork } from "./lib/pending-work.ts";
import { loadOrReport } from "./lib/settings.ts";

const Config = Type.Object(
  {
    title: Type.String({ minLength: 1, default: "pi" }),
    // Matches herdr's ui.toast.delay_seconds.
    delayMs: Type.Integer({ minimum: 0, default: 1000 }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const HERDR_TIMEOUT_MS = 2000;

const ASK_TOOL = "ask_user_question";

const ASK_RULE = `Use ${ASK_TOOL} only for a choice the user hasn't made and you can't make yourself. Explain the options in your message and say which one you recommend before you ask. Show drafts and diffs in your message and end your turn, instead of asking whether to apply them. Don't end your turn with a question in chat.`;

const paneId = multiplexer === "herdr" ? process.env.HERDR_PANE_ID : undefined;

// pi reports its state to Rex with OSC 7501, but shows a ctx.ui.custom() dialog as working. While
// one is open, this reports pi as blocked in place of pi's own reports. When it closes, this writes
// pi's latest report again, since pi only reports changes.
//
// pi also reports done while work that starts the next run is pending, which pending-work.ts
// counts. An agent that watches this one would take that for the end of the task, so this reports
// working in place of that done, until the work ends or a run starts. It reports only after pi
// has, so pi's support check and PI_PROGRAM_STATUS still apply.
const reportsStatus = multiplexer === "rex";

// How pi's reports on its own record start. They have no `id`.
const REPORT_PREFIX = "\u001B]7501;state=";

// How often a session that waits on pending work checks whether the work ended without starting a
// run, as when the user stops a task.
const PENDING_CHECK_MS = 2000;

// `ps` timeouts in a row before Rex shows the session as failed.
const MAX_TIMED_OUT_CHECKS = 5;

// pi's latest report, which this writes again when the dialog closes or the pending work ends.
let piReport: string | undefined;

let blockedReport: string | undefined;

// What Rex shows in place of pi's done while the session waits on pending work.
let pendingReport: string | undefined;

let pendingTimer: ReturnType<typeof setInterval> | undefined;

let timedOutChecks = 0;

// The session that owns the terminal, whose pending work counts.
let owner: { session: string; subagents: SubagentsService | undefined } | undefined;

// Writes without the watch, so this extension's reports aren't taken for pi's.
let writeRaw: ((chunk: string) => boolean) | undefined;

let unwatch: (() => void) | undefined;

// Sends "Ready for input" for the run that settled, unless it already did. Unset during a run.
let notifyReady: (() => void) | undefined;

function report(state: "working" | "blocked" | "error", message: string): string {
  return `${REPORT_PREFIX}${state}:app=pi:msg=${Buffer.from(message).toString("base64")}\u001B\\`;
}

// An open dialog needs the user, so it comes before pending work.
function shownReport(): string | undefined {
  return blockedReport ?? pendingReport ?? piReport;
}

function stopPendingChecks(): void {
  clearInterval(pendingTimer);
  pendingTimer = undefined;
  pendingReport = undefined;
  timedOutChecks = 0;
}

// The check runs on a timer and inside stdout.write, where a `ps` timeout would end pi.
function currentWork(
  session: string,
  subagents: SubagentsService | undefined,
): PendingWork | "unknown" | undefined {
  try {
    return pendingWork(session, subagents);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ETIMEDOUT") {
      return "unknown";
    }

    throw error;
  }
}

function keepChecking(): void {
  if (pendingTimer === undefined) {
    pendingTimer = setInterval(recheckPending, PENDING_CHECK_MS);
    pendingTimer.unref();
  }
}

// Unknown work isn't done, so the session stays working. The failed report stands until pi's next
// report.
function waitOnUnknown(): void {
  timedOutChecks++;

  if (timedOutChecks >= MAX_TIMED_OUT_CHECKS) {
    pendingReport = report("error", "Can't check for pending work: ps timed out");
    clearInterval(pendingTimer);
    pendingTimer = undefined;

    return;
  }

  pendingReport ??= report("working", "Checking for pending work");
  keepChecking();
}

// Only a run that pi reports as done can wait on pending work. After Esc or an error, pi's own
// report stands.
function checkPending(): void {
  const done = piReport?.startsWith(`${REPORT_PREFIX}done`) === true;

  const work =
    owner !== undefined && done ? currentWork(owner.session, owner.subagents) : undefined;

  if (work === undefined) {
    stopPendingChecks();

    return;
  }

  if (work === "unknown") {
    waitOnUnknown();

    return;
  }

  timedOutChecks = 0;
  pendingReport = report("working", describePending(work));
  keepChecking();
}

function recheckPending(): void {
  const before = shownReport();
  const waited = pendingReport !== undefined;

  checkPending();

  // The work ended without a run, so nothing else tells the user that pi is ready.
  if (waited && pendingReport === undefined) {
    notifyReady?.();
  }

  const shown = shownReport();

  if (shown !== undefined && shown !== before) {
    writeRaw?.(shown);
  }
}

// Returns the chunk to write. For one of pi's reports, that is the report of an open dialog or of
// pending work when there is one.
function reportFor(chunk: string | Uint8Array): string | Uint8Array {
  if (chunk instanceof Uint8Array || !chunk.startsWith(REPORT_PREFIX) || chunk.includes(":id=")) {
    return chunk;
  }

  piReport = chunk;

  if (chunk.startsWith(`${REPORT_PREFIX}clear`)) {
    stopPendingChecks();

    return chunk;
  }

  checkPending();

  return blockedReport ?? pendingReport ?? chunk;
}

function watchReports(): void {
  const { stdout } = process;
  const write = stdout.write.bind(stdout);

  type Done = (error?: Error | null) => void;

  // The wrapper repeats write's overloads and sends each call to the matching one.
  function watching(chunk: string | Uint8Array, done?: Done): boolean;
  function watching(chunk: string | Uint8Array, encoding?: BufferEncoding, done?: Done): boolean;
  function watching(
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | Done,
    done?: Done,
  ): boolean {
    const shown = reportFor(chunk);

    return encoding === undefined || Value.Check(Type.String(), encoding)
      ? write(shown, encoding, done)
      : write(shown, encoding);
  }

  stdout.write = watching;
  writeRaw = (chunk) => write(chunk);

  unwatch = () => {
    if (stdout.write === watching) {
      stdout.write = write;
    }
  };
}

interface PaneInfo {
  result?: { pane?: { tab_id?: string; workspace_id?: string } };
}

interface WorkspaceInfo {
  result?: { workspace?: { focused?: boolean; active_tab_id?: string } };
}

// Control characters and semicolons would end the OSC sequence early.
function firstLine(text: string | undefined): string | undefined {
  const line = text
    ?.split("\n")[0]
    ?.replaceAll(/[\p{Cc};]/gu, " ")
    .trim();

  return line ? line.slice(0, 100) : undefined;
}

function reportBlocked(label: string): void {
  if (piReport === undefined || writeRaw === undefined) {
    return;
  }

  blockedReport = report("blocked", label);
  writeRaw(blockedReport);
}

function reportClosed(): void {
  if (blockedReport === undefined || writeRaw === undefined) {
    return;
  }

  blockedReport = undefined;

  const shown = shownReport();

  if (shown !== undefined) {
    writeRaw(shown);
  }
}

async function herdrJson<T>(pi: ExtensionAPI, args: string[]): Promise<T | undefined> {
  const result = await pi.exec("herdr", args, { timeout: HERDR_TIMEOUT_MS });

  if (result.code !== 0) {
    return undefined;
  }

  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

// herdr doesn't notify for the active tab of the focused workspace. Check on every call because
// panes move. An unknown answer counts as skipped, so pi notifies.
async function herdrSkips(pi: ExtensionAPI, pane: string): Promise<boolean> {
  const info = await herdrJson<PaneInfo>(pi, ["pane", "get", pane]);
  const { tab_id: tab, workspace_id: workspaceId } = info?.result?.pane ?? {};

  return workspaceId === undefined || (await isFocusedTab(pi, workspaceId, tab));
}

async function isFocusedTab(
  pi: ExtensionAPI,
  workspaceId: string,
  tab: string | undefined,
): Promise<boolean> {
  const info = await herdrJson<WorkspaceInfo>(pi, ["workspace", "get", workspaceId]);
  const { focused, active_tab_id: activeTab } = info?.result?.workspace ?? {};

  return focused !== false && activeTab === tab;
}

async function notify(pi: ExtensionAPI, title: string, body: string): Promise<void> {
  if (paneId === undefined) {
    process.stdout.write(`\u001B]777;notify;${title};${body}\u0007`);

    return;
  }

  if (await herdrSkips(pi, paneId)) {
    await pi.exec("herdr", ["notification", "show", title, "--body", body, "--sound", "none"], {
      timeout: HERDR_TIMEOUT_MS,
    });
  }
}

function notifyLater(
  pi: ExtensionAPI,
  config: Config,
  stillWaiting: () => boolean,
  body: string,
): void {
  setTimeout(() => {
    if (stillWaiting()) {
      void notify(pi, config.title, body);
    }
  }, config.delayMs).unref();
}

// Subagents and print or RPC runs have no one watching.
function watched(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui";
}

export default function (pi: ExtensionAPI) {
  let config: Config | undefined;
  let prompt: string | undefined;
  // Events set these because a timer can outlive ctx, which throws after the session ends.
  let busy = false;
  let live = true;

  pi.on("session_start", async (_event, ctx) => {
    config = loadOrReport(ctx, "The attention extension", "attention", Config);

    if (!reportsStatus || !watched(ctx)) {
      return;
    }

    // Child sessions replace the shared subagents service, so this keeps the owner's.
    owner = { session: ctx.sessionManager.getSessionId(), subagents: getSubagentsService() };

    if (unwatch === undefined) {
      watchReports();
    }
  });

  // Subagents start and end their own sessions without a UI, and share this module with the session
  // that owns the terminal, so only that session watches pi's reports.
  pi.on("session_shutdown", async (_event, ctx) => {
    live = false;

    if (!watched(ctx)) {
      return;
    }

    stopPendingChecks();
    notifyReady = undefined;
    unwatch?.();
    unwatch = undefined;
    writeRaw = undefined;
    owner = undefined;
    piReport = undefined;
    blockedReport = undefined;
  });

  pi.on("agent_start", async () => {
    busy = true;
    notifyReady = undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const options = event.systemPromptOptions;

    if (watched(ctx) && options.selectedTools.includes(ASK_TOOL)) {
      (options.toolGuidelines[ASK_TOOL] ??= []).push(ASK_RULE);
    }
  });

  pi.on("ui_prompt_start", async (event, ctx) => {
    // An idle agent means the user opened the dialog, such as the /fast picker.
    if (config === undefined || !watched(ctx) || ctx.isIdle()) {
      return;
    }

    const label = firstLine(event.title) ?? "Waiting for input";

    prompt = label;
    pi.events.emit("herdr:blocked", { active: true, label });

    if (event.kind === "custom") {
      reportBlocked(label);
    }

    notifyLater(pi, config, () => live && prompt === label, label);
  });

  pi.on("ui_prompt_end", async (event) => {
    if (prompt === undefined) {
      return;
    }

    prompt = undefined;
    pi.events.emit("herdr:blocked", { active: false });

    if (event.kind === "custom") {
      reportClosed();
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    busy = false;

    // Esc means the user is already at the terminal.
    if (config === undefined || !watched(ctx) || event.aborted) {
      return;
    }

    const current = config;
    let notified = false;

    // A session that waits on pending work isn't ready. recheckPending notifies when the work ends.
    const ready = (): boolean => {
      if (!live || busy || notified || pendingReport !== undefined) {
        return false;
      }

      notified = true;

      return true;
    };

    notifyReady = () => notifyLater(pi, current, ready, "Ready for input");
    notifyReady();
  });
}
