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

// Direct calls in the signer block, in order. Searches are indirect calls through one slot.
const signerCallLayout = ["helper", "update", "helper", "update", "update", "digest"] as const;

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

// Checks that the code at address stores the request path byte by byte and ends in the
// length guard, the JBE that skips the signer.
function isSignerStart(image: X64Elf, address: number, seed: Seed): boolean {
  const prefix = decodeX64(
    image.code(address, seed.address - address),
    address,
    (instruction) => instruction.flow === FlowControl.ConditionalBranch,
  );

  if (prefix === undefined || prefix.at(-1)?.mnemonic !== Mnemonic.Jbe) {
    return false;
  }

  const path = analyzeX64(prefix).stores;
  const first = path[0]?.memory;

  return (
    first !== undefined &&
    path.length === requestPath.length &&
    path.every(
      (store, index) =>
        byteStore(store) &&
        store.memory.base === first.base &&
        store.memory.displacement === first.displacement + index &&
        store.value.value === BigInt(requestPath[index]!),
    )
  );
}

function signerStarts(image: X64Elf, seed: Seed): number[] {
  const lower = Math.max(image.text.address, seed.address - limits.signerLookback);
  const bytes = image.code(lower, seed.address - lower);
  const starts: number[] = [];

  // The path starts with MOV byte ptr [rbp + disp32], '/'. This only filters candidates.
  // isSignerStart checks every byte.
  for (let index = 0; index + 6 < bytes.length; index += 1) {
    if (
      bytes[index] === 0xc6 &&
      bytes[index + 1] === 0x85 &&
      bytes[index + 6] === requestPath[0] &&
      isSignerStart(image, lower + index, seed)
    ) {
      starts.push(lower + index);
    }
  }

  return starts;
}

function findSeed(image: X64Elf): { seed: Seed; start: number } {
  const text = image.code(image.text.address, image.text.fileSize);
  const candidates: { seed: Seed; start: number }[] = [];

  for (const index of seedCandidates(text)) {
    const seed = seedAt(image, image.text.address + index);

    if (seed !== undefined) {
      candidates.push(...signerStarts(image, seed).map((start) => ({ seed, start })));
    }
  }

  requireSupported(candidates.length === 1, "x64 signer discovery");

  return candidates[0]!;
}

// The signer starts after the length guard and ends at the guard's target.
function signerBlock(image: X64Elf, seed: Seed, address: number): Instruction[] {
  const head = requireCode(
    decodeX64(
      image.code(address, limits.signerBytes),
      address,
      (instruction) => instruction.flow === FlowControl.ConditionalBranch,
    ),
  );

  const guard = head.at(-1)!;
  const exit = guard.operands[0];
  requireSupported(
    exit?.kind === "branch" &&
      guard.next < seed.address &&
      seed.address < exit.address &&
      exit.address - address <= limits.signerBytes,
    "x64 length guard",
  );
  const body = reachableCode(image, guard.next, exit.address);
  requireSupported(body.some((instruction) => instruction.address === seed.address));
  const code = [...head, ...body];
  requireBranchTargets(image, code, exit.address);

  return code;
}

function helperBlock(image: X64Elf, address: number): Instruction[] {
  const end = image.text.address + image.text.fileSize;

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

function sameStack(values: readonly (Value | undefined)[]): boolean {
  const first = values[0];

  return (
    first?.kind === "stack" &&
    values.every(
      (value) =>
        value?.kind === "stack" && value.base === first.base && value.offset === first.offset,
    )
  );
}

type Callee = (typeof signerCallLayout)[number];

function helperTarget(direct: readonly Call[]): number {
  const targets = new Map<Callee, number>();

  signerCallLayout.forEach((callee, index) => {
    const call = direct[index]!;
    requireSupported(call.instruction.flow === FlowControl.Call);
    const target = integer(call.target);
    requireSupported((targets.get(callee) ?? target) === target);
    targets.set(callee, target);
  });

  requireSupported(new Set(targets.values()).size === targets.size);

  return targets.get("helper")!;
}

// Helper calls share one state argument; hash calls share the state seeded with the lanes.
function requireCallState(direct: readonly Call[], seed: Seed, stores: readonly Store[]): void {
  const helper = direct.filter((_, index) => signerCallLayout[index] === "helper");
  const hash = direct.filter((_, index) => signerCallLayout[index] !== "helper");

  requireSupported(
    sameStack(helper.map((call) => call.arguments[0])) &&
      sameStack(hash.map((call) => call.arguments[0])),
  );

  const first = hash[0]!.arguments[0];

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
  );

  requireSupported(
    first?.kind === "stack" && first.base === lane.base && first.offset + 8 === lane.displacement,
  );
}

function signerCalls(image: X64Elf, instructions: readonly Instruction[], seed: Seed) {
  const { calls, stores } = analyzeX64(instructions);
  const indirect = calls.filter((call) => call.instruction.flow === FlowControl.IndirectCall);
  const direct = calls.filter((call) => call.instruction.flow === FlowControl.Call);

  requireSupported(
    indirect.length === searchSources.length + 1 && direct.length === signerCallLayout.length,
  );

  const searches = indirect.slice(0, searchSources.length);
  const slot = searches[0]!.target;

  requireSupported(
    slot?.kind === "slot" &&
      image.contains(slot.address, 8) &&
      searches.every(
        (call, index) =>
          call.target?.kind === "slot" &&
          call.target.address === slot.address &&
          call.arguments[2]?.kind === searchSources[index],
      ),
  );

  requireCallState(direct, seed, stores);

  return {
    searches,
    digest: direct.at(-1)!,
    slot: slot.address,
    helper: helperTarget(direct),
    quoteSlot: quoteSearchSlot(image, indirect.at(-1)!, slot.address),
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

  const candidates = between.filter(
    (instruction) =>
      instruction.mnemonic === Mnemonic.Lea &&
      instruction.operands[1]?.kind === "memory" &&
      !isStack(instruction.operands[1]) &&
      instruction.operands[1].index === Register.None &&
      instruction.operands[1].displacement >= placeholder.length,
  );

  requireSupported(candidates.length === 1);
  const instruction = candidates[0]!;
  const operand = instruction.operands[1];
  requireSupported(operand?.kind === "memory" && operand.displacement <= limits.window);

  return operand.displacement;
}

function checksumLayout(instructions: readonly Instruction[], digest: Call, placeholder: Buffer) {
  const after = instructions.filter(
    (instruction) => instruction.address > digest.instruction.address,
  );

  const offset = after.find((instruction) => instruction.mnemonic === Mnemonic.Lea);
  const memory = offset?.operands[1];
  requireSupported(memory?.kind === "memory" && !isStack(memory) && memory.index === Register.None);

  const end = after.find(
    (instruction) =>
      instruction.mnemonic === Mnemonic.Add &&
      instruction.operands[0]?.kind === "register" &&
      instruction.operands[0].register === memory.base &&
      instruction.operands[1]?.kind === "immediate",
  );

  requireSupported(end?.operands[1]?.kind === "immediate");
  const checksumOffset = memory.displacement;
  const digits = Number(end.operands[1].value) - checksumOffset;

  requireSupported(
    checksumOffset > 0 &&
      digits === checksumDigits &&
      placeholder.length === checksumOffset + digits &&
      placeholder.subarray(checksumOffset).equals(Buffer.from("0".repeat(digits))),
  );

  return { checksumOffset, checksumDigits: digits };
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
    ...checksumLayout(block, targets.digest, placeholder!),
  };
}
