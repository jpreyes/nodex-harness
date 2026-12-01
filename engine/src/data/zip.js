// Minimal ZIP reader (stored and deflate entries), enough for the CR2 bulk files.
// No dependencies: central directory parsed by hand, data inflated with zlib as a stream.

import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { createInflateRaw } from "node:zlib";

/** @param {string} path @returns {{ name: string, method: number, offset: number, csize: number, usize: number }[]} */
export function zipEntries(path) {
  const buf = readFileSync(path);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${path}: not a ZIP file`);
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`${path}: bad central directory`);
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    out.push({ name: buf.toString("utf8", p + 46, p + 46 + nl), method, offset, csize, usize });
    p += 46 + nl + xl + cl;
  }
  return out;
}

/** Readable stream with the uncompressed bytes of one entry. @param {string} path @param {string} name */
export function zipStream(path, name) {
  const e = zipEntries(path).find((x) => x.name === name || x.name.endsWith(`/${name}`));
  if (!e) throw new Error(`${path}: no entry ${name}`);
  const buf = readFileSync(path);
  if (buf.readUInt32LE(e.offset) !== 0x04034b50) throw new Error(`${path}: bad local header for ${name}`);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const data = Readable.from([buf.subarray(start, start + e.csize)]);
  if (e.method === 0) return data;
  if (e.method === 8) return data.pipe(createInflateRaw());
  throw new Error(`${path}: compression method ${e.method} not supported`);
}

/** Whole entry as text (for the small files). @param {string} path @param {string} name */
export async function zipText(path, name) {
  const chunks = [];
  for await (const c of zipStream(path, name)) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}
