import type { CliOmission, CliSignerConfig } from "./claude-signer.ts";

import { requireSupported } from "./binary.ts";
import {
  laneOffsets,
  omissionKinds,
  requestPath,
  searchLimit,
  unsigned,
} from "./claude-signer-constants.ts";
import { Arm64MachO } from "./macho.ts";

type Pattern = readonly (readonly [number, number])[];

// MOVZ/MOVK of the seed into x1, then the hash reset and helper calls.
const seedPattern: Pattern = [
  [0xd2800001, 0xffe0001f],
  [0xf2a00001, 0xffe0001f],
  [0xf2c00001, 0xffe0001f],
  [0xf2e00001, 0xffe0001f],
  [0x910003e0, 0xffc003ff],
  [0x94000000, 0xfc000000],
  [0xd10003a0, 0xffc003ff],
  [0xaa1703e1, 0xffffffff],
  [0xaa1603e2, 0xffffffff],
  [0xd2800003, 0xffffffff],
  [0x94000000, 0xfc000000],
];

// Word indices of the calls in seedPattern.
const seedCalls = { reset: 5, helper: 10 };

// MOVZ/STRB of the first two request path bytes.
const signerStart: Pattern = [
  [0x52800008, 0xffe0001f],
  [0x3902e3e8, 0xffffffff],
  [0x52800009, 0xffe0001f],
  [0x3902e7e9, 0xffffffff],
];

// The final stores write the fifth checksum digit and the first four digits.
const signerEnd: Pattern = [
  [0x39001109, 0xffffffff],
  [0xbd000100, 0xffffffff],
];

// Maximum instructions to scan on either side of the seed sequence.
const signerLookback = 512;
const signerLookahead = 512;

// The helper scan covers the search calls and their argument setup.
const helperWords = 230;

// Word offsets of the hash entry points from the reset function.
const hashEntries = { update: 19, digest: 114 };

// Calls in the signer block, in order.
const signerCallLayout = [
  "search",
  "search",
  "search",
  "reset",
  "helper",
  "search",
  "update",
  "helper",
  "quote",
  "update",
  "update",
  "digest",
] as const;

// Needle sources of the request path, body marker, placeholder, and model marker searches.
const searchSources = ["stack", "address", "stack", "address"] as const;

// ADD x0, x9, #offset and ADD x1, x9, #end around the checksum digits.
const checksumStart: Pattern = [[0x91000120, 0xffc003ff]];
const checksumEnd: Pattern = [[0x91000121, 0xffc003ff]];

// USHL shift vectors that extract the checksum digits.
const checksumShifts = [-8n, 0n, -16n, -12n];

// Both checksum shift loads use one ADRP. The USHL and NOP between them don't change its register.
const sharedChecksumPage: Pattern = [
  [0x90000000, 0x9f000000], // ADRP
  [0x3dc00000, 0xffc00000], // LDR Q
  [0x6ee04400, 0xffe0fc00], // USHL
  [0xd503201f, 0xffffffff], // NOP
  [0x3dc00000, 0xffc00000], // LDR Q
  [0x6ee04400, 0xffe0fc00], // USHL
];

// ADD x8, x0, #window; CMP x8, x22; CSEL x8, x8, x22, lo.
const windowPattern: Pattern = [
  [0x91000008, 0xffc003ff],
  [0xeb16011f, 0xffffffff],
  [0x9a963108, 0xffffffff],
];

function masked(word: number, mask: number): number {
  return (word & mask) >>> 0;
}

function matches(words: readonly number[], index: number, pattern: Pattern): boolean {
  return pattern.every(
    ([value, mask], offset) => masked(words[index + offset] ?? 0, mask) === value,
  );
}

function uniquePattern(words: readonly number[], pattern: Pattern, detail?: string): number {
  let found = -1;

  for (let index = 0; index <= words.length - pattern.length; index += 1) {
    if (matches(words, index, pattern)) {
      requireSupported(found === -1, detail);
      found = index;
    }
  }

  requireSupported(found !== -1, detail);

  return found;
}

function isAdrp(word: number): boolean {
  return masked(word, 0x9f000000) === 0x90000000;
}

function isCall(word: number): boolean {
  return masked(word, 0xfc000000) === 0x94000000;
}

function signed(value: number, bits: number): number {
  return value >= 2 ** (bits - 1) ? value - 2 ** bits : value;
}

function branchTarget(pc: number, word: number): number {
  requireSupported(isCall(word));

  return pc + signed(word & 0x03ffffff, 26) * 4;
}

function pageAddress(pc: number, word: number): number {
  requireSupported(isAdrp(word));
  const displacement = ((word >>> 5) & 0x7ffff) * 4 + ((word >>> 29) & 3);

  return Math.floor(pc / 4096) * 4096 + signed(displacement, 21) * 4096;
}

function immediate(word: number): number {
  return (word >>> 10) & 0xfff;
}

function calls(words: readonly number[], address: number): number[] {
  return words.flatMap((word, index) =>
    isCall(word) ? [branchTarget(address + index * 4, word)] : [],
  );
}

function readVector(image: Arm64MachO, baseAddress: number, load: number): bigint[] {
  const data = image.slice(baseAddress + immediate(load) * 16, 16);

  return [data.readBigInt64LE(0), data.readBigInt64LE(8)];
}

function vectors(image: Arm64MachO, words: readonly number[], address: number): bigint[][] {
  return words.flatMap((load, index) => {
    const page = words[index - 1] ?? 0;

    if (
      masked(load, 0xffc00000) !== 0x3dc00000 ||
      !isAdrp(page) ||
      (page & 31) !== ((load >>> 5) & 31)
    ) {
      return [];
    }

    return [readVector(image, pageAddress(address + (index - 1) * 4, page), load)];
  });
}

function readChecksumShifts(image: Arm64MachO, { address, words }: Block): bigint[] {
  const index = uniquePattern(words, sharedChecksumPage, "ARM64 checksum shifts");
  const page = words[index]!;
  const base = page & 31;
  const baseAddress = pageAddress(address + index * 4, page);

  return [index + 1, index + 4].flatMap((loadIndex) => {
    const load = words[loadIndex]!;
    const shift = words[loadIndex + 1]!;
    requireSupported(
      base !== 31 && ((load >>> 5) & 31) === base && ((shift >>> 16) & 31) === (load & 31),
      "ARM64 checksum shifts",
    );

    return readVector(image, baseAddress, load);
  });
}

interface Value {
  kind: "integer" | "address" | "stack";
  value: number;
}

interface Search {
  kind: "address" | "stack";
  bytes: Buffer;
}

function wideValue(word: number, registers: Map<number, Value>): void {
  const register = word & 31;
  const value = ((word >>> 5) & 0xffff) * 2 ** (((word >>> 21) & 3) * 16);
  const op = masked(word, 0x7f800000);

  if (op === 0x52800000) {
    registers.set(register, { kind: "integer", value });
  } else {
    registers.delete(register);
  }
}

function addValue(word: number, registers: Map<number, Value>): void {
  const source = (word >>> 5) & 31;
  const base = source === 31 ? { kind: "stack" as const, value: 0 } : registers.get(source);
  const register = word & 31;

  if (base === undefined) {
    registers.delete(register);

    return;
  }

  registers.set(register, { kind: base.kind, value: base.value + immediate(word) });
}

function copyValue(word: number, registers: Map<number, Value>): void {
  const register = word & 31;
  const source = registers.get((word >>> 16) & 31);

  if (source === undefined) {
    registers.delete(register);
  } else {
    registers.set(register, source);
  }
}

function storeByte(word: number, registers: Map<number, Value>, stack: Map<number, number>): void {
  const value = registers.get(word & 31);
  requireSupported(value?.kind === "integer" && value.value >= 0 && value.value <= 255);
  stack.set(immediate(word), value.value);
}

function interpretWord(
  word: number,
  pc: number,
  registers: Map<number, Value>,
  stack: Map<number, number>,
): void {
  if (isAdrp(word)) {
    registers.set(word & 31, { kind: "address", value: pageAddress(pc, word) });
  } else if (masked(word, 0xffc00000) === 0x91000000) {
    addValue(word, registers);
  } else if (masked(word, 0x7f800000) === 0x52800000 || masked(word, 0x7f800000) === 0x72800000) {
    wideValue(word, registers);
  } else if (masked(word, 0xffe0ffe0) === 0xaa0003e0) {
    copyValue(word, registers);
  } else if (masked(word, 0xffc003e0) === 0x390003e0) {
    storeByte(word, registers, stack);
  }
}

function searchBytes(
  image: Arm64MachO,
  registers: Map<number, Value>,
  stack: Map<number, number>,
): Search {
  const source = registers.get(2);
  const size = registers.get(3);
  requireSupported(source !== undefined && source.kind !== "integer" && size?.kind === "integer");
  requireSupported(size.value > 0 && size.value <= searchLimit);

  if (source.kind === "address") {
    return { kind: source.kind, bytes: Buffer.from(image.slice(source.value, size.value)) };
  }

  const bytes = Buffer.alloc(size.value);

  for (let index = 0; index < size.value; index += 1) {
    const byte = stack.get(source.value + index);
    requireSupported(byte !== undefined);
    bytes[index] = byte;
  }

  return { kind: source.kind, bytes };
}

// Tracks constants through straight-line code only and returns the needle of each call
// to searchTarget. Callers check the reconstructed checksum against captured CLI requests.
function readSearches(
  image: Arm64MachO,
  words: readonly number[],
  address: number,
  searchTarget: number,
): Search[] {
  const registers = new Map<number, Value>();
  const stack = new Map<number, number>();
  const result: Search[] = [];

  words.forEach((word, index) => {
    const pc = address + index * 4;

    if (isCall(word)) {
      if (branchTarget(pc, word) === searchTarget) {
        result.push(searchBytes(image, registers, stack));
      }

      for (let register = 0; register <= 18; register += 1) {
        registers.delete(register);
      }
    } else {
      interpretWord(word, pc, registers, stack);
    }
  });

  return result;
}

interface Block {
  address: number;
  words: readonly number[];
}

function findSeed(image: Arm64MachO): Block {
  const { bytes, text } = image;
  let found = -1;

  for (
    let offset = text.offset;
    offset <= text.offset + text.size - seedPattern.length * 4;
    offset += 4
  ) {
    if (masked(bytes.readUInt32LE(offset), seedPattern[0]![1]) !== seedPattern[0]![0]) {
      continue;
    }

    const words = image.words(text.address + (offset - text.offset), seedPattern.length);

    if (matches(words, 0, seedPattern)) {
      requireSupported(found === -1, "ARM64 signer discovery");
      found = text.address + (offset - text.offset);
    }
  }

  requireSupported(found !== -1, "ARM64 signer discovery");

  return { address: found, words: image.words(found, seedPattern.length) };
}

function seedValue(seed: Block): bigint {
  return seed.words
    .slice(0, 4)
    .reduce(
      (value, word, index) => value | (BigInt((word >>> 5) & 0xffff) << BigInt(index * 16)),
      0n,
    );
}

function signerBlock(image: Arm64MachO, seed: Block): Block {
  const lower = Math.max(image.text.address, seed.address - signerLookback * 4);
  const before = image.words(lower, (seed.address - lower) / 4);
  const address = lower + uniquePattern(before, signerStart) * 4;
  const afterSeed = seed.address + seed.words.length * 4;
  const textEnd = image.text.address + image.text.size;
  const tail = image.words(afterSeed, Math.min(signerLookahead, (textEnd - afterSeed) / 4));
  const end = afterSeed + (uniquePattern(tail, signerEnd) + signerEnd.length) * 4;

  return { address, words: image.words(address, (end - address) / 4) };
}

// The reset function loads the first two lane offsets as one vector.
function verifyReset(image: Arm64MachO, address: number): void {
  const constants = vectors(image, image.words(address, hashEntries.update), address);
  requireSupported(constants.length === 1);
  const [low, high] = constants[0]!.map(unsigned);
  requireSupported(low === laneOffsets[0] && high === laneOffsets[1]);
}

function signerCalls(image: Arm64MachO, seed: Block, block: Block) {
  const seedCall = (index: number) => branchTarget(seed.address + index * 4, seed.words[index]!);
  const reset = seedCall(seedCalls.reset);
  const targets = calls(block.words, block.address);
  requireSupported(targets.length === signerCallLayout.length);

  const entries = {
    search: targets[0]!,
    reset,
    helper: seedCall(seedCalls.helper),
    update: reset + hashEntries.update * 4,
    digest: reset + hashEntries.digest * 4,
    quote: targets[signerCallLayout.indexOf("quote")]!,
  };

  requireSupported(targets.every((target, index) => target === entries[signerCallLayout[index]!]));
  requireSupported(entries.quote !== entries.search);
  verifyReset(image, reset);

  return { search: entries.search, helper: entries.helper, quote: entries.quote };
}

// Returns how many bytes past the body marker the signer searches for the placeholder.
function windowLimit(block: Block, placeholder: Buffer): number {
  const window = immediate(block.words[uniquePattern(block.words, windowPattern)]!);
  requireSupported(window >= placeholder.length);

  return window;
}

function checksumLayout(image: Arm64MachO, block: Block, placeholder: Buffer) {
  const { words } = block;
  const checksumOffset = immediate(words[uniquePattern(words, checksumStart)]!);
  const checksumDigits = immediate(words[uniquePattern(words, checksumEnd)]!) - checksumOffset;
  const shifts = readChecksumShifts(image, block);

  requireSupported(
    shifts.every((value, index) => value === checksumShifts[index]),
    "ARM64 checksum shifts",
  );

  const checksumBits = Number(-shifts[2]!) + 4;

  requireSupported(
    checksumDigits * 4 === checksumBits && placeholder.length === checksumOffset + checksumDigits,
  );

  return { checksumOffset, checksumDigits };
}

function omissionMarkers(
  image: Arm64MachO,
  helper: number,
  search: number,
  quote: number,
): CliOmission[] {
  const words = image.words(helper, helperWords);
  const targets = calls(words, helper);
  const helperCalls = [search, search, quote, search];

  requireSupported(targets.length === helperCalls.length + 2);
  requireSupported(helperCalls.every((target, index) => targets[index] === target));
  const searches = readSearches(image, words, helper, search);

  requireSupported(
    searches.length === omissionKinds.length && searches.every((item) => item.kind === "address"),
  );

  return searches.map((item, index) => ({ kind: omissionKinds[index]!, marker: item.bytes }));
}

export function extractArm64CliSigner(bytes: Buffer): CliSignerConfig {
  const image = new Arm64MachO(bytes);
  const seed = findSeed(image);
  const block = signerBlock(image, seed);
  const targets = signerCalls(image, seed, block);
  const searches = readSearches(image, block.words, block.address, targets.search);

  requireSupported(
    searches.length === searchSources.length &&
      searches.every((item, index) => item.kind === searchSources[index]),
  );

  const [path, bodyMarker, placeholder, modelMarker] = searches.map((item) => item.bytes);
  requireSupported(path!.equals(requestPath));

  return {
    seed: seedValue(seed),
    bodyMarker: bodyMarker!,
    modelMarker: modelMarker!,
    omissions: omissionMarkers(image, targets.helper, targets.search, targets.quote),
    placeholder: placeholder!,
    window: windowLimit(block, placeholder!),
    ...checksumLayout(image, block, placeholder!),
  };
}
