import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";

import { currentWork } from "./lib/agents/index.ts";
import { codexPrompt } from "./lib/codex/index.ts";
import { lastReplyEntry, parseJsonReply, sessionAsker, wroteReply } from "./lib/context/index.ts";
import { errorMessage, loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  { minutes: Type.Number({ minimum: 0, default: 3 }) },
  { additionalProperties: false, default: {} },
);

const NAME = "recap";

const MIN_REPLIES = 3;

const PENDING_CHECK_MS = 60_000;

// The prompt states the same limits.
const MAX_SUMMARY_CHARACTERS = 700;

const MAX_NEXT_CHARACTERS = 200;

const PROMPT = codexPrompt("recap");

const Recap = Type.Object({
  summary: Type.String({ minLength: 1 }),
  next_action: Type.Union([Type.String(), Type.Null()]),
});

type Recap = Static<typeof Recap>;

function plain(text: string, limit: number): string {
  const line = stripTerminalSequences(text)
    .replaceAll(/[\p{Cc}\s]+/gu, " ")
    .trim();

  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

function show(ctx: ExtensionContext, { summary, next_action: next }: Recap) {
  ctx.ui.setWidget(NAME, (_tui, theme) => {
    const line = (label: string, text: string, limit: number) =>
      `${theme.fg("accent", label)} ${theme.fg("muted", plain(text, limit))}`;

    const lines = [line("Recap", summary, MAX_SUMMARY_CHARACTERS)];

    if (next) {
      lines.push(line("Next", next, MAX_NEXT_CHARACTERS));
    }

    return {
      render: (width: number) => lines.flatMap((text) => wrapTextWithAnsi(text, width)),
      invalidate: () => undefined,
    };
  });
}

export default function recap(pi: ExtensionAPI) {
  const ask = sessionAsker(pi, NAME);

  let timer: ReturnType<typeof setTimeout> | undefined;

  let writing: AbortController | undefined;

  let written: { replyId: string; recap: Recap } | undefined;

  let subagents: SubagentsService | undefined;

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

    const result = await ask(ctx, PROMPT, controller.signal);

    if (writing !== controller) {
      return;
    }

    writing = undefined;

    try {
      if ("failure" in result) {
        throw new Error(result.failure);
      }

      written = { replyId, recap: parseJsonReply(Recap, result.text) };
      show(ctx, written.recap);
    } catch (error) {
      ctx.ui.notify(`Recap failed: ${errorMessage(error)}`, "warning");
    }
  }

  function clear(ctx: ExtensionContext) {
    stop();
    ctx.ui.setWidget(NAME, undefined);
  }

  function schedule(ctx: ExtensionContext, delayMs: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onTimer(ctx).catch((cause: unknown) => {
        ctx.ui.notify(`Recap failed: ${errorMessage(cause)}`, "error");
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
  pi.on("session_shutdown", stop);

  pi.registerCommand("recap", {
    description: "Show a short recap of this session",
    handler: async (_args, ctx) => {
      const last = lastReplyEntry(ctx.sessionManager.getBranch());

      if (!ctx.isIdle() || !last) {
        ctx.ui.notify(last ? "Run /recap after pi finishes" : "Nothing to recap yet", "info");

        return;
      }

      if (written?.replyId === last.id) {
        show(ctx, written.recap);

        return;
      }

      await write(ctx, last.id);
    },
  });
}
