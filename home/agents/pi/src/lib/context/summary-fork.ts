import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

type AgentMessage = Parameters<typeof estimateTokens>[0];

// Pi reserves the compaction key.
export const SUMMARY_FORK_KEY = "summaryFork";

// The event handler replies synchronously. After a restart there is no recorded request.
export const RECORDED_REQUEST = "summary-fork:recorded-request";

// The event handler passes an AskWarm to `done`.
export const WARM_REQUEST = "summary-fork:warm-request";

export const RecordedQuery = Type.Object({ done: Type.Function([Type.Unknown()], Type.Void()) });

export interface Recorded {
  model: string;
  leafId: string | null;
}

export type Forked = { text: string; usage: Usage; dropped: number } | { failure: string };

export function replyFailure(reply: AssistantMessage): string | undefined {
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    return reply.errorMessage ?? reply.stopReason;
  }

  if (reply.stopReason === "length") {
    return "the reply hit the output cap";
  }

  if (reply.content.some((block) => block.type === "toolCall")) {
    return "the model tried to call a tool";
  }

  return undefined;
}

// Resolves to undefined when the cache is cold.
export type AskWarm = (
  ctx: ExtensionContext,
  prompt: string,
  signal: AbortSignal,
) => Promise<Forked | undefined>;

const Idle = Type.Object(
  {
    minTokens: Type.Integer({ minimum: 0, default: 150_000 }),
    warmMinutes: Type.Number({ minimum: 0, default: 240 }),
    compact: Type.Boolean({ default: true }),
  },
  { additionalProperties: false, default: {} },
);

export type Idle = Static<typeof Idle>;

export const SummaryFork = Type.Object(
  {
    // Reserve the rest of the window for the summary.
    compactAt: Type.Number({ minimum: 0.5, maximum: 0.95, default: 0.9 }),
    precompute: Type.Boolean({ default: true }),
    idle: Idle,
  },
  { additionalProperties: false, default: {} },
);

export type SummaryFork = Static<typeof SummaryFork>;

export function messageTokens(messages: AgentMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }

  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }

  return `${tokens}`;
}

// A missing leaf or a newer summary invalidates the recorded context.
export function entriesSince(
  entries: SessionEntry[],
  leafId: string | null,
): SessionEntry[] | undefined {
  const start = leafId === null ? 0 : entries.findIndex((entry) => entry.id === leafId) + 1;

  if (start === 0 && leafId !== null) {
    return undefined;
  }

  const since = entries.slice(start);

  return since.some((entry) => entry.type === "compaction" || entry.type === "branch_summary")
    ? undefined
    : since;
}

export async function askWarm(
  pi: ExtensionAPI,
  ...request: Parameters<AskWarm>
): Promise<Forked | undefined> {
  const answers: AskWarm[] = [];

  pi.events.emit(WARM_REQUEST, {
    done: (answer: AskWarm) => {
      answers.push(answer);
    },
  });

  return answers[0]?.(...request);
}

export function forkReplays(pi: ExtensionAPI, entries: SessionEntry[], model: string): boolean {
  const answers: Recorded[] = [];

  pi.events.emit(RECORDED_REQUEST, {
    done: (answer: Recorded) => {
      answers.push(answer);
    },
  });

  const [recorded] = answers;

  return (
    recorded !== undefined &&
    recorded.model === model &&
    entriesSince(entries, recorded.leafId) !== undefined
  );
}
