import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, release, type } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

import { codexClientVersion } from "../../lib/accounts/index.ts";

// Ports Codex's alpha/search transport: codex-client's retry policy and login's default headers.

const ORIGINATOR = "codex_cli_rs";

const MAX_RETRIES = 4;

const BASE_DELAY_MS = 200;

// A server that asks for a longer wait fails the call instead.
const MAX_RETRY_AFTER_MS = 30_000;

const ARCHITECTURES: Record<string, string> = { x64: "x86_64", arm64: "arm64" };

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function osRelease(): Record<string, string> {
  let text: string;

  try {
    text = readFileSync("/etc/os-release", "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return {};
    }

    throw error;
  }

  return Object.fromEntries(
    text.split("\n").flatMap((line) => {
      const match = /^(\w+)=["']?(.*?)["']?$/.exec(line);

      return match?.[1] === undefined ? [] : [[match[1], match[2] ?? ""]];
    }),
  );
}

function macOS(): string {
  try {
    return `Mac OS ${execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()}`;
  } catch (error) {
    if (isMissing(error)) {
      return `Darwin ${release()}`;
    }

    throw error;
  }
}

// Mirrors the os_info crate: "Mac OS 26.2", "NixOS 26.11".
function operatingSystem(): string {
  if (process.platform === "darwin") {
    return macOS();
  }

  if (process.platform === "linux") {
    const info = osRelease();

    return info.NAME === undefined
      ? `Linux ${release()}`
      : `${info.NAME} ${info.VERSION_ID ?? ""}`.trim();
  }

  return `${type()} ${release()}`;
}

// Mirrors codex_terminal_detection's user_agent.
function terminal(): string {
  const program = process.env.TERM_PROGRAM;
  const version = process.env.TERM_PROGRAM_VERSION;

  if (program) {
    return version ? `${program}/${version}` : program;
  }

  return process.env.TERM || "unknown";
}

let userAgent: Promise<string> | undefined;

async function buildUserAgent(): Promise<string> {
  const version = await codexClientVersion();

  return `${ORIGINATOR}/${version} (${operatingSystem()}; ${ARCHITECTURES[arch()] ?? arch()}) ${terminal()}`;
}

// Failures aren't cached.
function codexUserAgent(): Promise<string> {
  userAgent ??= buildUserAgent().catch((cause: unknown) => {
    userAgent = undefined;
    throw cause;
  });

  return userAgent;
}

export interface TurnMetadata {
  session_id: string;
  thread_id: string;
  turn_id: string | undefined;
}

export async function codexHeaders(headers: Headers, turn: TurnMetadata): Promise<Headers> {
  headers.set("originator", ORIGINATOR);
  headers.set("User-Agent", await codexUserAgent());
  headers.set("x-codex-turn-metadata", JSON.stringify(turn));
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");

  return headers;
}

function retryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");

  if (value === null) {
    return undefined;
  }

  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();

  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

function backoff(attempt: number): number {
  return BASE_DELAY_MS * 2 ** (attempt - 1) * (0.9 + Math.random() * 0.2);
}

// Reading the body inside the retry loop also retries connections lost mid-body.
export interface Reply {
  status: number;
  ok: boolean;
  text: string;
}

type Attempt = { reply: Reply; delay: number | undefined } | { error: TypeError };

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

// The request carries account headers, so redirects fail.
async function receive(response: Response): Promise<Attempt> {
  if (isRedirect(response.status)) {
    await response.body?.cancel();

    throw new Error(
      `web_run refused a redirect from the search service to ${response.headers.get("location") ?? "an unknown location"}`,
    );
  }

  const { status, ok } = response;

  return { reply: { status, ok, text: await response.text() }, delay: retryAfter(response) };
}

async function tryOnce(url: string, init: RequestInit): Promise<Attempt> {
  try {
    return await receive(await fetch(url, init));
  } catch (error) {
    // fetch and body reads reject network failures with a TypeError.
    if (error instanceof TypeError && !init.signal?.aborted) {
      return { error };
    }

    throw error;
  }
}

// Like Codex, retries network errors and 5xx, but not 429.
function retryable(attempt: Attempt): boolean {
  if ("error" in attempt) {
    return true;
  }

  const { reply, delay } = attempt;

  return reply.status >= 500 && (delay === undefined || delay <= MAX_RETRY_AFTER_MS);
}

function finish(attempt: Attempt): Reply {
  if ("error" in attempt) {
    throw new Error(`web_run couldn't reach the search service: ${attempt.error.message}`, {
      cause: attempt.error,
    });
  }

  return attempt.reply;
}

export async function post(
  url: string,
  headers: Headers,
  body: string,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  const init: RequestInit = { method: "POST", headers, body, signal, redirect: "manual" };

  for (let n = 0; ; n += 1) {
    const attempt = await tryOnce(url, init);

    if (!retryable(attempt) || n >= MAX_RETRIES) {
      return finish(attempt);
    }

    await sleep(("delay" in attempt ? attempt.delay : undefined) ?? backoff(n + 1), undefined, {
      signal,
    });
  }
}
