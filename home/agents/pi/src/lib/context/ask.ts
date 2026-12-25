import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

import { contentText } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";

import { errorMessage } from "../core/index.ts";
import { recordUsage } from "./cache-refresh.ts";
import { askWarm, replyFailure, type Forked } from "./summary-fork.ts";

const COLD_CHARACTERS = 40_000;

export type AskSession = (
  ctx: ExtensionContext,
  prompt: string,
  signal: AbortSignal,
) => Promise<Forked>;

// Don't send the conversation to a new model before the user does.
export function wroteReply(model: Model<Api> | undefined, reply: AssistantMessage): boolean {
  return model?.provider === reply.provider && model.id === reply.model;
}

export function parseJsonReply<T extends TSchema>(schema: T, reply: string): Static<T> {
  // Some models wrap the JSON in a code fence.
  const value: unknown = JSON.parse(/\{.*\}/s.exec(reply)?.[0] ?? reply);

  if (!Value.Check(schema, value)) {
    throw new Error("the reply doesn't match the requested JSON schema");
  }

  return value;
}

function recentConversation(ctx: ExtensionContext): string {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const conversation = messages.filter((message) => message.role !== "system");

  return serializeConversation(convertToLlm(conversation)).slice(-COLD_CHARACTERS);
}

export function sessionAsker(pi: ExtensionAPI, kind: string): AskSession {
  let closed = false;

  pi.on("session_shutdown", () => {
    closed = true;
  });

  const askCold: AskSession = async (ctx, prompt, signal) => {
    const { model } = ctx;

    if (!model) {
      return { failure: "no model is selected" };
    }

    const text = `<conversation>\n${recentConversation(ctx)}\n</conversation>\n\n${prompt}`;
    const level = pi.getThinkingLevel();

    const reply = await ctx.modelRegistry
      .streamSimple(
        model,
        { messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] },
        { signal, reasoning: level === "off" ? undefined : level },
      )
      .result();

    if (!closed) {
      recordUsage(pi, kind, model, reply.usage);
    }

    const failure = replyFailure(reply);

    if (failure !== undefined) {
      return { failure };
    }

    return { text: contentText(reply.content, ""), usage: reply.usage, dropped: 0 };
  };

  return async (ctx, prompt, signal) => {
    try {
      return (await askWarm(pi, ctx, prompt, signal)) ?? (await askCold(ctx, prompt, signal));
    } catch (error) {
      return { failure: errorMessage(error) };
    }
  };
}
