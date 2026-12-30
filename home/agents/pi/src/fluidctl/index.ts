import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  anthropicMessagesApi,
  createProvider,
  googleGenerativeAIApi,
  openAIResponsesApi,
  type Api,
  type Model,
} from "@earendil-works/pi-ai/compat";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

import { gatewayOAuth, PROVIDER } from "./oauth.ts";

const GATEWAY = "https://llm.fluidstack.tools";

function served(models: readonly Model<Api>[], api: Api, path: string): Model<Api>[] {
  return models.map(({ compat, ...model }) => ({
    ...model,
    provider: PROVIDER,
    api,
    baseUrl: `${GATEWAY}${path}`,
    // Pi prices a fallback reply only when the providers match.
    compat:
      compat !== undefined && "allowedFallbackModels" in compat
        ? {
            ...compat,
            allowedFallbackModels: compat.allowedFallbackModels?.map((fallback) => ({
              ...fallback,
              provider: PROVIDER,
            })),
          }
        : compat,
  }));
}

function gatewayModels(): Model<Api>[] {
  return [
    ...served(getBuiltinModels("anthropic"), "anthropic-messages", ""),
    ...served(getBuiltinModels("openai"), "openai-responses", "/openai/v1"),
    ...served(getBuiltinModels("google-vertex"), "google-generative-ai", "/vertex/v1beta"),
  ];
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider(
    createProvider({
      id: PROVIDER,
      name: "Fluidstack",
      baseUrl: GATEWAY,
      auth: { oauth: gatewayOAuth },
      models: gatewayModels(),
      api: {
        "anthropic-messages": anthropicMessagesApi(),
        "openai-responses": openAIResponsesApi(),
        "google-generative-ai": googleGenerativeAIApi(),
      },
    }),
  );
}
