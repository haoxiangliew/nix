import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";

import { createHash, randomBytes } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { authorizationCode, listenForCode, REDIRECT_URI } from "./callback.ts";

export const PROVIDER = "fluidstack";

const ISSUER = "https://oauth.fluidstack.io";
const CLIENT_ID = "aSIJtJZQp37uxVpxpQybsy00pcixWlh8";
const AUDIENCE = "https://llm.prd.fs.xyz";
const ORGANIZATION = "org_Nw60uqcrgRyGTO2P";
const SCOPE = "openid profile email offline_access";

const TIMEOUT_MS = 30_000;
const REFRESH_EARLY_MS = 5 * 60 * 1000;

const Tokens = Type.Object({
  access_token: Type.String({ minLength: 1 }),
  refresh_token: Type.Optional(Type.String({ minLength: 1 })),
  expires_in: Type.Number({ exclusiveMinimum: 0 }),
});

const Failure = Type.Object({
  error: Type.String(),
  error_description: Type.Optional(Type.String()),
});

async function requestTokens(
  params: Record<string, string>,
  signal: AbortSignal,
  previousRefresh?: string,
): Promise<OAuthCredential> {
  const response = await fetch(`${ISSUER}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });

  const body: unknown = await response.json().catch((cause: unknown) => {
    if (cause instanceof SyntaxError) {
      // The parser's message may contain tokens.
      return undefined;
    }

    throw cause;
  });

  if (!response.ok) {
    const detail = Value.Check(Failure, body) ? `: ${body.error_description ?? body.error}` : "";

    throw new Error(`Fluidstack returned HTTP ${response.status}${detail}`);
  }

  if (!Value.Check(Tokens, body)) {
    throw new Error("Fluidstack's token response has an unexpected format");
  }

  const nextRefresh = body.refresh_token ?? previousRefresh;

  if (nextRefresh === undefined) {
    throw new Error("Fluidstack's token response has no refresh token");
  }

  return {
    type: "oauth",
    access: body.access_token,
    refresh: nextRefresh,
    expires: Date.now() + body.expires_in * 1000 - REFRESH_EARLY_MS,
  };
}

function authorizeUrl(state: string, verifier: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    audience: AUDIENCE,
    organization: ORGANIZATION,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });

  return `${ISSUER}/authorize?${params.toString()}`;
}

async function pastedCode(
  interaction: ProviderAuthInteraction,
  state: string,
  signal: AbortSignal,
): Promise<string> {
  const address = await interaction.prompt({
    type: "manual_code",
    message: "Sign in with Okta in your browser, or paste the address it ends on:",
    placeholder: REDIRECT_URI,
    signal,
  });

  const url = URL.parse(address.trim());

  if (url === null) {
    throw new Error("Paste the full address from the browser's address bar");
  }

  return authorizationCode(url, state);
}

async function login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const done = new AbortController();
  const signal = AbortSignal.any([interaction.signal, done.signal]);

  const callback = await listenForCode(state, signal).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "EADDRINUSE") {
      // The address can still be pasted.
      return undefined;
    }

    throw cause;
  });

  try {
    interaction.notify({
      type: "auth_url",
      url: authorizeUrl(state, verifier),
      instructions: "If the browser is on another machine, paste the address it ends on here.",
    });

    const pasted = pastedCode(interaction, state, signal);
    const code = await Promise.race(callback === undefined ? [pasted] : [callback.code, pasted]);

    return await requestTokens(
      {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      },
      interaction.signal,
    );
  } finally {
    done.abort();
  }
}

async function refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
  try {
    return await requestTokens(
      { grant_type: "refresh_token", refresh_token: credential.refresh },
      signal,
      credential.refresh,
    );
  } catch (cause) {
    signal.throwIfAborted();

    const reason = cause instanceof Error ? cause.message : String(cause);

    throw new Error(
      `Couldn't refresh the Fluidstack login. If this continues, run /login ${PROVIDER}. ${reason}`,
      { cause },
    );
  }
}

export const gatewayOAuth: OAuthAuth = {
  name: "Fluidstack (Okta)",
  loginLabel: "Sign in with Okta",
  login,
  refresh,
  // The gateway reads Gemini tokens from x-goog-api-key and the others from Authorization.
  toAuth: async ({ access }) => ({
    apiKey: access,
    headers: { Authorization: `Bearer ${access}` },
  }),
};
