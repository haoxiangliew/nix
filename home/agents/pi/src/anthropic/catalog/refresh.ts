import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ClaudeIdentity } from "../identity/identity.ts";

import { offline, errorMessage } from "../../lib/core/index.ts";
import { assertAccount, targetOrigin } from "../billing-fetch.ts";
import {
  CATALOG_TTL_MS,
  catalogScope,
  deleteSavedCatalog,
  fetchCatalog,
  readSavedCatalog,
  saveCatalog,
  type Catalog,
} from "./fetch.ts";
import { catalogBadge, catalogProvider } from "./models.ts";

const STATUS = "cvp";
const RETRY_MS = 5 * 60 * 1000;

type Registry = ExtensionContext["modelRegistry"];

interface Refresh {
  scope: string;
  startedAt: number;
  failed: boolean;
  result: Promise<Catalog>;
}

// Subagents share the process and its pending refresh.
let latest: Refresh | undefined;

function superseded(catalog: Catalog): boolean {
  return latest !== undefined && latest.scope !== catalog.scope;
}

function usesOAuth(registry: Registry): boolean {
  const model = registry.getAll().find(({ provider }) => provider === "anthropic");

  return model !== undefined && registry.isUsingOAuth(model);
}

function reusable(refresh: Refresh | undefined, scope: string): refresh is Refresh {
  const wait = refresh?.failed === true ? RETRY_MS : CATALOG_TTL_MS;

  return refresh?.scope === scope && Date.now() - refresh.startedAt < wait;
}

function sharedRefresh(scope: string, load: () => Promise<Catalog>): Promise<Catalog> {
  if (reusable(latest, scope)) {
    return latest.result;
  }

  const refresh: Refresh = { scope, startedAt: Date.now(), failed: false, result: load() };
  latest = refresh;

  // Callers receive the error through `result`.
  refresh.result.catch(() => {
    refresh.failed = true;
  });

  return refresh.result;
}

async function oauthToken(registry: Registry, model: Model<Api>): Promise<string> {
  const auth = await registry.getApiKeyAndHeaders(model);

  if (!auth.ok) {
    throw new Error(auth.error);
  }

  if (auth.apiKey?.startsWith("sk-ant-oat") !== true) {
    throw new Error("pi has no Anthropic OAuth token");
  }

  return auth.apiKey;
}

async function download(
  registry: Registry,
  model: Model<Api>,
  identity: ClaudeIdentity,
  previous: Catalog | undefined,
): Promise<Catalog> {
  if (identity.origin !== targetOrigin) {
    throw new Error("pi and the Claude CLI use different Anthropic origins");
  }

  const token = await oauthToken(registry, model);
  const headers = new Headers({ authorization: `Bearer ${token}` });

  await assertAccount(fetch, headers, identity, undefined);

  const catalog = await fetchCatalog(identity, token, previous);

  if (!superseded(catalog)) {
    saveCatalog(catalog);
  }

  return catalog;
}

export interface CatalogUpdates {
  start(ctx: ExtensionContext): void;
  refresh(ctx: ExtensionContext, model: Model<Api>, identity: ClaudeIdentity): Promise<void>;
  showBadge(ctx: ExtensionContext): void;
}

// Pi retains the selected model even after it leaves the catalog.
function checkSelected(ctx: ExtensionContext): void {
  const selected = ctx.model;

  if (
    selected?.provider === "anthropic" &&
    ctx.modelRegistry.find(selected.provider, selected.id) === undefined
  ) {
    ctx.ui.notify(
      `${selected.id} isn't in your Claude model catalog anymore. Choose another model in /model.`,
      "warning",
    );
  }
}

interface StartupCatalog {
  catalog?: Catalog;
  readError?: string;
}

function readStartupCatalog(): StartupCatalog {
  try {
    return { catalog: readSavedCatalog() };
  } catch (cause) {
    // Only start() can display errors found during extension load.
    return { readError: errorMessage(cause) };
  }
}

export function catalogUpdates(pi: ExtensionAPI): CatalogUpdates {
  let { catalog, readError } = readStartupCatalog();
  let registered = false;
  let warned = false;

  const register = (next: Catalog | undefined) => {
    catalog = next;
    const provider = next && catalogProvider(next.models);

    if (provider !== undefined) {
      pi.registerProvider(provider);
      registered = true;
    } else if (registered) {
      pi.unregisterProvider("anthropic");
      registered = false;
    }
  };

  register(catalog);

  const showBadge = (ctx: ExtensionContext) => {
    const model = ctx.model;

    const badge =
      model?.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(model)
        ? catalogBadge(catalog?.models, model.id)
        : undefined;

    ctx.ui.setStatus(
      STATUS,
      badge && ctx.ui.theme.fg(badge.warning ? "warning" : "muted", badge.message),
    );
  };

  const start = (ctx: ExtensionContext) => {
    if (readError !== undefined) {
      ctx.ui.notify(`Couldn't read the saved Claude model catalog: ${readError}`, "warning");
      readError = undefined;
    }

    if (catalog !== undefined && !usesOAuth(ctx.modelRegistry)) {
      register(undefined);
    }

    showBadge(ctx);
  };

  // Clear the previous account before a fetch can fail.
  const load = (registry: Registry, model: Model<Api>, identity: ClaudeIdentity) => {
    const scope = catalogScope(identity);

    if (catalog !== undefined && catalog.scope !== scope) {
      register(undefined);
      deleteSavedCatalog();
    }

    if (offline() || (catalog !== undefined && Date.now() - catalog.fetchedAt < CATALOG_TTL_MS)) {
      return Promise.resolve(catalog);
    }

    const previous = catalog;

    return sharedRefresh(scope, () => download(registry, model, identity, previous));
  };

  const refresh = async (ctx: ExtensionContext, model: Model<Api>, identity: ClaudeIdentity) => {
    const before = catalog;

    try {
      const next = await load(ctx.modelRegistry, model, identity);

      if (next !== undefined && next !== catalog && !superseded(next)) {
        register(next);
      }
    } catch (cause) {
      if (!warned) {
        warned = true;
        ctx.ui.notify(
          `Couldn't refresh the Claude model catalog: ${errorMessage(cause)}`,
          "warning",
        );
      }
    }

    showBadge(ctx);

    if (catalog !== before) {
      checkSelected(ctx);
    }
  };

  return { start, refresh, showBadge };
}
