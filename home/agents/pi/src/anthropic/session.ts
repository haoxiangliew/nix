import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";

import { toolsUsedName, type ToolRun } from "./fields.ts";

export interface BillingReply {
  readonly messageId: string;
  readonly requestId?: string;
  readonly endedAt: number;
  readonly toolUse: boolean;
}

// Thread continuations reuse these fields from the initial request.
export interface ThreadState {
  readonly ccVersion: string;
  readonly system: readonly unknown[];
  readonly tools?: unknown;
}

export interface BillingSession {
  sessionId: string;
  promptId: string;
  promptIndex: number;
  quotaError?: Error;
  awaitingReply: boolean;
  compacting: boolean;
  responseRequestId?: string;
  reply?: BillingReply;
  // Preserve first-use order.
  toolsUsed: string[];
  wireTools: readonly string[];
  toolRuns: readonly ToolRun[];
  finishedTools: readonly ToolRun[];
  // Side calls must not change the main thread.
  thread?: ThreadState;
  fullThreadFields: boolean;
  loopWouldStop: boolean;
}

function wireToolName(session: BillingSession, name: string): string {
  const tools = session.wireTools;

  return (
    tools.find((tool) => tool === name) ??
    tools.find((tool) => tool.toLowerCase() === name.toLowerCase()) ??
    name
  );
}

export function newSession(sessionId: string): BillingSession {
  return {
    sessionId,
    promptId: crypto.randomUUID(),
    promptIndex: -1,
    awaitingReply: false,
    compacting: false,
    toolsUsed: [],
    wireTools: [],
    toolRuns: [],
    finishedTools: [],
    fullThreadFields: false,
    loopWouldStop: false,
  };
}

export function recordToolsUsed(session: BillingSession, names: readonly string[]): void {
  const used = session.toolsUsed;

  for (const name of names) {
    const recorded = toolsUsedName(name);

    if (!used.includes(recorded)) {
      used.push(recorded);
    }
  }
}

export function startPrompt(session: BillingSession): void {
  session.promptId = crypto.randomUUID();
  session.promptIndex++;
  session.loopWouldStop = false;
}

// A message sent while tools run belongs to the current prompt.
export function startQueuedPrompt(session: BillingSession): void {
  if (session.loopWouldStop) {
    startPrompt(session);
  }
}

export function startTurn(session: BillingSession): void {
  session.awaitingReply = true;
  session.toolRuns = session.finishedTools;
  session.finishedTools = [];
}

export function endReply(session: BillingSession, message: AssistantMessage): void {
  const requestId = session.responseRequestId;
  session.awaitingReply = false;
  session.responseRequestId = undefined;

  if (
    message.provider !== "anthropic" ||
    message.responseId === undefined ||
    message.stopReason === "error"
  ) {
    return;
  }

  const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));

  session.reply = {
    messageId: message.responseId,
    requestId,
    endedAt: Date.now(),
    toolUse: calls.length > 0,
  };

  recordToolsUsed(
    session,
    calls.map((name) => wireToolName(session, name)),
  );
}

export function endTurn(session: BillingSession, results: readonly ToolResultMessage[]): void {
  session.awaitingReply = false;
  session.loopWouldStop = results.length === 0;
  session.toolRuns = [];
  session.finishedTools = results.flatMap(({ toolName, durationMs }) =>
    durationMs === undefined ? [] : [{ name: wireToolName(session, toolName), durationMs }],
  );
}

export function endRun(session: BillingSession): void {
  session.awaitingReply = false;
  session.loopWouldStop = false;
  session.toolRuns = [];
  session.finishedTools = [];
}
