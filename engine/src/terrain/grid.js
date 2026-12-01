// Raster helpers for the terrain op (HIDRO-CONTRACT §4.12), no dependencies: a GeoTIFF writer and
// reader for float32 grids in a projected EPSG (deflate strips, one or more bands), a PNG writer
// for the map overlay, an exact Euclidean distance transform, and marching squares for the outline
// of a mask. Grids are row-major; a GeoTIFF's row 0 is its north edge.

import { deflateSync, inflateSync } from "node:zlib";

export const NODATA = -9999;

// ------------------------------------------------------------------ GeoTIFF

const TYPE = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, DOUBLE: 12 };
const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 12: 8 };

/**
 * A float32 GeoTIFF (little-endian, planar bands, deflate strips, PixelIsArea).
 * @param {{ width: number, height: number, bands: Float32Array[], epsg: number, x0: number, y1: number, cell: number,
 *           nodata?: number, descriptions?: string[] }} g x0, y1: west and north edges; bands row 0 = north
 */
export function writeGeoTiff(g) {
  const { width: W, height: H, bands, epsg, x0, y1, cell } = g;
  const spp = bands.length;
  const rps = Math.max(1, Math.min(H, Math.floor(65536 / (W * 4)) || 1));
  const nStrips = Math.ceil(H / rps);
  const strips = [];
  for (const band of bands) {
    if (band.length !== W * H) throw new Error("writeGeoTiff: band size");
    for (let s = 0; s < nStrips; s++) {
      const r0 = s * rps, r1 = Math.min(H, r0 + rps);
      const raw = Buffer.from(band.buffer, band.byteOffset + r0 * W * 4, (r1 - r0) * W * 4);
      strips.push(deflateSync(raw));
    }
  }
  const meta = `<GDALMetadata>${(g.descriptions ?? []).map((d, i) => `<Item name="DESCRIPTION" sample="${i}" role="description">${d.replace(/[<>&]/g, "")}</Item>`).join("")}</GDALMetadata>\0`;
  const nodata = `${g.nodata ?? NODATA}\0`;
  const geoKeys = [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, epsg, 3076, 0, 1, 9001];
  /** @type {[number, number, number[]|string][]} */
  const tags = [
    [256, TYPE.LONG, [W]], [257, TYPE.LONG, [H]], [258, TYPE.SHORT, Array(spp).fill(32)], [259, TYPE.SHORT, [8]],
    [262, TYPE.SHORT, [1]], [273, TYPE.LONG, Array(strips.length).fill(0)], [277, TYPE.SHORT, [spp]], [278, TYPE.LONG, [rps]],
    [279, TYPE.LONG, strips.map((b) => b.length)], [284, TYPE.SHORT, [2]],
    ...(spp > 1 ? [[338, TYPE.SHORT, Array(spp - 1).fill(0)]] : []),
    [339, TYPE.SHORT, Array(spp).fill(3)],
    [33550, TYPE.DOUBLE, [cell, cell, 0]], [33922, TYPE.DOUBLE, [0, 0, 0, x0, y1, 0]],
    [34735, TYPE.SHORT, geoKeys], [42112, TYPE.ASCII, meta], [42113, TYPE.ASCII, nodata],
  ];
  // layout: header (8) · IFD · tag values · strips
  const ifdSize = 2 + tags.length * 12 + 4;
  let off = 8 + ifdSize;
  const valOff = [];
  for (const [, type, v] of tags) {
    const n = typeof v === "string" ? Buffer.byteLength(v, "latin1") : v.length;
    const bytes = n * SIZE[type];
    if (bytes > 4) { valOff.push(off); off += bytes + (bytes % 2); } else valOff.push(null);
  }
  const stripOff = [];
  for (const s of strips) { stripOff.push(off); off += s.length; }
  tags[5][2] = stripOff;
  const out = Buffer.alloc(off);
  out.write("II", 0, "latin1"); out.writeUInt16LE(42, 2); out.writeUInt32LE(8, 4);
  let p = 8;
  out.writeUInt16LE(tags.length, p); p += 2;
  const put = (type, v, at) => {
    if (typeof v === "string") { out.write(v, at, "latin1"); return; }
    v.forEach((x, i) => {
      if (type === TYPE.SHORT) out.writeUInt16LE(x, at + 2 * i);
      else if (type === TYPE.LONG) out.writeUInt32LE(x, at + 4 * i);
      else if (type === TYPE.DOUBLE) out.writeDoubleLE(x, at + 8 * i);
      else out.writeUInt8(x, at + i);
    });
  };
  tags.forEach(([tag, type, v], i) => {
    const n = typeof v === "string" ? Buffer.byteLength(v, "latin1") : v.length;
    out.writeUInt16LE(tag, p); out.writeUInt16LE(type, p + 2); out.writeUInt32LE(n, p + 4);
    if (valOff[i] == null) put(type, v, p + 8); else { out.writeUInt32LE(valOff[i], p + 8); put(type, v, valOff[i]); }
    p += 12;
  });
  out.writeUInt32LE(0, p);
  strips.forEach((s, i) => s.copy(out, stripOff[i]));
  return out;
}

/**
 * Read a float32 GeoTIFF (strips, deflate or none, chunky or planar; little-endian). Returns
 * { width, height, bands, epsg, x0, y1, cell, nodata }.
 * @param {Buffer} buf
 */
export function readGeoTiff(buf) {
  if (buf.toString("latin1", 0, 2) !== "II" || buf.readUInt16LE(2) !== 42) throw new Error("GeoTIFF: solo TIFF little-endian clásico");
  const ifd = buf.readUInt32LE(4);
  const n = buf.readUInt16LE(ifd);
  const tags = new Map();
  for (let i = 0; i < n; i++) {
    const p = ifd + 2 + 12 * i;
    const tag = buf.readUInt16LE(p), type = buf.readUInt16LE(p + 2), cnt = buf.readUInt32LE(p + 4);
    const bytes = cnt * (SIZE[type] ?? 1);
    const at = bytes > 4 ? buf.readUInt32LE(p + 8) : p + 8;
    let v;
    if (type === TYPE.ASCII) v = buf.toString("latin1", at, at + cnt).replace(/\0+$/, "");
    else {
      v = [];
      for (let k = 0; k < cnt; k++) {
        v.push(type === TYPE.SHORT ? buf.readUInt16LE(at + 2 * k) : type === TYPE.LONG ? buf.readUInt32LE(at + 4 * k) : type === TYPE.DOUBLE ? buf.readDoubleLE(at + 8 * k) : buf.readUInt8(at + k));
      }
    }
    tags.set(tag, v);
  }
  const W = tags.get(256)[0], H = tags.get(257)[0], spp = tags.get(277)?.[0] ?? 1;
  const comp = tags.get(259)?.[0] ?? 1, planar = tags.get(284)?.[0] ?? 1, rps = tags.get(278)?.[0] ?? H;
  if (tags.get(258)?.some((b) => b !== 32) || tags.get(339)?.some((f) => f !== 3)) throw new Error("GeoTIFF: se esperaba float32");
  if (![1, 8].includes(comp)) throw new Error(`GeoTIFF: compresión ${comp} no soportada`);
  const offs = tags.get(273), cnts = tags.get(279);
  const bands = Array.from({ length: spp }, () => new Float32Array(W * H));
  const nStrips = Math.ceil(H / rps);
  offs.forEach((o, i) => {
    let raw = buf.subarray(o, o + cnts[i]);
    if (comp === 8) raw = inflateSync(raw);
    const f = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
    if (planar === 2) {
      const b = Math.floor(i / nStrips), r0 = (i % nStrips) * rps;
      bands[b].set(f, r0 * W);
    } else {
      const r0 = i * rps;
      for (let k = 0; k < f.length / spp; k++) for (let b = 0; b < spp; b++) bands[b][r0 * W + k] = f[k * spp + b];
    }
  });
  const scale = tags.get(33550), tie = tags.get(33922), keys = tags.get(34735) ?? [];
  let epsg = null;
  for (let k = 4; k + 3 < keys.length; k += 4) if (keys[k] === 3072) epsg = keys[k + 3];
  const nd = tags.has(42113) ? Number(tags.get(42113)) : null;
  return { width: W, height: H, bands, epsg, cell: scale[0], x0: tie[3] - tie[0] * scale[0], y1: tie[4] + tie[1] * scale[1], nodata: Number.isFinite(nd) ? nd : null };
}

/**
 * Bilinear value between cell centres of band `b` at (x, y) in the grid's CRS; null on nodata or outside.
 * @param {{ width: number, height: number, bands: Float32Array[], x0: number, y1: number, cell: number, nodata: number|null }} g
 */
export function sampleGrid(g, x, y, b = 0) {
  const c = (x - g.x0) / g.cell - 0.5, r = (g.y1 - y) / g.cell - 0.5;
  const c0 = Math.floor(c), r0 = Math.floor(r);
  if (c0 < 0 || r0 < 0 || c0 + 1 >= g.width || r0 + 1 >= g.height) {
    // at the outer half cell, the nearest centre
    const cc = Math.round(c), rr = Math.round(r);
    if (cc < 0 || rr < 0 || cc >= g.width || rr >= g.height || c < -0.5 || r < -0.5 || c > g.width - 0.5 || r > g.height - 0.5) return null;
    const v = g.bands[b][rr * g.width + cc];
    return v === g.nodata || !Number.isFinite(v) ? null : v;
  }
  const d = g.bands[b], W = g.width;
  const q = [d[r0 * W + c0], d[r0 * W + c0 + 1], d[(r0 + 1) * W + c0], d[(r0 + 1) * W + c0 + 1]];
  if (q.some((v) => v === g.nodata || !Number.isFinite(v))) return null;
  const fc = c - c0, fr = r - r0;
  return q[0] * (1 - fc) * (1 - fr) + q[1] * fc * (1 - fr) + q[2] * (1 - fc) * fr + q[3] * fc * fr;
}

// ------------------------------------------------------------------ PNG

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** RGBA PNG. @param {number} W @param {number} H @param {Uint8Array} rgba */
export function writePng(W, H, rgba) {
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let r = 0; r < H; r++) { raw[r * (W * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + r * W * 4, W * 4).copy(raw, r * (W * 4 + 1) + 1); }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ------------------------------------------------------------------ distance transform

/** 1D squared distance transform (Felzenszwalb–Huttenlocher) with sample spacing h. */
function dt1(f, n, h, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    if (f[q] === Infinity) continue;
    if (f[v[k]] === Infinity) { v[k] = q; continue; }
    let s;
    for (;;) {
      const p = v[k];
      s = ((f[q] + (q * h) ** 2) - (f[p] + (p * h) ** 2)) / (2 * h * (q - p));
      if (s <= z[k] && k > 0) k--; else break;
    }
    if (s <= z[k]) { v[k] = q; z[k + 1] = Infinity; continue; }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  for (let q = 0, j = 0; q < n; q++) {
    if (f[v[0]] === Infinity) { d[q] = Infinity; continue; }
    while (z[j + 1] < q * h) j++;
    d[q] = (q * h - v[j] * h) ** 2 + f[v[j]];
  }
}

/**
 * Exact Euclidean distance (m) from each node to the nearest node where `src` is true.
 * @param {Uint8Array} src @param {number} nx @param {number} ny @param {number} dx @param {number} dy
 */
export function distanceTo(src, nx, ny, dx, dy) {
  const f = new Float64Array(nx * ny);
  for (let i = 0; i < f.length; i++) f[i] = src[i] ? 0 : Infinity;
  const m = Math.max(nx, ny);
  const buf = new Float64Array(m), out = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
  for (let c = 0; c < nx; c++) {
    for (let r = 0; r < ny; r++) buf[r] = f[r * nx + c];
    dt1(buf, ny, dy, out, v, z);
    for (let r = 0; r < ny; r++) f[r * nx + c] = out[r];
  }
  for (let r = 0; r < ny; r++) {
    for (let c = 0; c < nx; c++) buf[c] = f[r * nx + c];
    dt1(buf, nx, dx, out, v, z);
    for (let c = 0; c < nx; c++) f[r * nx + c] = Math.sqrt(out[c]);
  }
  return f;
}

/** Nodes not connected to the border through `false` nodes become true (fills enclosed holes). */
export function fillEnclosed(mask, nx, ny) {
  const seen = new Uint8Array(nx * ny), stack = [];
  const push = (i) => { if (!mask[i] && !seen[i]) { seen[i] = 1; stack.push(i); } };
  for (let c = 0; c < nx; c++) { push(c); push((ny - 1) * nx + c); }
  for (let r = 0; r < ny; r++) { push(r * nx); push(r * nx + nx - 1); }
  while (stack.length) {
    const i = stack.pop(), r = Math.floor(i / nx), c = i % nx;
    if (c > 0) push(i - 1); if (c < nx - 1) push(i + 1); if (r > 0) push(i - nx); if (r < ny - 1) push(i + nx);
  }
  const out = new Uint8Array(nx * ny);
  for (let i = 0; i < out.length; i++) out[i] = mask[i] || !seen[i] ? 1 : 0;
  return out;
}

// ------------------------------------------------------------------ outline

const SEGS = { 1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 5: [[3, 0], [1, 2]], 6: [[0, 2]], 7: [[3, 2]], 8: [[2, 3]], 9: [[0, 2]], 10: [[0, 1], [2, 3]], 11: [[1, 2]], 12: [[1, 3]], 13: [[0, 1]], 14: [[3, 0]] };

/**
 * Outline rings of a node mask (marching squares at 0.5, outside the grid = false), in grid index
 * coordinates [col, row]; each ring closed (first point repeated).
 * @param {Uint8Array} mask @param {number} nx @param {number} ny
 */
export function outlineRings(mask, nx, ny) {
  const at = (r, c) => (r < 0 || c < 0 || r >= ny || c >= nx ? 0 : mask[r * nx + c] ? 1 : 0);
  const adj = new Map();
  const key = (e, r, c) => (e === 0 ? `h${r},${c}` : e === 1 ? `v${r},${c + 1}` : e === 2 ? `h${r + 1},${c}` : `v${r},${c}`);
  const pt = (k) => { const [a, b] = k.slice(1).split(",").map(Number); return k[0] === "h" ? [b + 0.5, a] : [b, a + 0.5]; };
  const link = (a, b) => { (adj.get(a) ?? adj.set(a, []).get(a)).push(b); (adj.get(b) ?? adj.set(b, []).get(b)).push(a); };
  for (let r = -1; r < ny; r++) for (let c = -1; c < nx; c++) {
    const idx = at(r, c) | (at(r, c + 1) << 1) | (at(r + 1, c + 1) << 2) | (at(r + 1, c) << 3);
    for (const [a, b] of SEGS[idx] ?? []) link(key(a, r, c), key(b, r, c));
  }
  const used = new Set(), rings = [];
  for (const start of adj.keys()) {
    if (used.has(start)) continue;
    const ring = [start];
    used.add(start);
    let prev = null, cur = start;
    for (;;) {
      const next = (adj.get(cur) ?? []).find((k) => k !== prev && !used.has(k)) ?? null;
      if (!next) break;
      used.add(next); ring.push(next); prev = cur; cur = next;
    }
    if (ring.length >= 3) rings.push([...ring.map(pt), pt(ring[0])]);
  }
  return rings;
}

/** Douglas–Peucker simplification of an open or closed polyline [[x, y], …]. */
export function simplify(pts, tol) {
  if (pts.length <= 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const L = Math.hypot(bx - ax, by - ay);
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = L < 1e-12 ? Math.hypot(pts[i][0] - ax, pts[i][1] - ay) : Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Signed area of a ring (shoelace). */
export const ringArea = (ring) => { let s = 0; for (let i = 1; i < ring.length; i++) s += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1]; return s / 2; };
