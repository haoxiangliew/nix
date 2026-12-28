import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { refreshingValue, type RefreshEntry, type RefreshPolicy } from "../core/index.ts";
import { chatgptClaim } from "./openai-token.ts";

// Values are per account.
export interface CodexModel {
  serviceTiers: ReadonlySet<string>;
  cyber: readonly string[];
  daybreakAvailability: string | undefined;
  truncationPolicy: TruncationPolicy | undefined;
}

export interface TruncationPolicy {
  mode: "tokens" | "bytes";
  limit: number;
}

export type CodexModels = ReadonlyMap<string, CodexModel>;

const CatalogBody = Type.Object({
  models: Type.Array(
    Type.Object({
      slug: Type.String(),
      service_tiers: Type.Optional(Type.Array(Type.Object({ id: Type.String() }))),
      truncation_policy: Type.Optional(
        Type.Object({
          mode: Type.Union([Type.Literal("tokens"), Type.Literal("bytes")]),
          limit: Type.Integer({ minimum: 0 }),
        }),
      ),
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

const CATALOG_MAX_AGE_MS = 30 * 60_000;

const CATALOG_TIMEOUT_MS = 5_000;

const VERSION_TTL_MS = 60 * 60_000;

interface CodexRequest {
  account: string;
  url: string;
  headers: Headers;
}

const CATALOG_POLICY: RefreshPolicy<CodexModels> = {
  name: "The openai-codex model catalog",
  ttlMs: CATALOG_TTL_MS,
  retryMs: CATALOG_RETRY_MS,
  maxAgeMs: CATALOG_MAX_AGE_MS,
};

interface Shared {
  entries: Map<string, RefreshEntry<CodexModels>>;
  version?: { startedAt: number; value: Promise<string> };
}

declare global {
  // Pi gives each extension its own module cache. /reload keeps globals, so rename this
  // when the entry format changes.
  var piCodexCatalogV4: Shared | undefined;
}

export function chatgptAccountId(token: string): string {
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
    body.models.map((model) => [
      model.slug,
      {
        serviceTiers: new Set((model.service_tiers ?? []).map((t) => t.id)),
        cyber: model.available_access_programs?.cyber ?? [],
        daybreakAvailability: model.available_access_programs?.daybreak_availability ?? undefined,
        truncationPolicy: model.truncation_policy,
      },
    ]),
  );
}

// pi-ai accepts base URLs with or without /codex.
function codexUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/codex\/responses$/, "/codex");

  return `${base.endsWith("/codex") ? base : `${base}/codex`}/${path}`;
}

// path is relative to /codex, such as "models".
export async function codexRequest(
  ctx: ExtensionContext,
  model: Model<Api>,
  path: string,
): Promise<CodexRequest> {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);

  if (!auth.ok) {
    throw new Error(auth.error);
  }

  if (auth.apiKey === undefined) {
    throw new Error("openai-codex has no login");
  }

  const account = chatgptAccountId(auth.apiKey);
  const headers = new Headers();

  for (const [name, value] of Object.entries(auth.headers ?? {})) {
    if (value !== null) {
      headers.set(name, value);
    }
  }

  headers.set("Authorization", `Bearer ${auth.apiKey}`);
  headers.set("chatgpt-account-id", account);
  headers.set("originator", "pi");

  return { account, url: codexUrl(auth.baseUrl ?? model.baseUrl, path), headers };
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

function sharedCatalog(): Shared {
  return (globalThis.piCodexCatalogV4 ??= { entries: new Map() });
}

// The latest Codex CLI release.
export function codexClientVersion(): Promise<string> {
  return codexVersion(sharedCatalog());
}

export async function codexAccount(ctx: ExtensionContext, model: Model<Api>): Promise<string> {
  return (await codexRequest(ctx, model, "models")).account;
}

export async function codexModels(ctx: ExtensionContext, model: Model<Api>): Promise<CodexModels> {
  const shared = sharedCatalog();
  const { account, url, headers } = await codexRequest(ctx, model, "models");

  return refreshingValue(shared.entries, account, CATALOG_POLICY, async () =>
    download(url, headers, await codexVersion(shared)),
  );
}
