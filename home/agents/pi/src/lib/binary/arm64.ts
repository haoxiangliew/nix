import type { Arm64MachO } from "./macho.ts";

import { requireSupported } from "./segments.ts";

export type Pattern = readonly (readonly [value: number, mask: number])[];

export interface Arm64Value {
  kind: "integer" | "address" | "stack";
  value: number;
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

export function isAdrp(word: number): boolean {
  return masked(word, 0x9f000000) === 0x90000000;
}

export function isCall(word: number): boolean {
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

function addValue(word: number, registers: Map<number, Arm64Value>): void {
  const source = (word >>> 5) & 31;
  const base = source === 31 ? { kind: "stack" as const, value: 0 } : registers.get(source);
  const register = word & 31;

  if (base === undefined) {
    registers.delete(register);

    return;
  }

  const shift = (word & (1 << 22)) === 0 ? 0 : 12;
  registers.set(register, { kind: base.kind, value: base.value + (immediate(word) << shift) });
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

function storeByte(
  word: number,
  registers: Map<number, Arm64Value>,
  stack: Map<number, number>,
): void {
  const value = registers.get(word & 31);

  if (value?.kind === "integer" && value.value >= 0 && value.value <= 255) {
    stack.set(immediate(word), value.value);
  } else {
    stack.delete(immediate(word));
  }
}

function interpretWord(
  word: number,
  pc: number,
  registers: Map<number, Arm64Value>,
  stack: Map<number, number>,
): void {
  if (isAdrp(word)) {
    registers.set(word & 31, { kind: "address", value: pageAddress(pc, word) });
  } else if (masked(word, 0xff800000) === 0x91000000) {
    addValue(word, registers);
  } else if (masked(word, 0x7f800000) === 0x52800000 || masked(word, 0x7f800000) === 0x72800000) {
    wideValue(word, registers);
  } else if (masked(word, 0xffe0ffe0) === 0xaa0003e0) {
    copyValue(word, registers);
  } else if (masked(word, 0xffc003e0) === 0x390003e0) {
    storeByte(word, registers, stack);
  }
}

// Track constants only within straight-line code.
export function trackCalls(
  words: readonly number[],
  address: number,
  visit: (
    target: number,
    registers: ReadonlyMap<number, Arm64Value>,
    stack: ReadonlyMap<number, number>,
  ) => void,
): void {
  const registers = new Map<number, Arm64Value>();
  const stack = new Map<number, number>();

  words.forEach((word, index) => {
    const pc = address + index * 4;

    if (isCall(word)) {
      visit(branchTarget(pc, word), registers, stack);

      // The callee may overwrite x0 to x18.
      for (let register = 0; register <= 18; register += 1) {
        registers.delete(register);
      }
    } else {
      interpretWord(word, pc, registers, stack);
    }
  });
}
