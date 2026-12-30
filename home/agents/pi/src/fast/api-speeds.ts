import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { refreshingValue, type RefreshEntry, type RefreshPolicy } from "../lib/core/index.ts";

// Neither pi.dev nor the Anthropic and OpenAI model lists report fast mode.
const CATALOG_URL = "https://models.dev/api.json";

const TIMEOUT_MS = 15_000;

const Provider = Type.Object({
  models: Type.Record(
    Type.String(),
    Type.Object({
      experimental: Type.Optional(
        Type.Object({ modes: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }),
      ),
    }),
  ),
});

const Catalog = Type.Object({ anthropic: Provider, openai: Provider });

type Upstream = keyof Static<typeof Catalog>;

type Speeds = ReadonlyMap<string, ReadonlySet<string>>;

type ApiSpeeds = Record<Upstream, Speeds>;

const POLICY: RefreshPolicy<ApiSpeeds> = {
  name: "The models.dev catalog",
  ttlMs: 6 * 60 * 60_000,
  retryMs: 5 * 60_000,
  maxAgeMs: 7 * 24 * 60 * 60_000,
};

declare global {
  // Subagents share the process. Rename this when ApiSpeeds or RefreshEntry changes.
  var piApiSpeedsV1: Map<string, RefreshEntry<ApiSpeeds>> | undefined;
}

function readSpeeds({ models }: Static<typeof Provider>): Speeds {
  const speeds = new Map(
    Object.entries(models).map(([id, { experimental }]) => [
      id,
      new Set(Object.keys(experimental?.modes ?? {})),
    ]),
  );

  if (!speeds.values().some((names) => names.has("fast"))) {
    throw new Error("The models.dev catalog lists no fast models");
  }

  return speeds;
}

async function download(): Promise<ApiSpeeds> {
  const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });

  if (!response.ok) {
    throw new Error(`The models.dev catalog returned HTTP ${response.status}`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(Catalog, body)) {
    throw new Error("The models.dev catalog has an unexpected format");
  }

  return { anthropic: readSpeeds(body.anthropic), openai: readSpeeds(body.openai) };
}

export async function apiSpeeds(upstream: Upstream): Promise<Speeds> {
  const cache = (globalThis.piApiSpeedsV1 ??= new Map());

  return (await refreshingValue(cache, CATALOG_URL, POLICY, download))[upstream];
}
