/**
 * attention.ts and the review loop check whether a callback, subagent, pane agent or
 * queued prompt will start another run.
 *
 * pi-better-background-tasks has no task API. Ignore unreadable files so a format change
 * can make pi report completion early but can't keep a session busy forever.
 */

import type { SubagentsService } from "@gotgenes/pi-subagents";

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

// Count recent completions until their results can start the next run.
const RESULT_GRACE_MS = 10_000;

// How long a durable task gets to start its runner.
const CLAIM_GRACE_MS = 60_000;

// Tasks started outside pi's environment land in /tmp, not pi's tmpdir().
function taskRoots(): string[] {
  const roots = [tmpdir(), "/tmp"].flatMap((directory) => {
    try {
      return [realpathSync(join(directory, "pi-better-background-tasks"))];
    } catch {
      return [];
    }
  });

  return [...new Set(roots)];
}

const Origin = Type.Object({ sessionId: Type.Optional(Type.String()) });

// tasks/<id>/meta.json, for tasks pi runs itself.
const LegacyMeta = Type.Object({
  status: Type.String(),
  callback: Type.Optional(Type.Boolean()),
  callbackOrigin: Type.Optional(Origin),
  callbackSentAt: Type.Optional(Type.Number()),
  callbackSuppressedAt: Type.Optional(Type.Number()),
  pid: Type.Optional(Type.Integer()),
  pidStartTime: Type.Optional(Type.String()),
  // The process that runs a watch's checks. A watch has no pid.
  spawnPid: Type.Optional(Type.Integer()),
  spawnPidStartTime: Type.Optional(Type.String()),
  endedAt: Type.Optional(Type.Number()),
});

// supervisor/observed/<id>.json, which says who a durable task reports to.
const Observed = Type.Object({
  parentOrigin: Origin,
  callback: Type.Optional(Type.Boolean()),
  callbackDeliveredAt: Type.Optional(Type.Number()),
  outboxDelivered: Type.Optional(Type.Boolean()),
});

// supervisor/tasks/<id>/, which the task's runner writes.
const Launch = Type.Object({ createdAt: Type.Number() });
const Claim = Type.Object({ pid: Type.Integer(), pidStartTime: Type.Optional(Type.String()) });
const Result = Type.Object({ status: Type.String(), endedAt: Type.Number() });

export interface PendingWork {
  // Background tasks that are running, or whose result is about to arrive.
  tasks: number;
  subagents: number;
  agents: number;
  prompts: number;
}

type Count = () => number;

type Counted = "agents" | "prompts";

declare global {
  // Extensions may each load their own copy of this module, so the counts are global.
  var piPendingCounts: Record<Counted, Set<Count>> | undefined;
}

function counts(kind: Counted): Set<Count> {
  return (globalThis.piPendingCounts ??= { agents: new Set(), prompts: new Set() })[kind];
}

function addCount(kind: Counted, count: Count): () => void {
  counts(kind).add(count);

  return () => counts(kind).delete(count);
}

export function countPendingAgents(count: Count): () => void {
  return addCount("agents", count);
}

export function countPendingPrompts(count: Count): () => void {
  return addCount("prompts", count);
}

function readJson<T extends TSchema>(path: string, schema: T): Static<T> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));

    return Value.Check(schema, value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function entries(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

type StartTimes = (pid: number) => string | undefined;

// Match the start time format in pi-better-background-tasks.
function readStartTimes(): Map<number, string> {
  const output = execFileSync("ps", ["-A", "-o", "pid=,lstart="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });

  const table = new Map<number, string>();

  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);

    if (match) {
      table.set(Number(match[1]), match[2]!);
    }
  }

  return table;
}

function startTimes(): StartTimes {
  let table: Map<number, string> | undefined;

  return (pid) => {
    table ??= readStartTimes();

    return table.get(pid);
  };
}

// Check the start time because another process can reuse the PID.
function alive(
  processes: StartTimes,
  pid: number | undefined,
  started: string | undefined,
): boolean {
  const actual = pid === undefined ? undefined : processes(pid);

  return actual !== undefined && (started === undefined || actual === started);
}

function justEnded(endedAt: number | undefined, now: number): boolean {
  return endedAt !== undefined && now - endedAt < RESULT_GRACE_MS;
}

function legacyPending(
  processes: StartTimes,
  root: string,
  id: string,
  session: string,
  now: number,
): boolean {
  const meta = readJson(join(root, "tasks", id, "meta.json"), LegacyMeta);

  if (meta === undefined || meta.callback === false || meta.callbackOrigin?.sessionId !== session) {
    return false;
  }

  if (meta.status === "running") {
    return meta.pid === undefined
      ? alive(processes, meta.spawnPid, meta.spawnPidStartTime)
      : alive(processes, meta.pid, meta.pidStartTime);
  }

  const reported = meta.callbackSentAt !== undefined || meta.callbackSuppressedAt !== undefined;

  return !reported && meta.status !== "cancelled" && justEnded(meta.endedAt, now);
}

// A runner that died without a result leaves its task looking like it still runs.
function durableRunning(processes: StartTimes, directory: string, now: number): boolean {
  const claim = readJson(join(directory, "claim.json"), Claim);

  if (claim !== undefined) {
    return alive(processes, claim.pid, claim.pidStartTime);
  }

  const launch = readJson(join(directory, "launch.json"), Launch);

  return launch !== undefined && now - launch.createdAt < CLAIM_GRACE_MS;
}

function durablePending(
  processes: StartTimes,
  root: string,
  file: string,
  session: string,
  now: number,
): boolean {
  const observed = readJson(join(root, "supervisor", "observed", file), Observed);

  if (
    observed === undefined ||
    observed.callback === false ||
    observed.parentOrigin.sessionId !== session
  ) {
    return false;
  }

  const directory = join(root, "supervisor", "tasks", file.replace(/\.json$/, ""));
  const result = readJson(join(directory, "result.json"), Result);

  if (result === undefined) {
    return durableRunning(processes, directory, now);
  }

  const delivered = observed.callbackDeliveredAt !== undefined || observed.outboxDelivered === true;

  return !delivered && result.status !== "cancelled" && justEnded(result.endedAt, now);
}

function pendingTasks(session: string): number {
  const now = Date.now();
  const processes = startTimes();

  let count = 0;

  for (const root of taskRoots()) {
    const legacy = entries(join(root, "tasks"));
    const observed = entries(join(root, "supervisor", "observed"));
    count += legacy.filter((id) => legacyPending(processes, root, id, session, now)).length;
    count += observed.filter((file) => durablePending(processes, root, file, session, now)).length;
  }

  return count;
}

function pendingSubagents(subagents: SubagentsService | undefined): number {
  const agents = subagents?.listAgents() ?? [];

  return agents.filter(({ status }) => status === "queued" || status === "running").length;
}

function total(kind: Counted): number {
  return [...counts(kind)].reduce((sum, count) => sum + count(), 0);
}

export function pendingWork(
  session: string,
  subagents: SubagentsService | undefined,
): PendingWork | undefined {
  const work = {
    tasks: pendingTasks(session),
    subagents: pendingSubagents(subagents),
    agents: total("agents"),
    prompts: total("prompts"),
  };

  return work.tasks + work.subagents + work.agents + work.prompts === 0 ? undefined : work;
}

function counted(count: number, noun: string): string[] {
  return count === 0 ? [] : [`${count} ${noun}${count === 1 ? "" : "s"}`];
}

export function describePending({ tasks, subagents, agents, prompts }: PendingWork): string {
  const parts = [
    ...counted(tasks, "background task"),
    ...counted(subagents, "subagent"),
    ...counted(agents, "agent"),
    ...counted(prompts, "queued prompt"),
  ];

  return `Waiting on ${parts.join(", ")}`;
}
