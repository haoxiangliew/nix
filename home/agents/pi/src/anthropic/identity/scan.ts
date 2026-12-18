import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import type { LauncherStamp, ScannedIdentity, SourceIdentity } from "./identity.ts";

import { readStandaloneGraph, type BunModule } from "../../lib/binary/bun-modules.ts";
import { JavaScript } from "../../lib/binary/javascript/index.ts";
import { fileStamp } from "../files.ts";
import { extractCliSigner } from "../signer/index.ts";
import { readAttribution, readFingerprintFlow } from "./attribution.ts";
import { readCompiledIdentity } from "./compiled.ts";
import { readFingerprint } from "./fingerprint.ts";
import { readRequestIdentity } from "./request-identity.ts";

function launcherTarget(source: string): string {
  const matches = source.matchAll(/^[ \t]*exec(?: -a "[^"]+")? "([^"]+)"(?:[ \t]|$)/gm);
  const first = matches.next();

  if (first.done || !matches.next().done) {
    throw new Error("Claude CLI launcher format changed or is ambiguous. Request blocked.");
  }

  return field(first.value, 1);
}

function field(match: RegExpExecArray, index: number): string {
  const value = match[index];

  if (value === undefined) {
    throw new Error("Claude CLI identity is incomplete. Request blocked.");
  }

  return value;
}

async function readExecutable(launcher: string) {
  const launchers: LauncherStamp[] = [];
  const seen = new Set<string>();
  let path = resolve(launcher);

  for (;;) {
    const target = await realpath(path);

    if (seen.has(target)) {
      throw Object.assign(
        new Error("Claude CLI launcher chain contains a cycle. Request blocked."),
        { code: "CLAUDE_LAUNCHER_CYCLE" },
      );
    }

    seen.add(target);
    const stamp = fileStamp(target);
    launchers.push({ path, target, stamp });
    const bytes = await readFile(target);

    if (bytes.subarray(0, 2).toString() !== "#!") {
      return { launchers, executable: target, executableStamp: stamp, bytes };
    }

    const next = launcherTarget(bytes.toString());

    if (!isAbsolute(next) || next.includes("$") || next.includes("\x60")) {
      throw new Error("Claude CLI launcher uses an unsupported shell target. Request blocked.");
    }

    path = next;
  }
}

function embeddedIdentity(modules: readonly BunModule[], version: string): ScannedIdentity {
  const source = new JavaScript(modules);
  const attribution = readAttribution(source, version);
  const flow = readFingerprintFlow(source, attribution.builder);
  const { prompt, ...request } = readRequestIdentity(source, flow.selector);

  return {
    prefix: attribution.prefix,
    ...readFingerprint(source, version, flow.caller),
    ...request,
    piPrompt: prompt,
  };
}

export async function sourceIdentity(
  launcher: string,
  version: string,
  model: string,
): Promise<SourceIdentity> {
  const { launchers, executable, executableStamp, bytes } = await readExecutable(launcher);
  const signer = await extractCliSigner(bytes);
  const runtimePath = process.execPath;
  const runtimeStamp = fileStamp(runtimePath);

  const { modules, program } = readStandaloneGraph(bytes);

  const identity =
    program === undefined
      ? embeddedIdentity(modules, version)
      : await readCompiledIdentity(launcher, version, model, program);

  return {
    launchers,
    executable,
    executableStamp,
    version,
    ...identity,
    runtimePath,
    runtimeStamp,
    signer,
  };
}
