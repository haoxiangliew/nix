import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import {
  codexModels,
  codexRequest,
  type CodexModels,
  type TruncationPolicy,
} from "../../lib/accounts/index.ts";
import { errorMessage, loadOrReport, offline } from "../../lib/core/index.ts";
import { codexModel, PROVIDER } from "../codex.ts";
import { codexHeaders, post } from "./client.ts";
import { recentInput } from "./history.ts";
import {
  DetailsSchema,
  escapeControl,
  renderCall,
  renderSources,
  SearchResult,
  sources,
  type Details,
} from "./render.ts";
import {
  commandsSchema,
  LITERATURE_SEARCH_QUERY,
  parseCommands,
  toolDescription,
} from "./schema.ts";
import { prefixBytes, tokenBudget, truncateText } from "./truncate.ts";

// Ports Codex's standalone web search: codex-rs/ext/web-search in openai/codex at 015531a.

const TOOL = "web_run";

// Codex's bundled catalog gives every model this budget.
const CODEX_BUDGET: TruncationPolicy = { mode: "tokens", limit: 10_000 };

const PI_BUDGET: TruncationPolicy = { mode: "bytes", limit: DEFAULT_MAX_BYTES };

const MAX_ERROR_BYTES = 1024;

const Config = Type.Object(
  {
    model: Type.String({ minLength: 1, default: "gpt-6.3-astra" }),
    mode: Type.Enum(["cached", "indexed", "live"], { default: "cached" }),
    userLocation: Type.Optional(
      Type.Object(
        {
          country: Type.Optional(Type.String()),
          region: Type.Optional(Type.String()),
          city: Type.Optional(Type.String()),
          timezone: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    searchContextSize: Type.Optional(Type.Enum(["low", "medium", "high"])),
    allowedDomains: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const EXTERNAL_WEB_ACCESS = { cached: false, indexed: "indexed", live: true } as const;

const SearchResponse = Type.Object({
  output: Type.String(),
  results: Type.Optional(Type.Array(SearchResult)),
});

interface Search {
  model: string;
  supportsLiterature: boolean;
  budget: TruncationPolicy;
  config: Config;
}

function budget(reader: Model<Api> | undefined, models: CodexModels | undefined): TruncationPolicy {
  if (reader?.provider !== PROVIDER) {
    return PI_BUDGET;
  }

  return models?.get(reader.id)?.truncationPolicy ?? CODEX_BUDGET;
}

function settings(config: Config): Record<string, unknown> {
  const { userLocation, searchContextSize, allowedDomains } = config;

  return {
    ...(userLocation === undefined
      ? {}
      : { user_location: { type: "approximate", ...userLocation } }),
    ...(searchContextSize === undefined ? {} : { search_context_size: searchContextSize }),
    ...(allowedDomains === undefined ? {} : { filters: { allowed_domains: allowedDomains } }),
    allowed_callers: ["direct"],
    external_web_access: EXTERNAL_WEB_ACCESS[config.mode],
  };
}

function bounded(message: string): string {
  if (Buffer.byteLength(message) <= MAX_ERROR_BYTES) {
    return message;
  }

  const suffix = "… [truncated]";

  return prefixBytes(message, MAX_ERROR_BYTES - Buffer.byteLength(suffix)) + suffix;
}

function lastUserEntry(ctx: ExtensionContext): string | undefined {
  return ctx.sessionManager
    .getBranch()
    .findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
}

async function request(ctx: ExtensionContext, search: Search, params: Record<string, unknown>) {
  const model = codexModel(ctx, search.model);

  if (model === undefined) {
    throw new Error(`${TOOL} needs the ${PROVIDER} provider`);
  }

  const id = ctx.sessionManager.getSessionId();
  const { url, headers } = await codexRequest(ctx, model, "alpha/search");
  const body = JSON.stringify({
    id,
    model: search.model,
    input: recentInput(ctx.sessionManager.buildContextEntries()),
    commands: parseCommands(params, search.supportsLiterature),
    settings: settings(search.config),
    max_output_tokens: tokenBudget(search.budget),
  });

  return {
    url,
    body,
    headers: await codexHeaders(headers, {
      session_id: id,
      thread_id: id,
      turn_id: lastUserEntry(ctx),
    }),
  };
}

async function run(
  ctx: ExtensionContext,
  search: Search,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Static<typeof SearchResponse>> {
  const { url, headers, body } = await request(ctx, search, params);
  const { ok, status, text } = await post(url, headers, body, signal);

  if (!ok) {
    throw new Error(bounded(`${TOOL} returned HTTP ${status}: ${text}`));
  }

  const parsed: unknown = JSON.parse(text);

  if (!Value.Check(SearchResponse, parsed)) {
    throw new Error(bounded(`${TOOL} returned an unexpected format: ${text}`));
  }

  return parsed;
}

// Like Codex, the reading model picks the description and budget, and the searching model
// picks the schema.
function searchFor(
  reader: Model<Api> | undefined,
  config: Config,
  models: CodexModels | undefined,
): Search {
  const model = reader?.provider === PROVIDER ? reader.id : config.model;

  return {
    model,
    supportsLiterature: models?.get(model)?.supportedTools.has(LITERATURE_SEARCH_QUERY) ?? false,
    budget: budget(reader, models),
    config,
  };
}

function renderResult(
  result: { content: { type: string; text?: string }[]; details: unknown },
  expanded: boolean,
  theme: Theme,
  context: {
    isError: boolean;
    keyHint(keybinding: "app.tools.expand", description: string): string;
  },
): Text {
  if (context.isError) {
    const [first] = result.content;

    return new Text(theme.fg("error", escapeControl(first?.text ?? "Failed")), 0, 0);
  }

  return renderSources(
    Value.Check(DetailsSchema, result.details) ? result.details : undefined,
    expanded ? undefined : context.keyHint("app.tools.expand", "to expand"),
    theme,
  );
}

interface Registration {
  reader: Model<Api> | undefined;
  config: Config;
  // A late catalog load must not replace a newer registration.
  generation: number;
}

export function webSearch(pi: ExtensionAPI): void {
  let generation = 0;
  let warned = false;
  // True while this extension, not the user, has turned the tool off.
  let deactivated = false;

  function install(registration: Registration, models: CodexModels | undefined): void {
    const search = searchFor(registration.reader, registration.config, models);

    pi.registerTool({
      name: TOOL,
      label: "Web",
      description: toolDescription(registration.reader?.id, search.supportsLiterature),
      promptSnippet: "Search the web, open pages and find text in them",
      parameters: commandsSchema(search.supportsLiterature),
      async execute(_id, params, signal, _onUpdate, context) {
        // Pi can reactivate a stale registration from the transcript.
        if (registration.generation !== generation) {
          throw new Error(
            `${TOOL} is off because its settings or the ${PROVIDER} login failed to load. Fix them, then switch models or run /reload.`,
          );
        }

        if (models === undefined) {
          void loadCatalog(context, registration);
        }

        const { output, results } = await run(context, search, params, signal);
        const details: Details = { sources: sources(results) };

        return { content: [{ type: "text", text: truncateText(output, search.budget) }], details };
      },
      renderCall: (args, theme) => renderCall(args, theme),
      renderResult: (result, { expanded, isPartial }, theme, context) =>
        isPartial
          ? new Text(theme.fg("muted", "Searching…"), 0, 0)
          : renderResult(result, expanded, theme, context),
    });
  }

  // Runs in the background, so a failure is a one-time warning. Until the catalog loads, the
  // tool uses Codex's defaults and each search retries.
  async function loadCatalog(ctx: ExtensionContext, registration: Registration): Promise<void> {
    const { model: id } = searchFor(registration.reader, registration.config, undefined);
    const model = codexModel(ctx, id);

    if (model === undefined || offline()) {
      return;
    }

    let models: CodexModels;

    try {
      models = await codexModels(ctx, model);
    } catch (error) {
      // A newer registration or session shutdown makes this ctx stale.
      if (registration.generation !== generation) {
        return;
      }

      if (!warned) {
        warned = true;
        ctx.ui.notify(
          `${TOOL} couldn't load the openai-codex model catalog and uses Codex's defaults: ${errorMessage(error)}`,
          "warning",
        );
      }

      return;
    }

    if (registration.generation !== generation) {
      return;
    }

    warned = false;
    install(registration, models);
  }

  function register(ctx: ExtensionContext, reader: Model<Api> | undefined): void {
    generation += 1;

    const config = loadOrReport(ctx, `The ${TOOL} extension`, "webSearch", Config);

    // Turn the tool off rather than keep stale settings.
    if (config === undefined || !ctx.modelRegistry.getProviderAuthStatus(PROVIDER).configured) {
      const active = pi.getActiveTools();

      deactivated ||= active.includes(TOOL);
      pi.setActiveTools(active.filter((name) => name !== TOOL));

      return;
    }

    const registration = { reader, config, generation };

    install(registration, undefined);

    // Pi activates a tool only on its first registration.
    if (deactivated) {
      deactivated = false;
      pi.setActiveTools([...pi.getActiveTools(), TOOL]);
    }

    void loadCatalog(ctx, registration);
  }

  // Pending catalog loads hold this session's ctx.
  pi.on("session_shutdown", () => {
    generation += 1;
  });

  pi.on("session_start", (_event, ctx) => register(ctx, ctx.model));

  pi.on("model_select", (event, ctx) => register(ctx, event.model));
}
