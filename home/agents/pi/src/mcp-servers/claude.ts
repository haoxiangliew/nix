import type { ExtensionContext, McpServerConfig } from "@earendil-works/pi-coding-agent";

import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import {
  refreshingValue,
  sha256,
  type RefreshEntry,
  type RefreshPolicy,
} from "../lib/core/index.ts";

export type Servers = Map<string, McpServerConfig>;

const CLAUDE_LIST_URL = "https://api.anthropic.com/v1/mcp_servers?limit=1000";

const CLAUDE_PROXY_URL = "https://mcp-proxy.anthropic.com/v1/mcp";

const Connector = Type.Object({
  id: Type.String({ pattern: "^mcpsrv_\\w+$" }),
  display_name: Type.String(),
  eligibility_reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

type Connector = Static<typeof Connector>;

const ConnectorList = Type.Object({ data: Type.Array(Connector) });

const LIST_POLICY: RefreshPolicy<Connector[]> = {
  name: "The Claude connector list",
  ttlMs: 5 * 60_000,
  retryMs: 30_000,
  maxAgeMs: 60 * 60_000,
};

declare global {
  // Shared with subagent sessions.
  var piClaudeConnectors: Map<string, RefreshEntry<Connector[]>> | undefined;
}

async function fetchConnectors(token: string): Promise<Connector[]> {
  const response = await fetch(CLAUDE_LIST_URL, {
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-servers-2025-12-04",
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`the Claude connector list returned HTTP ${response.status}`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(ConnectorList, body)) {
    throw new Error("the Claude connector list has an unexpected format");
  }

  return body.data.filter((connector) => connector.eligibility_reason === "connected");
}

function serverName({ id, display_name }: Connector, taken: Servers): string {
  const slug = display_name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const name = `claude-${slug || id.slice(-6)}`;

  return taken.has(name) ? `${name}-${id.slice(-6)}` : name;
}

export async function claudeServers(
  ctx: ExtensionContext,
  fresh: boolean,
): Promise<Servers | undefined> {
  const token = await ctx.modelRegistry.getApiKeyForProvider("anthropic");

  // API keys have no connectors.
  if (token?.startsWith("sk-ant-oat") !== true) {
    return undefined;
  }

  if (fresh) {
    globalThis.piClaudeConnectors = undefined;
  }

  const cache = (globalThis.piClaudeConnectors ??= new Map());

  const connectors = await refreshingValue(cache, sha256(token), LIST_POLICY, () =>
    fetchConnectors(token),
  );

  const servers: Servers = new Map();

  for (const connector of connectors) {
    servers.set(serverName(connector, servers), {
      url: `${CLAUDE_PROXY_URL}/${connector.id}`,
      auth: { provider: "anthropic" },
      headers: { "X-Mcp-Client-Session-Id": randomUUID() },
      enabled: false,
    });
  }

  return servers;
}
