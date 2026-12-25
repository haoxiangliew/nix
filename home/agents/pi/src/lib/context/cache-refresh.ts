import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const CACHE_REFRESH = "cache-refresh";

export interface CacheRefresh {
  model: string;
  usage: Usage;
}

const Costed = Type.Object({
  usage: Type.Object({ cost: Type.Object({ total: Type.Number() }) }),
});

export function recordUsage(pi: ExtensionAPI, kind: string, model: Model<Api>, usage: Usage): void {
  if (usage.totalTokens > 0) {
    pi.appendUsage({ kind, provider: model.provider, model: model.id, usage });
  }
}

type MessageEntry = Extract<SessionEntry, { type: "message" }>;

type Reply = MessageEntry & { message: Extract<MessageEntry["message"], { role: "assistant" }> };

export function lastReplyEntry(entries: SessionEntry[]): Reply | undefined {
  return entries.findLast(
    (candidate): candidate is Reply =>
      candidate.type === "message" && candidate.message.role === "assistant",
  );
}

export function lastReply(entries: SessionEntry[]): number | undefined {
  const entry = lastReplyEntry(entries);

  return entry && Date.parse(entry.timestamp);
}

function lastRefresh(entries: SessionEntry[]): number | undefined {
  const entry = entries.findLast(
    (candidate) => candidate.type === "custom" && candidate.customType === CACHE_REFRESH,
  );

  return entry && Date.parse(entry.timestamp);
}

export function cacheAge(entries: SessionEntry[], idleMs: number): number {
  const refreshed = lastRefresh(entries);

  return refreshed === undefined ? idleMs : Math.min(idleMs, Date.now() - refreshed);
}

// Logged-in Codex sessions retain their cached prefix across resumes.
export function expiringCacheTtlMs(model: Model<Api>): number | undefined {
  if (model.provider === "openai-codex") {
    return undefined;
  }

  const ttlMs = getPromptCacheTtlMs(model, undefined);

  return ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : undefined;
}

export function cacheRefreshCost(entry: Extract<SessionEntry, { type: "custom" }>): number {
  return entry.customType === CACHE_REFRESH && Value.Check(Costed, entry.data)
    ? entry.data.usage.cost.total
    : 0;
}
