import { one } from "../../lib/binary/javascript/query.ts";
import { attributionFields } from "./attribution-fields.ts";
import {
  probeAttribution,
  requestFingerprint,
  type Fingerprint,
  type ScannedIdentity,
} from "./identity.ts";
import { cliArguments, mockReply, okText, runLocalCli } from "./profile.ts";

// Bun's format 5 image. A later format blocks until its layout is checked.
// https://raw.githubusercontent.com/oven-sh/WebKit/ed67c459b78a45320c138dbedad0ec89cd77ee8f/Source/JavaScriptCore/aot/image/AOTImageFormat.h
// https://raw.githubusercontent.com/oven-sh/WebKit/ed67c459b78a45320c138dbedad0ec89cd77ee8f/Source/JavaScriptCore/aot/image/AOTImageText.h
// https://raw.githubusercontent.com/oven-sh/WebKit/ed67c459b78a45320c138dbedad0ec89cd77ee8f/Source/JavaScriptCore/aot/image/AOTImageText.cpp
const imageMagic = Buffer.from("BUNAOT01", "latin1");
const formatVersion = 5;
const sectionsOffset = 112;
const sectionCount = 27;

// ImageHeader ends with ImageNumberRanges. Its size isn't pinned, so compiledImage checks that the
// first section starts at headerBytes.
const headerBytes = 576;
const endOfStringHeadersOffset = headerBytes - 16;
const placedConstantsOffset = headerBytes - 4;
const textSection = 13;
const longStringsSection = 12;
const stringConstantsSection = 15;
const stringHeadersSection = 17;
const placedLengthBits = 7;
const recordLengthBits = 8;
const sixteenBitFlag = 1 << 24;

// The image has the salt but not the code that samples the prompt, so the indices and padding
// come from the CLI's answers to these probes. The first probe is longer than indexLimit, so it
// never pads. profile.ts's probePrompt isn't here, so the profile capture checks the result with
// a new prompt.
const fingerprintProbes = [
  "abcdefghijklmnopqrstuvwxyz0123456789",
  "Answer with the word OK only.",
  "Say hi.",
];

const indexLimit = 32;
const paddings = ["0", " "];

// Each salt costs about 30,000 hashes. More salts means the image changed.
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

  if (start > text.length || bytes > text.length - start) {
    blocked("string is out of range");
  }

  return text.subarray(start, start + bytes).toString(wide ? "utf16le" : "latin1");
}

// StringConstants holds the string cells, then one hash per placed constant. The placed
// constants are the first numberOfPlacedConstants cells.
function placedStrings(image: Buffer): string[] {
  const text = sectionRange(image, textSection);
  const words = sectionRange(image, stringConstantsSection);
  const placed = image.readUInt32LE(placedConstantsOffset);

  if (words.length % 4 !== 0 || placed > words.length / 8) {
    blocked("string constants changed");
  }

  return Array.from({ length: placed }, (_, index) => {
    const word = words.readUInt32LE(index * 4);
    const length = word & ((1 << placedLengthBits) - 1);

    if (length < 2) {
      blocked("placed string changed");
    }

    return textAt(text, word >>> placedLengthBits, length, false);
  });
}

// A range without length bits indexes LongStrings, where a short range takes one word and a long
// one takes three.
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

function recordedStrings(image: Buffer): string[] {
  const text = sectionRange(image, textSection);
  const records = sectionRange(image, stringHeadersSection);
  const longs = sectionRange(image, longStringsSection);
  const end = image.readUInt32LE(endOfStringHeadersOffset);
  const strings: string[] = [];

  if (records.length % 8 !== 0 || end > records.length / 8) {
    blocked("string records changed");
  }

  // A record with no flags has no text.
  for (let offset = 0; offset < end * 8; offset += 8) {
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

function exactly(values: readonly string[], value: string, description: string): string {
  return one(
    values.filter((item) => item === value),
    description,
  );
}

function attributionPrefix(placed: readonly string[]): string {
  const marker = " cc_version=";
  const strings = new Set(placed);

  const prefixes = placed.filter(
    (value) => value.endsWith(":") && strings.has(`${value}${marker}`),
  );

  return one(prefixes, "compiled attribution prefix");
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
  placed: readonly string[],
  recorded: readonly string[],
  version: string,
  observations: readonly Observation[],
): Fingerprint {
  exactly(recorded, "sha256", "compiled hash algorithm");

  const digestLength = one(
    [...new Set(observations.map((item) => item.suffix.length))],
    "compiled fingerprint length",
  );

  const salts = [...new Set(placed.filter((value) => /^[0-9a-f]{12}$/.test(value)))];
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

function fingerprintSuffix(
  serialized: string,
  prompt: string,
  prefix: string,
  version: string,
): string {
  const stamped = attributionFields(probeAttribution(serialized, prompt), prefix).get("cc_version");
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

async function observe(launcher: string, model: string, text: string): Promise<string> {
  let first: Promise<string> | undefined;

  await runLocalCli({
    args: cliArguments(launcher, model, text, []),
    env: {},
    tempPrefix: "claude-compiled-",
    timeoutMs: 20_000,
    timeoutMessage: "Claude CLI compiled identity probe timed out. Request blocked.",
    failureMessage: "Claude CLI compiled identity probe failed. Request blocked.",
    async handle(request) {
      // Claim the first request before reading its body, so a later title or quota request
      // can't replace the probe.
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
  launcher: string,
  version: string,
  model: string,
  program: Buffer,
): Promise<ScannedIdentity> {
  const image = compiledImage(program);
  const placed = placedStrings(image);
  const recorded = recordedStrings(image);
  const prefix = attributionPrefix(placed);
  const observations: Observation[] = [];

  for (const prompt of fingerprintProbes) {
    const serialized = await observe(launcher, model, prompt);

    observations.push({ prompt, suffix: fingerprintSuffix(serialized, prompt, prefix, version) });
  }

  const hash = fingerprint(placed, recorded, version, observations);
  exactly(recorded, sentPrompt, "compiled sent identity prompt");

  return {
    prefix,
    ...hash,
    profilePath: exactly(placed, "/api/oauth/profile", "compiled OAuth profile path"),
    origin: exactly(recorded, "https://api.anthropic.com", "compiled first-party origin"),
    piPrompt: exactly(recorded, piPrompt, "compiled identity prompt"),
  };
}
