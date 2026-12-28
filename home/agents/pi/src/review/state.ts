import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { readFileSync, rmSync } from "node:fs";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { writePrivateFile } from "../lib/core/index.ts";

export const Mode = Type.Enum(["once", "fix-loop", "collect-loop"], { default: "once" });

export type Mode = Static<typeof Mode>;

const FindingId = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,79}$" });

const Dismissal = Type.Object({
  id: FindingId,
  evidence: Type.String({
    pattern: "\\S+:\\d+",
    description: "Why the finding does not apply, citing path:line",
  }),
});

export type Dismissal = Static<typeof Dismissal>;

export const FindingIds = (description: string) =>
  Type.Array(FindingId, { uniqueItems: true, description });

export const Plan = Type.Object({
  verdict: Type.Enum(["correct", "needs attention"], {
    description: '"needs attention" if any blocker remains',
  }),
  ids: FindingIds(
    "Actionable finding IDs in priority order, including P3s. Exclude dismissals and callouts.",
  ),
  dismissed: Type.Optional(
    Type.Array(Dismissal, { description: "Other reviewers' findings you reject" }),
  ),
});

// pi clamps an unknown level, so a plain string is enough.
const Thinking = Type.Unsafe<ReturnType<ExtensionAPI["getThinkingLevel"]>>(Type.String());

const Strings = Type.Array(Type.String());

const Round = Type.Object({
  round: Type.Number(),
  findings: Type.Optional(Strings),
  dismissed: Type.Optional(Type.Array(Dismissal)),
  review: Type.Optional(Type.String()),
  // Set when the fix pass ends, even without prose.
  fixes: Type.Optional(Type.String()),
  queued: Type.Optional(Strings),
  fixed: Type.Optional(Strings),
  skipped: Type.Optional(Strings),
  limitReason: Type.Optional(Type.String()),
});

const Saved = Type.Object({
  version: Type.Literal(2),
  sessionId: Type.String(),
  focus: Type.String(),
  reviewers: Type.Array(Type.Object({ model: Type.String(), thinking: Thinking })),
  mode: Mode,
  maxFixPasses: Type.Number(),
  maxAttemptsPerFinding: Type.Number(),
  maxCollectRounds: Type.Number(),
  scope: Type.Object({
    text: Type.String(),
    blocks: Strings,
    resolved: Type.Optional(Type.String()),
  }),
  thinking: Thinking,
  attempts: Type.Array(Type.Tuple([Type.String(), Type.Number()])),
  fixed: Strings,
  fixReport: Type.Optional(Strings),
  step: Type.String(),
  number: Type.Number(),
  phase: Type.Enum(["waiting", "opening", "review", "returning", "fix", "recapQueued", "recap"]),
  history: Type.Array(Round),
  endReason: Type.Optional(Type.String()),
  stopReason: Type.Optional(Type.String()),
  plan: Type.Optional(Plan),
  reply: Type.String(),
});

export type SavedLoop = Static<typeof Saved>;

function savedPath(ctx: ExtensionContext) {
  const file = ctx.sessionManager.getSessionFile();

  return file && `${file.replace(/\.jsonl$/, "")}.review-loop.json`;
}

export function saveLoop(ctx: ExtensionContext, loop: SavedLoop) {
  const path = savedPath(ctx);

  if (!path) {
    return false;
  }

  writePrivateFile(path, JSON.stringify(Value.Clean(Saved, loop)));

  return true;
}

export function loadLoop(ctx: ExtensionContext): SavedLoop | undefined {
  const path = savedPath(ctx);

  try {
    const value: unknown = path && JSON.parse(readFileSync(path, "utf8"));

    return Value.Check(Saved, value) && value.sessionId === ctx.sessionManager.getSessionId()
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function clearLoop(ctx: ExtensionContext) {
  const path = savedPath(ctx);

  if (path) {
    rmSync(path, { force: true });
  }
}
