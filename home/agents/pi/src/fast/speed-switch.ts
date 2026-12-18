import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { calculateCost } from "@earendil-works/pi-ai";

import {
  cacheAge,
  lastReplyEntry,
  messageTokens,
  SUMMARY_FORK_KEY,
  SummaryFork,
} from "../lib/context/index.ts";
import { loadSettings, piSettings } from "../lib/core/index.ts";

// Anthropic bills a cache write that lasts this long at twice the input price.
const LONG_CACHE_MS = 60 * 60_000;

// Past summaries had a median length of about 4,000 tokens.
const SUMMARY_TOKENS = 4000;

export interface SpeedSwitch {
  tokens: number;
  // Cost in dollars for the first request at the new speed.
  rewrite: number;
  // This estimate also includes compaction at the old speed.
  compacted: number;
}

function price(model: Model<Api>, part: Partial<Usage>): number {
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...part,
  };

  return calculateCost(model, usage).total;
}

function uncached(model: Model<Api>, tokens: number, ttlMs: number): number {
  if (model.cost.cacheWrite === 0) {
    return price(model, { input: tokens });
  }

  const long = ttlMs >= LONG_CACHE_MS;

  return price(model, { cacheWrite: tokens, cacheWrite1h: long ? tokens : 0 });
}

function warmTokens(ctx: ExtensionContext, model: Model<Api>, ttlMs: number): number | undefined {
  const branch = ctx.sessionManager.getBranch();
  const reply = lastReplyEntry(branch);

  if (!reply) {
    return undefined;
  }

  const { provider, model: id } = reply.message;
  const age = cacheAge(branch, Date.now() - Date.parse(reply.timestamp));

  if (provider !== model.provider || id !== model.id || age > ttlMs) {
    return undefined;
  }

  return ctx.getContextUsage()?.tokens ?? undefined;
}

// The session projection excludes tools and the system prompt. Their tokens survive compaction.
function compactedTokens(ctx: ExtensionContext, model: Model<Api>, tokens: number): number {
  const conversation = messageTokens(ctx.sessionManager.buildSessionProjection().messages);
  const { keepRecentTokens } = piSettings(ctx).getCompactionSettings(model);

  return Math.min(tokens, Math.max(0, tokens - conversation) + keepRecentTokens + SUMMARY_TOKENS);
}

export interface Speeds {
  from: number;
  to: number;
  // After a restart, the fork has no recorded request and pays the standard input rate.
  replays: boolean;
}

export function speedSwitch(
  ctx: ExtensionContext,
  model: Model<Api>,
  ttlMs: number,
  { from, to, replays }: Speeds,
): SpeedSwitch | undefined {
  // Invalid settings fail /fast rather than switch without the cost estimate.
  const { minTokens } = loadSettings(SUMMARY_FORK_KEY, SummaryFork).idle;
  const tokens = ctx.isIdle() ? warmTokens(ctx, model, ttlMs) : undefined;

  if (tokens === undefined || tokens < minTokens) {
    return undefined;
  }

  const summary = replays
    ? from * price(model, { cacheRead: tokens, output: SUMMARY_TOKENS })
    : price(model, { input: tokens, output: SUMMARY_TOKENS });

  return {
    tokens,
    rewrite: to * uncached(model, tokens, ttlMs),
    compacted: summary + to * uncached(model, compactedTokens(ctx, model, tokens), ttlMs),
  };
}
