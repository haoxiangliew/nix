import type { FastModeDisabledReason } from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface AnthropicFastSupport {
  readonly supported: boolean;
  readonly reason?: FastModeDisabledReason;
}

type AnthropicFastLookup = (
  ctx: ExtensionContext,
  model: Model<Api>,
) => Promise<AnthropicFastSupport>;

declare global {
  // anthropic/ sets this. Pi gives each extension its own module cache.
  var anthropicFastLookup: AnthropicFastLookup | undefined;
}
