import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { chatgptClaim } from "./openai-token.ts";

// Values are per account.
export interface CodexModel {
  serviceTiers: ReadonlySet<string>;
  cyber: readonly string[];
  daybreakAvailability: string | undefined;
}

export type CodexModels = ReadonlyMap<string, CodexModel>;

const CatalogBody = Type.Object({
  models: Type.Array(
    Type.Object({
      slug: Type.String(),
      service_tiers: Type.Optional(Type.Array(Type.Object({ id: Type.String() }))),
      available_access_programs: Type.Optional(
        Type.Union([
          Type.Null(),
          Type.Object({
            cyber: Type.Optional(Type.Array(Type.String())),
            daybreak_availability: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          }),
        ]),
      ),
    }),
  ),
});

const CODEX_RELEASE_URL = "https://registry.npmjs.org/@openai/codex/latest";

const NpmRelease = Type.Object({ version: Type.String({ minLength: 1 }) });

const AccountId = Type.Object({ chatgpt_account_id: Type.String({ minLength: 1 }) });

const CATALOG_TTL_MS = 5 * 60_000;

const CATALOG_RETRY_MS = 30_000;

const CATALOG_TIMEOUT_MS = 5_000;

const VERSION_TTL_MS = 60 * 60_000;

interface CatalogRequest {
  account: string;
  url: string;
  headers: Headers;
}

interface CatalogEntry {
  startedAt: number;
  failed: boolean;
  refreshing: boolean;
  models: Promise<CodexModels>;
}

interface Shared {
  entries: Map<string, CatalogEntry>;
  version?: { startedAt: number; value: Promise<string> };
}

declare global {
  // Pi gives each extension its own module cache.
  var piCodexCatalog: Shared | undefined;
}

function accountId(token: string): string {
  return chatgptClaim(token, AccountId, "ChatGPT account ID").chatgpt_account_id;
}

async function latestCodexVersion(): Promise<string> {
  const response = await fetch(CODEX_RELEASE_URL, {
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`npm returned HTTP ${response.status} for the latest Codex release`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(NpmRelease, body)) {
    throw new Error("npm returned an unexpected format for the latest Codex release");
  }

  return body.version;
}

async function download(url: string, headers: Headers, version: string): Promise<CodexModels> {
  const response = await fetch(`${url}?client_version=${encodeURIComponent(version)}`, {
    headers,
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`The openai-codex model catalog returned HTTP ${response.status}`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(CatalogBody, body)) {
    throw new Error("The openai-codex model catalog has an unexpected format");
  }

  return new Map(
    body.models.map(({ slug, service_tiers = [], available_access_programs: programs }) => [
      slug,
      {
        serviceTiers: new Set(service_tiers.map((t) => t.id)),
        cyber: programs?.cyber ?? [],
        daybreakAvailability: programs?.daybreak_availability ?? undefined,
      },
    ]),
  );
}

// pi-ai accepts base URLs with or without /codex.
function catalogUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/codex\/responses$/, "/codex");

  return `${base.endsWith("/codex") ? base : `${base}/codex`}/models`;
}

async function catalogRequest(ctx: ExtensionContext, model: Model<Api>): Promise<CatalogRequest> {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);

  if (!auth.ok) {
    throw new Error(auth.error);
  }

  if (auth.apiKey === undefined) {
    throw new Error("openai-codex has no login");
  }

  const account = accountId(auth.apiKey);
  const headers = new Headers();

  for (const [name, value] of Object.entries(auth.headers ?? {})) {
    if (value !== null) {
      headers.set(name, value);
    }
  }

  headers.set("Authorization", `Bearer ${auth.apiKey}`);
  headers.set("chatgpt-account-id", account);
  headers.set("originator", "pi");

  return { account, url: catalogUrl(auth.baseUrl ?? model.baseUrl), headers };
}

// The catalog requires client_version.
function codexVersion(shared: Shared): Promise<string> {
  if (shared.version !== undefined && Date.now() - shared.version.startedAt < VERSION_TTL_MS) {
    return shared.version.value;
  }

  const version = { startedAt: Date.now(), value: latestCodexVersion() };

  shared.version = version;

  version.value.catch(() => {
    if (shared.version === version) {
      shared.version = undefined;
    }
  });

  return version.value;
}

function start(shared: Shared, { url, headers }: CatalogRequest): CatalogEntry {
  const models = (async () => download(url, headers, await codexVersion(shared)))();

  const entry: CatalogEntry = { startedAt: Date.now(), failed: false, refreshing: false, models };

  // Callers get the error from models.
  models.catch(() => {
    entry.failed = true;
  });

  return entry;
}

export async function codexAccount(ctx: ExtensionContext, model: Model<Api>): Promise<string> {
  return (await catalogRequest(ctx, model)).account;
}

export async function codexModels(ctx: ExtensionContext, model: Model<Api>): Promise<CodexModels> {
  const shared = (globalThis.piCodexCatalog ??= { entries: new Map() });
  const request = await catalogRequest(ctx, model);
  const entry = shared.entries.get(request.account);
  const age = entry === undefined ? Infinity : Date.now() - entry.startedAt;

  if (entry === undefined || (entry.failed && age > CATALOG_RETRY_MS)) {
    const fresh = start(shared, request);

    shared.entries.set(request.account, fresh);

    return fresh.models;
  }

  if (!entry.failed && !entry.refreshing && age > CATALOG_TTL_MS) {
    const next = start(shared, request);
    const replace = () => shared.entries.set(request.account, next);

    entry.refreshing = true;
    void next.models.then(replace, replace);
  }

  return entry.models;
}
