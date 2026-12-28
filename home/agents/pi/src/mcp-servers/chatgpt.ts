// One endpoint serves the tools of every app. Each app gets a server that lists only its own.

import type { FetchFunction } from "@earendil-works/pi-ai";

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import type { Servers } from "./claude.ts";

import { chatgptAccountId } from "../lib/accounts/index.ts";
import {
  errorMessage,
  refreshingValue,
  requestHeaders,
  sha256,
  writePrivateFile,
  type FetchInput,
  type RefreshEntry,
  type RefreshPolicy,
} from "../lib/core/index.ts";

// From Codex's hosted_plugin_runtime_mcp_server_config.
const APPS_URL = "https://chatgpt.com/backend-api/ps/mcp";

// Removed before sending.
const APP_HEADER = "x-pi-chatgpt-app";

const SAVED_TTL_MS = 60 * 60_000;

// Such as github.search_code.
const Tool = Type.Object({ name: Type.String({ pattern: "^[^.]+\\." }) });

type Tool = Static<typeof Tool>;

const ToolList = Type.Object({ result: Type.Object({ tools: Type.Array(Tool) }) });

const ListRequest = Type.Object({
  id: Type.Union([Type.String(), Type.Number()]),
  method: Type.Literal("tools/list"),
});

const Saved = Type.Object({
  scope: Type.String(),
  savedAt: Type.Number(),
  apps: Type.Array(Type.String()),
});

type Saved = Static<typeof Saved>;

type Report = (message: string) => void;

const TOOLS_POLICY: RefreshPolicy<Tool[]> = {
  name: "The ChatGPT app list",
  ttlMs: 5 * 60_000,
  retryMs: 30_000,
  maxAgeMs: 60 * 60_000,
};

declare global {
  // Shared across sessions because the list is about 10 MB.
  var piChatgptTools: Map<string, RefreshEntry<Tool[]>> | undefined;
}

const savedPath = () => join(getAgentDir(), "extensions", "hosted-mcp", "chatgpt-apps.json");

function appHeaders(token: string): Record<string, string> {
  return {
    "ChatGPT-Account-ID": chatgptAccountId(token),
    "X-OpenAI-Product-Sku": "codex",
    originator: "codex_cli_rs",
  };
}

async function fetchTools(token: string): Promise<Tool[]> {
  const response = await fetch(APPS_URL, {
    method: "POST",
    headers: {
      ...appHeaders(token),
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`the ChatGPT app list returned HTTP ${response.status}`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(ToolList, body)) {
    throw new Error("the ChatGPT app list has an unexpected format");
  }

  // synthetic_link marks apps the account hasn't connected.
  return body.result.tools.filter(
    (tool) => Value.Pointer.Get(tool, "/_meta/_codex_apps/synthetic_link") !== true,
  );
}

function connectedTools(token: string): Promise<Tool[]> {
  const cache = (globalThis.piChatgptTools ??= new Map());

  return refreshingValue(cache, chatgptAccountId(token), TOOLS_POLICY, () => fetchTools(token));
}

function appOf(tool: Tool): string {
  return tool.name.slice(0, tool.name.indexOf("."));
}

function readSaved(): Saved | undefined {
  const path = savedPath();
  let text: string;

  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }

    throw cause;
  }

  let saved: unknown;

  try {
    saved = JSON.parse(text);
  } catch (cause) {
    throw new Error(`${path} isn't valid JSON`, { cause });
  }

  if (!Value.Check(Saved, saved)) {
    throw new Error(`${path} has an unexpected format`);
  }

  return saved;
}

async function downloadApps(token: string): Promise<string[]> {
  const apps = [...new Set((await connectedTools(token)).map(appOf))];
  const scope = sha256(chatgptAccountId(token));

  writePrivateFile(savedPath(), JSON.stringify({ scope, savedAt: Date.now(), apps }));

  return apps;
}

async function connectedApps(token: string, fresh: boolean, report: Report): Promise<string[]> {
  if (fresh) {
    return downloadApps(token);
  }

  let saved: Saved | undefined;

  try {
    saved = readSaved();
  } catch (cause) {
    report(`Couldn't read the saved ChatGPT apps: ${errorMessage(cause)}`);
  }

  if (saved?.scope !== sha256(chatgptAccountId(token))) {
    return downloadApps(token);
  }

  // Startup doesn't wait for the download.
  if (Date.now() - saved.savedAt >= SAVED_TTL_MS) {
    void downloadApps(token).catch((cause: unknown) =>
      report(`Couldn't refresh the ChatGPT apps: ${errorMessage(cause)}`),
    );
  }

  return saved.apps;
}

export async function chatgptServers(
  ctx: ExtensionContext,
  fresh: boolean,
  report: Report,
): Promise<Servers | undefined> {
  const token = await ctx.modelRegistry.getApiKeyForProvider("openai-codex");

  if (token === undefined) {
    return undefined;
  }

  if (fresh) {
    globalThis.piChatgptTools = undefined;
  }

  return new Map(
    (await connectedApps(token, fresh, report)).map((app) => [
      `chatgpt-${app.replace(/^chatgpt_/, "").replaceAll("_", "-")}`,
      {
        url: APPS_URL,
        auth: { provider: "openai-codex" },
        headers: { ...appHeaders(token), [APP_HEADER]: app },
        description: `The ${app.replaceAll("_", " ")} app of your ChatGPT account`,
        enabled: false,
      },
    ]),
  );
}

function listRequest(init: RequestInit | undefined): Static<typeof ListRequest> | undefined {
  if (typeof init?.body !== "string") {
    return undefined;
  }

  const message: unknown = JSON.parse(init.body);

  return Value.Check(ListRequest, message) ? message : undefined;
}

export function chatgptFetch(upstream: FetchFunction): FetchFunction {
  const wrapped = async (input: FetchInput, init?: RequestInit): Promise<Response> => {
    const headers = requestHeaders(input, init);
    const app = headers.get(APP_HEADER);

    if (app === null) {
      return upstream(input, init);
    }

    headers.delete(APP_HEADER);

    const request = listRequest(init);
    const token = headers.get("authorization")?.replace(/^Bearer /, "");

    if (request === undefined || token === undefined) {
      return upstream(input, { ...init, headers });
    }

    const tools = (await connectedTools(token)).filter((tool) => appOf(tool) === app);

    return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools } });
  };

  return Object.assign(wrapped, upstream);
}
