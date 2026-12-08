import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Type, type StaticDecode } from "typebox";
import { Value } from "typebox/value";

import { readClaudeAuthStatus, type ClaudeAuthStatus } from "../../lib/accounts/index.ts";
import {
  writePrivateFile,
  awaitAbort,
  cached,
  cachedOutcome,
  errorMessage,
} from "../../lib/core/index.ts";
import { isUuid } from "../fields.ts";
import { billingFilePath, fileStamp } from "../files.ts";
import { validateCliChecksum } from "../signer/index.ts";
import { attributionFields } from "./attribution-fields.ts";
import { readProbeFlags, type ProbeFlags } from "./flags.ts";
import { discoverCliProfile, type CliProfile } from "./profile.ts";
import { discoverTurnProfile } from "./turn-profile.ts";
import { readTurnFormat, type TurnFormat } from "./turns.ts";

const Text = Type.String();

const Count = Type.Integer({ minimum: 0 });

const Bytes = Type.Codec(Type.String())
  .Decode((text): Buffer => Buffer.from(text, "base64"))
  .Encode((bytes) => bytes.toString("base64"));

const LauncherStamp = Type.Object({ path: Text, target: Text, stamp: Text });

// Save only binary-derived fields. Never add account, device, or session IDs.
const Source = Type.Object({
  launchers: Type.Array(LauncherStamp),
  executable: Text,
  executableStamp: Text,
  version: Text,
  signer: Type.Object({
    seed: Type.Codec(Type.String({ pattern: "^\\d+$" }))
      .Decode(BigInt)
      .Encode(String),
    bodyMarker: Bytes,
    modelMarker: Bytes,
    omissions: Type.Immutable(
      Type.Array(
        Type.Object({
          kind: Type.Union([Type.Literal("array"), Type.Literal("string"), Type.Literal("number")]),
          marker: Bytes,
        }),
      ),
    ),
    placeholder: Bytes,
    window: Count,
    checksumOffset: Count,
    checksumDigits: Count,
  }),
  piPrompt: Text,
  runtimePath: Text,
  runtimeStamp: Text,
  profilePath: Text,
  prefix: Text,
  salt: Text,
  indices: Type.Array(Count),
  padding: Text,
  algorithm: Text,
  digestLength: Count,
  origin: Text,
});

export type LauncherStamp = StaticDecode<typeof LauncherStamp>;

export type SourceIdentity = StaticDecode<typeof Source>;

export interface ClaudeIdentity extends SourceIdentity {
  profile: CliProfile;
  subscriptionType: string;
  organizationId: string;
  /**
   * Probes the CLI's second request of a prompt on first use, then reuses the result. A failed
   * probe keeps failing without a rerun until the flags change or pi reloads.
   */
  readTurns: (signal?: AbortSignal) => Promise<TurnFormat>;
}

const BillingStatus = Type.Object({
  loggedIn: Type.Literal(true),
  authMethod: Type.Literal("claude.ai"),
  apiProvider: Type.Literal("firstParty"),
  subscriptionType: Type.String({ minLength: 1 }),
  email: Type.String({ minLength: 1 }),
  orgId: Type.String({ minLength: 1 }),
});

async function readSubscription(launcher: string) {
  let status: ClaudeAuthStatus;

  try {
    status = await readClaudeAuthStatus(launcher);
  } catch (cause) {
    // Every billing error ends the same way, so the user knows pi sent nothing.
    throw new Error(`${errorMessage(cause).trimEnd()}. Request blocked.`, { cause });
  }

  if (!Value.Check(BillingStatus, status)) {
    throw new Error("Claude CLI OAuth plan is unavailable. Request blocked.");
  }

  return {
    subscriptionType: status.subscriptionType,
    organizationId: status.orgId,
    accountKey: createHash("sha256").update(status.email).digest("hex"),
  };
}

const ProbeBody = Type.Object({
  system: Type.Array(Type.Object({ type: Type.Literal("text"), text: Text }), { minItems: 1 }),
  messages: Type.Array(
    Type.Object({
      role: Text,
      content: Type.Union([
        Text,
        Type.Array(Type.Object({ type: Text, text: Type.Optional(Text) })),
      ]),
    }),
  ),
});

export type Fingerprint = Pick<
  SourceIdentity,
  "salt" | "indices" | "padding" | "algorithm" | "digestLength"
>;

export type ScannedIdentity = Fingerprint &
  Pick<SourceIdentity, "prefix" | "profilePath" | "origin" | "piPrompt">;

export function probeAttribution(serialized: string, prompt: string): string {
  const body: unknown = JSON.parse(serialized);

  if (!Value.Check(ProbeBody, body)) {
    throw new Error("Claude CLI fingerprint probe format changed. Request blocked.");
  }

  if (!JSON.stringify(body.messages).includes(prompt)) {
    throw new Error("Claude CLI did not send the supplied fingerprint probe. Request blocked.");
  }

  return body.system[0]!.text;
}

/** The cc_version suffix for a conversation whose first prompt is `text`. */
export function requestFingerprint(
  text: string,
  identity: Fingerprint & Pick<SourceIdentity, "version">,
): string {
  const sample = identity.indices.map((index) => text[index] || identity.padding).join("");

  return createHash(identity.algorithm)
    .update(`${identity.salt}${sample}${identity.version}`)
    .digest("hex")
    .slice(0, identity.digestLength);
}

/** cc_version for a conversation whose first prompt is `prompt`. */
export function cliVersion(prompt: string, identity: SourceIdentity): string {
  return `${identity.version}.${requestFingerprint(prompt, identity)}`;
}

const sources = new Map<string, Promise<SourceIdentity>>();

const SavedSource = Type.Object({ code: Text, source: Source });

const savedPath = () => billingFilePath("source-identity.json");

// Edits to the scanning code invalidate saved sources.
function scanHash(): string {
  const hash = createHash("sha256");

  for (const file of [
    "./identity.ts",
    "./scan.ts",
    "./attribution-fields.ts",
    "./fingerprint.ts",
    "./attribution.ts",
    "./request-identity.ts",
    "./compiled.ts",
    "../files.ts",
    "../signer/index.ts",
    "../signer/constants.ts",
    "../signer/arm64.ts",
    "../signer/x64.ts",
    "../../lib/binary/javascript/index.ts",
    "../../lib/binary/javascript/query.ts",
    "../../lib/binary/javascript/parser.ts",
    "../../lib/binary/bun-modules.ts",
    "../../lib/binary/segments.ts",
    "../../lib/binary/macho.ts",
    "../../lib/binary/elf.ts",
    "../../lib/binary/arm64.ts",
    "../../lib/binary/x64.ts",
  ]) {
    hash.update(readFileSync(new URL(file, import.meta.url)));
  }

  hash.update(readFileSync(new URL(import.meta.resolve("acorn"))));
  const decoder = new URL(import.meta.resolve("iced-x86"));
  hash.update(readFileSync(decoder));
  hash.update(readFileSync(new URL("./iced_x86_bg.wasm", decoder)));

  return hash.digest("hex");
}

function readSavedSource(launcher: string, version: string): SourceIdentity | undefined {
  try {
    const { code, source } = Value.Decode(
      SavedSource,
      JSON.parse(readFileSync(savedPath(), "utf8")),
    );

    assertCliUnchanged(source);

    if (
      code !== scanHash() ||
      source.version !== version ||
      source.launchers[0]?.path !== resolve(launcher)
    ) {
      return undefined;
    }

    return source;
  } catch {
    return undefined;
  }
}

function saveSource(source: SourceIdentity): void {
  const path = savedPath();

  try {
    writePrivateFile(path, JSON.stringify(Value.Encode(SavedSource, { code: scanHash(), source })));
  } catch (cause) {
    throw new Error(
      `Couldn't save the Claude CLI identity to ${path}. ${errorMessage(cause)}. Request blocked.`,
      { cause },
    );
  }
}

const subscriptions = new Map<string, ReturnType<typeof readSubscription>>();

const profiles = new Map<string, Promise<CliProfile>>();

const turnFormats = new Map<string, Promise<TurnFormat>>();

function verifyProfile(identity: SourceIdentity, profile: CliProfile): void {
  const { device_id: device, account_uuid: account, session_id: session } = profile.metadataUserId;

  if (!device || !account || !session || !profile.attributionText.startsWith(identity.prefix)) {
    throw new Error("Claude CLI OAuth profile identity is incomplete. Request blocked.");
  }

  if (!validateCliChecksum(profile.rawBody, identity.signer)) {
    throw new Error("Claude CLI signer doesn't match its captured request. Request blocked.");
  }

  verifyFingerprint(identity, profile);
  verifyTraceFields(identity, profile);
}

function verifyFingerprint(identity: SourceIdentity, profile: CliProfile): void {
  const attribution = probeAttribution(profile.rawBody, profile.probePrompt);

  // The CLI hashes the prompt before adding system reminders, so hash the probe prompt itself.
  const expected = cliVersion(profile.probePrompt, identity);

  if (attributionFields(attribution, identity.prefix).get("cc_version") !== expected) {
    throw new Error("Claude CLI fingerprint doesn't match its captured request. Request blocked.");
  }
}

function verifyTraceFields(identity: SourceIdentity, profile: CliProfile): void {
  const fields = attributionFields(profile.attributionText, identity.prefix);
  const prompt = fields.get("cc_prompt_id");
  const values = Object.values(profile.headers);
  const session = profile.metadataUserId.session_id;

  const request = values.filter((value) => isUuid(value) && value !== prompt && value !== session);

  if (
    prompt === undefined ||
    !values.includes(prompt) ||
    session === undefined ||
    !values.includes(session) ||
    request.length === 0
  ) {
    throw new Error("Claude CLI request ID headers changed. Request blocked.");
  }

  for (const name of ["cc_prompt_index", "cc_turn_index"]) {
    const value = fields.get(name);

    if (value === undefined || !/^\d+$/.test(value)) {
      throw new Error("Claude CLI attribution counters changed. Request blocked.");
    }
  }
}

async function captureProfile(
  launcher: string,
  model: string,
  source: SourceIdentity,
  flags: ProbeFlags,
): Promise<CliProfile> {
  const captured = await discoverCliProfile(launcher, model, flags.env);

  verifyProfile(source, captured);
  saveSource(source);

  return captured;
}

export async function readClaudeIdentity(
  launcher: string,
  version: string,
  model: string,
  signal?: AbortSignal,
  validateSubscription?: (subscriptionType: string) => void,
): Promise<ClaudeIdentity> {
  const sourceKey = `${launcher}:${version}`;

  const { accountKey, ...subscription } = await awaitAbort(
    cached(subscriptions, sourceKey, () => readSubscription(launcher)),
    signal,
  );

  validateSubscription?.(subscription.subscriptionType);

  // Scanning a compiled CLI runs it with the stored OAuth login, so check the subscription first.
  const source = await awaitAbort(
    cached(
      sources,
      sourceKey,
      async () =>
        readSavedSource(launcher, version) ??
        // Imported here so acorn loads only when no saved scan matches.
        (await import("./scan.ts")).sourceIdentity(launcher, version, model),
    ),
    signal,
  );

  assertCliUnchanged(source);

  // A change to the flags behind the probe environment captures the profiles again.
  const flags = readProbeFlags();
  const profileKey = `${source.executableStamp}:${subscription.organizationId}:${accountKey}:${model}:${flags.key}`;

  const profile = await awaitAbort(
    cached(profiles, profileKey, () => captureProfile(launcher, model, source, flags)),
    signal,
  );

  assertCliUnchanged(source);

  const readTurns = (turnSignal?: AbortSignal) =>
    awaitAbort(
      cachedOutcome(turnFormats, profileKey, () =>
        captureTurns(launcher, model, source, profile, flags),
      ),
      turnSignal,
    );

  return { ...source, profile, ...subscription, readTurns };
}

async function captureTurns(
  launcher: string,
  model: string,
  source: SourceIdentity,
  profile: CliProfile,
  flags: ProbeFlags,
): Promise<TurnFormat> {
  const capture = await discoverTurnProfile(launcher, model, flags.env);

  assertCliUnchanged(source);

  return readTurnFormat(capture, {
    signer: source.signer,
    prefix: source.prefix,
    profile,
    // The CLI hashes the prompt before adding system reminders, as in verifyFingerprint.
    version: (prompt) => cliVersion(prompt, source),
  });
}

export function assertCliUnchanged(identity: SourceIdentity): void {
  if (
    identity.launchers.some(
      ({ path, target, stamp }) => realpathSync(path) !== target || fileStamp(target) !== stamp,
    ) ||
    fileStamp(identity.executable) !== identity.executableStamp ||
    process.execPath !== identity.runtimePath ||
    fileStamp(identity.runtimePath) !== identity.runtimeStamp
  ) {
    throw new Error(
      "Claude CLI or pi runtime changed during this session. Reload pi before sending Anthropic OAuth requests.",
    );
  }
}
