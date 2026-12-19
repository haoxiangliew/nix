import { posix } from "node:path";

import { X64Elf } from "./elf.ts";
import { Arm64MachO } from "./macho.ts";
import { readAddress } from "./segments.ts";

// Each module has six offset and length pairs, then four bytes for encoding, loader, format and side.
// Optional records follow in flag order.
// https://raw.githubusercontent.com/oven-sh/bun/ff812d42052bc5fece7521cff1965320f5f638a5/src/standalone_graph/StandaloneModuleGraph.rs
// https://raw.githubusercontent.com/oven-sh/bun/ff812d42052bc5fece7521cff1965320f5f638a5/src/standalone_graph/compiled_program.rs
const recordBytes = 52;
const offsetsBytes = 32;
const knownFlagBits = 0x7fff;
const sourceHashesFlag = 1 << 5;
const builtinBytecodeFlag = 1 << 6;
const bytecodeStringTableFlag = 1 << 7;
const startupModuleCountFlag = 1 << 8;
const moduleInfoStringTableFlag = 1 << 9;

// Pi cannot read prelinked graphs, runtime options or linked bytecode.
const unreadRecordFlags = (1 << 11) | (1 << 12) | (1 << 13);

const compiledProgramFlag = 1 << 14;
const trailer = Buffer.from("\n---- Bun! ----\n");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function requireGraph(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("Claude CLI embedded module table is unsupported. Request blocked.");
  }
}

function region(graph: Buffer, start: number, length: number): Buffer {
  requireGraph(start <= graph.length && length <= graph.length - start);

  return graph.subarray(start, start + length);
}

function pointer(graph: Buffer, offset: number, terminator = 0): Buffer {
  const start = graph.readUInt32LE(offset);
  const length = graph.readUInt32LE(offset + 4);
  const value = region(graph, start, length);

  if (terminator && (length || start)) {
    requireGraph(region(graph, start + length, terminator).every((byte) => byte === 0));
  }

  return value;
}

function modulePath(bytes: Buffer): string {
  const path = decoder.decode(bytes);
  requireGraph(
    path.startsWith("/$bunfs/root/") && !path.includes("\0") && posix.normalize(path) === path,
  );

  return path;
}

function moduleName(graph: Buffer, table: Buffer, offset: number): string {
  const record = table.byteOffset - graph.byteOffset + offset;

  for (let field = 0; field < 48; field += 8) {
    pointer(graph, record + field);
  }

  const path = modulePath(pointer(graph, record, 1));
  const encoding = table[offset + 48]!;
  const loader = table[offset + 49]!;
  const format = table[offset + 50]!;
  const side = table[offset + 51]!;
  requireGraph(encoding <= 2 && loader <= 21 && format <= 2 && side <= 1);
  pointer(graph, record + 8, encoding === 2 ? 2 : 1);
  pointer(graph, record + 40, 1);

  return path;
}

function checkModules(graph: Buffer, table: Buffer): void {
  requireGraph(table.length > 0 && table.length % recordBytes === 0);
  const names = new Set<string>();

  for (let offset = 0; offset < table.length; offset += recordBytes) {
    const name = moduleName(graph, table, offset);
    requireGraph(!names.has(name));
    names.add(name);
  }
}

function u32(graph: Buffer, offset: number): number {
  requireGraph(offset + 4 <= graph.length);

  return graph.readUInt32LE(offset);
}

function recordsEnd(graph: Buffer, table: Buffer, flags: number): number {
  requireGraph((flags & unreadRecordFlags) === 0);
  let cursor = table.byteOffset - graph.byteOffset + table.length;

  if ((flags & sourceHashesFlag) !== 0) {
    cursor += (table.length / recordBytes) * 4;
  }

  if ((flags & builtinBytecodeFlag) !== 0) {
    cursor += 4 + u32(graph, cursor) * 12;
  }

  if ((flags & bytecodeStringTableFlag) !== 0) {
    cursor += 8;
  }

  if ((flags & startupModuleCountFlag) !== 0) {
    cursor += 4;
  }

  if ((flags & moduleInfoStringTableFlag) !== 0) {
    cursor += 8;
  }

  return cursor;
}

function compiledProgram(graph: Buffer, table: Buffer, flags: number): Buffer {
  const record = recordsEnd(graph, table, flags);
  requireGraph(record + 16 <= graph.length);
  const image = pointer(graph, record);
  requireGraph(image.length > 0);

  return image;
}

function parseGraph(bytes: Buffer): Buffer {
  requireGraph(bytes.length >= offsetsBytes + trailer.length);
  const offsets = bytes.length - offsetsBytes - trailer.length;
  requireGraph(bytes.subarray(offsets + offsetsBytes).equals(trailer));
  const flags = bytes.readUInt32LE(offsets + 28);
  requireGraph(readAddress(bytes, offsets) === offsets && (flags & ~knownFlagBits) === 0);
  const contents = bytes.subarray(0, offsets);
  const table = region(contents, bytes.readUInt32LE(offsets + 8), bytes.readUInt32LE(offsets + 12));
  requireGraph(bytes.readUInt32LE(offsets + 16) < table.length / recordBytes);
  const argv = region(contents, bytes.readUInt32LE(offsets + 20), bytes.readUInt32LE(offsets + 24));
  requireGraph(region(contents, argv.byteOffset - contents.byteOffset + argv.length, 1)[0] === 0);

  checkModules(contents, table);

  if ((flags & compiledProgramFlag) === 0) {
    throw new Error("Claude CLI binary isn't a Bun compiled program. Request blocked.");
  }

  return compiledProgram(contents, table, flags);
}

function payload(bytes: Buffer): Buffer {
  requireGraph(bytes.length >= 4);

  switch (bytes.readUInt32LE(0)) {
    case 0xfeedfacf: {
      // Bun splits one graph across three adjacent file sections.
      const image = new Arm64MachO(bytes);
      const head = image.section("__BUN", "__bun_data");
      const code = image.section("__BUN_CODE", "__bun_code");
      const tail = image.section("__BUN_DATA", "__bun_data");
      requireGraph(head.length >= 8 && code.length > 0 && tail.length > 0);
      requireGraph(head.byteOffset + head.length === code.byteOffset);
      requireGraph(code.byteOffset + code.length === tail.byteOffset);
      const start = head.byteOffset - bytes.byteOffset;

      return bytes.subarray(start, start + head.length + code.length + tail.length);
    }

    case 0x464c457f:
      return new X64Elf(bytes).fileSection(".bun");
    default:
      throw new Error("Claude CLI module container is unsupported. Request blocked.");
  }
}

export function readCompiledProgram(bytes: Buffer): Buffer {
  const blob = payload(bytes);
  requireGraph(blob.length >= 8);
  const length = readAddress(blob, 0);
  requireGraph(length <= blob.length - 8);

  return parseGraph(blob.subarray(8, 8 + length));
}
