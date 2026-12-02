import type {
  FetchFunction,
  ModelsRequestTransforms,
  ProviderHeaders,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { requestHeaders, type FetchInput } from "../lib/core/index.ts";
import { billingFetch, type BillingSession } from "./billing-fetch.ts";

export const BILLING_TOKEN_HEADER = "x-pi-anthropic-billing";

// Marks extension calls, which aren't agent-loop requests.
export const BILLING_SIDE_HEADER = "x-pi-anthropic-billing-side";

type Registry = Pick<ExtensionContext["modelRegistry"], "stream" | "streamSimple" | "complete">;

function taggedOptions<T extends ModelsRequestTransforms | undefined>(
  provider: string,
  options: T,
  token: string,
): T {
  if (provider !== "anthropic") {
    return options;
  }

  const transform = options?.transformHeaders;

  return {
    ...options,
    transformHeaders: async (headers: ProviderHeaders): Promise<ProviderHeaders> => ({
      ...(transform === undefined ? headers : await transform(headers)),
      [BILLING_TOKEN_HEADER]: token,
      [BILLING_SIDE_HEADER]: "1",
    }),
  };
}

// Pi doesn't fire before_provider_headers for calls through ctx.modelRegistry, so tag them here.
// Each session has its own registry, so patching it can't affect another session.
export function routeBillingRegistry(registry: Registry, token: string): void {
  const stream = registry.stream.bind(registry);
  const streamSimple = registry.streamSimple.bind(registry);
  const complete = registry.complete.bind(registry);

  Object.assign(registry, {
    stream: (model, context, options) =>
      stream(model, context, taggedOptions(model.provider, options, token)),
    streamSimple: (model, context, options) =>
      streamSimple(model, context, taggedOptions(model.provider, options, token)),
    complete: (model, context, options) =>
      complete(model, context, taggedOptions(model.provider, options, token)),
  } satisfies Registry);
}

export type BillingHandler = (upstream: FetchFunction, side: boolean) => FetchFunction;

export interface Shared {
  handlers: Map<string, BillingHandler>;
  sessions: Map<string, BillingSession>;
}

declare global {
  var anthropicBillingState: Shared | undefined;
}

function untag(input: FetchInput, init: RequestInit | undefined) {
  const headers = requestHeaders(input, init);

  const token = headers.get(BILLING_TOKEN_HEADER);
  const side = headers.has(BILLING_SIDE_HEADER);

  if (token === null && !side) {
    return { token, side, init };
  }

  headers.delete(BILLING_TOKEN_HEADER);
  headers.delete(BILLING_SIDE_HEADER);

  return { token, side, init: { ...init, headers } };
}

export function createRouter(shared: Shared, upstream: FetchFunction): FetchFunction {
  const wrapped = (input: FetchInput, init?: RequestInit): Promise<Response> => {
    const routed = untag(input, init);

    const handler = routed.token === null ? undefined : shared.handlers.get(routed.token);

    const send =
      handler === undefined
        ? billingFetch(
            upstream,
            new Error("Anthropic billing session is unavailable. Request blocked."),
          )
        : handler(upstream, routed.side);

    return send(input, routed.init);
  };

  return Object.assign(wrapped, upstream);
}
