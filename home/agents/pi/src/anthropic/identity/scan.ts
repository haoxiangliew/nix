import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { SourceIdentity } from "./identity.ts";

import { readCompiledProgram } from "../../lib/binary/bun-modules.ts";
import { fileStamp } from "../files.ts";
import { extractCliSigner } from "../signer/index.ts";
import { readCompiledIdentity } from "./compiled.ts";

export async function sourceIdentity(
  executable: string,
  version: string,
  model: string,
  env: Readonly<Record<string, string>>,
): Promise<SourceIdentity> {
  const path = resolve(executable);
  const executableStamp = fileStamp(path);
  const bytes = await readFile(path);
  const signer = await extractCliSigner(bytes);
  const runtimePath = process.execPath;
  const runtimeStamp = fileStamp(runtimePath);
  const program = readCompiledProgram(bytes);

  return {
    executable: path,
    executableStamp,
    version,
    ...(await readCompiledIdentity(path, version, model, program, env)),
    runtimePath,
    runtimeStamp,
    signer,
  };
}
