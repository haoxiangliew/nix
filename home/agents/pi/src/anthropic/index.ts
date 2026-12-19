import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { awaitAbort, registerFetchWrapper } from "../lib/core/index.ts";
import { billingFetch } from "./billing-fetch.ts";
import { catalogUpdates, oauthToken } from "./catalog/refresh.ts";
import { readClaudeIdentity, type ClaudeIdentity } from "./identity/identity.ts";
import { assertBillingReady } from "./quota.ts";
import {
  BILLING_TOKEN_HEADER,
  createRouter,
  routeBillingRegistry,
  type Shared,
} from "./routing.ts";
import {
  endReply,
  endRun,
  endTurn,
  newSession,
  startPrompt,
  startQueuedPrompt,
  startTurn,
} from "./session.ts";

const sdkPackage = "@anthropic-ai/claude-agent-sdk";

// Mirror the SDK's own choice of native binary package.
function binaryPackages(): string[] {
  const { platform, arch } = process;

  if (platform !== "linux") {
    return [`${sdkPackage}-${platform}-${arch}`];
  }

  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } };
  const musl = report?.header !== undefined && report.header.glibcVersionRuntime === undefined;
  const variants = [`${sdkPackage}-linux-${arch}`, `${sdkPackage}-linux-${arch}-musl`];

  return musl ? variants.toReversed() : variants;
}

const ModuleNotFound = Type.Object({
  code: Type.Union([Type.Literal("MODULE_NOT_FOUND"), Type.Literal("ERR_MODULE_NOT_FOUND")]),
});

function isModuleNotFound(cause: unknown): boolean {
  return Value.Check(ModuleNotFound, cause);
}

function locateBinary(): string {
  // Pi loads extensions from data: URLs, so resolve platform packages from the SDK's path.
  const sdk = createRequire(fileURLToPath(import.meta.resolve(sdkPackage)));

  for (const name of binaryPackages()) {
    try {
      return sdk.resolve(`${name}/claude`);
    } catch (cause) {
      // Package managers install only the host's variant.
      if (!isModuleNotFound(cause)) {
        throw new Error(`Pi couldn't resolve ${name}. Request blocked.`, { cause });
      }
    }
  }

  throw new Error(
    `Pi can't find the Claude Agent SDK's native binary for ${process.platform}-${process.arch}. Request blocked.`,
  );
}

async function locateCli(pi: ExtensionAPI): Promise<{ path: string; version: string }> {
  const path = locateBinary();
  const result = await pi.exec(path, ["--version"], { timeout: 5000 });
  const version = /^(\d+\.\d+\.\d+)\b/m.exec(result.stdout)?.[1];

  if (result.code !== 0 || version === undefined) {
    throw new Error("Pi can't run the Claude Agent SDK's native binary. Request blocked.");
  }

  return { path, version };
}

export default function (pi: ExtensionAPI) {
  const shared: Shared = (globalThis.anthropicBillingState ??= {
    handlers: new Map(),
    sessions: new Map(),
  });

  const token = crypto.randomUUID();

  registerFetchWrapper("anthropic-billing", (upstream) => createRouter(shared, upstream));

  // Register the saved catalog before startup selection and --list-models.
  const catalogs = catalogUpdates(pi);

  let cli: Promise<{ path: string; version: string }> | undefined;
  let session = newSession("");

  const identity = async (
    model: string,
    oauth: string,
    signal?: AbortSignal,
    owner = session,
  ): Promise<ClaudeIdentity> => {
    cli ??= locateCli(pi).catch((cause: unknown) => {
      cli = undefined;
      throw cause;
    });
    const { path, version } = await awaitAbort(cli, signal);

    return readClaudeIdentity(path, version, model, oauth, signal, (subscriptionType) =>
      assertBillingReady(subscriptionType, owner.quotaError),
    );
  };

  const discover = async (ctx: ExtensionContext) => {
    // The selected model can change during discovery.
    const model = ctx.model;

    if (model?.provider !== "anthropic" || !ctx.modelRegistry.isUsingOAuth(model)) {
      return;
    }

    let resolved: ClaudeIdentity;

    try {
      resolved = await identity(model.id, await oauthToken(ctx.modelRegistry, model));
    } catch (cause) {
      ctx.ui.notify(
        cause instanceof Error
          ? cause.message
          : "Claude CLI profile discovery failed. Request blocked.",
        "error",
      );

      return;
    }

    await catalogs.refresh(ctx, model, resolved);
  };

  // Requests share the startup lookup without delaying model selection.
  const prefetch = (ctx: ExtensionContext): void => {
    void discover(ctx).catch(() => {
      // The session ended before the error notice could show.
    });
  };

  function setSession(ctx: ExtensionContext): void {
    const id = ctx.sessionManager.getSessionId();

    if (session.sessionId !== id) {
      session = shared.sessions.get(id) ?? newSession(id);
      shared.sessions.set(id, session);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    setSession(ctx);
    shared.handlers.set(token, (upstream, side) => {
      const owner = session;

      return billingFetch(
        upstream,
        (model, oauth, signal) => identity(model, oauth, signal, owner),
        owner,
        side,
      );
    });
    routeBillingRegistry(ctx.modelRegistry, token);
    catalogs.start(ctx);
    prefetch(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    catalogs.showBadge(ctx);
    prefetch(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") {
      return;
    }

    setSession(ctx);
    startPrompt(session);
  });

  pi.on("turn_start", async (_event, ctx) => {
    setSession(ctx);
    startTurn(session);
  });

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role === "user") {
      setSession(ctx);
      startQueuedPrompt(session);
    }

    if (event.message.role === "assistant") {
      setSession(ctx);
      endReply(session, event.message);
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    setSession(ctx);
    endTurn(session, event.toolResults);
  });

  pi.on("agent_end", async (_event, ctx) => {
    setSession(ctx);
    endRun(session);
  });

  pi.on("session_before_compact", async (_event, ctx) => {
    setSession(ctx);
    session.compacting = true;
  });

  pi.on("session_compact", async (_event, ctx) => {
    setSession(ctx);
    session.compacting = false;
  });

  pi.on("session_compact_failed", async (_event, ctx) => {
    setSession(ctx);
    session.compacting = false;
  });

  pi.on("before_provider_headers", async (event, ctx) => {
    if (ctx.model?.provider === "anthropic") {
      setSession(ctx);
      event.headers[BILLING_TOKEN_HEADER] = token;
    }
  });

  pi.on("session_shutdown", async () => {
    shared.handlers.delete(token);
  });
}
