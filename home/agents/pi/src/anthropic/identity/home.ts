import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import type { ClaudeProfile } from "../../lib/accounts/index.ts";

import { writePrivateFile } from "../../lib/core/index.ts";
import { billingFilePath } from "../files.ts";

// The CLI's config for pi's account, used instead of ~/.claude and the stored Claude Code login.
export interface ClaudeHome {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
}

const Config = Type.Object({
  oauthAccount: Type.Optional(
    Type.Object({ accountUuid: Type.String(), organizationUuid: Type.String() }),
  ),
});

type Config = Static<typeof Config>;

function readConfig(path: string): Config | undefined {
  if (!existsSync(path)) {
    return undefined;
  }

  const config: unknown = JSON.parse(readFileSync(path, "utf8"));

  if (!Value.Check(Config, config)) {
    throw new Error("unexpected config shape");
  }

  return config;
}

function sameAccount(config: Config, profile: ClaudeProfile): boolean {
  return (
    config.oauthAccount?.accountUuid === profile.accountUuid &&
    config.oauthAccount.organizationUuid === profile.organizationUuid
  );
}

export function claudeHomeDir(): string {
  return billingFilePath("claude-home");
}

export function claudeHome(profile: ClaudeProfile, token: string): ClaudeHome {
  const dir = claudeHomeDir();
  const path = join(dir, ".claude.json");

  try {
    let config = readConfig(path);

    if (config !== undefined && !sameAccount(config, profile)) {
      // Never reuse another account's device ID or feature flags.
      rmSync(dir, { recursive: true, force: true });
      config = undefined;
    }

    // With an environment token, the CLI reads the account from its config and fetches the rest.
    if (config === undefined) {
      writePrivateFile(
        path,
        JSON.stringify({
          oauthAccount: {
            accountUuid: profile.accountUuid,
            organizationUuid: profile.organizationUuid,
            emailAddress: profile.email,
          },
        }),
      );
    }
  } catch (cause) {
    throw new Error(`Pi couldn't prepare the Claude config in ${dir}. Request blocked.`, {
      cause,
    });
  }

  return Object.freeze({
    dir,
    env: Object.freeze({ CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: token }),
  });
}
