import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { replaceFile } from "./files.ts";

type SettingsError = ReturnType<typeof Value.Errors>[number];

const SettingsFile = Type.Object({});

// The settings manager reads untrusted project files unless told otherwise.
// Report parse errors instead of accepting its defaults.
export function piSettings(ctx: ExtensionContext): SettingsManager {
  const settings = SettingsManager.create(ctx.cwd, undefined, {
    projectTrusted: ctx.isProjectTrusted(),
  });

  const [problem] = settings.drainErrors();

  if (problem !== undefined) {
    throw new Error(
      `can't read ${problem.path ?? `${problem.scope} settings`}: ${problem.error.message}`,
    );
  }

  return settings;
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function settingsPath(): string {
  return join(getAgentDir(), "settings.json");
}

function readSettings(): Static<typeof SettingsFile> {
  const path = settingsPath();
  const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};

  if (!Value.Check(SettingsFile, settings)) {
    throw new Error("settings.json must hold a JSON object");
  }

  return settings;
}

function describe(error: SettingsError): string[] {
  const at = error.instancePath.slice(1).replaceAll("/", ".");

  if (error.keyword === "additionalProperties") {
    return error.params.additionalProperties.map(
      (key) => `unknown key ${at ? `${at}.` : ""}${key}`,
    );
  }

  if (error.keyword === "enum") {
    return [`${at} must be one of ${error.params.allowedValues.join(", ")}`];
  }

  return [at ? `${at} ${error.message}` : error.message];
}

export function loadSettings<S extends TSchema>(key: string, schema: S): Static<S> {
  const stored = Value.Pointer.Get(readSettings(), `/${key}`);
  const value: unknown = Value.Default(schema, structuredClone(stored));

  if (Value.Check(schema, value)) {
    return value;
  }

  // additionalProperties already reports unknown keys.
  const problems = Value.Errors(schema, value)
    .filter((error) => error.keyword !== "boolean")
    .flatMap(describe);

  throw new Error(`${key} in settings.json: ${problems.join("; ")}`);
}

export function loadOrReport<S extends TSchema>(
  ctx: ExtensionContext,
  name: string,
  key: string,
  schema: S,
): Static<S> | undefined {
  try {
    return loadSettings(key, schema);
  } catch (error) {
    ctx.ui.notify(`${name} is off. ${errorMessage(error)}`, "error");

    return undefined;
  }
}

type Setting =
  | number
  | boolean
  | string
  | readonly Setting[]
  | { readonly [key: string]: Setting | undefined };

// A slash separates nested keys. An undefined value removes the key.
export function saveSetting(key: string, value: Setting | undefined): void {
  const path = settingsPath();
  const settings = readSettings();
  let parent = "";

  for (const name of key.split("/").slice(0, -1)) {
    parent += `/${name}`;

    if (Value.Pointer.Get(settings, parent) === undefined) {
      Value.Pointer.Set(settings, parent, {});
    }
  }

  Value.Pointer.Set(settings, `/${key}`, value);
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;

  replaceFile(path, `${JSON.stringify(settings, null, 2)}\n`, mode);
}
