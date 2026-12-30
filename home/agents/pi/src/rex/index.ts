/**
 * Agents report their state to Rex with OSC 7501. home/agents/default.nix links panes.lua
 * and worktree.lua into ~/.config/rex.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { defineTool } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Type, type Static, type TSchema } from "typebox";

import {
  CommandEnded,
  matchedOutput,
  text,
  trimRead,
  KEYS_SETTLE_MS,
  STALL_MS,
  createWatcher,
  label,
  requestOf,
  targetLabel,
  type Agent,
  multiplexer,
  orCleanUp,
  splitSide,
  BaseParam,
  PathParam,
  RemoveParams,
  RepoCwdParam,
  checkWorktreePlacement,
  describeWorktree,
} from "../lib/agents/index.ts";
import { CommandError, parseOutput, tildify, untildify, errorMessage } from "../lib/core/index.ts";
import {
  BlockList,
  Created,
  Lookup,
  NewSession,
  Process,
  ProgramStatus,
  REX_TIMEOUT_MS,
  RexError,
  SessionList,
  SessionView,
  type SessionWindow,
  Size,
  TERMINAL,
  WhoAmI,
  WorktreeOpened,
  WorktreeRemoved,
  WorktreeState,
  rex,
  rexJson,
  firstBlock,
  rootRecord,
  paneStatus,
  subscribe,
  type StatusRecord,
} from "./client.ts";

// A prompt is pasted, so a long one takes longer than a lookup.
const SEND_TIMEOUT_MS = 15_000;

// Capture returns the whole scrollback, which can be large.
const CAPTURE_TIMEOUT_MS = 10_000;

// Allow 11 minutes for the worktree lock, 10 for `git worktree add` and one for other work.
const WORKTREE_TIMEOUT_MS = (660 + 600 + 60) * 1000;

// Rex's default, for each request a worktree.lua action makes.
const WORKTREE_REQUEST_MS = 10_000;

// panes.lua makes a few requests per session and pane, each with REX_TIMEOUT_MS.
const LOOKUP_TIMEOUT_MS = 10_000;

const START_TIMEOUT_MS = 30_000;

const STARTUP_LINES = 20;

// Rex has no output events, so `wait_for` polls the pane.
const OUTPUT_CHECK_MS = 500;

// Back off because each check reads the whole scrollback.
const MAX_OUTPUT_CHECK_MS = 5000;

// The marker excludes shell startup output, such as direnv's, from `wait_for`.
const OUTPUT_MARK = "--- rex_run ---";

const STARTED_ENV = "PI_REX_RUN_STARTED";

// The file proves the command started even if it cleared the scrollback.
const ANNOUNCE_START = `printf '%s\\n' '${OUTPUT_MARK}'\ntouch "$${STARTED_ENV}"`;

const NOT_READY = new Map([
  ["blocked", "is blocked during startup"],
  ["error", "failed during startup"],
]);

const ownBlock = multiplexer === "rex" ? process.env.REX_BLOCK : undefined;

const CONFIG_HOME = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");

// worktree.lua refuses to remove a dirty worktree with this exit status.
const DIRTY_EXIT = 10;

// Run as a script, not as the configuration's action, which Rex stops after 30 seconds.
const WORKTREE_SCRIPT = join(CONFIG_HOME, "rex", "worktree.lua");

const PANES_SCRIPT = join(CONFIG_HOME, "rex", "panes.lua");

const SHELL_FLAVOR = `${TERMINAL}.shell`;

// `$SHELL -i -c` loads the user's aliases and functions. Rex already ran prompt hooks
// such as direnv in the parent shell.
const USER_SHELL = process.env.SHELL ?? "/bin/sh";

const REX_STATE = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "rex");

const WORKTREE_STATE = join(REX_STATE, "worktrees.json");

const KEY_ALIASES = new Map([["esc", "escape"]]);

const NAME_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";

const AgentParam = Type.String({
  description:
    "Unique live agent name, `session/name` for one in another Rex session, or the block ID of the pane hosting the agent",
});

const WatchParams = Type.Object({
  agent: AgentParam,
  prompt: Type.Optional(Type.String({ description: "Text to submit to the agent" })),
  keys: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Keys to send instead of a prompt, such as `escape` to interrupt, `enter`, or `down`. Join modifiers with `+`. `ctrl+c` can quit the agent.",
    }),
  ),
});

const SessionParam = Type.Optional(
  Type.String({
    description:
      "Rex session label or ID. Defaults to your session. A new label creates a session with only the new pane in its first tab.",
  }),
);

const TabParam = Type.Optional(
  Type.String({
    description:
      'With `placement: "split"`, the tab whose focused pane to split, by label or window ID. Default your pane, or the active tab of another `session`.',
  }),
);

const RunPlacement = Type.Optional(
  Type.Union([Type.Literal("split"), Type.Literal("tab")], {
    description:
      "`split` (default) splits your pane, or the pane that `tab` or `session` selects. `tab` opens a new tab in your session or `session`.",
  }),
);

const WorktreeFields = {
  branch: Type.Optional(
    Type.String({
      description:
        "Branch to check out. New branches start from `base`. Remote-only branches get a local tracking branch.",
    }),
  ),
  base: BaseParam,
  path: PathParam,
};

const CwdParam = Type.Optional(
  Type.String({ description: "Working directory. Default your own." }),
);

const StartParams = Type.Object({
  name: Type.String({
    pattern: NAME_PATTERN,
    description: "Unique agent name, such as `reviewer`",
  }),
  kind: Type.Optional(
    Type.String({
      description: "Agent command, such as `pi`, `claude`, or `codex`. Default `pi`.",
    }),
  ),
  prompt: Type.Optional(Type.String({ description: "First task for the agent" })),
  placement: Type.Optional(
    Type.Union([Type.Literal("split"), Type.Literal("tab"), Type.Literal("worktree")], {
      description:
        "`split` (default) splits your pane, or the pane that `tab` or `session` selects. `tab` opens a new tab in your session or `session`. `worktree` opens a git worktree of `cwd`'s repository in its own tab, or splits that tab if it's open.",
    }),
  ),
  session: SessionParam,
  tab: TabParam,
  ...WorktreeFields,
  cwd: Type.Optional(
    Type.String({
      description:
        'Working directory. Default your own. With `placement: "worktree"`, any directory in the repository.',
    }),
  ),
  args: Type.Optional(
    Type.Array(Type.String(), { description: "Arguments for the agent's own command line" }),
  ),
});

const WorktreeParams = Type.Object({ ...WorktreeFields, cwd: RepoCwdParam, session: SessionParam });

type WorktreeRequest = Static<typeof WorktreeParams> & { label?: string; command?: string[] };

const TargetParam = Type.String({
  description:
    "Agent name, `session/name` for one in another Rex session, or the block ID of any pane, such as one rex_run opened",
});

const ReadParams = Type.Object({
  target: TargetParam,
  lines: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 1000, description: "Lines to read. Default 120." }),
  ),
});

const TargetParams = Type.Object({ target: TargetParam });

const RunParams = Type.Object({
  command: Type.String({ description: "Shell command to run, in the user's shell" }),
  label: Type.Optional(
    Type.String({
      pattern: NAME_PATTERN,
      description: "Unique name for the pane, and its tab if it gets one",
    }),
  ),
  placement: RunPlacement,
  session: SessionParam,
  tab: TabParam,
  cwd: CwdParam,
  wait_for: Type.Optional(
    Type.String({
      description:
        "JavaScript regular expression to wait for in the output, such as `listening on`",
    }),
  ),
  timeout_seconds: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 600,
      description: "How long to wait for `wait_for`. Default 60.",
    }),
  ),
});

interface Pane {
  block_id: string;
  label?: string;
  // Left out for a detached pane.
  window_id?: string;
  window_label?: string;
  session_id: string;
  session_label?: string;
  // Whether the pane is in pi's own session.
  mine: boolean;
  // Only from a lookup with `agents`.
  agent?: StatusRecord;
  // Empty without `agents`.
  cwd: string;
}

// With `agents`, panes.lua also returns each session's tabs and each pane's agent and directory.
interface LookupOptions {
  agents?: boolean;
}

interface Program {
  command: string[];
  keepOpen?: boolean;
  env?: Record<string, string>;
}

type PaneLayout = ReturnType<typeof paneLayout>;

const SESSION_RESULTS = {
  "session.new_split": Created,
  "session.new_window": Created,
  "session.create": NewSession,
};

type SessionMethod = keyof typeof SESSION_RESULTS;

interface SessionParams {
  "session.new_split": {
    anchor_id: string;
    direction: "horizontal" | "vertical";
    side: "after";
    focus: boolean;
    layout: PaneLayout;
  };
  "session.new_window": { window_label: string | undefined; focus: boolean; layout: PaneLayout };
  "session.create": {
    label: string;
    initial_windows: { window_label: string | undefined; layout: PaneLayout }[];
  };
}

type LookupSession = NonNullable<Lookup["sessions"]>[number];

interface Placed {
  pane: string;
  where: string;
  // A session this process made, which a failed start kills when it's left empty.
  made?: string;
}

interface Location {
  session: string;
  anchor: string;
  // Names the tab or session when it isn't pi's own, for messages.
  elsewhere: string;
  // Whether the session is pi's own.
  mine: boolean;
}

type Target = { kind: "agent"; pane: string; name?: string } | { kind: "pane"; pane: string };

interface WorktreeActions {
  worktree_open: {
    branch?: string;
    base?: string;
    path?: string;
    cwd: string;
    session?: string;
    label?: string;
    command?: string[];
    focus: boolean;
  };
  worktree_remove: { branch?: string; path?: string; cwd: string; force: boolean };
}

class WorktreeError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// Only one check can wait for the next event at a time.
function eventCounter() {
  let count = 0;
  let wake: (() => void) | undefined;

  return {
    get count(): number {
      return count;
    },

    bump(): void {
      count += 1;
      wake?.();
    },

    async wait(seen: number, ms: number, signal: AbortSignal | undefined): Promise<void> {
      if (count !== seen) {
        return;
      }

      const woken = new AbortController();
      const signals = signal === undefined ? [woken.signal] : [signal, woken.signal];

      wake = () => woken.abort();

      try {
        await sleep(ms, undefined, { signal: AbortSignal.any(signals) });
      } catch (error) {
        if (!woken.signal.aborted) {
          throw error;
        }
      } finally {
        wake = undefined;
      }
    },
  };
}

type Exit = NonNullable<Static<typeof Process>["last_exit"]>;

function exitMessage({ exit_code: code, error }: Exit, pattern: string): string {
  const how =
    code === -1
      ? `ended without an exit status (${error ?? "no reason given"})`
      : `exited with status ${code}`;

  return `It ${how} before its output matched \`${pattern}\`. Its pane stays open with the output. Read it with rex_read, and close it with rex_close.`;
}

// If the command started and cleared the marker, all remaining output is its own.
function commandOutput(screen: string, started: boolean): string[] | undefined {
  const lines = screen.split("\n");
  const mark = lines.indexOf(OUTPUT_MARK);

  if (mark === -1) {
    return started ? lines : undefined;
  }

  return lines.slice(mark + 1);
}

// A stream failure wakes the waiter. The next check throws the error.
async function follow(pane: string) {
  const events = eventCounter();
  let failure: Error | undefined;

  const subscription = await subscribe(
    pane,
    (event) => {
      if (event.block === pane) {
        events.bump();
      }
    },
    (error) => {
      failure = error;
      events.bump();
    },
  );

  return {
    check(): number {
      if (failure !== undefined) {
        throw failure;
      }

      return events.count;
    },
    wait: (seen: number, ms: number, signal: AbortSignal | undefined) =>
      events.wait(seen, ms, signal),
    close: () => subscription.close(),
  };
}

// A done or error record can outlive its program. Check the foreground process to avoid
// sending input to the shell.
function liveRoot(
  records: StatusRecord[],
  foreground: number | undefined,
): StatusRecord | undefined {
  const root = rootRecord({ records });
  const owner = root?.owner?.pid;

  return owner !== undefined && owner === foreground ? root : undefined;
}

// `interactive` runs the user's shell setup, such as direnv, before the program. Without
// `keepOpen`, Rex closes the pane when the program exits, unless it fails quickly.
function paneLayout(name: string | undefined, cwd: string, program: Program | undefined) {
  const options =
    program === undefined
      ? { cwd }
      : {
          cwd,
          command: program.command,
          interactive: true,
          exit: program.keepOpen === true ? { on_completion: false } : undefined,
          env: program.env,
        };

  return { block: { flavor: SHELL_FLAVOR, label: name, options } };
}

function cwdOf(pwd: string | undefined): string {
  if (pwd === undefined) {
    return "";
  }

  if (!pwd.startsWith("file://")) {
    return tildify(pwd);
  }

  // OSC 7 URLs carry the host, which fileURLToPath rejects on macOS.
  // A malformed URL shouldn't fail the whole listing.
  try {
    return tildify(decodeURIComponent(new URL(pwd).pathname));
  } catch {
    return pwd;
  }
}

function qualified(pane: Pane): string {
  return `${pane.session_label ?? pane.session_id}/${pane.label ?? pane.block_id}`;
}

function tabIn(
  { windows, active_window_id: active }: Static<typeof SessionView>,
  named: string,
  tab: string | undefined,
): SessionWindow {
  const [window, ...others] = (windows ?? []).filter((one) =>
    tab === undefined ? one.window_id === active : one.window_id === tab || one.label === tab,
  );

  if (window === undefined || others.length > 0) {
    const why = window === undefined ? "No tab" : "Several tabs";

    throw new Error(`${why} of ${named} ${tab === undefined ? "is active" : `is \`${tab}\``}.`);
  }

  return window;
}

// worktree.lua creates the file when it opens its first tab.
async function worktreeTabs(): Promise<Map<string, { path: string; branch?: string }>> {
  const json = await readFile(WORKTREE_STATE, "utf8").catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }

    throw cause;
  });

  if (json === undefined) {
    return new Map();
  }

  return new Map(Object.entries(parseOutput(WorktreeState, json, tildify(WORKTREE_STATE)).windows));
}

async function unlessGone<T>(task: Promise<T>): Promise<T | undefined> {
  return task.catch((cause: unknown) => {
    if (cause instanceof RexError && cause.notFound) {
      return undefined;
    }

    throw cause;
  });
}

// The label for a new session, when no session has it. An ID or a tab must name one that exists.
function newSessionLabel(sessionLabel: string, tab?: string): string {
  if (sessionLabel.startsWith("session:")) {
    throw new Error(`No Rex session is \`${sessionLabel}\`.`);
  }

  if (tab !== undefined) {
    throw new Error(`No Rex session is \`${sessionLabel}\`, so it has no tab \`${tab}\`.`);
  }

  return sessionLabel;
}

function tabHeading(pane: Pane, worktrees: Map<string, { path: string; branch?: string }>): string {
  if (pane.window_id === undefined) {
    return "Detached panes";
  }

  const worktree = worktrees.get(pane.window_id);
  const shows = worktree === undefined ? "" : `, ${describeWorktree(worktree)}`;

  return `Tab \`${pane.window_label ?? "-"}\` (${pane.window_id}${shows})`;
}

function sessionPanes(one: LookupSession, mine: boolean): Pane[] {
  const windows = one.windows ?? [];
  const order = new Map(windows.map((window, index) => [window.window_id, index]));
  const labels = new Map(windows.map((window) => [window.window_id, window.label]));

  const rank = (window?: string) =>
    window === undefined ? windows.length : (order.get(window) ?? windows.length);

  return (one.blocks ?? [])
    .toSorted((a, b) => rank(a.window_id) - rank(b.window_id))
    .map((block): Pane => ({
      block_id: block.block_id,
      label: block.label,
      window_id: block.window_id,
      window_label: block.window_id === undefined ? undefined : labels.get(block.window_id),
      session_id: one.session_id,
      session_label: one.label,
      mine,
      agent: liveRoot(block.records ?? [], block.foreground?.pid),
      // Agents that run without a shell lack an OSC 7 directory.
      cwd: cwdOf(block.pwd ?? block.foreground?.cwd),
    }));
}

// A block ID also names the session that holds the block.
function inSession(pane: string): string[] {
  return ["-s", pane];
}

async function checkInstalled(script: string, what: string): Promise<void> {
  await access(script).catch((cause: unknown) => {
    throw new Error(
      `${tildify(script)} isn't installed, so Rex can't ${what}. Apply the home-manager configuration.`,
      { cause },
    );
  });
}

function agentTree(
  rows: { pane: Pane; line: string }[],
  worktrees: Map<string, { path: string; branch?: string }>,
): string {
  const lines: string[] = [];
  let lastSession: string | undefined;
  let lastTab: string | undefined;

  for (const { pane, line } of rows) {
    if (pane.session_id !== lastSession) {
      const yours = pane.mine ? ", yours" : "";

      lines.push(`Session \`${pane.session_label ?? "-"}\` (${pane.session_id}${yours})`);
      lastSession = pane.session_id;
      lastTab = undefined;
    }

    const tab = tabHeading(pane, worktrees);

    if (tab !== lastTab) {
      lines.push(`  ${tab}`);
      lastTab = tab;
    }

    lines.push(`    ${line}`);
  }

  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  if (ownBlock === undefined) {
    return;
  }

  // Copy to the device running the Rex app, not the host.
  process.env.PI_CLIPBOARD_OSC52 ??= "1";

  const own = ownBlock;

  // Reserve agent names during worktree creation.
  const reserved = new Set<string>();

  // Keep sessions alive while calls open panes.
  const opening = new Map<string, number>();

  const madeHere = new Set<string>();

  function run(args: string[], timeout?: number, signal?: AbortSignal): Promise<string> {
    return rex(pi, args, timeout, signal);
  }

  // Rex sets only REX_BLOCK. Look up the session each time because tabs can move.
  async function ownSession(signal?: AbortSignal): Promise<string> {
    const args = ["whoami", "--json"];

    return (await rexJson(pi, WhoAmI, args, REX_TIMEOUT_MS, signal)).session_id;
  }

  async function sessions(signal?: AbortSignal) {
    return (await rexJson(pi, SessionList, ["ls", "--json"], REX_TIMEOUT_MS, signal)).sessions;
  }

  function view(id: string, signal?: AbortSignal) {
    const args = ["api", "call", "session.view", JSON.stringify({ session_id: id })];

    return rexJson(pi, SessionView, args, REX_TIMEOUT_MS, signal);
  }

  async function panes(options: LookupOptions, signal?: AbortSignal): Promise<Pane[]> {
    await checkInstalled(PANES_SCRIPT, "look up panes");

    const call = ["do", ...inSession(own), "-b", own, PANES_SCRIPT];
    const args = [...call, "--args", JSON.stringify(options)];
    const found = await rexJson(pi, Lookup, args, LOOKUP_TIMEOUT_MS, signal, REX_TIMEOUT_MS);
    const all = found.sessions ?? [];

    const ordered = [
      ...all.filter((one) => one.session_id === found.session_id),
      ...all.filter((one) => one.session_id !== found.session_id),
    ];

    return ordered.flatMap((one) => sessionPanes(one, one.session_id === found.session_id));
  }

  // Rex allows duplicate labels. Prefer pi's session for bare names. Skip status lookups
  // so a failure in one pane can't hide another.
  async function blockOf(target: string, signal?: AbortSignal): Promise<Pane> {
    const all = await panes({}, signal);
    const slash = target.lastIndexOf("/");
    const inOne = slash === -1 ? undefined : target.slice(0, slash);
    const name = slash === -1 ? target : target.slice(slash + 1);

    // Use the block ID for labels set in Rex that contain `:`.
    const byId = name.includes(":");

    const matches = all.filter(
      (pane) =>
        (byId ? pane.block_id === name : pane.label === name) &&
        (inOne === undefined || pane.session_label === inOne || pane.session_id === inOne),
    );

    const mine = matches.filter((pane) => pane.mine);
    const [found, ...others] = inOne === undefined && mine.length > 0 ? mine : matches;

    if (found === undefined) {
      throw new RexError(
        `No Rex session has a pane \`${target}\`. List agents with rex_agents.`,
        true,
      );
    }

    if (others.length > 0) {
      const names = [found, ...others].map((pane) => `\`${qualified(pane)}\` (${pane.block_id})`);

      throw new Error(
        `Several panes are named \`${target}\`: ${names.join(", ")}. Use \`session/name\` or a block ID.`,
      );
    }

    return found;
  }

  function programStatus(pane: string, signal?: AbortSignal) {
    const call = ["block", "call", ...inSession(pane), "-b", pane, "program_status"];

    return rexJson(pi, ProgramStatus, call, REX_TIMEOUT_MS, signal);
  }

  function processOf(pane: string, signal?: AbortSignal) {
    const call = ["block", "call", ...inSession(pane), "-b", pane, "process"];

    return rexJson(pi, Process, call, REX_TIMEOUT_MS, signal);
  }

  async function paneState(
    pane: string,
    signal?: AbortSignal,
  ): Promise<{ agent?: StatusRecord; exited: boolean }> {
    const [{ records }, process] = await Promise.all([
      programStatus(pane, signal),
      processOf(pane, signal),
    ]);

    const agent = liveRoot(records, process.foreground?.pid);
    const exit = process.last_exit ?? undefined;

    return { agent, exited: exit !== undefined };
  }

  async function stateOf(pane: string, signal?: AbortSignal): Promise<string | undefined> {
    return (await paneState(pane, signal)).agent?.state;
  }

  async function agentOf(target: string, signal?: AbortSignal): Promise<Agent> {
    const { block_id: pane, label: name } = await blockOf(target, signal);
    const status = await stateOf(pane, signal);

    if (status === undefined) {
      throw new RexError(
        `Pane ${label(pane, name)} runs no agent that reports its state to Rex. List agents with rex_agents.`,
        true,
      );
    }

    return { pane, name, status };
  }

  // Paste multiline prompts as one message.
  async function submit(pane: string, prompt: string, signal?: AbortSignal): Promise<void> {
    const event = { type: "paste", payload: { text: prompt } };
    const params = JSON.stringify({ block_id: pane, event });
    const call = ["api", "call", ...inSession(pane), "block.event", params];

    await run(call, SEND_TIMEOUT_MS, signal);
    await run(["send-key", ...inSession(pane), "-b", pane, "enter"], SEND_TIMEOUT_MS, signal);
  }

  function capture(pane: string, signal: AbortSignal | undefined): Promise<string> {
    const args = ["capture", ...inSession(pane), "-b", pane, "--trim", "--unwrap"];

    return run(args, CAPTURE_TIMEOUT_MS, signal);
  }

  const { serial, unwatch, withoutWatch, runRequest, promptPane } = createWatcher(pi, {
    title: "Rex",
    tools: "rex",
    agentOf,
    exited: (error) => error instanceof RexError && error.notFound,
    // Events report only changes. Without the initial records, closing a dialog can leave
    // the agent marked as blocked.
    subscribe: async (pane, onEvent, onFail) => {
      const status = paneStatus();

      const subscription = await subscribe(
        pane,
        (event) => {
          const update = event.block === pane ? status.update(event) : undefined;

          if (update !== undefined) {
            onEvent(update);
          }
        },
        onFail,
      );

      const { records } = await orCleanUp(
        () => programStatus(pane),
        async () => subscription.close(),
        "Closing the event stream",
      );

      status.seed(records);

      return subscription;
    },
    prompt: submit,
    keys: async (pane, keys, signal) => {
      const sent = keys.map((key) => KEY_ALIASES.get(key) ?? key);

      await run(["send-key", ...inSession(pane), "-b", pane, ...sent], SEND_TIMEOUT_MS, signal);
    },
    screen: capture,
  });

  // Hidden sessions report 80x24 regardless of display size. Only check sizes in pi's
  // session, which the user usually sees.
  async function splitDirection(
    { anchor, mine }: Location,
    signal: AbortSignal | undefined,
  ): Promise<"horizontal" | "vertical"> {
    if (!mine) {
      return "horizontal";
    }

    const args = ["block", "call", ...inSession(anchor), "-b", anchor, "size"];
    const { columns, rows } = await rexJson(pi, Size, args, REX_TIMEOUT_MS, signal);
    const pane = anchor === own ? undefined : `Pane ${anchor}`;

    return splitSide(columns, rows, "rex", pane) === "right" ? "horizontal" : "vertical";
  }

  function sessionCall<M extends SessionMethod>(
    session: string | undefined,
    method: M,
    params: SessionParams[M],
    signal: AbortSignal | undefined,
  ): Promise<Static<(typeof SESSION_RESULTS)[M]>> {
    const scope = session === undefined ? [] : ["-s", session];
    const args = ["api", "call", ...scope, method, JSON.stringify(params)];

    return rexJson(pi, SESSION_RESULTS[method], args, REX_TIMEOUT_MS, signal);
  }

  async function findSession(
    target: string,
    signal: AbortSignal | undefined,
  ): Promise<{ id: string; named: string } | undefined> {
    const all = await sessions(signal);
    const byId = all.find((one) => one.session_id === target);

    const [found, ...others] =
      byId === undefined ? all.filter((one) => one.label === target) : [byId];

    if (found === undefined) {
      return undefined;
    }

    if (others.length > 0) {
      const ids = [found, ...others].map((one) => one.session_id).join(", ");

      throw new Error(`Several Rex sessions are named \`${target}\`: ${ids}. Use a session ID.`);
    }

    return { id: found.session_id, named: `session \`${found.label ?? found.session_id}\`` };
  }

  async function tabAnchor(
    id: string,
    named: string,
    tab: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ anchor: string; tabName: string }> {
    const window = tabIn(await view(id, signal), named, tab);
    const tabName = window.label ?? window.window_id;
    const anchor = window.focused_block_id ?? window.layers?.[0]?.blocks?.[0]?.block_id;

    if (anchor === undefined) {
      throw new Error(`Tab \`${tabName}\` of ${named} has no pane to split.`);
    }

    return { anchor, tabName };
  }

  async function ownLocation(
    params: { tab?: string },
    placement: "split" | "tab" | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Location> {
    const ownId = await ownSession(signal);

    if (params.tab === undefined) {
      return { session: ownId, anchor: own, elsewhere: "", mine: true };
    }

    const found = await findSession(ownId, signal);

    if (found === undefined) {
      throw new Error(`pi's own Rex session ${ownId} is gone.`);
    }

    return placeIn(found, ownId, { ...params, placement }, signal);
  }

  // An empty session has no pane to split.
  async function placementIn(
    id: string,
    ownId: string,
    tab: string | undefined,
    placement: "split" | "tab" | undefined,
    signal: AbortSignal | undefined,
  ): Promise<"split" | "tab" | undefined> {
    if (placement === "tab" || tab !== undefined || id === ownId) {
      return placement;
    }

    const args = ["block", "ls", "-s", id, "--json"];
    const { blocks } = await rexJson(pi, BlockList, args, REX_TIMEOUT_MS, signal);
    const terminals = (blocks ?? []).filter((block) => block.creator_name === TERMINAL);

    return terminals.length === 0 ? "tab" : placement;
  }

  async function placeIn(
    { id, named }: { id: string; named: string },
    ownId: string,
    params: { tab?: string; placement?: string },
    signal: AbortSignal | undefined,
  ): Promise<Location> {
    const mine = id === ownId;
    const ofSession = mine ? "" : ` of ${named}`;

    if (params.placement === "tab") {
      if (params.tab !== undefined) {
        throw new Error('`tab` names a tab to split, so it needs `placement: "split"`.');
      }

      return { session: id, anchor: own, elsewhere: ofSession, mine };
    }

    if (params.tab === undefined && mine) {
      return { session: id, anchor: own, elsewhere: "", mine };
    }

    const { anchor, tabName } = await tabAnchor(id, named, params.tab, signal);

    return { session: id, anchor, elsewhere: ` in tab \`${tabName}\`${ofSession}`, mine };
  }

  // Serialize splits so each uses the latest layout.
  function splitPane(
    name: string | undefined,
    where: Location,
    cwd: string,
    program: Program | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const { anchor } = where;

    return serial(`split ${anchor}`, async () => {
      const params: SessionParams["session.new_split"] = {
        anchor_id: anchor,
        direction: await splitDirection(where, signal),
        side: "after",
        focus: false,
        layout: paneLayout(name, cwd, program),
      };

      const created = await sessionCall(where.session, "session.new_split", params, signal);

      return firstBlock(created);
    });
  }

  async function createTab(
    name: string | undefined,
    where: Location,
    cwd: string,
    program: Program | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const params = { window_label: name, focus: false, layout: paneLayout(name, cwd, program) };
    const created = await sessionCall(where.session, "session.new_window", params, signal);

    return firstBlock(created);
  }

  // Callers hold the session lock, so no other call has opened a pane here yet.
  async function createSession(
    name: string | undefined,
    sessionLabel: string,
    cwd: string,
    program: Program | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ session: string; pane: string }> {
    const window = { window_label: name, layout: paneLayout(name, cwd, program) };
    const params = { label: sessionLabel, initial_windows: [window] };
    const created = await sessionCall(undefined, "session.create", params, signal);
    const [first] = created.initial_windows;

    if (first === undefined) {
      throw new Error(`Rex created session \`${sessionLabel}\` without a tab.`);
    }

    madeHere.add(created.session_id);

    return { session: created.session_id, pane: firstBlock(first) };
  }

  // Wait for dropSession so a pane can't open between the empty check and the kill.
  async function holdOpen(id: string): Promise<() => void> {
    await serial(`drop ${id}`, async () => {
      opening.set(id, (opening.get(id) ?? 0) + 1);
    });

    return () => {
      const left = (opening.get(id) ?? 0) - 1;

      if (left > 0) {
        opening.set(id, left);
      } else {
        opening.delete(id);
      }
    };
  }

  // Only calls in this process that name the session count as pending. Other processes
  // and worktree calls without `session` can still lose the session as they open a pane.
  async function dropSession(id: string, pane: string | undefined): Promise<void> {
    if (pane !== undefined) {
      await closePane(pane);
    }

    // Killing the session would also close nonterminal blocks such as tunnels.
    await serial(`drop ${id}`, async () => {
      const args = ["block", "ls", "-s", id, "--json"];
      const listed = await unlessGone(rexJson(pi, BlockList, args));

      if (listed !== undefined && (listed.blocks ?? []).length === 0 && !opening.has(id)) {
        await unlessGone(run(["kill", id]));
      }
    });
  }

  function orRemove<T>(pane: string, made: string | undefined, task: () => Promise<T>): Promise<T> {
    return made === undefined
      ? orClose(pane, task)
      : orCleanUp(task, () => dropSession(made, pane), `Closing session ${made}`);
  }

  // Lock by session name so parallel calls create the session only once.
  async function placePane(
    name: string | undefined,
    placement: "split" | "tab" | undefined,
    params: { session?: string; tab?: string },
    cwd: string,
    program: Program | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Placed> {
    const wanted = params.session;

    if (wanted === undefined) {
      const where = await ownLocation(params, placement, signal);

      return withName(name, () => openPane(name, placement, where, cwd, program, signal), signal);
    }

    return serial(`session ${wanted}`, async () => {
      const held = await heldSession(wanted, signal);

      if (held !== undefined) {
        const { found, release } = held;

        try {
          const ownId = await ownSession(signal);
          const into = await placementIn(found.id, ownId, params.tab, placement, signal);
          const where = await placeIn(found, ownId, { ...params, placement: into }, signal);

          const placed = await withName(
            name,
            () => openPane(name, into, where, cwd, program, signal),
            signal,
          );

          return { ...placed, made: madeHere.has(found.id) ? found.id : undefined };
        } finally {
          release();
        }
      }

      const sessionLabel = newSessionLabel(wanted, params.tab);

      return withName(
        name,
        async () => {
          const created = await createSession(name, sessionLabel, cwd, program, signal);

          return {
            pane: created.pane,
            where: `the new session \`${sessionLabel}\``,
            made: created.session,
          };
        },
        signal,
      );
    });
  }

  // Rex doesn't keep labels unique, so parallel calls check and take a name one at a time.
  function withName(
    name: string | undefined,
    open: () => Promise<Placed>,
    signal: AbortSignal | undefined,
  ): Promise<Placed> {
    if (name === undefined) {
      return open();
    }

    return serial("names", async () => {
      await checkName(name, signal);

      return open();
    });
  }

  async function openPane(
    name: string | undefined,
    placement: "split" | "tab" | undefined,
    where: Location,
    cwd: string,
    program: Program | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Placed> {
    return placement === "tab"
      ? {
          pane: await createTab(name, where, cwd, program, signal),
          where: `a new tab${where.elsewhere}`,
        }
      : {
          pane: await splitPane(name, where, cwd, program, signal),
          where: `a new pane${where.elsewhere}`,
        };
  }

  // Require unique names across sessions so bare names work everywhere.
  async function checkName(name: string, signal: AbortSignal | undefined): Promise<void> {
    if (reserved.has(name)) {
      throw new Error(
        `A Rex agent named \`${name}\` is starting in a worktree. Pick another name.`,
      );
    }

    const taken = (await panes({}, signal)).find((pane) => pane.label === name);

    if (taken !== undefined) {
      throw new Error(
        `A Rex pane named \`${name}\` already exists, \`${qualified(taken)}\` (${taken.block_id}). Pick another name.`,
      );
    }
  }

  // The pane may have closed when its program exited.
  function orClose<T>(pane: string, task: () => Promise<T>): Promise<T> {
    return orCleanUp(task, () => closePane(pane), `Closing pane ${pane}`);
  }

  async function closePane(pane: string): Promise<void> {
    await unlessGone(run(["block", "close", ...inSession(pane), pane]));
  }

  // Run as pi's pane so worktree.lua uses pi's tab and directory.
  async function worktreeAction<A extends keyof WorktreeActions, T extends TSchema>(
    schema: T,
    action: A,
    args: WorktreeActions[A],
    signal: AbortSignal | undefined,
  ): Promise<Static<T>> {
    await checkInstalled(WORKTREE_SCRIPT, "manage worktrees");

    const call = ["do", ...inSession(own), "-b", own, WORKTREE_SCRIPT, "--action", action];
    const argv = [...call, "--args", JSON.stringify(args)];

    const stdout = await rex(pi, argv, WORKTREE_TIMEOUT_MS, signal, WORKTREE_REQUEST_MS).catch(
      (cause: unknown) => {
        const failed = cause instanceof Error ? cause.cause : undefined;

        throw failed instanceof CommandError && !failed.killed && failed.stderr !== ""
          ? new WorktreeError(failed.stderr.replace(/^Error: /, ""), failed.exitCode, { cause })
          : cause;
      },
    );

    return parseOutput(schema, stdout, action);
  }

  // worktree_open can take minutes. Keep the session alive with holdOpen outside the lock.
  async function openWorktree(
    request: WorktreeRequest,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<{ opened: Static<typeof WorktreeOpened>; made?: string }> {
    const wanted = request.session;

    if (wanted === undefined) {
      return { opened: await worktreeOpen(request, undefined, cwd, signal) };
    }

    const { id, shell, release } = await serial(`session ${wanted}`, () =>
      worktreeSession(wanted, cwd, signal),
    );

    const open = async () => {
      try {
        return await worktreeOpen(request, id, cwd, signal);
      } finally {
        release();
      }
    };

    if (!madeHere.has(id)) {
      return { opened: await open() };
    }

    const drop = () => dropSession(id, shell);
    const opened = await orCleanUp(open, drop, `Closing session ${id}`);

    // The new session may be empty if another session already has the worktree tab.
    if (shell !== undefined) {
      await (opened.block_id === undefined ? drop() : orClose(opened.block_id, drop));
    }

    return { opened, made: opened.session_id === id ? id : undefined };
  }

  // worktree.lua needs an existing session. Start a temporary shell and count the call
  // under the lock so dropSession can't kill the session before worktree_open starts.
  async function worktreeSession(
    wanted: string,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<{ id: string; shell?: string; release: () => void }> {
    const held = await heldSession(wanted, signal);

    if (held !== undefined) {
      return { id: held.found.id, release: held.release };
    }

    const created = await createSession(undefined, newSessionLabel(wanted), cwd, undefined, signal);

    return { id: created.session, shell: created.pane, release: await holdOpen(created.session) };
  }

  // Recheck because dropSession can kill the session while holdOpen waits.
  async function heldSession(
    wanted: string,
    signal: AbortSignal | undefined,
  ): Promise<{ found: { id: string; named: string }; release: () => void } | undefined> {
    const found = await findSession(wanted, signal);

    if (found === undefined) {
      return undefined;
    }

    const release = await holdOpen(found.id);

    const again = await orCleanUp(
      () => findSession(wanted, signal),
      async () => release(),
      `Releasing session ${found.id}`,
    );

    if (again?.id === found.id) {
      return { found, release };
    }

    release();

    return undefined;
  }

  async function worktreeOpen(
    request: WorktreeRequest,
    inSessionId: string | undefined,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<Static<typeof WorktreeOpened>> {
    const { branch, base, path, label: name, command } = request;

    const args = {
      branch,
      base,
      path: path === undefined ? undefined : resolve(cwd, untildify(path)),
      cwd,
      session: inSessionId,
      label: name,
      command,
      focus: false,
    };

    return worktreeAction(WorktreeOpened, "worktree_open", args, signal);
  }

  // Rex leaves the pane open on early failure. Capture the error before cleanup.
  async function startupExit(pane: string, cause?: unknown): Promise<Error> {
    let screen: string | undefined;

    try {
      screen = await unlessGone(capture(pane, undefined));
    } catch (error) {
      throw new Error(
        `The agent exited during startup, and reading its pane failed: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    const output =
      screen === undefined || screen.trim() === "" ? "" : trimRead(screen, STARTUP_LINES);

    return new Error(`The agent exited during startup.${output}`, { cause });
  }

  function startupState(
    pane: string,
    signal: AbortSignal | undefined,
  ): Promise<{ agent?: StatusRecord; exited: boolean; cause?: unknown }> {
    return paneState(pane, signal).catch((cause: unknown) => {
      if (cause instanceof RexError && cause.notFound) {
        return { exited: true, cause };
      }

      throw cause;
    });
  }

  // Subscribe before checking to catch later changes. A startup dialog can delay the first state.
  async function firstState(
    pane: string,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const followed = await follow(pane);
    const deadline = Date.now() + START_TIMEOUT_MS;

    try {
      for (;;) {
        const seen = followed.check();
        const { agent, exited, cause } = await startupState(pane, signal);

        if (agent !== undefined) {
          return agent.state;
        }

        if (exited) {
          throw await startupExit(pane, cause);
        }

        const left = deadline - Date.now();

        if (left <= 0) {
          return undefined;
        }

        await followed.wait(seen, left, signal);
      }
    } finally {
      followed.close();
    }
  }

  async function targetOf(
    target: string,
    signal: AbortSignal | undefined,
  ): Promise<{ target: Target; found: Pane }> {
    const found = await blockOf(target, signal);
    const { block_id: pane, label: name } = found;
    const { agent } = await paneState(pane, signal);

    return agent === undefined
      ? { target: { kind: "pane", pane }, found }
      : { target: { kind: "agent", pane, name }, found };
  }

  // Check exit before capture to include the last output. Check the start file before
  // capture so a screen from before startup never counts as cleared.
  async function readOutput(
    pane: string,
    startFile: string,
    pattern: RegExp,
    signal: AbortSignal | undefined,
  ): Promise<{ output?: string[]; exit?: Exit }> {
    try {
      const exit = (await processOf(pane, signal)).last_exit ?? undefined;
      const started = existsSync(startFile);
      const screen = await capture(pane, signal);

      return { output: commandOutput(screen, started), exit };
    } catch (cause) {
      throw cause instanceof RexError && cause.notFound
        ? new CommandEnded(`Its pane closed before its output matched \`${pattern.source}\`.`, {
            cause,
          })
        : cause;
    }
  }

  async function waitOutput(
    pane: string,
    startFile: string,
    pattern: RegExp,
    seconds: number,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const followed = await follow(pane);
    const deadline = Date.now() + seconds * 1000;
    let delay = OUTPUT_CHECK_MS;

    try {
      for (;;) {
        const seen = followed.check();
        const { output, exit } = await readOutput(pane, startFile, pattern, signal);
        const line = output?.find((one) => pattern.test(one));

        if (line !== undefined) {
          return line;
        }

        if (exit !== undefined) {
          throw new CommandEnded(exitMessage(exit, pattern.source));
        }

        const left = deadline - Date.now();

        if (left <= 0) {
          throw new Error(`no line matched \`${pattern.source}\` within ${seconds} seconds`);
        }

        await followed.wait(seen, Math.min(delay, left), signal);
        delay = Math.min(delay * 2, MAX_OUTPUT_CHECK_MS);
      }
    } finally {
      followed.close();
    }
  }

  async function startRun(
    params: Static<typeof RunParams>,
    cwd: string,
    { script, env }: { script: string; env?: Record<string, string> },
    signal: AbortSignal | undefined,
  ): Promise<{ pane: string; running: string }> {
    const program = { command: [USER_SHELL, "-i", "-c", script], keepOpen: true, env };

    const { pane, where } = await placePane(
      params.label,
      params.placement,
      params,
      cwd,
      program,
      signal,
    );

    return { pane, running: `Running \`${params.command}\` in pane \`${pane}\`, in ${where}.` };
  }

  async function runAndWait(
    params: Static<typeof RunParams>,
    pattern: RegExp,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "pi-rex-run-"));
    const startFile = join(dir, "started");
    const script = `${ANNOUNCE_START}\n${params.command}`;

    try {
      const started = { script, env: { [STARTED_ENV]: startFile } };
      const { pane, running } = await startRun(params, cwd, started, signal);
      const seconds = params.timeout_seconds ?? 60;

      return await matchedOutput(running, pattern.source, "rex", () =>
        waitOutput(pane, startFile, pattern, seconds, signal),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function runInPane(
    params: Static<typeof RunParams>,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (params.wait_for !== undefined) {
      return runAndWait(params, new RegExp(params.wait_for), cwd, signal);
    }

    const { running } = await startRun(params, cwd, { script: params.command }, signal);

    return `${running} The pane stays open with its output after it exits. Read it with rex_read, and close it with rex_close.`;
  }

  // The worktree tab may belong to another session.
  async function sessionNote(id: string, signal: AbortSignal | undefined): Promise<string> {
    if (id === (await ownSession(signal))) {
      return "";
    }

    const found = (await sessions(signal)).find((one) => one.session_id === id);

    return ` of session \`${found?.label ?? id}\``;
  }

  async function worktreePane(
    params: Static<typeof StartParams>,
    command: string[],
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<Placed> {
    if (params.tab !== undefined) {
      throw new Error('`tab` names a tab to split, so it needs `placement: "split"`.');
    }

    const request = { ...params, label: params.name, command };
    const { opened, made } = await openWorktree(request, cwd, signal);
    const pane = opened.block_id;

    if (pane === undefined) {
      throw new Error(`worktree_open opened ${describeWorktree(opened)} but started no pane.`);
    }

    const tab = opened.tab === "new" ? "a new tab" : "its open tab";
    const fresh = opened.created ? "the new" : "the";
    const elsewhere = await orRemove(pane, made, () => sessionNote(opened.session_id, signal));

    return { pane, where: `${tab}${elsewhere} for ${fresh} ${describeWorktree(opened)}`, made };
  }

  async function inWorktree(
    params: Static<typeof StartParams>,
    command: string[],
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<Placed> {
    const { name } = params;

    await serial("names", async () => {
      await checkName(name, signal);
      reserved.add(name);
    });

    try {
      return await worktreePane(params, command, cwd, signal);
    } finally {
      reserved.delete(name);
    }
  }

  async function startAgent(
    params: Static<typeof StartParams>,
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<{ pane: string; started: string; state: string | undefined }> {
    const kind = params.kind ?? "pi";
    const command = [kind, ...(params.args ?? [])];
    const { placement } = params;

    checkWorktreePlacement(params);

    // Reserve the name without blocking other starts during `git worktree add`.
    const { pane, where, made } =
      placement === "worktree"
        ? await inWorktree(params, command, cwd, signal)
        : await placePane(params.name, placement, params, cwd, { command }, signal);

    const started = `Started ${kind} agent ${label(pane, params.name)} in ${where}.`;
    const state = await orRemove(pane, made, () => firstState(pane, signal));

    return { pane, started, state };
  }

  const startTool = defineTool({
    name: "rex_start",
    label: "Rex Start",
    description:
      "Start a coding agent beside your Rex pane, in a new tab, in another or new session, or in a git worktree tab. Optionally send a first task. Prompts notify you when the agent is done, idle, blocked, or failed. Prompts starting with `/` return the state and screen instead, as in rex_watch. Focus stays put. The pane closes when the agent exits.",
    promptSnippet:
      "Start an agent in a new Rex pane, tab, or worktree, with an optional first task",
    promptGuidelines: [
      "Use the rex_* tools to run agents and commands in Rex panes instead of the rex CLI.",
      'Start Rex agents with rex_start, with a short unique name and the first task as `prompt`. Use `placement: "tab"` only when the user asks for a tab, `session` or `tab` only when the user names one, and `placement: "worktree"` when the agent should work on its own branch.',
      "To open a pane in a new Rex session, pass its label as `session` to rex_start, rex_run, or rex_worktree.",
      'Give work in a git worktree to a Rex agent, not the subagent tool. Start it with rex_start and `placement: "worktree"`, with `branch` for a new or existing worktree or `path` for an existing one. Give work in one checkout to subagents unless the user asks for a Rex agent.',
    ],
    parameters: StartParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = resolve(ctx.cwd, untildify(params.cwd ?? "."));
      const { pane, started, state } = await startAgent(params, cwd, signal);

      const problem =
        state === undefined ? "hasn't reported that it's ready" : NOT_READY.get(state);

      if (problem !== undefined) {
        return text(
          `${started} It ${problem}, so it didn't get a prompt. Read it with rex_read, and ask the user what to do.`,
        );
      }

      const { prompt } = params;

      if (prompt === undefined) {
        return text(`${started} Give it a task with rex_watch.`);
      }

      // The agent runs even if its first prompt fails, so the error says where.
      try {
        return text(`${started} ${await serial(pane, () => promptPane(pane, prompt, signal))}`);
      } catch (error) {
        throw new Error(`${started} Its first prompt failed: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    },
  });

  const worktreeTool = defineTool({
    name: "rex_worktree",
    label: "Rex Worktree",
    description:
      'Create a git worktree, or open an existing one by `path` or `branch`, in its own Rex tab. It starts no agent, so a new tab has only a shell. Your own tools stay in your directory. A new worktree goes in the directory ~/.config/rex/worktree.json sets. For changes on a branch, use rex_start with `placement: "worktree"` instead, which starts an agent in the worktree\'s tab.',
    promptSnippet: "Open a git worktree in a Rex tab to read it yourself",
    promptGuidelines: [
      "Use rex_worktree, rex_start, and rex_worktree_remove instead of `git worktree add` or `git worktree remove` so each worktree gets a Rex tab. This includes PR reviews.",
      "Use rex_worktree only to read a branch, such as a PR branch. Use absolute paths. Don't edit the worktree. Relative paths point to your own checkout.",
    ],
    parameters: WorktreeParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = resolve(ctx.cwd, untildify(params.cwd ?? "."));
      const { opened } = await openWorktree(params, cwd, signal);
      const how = opened.created ? "Created" : "Opened the existing";
      const tab = opened.tab === "new" ? "a new Rex tab with only a shell" : "its open Rex tab";
      const elsewhere = await sessionNote(opened.session_id, signal);

      return text(
        `${how} ${describeWorktree(opened)}, in ${tab} ${opened.window_id}${elsewhere}. Your tools still run in ${tildify(ctx.cwd)}, so relative paths and bash change that checkout, not the worktree. To make changes there, start an agent with rex_start, \`placement: "worktree"\`, this \`path\`, and the task as \`prompt\`. To read it yourself, use absolute paths under ${tildify(opened.path)}.`,
      );
    },
  });

  const removeTool = defineTool({
    name: "rex_worktree_remove",
    label: "Rex Worktree Remove",
    description:
      "Remove a git worktree, close its Rex tabs and stop their agents. Keep the branch. Rex refuses to remove the main checkout or your current worktree or tab. Uncommitted changes require `force`.",
    promptSnippet: "Remove a git worktree and close its Rex tabs",
    promptGuidelines: [
      "Use rex_worktree_remove when the user asks or when you created the worktree and finished and committed its work. Pass `force: true` only if the user says to discard uncommitted changes.",
    ],
    parameters: RemoveParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = resolve(ctx.cwd, untildify(params.cwd ?? "."));

      const args = {
        branch: params.branch,
        path: params.path === undefined ? undefined : resolve(cwd, untildify(params.path)),
        cwd,
        force: params.force === true,
      };

      const removed = await worktreeAction(WorktreeRemoved, "worktree_remove", args, signal).catch(
        (cause: unknown) => {
          throw cause instanceof WorktreeError && cause.exitCode === DIRTY_EXIT
            ? new Error(
                `${errorMessage(cause)} Ask the user before you remove it with \`force: true\`.`,
                { cause },
              )
            : cause;
        },
      );

      const tabs = removed.closed_tabs === 1 ? "its tab" : `its ${removed.closed_tabs} tabs`;

      const closed =
        removed.closed_tabs === 0 ? "" : ` and closed ${tabs}, which ended anything running there`;

      const kept = removed.branch === undefined ? "" : ` Its branch \`${removed.branch}\` is kept.`;

      return text(`Removed ${describeWorktree({ path: removed.path })}${closed}.${kept}`);
    },
  });

  const watchTool = defineTool({
    name: "rex_watch",
    label: "Rex Watch",
    description: `Prompt a Rex agent in any session or send it keys. Regular prompts return immediately and notify you when the agent is done, idle, blocked, or failed. Keys and prompts starting with \`/\` return the agent's state and screen. Keys wait ${KEYS_SETTLE_MS / 1000} seconds. Slash commands wait up to ${STALL_MS / 1000} seconds for work to start. Pass only \`agent\` to wait for work in progress.`,
    promptSnippet: "Prompt a Rex agent or send it keys, and get a message when it settles",
    promptGuidelines: [
      "After you prompt a Rex agent, end your turn or keep working until its message arrives. Don't poll it with rex_read, bash, or `sleep`. Keys and slash commands return the agent's state and screen, so don't check on it after them.",
      "To prompt several Rex agents at once, call rex_watch once per agent in parallel.",
      "If a Rex agent needs approval or an answer, use rex_read and ask the user before sending keys.",
      "Agents you didn't start, including ones in other Rex sessions, belong to the user. Prompt or send keys to one only when the user asks.",
    ],
    parameters: WatchParams,
    async execute(_toolCallId, params, signal) {
      const request = requestOf(params);
      const { pane } = await agentOf(params.agent, signal);

      return text(await serial(pane, () => runRequest(pane, request, signal)));
    },
  });

  async function readPane(
    target: Target,
    lines: number,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const output = trimRead(await capture(target.pane, signal), lines);

    if (target.kind === "pane") {
      return `Pane \`${target.pane}\` runs no agent.${output}`;
    }

    const status = (await stateOf(target.pane, signal)) ?? "gone";

    return `Rex agent ${label(target.pane, target.name)} is ${status}.${output}`;
  }

  const readTool = defineTool({
    name: "rex_read",
    label: "Rex Read",
    description:
      "Read a Rex agent's state and recent output, or any pane's output, in any session, without blank lines. Read an agent after its message arrives.",
    promptSnippet: "Read a Rex agent's state and recent output, or a pane's output",
    promptGuidelines: [
      "If rex_read cuts off the response, ask the agent to save it to a file and reply with the path. Then read the file.",
    ],
    parameters: ReadParams,
    async execute(_toolCallId, params, signal) {
      const { target } = await targetOf(params.target, signal);

      return text(await serial(target.pane, () => readPane(target, params.lines ?? 120, signal)));
    },
  });

  function agentRow(pane: Pane): { pane: Pane; line: string } | undefined {
    const { agent } = pane;

    if (agent === undefined) {
      return undefined;
    }

    const you = pane.block_id === own ? " (you)" : "";

    return {
      pane,
      line: [
        `${pane.label ?? "-"}${you}`,
        pane.block_id,
        agent.effective_app ?? "-",
        agent.state,
        pane.cwd,
      ].join("  "),
    };
  }

  const agentsTool = defineTool({
    name: "rex_agents",
    label: "Rex Agents",
    description:
      "List all programs that report state to Rex, grouped by session and tab. Each entry shows the agent name, block ID, program, state, and working directory. `(you)` marks your pane. Worktree tabs show their worktree. Use `session/name` for agents in other sessions.",
    promptSnippet: "List the agents running in Rex, in every session",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const [all, worktrees] = await Promise.all([panes({ agents: true }, signal), worktreeTabs()]);
      const found = all.flatMap((pane) => agentRow(pane) ?? []);

      return text(
        found.length === 0 ? "No agents are running in Rex." : agentTree(found, worktrees),
      );
    },
  });

  const closeTool = defineTool({
    name: "rex_close",
    label: "Rex Close",
    description: "Close a Rex pane in any session, which ends the agent or command running in it.",
    promptSnippet: "Close a Rex agent's or command's pane",
    promptGuidelines: [
      "Close only Rex agents and panes you started, unless the user asks you to close others.",
    ],
    parameters: TargetParams,
    async execute(_toolCallId, params, signal) {
      const { target } = await targetOf(params.target, signal);
      const { pane } = target;

      if (pane === own) {
        throw new Error("That's your own pane.");
      }

      await serial(pane, async () => {
        await withoutWatch(pane, () =>
          run(["block", "close", ...inSession(pane), pane], REX_TIMEOUT_MS, signal),
        );
        unwatch(pane);
      });

      return text(
        `Closed ${targetLabel("Rex", target)}${target.kind === "agent" ? " and its pane" : ""}.`,
      );
    },
  });

  const runTool = defineTool({
    name: "rex_run",
    label: "Rex Run",
    description:
      "Run a command where the user can watch it without changing focus. Open a Rex pane beside yours, in a new tab, or in another session. The user's interactive shell supplies its syntax, aliases and direnv. The pane keeps the output after exit but accepts no shell input. `wait_for` waits for a matching output line or reports the exit status if the command exits first.",
    promptSnippet: "Run a command in a new Rex pane the user can watch",
    promptGuidelines: [
      "Use rex_run for commands the user should see, such as a dev server. Otherwise use bash or background tasks.",
      "A rex_run pane stays open after its command exits, so close it with rex_close once its output isn't needed.",
    ],
    parameters: RunParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = resolve(ctx.cwd, untildify(params.cwd ?? "."));

      return text(await runInPane(params, cwd, signal));
    },
  });

  const focusTool = defineTool({
    name: "rex_focus",
    label: "Rex Focus",
    description:
      "Switch the user's Rex view to an agent's or command's pane, in any session. Switching to another session needs Remote Control on in the Rex app's settings.",
    promptSnippet: "Switch the user's Rex view to a pane",
    promptGuidelines: ["Use rex_focus only when the user asks to see an agent or pane."],
    parameters: TargetParams,
    async execute(_toolCallId, params, signal) {
      const { target, found } = await targetOf(params.target, signal);
      const focused = `Focused ${targetLabel("Rex", target)}`;

      await run(["block", "focus", ...inSession(target.pane), target.pane], REX_TIMEOUT_MS, signal);

      if (found.mine) {
        return text(`${focused}.`);
      }

      // Rex can't distinguish disabled Remote Control from other switch failures.
      // The pane already has focus in its session.
      const tab = found.window_id === undefined ? [] : [`window_id=${found.window_id}`];
      const select = ["do", "session.select", `session_id=${found.session_id}`, ...tab];

      const where = `session \`${found.session_label ?? found.session_id}\``;

      await run(select, REX_TIMEOUT_MS, signal).catch((cause: unknown) => {
        throw signal?.aborted === true
          ? cause
          : new Error(
              `${focused} in ${where}, but the Rex app didn't switch to it. Turning on Remote Control in the app's settings lets it switch. ${errorMessage(cause)}`,
              { cause },
            );
      });

      return text(`${focused}, in ${where}.`);
    },
  });

  pi.registerTool(startTool);
  pi.registerTool(worktreeTool);
  pi.registerTool(removeTool);
  pi.registerTool(watchTool);
  pi.registerTool(readTool);
  pi.registerTool(agentsTool);
  pi.registerTool(closeTool);
  pi.registerTool(runTool);
  pi.registerTool(focusTool);
}
