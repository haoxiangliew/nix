import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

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

const PROMPT = codexPrompt("recap");

const Recap = Type.Object({
  summary: Type.String({ minLength: 1 }),
  next_action: Type.Union([Type.String(), Type.Null()]),
});

type Recap = Static<typeof Recap>;

function plainLines(text: string, limit: number): string[] {
  const plain = stripTerminalSequences(text).trim();
  const short = plain.length > limit ? `${plain.slice(0, limit - 1).trimEnd()}…` : plain;

  return short
    .split("\n")
    .map((line) => line.replaceAll(/[\p{Cc}\s]+/gu, " ").trim())
    .filter(Boolean);
}

function render(theme: Theme, { summary, next_action: next }: Recap, width: number): string[] {
  const label = `  ${theme.fg("dim", "↳")} ${theme.bold("Recap:")} `;
  const indent = visibleWidth(label);
  const [first = "", ...rest] = plainLines(next ?? "", MAX_NEXT_CHARACTERS);

  const body = [
    ...plainLines(summary, MAX_SUMMARY_CHARACTERS),
    ...(first ? [`${theme.bold(theme.fg("accent", "Next:"))} ${first}`, ...rest] : []),
  ];

  if (width < indent * 2) {
    return [label, ...body].flatMap((line) => wrapTextWithAnsi(line.trim(), Math.max(1, width)));
  }

  return body
    .flatMap((line) => wrapTextWithAnsi(line, Math.min(width, MAX_COLUMNS) - indent))
    .map((line, index) => `${index === 0 ? label : " ".repeat(indent)}${line}`);
}

function wantsRecap(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager.getBranch();
  const last = lastReplyEntry(branch);

  const recapped = branch.findLastIndex(
    (entry) => entry.type === "custom" && entry.customType === NAME,
  );

  const turns = (from: number) =>
    branch.slice(from).filter((entry) => entry.type === "message" && entry.message.role === "user")
      .length;

  return (
    last !== undefined &&
    wroteReply(ctx.model, last.message) &&
    turns(0) >= MIN_TURNS &&
    (recapped === -1 || turns(recapped) >= MIN_TURNS_BETWEEN)
  );
}

export default function recap(pi: ExtensionAPI) {
  const ask = sessionAsker(pi, NAME);

  let timer: ReturnType<typeof setTimeout> | undefined;

  let writing: AbortController | undefined;

  let subagents: SubagentsService | undefined;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    writing?.abort();
    writing = undefined;
  }

  async function write(ctx: ExtensionContext) {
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

    pi.appendEntry<Recap>(NAME, parseJsonReply(Recap, result.text));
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
    } else if (wantsRecap(ctx)) {
      await write(ctx);
    }
  }

  pi.registerEntryRenderer(NAME, (entry, _options, theme) => {
    const { data } = entry;

    return Value.Check(Recap, data)
      ? { render: (width) => render(theme, data, width), invalidate: () => undefined }
      : undefined;
  });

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

  pi.on("agent_start", stop);
  pi.on("session_tree", stop);
  pi.on("model_select", stop);
  pi.on("session_shutdown", stop);

  pi.registerCommand("recap", {
    description: "Show a short recap of this session",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle() || !lastReplyEntry(ctx.sessionManager.getBranch())) {
        ctx.ui.notify(
          ctx.isIdle() ? "Nothing to recap yet" : "Run /recap after pi finishes",
          "info",
        );

        return;
      }

      ctx.ui.setWidget(NAME, ["Writing a recap…"]);

      try {
        await write(ctx);
      } catch (error) {
        ctx.ui.notify(`Recap failed: ${errorMessage(error)}`, "warning");
      } finally {
        ctx.ui.setWidget(NAME, undefined);
      }
    },
  });
}
