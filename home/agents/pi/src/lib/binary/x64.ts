import {
  Decoder,
  DecoderOptions,
  FlowControl,
  InstructionInfoFactory,
  MemorySizeExt,
  Mnemonic,
  OpAccess,
  OpKind,
  Register,
  RegisterExt,
  RoundingControl,
  type Instruction as DecodedInstruction,
} from "iced-x86";

import type { X64Elf } from "./elf.ts";

import { requireSupported } from "./segments.ts";

const argumentRegisters = [
  Register.RDI,
  Register.RSI,
  Register.RDX,
  Register.RCX,
  Register.R8,
  Register.R9,
];

const callerSaved = [
  Register.RAX,
  Register.RCX,
  Register.RDX,
  Register.RSI,
  Register.RDI,
  Register.R8,
  Register.R9,
  Register.R10,
  Register.R11,
];

const written = new Set([
  OpAccess.Write,
  OpAccess.CondWrite,
  OpAccess.ReadWrite,
  OpAccess.ReadCondWrite,
]);

type Operand =
  | { kind: "register"; register: Register }
  | { kind: "immediate"; value: bigint }
  | { kind: "branch"; address: number }
  | Memory;

export interface Memory {
  kind: "memory";
  base: Register;
  index: Register;
  displacement: number;
  size: number;
}

export interface Instruction {
  address: number;
  next: number;
  mnemonic: Mnemonic;
  flow: FlowControl;
  operands: readonly Operand[];
  writes: readonly Register[];
  memoryWrite: boolean;
}

function decodeOperand(instruction: DecodedInstruction, index: number): Operand | undefined {
  const kind = instruction.opKind(index);

  if (kind === OpKind.Register) {
    return { kind: "register", register: instruction.opRegister(index) };
  }

  if (kind === OpKind.Memory) {
    const displacement = Number(instruction.memoryDisplacement);

    return Number.isSafeInteger(displacement)
      ? {
          kind: "memory",
          base: instruction.memoryBase,
          index: instruction.memoryIndex,
          displacement,
          size: MemorySizeExt.size(instruction.memorySize),
        }
      : undefined;
  }

  if (kind === OpKind.NearBranch64) {
    const address = Number(instruction.nearBranchTarget);

    return Number.isSafeInteger(address) ? { kind: "branch", address } : undefined;
  }

  return kind >= OpKind.Immediate8 && kind <= OpKind.Immediate32to64
    ? { kind: "immediate", value: instruction.immediate(index) }
    : undefined;
}

function plainPrefixes(instruction: DecodedInstruction): boolean {
  return (
    !instruction.hasLockPrefix &&
    !instruction.hasRepPrefix &&
    !instruction.hasRepnePrefix &&
    (instruction.segmentPrefix === Register.None || instruction.mnemonic === Mnemonic.Nop)
  );
}

function plainEvex(instruction: DecodedInstruction): boolean {
  return (
    instruction.opMask === Register.None &&
    !instruction.zeroingMasking &&
    instruction.roundingControl === RoundingControl.None &&
    !instruction.suppressAllExceptions
  );
}

function decodeOperands(instruction: DecodedInstruction): Operand[] | undefined {
  const operands: Operand[] = [];

  for (let index = 0; index < instruction.opCount; index += 1) {
    const operand = decodeOperand(instruction, index);

    if (operand === undefined) {
      return undefined;
    }

    operands.push(operand);
  }

  return operands;
}

function copyInstruction(
  instruction: DecodedInstruction,
  factory: InstructionInfoFactory,
): Instruction | undefined {
  if (instruction.isInvalid || !plainPrefixes(instruction) || !plainEvex(instruction)) {
    return undefined;
  }

  const operands = decodeOperands(instruction);

  if (operands === undefined) {
    return undefined;
  }

  const info = factory.info(instruction);
  const registers = info.usedRegisters();

  try {
    return {
      address: Number(instruction.ip),
      next: Number(instruction.nextIP),
      mnemonic: instruction.mnemonic,
      flow: instruction.flowControl,
      operands,
      writes: registers
        .filter((register) => written.has(register.access))
        .map((register) => RegisterExt.fullRegister(register.register)),
      memoryWrite: operands.some(
        (operand, index) => operand.kind === "memory" && written.has(info.opAccess(index)),
      ),
    };
  } finally {
    registers.forEach((register) => register.free());
    info.free();
  }
}

// Copy decoded values before freeing WebAssembly objects.
function decodeNext(decoder: Decoder, factory: InstructionInfoFactory): Instruction | undefined {
  const decoded = decoder.decode();

  try {
    return copyInstruction(decoded, factory);
  } finally {
    decoded.free();
  }
}

function withDecoder<T>(
  bytes: Buffer,
  use: (decoder: Decoder, factory: InstructionInfoFactory) => T,
): T {
  const decoder = new Decoder(64, bytes, DecoderOptions.None);
  const factory = new InstructionInfoFactory();

  try {
    return use(decoder, factory);
  } finally {
    factory.free();
    decoder.free();
  }
}

export function decodeX64(
  bytes: Buffer,
  address: number,
  stop: (instruction: Instruction) => boolean = () => false,
): Instruction[] | undefined {
  return withDecoder(bytes, (decoder, factory) => {
    decoder.ip = BigInt(address);
    const result: Instruction[] = [];

    while (decoder.canDecode) {
      const instruction = decodeNext(decoder, factory);

      if (instruction === undefined) {
        return undefined;
      }

      result.push(instruction);

      if (stop(instruction)) {
        break;
      }
    }

    return result;
  });
}

export function decodeSignificant(
  bytes: Buffer,
  address: number,
  count: number,
): Instruction[] | undefined {
  let found = 0;

  const instructions = decodeX64(bytes, address, (instruction) => {
    found += instruction.mnemonic === Mnemonic.Nop ? 0 : 1;

    return found === count;
  });

  return found === count ? instructions : undefined;
}

export function requireCode(instructions: Instruction[] | undefined): Instruction[] {
  requireSupported(instructions !== undefined);

  return instructions;
}

export type Value =
  | { kind: "integer"; value: bigint }
  | { kind: "stack"; base: Register; offset: number }
  | { kind: "slot"; address: number };

export interface Call {
  instruction: Instruction;
  target: Value | undefined;
  arguments: readonly (Value | undefined)[];
  stack: ReadonlyMap<string, number>;
}

export interface Store {
  instruction: Instruction;
  memory: Memory;
  value: Value | undefined;
}

interface Analysis {
  calls: Call[];
  stores: Store[];
}

export function stackKey(base: Register, offset: number): string {
  return `${base}:${offset}`;
}

export function isStack(memory: Memory): boolean {
  return [Register.RBP, Register.RSP].includes(memory.base) && memory.index === Register.None;
}

function registerValue(
  register: Register,
  registers: ReadonlyMap<Register, Value>,
): Value | undefined {
  const value = registers.get(register) ?? registers.get(RegisterExt.fullRegister(register));

  if (value?.kind !== "integer") {
    return RegisterExt.size(register) === 8 ? value : undefined;
  }

  const high =
    !registers.has(register) &&
    [Register.AH, Register.BH, Register.CH, Register.DH].includes(register);

  return {
    kind: "integer",
    value: BigInt.asUintN(RegisterExt.size(register) * 8, value.value >> (high ? 8n : 0n)),
  };
}

function clearRegisters(registers: Map<Register, Value>, clobbered: readonly Register[]): void {
  for (const register of registers.keys()) {
    if (clobbered.includes(RegisterExt.fullRegister(register))) {
      registers.delete(register);
    }
  }
}

// Resolve the stack slot before the instruction overwrites the register.
function storeMemory(
  operand: Operand | undefined,
  registers: ReadonlyMap<Register, Value>,
): Memory | undefined {
  if (operand?.kind !== "memory") {
    return undefined;
  }

  const base = registers.get(operand.base);

  return operand.index === Register.None && base?.kind === "stack"
    ? { ...operand, base: base.base, displacement: base.offset + operand.displacement }
    : operand;
}

function operandValue(
  operand: Operand | undefined,
  registers: ReadonlyMap<Register, Value>,
): Value | undefined {
  if (operand?.kind === "immediate") {
    return { kind: "integer", value: operand.value };
  }

  if (operand?.kind === "branch") {
    return { kind: "integer", value: BigInt(operand.address) };
  }

  if (operand?.kind === "register") {
    return registerValue(operand.register, registers);
  }

  if (operand?.kind === "memory" && operand.base === Register.RIP) {
    return { kind: "slot", address: operand.displacement };
  }

  return undefined;
}

function leaValue(memory: Operand | undefined): Value | undefined {
  if (memory?.kind !== "memory") {
    return undefined;
  }

  if (isStack(memory)) {
    return { kind: "stack", base: memory.base, offset: memory.displacement };
  }

  if (memory.base === Register.RIP) {
    return { kind: "integer", value: BigInt(memory.displacement) };
  }

  return undefined;
}

function resultValue(
  instruction: Instruction,
  registers: ReadonlyMap<Register, Value>,
): Value | undefined {
  const [destination, source] = instruction.operands;

  if (instruction.mnemonic === Mnemonic.Mov) {
    return operandValue(source, registers);
  }

  if (instruction.mnemonic === Mnemonic.Lea) {
    return leaValue(source);
  }

  if (
    instruction.mnemonic === Mnemonic.Xor &&
    destination?.kind === "register" &&
    source?.kind === "register" &&
    destination.register === source.register
  ) {
    return { kind: "integer", value: 0n };
  }

  return undefined;
}

// A write narrower than 32 bits leaves the upper bits unknown.
function writeRegister(
  registers: Map<Register, Value>,
  destination: Operand | undefined,
  value: Value | undefined,
): void {
  if (destination?.kind !== "register" || value === undefined) {
    return;
  }

  const size = RegisterExt.size(destination.register);

  if (size < 8 && value.kind !== "integer") {
    return;
  }

  registers.set(
    size < 4 ? destination.register : RegisterExt.fullRegister(destination.register),
    value.kind === "integer"
      ? { kind: "integer", value: BigInt.asUintN(size * 8, value.value) }
      : value,
  );
}

function writeStack(stack: Map<string, number>, memory: Memory, value: Value | undefined): void {
  if (!isStack(memory)) {
    return;
  }

  for (let index = 0; index < memory.size; index += 1) {
    const key = stackKey(memory.base, memory.displacement + index);
    stack.delete(key);

    if (value?.kind === "integer") {
      stack.set(key, Number((value.value >> BigInt(index * 8)) & 255n));
    }
  }
}

// Only track straight-line code. Unknown writes invalidate earlier values.
export function analyzeX64(instructions: readonly Instruction[]): Analysis {
  const registers = new Map<Register, Value>();
  const stack = new Map<string, number>();
  const calls: Call[] = [];
  const stores: Store[] = [];

  for (const instruction of instructions) {
    if ([FlowControl.Call, FlowControl.IndirectCall].includes(instruction.flow)) {
      calls.push({
        instruction,
        target: operandValue(instruction.operands[0], registers),
        arguments: argumentRegisters.map((register) => registers.get(register)),
        stack: new Map(stack),
      });

      clearRegisters(registers, callerSaved);
      continue;
    }

    const value = resultValue(instruction, registers);
    const destination = instruction.operands[0];
    const memory = storeMemory(destination, registers);
    clearRegisters(registers, instruction.writes);
    writeRegister(registers, destination, value);

    if (memory !== undefined && instruction.memoryWrite) {
      stores.push({ instruction, memory, value });
      writeStack(stack, memory, value);
    }
  }

  return { calls, stores };
}

export function requireBranchTargets(image: X64Elf, code: readonly Instruction[]): void {
  const addresses = new Set(code.map((instruction) => instruction.address));
  const start = code[0]!.address;
  const end = code.at(-1)!.next;

  for (const instruction of code) {
    for (const operand of instruction.operands) {
      if (operand.kind === "branch") {
        const { address } = operand;
        requireSupported(image.executable(address));
        requireSupported(addresses.has(address) || address < start || address >= end);
      }
    }
  }
}

function successors(instruction: Instruction): number[] {
  if ([FlowControl.Return, FlowControl.Interrupt].includes(instruction.flow)) {
    return [];
  }

  if ([FlowControl.ConditionalBranch, FlowControl.UnconditionalBranch].includes(instruction.flow)) {
    const target = instruction.operands[0];
    requireSupported(target?.kind === "branch");

    return instruction.flow === FlowControl.UnconditionalBranch
      ? [target.address]
      : [target.address, instruction.next];
  }

  requireSupported(
    [FlowControl.Next, FlowControl.Call, FlowControl.IndirectCall].includes(instruction.flow),
  );

  return [instruction.next];
}

// Stop at returns, traps and branches outside [entry, end).
export function reachableCode(image: X64Elf, entry: number, end: number): Instruction[] {
  const text = image.textContaining(entry);
  const textEnd = text.address + text.fileSize;
  const limit = Math.min(end, textEnd);
  const pending = new Set([entry]);
  const decoded = new Map<number, Instruction>();
  // An instruction that starts before the limit can extend up to 15 bytes past it.
  const bytes = image.code(entry, Math.min(textEnd, limit + 15) - entry);

  withDecoder(bytes, (decoder, factory) => {
    while (pending.size > 0) {
      const current = Math.min(...pending);
      pending.delete(current);

      if (current < entry || current >= limit || decoded.has(current)) {
        continue;
      }

      decoder.position = current - entry;
      decoder.ip = BigInt(current);
      requireSupported(decoder.canDecode);
      const instruction = decodeNext(decoder, factory);

      requireSupported(instruction !== undefined);
      requireSupported(decoded.size < 2048);
      decoded.set(current, instruction);
      successors(instruction).forEach((address) => pending.add(address));
    }
  });

  const body = [...decoded.values()].toSorted((left, right) => left.address - right.address);
  requireSupported(
    body.every((instruction, index) => index === 0 || body[index - 1]!.next <= instruction.address),
  );

  return body;
}

export function integer(value: Value | undefined): number {
  requireSupported(value?.kind === "integer");
  const result = Number(value.value);
  requireSupported(Number.isSafeInteger(result) && result >= 0);

  return result;
}
