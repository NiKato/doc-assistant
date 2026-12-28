/**
 * Writes a zip file piece by piece, so that it can be larger than the memory. Each file in it is whole in memory once.
 * With the 64-bit records for more than 4 GB or 65,535 files; every current program opens those.
 */
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";

const deflate = promisify(deflateRaw);

export interface ZipEntry {
  /** With forward slashes. */
  name: string;
  content: Buffer | string;
  modified?: Date;
}

const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const UTF8_NAMES = 0x0800;
const [STORE, DEFLATE] = [0, 8];

/** Two-second steps since 1980, without a time zone: UTC here. */
function dosTime(d: Date): number {
  const year = Math.min(Math.max(d.getUTCFullYear(), 1980), 2107);
  return (((year - 1980) << 25) | ((d.getUTCMonth() + 1) << 21) | (d.getUTCDate() << 16) | (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)) >>> 0;
}

export async function* zip(entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>): AsyncGenerator<Buffer> {
  const directory: Buffer[] = [];
  const names = new Set<string>();
  let offset = 0;

  for await (const entry of entries) {
    const name = Buffer.from(unique(entry.name, names), "utf8");
    const content = Buffer.from(entry.content as Buffer);
    const packed = (await deflate(content)) as Buffer;
    // Word files and PDFs are packed already.
    const [method, data] = packed.length < content.length ? [DEFLATE, packed] : [STORE, content];

    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed to open it
    common.writeUInt16LE(UTF8_NAMES, 2);
    common.writeUInt16LE(method, 4);
    common.writeUInt32LE(dosTime(entry.modified ?? new Date()), 6);
    common.writeUInt32LE(crc32(content), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(content.length, 18);
    common.writeUInt16LE(name.length, 22);

    const local = Buffer.concat([signature(0x04034b50), common, name]);
    yield local;
    yield data;

    const far = offset >= MAX32;
    const extra = Buffer.alloc(far ? 12 : 0);
    if (far) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(offset), 4);
      common.writeUInt16LE(45, 0);
    }
    common.writeUInt16LE(extra.length, 24);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(far ? MAX32 : offset, 10);
    directory.push(Buffer.concat([signature(0x02014b50), Buffer.from([45, 0]), common, tail, name, extra]));
    offset += local.length + data.length;
  }

  const size = directory.reduce((n, d) => n + d.length, 0);
  const count = directory.length;
  for (const d of directory) yield d;
  if (count >= MAX16 || offset >= MAX32 || size >= MAX32) {
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeBigUInt64LE(44n, 4);
    end64.writeUInt16LE(45, 12);
    end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(count), 24);
    end64.writeBigUInt64LE(BigInt(count), 32);
    end64.writeBigUInt64LE(BigInt(size), 40);
    end64.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + size), 8);
    locator.writeUInt32LE(1, 16);
    yield Buffer.concat([end64, locator]);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(count, MAX16), 8);
  end.writeUInt16LE(Math.min(count, MAX16), 10);
  end.writeUInt32LE(Math.min(size, MAX32), 12);
  end.writeUInt32LE(Math.min(offset, MAX32), 16);
  yield end;
}

function signature(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

/** Names that differ only in capitals are one file on a Mac or in Windows, and one would replace the other. */
function unique(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf(".") > name.lastIndexOf("/") ? name.lastIndexOf(".") : name.length;
  let free = name;
  for (let n = 2; taken.has(free.normalize("NFC").toLowerCase()); n++) free = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  taken.add(free.normalize("NFC").toLowerCase());
  return free;
}
