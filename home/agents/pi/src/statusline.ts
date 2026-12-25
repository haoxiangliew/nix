import type { Usage } from "@earendil-works/pi-ai";
import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  MessageUpdateEvent,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";

import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

import { trackPlans, type PlanTracker } from "./lib/accounts/index.ts";
import { cacheRefreshCost, formatTokens } from "./lib/context/index.ts";
import { offline, tildify, loadOrReport, modelKey } from "./lib/core/index.ts";

const SESSION = [
  "talk",
  "autoMode",
  "model",
  "thinking",
  "fast",
  "cvp",
  "daybreak",
  "cwd",
] as const;

const USAGE = ["context", "cost", "tokens", "speed"] as const;

const SEGMENTS = [...SESSION, ...USAGE] as const;

const MAX_LINES = 2;

// A new message resets the token counts. The lines must not rejoin when that happens.
const REJOIN_MARGIN = 12;

const Config = Type.Object(
  {
    segments: Type.Array(Type.Array(Type.Enum(SEGMENTS), { uniqueItems: true }), {
      maxItems: MAX_LINES,
      default: [[...SESSION], [...USAGE]],
    }),
  },
  { additionalProperties: false, default: {} },
);

type Segment = (typeof SEGMENTS)[number];

// Omitting a segment must also hide its status.
const SEGMENT_STATUSES = new Set(["talk", "auto-mode", "fast", "cvp", "daybreak"]);

type Config = Static<typeof Config>;

function wrapParts(parts: string[], separator: string, width: number): string[] {
  const lines: string[] = [];

  for (const part of parts) {
    const line = lines.at(-1);
    const joined = line === undefined ? part : line + separator + part;

    if (line === undefined || (visibleWidth(joined) > width && lines.length < MAX_LINES)) {
      lines.push(part);
    } else {
      lines[lines.length - 1] = joined;
    }
  }

  return lines.map((line) => truncateToWidth(line, width));
}

function wrapGroups(
  groups: string[][],
  margin: number,
  separator: string,
  width: number,
): string[] {
  const lines = groups.flatMap((group) => group.join(separator) || []);
  const joins = visibleWidth(lines.join(separator)) + margin <= width;

  return !joins && lines.every((line) => visibleWidth(line) <= width)
    ? lines
    : wrapParts(groups.flat(), separator, width);
}

interface Speed {
  ttftMs?: number;
  tokensPerSecond?: number;
}

// Input counts include cached tokens on every request.
interface Totals {
  input: number;
  output: number;
  estimated: boolean;
}

const OUTPUT = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

function isModelOutput(event: MessageUpdateEvent): boolean {
  const update = event.assistantMessageEvent;

  return OUTPUT.has(update.type) && "delta" in update && update.delta.length > 0;
}

function sanitizeStatus(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function otherStatuses(statuses: ReadonlyMap<string, string>): string[] {
  return [...statuses]
    .filter(([key]) => !SEGMENT_STATUSES.has(key))
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([, text]) => sanitizeStatus(text) || []);
}

function contextColor(percent: number | null): "muted" | "warning" | "error" {
  if (percent === null || percent <= 70) {
    return "muted";
  }

  return percent <= 90 ? "warning" : "error";
}

function formatContext(usage: ContextUsage, theme: Theme): string {
  const { percent } = usage;
  const shown = percent === null ? "?" : `${Math.round(percent)}%`;

  return theme.fg(contextColor(percent), `${shown}/${formatTokens(usage.contextWindow)}`);
}

const COSTED_ENTRIES = new Set(["usage", "compaction", "branch_summary"]);

function messageCost(entry: Extract<SessionEntry, { type: "message" }>): number {
  const { message } = entry;

  return message.role === "assistant" || message.role === "toolResult"
    ? (message.usage?.cost.total ?? 0)
    : 0;
}

function entryCost(entry: SessionEntry): number {
  if (entry.type === "message") {
    return messageCost(entry);
  }

  if (entry.type === "custom") {
    return cacheRefreshCost(entry);
  }

  return COSTED_ENTRIES.has(entry.type) && "usage" in entry ? (entry.usage?.cost.total ?? 0) : 0;
}

// Pi treats kimi-coding as a subscription despite its API key.
function isSubscription(ctx: ExtensionContext): boolean {
  const { model, modelRegistry } = ctx;

  if (model === undefined) {
    return false;
  }

  return (
    model.provider === "kimi-coding" ||
    (modelRegistry.isUsingOAuth(model) &&
      modelRegistry.getProvider(model.provider)?.auth.oauth?.isSubscription === true)
  );
}

// The footer redraws every frame. Recount only when the session or leaf changes.
function trackCost(): (ctx: ExtensionContext) => number {
  let cached: { sessionId: string; leafId: string | null; cost: number } | undefined;

  return (ctx) => {
    const { sessionManager } = ctx;
    const sessionId = sessionManager.getSessionId();
    const leafId = sessionManager.getLeafId();

    if (cached?.sessionId !== sessionId || cached.leafId !== leafId) {
      const entries = sessionManager.getEntries();
      const cost = entries.reduce((sum, entry) => sum + entryCost(entry), 0);

      cached = { sessionId, leafId, cost };
    }

    return cached.cost;
  };
}

function formatCost(cost: number, ctx: ExtensionContext, plans: PlanTracker): string | undefined {
  const { model } = ctx;

  if (model === undefined || !isSubscription(ctx)) {
    return cost === 0 ? undefined : `$${cost.toFixed(2)}`;
  }

  return `$${cost.toFixed(2)} (${plans.label(model.provider) ?? "sub"})`;
}

function formatTotals(totals: Totals | undefined): string | undefined {
  if (totals === undefined) {
    return undefined;
  }

  const output = `${totals.estimated ? "~" : ""}${formatTokens(totals.output)}`;

  return `↑${formatTokens(totals.input)} ↓${output}`;
}

function formatSpeed(speed: Speed): string[] {
  const parts: string[] = [];

  if (speed.tokensPerSecond !== undefined) {
    parts.push(`${Math.round(speed.tokensPerSecond)} tok/s`);
  }

  if (speed.ttftMs !== undefined) {
    parts.push(`ttft ${(speed.ttftMs / 1000).toFixed(1)}s`);
  }

  return parts;
}

function trackSpeed(pi: ExtensionAPI, onChange: () => void): Speed {
  const speed: Speed = {};
  let requestStart: number | undefined;
  let firstToken: number | undefined;

  pi.on("before_provider_request", async () => {
    requestStart = Date.now();
    firstToken = undefined;
  });

  pi.on("message_update", async (event) => {
    if (requestStart === undefined || firstToken !== undefined || !isModelOutput(event)) {
      return;
    }

    firstToken = Date.now();
    speed.ttftMs = firstToken - requestStart;
    onChange();
  });

  pi.on("message_end", async (event) => {
    if (event.message.role !== "assistant" || firstToken === undefined) {
      return;
    }

    const { stopReason, usage } = event.message;
    const seconds = (Date.now() - firstToken) / 1000;
    const failed = stopReason === "error" || stopReason === "aborted";

    // A single chunk gives no usable rate.
    if (!failed && usage.output > 0 && seconds >= 0.25) {
      speed.tokensPerSecond = usage.output / seconds;
    }

    requestStart = undefined;
    firstToken = undefined;
    onChange();
  });

  return speed;
}

function inputTokens(usage: Usage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function trackTotals(pi: ExtensionAPI, onChange: () => void): () => Totals | undefined {
  let done: Totals | undefined;
  let current: Totals | undefined;

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user") {
      return;
    }

    done = { input: 0, output: 0, estimated: false };
    current = done;
    onChange();
  });

  pi.on("message_update", async (event) => {
    const { message } = event;

    if (done === undefined || message.role !== "assistant") {
      return;
    }

    current = {
      input: done.input + inputTokens(message.usage),
      output: done.output + estimateTokens(message),
      estimated: true,
    };
    onChange();
  });

  pi.on("message_end", async (event) => {
    const { message } = event;

    if (done === undefined || message.role !== "assistant") {
      return;
    }

    done = {
      input: done.input + inputTokens(message.usage),
      output: done.output + message.usage.output,
      estimated: false,
    };
    current = done;
    onChange();
  });

  return () => current;
}

export default function (pi: ExtensionAPI) {
  let requestRender: (() => void) | undefined;

  const speed = trackSpeed(pi, () => requestRender?.());
  const totals = trackTotals(pi, () => requestRender?.());
  const sessionCost = trackCost();
  const plans = trackPlans(() => requestRender?.());
  let showsCost = false;

  // Skip network lookups outside the terminal UI.
  const loadPlan = (ctx: ExtensionContext) => {
    if (showsCost && ctx.mode === "tui" && !offline() && isSubscription(ctx)) {
      plans.load(ctx);
    }
  };

  pi.on("model_select", async (_event, ctx) => loadPlan(ctx));
  pi.on("session_shutdown", async () => plans.dispose());

  pi.on("session_start", async (_event, ctx) => {
    const config = loadOrReport(ctx, "The custom status line", "statusline", Config);

    if (config === undefined) {
      return;
    }

    const { segments } = config;

    showsCost = segments.flat().includes("cost");
    loadPlan(ctx);

    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender();

      const unsubscribe = footerData.onBranchChange(requestRender);
      let previous = { width: 0, lines: 0 };

      return {
        dispose() {
          unsubscribe();
          requestRender = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          const statuses = footerData.getExtensionStatuses();

          const tint = (color: Parameters<Theme["fg"]>[0], text: string | undefined) =>
            text && theme.fg(color, text);

          const pieces: Record<Segment, () => (string | undefined)[]> = {
            talk: () => [statuses.get("talk")],
            autoMode: () => [tint("warning", statuses.get("auto-mode"))],
            model: () => [ctx.model && theme.fg("accent", modelKey(ctx.model))],
            thinking: () => [theme.fg("muted", pi.getThinkingLevel())],
            fast: () => [statuses.get("fast")],
            cvp: () => [statuses.get("cvp")],
            daybreak: () => [statuses.get("daybreak")],
            tokens: () => [tint("muted", formatTotals(totals()))],
            cwd: () => {
              const branch = footerData.getGitBranch();

              return [
                tildify(ctx.cwd) + (branch === null ? "" : theme.fg("muted", ` (${branch})`)),
              ];
            },
            context: () => {
              const usage = ctx.getContextUsage();

              return [usage && formatContext(usage, theme)];
            },
            cost: () => [tint("muted", formatCost(sessionCost(ctx), ctx, plans))],
            speed: () => formatSpeed(speed).map((part) => theme.fg("muted", part)),
          };

          const separator = theme.fg("dim", " · ");

          const groups = segments.map((group) =>
            group.flatMap((segment) => pieces[segment]()).filter((part) => part !== undefined),
          );

          const margin = previous.width === width && previous.lines > 1 ? REJOIN_MARGIN : 0;
          const lines = wrapGroups(groups, margin, separator, width);

          previous = { width, lines: lines.length };

          return [...lines, ...wrapParts(otherStatuses(statuses), separator, width)];
        },
      };
    });
  });
}
