import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

import { claudeHomeDir } from "./home.ts";

// Local probes must use the same feature flags as a normal CLI run.

type Environment = Readonly<Record<string, string | undefined>> & {
  readonly CLAUDE_CONFIG_DIR: string;
};

function homeEnvironment(): Environment {
  return { ...Bun.env, CLAUDE_CONFIG_DIR: claudeHomeDir() };
}

const ClaudeConfig = Type.Object({
  cachedGrowthBookFeatures: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

// "disk" uses saved flags. "off" uses built-in defaults.
type FlagSource = "enabled" | "disk" | "off";

type GateVariable =
  | "CLAUDE_CODE_TETHER_LIVE"
  | "CLAUDE_CODE_HUMBLE_HAMMOCK"
  | "CLAUDE_CODE_STELLAR_DRIFT";

type GateEnvironment = Partial<Record<GateVariable, "0" | "1">>;

export interface ProbeFlags {
  readonly env: Readonly<Record<string, string>>;
  readonly key: string;
}

let saved: { stamp: string; features: ReadonlyMap<string, unknown> } | undefined;

function triBool(value: string | undefined): boolean | undefined {
  const text = value?.toLowerCase().trim();

  if (text !== undefined && ["1", "true", "yes", "on"].includes(text)) {
    return true;
  }

  return text !== undefined && ["0", "false", "no", "off"].includes(text) ? false : undefined;
}

function enabled(value: string | undefined): boolean {
  return triBool(value) === true;
}

function flagSource(env: Environment): FlagSource {
  const flagsOff =
    enabled(env.CLAUDE_CODE_DISABLE_FEATURE_FLAGS) || enabled(env.DISABLE_GROWTHBOOK);

  const telemetryOff =
    Boolean(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) ||
    Boolean(env.DISABLE_TELEMETRY) ||
    enabled(env.DO_NOT_TRACK);

  if (!flagsOff && !telemetryOff && !customOAuth(env)) {
    return "enabled";
  }

  return !flagsOff && telemetryOff && enabled(env.CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF)
    ? "disk"
    : "off";
}

function customOAuth(env: Environment): boolean {
  return (env.CLAUDE_CODE_CUSTOM_OAUTH_URL?.trim() ?? "") !== "";
}

// The probe inherits CLAUDE_CODE_CUSTOM_OAUTH_URL, which selects another config file.
function configPath(env: Environment): string {
  const suffix = customOAuth(env) ? "-custom-oauth" : "";

  return join(env.CLAUDE_CONFIG_DIR, `.claude${suffix}.json`);
}

function stampOf(path: string): string | undefined {
  const info = statSync(path, { throwIfNoEntry: false });

  return info === undefined ? undefined : `${path}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function savedFeatures(env: Environment): ReadonlyMap<string, unknown> {
  const path = configPath(env);

  try {
    const stamp = stampOf(path);

    if (stamp === undefined) {
      return new Map();
    }

    if (saved?.stamp !== stamp) {
      const config: unknown = JSON.parse(readFileSync(path, "utf8"));

      if (!Value.Check(ClaudeConfig, config)) {
        throw new Error("unexpected config shape");
      }

      saved = { stamp, features: new Map(Object.entries(config.cachedGrowthBookFeatures ?? {})) };
    }

    return saved.features;
  } catch (cause) {
    throw new Error(`Claude CLI feature flags in ${path} are unreadable. Request blocked.`, {
      cause,
    });
  }
}

export function needsSavedFeatures(env: Environment = homeEnvironment()): boolean {
  return flagSource(env) === "enabled" && savedFeatures(env).size === 0;
}

export function featureValue<Schema extends TSchema>(
  name: string,
  schema: Schema,
  fallback: Static<Schema>,
  env: Environment = homeEnvironment(),
): Static<Schema> | undefined {
  const value = flagSource(env) === "off" ? fallback : (savedFeatures(env).get(name) ?? fallback);

  return Value.Check(schema, value) ? value : undefined;
}

function isFirstPartyUrl(value: string | undefined): boolean {
  if (!value) {
    return true;
  }

  return URL.parse(value)?.host === "api.anthropic.com";
}

function booleanFeature(name: string, env: Environment): boolean {
  const value = featureValue(name, Type.Boolean(), false, env);

  if (value === undefined) {
    throw new Error(`Claude CLI feature flag ${name} has an unexpected value. Request blocked.`);
  }

  return value;
}

// ANTHROPIC_BASE_URL takes precedence over tengu_curious_tower.
// The CLI checks provider and account restrictions during the probe.
function liveGate(env: Environment): boolean {
  return isFirstPartyUrl(env.ANTHROPIC_BASE_URL) && booleanFeature("tengu_curious_tower", env);
}

// CLAUDE_CODE_TETHER_LIVE also enables these flags.
const forcedByLiveGate = [
  ["CLAUDE_CODE_HUMBLE_HAMMOCK", "tengu_humble_hammock"],
  ["CLAUDE_CODE_STELLAR_DRIFT", "tengu_stellar_drift"],
] as const;

function gateEnvironment(env: Environment): GateEnvironment {
  if (triBool(env.CLAUDE_CODE_TETHER_LIVE) !== undefined) {
    return {};
  }

  if (!liveGate(env)) {
    return { CLAUDE_CODE_TETHER_LIVE: "0" };
  }

  const added: GateEnvironment = { CLAUDE_CODE_TETHER_LIVE: "1" };

  for (const [variable, feature] of forcedByLiveGate) {
    if (triBool(env[variable]) === undefined && !booleanFeature(feature, env)) {
      added[variable] = "0";
    }
  }

  return added;
}

// Exclude unrelated flags from the cache key. GrowthBook changes some on every fetch.
const keyFlags = [
  "tengu_curious_tower",
  "tengu_humble_hammock",
  "tengu_stellar_drift",
  "tengu_quiet_heron",
  "tengu_twinkly_sunrise",
  "tengu_curious_tower_stateless_models",
];

// A local API URL disables threading. Preserve the settings a normal CLI run would use.
export function readProbeFlags(env: Environment = homeEnvironment()): ProbeFlags {
  const source = flagSource(env);
  const added = gateEnvironment(env);
  const flags = keyFlags.map((name) => featureValue(name, Type.Unknown(), null, env));

  return { env: added, key: JSON.stringify({ source, added, flags }) };
}
