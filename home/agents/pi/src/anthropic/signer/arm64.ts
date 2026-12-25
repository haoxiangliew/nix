import type { CliOmission, CliSignerConfig } from "./index.ts";

import {
  Arm64MachO,
  branchTarget,
  calls,
  immediate,
  isLocal,
  masked,
  matches,
  memorySlot,
  pageAddress,
  readVector,
  requireSupported,
  trackCalls,
  uniquePattern,
  vectors,
  type Arm64Memory,
  type Arm64Value,
  type Pattern,
} from "../../lib/binary/index.ts";
import {
  bodyMarker as expectedBody,
  checksumPlaceholder,
  laneOffsets,
  modelMarker as expectedModel,
  omissionKinds,
  requestPath,
  searchLimit,
  unsigned,
} from "./constants.ts";

// MOVZ/MOVK of the seed into x1, then the hash reset and helper calls. Releases change
// register allocation and frame layout, so state pointers match SP or FP ADD/SUB and helper
// inputs match any MOV.
const frameAddress: Pattern[number] = [0x91000000, 0xbfc0001f];

const seedPattern: Pattern = [
  [0xd2800001, 0xffe0001f],
  [0xf2a00001, 0xffe0001f],
  [0xf2c00001, 0xffe0001f],
  [0xf2e00001, 0xffe0001f],
  frameAddress,
  [0x94000000, 0xfc000000],
  frameAddress,
  [0xaa0003e1, 0xffe0ffff],
  [0xaa0003e2, 0xffe0ffff],
  [0xd2800003, 0xffffffff],
  [0x94000000, 0xfc000000],
];

const seedCalls = { reset: 5, helper: 10 };

const signerLookback = 2048;
const signerLookahead = 2048;

const helperWords = 230;

// Word offsets of the hash entry points from the reset function.
const hashEntries = { update: 19, digest: 114 };

// ADD x0, x9, #offset and ADD x1, x9, #end around the checksum digits.
const checksumStart: Pattern = [[0x91000120, 0xffc003ff]];
const checksumEnd: Pattern = [[0x91000121, 0xffc003ff]];

const checksumShifts = [-8n, 0n, -16n, -12n];

// Both loads use the same ADRP. Neither intervening instruction changes its register.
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

function needleArguments(registers: ReadonlyMap<number, Arm64Value>) {
  const alternate = registers.get(2)?.kind === "integer";
  const source = alternate ? registers.get(1) : registers.get(2);
  const size = alternate ? registers.get(2) : registers.get(3);
  requireSupported(source?.kind === "address" || isLocal(source));
  requireSupported(size?.kind === "integer" && size.value > 0 && size.value <= searchLimit);

  return { source, size: size.value };
}

function searchBytes(
  image: Arm64MachO,
  registers: ReadonlyMap<number, Arm64Value>,
  memory: Arm64Memory,
): Search {
  const { source, size } = needleArguments(registers);

  if (source.kind === "address") {
    return { kind: "address", bytes: Buffer.from(image.slice(source.value, size)) };
  }

  requireSupported(isLocal(source));
  const bytes = Buffer.alloc(size);

  for (let index = 0; index < size; index += 1) {
    const byte = memory.get(memorySlot(source.kind, source.value + index));
    requireSupported(byte !== undefined);
    bytes[index] = byte;
  }

  return { kind: "stack", bytes };
}

function readSearches(
  image: Arm64MachO,
  words: readonly number[],
  address: number,
  searchTarget: number,
): Search[] {
  const result: Search[] = [];

  trackCalls(words, address, (target, registers, memory) => {
    if (target !== searchTarget) {
      return;
    }

    result.push(searchBytes(image, registers, memory));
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
  let start = -1;

  for (let index = before.length - 1; index >= 0; index -= 1) {
    if (before[index] === 0xd65f03c0) {
      start = index + 1;
      break;
    }
  }

  requireSupported(start !== -1, "ARM64 signer start");
  const address = lower + start * 4;
  const afterSeed = seed.address + seed.words.length * 4;
  const textEnd = text.address + text.size;
  const tail = image.words(afterSeed, Math.min(signerLookahead, (textEnd - afterSeed) / 4));
  const ret = tail.indexOf(0xd65f03c0);
  requireSupported(ret !== -1, "ARM64 signer end");
  const end = afterSeed + ret * 4;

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
  const seedIndex = (seed.address - block.address) / 4;
  requireSupported(Number.isInteger(seedIndex) && seedIndex >= 0);
  const targets = calls(block.words.slice(seedIndex), seed.address);
  const helper = seedCall(seedCalls.helper);
  const update = reset + hashEntries.update * 4;
  const digest = reset + hashEntries.digest * 4;
  const known = new Set([reset, helper, update, digest]);
  const search = targets.find((target) => !known.has(target));
  const firstUpdate = targets.indexOf(update);

  requireSupported(search !== undefined && firstUpdate >= 0, "ARM64 signer searches and update");
  requireSupported(targets.indexOf(digest) > firstUpdate, "ARM64 signer digest");
  verifyReset(image, reset);

  return { search, helper };
}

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

function omissionMarkers(image: Arm64MachO, helper: number, search: number): CliOmission[] {
  const words = image.words(helper, helperWords);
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

  requireSupported(searches.length === 4, "ARM64 signer search count");
  const [path, bodyMarker, placeholder, modelMarker] = searches.map((item) => item.bytes);
  requireSupported(path?.equals(requestPath) === true, "ARM64 request path");
  requireSupported(bodyMarker?.equals(expectedBody) === true, "ARM64 body marker");
  requireSupported(modelMarker?.equals(expectedModel) === true, "ARM64 model marker");
  requireSupported(placeholder?.equals(checksumPlaceholder) === true, "ARM64 placeholder");

  return {
    seed: seedValue(seed),
    bodyMarker,
    modelMarker,
    omissions: omissionMarkers(image, targets.helper, targets.search),
    placeholder,
    window: windowLimit(block, placeholder),
    ...checksumLayout(image, block, placeholder),
  };
}
