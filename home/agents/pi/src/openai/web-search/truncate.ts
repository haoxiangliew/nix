import type { TruncationPolicy } from "../../lib/accounts/index.ts";

// Ports codex-rs/utils/string/src/truncate.rs and utils/output-truncation's truncate_text.

const BYTES_PER_TOKEN = 4;

export function approxTokens(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

export function tokenBudget(policy: TruncationPolicy): number {
  return policy.mode === "tokens" ? policy.limit : approxTokens(policy.limit);
}

function isContinuation(bytes: Buffer, index: number): boolean {
  const byte = bytes[index];

  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function floorBoundary(bytes: Buffer, index: number): number {
  let at = index;

  while (at > 0 && isContinuation(bytes, at)) {
    at -= 1;
  }

  return at;
}

function ceilBoundary(bytes: Buffer, index: number): number {
  let at = index;

  while (at < bytes.length && isContinuation(bytes, at)) {
    at += 1;
  }

  return at;
}

export function prefixBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);

  return bytes.subarray(0, floorBoundary(bytes, Math.min(maxBytes, bytes.length))).toString();
}

// The marker doesn't count toward the budget.
function keepEnds(bytes: Buffer, maxBytes: number): [Buffer, Buffer] {
  const left = Math.floor(maxBytes / 2);
  const start = floorBoundary(bytes, left);
  const end = Math.max(start, ceilBoundary(bytes, bytes.length - (maxBytes - left)));

  return [bytes.subarray(0, start), bytes.subarray(end)];
}

function truncateTokens(text: string, tokens: number): string {
  const bytes = Buffer.from(text);
  const maxBytes = tokens * BYTES_PER_TOKEN;

  if (bytes.length <= maxBytes) {
    return text;
  }

  const [head, tail] = keepEnds(bytes, maxBytes);
  const removed = approxTokens(bytes.length - maxBytes);

  return `${head.toString()}…${removed} tokens truncated…${tail.toString()}`;
}

function truncateBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);

  if (bytes.length <= maxBytes) {
    return text;
  }

  const [head, tail] = keepEnds(bytes, maxBytes);

  // Codex counts Rust chars, which are code points.
  const removed = Array.from(
    bytes.subarray(head.length, bytes.length - tail.length).toString(),
  ).length;

  return `${head.toString()}…${removed} chars truncated…${tail.toString()}`;
}

export function truncateText(text: string, policy: TruncationPolicy): string {
  return policy.mode === "tokens"
    ? truncateTokens(text, policy.limit)
    : truncateBytes(text, policy.limit);
}
