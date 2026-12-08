import {
  readAddress,
  requireRange,
  requireSupported,
  sliceSegment,
  type Segment,
} from "./segments.ts";

interface MachSection {
  address: number;
  offset: number;
  size: number;
}

function requireSection(segment: Segment, section: MachSection): void {
  const fileDelta = section.offset - segment.offset;
  const virtualDelta = section.address - segment.address;

  requireSupported(
    fileDelta >= 0 &&
      virtualDelta === fileDelta &&
      section.size <= segment.fileSize - fileDelta &&
      section.size <= segment.size - virtualDelta,
  );
}

function name(bytes: Buffer, offset: number): string {
  return (
    bytes
      .subarray(offset, offset + 16)
      .toString("latin1")
      .split("\0", 1)[0] ?? ""
  );
}

interface NamedSection extends MachSection {
  segment: Segment;
  segmentName: string;
  name: string;
}

export class Arm64MachO {
  readonly texts: readonly MachSection[];
  private readonly segments: Segment[] = [];
  private readonly sections: NamedSection[] = [];

  constructor(readonly bytes: Buffer) {
    requireRange(bytes, 0, 32);
    requireSupported(bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x0100000c);
    const count = bytes.readUInt32LE(16);
    const end = 32 + bytes.readUInt32LE(20);
    requireRange(bytes, 32, end - 32);
    let cursor = 32;

    for (let i = 0; i < count; i += 1) {
      requireRange(bytes, cursor, 8);
      const size = bytes.readUInt32LE(cursor + 4);
      requireSupported(size >= 8 && cursor + size <= end);

      if (bytes.readUInt32LE(cursor) === 0x19) {
        this.readSegment(cursor, size);
      }

      cursor += size;
    }

    requireSupported(cursor === end);
    // Requires exactly one __TEXT,__text section.
    this.find("__TEXT", "__text");
    this.texts = this.sections
      .filter((section) => section.name === "__text")
      .map((section) => {
        const checked = this.checked(section);
        requireSupported(checked.address % 4 === 0 && checked.size % 4 === 0);

        return checked;
      });
  }

  private readSegment(cursor: number, size: number): void {
    requireSupported(size >= 72);
    const bytes = this.bytes;
    const segmentName = name(bytes, cursor + 8);

    const segment = {
      address: readAddress(bytes, cursor + 24),
      size: readAddress(bytes, cursor + 32),
      offset: readAddress(bytes, cursor + 40),
      fileSize: readAddress(bytes, cursor + 48),
    };

    requireRange(bytes, segment.offset, segment.fileSize);
    requireSupported(segment.fileSize <= segment.size);
    requireSupported(Number.isSafeInteger(segment.address + segment.size));
    this.segments.push(segment);
    const count = bytes.readUInt32LE(cursor + 64);
    requireSupported(72 + count * 80 <= size);

    for (let i = 0; i < count; i += 1) {
      const section = cursor + 72 + i * 80;

      // Split __TEXT.N segments still label their sections as __TEXT.
      this.sections.push({
        segment,
        segmentName,
        name: name(bytes, section),
        address: readAddress(bytes, section + 32),
        size: readAddress(bytes, section + 40),
        offset: bytes.readUInt32LE(section + 48),
      });
    }
  }

  // Zero-fill sections have no file data, so check only the selected section.
  private checked(section: NamedSection): MachSection {
    requireRange(this.bytes, section.offset, section.size);
    requireSection(section.segment, section);

    return { address: section.address, size: section.size, offset: section.offset };
  }

  private find(segmentName: string, sectionName: string): MachSection {
    const matches = this.sections.filter(
      (section) => section.segmentName === segmentName && section.name === sectionName,
    );

    requireSupported(matches.length === 1);

    return this.checked(matches[0]!);
  }

  section(segmentName: string, sectionName: string): Buffer {
    const selected = this.find(segmentName, sectionName);

    return this.bytes.subarray(selected.offset, selected.offset + selected.size);
  }

  slice(address: number, size: number): Buffer {
    return sliceSegment(this.bytes, this.segments, address, size);
  }

  textContaining(address: number): MachSection {
    const matches = this.texts.filter(
      (text) => address >= text.address && address < text.address + text.size,
    );

    requireSupported(matches.length === 1);

    return matches[0]!;
  }

  words(address: number, count: number): number[] {
    const size = count * 4;
    requireSupported(
      address % 4 === 0 &&
        this.texts.some(
          (text) => address >= text.address && size <= text.size - (address - text.address),
        ),
    );

    const bytes = this.slice(address, count * 4);

    return Array.from({ length: count }, (_, index) => bytes.readUInt32LE(index * 4));
  }
}
