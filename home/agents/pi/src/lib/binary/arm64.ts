import type { Arm64MachO } from "./macho.ts";

import { requireSupported } from "./segments.ts";

export type Pattern = readonly (readonly [value: number, mask: number])[];

// Locals are addressed from SP or from the frame pointer. When the prologue that sets x29 is
// outside the tracked words, FP-relative offsets are kept on their own "frame" base.
export type Arm64Base = "stack" | "frame";

export interface Arm64Value {
  kind: "integer" | "address" | Arm64Base;
  value: number;
}

// Constant bytes stored to locals, keyed by memorySlot.
export type Arm64Memory = ReadonlyMap<string, number>;

export function memorySlot(base: Arm64Base, offset: number): string {
  return `${base}:${offset}`;
}

const framePointer = 29;
const stackPointer = 31;

export function isLocal(value: Arm64Value | undefined): value is Arm64Value & { kind: Arm64Base } {
  return value?.kind === "stack" || value?.kind === "frame";
}

export function masked(word: number, mask: number): number {
  return (word & mask) >>> 0;
}

export function matches(words: readonly number[], index: number, pattern: Pattern): boolean {
  return pattern.every(
    ([value, mask], offset) => masked(words[index + offset] ?? 0, mask) === value,
  );
}

export function uniquePattern(words: readonly number[], pattern: Pattern, detail?: string): number {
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

export function branchTarget(pc: number, word: number): number {
  requireSupported(isCall(word));

  return pc + signed(word & 0x03ffffff, 26) * 4;
}

export function pageAddress(pc: number, word: number): number {
  requireSupported(isAdrp(word));
  const displacement = ((word >>> 5) & 0x7ffff) * 4 + ((word >>> 29) & 3);

  return Math.floor(pc / 4096) * 4096 + signed(displacement, 21) * 4096;
}

export function immediate(word: number): number {
  return (word >>> 10) & 0xfff;
}

export function calls(words: readonly number[], address: number): number[] {
  return words.flatMap((word, index) =>
    isCall(word) ? [branchTarget(address + index * 4, word)] : [],
  );
}

export function readVector(image: Arm64MachO, baseAddress: number, load: number): bigint[] {
  const data = image.slice(baseAddress + immediate(load) * 16, 16);

  return [data.readBigInt64LE(0), data.readBigInt64LE(8)];
}

export function vectors(image: Arm64MachO, words: readonly number[], address: number): bigint[][] {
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

function wideValue(word: number, registers: Map<number, Arm64Value>): void {
  const register = word & 31;
  const value = ((word >>> 5) & 0xffff) * 2 ** (((word >>> 21) & 3) * 16);
  const op = masked(word, 0x7f800000);

  if (op === 0x52800000) {
    registers.set(register, { kind: "integer", value });
  } else {
    registers.delete(register);
  }
}

// Register 31 is SP as an address base. x29 is callee-saved and only written by the prologue,
// so an untracked x29 still names one fixed frame.
function baseValue(source: number, registers: ReadonlyMap<number, Arm64Value>) {
  if (source === stackPointer) {
    return { kind: "stack" as const, value: 0 };
  }

  return (
    registers.get(source) ??
    (source === framePointer ? { kind: "frame" as const, value: 0 } : undefined)
  );
}

// ADD/SUB (immediate), 64-bit.
function addValue(word: number, registers: Map<number, Arm64Value>): void {
  const base = baseValue((word >>> 5) & 31, registers);
  const register = word & 31;

  if (base === undefined || register === stackPointer) {
    registers.delete(register);

    return;
  }

  const shift = (word & (1 << 22)) === 0 ? 0 : 12;
  const offset = immediate(word) << shift;
  const sign = (word & (1 << 30)) === 0 ? 1 : -1;
  registers.set(register, { kind: base.kind, value: base.value + sign * offset });
}

function copyValue(word: number, registers: Map<number, Arm64Value>): void {
  const register = word & 31;
  const source = registers.get((word >>> 16) & 31);

  if (source === undefined) {
    registers.delete(register);
  } else {
    registers.set(register, source);
  }
}

// STRB (unsigned offset) or STURB (signed 9-bit offset).
function storeOffset(word: number): number {
  return masked(word, 0xffc00000) === 0x39000000
    ? immediate(word)
    : signed((word >>> 12) & 0x1ff, 9);
}

function storeByte(
  word: number,
  registers: Map<number, Arm64Value>,
  memory: Map<string, number>,
): void {
  const base = baseValue((word >>> 5) & 31, registers);

  if (!isLocal(base)) {
    return;
  }

  const slot = memorySlot(base.kind, base.value + storeOffset(word));
  const value = registers.get(word & 31);

  if (value?.kind === "integer" && value.value >= 0 && value.value <= 255) {
    memory.set(slot, value.value);
  } else {
    memory.delete(slot);
  }
}

function interpretWord(
  word: number,
  pc: number,
  registers: Map<number, Arm64Value>,
  memory: Map<string, number>,
): void {
  if (isAdrp(word)) {
    registers.set(word & 31, { kind: "address", value: pageAddress(pc, word) });
  } else if (masked(word, 0xbf800000) === 0x91000000) {
    addValue(word, registers);
  } else if (masked(word, 0x7f800000) === 0x52800000 || masked(word, 0x7f800000) === 0x72800000) {
    wideValue(word, registers);
  } else if (masked(word, 0xffe0ffe0) === 0xaa0003e0) {
    copyValue(word, registers);
  } else if (masked(word, 0xffc00000) === 0x39000000 || masked(word, 0xffe00c00) === 0x38000000) {
    storeByte(word, registers, memory);
  }
}

// Track constants only within straight-line code.
export function trackCalls(
  words: readonly number[],
  address: number,
  visit: (target: number, registers: ReadonlyMap<number, Arm64Value>, memory: Arm64Memory) => void,
): void {
  const registers = new Map<number, Arm64Value>();
  const memory = new Map<string, number>();

  words.forEach((word, index) => {
    const pc = address + index * 4;

    if (isCall(word)) {
      visit(branchTarget(pc, word), registers, memory);

      // The callee may overwrite x0 to x18.
      for (let register = 0; register <= 18; register += 1) {
        registers.delete(register);
      }
    } else {
      interpretWord(word, pc, registers, memory);
    }
  });
}
