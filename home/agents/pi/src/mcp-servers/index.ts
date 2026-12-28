// Pi expands variables only in env and headers. It does not handle defaults.

import type {
  ExtensionAPI,
  ExtensionContext,
  McpServerConfig,
} from "@earendil-works/pi-coding-agent";

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import {
  errorMessage,
  loadOrReport,
  offline,
  registerFetchWrapper,
  untildify,
} from "../lib/core/index.ts";
import { chatgptFetch, chatgptServers } from "./chatgpt.ts";
import { claudeServers, type Servers } from "./claude.ts";

const Config = Type.Object(
  {
    roots: Type.Array(Type.String(), { default: [] }),
  },
  { additionalProperties: false, default: {} },
);

type Config = Static<typeof Config>;

const Entry = Type.Object({
  url: Type.Optional(Type.String()),
  command: Type.Optional(Type.String()),
  args: Type.Optional(Type.Array(Type.String())),
  cwd: Type.Optional(Type.String()),
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())),
});

type Entry = Static<typeof Entry>;

const McpFile = Type.Object({ mcpServers: Type.Record(Type.String(), Entry) });

type Report = (message: string) => void;

const Exposure = Type.Union([
  Type.Literal("codemode"),
  Type.Literal("deferred"),
  Type.Literal("direct"),
  Type.Literal("hidden"),
]);

const Override = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    exposure: Type.Optional(Exposure),
    toolExposure: Type.Optional(Type.Record(Type.String(), Exposure)),
  },
  { additionalProperties: false },
);

type Override = Static<typeof Override>;

interface Local {
  servers: Servers;
  overrides: Map<string, Override>;
}

interface HostedAccount {
  name: string;
  prefix: string;
  provider: string;
  load: (ctx: ExtensionContext, fresh: boolean, report: Report) => Promise<Servers | undefined>;
}

const HOSTED: HostedAccount[] = [
  { name: "Claude", prefix: "claude-", provider: "anthropic", load: claudeServers },
  { name: "ChatGPT", prefix: "chatgpt-", provider: "openai-codex", load: chatgptServers },
];

const FILE = ".mcp.json";

function expandHome(path: string): string {
  return resolve(untildify(path));
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);

  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function folders(roots: string[], cwd: string): string[] {
  let root: string | undefined;

  for (const candidate of roots.map(expandHome)) {
    if (contains(candidate, cwd) && candidate.length > (root?.length ?? -1)) {
      root = candidate;
    }
  }

  if (root === undefined) {
    return [];
  }

  const base = root;
  const parts = relative(base, cwd).split(sep).filter(Boolean);

  return [base, ...parts.map((_, index) => join(base, ...parts.slice(0, index + 1)))];
}

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function expand(value: string, defaultsOnly: boolean): string {
  return value.replace(VARIABLE, (match, name: string, fallback: string | undefined) => {
    const set = process.env[name];

    if (fallback !== undefined) {
      return set === undefined || set === "" ? fallback : set;
    }

    if (defaultsOnly) {
      return match;
    }

    if (set === undefined) {
      throw new Error(`${name} is not set`);
    }

    return set;
  });
}

function expandRecord(record: Record<string, string>): Record<string, string> {
  // Commands starting with ! handle their own variable expansion.
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      value.startsWith("!") ? value : expand(value, true),
    ]),
  );
}

function resolveCwd(dir: string, cwd: string): string {
  return isAbsolute(cwd) || cwd.startsWith("~") ? cwd : resolve(dir, cwd);
}

// Pi selects the transport by key presence, so omit unset keys.
function expandEntry(dir: string, entry: Entry): McpServerConfig {
  const { url, command, args, cwd, env, headers, ...rest } = entry;
  const fields: Omit<Entry, "url" | "command"> = rest;

  if (args !== undefined) {
    fields.args = args.map((arg) => expand(arg, false));
  }

  if (cwd !== undefined) {
    fields.cwd = resolveCwd(dir, expand(cwd, false));
  }

  if (env !== undefined) {
    fields.env = expandRecord(env);
  }

  if (headers !== undefined) {
    fields.headers = expandRecord(headers);
  }

  const stdio = command === undefined ? undefined : { ...fields, command: expand(command, false) };

  if (url !== undefined) {
    return { ...(stdio ?? fields), url: expand(url, false) };
  }

  if (stdio === undefined) {
    throw new Error("expected a url or a command");
  }

  return stdio;
}

function addEntry({ servers, overrides }: Local, dir: string, name: string, entry: Entry): void {
  const hosted = HOSTED.some(({ prefix }) => name.startsWith(prefix));

  if (hosted && entry.url === undefined && entry.command === undefined) {
    if (!Value.Check(Override, entry)) {
      throw new Error(
        "an entry without a url or command takes only enabled, exposure and toolExposure",
      );
    }

    const local = servers.get(name);

    if (local === undefined) {
      overrides.set(name, { ...overrides.get(name), ...entry });
    } else {
      servers.set(name, { ...local, ...entry });
    }

    return;
  }

  servers.set(name, expandEntry(dir, entry));
  overrides.delete(name);
}

function addFile(local: Local, dir: string, report: Report): void {
  const path = join(dir, FILE);

  if (!existsSync(path)) {
    return;
  }

  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));

  if (!Value.Check(McpFile, parsed)) {
    throw new Error("expected an mcpServers object");
  }

  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    try {
      addEntry(local, dir, name, entry);
    } catch (cause) {
      report(`Skipped MCP server ${name} in ${path}. ${errorMessage(cause)}`);
    }
  }
}

function collect(ctx: ExtensionContext, cfg: Config): Local {
  const local: Local = { servers: new Map(), overrides: new Map() };
  const report: Report = (message) => ctx.ui.notify(message, "error");

  for (const dir of folders(cfg.roots, resolve(ctx.cwd))) {
    try {
      addFile(local, dir, report);
    } catch (cause) {
      report(`Skipped ${join(dir, FILE)}. ${errorMessage(cause)}`);
    }
  }

  return local;
}

export default function (pi: ExtensionAPI) {
  registerFetchWrapper("chatgpt-apps", chatgptFetch);

  let registered: string[] = [];
  // Changes with the session, which makes ctx stale.
  let generation = 0;

  function register(ctx: ExtensionContext, servers: Servers): void {
    for (const [name, config] of servers) {
      try {
        pi.registerMcpServer(name, config);
        registered.push(name);
      } catch (cause) {
        ctx.ui.notify(`Skipped MCP server ${name}. ${errorMessage(cause)}`, "error");
      }
    }
  }

  async function addHosted(
    ctx: ExtensionContext,
    { name: account, prefix, provider, load }: HostedAccount,
    { servers: own, overrides }: Local,
    fresh: boolean,
  ): Promise<void> {
    const started = generation;
    const wanted = [...overrides].filter(([name]) => name.startsWith(prefix));
    const names = wanted.map(([name]) => name).join(", ");

    const notify = (message: string, type: "error" | "warning") => {
      if (started === generation) {
        ctx.ui.notify(message, type);
      }
    };

    let servers: Servers | undefined;

    try {
      servers = await load(ctx, fresh, (message) => notify(message, "warning"));
    } catch (cause) {
      const problem = `Couldn't load the ${account} connectors: ${errorMessage(cause)}`;

      if (names === "") {
        notify(problem, "warning");
      } else {
        notify(`Skipped ${names}. ${problem}`, "error");
      }

      return;
    }

    if (started !== generation) {
      return;
    }

    if (servers === undefined) {
      if (names !== "") {
        notify(
          `Skipped ${names}. Pi has no working ${account} login. Run /login ${provider}, then /reload.`,
          "error",
        );
      }

      return;
    }

    for (const [name, override] of wanted) {
      const config = servers.get(name);

      if (config === undefined) {
        ctx.ui.notify(
          `Skipped MCP server ${name}. The signed-in account has no such connector.`,
          "error",
        );
      } else {
        servers.set(name, { ...config, ...override });
      }
    }

    // patches/mcp-groups.patch makes each group a submenu of /mcp.
    register(
      ctx,
      new Map(
        servers
          .entries()
          .filter(([name]) => !own.has(name))
          .map(([name, config]) => [name, { ...config, group: account }]),
      ),
    );
  }

  pi.on("session_start", async (event, ctx) => {
    generation += 1;

    const cfg = loadOrReport(ctx, "The MCP servers extension", "mcpAncestors", Config);

    for (const name of registered) {
      pi.unregisterMcpServer(name);
    }

    registered = [];

    if (cfg === undefined) {
      return;
    }

    const local: Local = ctx.isProjectTrusted()
      ? collect(ctx, cfg)
      : { servers: new Map(), overrides: new Map() };

    register(ctx, local.servers);

    if (offline()) {
      return;
    }

    // The first prompt needs only the enabled servers.
    const needed: Promise<void>[] = [];

    for (const account of HOSTED) {
      const pending = addHosted(ctx, account, local, event.reason === "reload");

      if (
        [...local.overrides].some(
          ([name, override]) => override.enabled === true && name.startsWith(account.prefix),
        )
      ) {
        needed.push(pending);
      }
    }

    await Promise.all(needed);
  });

  pi.on("session_shutdown", () => {
    generation += 1;
  });
}
