import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { errorMessage } from "../core/index.ts";
import { chatgptClaim } from "./openai-token.ts";

// Values are per account.
export interface CodexModel {
  serviceTiers: ReadonlySet<string>;
  cyber: readonly string[];
  daybreakAvailability: string | undefined;
  supportedTools: ReadonlySet<string>;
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
      experimental_supported_tools: Type.Optional(Type.Array(Type.String())),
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

export interface CodexRequest {
  account: string;
  url: string;
  headers: Headers;
}

interface CatalogEntry {
  startedAt: number;
  refreshAt: number;
  failed: boolean;
  // The running refresh.
  pending: CatalogEntry | undefined;
  refreshError: Error | undefined;
  models: Promise<CodexModels>;
}

interface Shared {
  entries: Map<string, CatalogEntry>;
  version?: { startedAt: number; value: Promise<string> };
}

declare global {
  // Pi gives each extension its own module cache. /reload keeps globals, so rename this
  // when the entry format changes.
  var piCodexCatalogV3: Shared | undefined;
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
    body.models.map((model) => [
      model.slug,
      {
        serviceTiers: new Set((model.service_tiers ?? []).map((t) => t.id)),
        cyber: model.available_access_programs?.cyber ?? [],
        daybreakAvailability: model.available_access_programs?.daybreak_availability ?? undefined,
        supportedTools: new Set(model.experimental_supported_tools),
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
  return (globalThis.piCodexCatalogV3 ??= { entries: new Map() });
}

// The latest Codex CLI release.
export function codexClientVersion(): Promise<string> {
  return codexVersion(sharedCatalog());
}

function start(shared: Shared, { url, headers }: CodexRequest): CatalogEntry {
  const models = (async () => download(url, headers, await codexVersion(shared)))();

  const startedAt = Date.now();

  const entry: CatalogEntry = {
    startedAt,
    refreshAt: startedAt + CATALOG_TTL_MS,
    failed: false,
    pending: undefined,
    refreshError: undefined,
    models,
  };

  // Callers get the error from models.
  models.catch(() => {
    entry.failed = true;
  });

  return entry;
}

// Without a running refresh, the last one failed and the next waits for CATALOG_RETRY_MS.
function current(entry: CatalogEntry): Promise<CodexModels> {
  const age = Date.now() - entry.startedAt;

  if (age <= CATALOG_MAX_AGE_MS) {
    return entry.models;
  }

  if (entry.pending !== undefined) {
    return entry.pending.models;
  }

  throw new Error(
    `The openai-codex model catalog is ${Math.round(age / 60_000)} minutes old and couldn't be refreshed: ${errorMessage(entry.refreshError)}`,
    { cause: entry.refreshError },
  );
}

function refresh(shared: Shared, request: CodexRequest, entry: CatalogEntry): void {
  const next = start(shared, request);

  entry.pending = next;
  void next.models.then(
    () => shared.entries.set(request.account, next),
    (cause: unknown) => {
      entry.pending = undefined;
      entry.refreshAt = Date.now() + CATALOG_RETRY_MS;
      entry.refreshError = cause instanceof Error ? cause : new Error(String(cause));
    },
  );
}

export async function codexAccount(ctx: ExtensionContext, model: Model<Api>): Promise<string> {
  return (await codexRequest(ctx, model, "models")).account;
}

export async function codexModels(ctx: ExtensionContext, model: Model<Api>): Promise<CodexModels> {
  const shared = sharedCatalog();
  const request = await codexRequest(ctx, model, "models");
  const entry = shared.entries.get(request.account);
  const age = entry === undefined ? Infinity : Date.now() - entry.startedAt;

  if (entry === undefined || (entry.failed && age > CATALOG_RETRY_MS)) {
    const fresh = start(shared, request);

    shared.entries.set(request.account, fresh);

    return fresh.models;
  }

  if (!entry.failed && entry.pending === undefined && Date.now() >= entry.refreshAt) {
    refresh(shared, request, entry);
  }

  return current(entry);
}
