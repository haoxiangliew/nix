import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";

import { currentWork } from "./lib/agents/index.ts";
import { codexPrompt } from "./lib/codex/index.ts";
import { lastReplyEntry, parseJsonReply, sessionAsker, wroteReply } from "./lib/context/index.ts";
import { errorMessage, loadOrReport } from "./lib/core/index.ts";

const Config = Type.Object(
  { minutes: Type.Number({ minimum: 0, default: 30 }) },
  { additionalProperties: false, default: {} },
);

const NAME = "recap";

const MIN_TURNS = 3;

const MIN_TURNS_BETWEEN = 2;

const PENDING_CHECK_MS = 60_000;

// The prompt states the same limits.
const MAX_SUMMARY_CHARACTERS = 700;

const MAX_NEXT_CHARACTERS = 200;

const MAX_COLUMNS = 100;

const MARGIN = "  ";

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

function row(theme: Theme, label: string, text: string, width: number): string[] {
  const head = `${MARGIN}${label.padEnd("Recap  ".length)}`;
  const columns = Math.min(width, MAX_COLUMNS) - head.length;

  if (columns < head.length) {
    return wrapTextWithAnsi(`${theme.fg("accent", label)} ${theme.fg("muted", text)}`, width);
  }

  return wrapTextWithAnsi(theme.fg("muted", text), columns).map(
    (line, index) => `${index === 0 ? theme.fg("accent", head) : " ".repeat(head.length)}${line}`,
  );
}

function show(ctx: ExtensionContext, { summary, next_action: next }: Recap) {
  ctx.ui.setWidget(NAME, (_tui, theme) => ({
    render: (width) => [
      ...row(theme, "Recap", plain(summary, MAX_SUMMARY_CHARACTERS), width),
      ...(next ? row(theme, "Next", plain(next, MAX_NEXT_CHARACTERS), width) : []),
    ],
    invalidate: () => undefined,
  }));
}

const countTurns = (entries: SessionEntry[]) =>
  entries.filter((entry) => entry.type === "message" && entry.message.role === "user").length;

export default function recap(pi: ExtensionAPI) {
  const ask = sessionAsker(pi, NAME);

  let timer: ReturnType<typeof setTimeout> | undefined;

  let writing: AbortController | undefined;

  let written: { replyId: string; turns: number; recap: Recap } | undefined;

  let subagents: SubagentsService | undefined;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    writing?.abort();
    writing = undefined;
  }

  function clear(ctx: ExtensionContext) {
    stop();
    ctx.ui.setWidget(NAME, undefined);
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

    if ("failure" in result) {
      throw new Error(result.failure);
    }

    written = {
      replyId,
      turns: countTurns(ctx.sessionManager.getBranch()),
      recap: parseJsonReply(Recap, result.text),
    };
    show(ctx, written.recap);
  }

  function schedule(ctx: ExtensionContext, delayMs: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      onTimer(ctx).catch((cause: unknown) => {
        ctx.ui.notify(`Recap failed: ${errorMessage(cause)}`, "warning");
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
    const last = lastReplyEntry(branch);
    const due = written ? written.turns + MIN_TURNS_BETWEEN : MIN_TURNS;

    if (last && wroteReply(ctx.model, last.message) && countTurns(branch) >= due) {
      await write(ctx, last.id);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    // Child sessions replace the shared subagent service.
    subagents = ctx.mode === "tui" ? getSubagentsService() : undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    const minutes = ctx.mode === "tui" ? loadOrReport(ctx, NAME, NAME, Config)?.minutes : undefined;

    if (minutes) {
      schedule(ctx, minutes * 60_000);
    }
  });

  pi.on("agent_start", (_event, ctx) => clear(ctx));
  pi.on("session_tree", (_event, ctx) => {
    clear(ctx);
    written = undefined;
  });
  pi.on("model_select", (_event, ctx) => (writing ? clear(ctx) : stop()));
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

      ctx.ui.setWidget(NAME, [`${MARGIN}Writing a recap…`]);

      try {
        await write(ctx, last.id);
      } catch (error) {
        ctx.ui.setWidget(NAME, undefined);
        ctx.ui.notify(`Recap failed: ${errorMessage(error)}`, "warning");
      }
    },
  });
}
