import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Rename the file atomically so readers never see partial contents.
export function replaceFile(path: string, text: string, mode: number): void {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;

  try {
    writeFileSync(tmp, text, { mode });
    renameSync(tmp, path);
  } catch (cause) {
    rmSync(tmp, { force: true });
    throw cause;
  }
}

export function writePrivateFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFile(path, text, 0o600);
}
