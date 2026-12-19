import { attributionFields } from "./attribution-fields.ts";
import {
  probeAttribution,
  requestFingerprint,
  type Fingerprint,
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

const piPrompt = "You are Claude Code, Anthropic's official CLI for Claude.";
const sentPrompt = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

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

function recordedStrings(image: Buffer, records: Buffer): string[] {
  const text = sectionRange(image, textSection);
  const longs = sectionRange(image, longStringsSection);
  const strings: string[] = [];

  for (let offset = 0; offset < records.length; offset += 8) {
    const range = records.readUInt32LE(offset);
    const flags = records.readUInt32LE(offset + 4);

    if (flags === 0) {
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
function headerStrings(image: Buffer, records: Buffer): string[] {
  const text = sectionRange(image, textSection);
  const address = image.readBigUInt64LE(56) + BigInt(text.byteOffset - image.byteOffset);
  const strings: string[] = [];

  for (let offset = 0; offset < records.length; offset += 24) {
    const length = records.readUInt32LE(offset + 4);
    const characters = records.readBigUInt64LE(offset + 8);

    if (length === 0) {
      continue;
    }

    // Static headers use flagIs8Bit. Relative records use is16BitFlag.
    const wide = (records.readUInt32LE(offset + 16) & 4) === 0;
    strings.push(textAt(text, Number(characters - address), length, wide));
  }

  return strings;
}

function imageStrings(image: Buffer): string[] {
  const records = sectionRange(image, stringHeadersSection);
  const count = image.readUInt32LE(endOfStringHeadersOffset);

  // Position-independent images have no load address.
  if (count > 0 && image.readBigUInt64LE(56) === 0n && records.length === count * 8) {
    return recordedStrings(image, records);
  }

  if (count > 0 && image.readBigUInt64LE(56) !== 0n && records.length === count * 24) {
    return headerStrings(image, records);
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

// Bun can omit the salt from the recorded strings.
function placedConstants(image: Buffer) {
  const text = sectionRange(image, textSection);
  const words = sectionRange(image, stringConstantsSection);
  const count = image.readUInt32LE(placedConstantsOffset);
  const endpoint = "/api/oauth/profile";
  const lengths = new Set([endpoint.length, 12]);
  const salts = new Set<string>();
  let occurrences = 0;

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

    if (!lengths.has(length)) {
      continue;
    }

    const value = text.toString("latin1", start, start + length);

    if (/^[0-9a-f]{12}$/.test(value)) {
      salts.add(value);
    }

    if (value === endpoint) {
      occurrences += 1;
    }
  }

  if (occurrences !== 1) {
    blocked("OAuth profile path changed or is ambiguous");
  }

  return { profilePath: endpoint, salts: [...salts] };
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
  const strings = imageStrings(image);
  const { profilePath, salts } = placedConstants(image);
  const observations: Observation[] = [];
  let prefix: string | undefined;

  for (const prompt of fingerprintProbes) {
    const serialized = await observe(executable, model, prompt, env);
    const attribution = probeAttribution(serialized, prompt);
    prefix ??= prefixFromAttribution(attribution);
    observations.push({ prompt, suffix: fingerprintSuffix(attribution, prefix, version) });
  }

  if (prefix === undefined) {
    blocked("attribution prefix changed");
  }

  const hash = fingerprint(strings, salts, version, observations);
  exactly(strings, sentPrompt, "compiled sent identity prompt");

  return {
    prefix,
    ...hash,
    profilePath,
    origin: exactly(strings, "https://api.anthropic.com", "compiled first-party origin"),
    piPrompt: exactly(strings, piPrompt, "compiled identity prompt"),
  };
}
