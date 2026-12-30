import type { FastModeDisabledReason } from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model } from "@earendil-works/pi-ai";

import {
  DynamicBorder,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageEndEvent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Spacer,
  Text,
  type Keybinding,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { codexModels, type CodexModel, type CodexModels } from "../lib/accounts/index.ts";
import { expiringCacheTtlMs, forkReplays } from "../lib/context/index.ts";
import {
  errorMessage,
  loadOrReport,
  loadSettings,
  modelKey,
  saveSetting,
} from "../lib/core/index.ts";
import { apiSpeeds } from "./api-speeds.ts";
import { speedSwitch, type SpeedSwitch } from "./speed-switch.ts";

const Config = Type.Object(
  {
    beta: Type.String({ minLength: 1, default: "fast-mode-2026-02-01" }),
    costMultiplier: Type.Number({ minimum: 1, default: 2 }),
    ultrafastCostMultiplier: Type.Number({ minimum: 1, default: 6 }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const SPEEDS = ["off", "fast", "ultrafast"] as const;

type Speed = (typeof SPEEDS)[number];

const SpeedSetting = Type.Enum(SPEEDS);

const FastMode = Type.Record(Type.String(), SpeedSetting, { default: {} });

const SESSION_ENTRY = "fast-speed";

// A null speed clears the model's session override.
const SessionSpeed = Type.Object({
  model: Type.String(),
  speed: Type.Union([SpeedSetting, Type.Null()]),
});

declare global {
  // This flag must survive /new and /resume so startup flags cannot override a saved default.
  var fastFlagsCleared: boolean | undefined;
}

const Payload = Type.Object({ betas: Type.Optional(Type.Array(Type.String())) });

// Codex may serve a different tier than the one requested.
const ResponseDone = Type.Object({
  type: Type.Union([
    Type.Literal("response.completed"),
    Type.Literal("response.incomplete"),
    Type.Literal("response.done"),
  ]),
  response: Type.Object({ service_tier: Type.String() }),
});

const AnthropicSpeed = Type.Object({
  type: Type.Literal("message_start"),
  message: Type.Object({ usage: Type.Object({ speed: Type.String() }) }),
});

// "anthropic" is Anthropic's fast mode. The others are OpenAI service tiers.
type Tier = "anthropic" | "priority" | "ultrafast";

type Catalog = (ctx: ExtensionContext, model: Model<Api>) => Promise<CodexModels>;

const PRIORITY_COST_MULTIPLIER = 2;
const GPT_5_5_PRIORITY_COST_MULTIPLIER = 2.5;

type Speeds = Record<Speed, Tier | undefined>;

type AssistantMessage = Extract<MessageEndEvent["message"], { role: "assistant" }>;

type Cost = AssistantMessage["usage"]["cost"];

interface Choice {
  speed: Speed;
  persist: boolean;
  picked: boolean;
}

interface OptionState {
  selected: boolean;
  current: boolean;
  saved: boolean;
}

// /fast can change mid-request. Price the reply at the original tier.
interface Request {
  config: Config;
  tier: Tier;
  served?: string;
}

const anthropicNotes = new Map<string, string>();

// "preference" means the organization turned fast mode off.
const REASONS: Record<FastModeDisabledReason, string> = {
  free: "paid plans only",
  preference: "disabled by your organization",
  extra_usage_disabled: "usage credits off",
  network_error: "check failed",
  unknown: "unavailable",
  not_first_party: "not on this provider",
  disabled_by_env: "disabled by environment",
  model_not_allowed: "model not allowed",
  sdk_opt_in_required: "not opted in",
  pending: "still checking",
};

function unavailable(model: Model<Api> | undefined): string | undefined {
  return model && anthropicNotes.get(modelKey(model));
}

function failureNote(ctx: ExtensionContext): string {
  const { model } = ctx;

  return model?.provider === "anthropic" && !usesApi(ctx, model)
    ? "Claude Code check failed"
    : "catalog failed";
}

function setNote(model: Model<Api>, note: string | undefined): void {
  if (note === undefined) {
    anthropicNotes.delete(modelKey(model));
  } else {
    anthropicNotes.set(modelKey(model), note);
  }
}

async function anthropicTier(ctx: ExtensionContext, model: Model<Api>): Promise<Tier | undefined> {
  const lookup = globalThis.anthropicFastLookup;

  if (lookup === undefined) {
    throw new Error("Anthropic fast mode needs the anthropic/ extension, which isn't loaded.");
  }

  const { supported, reason } = await lookup(ctx, model);

  setNote(model, reason && REASONS[reason]);

  return supported ? "anthropic" : undefined;
}

// The fluidstack login is OAuth, but its gateway uses API accounts.
function usesApi(ctx: ExtensionContext, model: Model<Api>): boolean {
  return (
    model.provider === "fluidstack" ||
    (["anthropic", "openai"].includes(model.provider) && !ctx.modelRegistry.isUsingOAuth(model))
  );
}

async function apiTier({ api, id }: Model<Api>, speed: Speed): Promise<Tier | undefined> {
  if (api !== "anthropic-messages" && api !== "openai-responses") {
    return undefined;
  }

  const upstream = api === "anthropic-messages" ? "anthropic" : "openai";
  const speeds = (await apiSpeeds(upstream)).get(id);

  if (!speeds?.has("fast")) {
    return undefined;
  }

  if (upstream === "anthropic") {
    return "anthropic";
  }

  return speed === "ultrafast" && speeds.has("ultrafast") ? "ultrafast" : "priority";
}

const NEXT: Record<Speed, Speed> = { off: "fast", fast: "ultrafast", ultrafast: "off" };

const PREVIOUS: Record<Speed, Speed> = { off: "ultrafast", fast: "off", ultrafast: "fast" };

function savedSpeed(model: Model<Api>): Speed {
  return loadSettings("fastMode", FastMode)[modelKey(model)] ?? "off";
}

function saveSpeed(model: Model<Api>, speed: Speed): void {
  const speeds = loadSettings("fastMode", FastMode);

  if (speed === "off") {
    delete speeds[modelKey(model)];
  } else {
    speeds[modelKey(model)] = speed;
  }

  saveSetting("fastMode", speeds);
}

async function tierFor(
  ctx: ExtensionContext,
  catalog: Catalog,
  speed: Speed,
): Promise<Tier | undefined> {
  const { model } = ctx;

  if (speed === "off" || model === undefined) {
    return undefined;
  }

  if (usesApi(ctx, model)) {
    setNote(model, undefined);

    return apiTier(model, speed);
  }

  if (model.provider === "anthropic") {
    return anthropicTier(ctx, model);
  }

  if (model.provider !== "openai-codex") {
    return undefined;
  }

  return codexTier((await catalog(ctx, model)).get(model.id), speed);
}

function codexTier(entry: CodexModel | undefined, speed: Speed): Tier | undefined {
  const tiers = entry?.serviceTiers ?? new Set();

  if (speed === "ultrafast" && tiers.has("ultrafast")) {
    return "ultrafast";
  }

  return tiers.has("priority") ? "priority" : undefined;
}

async function speedsFor(ctx: ExtensionContext, catalog: Catalog): Promise<Speeds> {
  return {
    off: undefined,
    fast: await tierFor(ctx, catalog, "fast"),
    ultrafast: await tierFor(ctx, catalog, "ultrafast"),
  };
}

function tierLabel(tier: Tier): Speed {
  return tier === "ultrafast" ? "ultrafast" : "fast";
}

function tierMultiplier(tier: Tier | undefined, config: Config, modelId: string): number {
  if (tier === undefined) {
    return 1;
  }

  if (tier === "anthropic") {
    return config.costMultiplier;
  }

  if (tier === "ultrafast") {
    return config.ultrafastCostMultiplier;
  }

  return modelId === "gpt-5.5" ? GPT_5_5_PRIORITY_COST_MULTIPLIER : PRIORITY_COST_MULTIPLIER;
}

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function rewriteNote(plan: SpeedSwitch): string {
  return `rewrites ${Math.round(plan.tokens / 1000)}k tokens of prompt cache, about ${dollars(plan.rewrite)}`;
}

function compactFirst(ctx: ExtensionContext): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();

  ctx.compact({ onComplete: () => resolve(true), onError: () => resolve(false) });

  return promise;
}

async function confirmSwitch(
  ctx: ExtensionContext,
  speed: Speed,
  plan: SpeedSwitch,
): Promise<boolean> {
  const compact = `Compact, then switch (about ${dollars(plan.compacted)})`;
  const now = `Switch now (${rewriteNote(plan)})`;

  const answer = await ctx.ui.select(`Switching to ${speed} rewrites the prompt cache`, [
    compact,
    now,
  ]);

  if (answer !== compact) {
    return answer === now;
  }

  if (await compactFirst(ctx)) {
    return true;
  }

  ctx.ui.notify("The speed is unchanged, because the session didn't compact.", "warning");

  return false;
}

function scaleCost(cost: Cost, multiplier: number): Cost {
  const input = cost.input * multiplier;
  const output = cost.output * multiplier;
  const cacheRead = cost.cacheRead * multiplier;
  const cacheWrite = cost.cacheWrite * multiplier;

  return {
    ...cost,
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

function multiplierFor(message: AssistantMessage, request: Request): number | undefined {
  const { config, tier, served } = request;

  if (tier === "anthropic") {
    // Pi doesn't price usage.speed.
    return served === "fast" ? config.costMultiplier : undefined;
  }

  // Codex always reports the default tier. Use the requested tier for pricing.
  if (message.provider === "openai-codex" && served === "default") {
    return tierMultiplier(tier, config, message.model);
  }

  // Pi accounts for priority pricing but charges the standard rate for ultrafast.
  return served === "ultrafast" ? config.ultrafastCostMultiplier : undefined;
}

function optionLine(
  theme: Theme,
  speed: Speed,
  state: OptionState,
  tier: Tier | undefined,
): string {
  const cursor = state.selected ? theme.fg("accent", "→ ") : "  ";
  const check = state.current ? theme.fg("accent", "✓ ") : "  ";
  const label = state.selected ? theme.fg("accent", speed) : speed;

  const fallback =
    speed === "ultrafast" && tier !== undefined && tier !== "ultrafast"
      ? theme.fg("muted", " · fast on this model")
      : "";

  const badge = state.saved ? theme.fg("muted", " · default") : "";

  return `${cursor}${check}${label}${fallback}${badge}`;
}

function supportNote(theme: Theme, speeds: Speeds, failed: boolean, ctx: ExtensionContext): string {
  if (failed) {
    return theme.fg("error", ` (${failureNote(ctx)})`);
  }

  return speeds.fast === undefined
    ? theme.fg("warning", ` (${unavailable(ctx.model) ?? "unsupported"})`)
    : "";
}

function pickerFrame(
  ctx: ExtensionContext,
  support: string,
  theme: Theme,
  list: Container,
  keybindings: KeybindingsManager,
): Container {
  const model = ctx.model === undefined ? "no model" : modelKey(ctx.model);

  function hint(binding: Keybinding, label: string): string {
    const keys = keybindings.getKeys(binding).join("/");

    return keys === "" ? "" : theme.fg("dim", keys) + theme.fg("muted", ` ${label}`);
  }

  const hints = [
    hint("tui.select.confirm", "to apply for this session"),
    hint("app.models.save", "to save to settings.json"),
    hint("tui.select.cancel", "to cancel"),
  ]
    .filter(Boolean)
    .join(theme.fg("dim", " · "));

  const frame = new Container();
  const border = (line: string) => theme.fg("border", line);

  for (const child of [
    new DynamicBorder(border),
    new Spacer(1),
    new Text(theme.fg("muted", `Speed for ${model}`) + support, 0, 0),
    new Spacer(1),
    list,
    new Spacer(1),
    new Text(`  ${hints}`, 0, 0),
    new DynamicBorder(border),
  ]) {
    frame.addChild(child);
  }

  return frame;
}

function pick(
  ctx: ExtensionContext,
  speeds: Speeds,
  current: Speed,
  saved: Speed,
  failed: boolean,
): Promise<Choice | undefined> {
  return ctx.ui.custom<Choice | undefined>((tui, theme, keybindings, done) => {
    let selected = current;

    const list = new Container();

    function updateList(): void {
      list.clear();

      for (const speed of SPEEDS) {
        const state = {
          selected: speed === selected,
          current: speed === current,
          saved: speed === saved,
        };

        list.addChild(new Text(optionLine(theme, speed, state, speeds[speed]), 0, 0));
      }
    }

    const container = pickerFrame(
      ctx,
      supportNote(theme, speeds, failed, ctx),
      theme,
      list,
      keybindings,
    );

    updateList();

    return {
      render: (width: number) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput(data: string) {
        if (keybindings.matches(data, "tui.select.up")) {
          selected = PREVIOUS[selected];
          updateList();
        } else if (keybindings.matches(data, "tui.select.down")) {
          selected = NEXT[selected];
          updateList();
        } else if (keybindings.matches(data, "tui.select.confirm")) {
          done({ speed: selected, persist: false, picked: true });
        } else if (keybindings.matches(data, "app.models.save")) {
          done({ speed: selected, persist: true, picked: true });
        } else if (keybindings.matches(data, "tui.select.cancel")) {
          done(undefined);
        }

        tui.requestRender();
      },
    };
  });
}

async function pickWithCatalog(
  ctx: ExtensionContext,
  load: () => Promise<Speeds>,
  current: Speed,
  saved: Speed,
): Promise<Choice | undefined> {
  let speeds: Speeds;
  let failed = false;

  // Keep the picker available during outages so users can turn fast mode off.
  try {
    speeds = await load();
  } catch (cause) {
    ctx.ui.notify(errorMessage(cause), "error");
    speeds = { off: undefined, fast: undefined, ultrafast: undefined };
    failed = true;
  }

  return pick(ctx, speeds, current, saved, failed);
}

async function choose(
  arg: string,
  ctx: ExtensionContext,
  openPicker: () => Promise<Choice | undefined>,
  current: Speed,
): Promise<Choice | undefined> {
  const speed = arg === "on" ? "fast" : SPEEDS.find((s) => s === arg);

  if (speed !== undefined) {
    return { speed, persist: false, picked: false };
  }

  if (arg !== "") {
    ctx.ui.notify(`Unknown /fast argument "${arg}". Use on, off, fast, or ultrafast.`, "error");

    return undefined;
  }

  if (ctx.mode !== "tui") {
    return { speed: current === "off" ? "fast" : "off", persist: false, picked: false };
  }

  return openPicker();
}

function statusText(
  theme: Theme,
  speed: Speed,
  tier: Tier | undefined,
  reason: string | undefined,
): string | undefined {
  if (speed === "off") {
    return undefined;
  }

  if (tier === undefined) {
    return theme.fg("muted", `${speed} (${reason ?? "unsupported model"})`);
  }

  if (tierLabel(tier) === speed) {
    return theme.fg("accent", speed);
  }

  return theme.fg("accent", tierLabel(tier)) + theme.fg("muted", ` (no ${speed})`);
}

function handleRequests(
  pi: ExtensionAPI,
  resolve: (ctx: ExtensionContext) => Promise<[Config, Tier | undefined] | undefined>,
  sent: (model: Model<Api> | undefined, tier: Tier | undefined) => void,
): void {
  let request: Request | undefined;
  let asked: [Model<Api> | undefined, Tier | undefined] | undefined;

  pi.on("before_provider_request", async (event, ctx) => {
    const settings = await resolve(ctx);
    const { payload } = event;

    request = undefined;
    asked = undefined;

    if (settings === undefined || !Value.Check(Payload, payload)) {
      return;
    }

    const [config, tier] = settings;

    asked = [ctx.model, tier];

    if (tier === undefined) {
      return;
    }

    request = { config, tier };

    // Mutate in place so compaction captures the change regardless of hook order.
    if (tier !== "anthropic") {
      return Object.assign(payload, { service_tier: tier });
    }

    const betas = payload.betas ?? [];

    return Object.assign(payload, { speed: "fast", betas: [...new Set([...betas, config.beta])] });
  });

  pi.on("provider_stream_event", async (event) => {
    const { data } = event;

    if (request === undefined) {
      return;
    }

    if (Value.Check(ResponseDone, data)) {
      request.served = data.response.service_tier;
    }

    if (request.tier === "anthropic" && Value.Check(AnthropicSpeed, data)) {
      request.served = data.message.usage.speed;
    }
  });

  pi.on("message_end", async (event) => {
    const { message } = event;

    if (message.role !== "assistant") {
      return;
    }

    if (asked !== undefined && message.stopReason !== "error") {
      sent(...asked);
    }

    asked = undefined;

    if (request === undefined) {
      return;
    }

    const multiplier = multiplierFor(message, request);

    request = undefined;

    if (multiplier === undefined) {
      return;
    }

    const cost = scaleCost(message.usage.cost, multiplier);

    return { message: { ...message, usage: { ...message.usage, cost } } };
  });
}

export default function (pi: ExtensionAPI) {
  let config: Config | undefined;
  let flagSpeed: Speed | undefined;
  const sessionSpeeds = new Map<string, Speed>();
  // Ignore stale status updates after a slow catalog lookup.
  let updates = 0;
  const catalog: Catalog = codexModels;
  let cached: { model: string; tier: Tier | undefined } | undefined;

  function speedOf(model: Model<Api> | undefined): Speed {
    return model === undefined
      ? "off"
      : (sessionSpeeds.get(modelKey(model)) ?? flagSpeed ?? savedSpeed(model));
  }

  function restore(ctx: ExtensionContext): void {
    sessionSpeeds.clear();
    cached = undefined;

    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY) {
        continue;
      }

      if (!Value.Check(SessionSpeed, entry.data)) {
        throw new Error(
          `${SESSION_ENTRY} session entry ${entry.id} holds ${JSON.stringify(entry.data)}`,
        );
      }

      const { model, speed } = entry.data;

      if (speed === null) {
        sessionSpeeds.delete(model);
      } else {
        sessionSpeeds.set(model, speed);
      }
    }

    applyLater(ctx);
  }

  handleRequests(pi, apply, (model, tier) => {
    cached = model && { model: modelKey(model), tier };
  });

  pi.registerFlag("fast", {
    description: "Start in fast mode",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("ultrafast", {
    description: "Start in ultrafast mode, or fast on models without it",
    type: "boolean",
    default: false,
  });

  async function apply(ctx: ExtensionContext): Promise<[Config, Tier | undefined] | undefined> {
    if (config === undefined) {
      return undefined;
    }

    const settings = config;
    const { theme } = ctx.ui;
    const update = ++updates;
    const speed = speedOf(ctx.model);
    let tier: Tier | undefined;

    try {
      tier = await tierFor(ctx, catalog, speed);
    } catch (error) {
      // Pi reports the rethrown error. The status shows that this speed has no tier.
      if (update === updates) {
        ctx.ui.setStatus("fast", theme.fg("error", `${speed} (${failureNote(ctx)})`));
      }

      throw error;
    }

    if (update === updates) {
      ctx.ui.setStatus("fast", statusText(theme, speed, tier, unavailable(ctx.model)));
    }

    return [settings, tier];
  }

  function applyLater(ctx: ExtensionContext): void {
    void apply(ctx)
      .catch((cause: unknown) => ctx.ui.notify(errorMessage(cause), "error"))
      .catch(() => {
        // The session ended before the error notice could show.
      });
  }

  async function switchPlan(
    ctx: ExtensionContext,
    settings: Config,
    model: Model<Api>,
    speed: Speed,
  ): Promise<SpeedSwitch | undefined> {
    const ttlMs = expiringCacheTtlMs(model);

    if (ttlMs === undefined) {
      return undefined;
    }

    const key = modelKey(model);
    const known = cached?.model === key ? cached : undefined;
    let from: Tier | undefined;
    let to: Tier | undefined;

    // A catalog outage must not block switching off. The request reports the error.
    try {
      from = known ? known.tier : await tierFor(ctx, catalog, speedOf(model));
      to = await tierFor(ctx, catalog, speed);
    } catch {
      return undefined;
    }

    if (from === to) {
      return undefined;
    }

    return speedSwitch(ctx, model, ttlMs, {
      from: tierMultiplier(from, settings, model.id),
      to: tierMultiplier(to, settings, model.id),
      replays: forkReplays(pi, ctx.sessionManager.getBranch(), key),
    });
  }

  async function allowSwitch(
    ctx: ExtensionContext,
    plan: SpeedSwitch | undefined,
    speed: Speed,
    picked: boolean,
  ): Promise<boolean> {
    if (plan === undefined) {
      return true;
    }

    if (picked) {
      return confirmSwitch(ctx, speed, plan);
    }

    ctx.ui.notify(
      `Switching to ${speed} ${rewriteNote(plan)}. Compacting first would cost about ${dollars(plan.compacted)}.`,
      "warning",
    );

    return true;
  }

  pi.registerCommand("fast", {
    description: "Select a speed (off, fast, ultrafast)",
    handler: async (args, ctx) => {
      if (config === undefined) {
        ctx.ui.notify("Fast mode is off because `fast` in settings.json is invalid.", "error");

        return;
      }

      const { model } = ctx;

      if (model === undefined) {
        ctx.ui.notify("Select a model before setting its speed.", "error");

        return;
      }

      const settings = config;
      const current = speedOf(model);

      const choice = await choose(
        args.trim(),
        ctx,
        () => pickWithCatalog(ctx, () => speedsFor(ctx, catalog), current, savedSpeed(model)),
        current,
      );

      if (choice === undefined) {
        return;
      }

      const { speed, persist, picked } = choice;
      const key = modelKey(model);
      const plan = await switchPlan(ctx, settings, model, speed);

      if (!(await allowSwitch(ctx, plan, speed, picked))) {
        return;
      }

      if (persist) {
        saveSpeed(model, speed);
        globalThis.fastFlagsCleared = true;
        flagSpeed = undefined;

        if (sessionSpeeds.has(key)) {
          pi.appendEntry(SESSION_ENTRY, { model: key, speed: null });
          sessionSpeeds.delete(key);
        }

        ctx.ui.notify(`Default speed for ${key}: ${speed}`);
      } else {
        pi.appendEntry(SESSION_ENTRY, { model: key, speed });
        sessionSpeeds.set(key, speed);
        ctx.ui.notify(`Session speed for ${key}: ${speed}`);
      }

      await apply(ctx);
    },
  });

  pi.on("model_select", async (_event, ctx) => {
    applyLater(ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    config = loadOrReport(ctx, "Fast mode", "fast", Config);

    if (config === undefined) {
      ctx.ui.setStatus("fast", undefined);

      return;
    }

    if (globalThis.fastFlagsCleared === true) {
      flagSpeed = undefined;
    } else if (pi.getFlag("ultrafast") === true) {
      flagSpeed = "ultrafast";
    } else if (pi.getFlag("fast") === true) {
      flagSpeed = "fast";
    }

    restore(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => restore(ctx));
}
