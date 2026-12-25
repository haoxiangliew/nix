import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { currentWork } from "./lib/agents/index.ts";
import { codexPrompt } from "./lib/codex/index.ts";
import { lastReplyEntry, sessionAsker, wroteReply } from "./lib/context/index.ts";
import { errorMessage, loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  { enabled: Type.Boolean({ default: true }) },
  { additionalProperties: false, default: {} },
);

const NAME = "prompt-suggestion";

// Lets the review loop start its next step first.
const DELAY_MS = 500;

const TIMEOUT_MS = 30_000;

// The prompt states the same limit.
const MAX_CHARACTERS = 240;

const PROMPT = codexPrompt("prompt_suggestion");

const Reply = Type.Object({ suggestion: Type.Union([Type.String(), Type.Null()]) });

const ReviewStatus = Type.Object({ state: Type.String() });

function parseSuggestion(reply: string): string | null {
  // Some models wrap the JSON in a code fence.
  const value: unknown = JSON.parse(/\{.*\}/s.exec(reply)?.[0] ?? reply);

  if (!Value.Check(Reply, value)) {
    throw new Error("the reply is not a JSON object with a suggestion");
  }

  if (value.suggestion === null) {
    return null;
  }

  const text = value.suggestion.trim();

  if (text === "" || text.length > MAX_CHARACTERS || /[\p{Cc}\u2028\u2029]/u.test(text)) {
    throw new Error(`the suggestion is not one line of 1 to ${MAX_CHARACTERS} characters`);
  }

  return text;
}

function finished(ctx: ExtensionContext, reply: AssistantMessage | undefined): boolean {
  return reply?.stopReason === "stop" && wroteReply(ctx.model, reply);
}

export default function promptSuggestion(pi: ExtensionAPI) {
  const ask = sessionAsker(pi, NAME);

  let pending: AbortController | undefined;

  let reviewing = false;

  let subagents: SubagentsService | undefined;

  function clear() {
    pending?.abort();
    pending = undefined;
    pi.events.emit("prompt-suggestion:show", "");
  }

  function usersTurn(ctx: ExtensionContext): boolean {
    return (
      !reviewing &&
      ctx.isIdle() &&
      !ctx.hasPendingMessages() &&
      finished(ctx, lastReplyEntry(ctx.sessionManager.getBranch())?.message) &&
      !currentWork(ctx.sessionManager.getSessionId(), subagents)
    );
  }

  async function suggest(ctx: ExtensionContext, controller: AbortController) {
    if (!usersTurn(ctx)) {
      return;
    }

    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const reply = await ask(ctx, PROMPT, signal);

    if (pending !== controller) {
      return;
    }

    pending = undefined;

    if ("failure" in reply) {
      if (signal.aborted) {
        return;
      }

      throw new Error(reply.failure);
    }

    const text = parseSuggestion(reply.text);

    if (text !== null) {
      pi.events.emit("prompt-suggestion:show", text);
    }
  }

  pi.events.on("review:status", (event) => {
    Value.Assert(ReviewStatus, event);
    reviewing = event.state === "working";
  });

  pi.on("session_start", (_event, ctx) => {
    // Child sessions replace the shared subagent service.
    subagents = ctx.mode === "tui" ? getSubagentsService() : undefined;
  });

  pi.on("agent_settled", ({ aborted }, ctx) => {
    clear();

    if (
      aborted ||
      ctx.mode !== "tui" ||
      !loadOrReport(ctx, NAME, "promptSuggestion", Config)?.enabled
    ) {
      return;
    }

    const controller = new AbortController();

    pending = controller;
    setTimeout(() => {
      if (pending === controller) {
        suggest(ctx, controller).catch((error: unknown) => {
          ctx.ui.notify(`Prompt suggestion failed: ${errorMessage(error)}`, "error");
        });
      }
    }, DELAY_MS).unref();
  });

  pi.on("agent_start", clear);
  // Pi counts as idle during shell commands, but Escape must still stop them.
  pi.on("user_bash", clear);
  pi.on("session_before_compact", clear);
  pi.on("session_tree", clear);
  pi.on("model_select", clear);
  pi.on("session_shutdown", clear);
}
