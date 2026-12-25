import { readFileSync } from "node:fs";

type Prompt =
  | "policy_template"
  | "prompt_suggestion"
  | "recap"
  | "web_run_compact_description"
  | "web_run_description";

// Nix adds these files at build time.
export function codexPrompt(name: Prompt): string {
  return readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8");
}
