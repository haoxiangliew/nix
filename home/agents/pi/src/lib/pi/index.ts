import { readFileSync } from "node:fs";

type Prompt = "branch_summary" | "branch_summary_preamble" | "summarization";

// Nix adds these files at build time.
export function piPrompt(name: Prompt): string {
  return readFileSync(new URL(`./${name}.md`, import.meta.url), "utf8").replace(/\n$/, "");
}
