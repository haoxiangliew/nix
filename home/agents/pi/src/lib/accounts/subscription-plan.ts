import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";

import { errorMessage } from "../core/index.ts";
import { readClaudeProfile } from "./claude-profile.ts";
import { chatgptClaim } from "./openai-token.ts";

const CHATGPT_PLANS = new Map([
  ["prolite", "pro 100"],
  ["pro", "pro 200"],
  ["promax", "pro 500"],
  ["team", "business"],
  ["ent26", "enterprise"],
]);

function chatgptPlanLabel(plan: string): string {
  const known = CHATGPT_PLANS.get(plan);

  if (known !== undefined) {
    return known;
  }

  if (plan.startsWith("self_serve_business_")) {
    return "business";
  }

  return plan.startsWith("enterprise_cbp_") ? "enterprise" : plan;
}

const ChatgptPlan = Type.Object({ chatgpt_plan_type: Type.String({ minLength: 1 }) });

// Max 20x kept its tier name after the rename to Ultra.
const CLAUDE_MAX_TIERS = new Map([
  ["max_5x", "max"],
  ["max_20x", "ultra"],
]);

async function readChatgptPlan(ctx: ExtensionContext): Promise<string> {
  // Unlike getApiKeyForProvider, this reports token refresh failures.
  const token = (await ctx.modelRegistry.getProviderAuth("openai-codex"))?.auth.apiKey;

  if (token === undefined) {
    throw new Error("openai-codex has no login");
  }

  return chatgptPlanLabel(chatgptClaim(token, ChatgptPlan, "ChatGPT plan").chatgpt_plan_type);
}

async function readClaudePlan(ctx: ExtensionContext): Promise<string | undefined> {
  const token = (await ctx.modelRegistry.getProviderAuth("anthropic"))?.auth.apiKey;

  // API keys have no plan.
  if (token?.startsWith("sk-ant-oat") !== true) {
    return undefined;
  }

  const { subscriptionType, organizationType, planTier } = await readClaudeProfile(token);

  if (subscriptionType === undefined) {
    return organizationType ?? undefined;
  }

  if (subscriptionType !== "max") {
    return subscriptionType;
  }

  if (planTier === undefined) {
    throw new Error("the Claude OAuth profile names no tier for the Max plan");
  }

  return CLAUDE_MAX_TIERS.get(planTier) ?? "max";
}

type PlanReader = (ctx: ExtensionContext) => Promise<string | undefined>;

const readers = new Map<string, PlanReader>([
  ["openai-codex", readChatgptPlan],
  ["anthropic", readClaudePlan],
]);

export interface PlanTracker {
  // Ignore late results after session shutdown.
  dispose(): void;
  load(ctx: ExtensionContext): void;
  label(provider: string): string | undefined;
}

export function trackPlans(onChange: () => void): PlanTracker {
  const labels = new Map<string, string>();
  const loading = new Set<string>();
  // Using ctx after session shutdown throws.
  let disposed = false;

  const load = (ctx: ExtensionContext) => {
    const provider = ctx.model?.provider;
    const reader = provider === undefined ? undefined : readers.get(provider);

    if (provider === undefined || reader === undefined) {
      return;
    }

    if (loading.has(provider)) {
      return;
    }

    loading.add(provider);
    void lookup(ctx, provider, reader);
  };

  const lookup = async (ctx: ExtensionContext, provider: string, reader: PlanReader) => {
    let label: string | undefined;
    let failure: string | undefined;

    try {
      label = await reader(ctx);
    } catch (error) {
      failure = errorMessage(error);
    }

    loading.delete(provider);

    if (label === undefined) {
      labels.delete(provider);
    } else {
      labels.set(provider, label);
    }

    if (disposed) {
      return;
    }

    if (failure !== undefined) {
      ctx.ui.notify(`Couldn't read the ${provider} plan. ${failure}`, "warning");
    }

    onChange();
  };

  return {
    dispose() {
      disposed = true;
    },
    load,
    label: (provider) => labels.get(provider),
  };
}
