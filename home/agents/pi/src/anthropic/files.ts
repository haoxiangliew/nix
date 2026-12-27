import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { join } from "node:path";

export function billingFilePath(name: string): string {
  return join(getAgentDir(), "extensions", "anthropic-billing", name);
}

// Don't add ctime because Nix's `auto-optimise-store` changes it when it hardlinks identical files.
export function fileStamp(path: string): string {
  const info = statSync(path);

  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
}
