import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

export class CommandError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    // A timeout does not mean the command never ran.
    readonly killed: boolean,
    readonly exitCode?: number,
  ) {
    super(message);
  }
}

interface RunOptions {
  call: string;
  timeout: number;
  signal?: AbortSignal;
}

// Check for a kill first. pi.exec reports exit code 0 for killed processes.
export async function runCommand(
  pi: Pick<ExtensionAPI, "exec">,
  command: string,
  args: string[],
  { call, timeout, signal }: RunOptions,
): Promise<string> {
  const result = await pi.exec(command, args, { timeout, signal });

  if (result.killed) {
    const why =
      signal?.aborted === true ? "was cancelled" : `timed out after ${timeout / 1000} seconds`;

    throw new CommandError(`${call} ${why}`, "", true);
  }

  if (result.code !== 0) {
    const stderr = result.stderr.trim();

    throw new CommandError(`${call} failed: ${stderr}`, stderr, false, result.code);
  }

  return result.stdout;
}

export function parseOutput<T extends TSchema>(schema: T, stdout: string, call: string): Static<T> {
  const parsed: unknown = JSON.parse(stdout);

  if (!Value.Check(schema, parsed)) {
    throw new Error(`unexpected output from ${call}: ${stdout.slice(0, 200)}`);
  }

  return parsed;
}
