import { FlowControl, Mnemonic, Register } from "iced-x86";

import type { CliOmission, CliSignerConfig } from "./index.ts";

import { requireSupported, X64Elf } from "../../lib/binary/index.ts";
import {
  analyzeX64,
  decodeSignificant,
  decodeX64,
  integer,
  isStack,
  reachableCode,
  requireBranchTargets,
  requireCode,
  stackKey,
  type Call,
  type Instruction,
  type Memory,
  type Store,
  type Value,
} from "../../lib/binary/x64.ts";
import { laneOffsets, omissionKinds, requestPath, searchLimit, unsigned } from "./constants.ts";

// Needle sources of the request path, body marker, placeholder, and model marker searches.
const searchSources = ["stack", "integer", "stack", "integer"] as const;

const checksumDigits = 5;

const limits = {
  seedBytes: 256,
  seedInstructions: 8,
  signerLookback: 2048,
  signerBytes: 4096,
  helperBytes: 8192,
  // The helper scan covers the search calls and their argument setup.
  helperInstructions: 251,
  window: 65536,
};

interface Seed {
  address: number;
  value: bigint;
  stores: readonly Store[];
}

interface Load {
  index: number;
  value: bigint;
}

// Every MOV r64, imm64 in .text except the last limits.seedBytes bytes, including ones
// inside other instructions.
function immediateLoads(text: Buffer): Load[] {
  const loads: Load[] = [];

  for (let index = 0; index + limits.seedBytes < text.length; index += 1) {
    if ((text[index]! & 0xf8) === 0x48 && (text[index + 1]! & 0xf8) === 0xb8) {
      loads.push({ index, value: text.readBigUInt64LE(index + 2) });
    }
  }

  return loads;
}

// Returns offsets of imm64 loads followed, within limits.seedBytes, by imm64 loads of all
// four lanes for one seed.
function seedCandidates(text: Buffer): number[] {
  const loads = immediateLoads(text);

  return loads.flatMap(({ index, value }, position) => {
    const values = new Set<bigint>();

    for (
      let next = position;
      next < loads.length && loads[next]!.index < index + limits.seedBytes;
      next += 1
    ) {
      values.add(loads[next]!.value);
    }

    const lanes = laneOffsets.some((offset) =>
      laneOffsets.every((lane) => values.has(unsigned(value - offset + lane))),
    );

    return lanes ? [index] : [];
  });
}

function laneValue(store: Store, first: Memory, index: number): bigint | undefined {
  const { memory, value } = store;

  const lane =
    memory.index === Register.None &&
    memory.base === first.base &&
    memory.size === 8 &&
    memory.displacement === first.displacement + index * 8;

  return lane && value?.kind === "integer" ? value.value : undefined;
}

function seedAt(image: X64Elf, address: number): Seed | undefined {
  const instructions = decodeSignificant(
    image.code(address, limits.seedBytes),
    address,
    limits.seedInstructions,
  );

  const stores = instructions === undefined ? [] : analyzeX64(instructions).stores;
  const first = stores[0]?.memory;

  if (first === undefined || stores.length !== laneOffsets.length) {
    return undefined;
  }

  const lanes = stores.map((store, index) => laneValue(store, first, index));

  if (lanes[0] === undefined) {
    return undefined;
  }

  const seed = unsigned(lanes[0] - laneOffsets[0]!);

  return lanes.every((lane, index) => lane === unsigned(seed + laneOffsets[index]!))
    ? { address, value: seed, stores }
    : undefined;
}

function byteStore(
  store: Store | undefined,
): store is Store & { value: { kind: "integer"; value: bigint } } {
  return (
    store !== undefined &&
    store.value?.kind === "integer" &&
    isStack(store.memory) &&
    store.memory.size === 1
  );
}

function storesPath(image: X64Elf, address: number, seed: Seed): boolean {
  const instructions = decodeX64(image.code(address, seed.address - address), address, () => false);

  if (instructions?.at(-1)?.next !== seed.address) {
    return false;
  }

  const stores = analyzeX64(instructions).stores;
  const first = stores.find(byteStore);

  return (
    first !== undefined &&
    requestPath.every((byte, index) => {
      const store = stores.find(
        (item): item is Store & { value: { kind: "integer"; value: bigint } } =>
          byteStore(item) &&
          item.memory.base === first.memory.base &&
          item.memory.displacement === first.memory.displacement + index,
      );

      return store?.value.value === BigInt(byte);
    })
  );
}

function signerStarts(image: X64Elf, seed: Seed): number[] {
  const text = image.textContaining(seed.address);
  const lower = Math.max(text.address, seed.address - limits.signerLookback);
  const bytes = image.code(lower, seed.address - lower);
  const starts: number[] = [];

  // The path stores start with MOV AL, '/' and MOV byte ptr [rbp + disp32], AL.
  for (let index = 0; index + 4 < bytes.length; index += 1) {
    if (
      bytes[index] === 0xb0 &&
      bytes[index + 1] === requestPath[0] &&
      bytes[index + 2] === 0x88 &&
      bytes[index + 3] === 0x85 &&
      storesPath(image, lower + index, seed)
    ) {
      starts.push(lower + index);
    }
  }

  return starts;
}

function findSeed(image: X64Elf): { seed: Seed; start: number } {
  const candidates: { seed: Seed; start: number }[] = [];

  for (const text of image.texts) {
    const bytes = image.code(text.address, text.fileSize);

    for (const index of seedCandidates(bytes)) {
      const seed = seedAt(image, text.address + index);

      if (seed !== undefined) {
        candidates.push(...signerStarts(image, seed).map((start) => ({ seed, start })));
      }
    }
  }

  requireSupported(candidates.length === 1, "x64 signer discovery");

  return candidates[0]!;
}

// The block holds only reachable code, so it leaves out the code before the signer and the
// functions after it.
function signerBlock(image: X64Elf, seed: Seed, address: number): Instruction[] {
  const code = reachableCode(image, address, address + limits.signerBytes);
  requireSupported(
    code.some((instruction) => instruction.address === seed.address),
    "x64 signer block",
  );
  requireBranchTargets(image, code);

  return code;
}

function helperBlock(image: X64Elf, address: number): Instruction[] {
  const text = image.textContaining(address);
  const end = text.address + text.fileSize;

  const instructions = requireCode(
    decodeSignificant(
      image.code(address, Math.min(limits.helperBytes, end - address)),
      address,
      limits.helperInstructions,
    ),
  );

  requireSupported(instructions.some((instruction) => instruction.flow === FlowControl.Return));
  requireBranchTargets(image, instructions);

  return instructions;
}

function searchBytes(image: X64Elf, call: Call): Buffer {
  const source = call.arguments[2];
  const size = integer(call.arguments[3]);
  requireSupported(source !== undefined && size > 0 && size <= searchLimit);

  if (source.kind === "integer") {
    return Buffer.from(image.slice(integer(source), size));
  }

  requireSupported(source.kind === "stack");

  return Buffer.from(
    Array.from({ length: size }, (_, index) => {
      const byte = call.stack.get(stackKey(source.base, source.offset + index));
      requireSupported(byte !== undefined);

      return byte;
    }),
  );
}

function searchRun(indirect: readonly Call[]): Call[] {
  const runs: Call[][] = [];

  for (let index = 0; index + searchSources.length <= indirect.length; index += 1) {
    const run = indirect.slice(index, index + searchSources.length);
    const slot = run[0]!.target;

    if (
      slot?.kind === "slot" &&
      run.every(
        (call, offset) =>
          call.target?.kind === "slot" &&
          call.target.address === slot.address &&
          call.arguments[2]?.kind === searchSources[offset],
      )
    ) {
      runs.push(run);
    }
  }

  requireSupported(runs.length === 1, "x64 signer searches");

  return runs[0]!;
}

interface ChecksumWrite {
  checksumOffset: number;
  checksumDigits: number;
}

function leaMemory(instruction: Instruction | undefined): Memory | undefined {
  const memory = instruction?.operands[1];

  return instruction?.mnemonic === Mnemonic.Lea &&
    memory?.kind === "memory" &&
    !isStack(memory) &&
    memory.index === Register.None
    ? memory
    : undefined;
}

// LEA reg, [base + offset] and the next ADD base, end give where the digits go in the placeholder.
function checksumWrite(
  instructions: readonly Instruction[],
  lea: Instruction | undefined,
): ChecksumWrite | undefined {
  const memory = leaMemory(lea);

  if (lea === undefined || memory === undefined) {
    return undefined;
  }

  const end = instructions.find(
    (item) =>
      item.address > lea.address &&
      item.mnemonic === Mnemonic.Add &&
      item.operands[0]?.kind === "register" &&
      item.operands[0].register === memory.base &&
      item.operands[1]?.kind === "immediate",
  )?.operands[1];

  return end?.kind === "immediate"
    ? {
        checksumOffset: memory.displacement,
        checksumDigits: Number(end.value) - memory.displacement,
      }
    : undefined;
}

interface Checksum {
  digest: Call;
  write: ChecksumWrite;
}

function checksumDigest(instructions: readonly Instruction[], direct: readonly Call[]): Checksum {
  const digests = instructions.flatMap((instruction) => {
    const write = checksumWrite(instructions, instruction);

    if (write === undefined || write.checksumOffset <= 0) {
      return [];
    }

    const digest = direct.filter((call) => call.instruction.address < instruction.address).at(-1);

    return write.checksumDigits === checksumDigits && digest !== undefined
      ? [{ digest, write }]
      : [];
  });

  requireSupported(digests.length === 1, "x64 checksum");

  return digests[0]!;
}

function sameStack(value: Value | undefined, state: Value): boolean {
  return (
    value?.kind === "stack" &&
    state.kind === "stack" &&
    value.base === state.base &&
    value.offset === state.offset
  );
}

// The seed lanes start 8 bytes into the hash state.
function seedState(seed: Seed, stores: readonly Store[]): Value {
  const resolved = seed.stores.map((store) =>
    stores.find((candidate) => candidate.instruction.address === store.instruction.address),
  );

  const lane = resolved[0]?.memory;

  requireSupported(
    lane !== undefined &&
      isStack(lane) &&
      resolved.every(
        (store, index) =>
          store !== undefined &&
          laneValue(store, lane, index) === unsigned(seed.value + laneOffsets[index]!),
      ),
    "x64 hash state",
  );

  return { kind: "stack", base: lane.base, offset: lane.displacement - 8 };
}

function requireCallState(direct: readonly Call[], state: Value, digest: Call, helper: number) {
  const hashing = direct.filter((call) => sameStack(call.arguments[0], state));
  const updates = hashing.filter((call) => call.instruction.address < digest.instruction.address);
  const update = updates[0]?.target;

  const helpers = direct.filter(
    (call) => call.target?.kind === "integer" && Number(call.target.value) === helper,
  );

  const helperState = helpers[0]?.arguments[0];
  const targets = new Set([helper, integer(update), integer(digest.target)]);

  requireSupported(
    hashing.includes(digest) &&
      updates.every((call) => integer(call.target) === integer(update)) &&
      helperState !== undefined &&
      !sameStack(helperState, state) &&
      helpers.every((call) => sameStack(call.arguments[0], helperState)) &&
      targets.size === 3,
    "x64 signer state",
  );
}

function signerCalls(image: X64Elf, instructions: readonly Instruction[], seed: Seed) {
  const { calls, stores } = analyzeX64(instructions);
  const indirect = calls.filter((call) => call.instruction.flow === FlowControl.IndirectCall);
  const direct = calls.filter((call) => call.instruction.flow === FlowControl.Call);
  const searches = searchRun(indirect);
  const slot = searches[0]!.target;
  requireSupported(slot?.kind === "slot" && image.contains(slot.address, 8));

  // quoteSearchSlot checks this call.
  const quote = indirect.find(
    (call) =>
      call.instruction.address > searches.at(-1)!.instruction.address &&
      !(call.target?.kind === "slot" && call.target.address === slot.address),
  );

  const helper = direct.filter(
    (call) =>
      call.instruction.address > searches[2]!.instruction.address &&
      call.instruction.address < searches[3]!.instruction.address,
  );

  requireSupported(quote !== undefined && helper.length === 1, "x64 signer calls");
  const helperTarget = integer(helper[0]!.target);
  const checksum = checksumDigest(instructions, direct);
  requireCallState(direct, seedState(seed, stores), checksum.digest, helperTarget);

  return {
    searches,
    checksum: checksum.write,
    slot: slot.address,
    helper: helperTarget,
    quoteSlot: quoteSearchSlot(image, quote, slot.address),
  };
}

// The long-string path searches for a single closing quote through a distinct slot.
function quoteSearchSlot(image: X64Elf, call: Call, searchSlot: number): number {
  requireSupported(
    call.target?.kind === "slot" &&
      call.target.address !== searchSlot &&
      image.contains(call.target.address, 8) &&
      call.arguments[2]?.kind === "integer" &&
      call.arguments[2].value === 0x22n,
  );

  return call.target.address;
}

// Returns how many bytes past the body marker the signer searches for the placeholder.
function windowLimit(
  instructions: readonly Instruction[],
  searches: readonly Call[],
  placeholder: Buffer,
) {
  const between = instructions.filter(
    (instruction) =>
      instruction.address > searches[1]!.instruction.address &&
      instruction.address < searches[2]!.instruction.address,
  );

  const candidates = between.flatMap((instruction) => {
    const memory = leaMemory(instruction);

    return memory !== undefined && memory.displacement >= placeholder.length
      ? [memory.displacement]
      : [];
  });

  requireSupported(candidates.length === 1 && candidates[0]! <= limits.window);

  return candidates[0]!;
}

function checksumLayout(write: ChecksumWrite, placeholder: Buffer): ChecksumWrite {
  const { checksumOffset, checksumDigits: digits } = write;

  requireSupported(
    placeholder.length === checksumOffset + digits &&
      placeholder.subarray(checksumOffset).equals(Buffer.from("0".repeat(digits))),
  );

  return write;
}

function omissionMarkers(
  image: X64Elf,
  helper: number,
  slot: number,
  quoteSlot: number,
): CliOmission[] {
  const indirect = analyzeX64(helperBlock(image, helper)).calls.filter(
    (call) => call.instruction.flow === FlowControl.IndirectCall,
  );

  const searches = indirect.filter(
    (call) => call.target?.kind === "slot" && call.target.address === slot,
  );

  const quotes = indirect.filter((call) => !searches.includes(call));

  requireSupported(searches.length === omissionKinds.length && quotes.length === 1);
  requireSupported(quoteSearchSlot(image, quotes[0]!, slot) === quoteSlot);

  return searches.map((call, index) => ({
    kind: omissionKinds[index]!,
    marker: searchBytes(image, call),
  }));
}

export function extractElfCliSigner(bytes: Buffer): CliSignerConfig {
  const image = new X64Elf(bytes);
  const { seed, start } = findSeed(image);
  const block = signerBlock(image, seed, start);
  const targets = signerCalls(image, block, seed);

  const [path, bodyMarker, placeholder, modelMarker] = targets.searches.map((call) =>
    searchBytes(image, call),
  );

  requireSupported(path!.equals(requestPath));

  return {
    seed: seed.value,
    bodyMarker: bodyMarker!,
    modelMarker: modelMarker!,
    omissions: omissionMarkers(image, targets.helper, targets.slot, targets.quoteSlot),
    placeholder: placeholder!,
    window: windowLimit(block, targets.searches, placeholder!),
    ...checksumLayout(targets.checksum, placeholder!),
  };
}
