import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PROVIDER = "openai-codex";

// Falls back to any openai-codex model.
export function codexModel(ctx: ExtensionContext, id?: string): Model<Api> | undefined {
  const models = ctx.modelRegistry.getAll().filter(({ provider }) => provider === PROVIDER);

  return models.find((model) => model.id === id) ?? models[0];
}
