import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { contentText } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type } from "typebox";

import { currentWork } from "./lib/agents/index.ts";
import {
  askWarm,
  lastReplyEntry,
  recordUsage,
  replyFailure,
  type Forked,
} from "./lib/context/index.ts";
import { errorMessage, loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  { minutes: Type.Number({ minimum: 0, default: 3 }) },
  { additionalProperties: false, default: {} },
);

const NAME = "recap";

const MIN_REPLIES = 3;

const PENDING_CHECK_MS = 60_000;

const MAX_CHARACTERS = 400;

const COLD_CHARACTERS = 40_000;

const PROMPT = `The user stepped away from this session. Write a recap that they will read when they return. Start with the goal and the current state. If a question or plan is waiting for them, name it. Otherwise give the next action, if any. Leave out root causes and minor tasks. Use one or two short sentences of plain text, at most 300 characters. Do not use headings, lists or Markdown.`;

function plain(text: string): string {
  const line = stripTerminalSequences(text)
    .replaceAll(/[\p{Cc}\s]+/gu, " ")
    .trim();

  return line.length > MAX_CHARACTERS ? `${line.slice(0, MAX_CHARACTERS - 1).trimEnd()}…` : line;
}

function recentConversation(ctx: ExtensionContext): string {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const conversation = messages.filter((message) => message.role !== "system");

  return serializeConversation(convertToLlm(conversation)).slice(-COLD_CHARACTERS);
}

// Don't send the conversation to a new model before the user does.
function wroteReply(model: Model<Api> | undefined, reply: AssistantMessage): boolean {
  return model?.provider === reply.provider && model.id === reply.model;
}

function show(ctx: ExtensionContext, text: string) {
  ctx.ui.setWidget(NAME, (_tui, theme) => ({
    render: (width: number) =>
      wrapTextWithAnsi(`${theme.fg("accent", "Recap")} ${theme.fg("muted", text)}`, width),
    invalidate: () => undefined,
  }));
}

export default function recap(pi: ExtensionAPI) {
  let timer: ReturnType<typeof setTimeout> | undefined;

  let writing: AbortController | undefined;

  let written: { replyId: string; text: string } | undefined;

  let subagents: SubagentsService | undefined;

  let closed = false;

  async function askCold(ctx: ExtensionContext, signal: AbortSignal): Promise<Forked> {
    const { model } = ctx;

    if (!model) {
      return { failure: "no model is selected" };
    }

    const text = `<conversation>\n${recentConversation(ctx)}\n</conversation>\n\n${PROMPT}`;
    const level = pi.getThinkingLevel();

    const reply = await ctx.modelRegistry
      .streamSimple(
        model,
        { messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] },
        { signal, reasoning: level === "off" ? undefined : level },
      )
      .result();

    if (!closed) {
      recordUsage(pi, NAME, model, reply.usage);
    }

    const failure = replyFailure(reply);

    if (failure !== undefined) {
      return { failure };
    }

    return { text: contentText(reply.content, ""), usage: reply.usage, dropped: 0 };
  }

  async function ask(ctx: ExtensionContext, signal: AbortSignal): Promise<Forked> {
    try {
      return (await askWarm(pi, ctx, PROMPT, signal)) ?? (await askCold(ctx, signal));
    } catch (error) {
      return { failure: errorMessage(error) };
    }
  }

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    writing?.abort();
    writing = undefined;
  }

  async function write(ctx: ExtensionContext, replyId: string) {
    stop();

    const controller = new AbortController();

    writing = controller;

    const result = await ask(ctx, controller.signal);

    if (writing !== controller) {
      return;
    }

    writing = undefined;

    const text = "failure" in result ? "" : plain(result.text);

    if (text) {
      written = { replyId, text };
      show(ctx, text);

      return;
    }

    const failure = "failure" in result ? result.failure : "the model returned no text";

    ctx.ui.notify(`Recap failed: ${failure}`, "warning");
  }

  function clear(ctx: ExtensionContext) {
    stop();
    ctx.ui.setWidget(NAME, undefined);
  }

  function schedule(ctx: ExtensionContext, delayMs: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onTimer(ctx).catch((error: unknown) => {
        ctx.ui.notify(`Recap failed: ${errorMessage(error)}`, "error");
      });
    }, delayMs);
    timer.unref();
  }

  async function onTimer(ctx: ExtensionContext) {
    // Pi doesn't send agent_settled after /compact.
    if (!ctx.isIdle() || currentWork(ctx.sessionManager.getSessionId(), subagents)) {
      schedule(ctx, PENDING_CHECK_MS);

      return;
    }

    const branch = ctx.sessionManager.getBranch();

    const replies = branch.filter(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
    );

    const last = lastReplyEntry(branch);

    if (
      last &&
      replies.length >= MIN_REPLIES &&
      written?.replyId !== last.id &&
      wroteReply(ctx.model, last.message)
    ) {
      await write(ctx, last.id);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    // Child sessions replace the shared subagent service.
    subagents = ctx.mode === "tui" ? getSubagentsService() : undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    const config = ctx.mode === "tui" ? loadOrReport(ctx, NAME, NAME, Config) : undefined;

    if (config && config.minutes > 0) {
      schedule(ctx, config.minutes * 60_000);
    }
  });

  pi.on("agent_start", (_event, ctx) => clear(ctx));
  pi.on("session_tree", (_event, ctx) => clear(ctx));
  pi.on("model_select", stop);
  pi.on("session_shutdown", () => {
    stop();
    closed = true;
  });

  pi.registerCommand("recap", {
    description: "Show a short recap of this session",
    handler: async (_args, ctx) => {
      const last = lastReplyEntry(ctx.sessionManager.getBranch());

      if (!ctx.isIdle() || !last) {
        ctx.ui.notify(last ? "Run /recap after pi finishes" : "Nothing to recap yet", "info");

        return;
      }

      if (written?.replyId === last.id) {
        show(ctx, written.text);

        return;
      }

      await write(ctx, last.id);
    },
  });
}
