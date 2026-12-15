import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { describePending, multiplexer, pendingWork, type PendingWork } from "./lib/agents/index.ts";
import { loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  {
    title: Type.String({ minLength: 1, default: "pi" }),
    delayMs: Type.Integer({ minimum: 0, default: 1000 }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const HERDR_TIMEOUT_MS = 2000;

const ASK_TOOL = "ask_user_question";

const ASK_RULE = `Use ${ASK_TOOL} only for unresolved choices you cannot make yourself. Explain the options and recommend one before asking. Show drafts and diffs in chat, then stop. Do not ask whether to apply them or end a turn with a question in chat.`;

const paneId = multiplexer === "herdr" ? process.env.HERDR_PANE_ID : undefined;

// Pi reports open dialogs as working and pending background work as done.
// Override OSC 7501 only after pi starts reporting. Restore the last report when the override ends.
const reportsStatus = multiplexer === "rex";

// Pi's own reports omit `id`.
const REPORT_PREFIX = "\u001B]7501;state=";

// A canceled task may end without starting another run.
const PENDING_CHECK_MS = 2000;

const MAX_TIMED_OUT_CHECKS = 5;

let piReport: string | undefined;

let blockedReport: string | undefined;

let pendingReport: string | undefined;

let pendingTimer: ReturnType<typeof setInterval> | undefined;

let timedOutChecks = 0;

let owner: { session: string; subagents: SubagentsService | undefined } | undefined;

// Bypass the watcher so it cannot intercept its own reports.
let writeRaw: ((chunk: string) => boolean) | undefined;

let unwatch: (() => void) | undefined;

let notifyReady: (() => void) | undefined;

function report(state: "working" | "blocked" | "error", message: string): string {
  return `${REPORT_PREFIX}${state}:app=pi:msg=${Buffer.from(message).toString("base64")}\u001B\\`;
}

// Dialogs take priority over pending work.
function shownReport(): string | undefined {
  return blockedReport ?? pendingReport ?? piReport;
}

function stopPendingChecks(): void {
  clearInterval(pendingTimer);
  pendingTimer = undefined;
  pendingReport = undefined;
  timedOutChecks = 0;
}

// A timeout here must not escape the timer or stdout.write.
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

// Do not report completion when the check fails.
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

// Keep the original status after cancellation or failure.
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

  // No new run will send the ready notification.
  if (waited && pendingReport === undefined) {
    notifyReady?.();
  }

  const shown = shownReport();

  if (shown !== undefined && shown !== before) {
    writeRaw?.(shown);
  }
}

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

// Herdr skips the focused tab. Check each time because panes move.
// Notify locally if the focus check fails.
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

function watched(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui";
}

export default function (pi: ExtensionAPI) {
  let config: Config | undefined;
  let prompt: string | undefined;
  // Timers can outlive the session. Accessing ctx after shutdown throws.
  let busy = false;
  let live = true;

  pi.on("session_start", async (_event, ctx) => {
    config = loadOrReport(ctx, "The attention extension", "attention", Config);

    if (!reportsStatus || !watched(ctx)) {
      return;
    }

    // Child sessions replace the shared subagent service.
    owner = { session: ctx.sessionManager.getSessionId(), subagents: getSubagentsService() };

    if (unwatch === undefined) {
      watchReports();
    }
  });

  // Only the terminal owner may intercept reports. Subagents share this module.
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
    // An idle dialog, such as /fast, came from the user.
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

    if (config === undefined || !watched(ctx) || event.aborted) {
      return;
    }

    const current = config;
    let notified = false;

    // recheckPending notifies when the work ends.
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
