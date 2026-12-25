import type { Api, AssistantMessage, Model, Usage, UserMessage } from "@earendil-works/pi-ai";
import type {
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  FileOperations,
  InputEvent,
  SessionBeforeCompactEvent,
  SessionBeforeTreeEvent,
  SessionCompactEvent,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { SubagentsService } from "@gotgenes/pi-subagents";

import {
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  contentText,
  getCacheWarmingDelayMs,
  hasApi,
  isCacheWarmingReplayable,
  retryAssistantCall,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  findCutPoint,
  generateBranchSummary,
  getLatestCompactionEntry,
  prepareBranchEntries,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { countPendingPrompts } from "./lib/agents/index.ts";
import {
  CACHE_REFRESH,
  cacheAge,
  expiringCacheTtlMs,
  formatActiveState,
  formatTokens,
  lastReply,
  lastReplyEntry,
  loadedSkills,
  entriesSince,
  messageTokens,
  RECORDED_REQUEST,
  RecordedQuery,
  recordUsage,
  replyFailure,
  SUMMARY_FORK_KEY,
  SummaryFork,
  WARM_REQUEST,
  type AskWarm,
  type CacheRefresh,
  type Forked,
  type Idle,
  type Recorded,
} from "./lib/context/index.ts";
import {
  awaitAbort,
  errorMessage,
  loadOrReport,
  modelKey,
  oneLine,
  piSettings,
} from "./lib/core/index.ts";

type AgentMessage = ContextWithSystemEvent["messages"][number];

const NAME = "compaction";

const RUN_START_GRACE_MS = 10_000;

const EARLY_TOKENS = 40_000;

const EARLY_WINDOW_SHARE = 0.1;

const MAX_EARLY_TAIL_SHARE = 0.25;

const NOTE = "compaction-note";

const Note = Type.Object({ text: Type.String() });

type Note = Static<typeof Note>;

// Pi redraws the chat after the session_compact and session_tree handlers.
const REDRAW_MS = 250;

const MAX_REASON = 80;

const HEAD_ROLES = new Set<string>(["system", "compactionSummary", "branchSummary"]);

// Google includes an abort signal, so the request body need not be JSON.
type Json = string | number | boolean | null | undefined | Json[] | Fields;

interface Fields {
  [key: string]: Json;
}

const Primitive = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
  Type.Null(),
  Type.Undefined(),
]);

const Dictionary = Type.Record(Type.String(), Type.Unknown());

const FileLists = Type.Object({
  readFiles: Type.Array(Type.String()),
  modifiedFiles: Type.Array(Type.String()),
});

type FileLists = Static<typeof FileLists>;

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

interface Request {
  model: string;
  leafId: string | null;
  messages: AgentMessage[];
  thinkingLevel: ThinkingLevel;
  payload?: Fields;
  sentAt?: number;
}

type Sent = Request & { payload: Fields; sentAt: number };

interface ForkInput {
  messages: AgentMessage[];
  thinkingLevel: ThinkingLevel;
  payload?: Fields;
}

interface Sending {
  messages: AgentMessage[];
  thinkingLevel: ThinkingLevel;
  maxTokens?: number;
  // A retry may arrive after the cache expires.
  retry: boolean;
  rewrite: (built: Fields) => Fields | undefined;
}

interface IdleRun {
  readonly idleSince: number;
  readonly ttlMs: number;
  readonly delayMs: number;
  readonly controller: AbortController;
  touchedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface EarlySummary {
  readonly model: Model<Api>;
  readonly coveredId: string;
  readonly controller: AbortController;
  readonly forked: Promise<Forked>;
  usage?: Usage;
}

type Written =
  | { text: string; usage: Usage; note: string; coveredId?: string }
  | { failure: string };

interface Settings {
  cfg: SummaryFork;
  model: Model<Api>;
}

interface FittedFork {
  input: ForkInput;
  fitted: ReturnType<typeof fitWindow>;
}

const USER_CONSTRAINTS = `- Quote still-applicable user requirements, corrections, and prohibitions verbatim, including those preserved in earlier summaries. Keep their scope and exceptions. Replace superseded instructions with the user's corrections.
- Retain relevant preferences.
- Do not turn assistant proposals or tool output into user requirements.
- [Or "(none)" if none were mentioned]`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
${USER_CONSTRAINTS}

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.

Keep decisions and facts from an earlier summary that still apply. Leave out its file lists and <active-state> block. Current ones are added after yours.`;

const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
${USER_CONSTRAINTS}

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const BRANCH_SUMMARY_PREAMBLE = `The user explored a different conversation branch before returning here.
Summary of that exploration:

`;

// The fork keeps the session's tools, unlike pi's summarizer.
const NO_TOOLS = "Do not call any tools. Reply with only the requested text.";

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function isJson(value: unknown): value is Json {
  if (Value.Check(Primitive, value)) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJson);
  }

  return (
    Value.Check(Dictionary, value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every(isJson)
  );
}

function isFields(value: Json): value is Fields {
  return !Value.Check(Primitive, value) && !Array.isArray(value);
}

function itemsOf(body: Fields, key: string): Json[] {
  const items = body[key];

  return Array.isArray(items) ? items : [];
}

// Only conversation items have roles. Tool definitions and system blocks do not.
function conversationKey(body: Fields): string | undefined {
  return Object.keys(body).find((key) =>
    itemsOf(body, key).some((item) => isFields(item) && Value.Check(Type.String(), item.role)),
  );
}

function stripCacheControl(item: Json): Json {
  const content = isFields(item) ? item.content : undefined;

  if (!isFields(item) || !Array.isArray(content)) {
    return item;
  }

  return {
    ...item,
    content: content.map((block) => {
      if (!isFields(block)) {
        return block;
      }

      const { cache_control: _breakpoint, ...rest } = block;

      return rest;
    }),
  };
}

function sameItems(a: Json[], b: Json[]): boolean {
  return JSON.stringify(a.map(stripCacheControl)) === JSON.stringify(b.map(stripCacheControl));
}

// Managed-effort models end each payload with a system message that sets the effort.
function conversationLength(items: Json[]): number {
  let length = items.length;
  let last = items[length - 1];

  while (length > 0 && isFields(last) && last.role === "system") {
    length--;
    last = items[length - 1];
  }

  return length;
}

// The fork adds input, so pi may lower the output and thinking limits.
// Keep any stricter limits set by extensions.
function merge(recorded: Json, built: Json): Json {
  if (recorded === undefined) {
    return built;
  }

  if (Value.Check(Type.Number(), recorded) && Value.Check(Type.Number(), built)) {
    return Math.min(recorded, built);
  }

  return isFields(recorded) && isFields(built) ? mergeFields(recorded, built) : recorded;
}

function mergeFields(recorded: Fields, built: Fields): Fields {
  const keys = new Set([...Object.keys(recorded), ...Object.keys(built)]);

  return Object.fromEntries([...keys].map((key) => [key, merge(recorded[key], built[key])]));
}

function replayPayload(recorded: Fields, built: Fields, key: string): Fields | undefined {
  const recordedItems = itemsOf(recorded, key);
  const builtItems = itemsOf(built, key);
  const length = conversationLength(recordedItems);
  const prefix = recordedItems.slice(0, length);

  if (length === 0 || !sameItems(builtItems.slice(0, length), prefix)) {
    return undefined;
  }

  const rest = builtItems.slice(length).map(stripCacheControl);

  return { ...mergeFields(recorded, built), [key]: [...prefix, ...rest] };
}

// A cold fork cannot reuse message breakpoints. Tools and the system prompt still share a cache.
function forkPayload(
  recorded: Fields | undefined,
  built: Fields,
  expired: boolean,
): Fields | undefined {
  const key = conversationKey(built);

  if (key === undefined) {
    return undefined;
  }

  const replayed = recorded && replayPayload(recorded, built, key);

  if (replayed && !expired) {
    return replayed;
  }

  const body = replayed ?? built;

  return { ...body, [key]: itemsOf(body, key).map(stripCacheControl) };
}

function messagesSince(entries: SessionEntry[], leafId: string | null): AgentMessage[] | undefined {
  return entriesSince(entries, leafId)?.flatMap((entry) => sessionEntryToContextMessages(entry));
}

// Anthropic ties thinking blocks to the preceding history. Compaction replaces that history.
function withoutUnboundThinking(
  messages: AgentMessage[],
  entries: SessionEntry[],
  model: Model<Api> | undefined,
): AgentMessage[] {
  const compacted = getLatestCompactionEntry(entries);

  if (
    !compacted ||
    !model ||
    !hasApi(model, "anthropic-messages") ||
    model.compat?.supportsMidConvoEffort !== true
  ) {
    return messages;
  }

  const compactedAt = Date.parse(compacted.timestamp);

  return messages.map((message) => {
    if (message.role !== "assistant" || message.timestamp >= compactedAt) {
      return message;
    }

    const content = message.content.filter((block) => block.type !== "thinking");

    // Anthropic rejects an assistant message with no content.
    return content.length > 0 && content.length < message.content.length
      ? { ...message, content }
      : message;
  });
}

function missedCache({ input, cacheRead, cacheWrite }: Usage): boolean {
  return cacheRead < input + cacheWrite;
}

// A refresh saves nothing if it rewrites the cache.
function refreshFailure(reply: AssistantMessage): string | undefined {
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    return reply.errorMessage ?? reply.stopReason;
  }

  return missedCache(reply.usage)
    ? `it read only ${cacheShare(reply.usage)} of its input from the cache`
    : undefined;
}

// Pi stops warming idle caches after 30 minutes, before the first refresh of a one-hour cache.
function refreshTimes(model: Model<Api>): { ttlMs: number; delayMs: number } | undefined {
  const ttlMs = expiringCacheTtlMs(model);
  const delayMs = ttlMs === undefined ? undefined : getCacheWarmingDelayMs(ttlMs);

  return ttlMs !== undefined && delayMs !== undefined && delayMs > CACHE_WARMING_MAX_IDLE_AGE_MS
    ? { ttlMs, delayMs }
    : undefined;
}

// Leave half the remaining cache lifetime for the refresh request.
function refreshDeadline(run: IdleRun): number {
  return run.touchedAt + run.delayMs + (run.ttlMs - run.delayMs) / 2;
}

function reasoningOf(thinkingLevel: ThinkingLevel) {
  return thinkingLevel === "off" ? undefined : thinkingLevel;
}

function wantsIdle(ctx: ExtensionContext, cfg: Idle): boolean {
  const used = ctx.getContextUsage()?.tokens ?? 0;

  return (cfg.warmMinutes > 0 || cfg.compact) && used >= cfg.minTokens;
}

function wantsColdCompaction(ctx: ExtensionContext, cfg: Idle, idleMs: number): boolean {
  const used = ctx.getContextUsage()?.tokens ?? 0;

  return cfg.compact && used >= cfg.minTokens && idleMs >= cfg.warmMinutes * 60_000;
}

function nextTurn(messages: AgentMessage[], from: number, end: number): number | undefined {
  for (let i = from; i < end; i++) {
    if (messages[i]?.role === "user") {
      return i;
    }
  }

  return undefined;
}

// Drop whole turns. Keep the latest turn, the summary request and the leading summaries.
function fitWindow(
  messages: AgentMessage[],
  limit: number,
): { messages: AgentMessage[]; dropped: number } | undefined {
  let head = 0;

  while (HEAD_ROLES.has(messages[head]?.role ?? "")) {
    head++;
  }

  let excess = messageTokens(messages) - limit;
  let start = head;

  while (excess > 0) {
    const next = nextTurn(messages, start + 1, messages.length - 1);

    if (next === undefined) {
      return undefined;
    }

    excess -= messageTokens(
      messages.slice(start, next).filter((message) => message.role !== "system"),
    );
    start = next;
  }

  // System messages may contain tool changes.
  const dropped = messages.slice(head, start);
  const toolChanges = dropped.filter((message) => message.role === "system");

  return {
    messages: [...messages.slice(0, head), ...toolChanges, ...messages.slice(start)],
    dropped: dropped.length - toolChanges.length,
  };
}

function entryIndex(entries: SessionEntry[], id: string | undefined): number {
  return entries.findIndex((entry) => entry.id === id);
}

function summaryStart(entries: SessionEntry[]): number {
  return Math.max(0, entryIndex(entries, getLatestCompactionEntry(entries)?.firstKeptEntryId));
}

// Pi skips context edits in its session projection. Those edits can move the cut point.
function compactionSpan(ctx: ExtensionContext, entries: SessionEntry[], model: Model<Api>) {
  const start = summaryStart(entries);
  const { keepRecentTokens } = piSettings(ctx).getCompactionSettings(model);
  const cut = findCutPoint(entries, start, entries.length, keepRecentTokens).firstKeptEntryIndex;
  const kept = entries[cut];

  return cut > start && kept ? { start, keptId: kept.id } : undefined;
}

function firstKept(entries: SessionEntry[], keptId: string, coveredId: string | undefined): string {
  if (coveredId === undefined) {
    return keptId;
  }

  const uncovered = entryIndex(entries, coveredId) + 1;

  return entryIndex(entries, keptId) > uncovered ? entries[uncovered]!.id : keptId;
}

function compactionTrigger(ctx: ExtensionContext, { cfg, model }: Settings): number | undefined {
  if (model.contextWindow <= 0) {
    return undefined;
  }

  const { enabled, reserveTokens } = piSettings(ctx).getCompactionSettings(model);
  const own = cfg.compactAt * model.contextWindow;
  const pis = model.contextWindow - reserveTokens;

  return enabled && pis > 0 ? Math.min(own, pis) : own;
}

function isLocal(model: Model<Api>): boolean {
  const host = URL.parse(model.baseUrl)?.hostname ?? "";

  return ["localhost", "0.0.0.0", "[::1]"].includes(host) || host.startsWith("127.");
}

function editsBefore(since: SessionEntry[]): boolean {
  const ids = new Set(since.map((entry) => entry.id));

  return since.some((entry) => entry.type === "context_edit" && !ids.has(entry.targetId));
}

function shortReason(text: string): string {
  return oneLine(/"message":\s*"([^"]+)"/.exec(text)?.[1] ?? text, MAX_REASON);
}

function forkNote(
  parts: (string | undefined)[],
  { usage, dropped }: Exclude<Forked, { failure: string }>,
): string {
  return [
    ...parts,
    dropped > 0 ? `${dropped} oldest messages left out` : undefined,
    `${cacheShare(usage)} cached`,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
}

function tellFork(ctx: ExtensionContext, { usage, dropped }: Exclude<Forked, { failure: string }>) {
  if (dropped > 0) {
    ctx.ui.notify(`Summary fork dropped the ${dropped} oldest messages to fit`, "warning");
  }

  ctx.ui.notify(`Summary fork read ${cacheShare(usage)} of its input from the cache`, "info");
}

// Pi omits the system prompt from the session.
function rebuiltContext(ctx: ExtensionContext): AgentMessage[] {
  return ctx.sessionManager
    .buildSessionProjection()
    .messages.map((message, i) =>
      i === 0 && message.role === "system" && !message.content
        ? { ...message, content: ctx.getSystemPrompt() }
        : message,
    );
}

// The fork includes history before the branch point.
function branchStart(entries: SessionEntry[]): string {
  const first = entries
    .flatMap((entry) => sessionEntryToContextMessages(entry))
    .find((message): message is UserMessage => message.role === "user");

  const start = first ? contentText(first.content, "").trim().slice(0, 200) : "";

  return start
    ? `The branch starts at the user message that begins "${start}". Summarize that message and what follows. The other branch shares the messages before it.`
    : "";
}

function cacheShare(usage: Usage): string {
  const input = usage.input + usage.cacheRead + usage.cacheWrite;

  return input === 0 ? "0%" : `${Math.round((usage.cacheRead / input) * 100)}%`;
}

function fileLists(fileOps: FileOperations): FileLists {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);

  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)).toSorted(),
    modifiedFiles: [...modified].toSorted(),
  };
}

function formatFileLists({ readFiles, modifiedFiles }: FileLists): string {
  const sections = [
    readFiles.length > 0 ? `<read-files>\n${readFiles.join("\n")}\n</read-files>` : "",
    modifiedFiles.length > 0
      ? `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`
      : "",
  ].filter(Boolean);

  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

// Pi skips file lists in extension summaries. These lists already use pi's format.
function asPiSummaries(entries: SessionEntry[]): SessionEntry[] {
  return entries.map((entry) =>
    entry.type === "branch_summary" && entry.fromHook && Value.Check(FileLists, entry.details)
      ? { ...entry, fromHook: false }
      : entry,
  );
}

function withPreviousFiles(fileOps: FileOperations, entries: SessionEntry[]): FileOperations {
  const details = getLatestCompactionEntry(entries)?.details;
  const read = new Set(fileOps.read);
  const edited = new Set(fileOps.edited);

  if (Value.Check(FileLists, details)) {
    details.readFiles.forEach((path) => read.add(path));
    details.modifiedFiles.forEach((path) => edited.add(path));
  }

  return { read, written: new Set(fileOps.written), edited };
}

function active(ctx: ExtensionContext): Settings | undefined {
  const cfg = loadOrReport(ctx, NAME, SUMMARY_FORK_KEY, SummaryFork);

  return cfg && ctx.model ? { cfg, model: ctx.model } : undefined;
}

function withFocus(prompt: string, focus: string | undefined): string {
  return focus ? `${prompt}\n\nAdditional focus: ${focus}` : prompt;
}

function treeSummary(summary: string, files: FileLists, usage: Usage | undefined) {
  return { summary: { summary, usage, details: files } };
}

async function piBranchSummary(
  event: SessionBeforeTreeEvent,
  ctx: ExtensionContext,
  model: Model<Api>,
  thinkingLevel: ThinkingLevel,
) {
  const { preparation, signal } = event;
  const settings = piSettings(ctx);

  // Pi's default summary would lose the file lists from earlier forks.
  const result = await generateBranchSummary(asPiSummaries(preparation.entriesToSummarize), {
    model,
    signal,
    customInstructions: preparation.customInstructions,
    replaceInstructions: preparation.replaceInstructions,
    reserveTokens: settings.getBranchSummarySettings().reserveTokens,
    thinkingLevel,
    retry: settings.getRetrySettings(),
    streamFn: (requestModel, context, options) =>
      ctx.modelRegistry.streamSimple(requestModel, context, options),
  });

  if (result.aborted) {
    return { cancel: true };
  }

  if (result.error !== undefined || result.summary === undefined) {
    ctx.ui.notify(result.error ?? "Branch summarization returned no summary", "error");

    return { cancel: true };
  }

  const files = { readFiles: result.readFiles ?? [], modifiedFiles: result.modifiedFiles ?? [] };

  return treeSummary(result.summary, files, result.usage);
}

async function send(
  ctx: ExtensionContext,
  model: Model<Api>,
  sending: Sending,
  signal: AbortSignal,
): Promise<AssistantMessage> {
  const settings = piSettings(ctx);
  const { thinkingLevel, maxTokens, retry, rewrite } = sending;

  // Forks skip before_provider_request. Only the recorded payload includes extension changes.
  const call = () =>
    ctx.modelRegistry
      .streamSimple(
        model,
        { messages: convertToLlm(sending.messages) },
        {
          signal,
          reasoning: reasoningOf(thinkingLevel),
          maxTokens,
          sessionId: ctx.sessionManager.getSessionId(),
          disableContinuation: true,
          transport: settings.getTransport(),
          thinkingBudgets: settings.getThinkingBudgets(),
          onPayload: (built) => (isJson(built) && isFields(built) ? rewrite(built) : undefined),
          maxRetries: retry ? undefined : 0,
        },
      )
      .result();

  return retry ? retryAssistantCall(call, settings.getRetrySettings(), signal) : call();
}

export default function compaction(pi: ExtensionAPI) {
  let request: Request | undefined;

  let failedThisRun = false;

  let failedReplyId: string | undefined;

  let idle: IdleRun | undefined;

  let refreshes = 0;

  let unprompted: "Idle" | "Cold-cache" | undefined;

  // Pi reports completion before the waiting prompt starts. Count the prompt as pending
  // until it starts or the grace period expires.
  let held: { until?: number } | undefined;

  let uncount: (() => void) | undefined;

  let early: EarlySummary | undefined;

  // Also blocks another attempt until the next compaction.
  let earlyLost: string | undefined;

  let pendingNote: string | undefined;

  let closed = false;

  let subagents: SubagentsService | undefined;

  function heldPrompts(): number {
    return held !== undefined && (held.until === undefined || Date.now() < held.until) ? 1 : 0;
  }

  // The context hook merges system messages and changes the cached prefix.
  // The context_with_system hook preserves message order.
  pi.on("context_with_system", (event, ctx) => {
    const messages = withoutUnboundThinking(
      event.messages,
      ctx.sessionManager.getBranch(),
      ctx.model,
    );

    request = ctx.model && {
      model: modelKey(ctx.model),
      leafId: ctx.sessionManager.getLeafId(),
      messages,
      thinkingLevel: pi.getThinkingLevel(),
    };

    return { messages };
  });

  pi.on("before_provider_request", (event) => {
    if (request && isJson(event.payload) && isFields(event.payload)) {
      request.payload = event.payload;
      request.sentAt = Date.now();
    }
  });

  pi.events.on(RECORDED_REQUEST, (data) => {
    Value.Assert(RecordedQuery, data);

    if (request?.payload !== undefined && request.sentAt !== undefined) {
      data.done({ model: request.model, leafId: request.leafId } satisfies Recorded);
    }
  });

  function sentRequest(ctx: ExtensionContext, model: Model<Api>): Sent | undefined {
    const { payload, sentAt } = request ?? {};

    if (
      !request ||
      payload === undefined ||
      sentAt === undefined ||
      request.model !== modelKey(model)
    ) {
      return undefined;
    }

    return messagesSince(ctx.sessionManager.getBranch(), request.leafId)
      ? { ...request, payload, sentAt }
      : undefined;
  }

  function forkInput(ctx: ExtensionContext, model: Model<Api>): ForkInput {
    const recorded = request?.model === modelKey(model) ? request : undefined;
    const since = recorded && messagesSince(ctx.sessionManager.getBranch(), recorded.leafId);

    if (!recorded || !since) {
      return { messages: rebuiltContext(ctx), thinkingLevel: pi.getThinkingLevel() };
    }

    const { thinkingLevel, payload } = recorded;

    return { messages: [...recorded.messages, ...since], thinkingLevel, payload };
  }

  // Idle refreshes do not count as session activity.
  function idleTime(branch: SessionEntry[]): number | undefined {
    const sentAt = request && messagesSince(branch, request.leafId) ? request.sentAt : undefined;
    const last = Math.max(lastReply(branch) ?? 0, sentAt ?? 0);

    return last > 0 ? Date.now() - last : undefined;
  }

  function expiredIdleMs(ctx: ExtensionContext, model: Model<Api>): number | undefined {
    const ttlMs = expiringCacheTtlMs(model);

    if (ttlMs === undefined) {
      return undefined;
    }

    const branch = ctx.sessionManager.getBranch();
    const idleMs = idleTime(branch);

    return idleMs !== undefined && cacheAge(branch, idleMs) > ttlMs ? idleMs : undefined;
  }

  function fitFork(ctx: ExtensionContext, { cfg, model }: Settings, prompt: string): FittedFork {
    const input = forkInput(ctx, model);
    const limit = model.contextWindow > 0 ? cfg.compactAt * model.contextWindow : Infinity;
    const ask = userMessage(`${prompt}\n\n${NO_TOOLS}`);

    return { input, fitted: fitWindow([...input.messages, ask], limit) };
  }

  async function fork(
    ctx: ExtensionContext,
    model: Model<Api>,
    { input, fitted }: FittedFork,
    signal: AbortSignal,
  ): Promise<Forked> {
    const expired = expiredIdleMs(ctx, model) !== undefined;

    if (!fitted) {
      return { failure: "the latest turn alone is too big to fork" };
    }

    const reply = await send(
      ctx,
      model,
      {
        messages: fitted.messages,
        thinkingLevel: input.thinkingLevel,
        retry: true,
        rewrite: (built) => forkPayload(input.payload, built, expired),
      },
      signal,
    );

    const summary = contentText(reply.content, "").trim();
    const failure = replyFailure(reply) ?? (summary ? undefined : "the fork returned no summary");

    if (failure !== undefined) {
      chargeSide(model, reply.usage);

      return { failure };
    }

    return { text: summary, usage: reply.usage, dropped: fitted.dropped };
  }

  async function forkSafely(
    ctx: ExtensionContext,
    model: Model<Api>,
    fit: FittedFork,
    signal: AbortSignal,
  ): Promise<Forked> {
    try {
      return await fork(ctx, model, fit, signal);
    } catch (error) {
      return { failure: errorMessage(error) };
    }
  }

  function chargeSide(model: Model<Api>, usage: Usage) {
    if (!closed) {
      recordUsage(pi, "summary_fork", model, usage);
    }
  }

  function afterRedraw(action: () => void) {
    setTimeout(() => {
      if (!closed) {
        action();
      }
    }, REDRAW_MS).unref();
  }

  function dropEarly(reason: string) {
    const run = early;

    if (!run) {
      return;
    }

    early = undefined;
    earlyLost = `Precompute discarded: ${reason}`;
    run.controller.abort();

    if (run.usage) {
      chargeSide(run.model, run.usage);
    }
  }

  function settleEarly(ctx: ExtensionContext, run: EarlySummary, forked: Forked) {
    if ("failure" in forked) {
      if (early === run) {
        early = undefined;
        earlyLost = `Precompute failed: ${shortReason(forked.failure)}`;
        ctx.ui.notify(earlyLost, "warning");
      }

      return;
    }

    if (early === run) {
      run.usage = forked.usage;
    } else {
      chargeSide(run.model, forked.usage);
    }
  }

  function startEarly(ctx: ExtensionContext, settings: Settings) {
    const { model } = settings;
    const coveredId = ctx.sessionManager.getLeafId();

    if (coveredId === null) {
      return;
    }

    const controller = new AbortController();
    const fit = fitFork(ctx, settings, SUMMARIZATION_PROMPT);
    const forked = forkSafely(ctx, model, fit, controller.signal);
    const run: EarlySummary = { model, coveredId, controller, forked };

    early = run;
    ctx.ui.notify("Precomputing compaction…", "info");
    void forked.then((result) => settleEarly(ctx, run, result));
  }

  function earlyDue({ cfg, model }: Settings, used: number, trigger: number): boolean {
    const lead = Math.min(EARLY_TOKENS, EARLY_WINDOW_SHARE * model.contextWindow);

    return cfg.precompute && !early && !earlyLost && used >= trigger - lead && !isLocal(model);
  }

  function earlyTail(
    ctx: ExtensionContext,
    settings: Settings,
    run: EarlySummary,
  ): { tail: number } | { stale: string } {
    const since = entriesSince(ctx.sessionManager.getBranch(), run.coveredId);
    const trigger = compactionTrigger(ctx, settings);

    if (modelKey(run.model) !== modelKey(settings.model)) {
      return { stale: "model changed" };
    }

    if (!since || trigger === undefined) {
      return { stale: "branch changed" };
    }

    if (editsBefore(since)) {
      return { stale: "earlier messages changed" };
    }

    const tail = messageTokens(since.flatMap((entry) => sessionEntryToContextMessages(entry)));

    return tail > MAX_EARLY_TAIL_SHARE * trigger ? { stale: "too much new work since" } : { tail };
  }

  async function takeEarly(
    ctx: ExtensionContext,
    settings: Settings,
    signal: AbortSignal,
  ): Promise<Written | undefined> {
    const run = early;

    if (!run) {
      return undefined;
    }

    const checked = earlyTail(ctx, settings, run);

    if ("stale" in checked) {
      dropEarly(checked.stale);

      return undefined;
    }

    // Only an abort rejects.
    const forked = await awaitAbort(run.forked, signal).catch(() => undefined);

    if (!forked || "failure" in forked || early !== run) {
      return undefined;
    }

    early = undefined;

    const kept = checked.tail > 0 ? `kept ${formatTokens(checked.tail)} newer tokens` : undefined;
    const note = forkNote(["Precomputed", kept], forked);

    return { text: forked.text, usage: forked.usage, note, coveredId: run.coveredId };
  }

  async function writeSummary(
    ctx: ExtensionContext,
    settings: Settings,
    focus: string | undefined,
    signal: AbortSignal,
  ): Promise<Written> {
    if (focus) {
      dropEarly("custom instructions");
    }

    const ready = await takeEarly(ctx, settings, signal);

    if (ready) {
      return ready;
    }

    if (signal.aborted) {
      return { failure: "aborted" };
    }

    const fit = fitFork(ctx, settings, withFocus(SUMMARIZATION_PROMPT, focus));
    const forked = await forkSafely(ctx, settings.model, fit, signal);

    if ("failure" in forked) {
      return forked;
    }

    return { text: forked.text, usage: forked.usage, note: forkNote([earlyLost], forked) };
  }

  function finishSummary(
    ctx: ExtensionContext,
    { text, usage }: Exclude<Written, { failure: string }>,
    fileOps: FileOperations,
    entries: SessionEntry[],
    keptId: string,
  ) {
    const files = fileLists(withPreviousFiles(fileOps, entries));
    const cut = entryIndex(entries, keptId);

    if (cut < 0) {
      throw new Error(`The first kept entry ${keptId} is not on the session branch`);
    }

    const dropped = entries.slice(summaryStart(entries), cut);
    const skills = loadedSkills(dropped, getLatestCompactionEntry(entries), ctx.cwd);

    const state = formatActiveState(ctx.sessionManager, subagents, skills, (message) =>
      afterRedraw(() => ctx.ui.notify(message, "warning")),
    );

    return {
      summary: `${text}${formatFileLists(files)}${state}`,
      usage,
      details: { ...files, skills },
    };
  }

  const answerWarm: AskWarm = async (ctx, prompt, signal) => {
    const settings = active(ctx);

    if (!settings || !cacheWarm(ctx, settings.model)) {
      return undefined;
    }

    const { model } = settings;
    const fit = fitFork(ctx, settings, prompt);

    // Dropping turns misses the cache.
    if (fit.fitted?.dropped !== 0) {
      return undefined;
    }

    const sentAt = Date.now();
    const forked = await forkSafely(ctx, model, fit, signal);

    if ("failure" in forked || closed) {
      return forked;
    }

    if (missedCache(forked.usage)) {
      chargeSide(model, forked.usage);

      return forked;
    }

    pi.appendEntry<CacheRefresh>(CACHE_REFRESH, { model: modelKey(model), usage: forked.usage });

    if (idle) {
      idle.touchedAt = sentAt;
      schedule(ctx, idle);
    }

    return forked;
  };

  function cacheWarm(ctx: ExtensionContext, model: Model<Api>): boolean {
    const caches = model.provider === "openai-codex" || expiringCacheTtlMs(model) !== undefined;

    return (
      caches && sentRequest(ctx, model) !== undefined && expiredIdleMs(ctx, model) === undefined
    );
  }

  pi.events.on(WARM_REQUEST, (data) => {
    Value.Assert(RecordedQuery, data);
    data.done(answerWarm);
  });

  async function onTree(event: SessionBeforeTreeEvent, ctx: ExtensionContext) {
    const { preparation, signal } = event;
    const { entriesToSummarize, customInstructions } = preparation;
    const settings = active(ctx);

    if (!settings || !preparation.userWantsSummary || entriesToSummarize.length === 0) {
      return;
    }

    const { model } = settings;

    const instructions =
      customInstructions && preparation.replaceInstructions
        ? customInstructions
        : withFocus(BRANCH_SUMMARY_PROMPT, customInstructions);

    const start = branchStart(entriesToSummarize);
    const prompt = start ? `${instructions}\n\n${start}` : instructions;
    const forked = await forkSafely(ctx, model, fitFork(ctx, settings, prompt), signal);

    if (signal.aborted) {
      return { cancel: true };
    }

    if ("failure" in forked) {
      ctx.ui.notify(
        `Branch summary fork failed: ${forked.failure}. Using pi's summarizer.`,
        "warning",
      );

      return piBranchSummary(event, ctx, model, pi.getThinkingLevel());
    }

    tellFork(ctx, forked);

    const files = fileLists(prepareBranchEntries(asPiSummaries(entriesToSummarize)).fileOps);

    return treeSummary(
      `${BRANCH_SUMMARY_PREAMBLE}${forked.text}${formatFileLists(files)}`,
      files,
      forked.usage,
    );
  }

  // Pi checks its threshold after the turn and after agent_end.
  function forkJustFailed({ reason, branchEntries }: SessionBeforeCompactEvent): boolean {
    return (
      reason === "threshold" &&
      failedReplyId !== undefined &&
      lastReplyEntry(branchEntries)?.id === failedReplyId
    );
  }

  async function onCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
    const { preparation, signal } = event;
    const settings = active(ctx);

    if (!settings || forkJustFailed(event)) {
      return;
    }

    const result = await writeSummary(ctx, settings, event.customInstructions, signal);

    if (signal.aborted) {
      return { cancel: true };
    }

    // Do not resend the whole session for an automatic compaction.
    if ("failure" in result && unprompted) {
      ctx.ui.notify(
        `${unprompted} compaction fork failed: ${result.failure}. The session isn't compacted.`,
        "warning",
      );

      return { cancel: true };
    }

    if ("failure" in result) {
      ctx.ui.notify(`Compaction fork failed: ${result.failure}. Using pi's summarizer.`, "warning");

      return;
    }

    const { fileOps, tokensBefore } = preparation;
    const entries = event.branchEntries;
    const firstKeptEntryId = firstKept(entries, preparation.firstKeptEntryId, result.coveredId);
    const summary = finishSummary(ctx, result, fileOps, entries, firstKeptEntryId);

    pendingNote = result.note;

    return { compaction: { ...summary, firstKeptEntryId, tokensBefore } };
  }

  async function onTurnEnd(event: TurnEndEvent, ctx: ExtensionContext) {
    const settings = active(ctx);
    const trigger = settings && compactionTrigger(ctx, settings);

    if (!settings || trigger === undefined) {
      return;
    }

    const used = ctx.getContextUsage()?.tokens ?? 0;

    if (used >= trigger) {
      return failedThisRun ? undefined : compactTurn(event, ctx, settings);
    }

    if (event.outcome === "completed" && earlyDue(settings, used, trigger)) {
      startEarly(ctx, settings);
    }
  }

  async function compactTurn(event: TurnEndEvent, ctx: ExtensionContext, settings: Settings) {
    const entries = ctx.sessionManager.getBranch();
    const span = compactionSpan(ctx, entries, settings.model);

    if (!span) {
      return;
    }

    const signal = ctx.signal ?? new AbortController().signal;

    const waiting = early !== undefined && early.usage === undefined;

    ctx.ui.setWorkingMessage(waiting ? "Finishing compaction…" : "Compacting context...");

    try {
      const result = await writeSummary(ctx, settings, undefined, signal);

      if ("failure" in result) {
        if (signal.aborted) {
          return;
        }

        failedThisRun = true;
        failedReplyId = event.messageEntryId;
        ctx.ui.notify(
          `Compaction fork failed: ${result.failure}. Pi compacts at its own threshold.`,
          "warning",
        );

        return;
      }

      const firstKeptEntryId = firstKept(entries, span.keptId, result.coveredId);
      const cut = entryIndex(entries, firstKeptEntryId);
      const { fileOps } = prepareBranchEntries(asPiSummaries(entries.slice(span.start, cut)));
      const summary = finishSummary(ctx, result, fileOps, entries, firstKeptEntryId);

      earlyLost = undefined;

      // Pi replaces earlier handlers' entries rather than merging them.
      return {
        entries: [
          ...event.entries,
          { type: "compaction" as const, ...summary, firstKeptEntryId },
          { type: "custom" as const, customType: NOTE, data: { text: result.note } satisfies Note },
        ],
      };
    } finally {
      ctx.ui.setWorkingMessage();
    }
  }

  function disarm() {
    if (!idle) {
      return;
    }

    clearTimeout(idle.timer);
    idle.controller.abort();
    idle = undefined;
  }

  function schedule(ctx: ExtensionContext, run: IdleRun) {
    const wait = Math.max(0, run.touchedAt + run.delayMs - Date.now());

    clearTimeout(run.timer);
    run.timer = setTimeout(() => void onIdleTimer(ctx, run), wait);
    run.timer.unref();
  }

  function arm(ctx: ExtensionContext) {
    disarm();

    const settings = active(ctx);
    const times = settings && refreshTimes(settings.model);
    const sent = settings && times && sentRequest(ctx, settings.model);

    if (!settings || !times || !sent || !wantsIdle(ctx, settings.cfg.idle)) {
      return;
    }

    idle = {
      ...times,
      idleSince: Date.now(),
      controller: new AbortController(),
      touchedAt: sent.sentAt,
    };

    schedule(ctx, idle);
  }

  async function refresh(ctx: ExtensionContext, run: IdleRun, model: Model<Api>, sent: Sent) {
    const { messages, thinkingLevel, payload } = sent;
    const sentAt = Date.now();

    const reply = await send(
      ctx,
      model,
      {
        messages,
        thinkingLevel,
        maxTokens: 1,
        retry: false,
        rewrite: (built) => mergeFields(payload, built),
      },
      run.controller.signal,
    );

    if (idle !== run) {
      return;
    }

    if (reply.stopReason !== "error" && reply.stopReason !== "aborted") {
      pi.appendEntry<CacheRefresh>(CACHE_REFRESH, { model: sent.model, usage: reply.usage });
    }

    const failure = refreshFailure(reply);

    if (failure !== undefined) {
      disarm();
      ctx.ui.notify(`Idle cache refresh stopped: ${failure}`, "warning");

      return;
    }

    run.touchedAt = sentAt;
    refreshes++;
    schedule(ctx, run);
  }

  function compactUnprompted(
    ctx: ExtensionContext,
    kind: NonNullable<typeof unprompted>,
    notice: string,
  ): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();

    unprompted = kind;

    ctx.compact({
      onComplete: () => {
        unprompted = undefined;
        ctx.ui.notify(`${notice} Turn this off with \`summaryFork.idle.compact\`.`, "info");
        resolve();
      },
      // Pi reports the error.
      onError: () => {
        unprompted = undefined;
        resolve();
      },
    });

    return promise;
  }

  // Sleep or shutdown can prevent the idle timer from running. Check expiry before the next prompt.
  async function onInput(_event: InputEvent, ctx: ExtensionContext) {
    const idleMs = ctx.model && ctx.isIdle() ? expiredIdleMs(ctx, ctx.model) : undefined;
    const settings = idleMs === undefined ? undefined : active(ctx);

    if (idleMs === undefined || !settings || !wantsColdCompaction(ctx, settings.cfg.idle, idleMs)) {
      return;
    }

    disarm();

    const hold: NonNullable<typeof held> = {};

    held = hold;

    try {
      await compactUnprompted(
        ctx,
        "Cold-cache",
        `Compacted before this prompt, because the prompt cache expired during ${Math.round(idleMs / 60_000)} idle minutes.`,
      );
    } finally {
      hold.until = Date.now() + RUN_START_GRACE_MS;
    }
  }

  async function idleStep(ctx: ExtensionContext, run: IdleRun) {
    const waiting = ctx.isIdle() && !ctx.hasPendingMessages();
    const settings = waiting ? active(ctx) : undefined;
    const sent = settings && sentRequest(ctx, settings.model);

    if (!settings || !sent || Date.now() > refreshDeadline(run)) {
      disarm();

      return;
    }

    const { model, cfg } = settings;
    const warm = Date.now() - run.idleSince < cfg.idle.warmMinutes * 60_000;

    if (warm && isCacheWarmingReplayable(model, { reasoning: reasoningOf(sent.thinkingLevel) })) {
      await refresh(ctx, run, model, sent);

      return;
    }

    disarm();

    if (cfg.idle.compact) {
      void compactUnprompted(ctx, "Idle", "Compacted while idle, before the prompt cache expired.");
    }
  }

  async function onIdleTimer(ctx: ExtensionContext, run: IdleRun) {
    if (idle !== run) {
      return;
    }

    try {
      await idleStep(ctx, run);
    } catch (error) {
      // The session may have closed before the timer finished.
      if (idle === run) {
        disarm();
        ctx.ui.notify(`Idle cache refresh stopped: ${errorMessage(error)}`, "warning");
      }
    }
  }

  function onContextReplaced(ctx: ExtensionContext, reason: string) {
    disarm();
    dropEarly(reason);

    const lost = earlyLost;

    earlyLost = undefined;

    if (lost?.endsWith(reason)) {
      afterRedraw(() => ctx.ui.notify(lost, "info"));
    }
  }

  function onCompacted(event: SessionCompactEvent) {
    const text = event.fromExtension ? pendingNote : undefined;

    disarm();
    dropEarly("already compacted");
    earlyLost = undefined;
    pendingNote = undefined;

    if (text !== undefined) {
      afterRedraw(() => pi.appendEntry<Note>(NOTE, { text }));
    }
  }

  pi.registerEntryRenderer(NOTE, (entry, _options, theme) =>
    Value.Check(Note, entry.data) ? new Text(theme.fg("dim", entry.data.text), 1, 0) : undefined,
  );

  pi.on("session_start", (_event, ctx) => {
    uncount ??= countPendingPrompts(heldPrompts);
    // Child sessions replace the shared subagent service.
    subagents = ctx.mode === "tui" ? getSubagentsService() : undefined;
  });
  pi.on("input", onInput);
  pi.on("turn_end", onTurnEnd);
  pi.on("agent_start", (_event, ctx) => {
    const count = refreshes;

    held = undefined;

    refreshes = 0;
    disarm();

    if (count > 0) {
      ctx.ui.notify(
        `Refreshed the prompt cache ${count === 1 ? "once" : `${count} times`} while idle`,
        "info",
      );
    }
  });
  pi.on("agent_end", () => {
    failedThisRun = false;
  });
  pi.on("agent_settled", (_event, ctx) => {
    arm(ctx);
  });
  pi.on("model_select", (_event, ctx) => onContextReplaced(ctx, "model changed"));
  pi.on("session_tree", (_event, ctx) => onContextReplaced(ctx, "branch changed"));
  pi.on("session_compact", onCompacted);

  pi.on("session_shutdown", () => {
    disarm();
    dropEarly("session ended");
    closed = true;
    held = undefined;
    uncount?.();
    uncount = undefined;
  });
  pi.on("session_before_tree", onTree);
  pi.on("session_before_compact", onCompact);
}
