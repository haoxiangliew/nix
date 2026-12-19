import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { awaitAbort, cached } from "../core/index.ts";

export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

const Text = Type.String({ minLength: 1 });

const Profile = Type.Object({
  account: Type.Object({ uuid: Text, email: Text }),
  organization: Type.Object({
    uuid: Text,
    organization_type: Type.Union([Type.String(), Type.Null()]),
    rate_limit_tier: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  }),
});

const SUBSCRIPTIONS = new Map([
  ["claude_pro", "pro"],
  ["claude_max", "max"],
  ["claude_team", "team"],
  ["claude_enterprise", "enterprise"],
]);

export interface ClaudeProfile {
  // Never log account or organization IDs. Only the CLI config in claude-home saves them.
  readonly accountUuid: string;
  readonly organizationUuid: string;
  readonly email: string;
  // Undefined for organization types that Claude Code doesn't name.
  readonly subscriptionType: string | undefined;
  readonly organizationType: string | null;
  // Max tiers, such as `max_20x`.
  readonly planTier: string | undefined;
}

async function fetchProfile(token: string): Promise<ClaudeProfile> {
  const response = await fetch(CLAUDE_PROFILE_URL, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`the Claude OAuth profile request failed with HTTP ${response.status}`);
  }

  const body: unknown = await response.json();

  if (!Value.Check(Profile, body)) {
    throw new Error("the Claude OAuth profile format changed");
  }

  const { account, organization } = body;

  return Object.freeze({
    accountUuid: account.uuid,
    organizationUuid: organization.uuid,
    email: account.email,
    subscriptionType: SUBSCRIPTIONS.get(organization.organization_type ?? ""),
    organizationType: organization.organization_type,
    planTier: /^default_claude_(max_\d+x)$/.exec(organization.rate_limit_tier ?? "")?.[1],
  });
}

const profiles = new Map<string, Promise<ClaudeProfile>>();

// Refreshed tokens fetch the profile again.
export function readClaudeProfile(token: string, signal?: AbortSignal): Promise<ClaudeProfile> {
  const key = createHash("sha256").update(token).digest("hex");

  return awaitAbort(
    cached(profiles, key, () => fetchProfile(token)),
    signal,
  );
}
