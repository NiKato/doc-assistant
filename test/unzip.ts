import { crc32, inflateRawSync } from "node:zlib";
import { expect } from "vitest";

/** Reads it the way other programs do: from the end, by the directory. */
export function unzip(file: Buffer): Map<string, Buffer> {
  const end = file.length - 22;
  expect(file.readUInt32LE(end)).toBe(0x06054b50);
  const out = new Map<string, Buffer>();
  let at = file.readUInt32LE(end + 16);
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    expect(file.readUInt32LE(at)).toBe(0x02014b50);
    const [method, sum, packed, size, nameLength, extra, offset] = [file.readUInt16LE(at + 10), file.readUInt32LE(at + 16), file.readUInt32LE(at + 20), file.readUInt32LE(at + 24), file.readUInt16LE(at + 28), file.readUInt16LE(at + 30), file.readUInt32LE(at + 42)];
    const name = file.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    expect(file.readUInt32LE(offset)).toBe(0x04034b50);
    expect(file.subarray(offset + 30, offset + 30 + file.readUInt16LE(offset + 26)).toString("utf8")).toBe(name);
    const from = offset + 30 + file.readUInt16LE(offset + 26) + file.readUInt16LE(offset + 28);
    const data = file.subarray(from, from + packed);
    const content = method === 8 ? inflateRawSync(data) : data;
    expect([content.length, crc32(content)], name).toEqual([size, sum]);
    out.set(name, content);
    at += 46 + nameLength + extra;
  }
  expect(at).toBe(end);
  return out;
}
