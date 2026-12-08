import type { CliOmission, CliSignerConfig } from "./index.ts";

import {
  Arm64MachO,
  branchTarget,
  calls,
  immediate,
  masked,
  matches,
  pageAddress,
  readVector,
  requireSupported,
  trackCalls,
  uniquePattern,
  vectors,
  type Arm64Value,
  type Pattern,
} from "../../lib/binary/index.ts";
import { laneOffsets, omissionKinds, requestPath, searchLimit, unsigned } from "./constants.ts";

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

interface Search {
  kind: "address" | "stack";
  bytes: Buffer;
}

function searchBytes(
  image: Arm64MachO,
  registers: ReadonlyMap<number, Arm64Value>,
  stack: ReadonlyMap<number, number>,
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
  const result: Search[] = [];

  trackCalls(words, address, (target, registers, stack) => {
    if (target === searchTarget) {
      result.push(searchBytes(image, registers, stack));
    }
  });

  return result;
}

interface Block {
  address: number;
  words: readonly number[];
}

function findSeed(image: Arm64MachO): Block {
  const { bytes } = image;
  let found = -1;

  for (const text of image.texts) {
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
  const text = image.textContaining(seed.address);
  const lower = Math.max(text.address, seed.address - signerLookback * 4);
  const before = image.words(lower, (seed.address - lower) / 4);
  const address = lower + uniquePattern(before, signerStart) * 4;
  const afterSeed = seed.address + seed.words.length * 4;
  const textEnd = text.address + text.size;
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
