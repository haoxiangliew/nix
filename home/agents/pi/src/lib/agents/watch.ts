import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { truncateToWidth } from "@earendil-works/pi-tui";
import { setTimeout as sleep } from "node:timers/promises";

import { errorMessage } from "../core/index.ts";
import { elapsed, trimRead } from "./output.ts";
import { countPendingAgents } from "./pending-work.ts";

// An agent that shows no activity in this time after a prompt may not have it.
export const STALL_MS = 5000;

export const KEYS_SETTLE_MS = 2000;

// Ignore brief done states between runs.
const SETTLE_GRACE_MS = 3000;

const WORK_CHECK_MS = 100;

const SCREEN_LINES = 20;

const SETTLED = new Set(["idle", "done", "blocked", "error"]);

// These need the user, so they count even before the agent worked.
const URGENT = new Set(["blocked", "error"]);

export const WILL_MESSAGE = "You'll get a message when it's done, idle, blocked, or failed.";

export interface Agent {
  pane: string;
  name?: string;
  status: string;
}

export type WatchEvent = { kind: "status"; status: string } | { kind: "exited" };

export interface Subscription {
  close(): void;
}

export type Request =
  | { kind: "watch" }
  | { kind: "prompt"; prompt: string }
  | { kind: "keys"; keys: string[] };

export interface Backend {
  // Names the multiplexer in messages, such as `Rex`.
  title: string;
  // Prefix of the multiplexer's tools, such as `rex` in rex_read.
  tools: string;
  agentOf(target: string, signal?: AbortSignal): Promise<Agent>;
  exited(error: Error): boolean;
  // Resolve only when the stream is live. Call onFail on error or unexpected closure.
  subscribe(
    pane: string,
    onEvent: (event: WatchEvent) => void,
    onFail: (error: Error) => void,
  ): Promise<Subscription>;
  prompt(pane: string, prompt: string, signal?: AbortSignal): Promise<void>;
  keys(pane: string, keys: string[], signal?: AbortSignal): Promise<void>;
  screen(pane: string, signal?: AbortSignal): Promise<string>;
}

interface Watch {
  name?: string;
  // Waiting to tell pi about the last prompt, keys, or watch call.
  armed: boolean;
  // Worked since it was armed, so a settled state means the work finished.
  active: boolean;
  // A prompt is going out, so a settled state may still be the earlier task's.
  sending: boolean;
  // Work that starts after a finish during the send belongs to this prompt.
  restarted: boolean;
  // The call in progress returns the agent's state, so a message would repeat it.
  quiet: boolean;
  status: string;
  since: number;
  // Each arm invalidates earlier stall checks.
  arm: number;
  // Detect events that arrive during a lookup.
  events: number;
  // Keep the last report in case the agent resumes work.
  told: Told | undefined;
  // A background task or user prompt can restart the agent without pi.
  unprompted: boolean;
  subscription: Subscription;
}

type Told = "finished" | "urgent" | "stall";

// A copy of the watch that a failed call restores.
type WatchState = Pick<
  Watch,
  "name" | "armed" | "active" | "status" | "since" | "arm" | "events" | "told" | "unprompted"
>;

function snapshot(watch: Watch): WatchState {
  const { name, armed, active, status, since, arm, events, told, unprompted } = watch;

  return { name, armed, active, status, since, arm, events, told, unprompted };
}

export function label(pane: string, name: string | undefined): string {
  return name === undefined ? `\`${pane}\`` : `\`${name}\` (\`${pane}\`)`;
}

export function targetLabel(
  title: string,
  target: { kind: "agent" | "pane"; pane: string; name?: string },
): string {
  return target.kind === "agent"
    ? `${title} agent ${label(target.pane, target.name)}`
    : `pane \`${target.pane}\``;
}

export function requestOf({ prompt, keys }: { prompt?: string; keys?: string[] }): Request {
  if (prompt !== undefined && keys !== undefined) {
    throw new Error("Pass either `prompt` or `keys`, not both.");
  }

  if (keys?.length === 0) {
    throw new Error("`keys` needs at least one key.");
  }

  if (keys !== undefined) {
    return { kind: "keys", keys };
  }

  return prompt === undefined ? { kind: "watch" } : { kind: "prompt", prompt };
}

function stateColor(status: string): ThemeColor {
  if (status === "working") {
    return "accent";
  }

  if (status === "blocked") {
    return "warning";
  }

  if (status === "error") {
    return "error";
  }

  return SETTLED.has(status) ? "success" : "muted";
}

function widgetLines(
  title: string,
  rows: [string, Watch][],
  theme: Theme,
  width: number,
): string[] {
  const now = Date.now();
  const nameWidth = Math.max(...rows.map(([pane, watch]) => (watch.name ?? pane).length));

  const lines = rows.map(([pane, watch], index) => {
    const branch = theme.fg("dim", index === rows.length - 1 ? "└─" : "├─");
    const name = theme.fg("mdCode", (watch.name ?? pane).padEnd(nameWidth));
    const state = theme.fg(stateColor(watch.status), watch.status);
    const time = theme.fg("dim", ` · ${elapsed(now - watch.since)}`);

    return `${branch} ${name}  ${state}${time}`;
  });

  return [theme.fg("accent", `● ${title}`), ...lines].map((line) => truncateToWidth(line, width));
}

// An idle event may arrive before the agent receives the prompt.
function finished({ armed, active, status }: Watch): boolean {
  return armed && (URGENT.has(status) || (active && SETTLED.has(status)));
}

export function createWatcher(pi: ExtensionAPI, backend: Backend) {
  const { title, tools } = backend;
  const widget = `${tools}-agents`;
  const watches = new Map<string, Watch>();
  const queues = new Map<string, Promise<unknown>>();
  let context: ExtensionContext | undefined;
  let live = false;
  let shown = false;
  let tui: TUI | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  function agentLabel(pane: string, name: string | undefined): string {
    return `${title} agent ${label(pane, name)}`;
  }

  function tell(content: string, startsTurn = true): void {
    if (live) {
      pi.sendMessage(
        { customType: `${tools}-agent`, content, display: true },
        startsTurn ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false },
      );
    }
  }

  // Work pi didn't prompt starts no turn, so pi doesn't wait on it.
  function waiting(): [string, Watch][] {
    return [...watches].filter(([, watch]) => watch.armed && !watch.unprompted);
  }

  function hide(ui: ExtensionUIContext): void {
    clearInterval(ticker);
    ticker = undefined;
    tui = undefined;

    if (shown) {
      shown = false;
      ui.setWidget(widget, undefined);
    }
  }

  // Replacing the widget moves it to the end. Repaint it in place with the live theme.
  function refresh(): void {
    const ui = context?.ui;

    if (ui === undefined) {
      return;
    }

    if (waiting().length === 0) {
      hide(ui);

      return;
    }

    if (shown) {
      tui?.requestRender();

      return;
    }

    shown = true;
    ui.setWidget(widget, (instance, theme) => {
      tui = instance;

      return {
        render: (width: number) => widgetLines(title, waiting(), theme, width),
        invalidate: () => undefined,
      };
    });

    clearInterval(ticker);
    ticker = setInterval(() => tui?.requestRender(), 1000);
    ticker.unref();
  }

  function unwatch(pane: string): void {
    watches.get(pane)?.subscription.close();
    watches.delete(pane);
    refresh();
  }

  function settle(watch: Watch, message: string, told: Told): void {
    tell(message, !watch.unprompted);
    Object.assign(watch, { armed: false, active: false, told, unprompted: false });
    refresh();
  }

  function stop(pane: string, reason: string): void {
    const watch = watches.get(pane);

    if (watch?.armed === true) {
      tell(
        `Stopped watching ${agentLabel(pane, watch.name)}: ${reason}. Check on it with ${tools}_read.`,
        !watch.unprompted,
      );
    }

    unwatch(pane);
  }

  function reportable(pane: string, watch: Watch): boolean {
    return watches.get(pane) === watch && !watch.sending && !watch.quiet && finished(watch);
  }

  function report(pane: string, watch: Watch): boolean {
    if (!reportable(pane, watch)) {
      return false;
    }

    if (URGENT.has(watch.status)) {
      return reportNow(pane, watch);
    }

    const { events, arm } = watch;

    setTimeout(() => {
      if (watch.events === events && watch.arm === arm && reportable(pane, watch)) {
        reportNow(pane, watch);
      }
    }, SETTLE_GRACE_MS).unref();

    return false;
  }

  function reportNow(pane: string, watch: Watch): boolean {
    const again = watch.unprompted ? "worked again without a prompt from you, and " : "";

    settle(
      watch,
      `${agentLabel(pane, watch.name)} ${again}is ${watch.status}. Read its output with ${tools}_read.`,
      URGENT.has(watch.status) ? "urgent" : "finished",
    );

    return true;
  }

  // After a block, failure or stall, the agent resumes pi's prompt. After completion,
  // new work belongs to someone else and must not start a turn.
  function armAgain(watch: Watch, status: string): void {
    if (watch.told === undefined || watch.armed || status !== "working") {
      return;
    }

    Object.assign(watch, {
      armed: true,
      told: undefined,
      unprompted: watch.told === "finished",
      since: Date.now(),
      arm: watch.arm + 1,
    });
  }

  // Events from an earlier subscription of the pane don't reach a newer watch.
  function onEvent(pane: string, watch: Watch, event: WatchEvent): void {
    if (watches.get(pane) !== watch) {
      return;
    }

    if (event.kind === "exited") {
      stop(pane, "the agent exited");

      return;
    }

    watch.events += 1;
    watch.restarted ||= watch.sending && event.status === "working" && watch.status !== "working";

    armAgain(watch, event.status);

    watch.status = event.status;
    watch.active ||= event.status === "working";

    if (!report(pane, watch)) {
      refresh();
    }
  }

  async function open(pane: string): Promise<Watch> {
    const early: WatchEvent[] = [];
    let watch: Watch | undefined;
    let failure: Error | undefined;

    const subscription = await backend.subscribe(
      pane,
      (event) => {
        if (watch === undefined) {
          early.push(event);
        } else {
          onEvent(pane, watch, event);
        }
      },
      (error) => {
        if (watch === undefined) {
          failure = error;
        } else if (watches.get(pane) === watch) {
          stop(pane, error.message);
        }
      },
    );

    const created: Watch = {
      armed: false,
      active: false,
      sending: false,
      restarted: false,
      quiet: false,
      status: "unknown",
      since: 0,
      arm: 0,
      events: 0,
      told: undefined,
      unprompted: false,
      subscription,
    };

    watch = created;
    watches.set(pane, created);
    early.forEach((event) => onEvent(pane, created, event));

    if (failure !== undefined) {
      stop(pane, failure.message);

      throw failure;
    }

    return created;
  }

  // Serialize calls per key to avoid duplicate subscriptions and conflicting rollbacks.
  function serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (queues.get(key) ?? Promise.resolve()).then(task);
    // Only the caller should receive the error, not the next call.
    const tail = Promise.allSettled([result]);

    queues.set(key, tail);
    void tail.then(() => {
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    });

    return result;
  }

  function release(pane: string, watch: Watch): void {
    if (!watch.armed && watch.told === undefined && watches.get(pane) === watch) {
      unwatch(pane);
    }
  }

  // Retry the previous stall check because the failed send may have invalidated it.
  function restore(pane: string, watch: Watch, before: WatchState): void {
    const { status, events, active, ...fields } = before;

    // Work observed during the failed send still counts for the previous prompt.
    Object.assign(watch, fields, { active: active || watch.active });

    // An event during the send is newer than the status from before.
    if (watch.events === events) {
      watch.status = status;
    }

    release(pane, watch);

    if (report(pane, watch)) {
      return;
    }

    if (watch.armed && !watch.active) {
      checkStall(pane, watch);
    }

    refresh();
  }

  // An agent that never starts working would otherwise leave the model waiting forever.
  function checkStall(pane: string, watch: Watch): void {
    const arm = watch.arm;

    setTimeout(() => {
      if (watch.armed && !watch.active && watch.arm === arm && watches.get(pane) === watch) {
        settle(
          watch,
          `${agentLabel(pane, watch.name)} didn't start working within ${STALL_MS / 1000} seconds, so it may not have the prompt. Check on it with ${tools}_read.`,
          "stall",
        );
      }
    }, STALL_MS).unref();
  }

  function armWatch(watch: Watch, agent: Agent, prompted: boolean): WatchState {
    // The agent can exit, or the subscription can end, during the lookup.
    if (watches.get(agent.pane) !== watch) {
      throw new Error(
        `The watch on ${agentLabel(agent.pane, agent.name)} closed before it was armed. Call ${tools}_watch again.`,
      );
    }

    const before = snapshot(watch);

    Object.assign(watch, {
      name: agent.name,
      armed: true,
      active: agent.status === "working",
      // A busy agent may report nothing new when a prompt reaches it, so it shows as working.
      status: prompted && agent.status !== "working" ? "prompted" : agent.status,
      since: Date.now(),
      arm: watch.arm + 1,
      told: undefined,
      unprompted: false,
    });

    refresh();

    return before;
  }

  // A busy agent can finish its previous task during the send. In that case, wait for
  // fresh activity before counting an idle or done event for this prompt.
  function afterSend(pane: string, watch: Watch, busy: boolean): void {
    watch.sending = false;

    if (watches.get(pane) !== watch) {
      return;
    }

    const earlierFinish = busy && !watch.restarted;

    if (earlierFinish && watch.status !== "working" && !URGENT.has(watch.status)) {
      watch.active = false;
      watch.status = "prompted";
    }

    report(pane, watch);
  }

  async function sendPrompt(
    watch: Watch,
    agent: Agent,
    prompt: string,
    before: WatchState,
    quiet: boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    watch.sending = true;
    watch.restarted = false;
    watch.quiet = quiet;

    try {
      await backend.prompt(agent.pane, prompt, signal);
    } catch (error) {
      watch.sending = false;
      watch.quiet = false;
      restore(agent.pane, watch, before);

      throw error;
    }

    afterSend(agent.pane, watch, agent.status === "working");
  }

  // Recheck after subscribing. Events during the lookup take precedence.
  async function currentAgent(
    pane: string,
    watch: Watch,
    signal: AbortSignal | undefined,
  ): Promise<Agent> {
    const seen = watch.events;

    try {
      const agent = await backend.agentOf(pane, signal);

      signal?.throwIfAborted();

      return watch.events === seen ? agent : { ...agent, status: watch.status };
    } catch (error) {
      release(pane, watch);

      throw error;
    }
  }

  // An earlier prompt may still be pending even if the agent hasn't started work.
  async function watchAgent(
    pane: string,
    signal: AbortSignal | undefined,
  ): Promise<{ agent: Agent; pending: boolean }> {
    const watch = watches.get(pane) ?? (await open(pane));
    const agent = await currentAgent(pane, watch, signal);

    if (agent.status === "working") {
      armWatch(watch, agent, false);
    } else {
      release(pane, watch);
    }

    return { agent, pending: watch.armed };
  }

  async function watchPane(pane: string, signal: AbortSignal | undefined): Promise<string> {
    const { agent, pending } = await watchAgent(pane, signal);
    const name = agentLabel(pane, agent.name);

    const next = `${WILL_MESSAGE} End your turn or keep working.`;

    if (!pending) {
      return `${name} is ${agent.status}, so there's nothing to wait for.`;
    }

    return agent.status === "working"
      ? `Watching ${name}. ${next}`
      : `${name} is ${agent.status}, but you're already waiting on it. ${next}`;
  }

  async function promptPane(
    pane: string,
    prompt: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const watch = watches.get(pane) ?? (await open(pane));
    const agent = await currentAgent(pane, watch, signal);
    const before = armWatch(watch, agent, true);
    // Commands such as /review or /new may open a menu or finish without starting a turn.
    const command = prompt.trimStart().startsWith("/");

    await sendPrompt(watch, agent, prompt, before, command, signal);

    if (command) {
      return checkAfter(pane, "the command", () => afterCommand(pane, watch, signal));
    }

    checkStall(pane, watch);

    return `Prompted ${agentLabel(pane, agent.name)}. ${WILL_MESSAGE} End your turn or keep working.`;
  }

  async function afterCommand(
    pane: string,
    watch: Watch,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const deadline = Date.now() + STALL_MS;
    let held: WatchState | undefined;

    try {
      await sleep(KEYS_SETTLE_MS, undefined, { signal });

      while (!watch.active && watches.get(pane) === watch && Date.now() < deadline) {
        await sleep(WORK_CHECK_MS, undefined, { signal });
      }

      if (finished(watch)) {
        held = snapshot(watch);

        const told: Told = URGENT.has(watch.status) ? "urgent" : "finished";

        Object.assign(watch, { armed: false, active: false, told, unprompted: false });
      } else if (!watch.active) {
        watch.armed = false;
      }

      watch.quiet = false;
      refresh();

      return await showAgent(pane, "the command", signal);
    } catch (error) {
      afterFailedCommand(pane, watch, held);

      throw error;
    }
  }

  // pi never received the result. Restore the state before afterCommand marked it as sent.
  function afterFailedCommand(pane: string, watch: Watch, held: WatchState | undefined): void {
    watch.quiet = false;

    if (held !== undefined) {
      restore(pane, watch, held);
    } else if (!report(pane, watch) && !watch.active) {
      watch.armed = false;
      refresh();
    }
  }

  // The key result replaces any pending notification.
  async function keysPane(
    pane: string,
    keys: string[],
    signal: AbortSignal | undefined,
  ): Promise<string> {
    await withoutWatch(pane, () => backend.keys(pane, keys, signal));

    return checkAfter(pane, "the keys", async () => {
      await sleep(KEYS_SETTLE_MS, undefined, { signal });

      return showAgent(pane, "the keys", signal);
    });
  }

  // Report successful delivery even if the check fails so pi doesn't send the input twice.
  async function checkAfter(
    pane: string,
    what: string,
    check: () => Promise<string>,
  ): Promise<string> {
    try {
      return await check();
    } catch (error) {
      const watch = watches.get(pane);

      if (watch !== undefined) {
        release(pane, watch);
      }

      throw new Error(
        `Sent ${what} to ${agentLabel(pane, undefined)}, but checking on it failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  async function showAgent(
    pane: string,
    what: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    // Keys such as ctrl+c can quit the agent, which is a result, not a failure.
    const watched = await watchAgent(pane, signal).catch((cause: unknown) => {
      if (cause instanceof Error && backend.exited(cause)) {
        return undefined;
      }

      throw cause;
    });

    if (watched === undefined) {
      return `Sent ${what} to ${agentLabel(pane, undefined)}, and the agent exited.`;
    }

    const { agent, pending } = watched;
    const screen = trimRead(await backend.screen(pane, signal), SCREEN_LINES);
    const next = pending ? ` ${WILL_MESSAGE}` : "";

    return `Sent ${what} to ${agentLabel(pane, agent.name)}. It's ${agent.status}.${next} Its screen:${screen}`;
  }

  async function withoutWatch<T>(pane: string, task: () => Promise<T>): Promise<void> {
    const watch = watches.get(pane);

    if (watch === undefined) {
      await task();

      return;
    }

    const before = snapshot(watch);

    // Attribute work during this call to pi.
    Object.assign(watch, { armed: false, told: undefined });
    refresh();

    try {
      await task();
    } catch (error) {
      restore(pane, watch, before);

      throw error;
    }
  }

  function runRequest(
    pane: string,
    request: Request,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (request.kind === "prompt") {
      return promptPane(pane, request.prompt, signal);
    }

    return request.kind === "keys" ? keysPane(pane, request.keys, signal) : watchPane(pane, signal);
  }

  let uncount: (() => void) | undefined;

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    live = true;
    // A pending agent notification will start another turn.
    uncount ??= countPendingAgents(() => waiting().length);
  });

  pi.on("session_shutdown", async () => {
    live = false;
    uncount?.();
    uncount = undefined;
    [...watches.keys()].forEach(unwatch);
    context = undefined;
  });

  return { serial, unwatch, withoutWatch, runRequest, promptPane };
}
