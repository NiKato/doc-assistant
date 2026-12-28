// A QR code (ISO/IEC 18004) as rows of true and false: text as UTF-8 bytes, error correction level M.
// Made here, because the text is a secret: it must not go to a service that draws such codes.
"use strict";

/** For each version from 1: error correction bytes in a block, and the number of blocks. */
const QR_EC_BYTES = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const QR_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

function qrCode(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = QR_BLOCKS.findIndex((_, i) => bytes.length <= qrDataBytes(i + 1) - (i + 1 < 10 ? 2 : 3)) + 1;
  if (!version) throw new Error("This text is too long for a QR code.");
  const size = version * 4 + 17;
  const [dark, fixed] = [0, 0].map(() => Array.from({ length: size }, () => Array(size).fill(false)));
  const set = (x, y, on) => {
    dark[y][x] = on;
    fixed[y][x] = true;
  };

  // The parts that are the same in every code of this size.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const far = Math.max(Math.abs(dx), Math.abs(dy));
        const [x, y] = [cx + dx, cy + dy];
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, far !== 2 && far !== 4);
      }
    }
  }
  const at = qrAlignment(version, size);
  for (const [i, cx] of at.entries()) {
    for (const [j, cy] of at.entries()) {
      if ((!i && !j) || (!i && j === at.length - 1) || (i === at.length - 1 && !j)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const format = (mask) => {
    let rest = mask; // level M is 00
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i < 6; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0); // keeps the place; the real one follows with the mask
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b, on] = [size - 11 + (i % 3), Math.floor(i / 3), ((bits >>> i) & 1) === 1];
      set(a, b, on);
      set(b, a, on);
    }
  }

  // The text, in a zigzag from the bottom right.
  const words = qrWords(bytes, version);
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (fixed[y][x] || i >= words.length * 8) continue;
        dark[y][x] = ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }

  // Of the eight masks, the one that is easiest to read.
  const flip = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && QR_MASKS[mask](x, y)) dark[y][x] = !dark[y][x];
  };
  let best = [0, Infinity];
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    format(mask);
    const penalty = qrPenalty(dark);
    if (penalty < best[1]) best = [mask, penalty];
    flip(mask);
  }
  flip(best[0]);
  format(best[0]);
  return dark;
}

const QR_MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** All bytes that fit, error correction included. */
function qrAllBytes(version) {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (version >= 7) bits -= 36;
  }
  return bits >>> 3;
}
const qrDataBytes = (version) => qrAllBytes(version) - QR_EC_BYTES[version - 1] * QR_BLOCKS[version - 1];

function qrAlignment(version, size) {
  if (version === 1) return [];
  const n = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2;
  return [6, ...Array.from({ length: n - 1 }, (_, i) => size - 7 - (n - 2 - i) * step)];
}

/** The text's bytes in blocks, each with its error correction, interleaved. */
function qrWords(bytes, version) {
  const bits = [];
  const put = (value, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const room = qrDataBytes(version);
  put(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);

  const [count, ecBytes, all] = [QR_BLOCKS[version - 1], QR_EC_BYTES[version - 1], qrAllBytes(version)];
  const shortBlocks = count - (all % count);
  const shortData = Math.floor(all / count) - ecBytes;
  const divisor = qrDivisor(ecBytes);
  const blocks = [];
  for (let i = 0, from = 0; i < count; i++) {
    const own = data.slice(from, (from += shortData + (i < shortBlocks ? 0 : 1)));
    blocks.push({ own, ec: qrRemainder(own, divisor) });
  }
  const out = [];
  for (let i = 0; i <= shortData; i++) for (const b of blocks) if (i < b.own.length) out.push(b.own[i]);
  for (let i = 0; i < ecBytes; i++) for (const b of blocks) out.push(b.ec[i]);
  return out;
}

/** Multiplication in GF(2^8), with the polynomial QR codes use. */
function qrTimes(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = ((z << 1) ^ ((z >>> 7) * 0x11d)) ^ (((y >>> i) & 1) * x);
  return z;
}
function qrDivisor(degree) {
  const out = Array(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) out[j] = qrTimes(out[j], root) ^ (out[j + 1] ?? 0);
    root = qrTimes(root, 2);
  }
  return out;
}
function qrRemainder(data, divisor) {
  const out = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ out.shift();
    out.push(0);
    divisor.forEach((d, i) => (out[i] ^= qrTimes(d, factor)));
  }
  return out;
}

/** The standard's measure of how confusing a pattern is. */
function qrPenalty(dark) {
  const size = dark.length;
  let penalty = 0;
  for (const lines of [dark, dark.map((_, x) => dark.map((row) => row[x]))]) {
    for (const line of lines) {
      const text = line.map((on) => (on ? "1" : "0")).join("");
      for (const run of text.match(/0{5,}|1{5,}/g) || []) penalty += run.length - 2;
      for (let i = 0; i + 11 <= size; i++) if (["10111010000", "00001011101"].includes(text.slice(i, i + 11))) penalty += 40;
    }
  }
  for (let y = 0; y + 1 < size; y++) for (let x = 0; x + 1 < size; x++) if (dark[y][x] === dark[y][x + 1] && dark[y][x] === dark[y + 1][x] && dark[y][x] === dark[y + 1][x + 1]) penalty += 3;
  const share = dark.flat().filter(Boolean).length / (size * size);
  return penalty + Math.floor(Math.abs(share * 20 - 10)) * 10;
}
