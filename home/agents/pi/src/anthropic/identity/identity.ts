import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Type, type StaticDecode } from "typebox";
import { Value } from "typebox/value";

import {
  CLAUDE_PROFILE_URL,
  readClaudeProfile,
  type ClaudeProfile,
} from "../../lib/accounts/index.ts";
import {
  writePrivateFile,
  awaitAbort,
  cached,
  cachedOutcome,
  errorMessage,
} from "../../lib/core/index.ts";
import { betaList, isUuid } from "../fields.ts";
import { billingFilePath, fileStamp } from "../files.ts";
import { validateCliChecksum } from "../signer/index.ts";
import { attributionFields } from "./attribution-fields.ts";
import { needsSavedFeatures, readProbeFlags } from "./flags.ts";
import { claudeHome, type ClaudeHome } from "./home.ts";
import { interactiveAttribution, withInteractiveBetas } from "./interactive.ts";
import { discoverCliProfile, type CliProfile } from "./profile.ts";
import { discoverTurnProfile } from "./turn-profile.ts";
import { readTurnFormat, type TurnFormat } from "./turns.ts";

const Text = Type.String();

const Count = Type.Integer({ minimum: 0 });

const Bytes = Type.Codec(Type.String())
  .Decode((text): Buffer => Buffer.from(text, "base64"))
  .Encode((bytes) => bytes.toString("base64"));

// Never persist account, device or session IDs.
const Source = Type.Object({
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
  entrypoint: Text,
  turnOrigin: Text,
  entrypointField: Text,
  turnOriginField: Text,
  interactiveBetas: Type.Array(
    Type.Object({
      beta: Text,
      anchor: Text,
      placement: Type.Union([Type.Literal("before"), Type.Literal("after")]),
    }),
  ),
  userAgentPrefix: Text,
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

export type SourceIdentity = StaticDecode<typeof Source>;

export interface ClaudeIdentity extends SourceIdentity {
  profile: CliProfile;
  subscriptionType: string;
  organizationId: string;
  // Cache probe failures until the flags change or pi reloads.
  readTurns: (signal?: AbortSignal) => Promise<TurnFormat>;
}

type BillingAccount = ClaudeProfile & { readonly subscriptionType: string };

async function readAccount(token: string, signal?: AbortSignal): Promise<BillingAccount> {
  let account: ClaudeProfile;

  try {
    account = await readClaudeProfile(token, signal);
  } catch (cause) {
    signal?.throwIfAborted();

    throw new Error(
      `Pi couldn't read its Claude OAuth plan: ${errorMessage(cause)}. Request blocked.`,
      {
        cause,
      },
    );
  }

  const { subscriptionType } = account;

  if (subscriptionType === undefined) {
    throw new Error(
      `Pi's Claude OAuth account has an unknown plan (${account.organizationType ?? "none"}). Request blocked.`,
    );
  }

  return { ...account, subscriptionType };
}

const ProbeBody = Type.Object({
  system: Type.Array(Type.Object({ type: Type.Literal("text"), text: Text }), { minItems: 2 }),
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
  Pick<
    SourceIdentity,
    | "prefix"
    | "profilePath"
    | "origin"
    | "piPrompt"
    | "entrypoint"
    | "turnOrigin"
    | "entrypointField"
    | "turnOriginField"
    | "interactiveBetas"
    | "userAgentPrefix"
  >;

export interface ProbeIdentity {
  readonly attribution: string;
  readonly prompt: string;
}

export function probeIdentity(serialized: string, prompt: string): ProbeIdentity {
  const body: unknown = JSON.parse(serialized);

  if (!Value.Check(ProbeBody, body)) {
    throw new Error("Claude CLI fingerprint probe format changed. Request blocked.");
  }

  if (!JSON.stringify(body.messages).includes(prompt)) {
    throw new Error("Claude CLI did not send the supplied fingerprint probe. Request blocked.");
  }

  return { attribution: body.system[0]!.text, prompt: body.system[1]!.text };
}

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

export function cliVersion(prompt: string, identity: SourceIdentity): string {
  return `${identity.version}.${requestFingerprint(prompt, identity)}`;
}

const sources = new Map<string, Promise<SourceIdentity>>();

const SavedSource = Type.Object({ code: Text, source: Source });

const savedPath = () => billingFilePath("source-identity.json");

function scanHash(): string {
  const hash = createHash("sha256");

  for (const file of [
    "./identity.ts",
    "./scan.ts",
    "./attribution-fields.ts",
    "./interactive.ts",
    "./compiled.ts",
    "../files.ts",
    "../signer/index.ts",
    "../signer/constants.ts",
    "../signer/arm64.ts",
    "../signer/x64.ts",
    "../../lib/binary/bun-modules.ts",
    "../../lib/binary/segments.ts",
    "../../lib/binary/macho.ts",
    "../../lib/binary/elf.ts",
    "../../lib/binary/arm64.ts",
    "../../lib/binary/x64.ts",
  ]) {
    hash.update(readFileSync(new URL(file, import.meta.url)));
  }

  const decoder = new URL(import.meta.resolve("iced-x86"));
  hash.update(readFileSync(decoder));
  hash.update(readFileSync(new URL("./iced_x86_bg.wasm", decoder)));

  return hash.digest("hex");
}

function readSavedSource(executable: string, version: string): SourceIdentity | undefined {
  try {
    const { code, source } = Value.Decode(
      SavedSource,
      JSON.parse(readFileSync(savedPath(), "utf8")),
    );

    assertCliUnchanged(source);

    if (
      code !== scanHash() ||
      source.version !== version ||
      source.executable !== resolve(executable)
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

const profiles = new Map<string, Promise<CliProfile>>();

const turnFormats = new Map<string, Promise<TurnFormat>>();

function verifyProfile(identity: SourceIdentity, profile: CliProfile): void {
  const { device_id: device, account_uuid: account, session_id: session } = profile.metadataUserId;

  if (!device || !account || !session || !profile.attributionText.startsWith(identity.prefix)) {
    throw new Error("Claude CLI OAuth profile identity is incomplete. Request blocked.");
  }

  const fields = attributionFields(profile.attributionText, identity.prefix);
  const printed = fields.get(identity.entrypointField);

  if (
    printed === undefined ||
    profile.identityPrompt === identity.piPrompt ||
    profile.headers["user-agent"] !== `${identity.userAgentPrefix}${printed})`
  ) {
    throw new Error("Claude CLI print identity changed. Request blocked.");
  }

  // Both throw unless the probe has the print values and beta anchors that requests need.
  interactiveAttribution(fields, identity);
  withInteractiveBetas(betaList(profile.headers["anthropic-beta"]), identity.interactiveBetas);

  if (!validateCliChecksum(profile.rawBody, identity.signer)) {
    throw new Error("Claude CLI signer doesn't match its captured request. Request blocked.");
  }

  verifyFingerprint(identity, profile);
  verifyTraceFields(identity, profile);
}

function verifyFingerprint(identity: SourceIdentity, profile: CliProfile): void {
  const { attribution } = probeIdentity(profile.rawBody, profile.probePrompt);

  // The CLI hashes the prompt before adding system reminders.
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
  executable: string,
  model: string,
  source: SourceIdentity,
  account: ClaudeProfile,
  env: Readonly<Record<string, string>>,
): Promise<CliProfile> {
  const captured = await discoverCliProfile(executable, model, env);

  verifyProfile(source, captured);

  if (captured.metadataUserId.account_uuid !== account.accountUuid) {
    throw new Error("Claude CLI used another account than pi's OAuth token. Request blocked.");
  }

  saveSource(source);

  return captured;
}

// Share only a running warmup, so a run that saved no flags can retry.
let flagWarmup: Promise<void> | undefined;

// A new config has no feature flags, which changes the CLI's requests. One local run saves them.
async function warmFlags(executable: string, model: string, home: ClaudeHome): Promise<void> {
  if (!needsSavedFeatures()) {
    return;
  }

  flagWarmup ??= discoverCliProfile(executable, model, { ...readProbeFlags().env, ...home.env })
    .then(() => undefined)
    .finally(() => {
      flagWarmup = undefined;
    });

  await flagWarmup;

  if (needsSavedFeatures()) {
    throw new Error("Claude CLI didn't save its feature flags. Request blocked.");
  }
}

// Pi reads the plan from a fixed URL before the scan. The binary must use the same one.
function assertProfileEndpoint(source: SourceIdentity): void {
  const expected = new URL(CLAUDE_PROFILE_URL);

  if (source.origin !== expected.origin || source.profilePath !== expected.pathname) {
    throw new Error("Claude CLI OAuth profile endpoint changed. Request blocked.");
  }
}

export async function readClaudeIdentity(
  executable: string,
  version: string,
  model: string,
  token: string,
  signal?: AbortSignal,
  validateSubscription?: (subscriptionType: string) => void,
): Promise<ClaudeIdentity> {
  const sourceKey = `${executable}:${version}`;

  // Check the plan before running the CLI with pi's token.
  const account = await readAccount(token, signal);

  validateSubscription?.(account.subscriptionType);

  // Another pi process may have switched the shared config to another account.
  const home = claudeHome(account, token);

  await awaitAbort(warmFlags(executable, model, home), signal);

  const source = await awaitAbort(
    cached(
      sources,
      sourceKey,
      async () =>
        readSavedSource(executable, version) ??
        // Load the binary scanners only on a cache miss.
        (await import("./scan.ts")).sourceIdentity(executable, version, model, home.env),
    ),
    signal,
  );

  assertCliUnchanged(source);
  assertProfileEndpoint(source);

  const flags = readProbeFlags();
  const env = { ...flags.env, ...home.env };
  const accountKey = createHash("sha256").update(account.accountUuid).digest("hex");
  const profileKey = `${source.executableStamp}:${account.organizationUuid}:${accountKey}:${model}:${flags.key}`;

  const profile = await awaitAbort(
    cached(profiles, profileKey, () => captureProfile(executable, model, source, account, env)),
    signal,
  );

  assertCliUnchanged(source);

  const readTurns = (turnSignal?: AbortSignal) =>
    awaitAbort(
      cachedOutcome(turnFormats, profileKey, () =>
        captureTurns(executable, model, source, profile, env),
      ),
      turnSignal,
    );

  return {
    ...source,
    profile,
    subscriptionType: account.subscriptionType,
    organizationId: account.organizationUuid,
    readTurns,
  };
}

async function captureTurns(
  executable: string,
  model: string,
  source: SourceIdentity,
  profile: CliProfile,
  env: Readonly<Record<string, string>>,
): Promise<TurnFormat> {
  const capture = await discoverTurnProfile(executable, model, env);

  assertCliUnchanged(source);

  return readTurnFormat(capture, {
    signer: source.signer,
    prefix: source.prefix,
    profile,
    version: (prompt) => cliVersion(prompt, source),
  });
}

export function assertCliUnchanged(identity: SourceIdentity): void {
  if (
    fileStamp(identity.executable) !== identity.executableStamp ||
    process.execPath !== identity.runtimePath ||
    fileStamp(identity.runtimePath) !== identity.runtimeStamp
  ) {
    throw new Error(
      "Claude CLI or pi runtime changed during this session. Reload pi before sending Anthropic OAuth requests.",
    );
  }
}
