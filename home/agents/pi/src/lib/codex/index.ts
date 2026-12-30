import type { Static, TSchema } from "typebox";

import { readFileSync } from "node:fs";
import { Value } from "typebox/value";

type Prompt =
  | "policy_template"
  | "prompt_suggestion"
  | "recap"
  | "web_run_compact_description"
  | "web_run_description";

// Nix adds these files at build time.
const read = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

export function codexPrompt(name: Prompt): string {
  return read(`${name}.md`);
}

export function codexJson<T extends TSchema>(
  name: "web_run_schema" | "web_run_standard_models",
  schema: T,
): Static<T> {
  const value: unknown = JSON.parse(read(`${name}.json`));

  Value.Assert(schema, value);

  return value;
}
