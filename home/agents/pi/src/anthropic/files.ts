import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { join } from "node:path";

// The directory keeps the extension's old name, so saved identities and catalogs carry over.
export function billingFilePath(name: string): string {
  return join(getAgentDir(), "extensions", "anthropic-billing", name);
}

export function fileStamp(path: string): string {
  const info = statSync(path);

  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}
