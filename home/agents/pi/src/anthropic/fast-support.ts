import type {
  FastModeDisabledReason,
  SDKControlInitializeResponse,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AnthropicFastSupport } from "../lib/accounts/index.ts";
import type { ClaudeIdentity } from "./identity/identity.ts";

import {
  awaitAbort,
  refreshingValue,
  type RefreshEntry,
  type RefreshPolicy,
} from "../lib/core/index.ts";
import { catalogScope } from "./catalog/fetch.ts";
import { claudeHomeDir } from "./identity/home.ts";
import { inheritedEnvironment } from "./identity/profile.ts";

const TIMEOUT_MS = 20_000;

const TRANSIENT: ReadonlySet<FastModeDisabledReason> = new Set([
  "pending",
  "network_error",
  "unknown",
]);

const POLICY: RefreshPolicy<AnthropicFastSupport> = {
  name: "Claude Code's fast mode answer",
  ttlMs: 60 * 60_000,
  retryMs: 5 * 60_000,
  maxAgeMs: 6 * 60 * 60_000,
  provisional: ({ reason }) =>
    reason !== undefined && TRANSIENT.has(reason) ? `Claude Code reported ${reason}` : undefined,
};

declare global {
  // Subagents share the process. Rename this when RefreshEntry changes.
  var anthropicFastSupportV3: Map<string, RefreshEntry<AnthropicFastSupport>> | undefined;
}

type Init = Pick<SDKControlInitializeResponse, "models" | "fast_mode_disabled_reason">;

// An explicit model gets its own row. Opus 5.6 is listed only as the opus alias.
function readSupport(init: Init, model: string): AnthropicFastSupport {
  const row =
    init.models.find(({ value }) => value === model) ??
    init.models.find(({ resolvedModel }) => resolvedModel === model);

  const reason = init.fast_mode_disabled_reason;

  return { supported: row?.supportsFastMode === true && reason === undefined, reason };
}

// query() initializes only with streaming input.
function noPrompt(done: Promise<void>): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await done;

        return { done: true, value: undefined };
      },
    }),
  };
}

async function initializeIn(
  cwd: string,
  executable: string,
  model: string,
  token: string,
  signal: AbortSignal,
): Promise<Init> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const closed = Promise.withResolvers<void>();
  const controller = new AbortController();

  signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });

  const session = query({
    prompt: noPrompt(closed.promise),
    options: {
      pathToClaudeCodeExecutable: executable,
      abortController: controller,
      cwd,
      model,
      // Opt in, so the reason reports the account and not this session's setting.
      settings: { fastMode: true },
      settingsDelivery: "initialize",
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      // Claude Code asks Anthropic whether the account can use fast mode.
      env: {
        ...inheritedEnvironment(),
        CLAUDE_CONFIG_DIR: claudeHomeDir(),
        CLAUDE_CODE_OAUTH_TOKEN: token,
      },
    },
  });

  try {
    return await awaitAbort(session.initializationResult(), signal);
  } finally {
    closed.resolve();
    session.close();
    controller.abort();
  }
}

async function initialize(
  executable: string,
  model: string,
  token: string,
  signal: AbortSignal,
): Promise<Init> {
  const cwd = await mkdtemp(join(tmpdir(), "claude-fast-"));

  try {
    return await initializeIn(cwd, executable, model, token, signal);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function lookup(identity: ClaudeIdentity, token: string, model: string) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  try {
    return readSupport(await initialize(identity.executable, model, token, signal), model);
  } catch (cause) {
    const detail = signal.aborted ? "timed out" : "failed";

    throw new Error(`Claude Code's fast mode check for ${model} ${detail}`, { cause });
  }
}

export function fastSupport(
  identity: ClaudeIdentity,
  token: string,
  model: string,
): Promise<AnthropicFastSupport> {
  const cache = (globalThis.anthropicFastSupportV3 ??= new Map());
  const key = `${identity.executableStamp}:${catalogScope(identity)}:${model}`;

  return refreshingValue(cache, key, POLICY, () => lookup(identity, token, model));
}
