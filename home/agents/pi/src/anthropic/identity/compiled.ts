import type { BetaInsert } from "./interactive.ts";

import { attributionFields } from "./attribution-fields.ts";
import {
  probeIdentity,
  requestFingerprint,
  type Fingerprint,
  type ProbeIdentity,
  type ScannedIdentity,
} from "./identity.ts";
import { cliArguments, mockReply, okText, runLocalCli } from "./profile.ts";

const imageMagic = Buffer.from("BUNAOT01", "latin1");
const formatVersion = 6;
const sectionsOffset = 112;
const sectionCount = 28;

const headerBytes = 592;

// ImageNumberRanges ends before the header padding.
const endOfStringHeadersOffset = 568;
const placedConstantsOffset = 580;
const stringConstantsSection = 15;
const textSection = 13;
const codeSection = 22;
const longStringsSection = 12;
const stringHeadersSection = 17;
const recordLengthBits = 8;
const sixteenBitFlag = 1 << 24;

// The first probe must cover every candidate index without padding.
const fingerprintProbes = [
  "abcdefghijklmnopqrstuvwxyz0123456789",
  "Answer with the word OK only.",
  "Say hi.",
];

const indexLimit = 32;
const paddings = ["0", " "];

// Each salt costs about 30,000 hashes.
const saltBudget = 128;

interface Observation {
  prompt: string;
  suffix: string;
}

interface TextRange {
  start: number;
  length: number;
}

function blocked(detail: string): never {
  throw new Error(`Claude CLI compiled identity ${detail}. Request blocked.`);
}

function one<T>(values: readonly T[], description: string): T {
  const value = values[0];

  if (values.length !== 1 || value === undefined) {
    throw new Error(`Claude CLI ${description} changed or is ambiguous. Request blocked.`);
  }

  return value;
}

function sectionRange(image: Buffer, index: number): Buffer {
  const entry = sectionsOffset + index * 8;
  const offset = image.readUInt32LE(entry);
  const size = image.readUInt32LE(entry + 4);

  if (offset > image.length || size > image.length - offset) {
    blocked("image section is out of range");
  }

  return image.subarray(offset, offset + size);
}

function compiledImage(program: Buffer): Buffer {
  if (
    program.length < headerBytes ||
    !program.subarray(0, 8).equals(imageMagic) ||
    program.readUInt32LE(72) !== formatVersion
  ) {
    blocked("image format changed");
  }

  const starts = Array.from({ length: sectionCount }, (_, index) =>
    program.readUInt32LE(sectionsOffset + index * 8),
  );

  if (Math.min(...starts) !== headerBytes) {
    blocked("image header changed");
  }

  return program;
}

function textAt(text: Buffer, start: number, length: number, wide: boolean): string {
  const bytes = wide ? length * 2 : length;

  if (start < 0 || start > text.length || bytes > text.length - start) {
    blocked("string is out of range");
  }

  return text.subarray(start, start + bytes).toString(wide ? "utf16le" : "latin1");
}

// LongStrings uses one word for short ranges and three for long ones.
function listedRange(longs: Buffer, index: number): TextRange {
  const at = index * 4;

  if (at + 4 > longs.length) {
    blocked("long string is out of range");
  }

  const first = longs.readUInt32LE(at);
  const length = first & ((1 << recordLengthBits) - 1);

  if (length !== 0) {
    return { start: first >>> recordLengthBits, length };
  }

  if (at + 12 > longs.length) {
    blocked("long string is out of range");
  }

  return { start: longs.readUInt32LE(at + 4), length: longs.readUInt32LE(at + 8) };
}

function recordedSlots(image: Buffer, records: Buffer): (string | undefined)[] {
  const text = sectionRange(image, textSection);
  const longs = sectionRange(image, longStringsSection);
  const strings: (string | undefined)[] = [];

  for (let offset = 0; offset < records.length; offset += 8) {
    const range = records.readUInt32LE(offset);
    const flags = records.readUInt32LE(offset + 4);

    if (flags === 0) {
      strings.push(undefined);
      continue;
    }

    const inline = range & ((1 << recordLengthBits) - 1);

    const found =
      inline === 0
        ? listedRange(longs, range >>> recordLengthBits)
        : { start: range >>> recordLengthBits, length: inline };

    strings.push(textAt(text, found.start, found.length, (flags & sixteenBitFlag) !== 0));
  }

  return strings;
}

// x64 stores virtual addresses. ARM64 stores offsets into the text section.
function headerSlots(image: Buffer, records: Buffer): (string | undefined)[] {
  const text = sectionRange(image, textSection);
  const address = image.readBigUInt64LE(56) + BigInt(text.byteOffset - image.byteOffset);
  const strings: (string | undefined)[] = [];

  for (let offset = 0; offset < records.length; offset += 24) {
    const length = records.readUInt32LE(offset + 4);

    if (length === 0) {
      strings.push(undefined);
      continue;
    }

    // Static headers use flagIs8Bit. Relative records use is16BitFlag.
    const wide = (records.readUInt32LE(offset + 16) & 4) === 0;
    const characters = records.readBigUInt64LE(offset + 8);
    strings.push(textAt(text, Number(characters - address), length, wide));
  }

  return strings;
}

// Bytecode refers to string-table slots, including empty ones.
function indexedStrings(image: Buffer): (string | undefined)[] {
  const records = sectionRange(image, stringHeadersSection);
  const count = image.readUInt32LE(endOfStringHeadersOffset);

  // Position-independent images have no load address.
  if (count > 0 && image.readBigUInt64LE(56) === 0n && records.length === count * 8) {
    return recordedSlots(image, records);
  }

  if (count > 0 && image.readBigUInt64LE(56) !== 0n && records.length === count * 24) {
    return headerSlots(image, records);
  }

  blocked("string table changed");
}

function prefixFromAttribution(attribution: string): string {
  const fields = attribution.indexOf(" cc_");

  if (fields <= 0) {
    blocked("attribution prefix changed");
  }

  return attribution.slice(0, fields);
}

function placedStrings(image: Buffer): string[] {
  const text = sectionRange(image, textSection);
  const words = sectionRange(image, stringConstantsSection);
  const count = image.readUInt32LE(placedConstantsOffset);
  const strings: string[] = [];

  // Each constant also has a separate hash word.
  if (words.length % 4 !== 0 || count > words.length / 8) {
    blocked("string constants changed");
  }

  for (let index = 0; index < count; index += 1) {
    const word = words.readUInt32LE(index * 4);
    const length = word & 127;
    const start = word >>> 7;

    if (length < 2 || start + length > text.length) {
      blocked("placed string changed");
    }

    strings.push(text.toString("latin1", start, start + length));
  }

  return strings;
}

// Bun can omit the salt from the recorded strings.
function placedConstants(placed: readonly string[]) {
  return {
    profilePath: exactly(placed, "/api/oauth/profile", "OAuth profile path"),
    salts: [...new Set(placed.filter((value) => /^[0-9a-f]{12}$/.test(value)))],
  };
}

const entrypointName = /^[a-z][a-z0-9_-]{0,31}$/;

const attributionField = /^[ ;]*(cc_[a-z0-9_]+)=$/;

interface AttributionTemplates {
  readonly entrypointField: string;
  readonly turnOriginField: string;
  readonly userAgentPrefix: string;
}

interface PrintIdentity {
  readonly entrypoint: string;
  readonly turnOrigin: string;
  readonly prompt: string;
}

// The interactive CLI adds these betas to main requests. --print doesn't send them.
const interactiveBetaInserts: readonly BetaInsert[] = [
  {
    beta: "advanced-tool-use-2025-11-20",
    anchor: "thinking-token-count-2026-05-13",
    placement: "after",
  },
  {
    beta: "dangerous-tool-use-2026-09-03",
    anchor: "thinking-binding-controls-2026-08-01",
    placement: "before",
  },
  {
    beta: "afk-mode-2026-01-31",
    anchor: "extended-cache-ttl-2025-04-11",
    placement: "before",
  },
];

function requireInteractiveBetas(placed: readonly string[]): BetaInsert[] {
  return interactiveBetaInserts.map(({ beta, anchor, placement }) => ({
    beta: exactly(placed, beta, "interactive beta"),
    anchor: exactly(placed, anchor, "interactive beta anchor"),
    placement,
  }));
}

// The CLI compiles in field names such as ` cc_turn_origin=` and appends their values later.
function attributionTemplates(placed: readonly string[], version: string): AttributionTemplates {
  const fields = placed.flatMap((value) => attributionField.exec(value)?.[1] ?? []);

  return {
    entrypointField: one(
      fields.filter((name) => name.endsWith("entrypoint") && !name.includes("dispatch")),
      "interactive entry point field",
    ),
    turnOriginField: one(
      fields.filter((name) => name.endsWith("turn_origin")),
      "interactive turn origin field",
    ),
    userAgentPrefix: one(
      placed.filter((value) => value.startsWith(`claude-cli/${version} (`) && value.endsWith(", ")),
      "user agent template",
    ),
  };
}

function printIdentity(
  { attribution, prompt }: ProbeIdentity,
  prefix: string,
  templates: AttributionTemplates,
): PrintIdentity {
  const fields = attributionFields(attribution, prefix);

  return {
    entrypoint: requireToken(fields.get(templates.entrypointField)),
    turnOrigin: requireToken(fields.get(templates.turnOriginField)),
    prompt,
  };
}

function requireToken(value: string | undefined): string {
  if (value === undefined || !entrypointName.test(value)) {
    blocked("print entry point or turn origin changed");
  }

  return value;
}

function stringIndex(table: readonly (string | undefined)[], value: string): number {
  const index = table.indexOf(value);

  if (index < 0 || table.indexOf(value, index + 1) !== -1) {
    blocked("string is missing or ambiguous");
  }

  return index;
}

// Bytecode keeps string-table indices in 4-byte slots aligned to the image.
function* slotOffsets(image: Buffer, section: Buffer, index: number): Generator<number> {
  const pattern = Buffer.alloc(4);
  pattern.writeUInt32LE(index);
  const base = section.byteOffset - image.byteOffset;

  for (let at = section.indexOf(pattern); at >= 0; at = section.indexOf(pattern, at + 1)) {
    if ((base + at) % 4 === 0) {
      yield base + at;
    }
  }
}

// The CLI's entry point lists put the interactive name in the slot before the print one.
// In 2.1.358 `cli` precedes `sdk-cli` in two lists and every other neighbour appears once.
// Names starting with `sdk` are other Agent SDK entry points, never the terminal.
function pairedEntrypoint(
  image: Buffer,
  table: readonly (string | undefined)[],
  printed: string,
): string {
  const counts = new Map<string, number>();

  for (const offset of slotOffsets(image, image, stringIndex(table, printed))) {
    if (offset < 4) {
      continue;
    }

    const name = table[image.readUInt32LE(offset - 4)];

    if (name !== undefined && entrypointName.test(name) && !name.startsWith("sdk")) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }

  const best = Math.max(0, ...counts.values());

  return one(
    [...counts].flatMap(([name, count]) => (count === best && count >= 2 ? [name] : [])),
    "interactive entry point",
  );
}

function pairedPrompt(table: readonly (string | undefined)[], printed: string): string {
  const index = stringIndex(table, printed);
  let start = index;
  let end = index;

  if (!printed.startsWith("You are ")) {
    blocked("print prompt changed");
  }

  while (table[start - 1]?.startsWith("You are ") === true) {
    start -= 1;
  }

  while (table[end + 1]?.startsWith("You are ") === true) {
    end += 1;
  }

  const group = table.slice(start, end + 1).filter((value): value is string => value !== undefined);

  // The Agent SDK variant continues the interactive sentence after a comma.
  const interactive = one(
    group.filter((value) => {
      const stem = value.replace(/\.$/, "");

      return group.some((other) => other !== value && other.startsWith(stem));
    }),
    "interactive identity prompt",
  );

  if (interactive === printed) {
    blocked("interactive prompt changed");
  }

  return interactive;
}

// The CLI lists its turn origins together, with the interactive one first. In 2.1.358 the list is
// human, auto-continuation, task-notification, peer, coordinator, observer, observer-activity,
// plugin, voice-call. No other run is that long with a hyphenated name in its second slot.
function isOriginRun(slots: Buffer, table: readonly (string | undefined)[]): boolean {
  const run: string[] = [];

  for (let at = 0; at + 4 <= slots.length && run.length < 8; at += 4) {
    const value = table[slots.readUInt32LE(at)];

    if (value === undefined || !entrypointName.test(value)) {
      break;
    }

    run.push(value);
  }

  return (
    run.length >= 6 &&
    run[1]?.includes("-") === true &&
    run.filter((item) => item.includes("-")).length >= 2
  );
}

function pairedTurnOrigin(
  image: Buffer,
  table: readonly (string | undefined)[],
  printed: string,
): string {
  const code = sectionRange(image, codeSection);
  const end = code.byteOffset - image.byteOffset + code.length;
  const names = new Set(table.filter((value): value is string => value !== undefined));

  // The interactive origin also names a turn kind, such as `humanTurn`.
  const candidates = [...names].filter(
    (name) => name !== printed && entrypointName.test(name) && names.has(`${name}Turn`),
  );

  const found = candidates.filter((name) =>
    slotOffsets(image, code, stringIndex(table, name)).some((offset) =>
      isOriginRun(image.subarray(offset, end), table),
    ),
  );

  return one(found, "interactive turn origin");
}

function exactly(values: readonly string[], value: string, description: string): string {
  return one(
    values.filter((item) => item === value),
    description,
  );
}

function indexChoices(): number[][] {
  const choices: number[][] = [];

  for (let first = 0; first < indexLimit; first += 1) {
    for (let second = 0; second < indexLimit; second += 1) {
      if (second === first) {
        continue;
      }

      for (let third = 0; third < indexLimit; third += 1) {
        if (third !== first && third !== second) {
          choices.push([first, second, third]);
        }
      }
    }
  }

  return choices;
}

function matches(observation: Observation, candidate: Fingerprint, version: string): boolean {
  return requestFingerprint(observation.prompt, { ...candidate, version }) === observation.suffix;
}

function fingerprint(
  strings: readonly string[],
  salts: readonly string[],
  version: string,
  observations: readonly Observation[],
): Fingerprint {
  exactly(strings, "sha256", "compiled hash algorithm");

  const digestLength = one(
    [...new Set(observations.map((item) => item.suffix.length))],
    "compiled fingerprint length",
  );

  const [first, ...rest] = observations;

  if (first === undefined || salts.length > saltBudget) {
    blocked("fingerprint search changed");
  }

  const choices = indexChoices();
  const found: Fingerprint[] = [];

  for (const salt of salts) {
    for (const indices of choices) {
      const base = { salt, indices, algorithm: "sha256", digestLength };

      if (!matches(first, { ...base, padding: paddings[0]! }, version)) {
        continue;
      }

      for (const padding of paddings) {
        if (rest.every((item) => matches(item, { ...base, padding }, version))) {
          found.push({ ...base, padding });
        }
      }
    }
  }

  return one(found, "compiled fingerprint");
}

function fingerprintSuffix(attribution: string, prefix: string, version: string): string {
  const stamped = attributionFields(attribution, prefix).get("cc_version");
  const suffix = stamped?.slice(version.length + 1);

  if (
    stamped?.startsWith(`${version}.`) !== true ||
    suffix === undefined ||
    !/^[0-9a-f]+$/.test(suffix)
  ) {
    blocked("fingerprint version changed");
  }

  return suffix;
}

async function observe(
  executable: string,
  model: string,
  text: string,
  env: Readonly<Record<string, string>>,
): Promise<string> {
  let first: Promise<string> | undefined;

  await runLocalCli({
    args: cliArguments(executable, model, text, []),
    env,
    tempPrefix: "claude-compiled-",
    timeoutMs: 20_000,
    timeoutMessage: "Claude CLI compiled identity probe timed out. Request blocked.",
    failureMessage: "Claude CLI compiled identity probe failed. Request blocked.",
    async handle(request) {
      // Title and quota requests can arrive while we read the first body.
      if (first === undefined) {
        first = request.text();
        await first;
      }

      return mockReply({
        id: "compiled-identity-probe",
        model,
        stopReason: "end_turn",
        content: okText,
      });
    },
  });

  if (first === undefined) {
    blocked("fingerprint probe sent no request");
  }

  return await first;
}

export async function readCompiledIdentity(
  executable: string,
  version: string,
  model: string,
  program: Buffer,
  env: Readonly<Record<string, string>>,
): Promise<ScannedIdentity> {
  const image = compiledImage(program);
  const table = indexedStrings(image);
  const strings = table.filter((value) => value !== undefined);
  const placed = placedStrings(image);
  const templates = attributionTemplates(placed, version);
  const { profilePath, salts } = placedConstants(placed);
  const observations: Observation[] = [];
  let prefix: string | undefined;
  let printed: PrintIdentity | undefined;

  for (const prompt of fingerprintProbes) {
    const serialized = await observe(executable, model, prompt, env);
    const probe = probeIdentity(serialized, prompt);
    prefix ??= prefixFromAttribution(probe.attribution);
    const capture = printIdentity(probe, prefix, templates);

    if (
      printed !== undefined &&
      (capture.entrypoint !== printed.entrypoint ||
        capture.turnOrigin !== printed.turnOrigin ||
        capture.prompt !== printed.prompt)
    ) {
      blocked("print values differ between probes");
    }

    printed ??= capture;
    observations.push({ prompt, suffix: fingerprintSuffix(probe.attribution, prefix, version) });
  }

  if (prefix === undefined || printed === undefined) {
    blocked("attribution prefix changed");
  }

  const hash = fingerprint(strings, salts, version, observations);

  return {
    prefix,
    ...hash,
    profilePath,
    origin: exactly(strings, "https://api.anthropic.com", "compiled first-party origin"),
    piPrompt: pairedPrompt(table, printed.prompt),
    entrypoint: pairedEntrypoint(image, table, printed.entrypoint),
    turnOrigin: pairedTurnOrigin(image, table, printed.turnOrigin),
    entrypointField: templates.entrypointField,
    turnOriginField: templates.turnOriginField,
    interactiveBetas: requireInteractiveBetas(placed),
    userAgentPrefix: templates.userAgentPrefix,
  };
}
