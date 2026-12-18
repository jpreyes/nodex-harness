// Basin map as a PNG, without dependencies: the basin polygon from the watershed run's
// basin.geojson, its main channel, the outlet, a scale bar and a north arrow, on a local
// equirectangular projection (fine at basin scale). The figure caption states the bar length,
// since the raster carries no text.

import { deflateSync } from "node:zlib";
import { crc32 } from "./zip-writer.js";

const C = {
  bg: [255, 255, 255], fill: [214, 230, 242], edge: [31, 78, 107], channel: [46, 134, 193],
  outlet: [192, 57, 43], bar: [40, 40, 40], frame: [180, 190, 198], grid: [236, 240, 243],
};

export class Raster {
  constructor(w, h) { this.w = w; this.h = h; this.px = Buffer.alloc(w * h * 3, 255); }
  set(x, y, c) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3; this.px[i] = c[0]; this.px[i + 1] = c[1]; this.px[i + 2] = c[2];
  }
  disc(cx, cy, r, c) { for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r) this.set(cx + x, cy + y, c); }
  line(x0, y0, x1, y1, c, wid = 1) {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    const r = Math.max(0, Math.floor(wid / 2));
    for (let k = 0; k <= n; k++) { const t = k / n; this.disc(x0 + t * (x1 - x0), y0 + t * (y1 - y0), r, c); }
  }
  rect(x0, y0, x1, y1, c) { for (let y = Math.round(y0); y <= Math.round(y1); y++) for (let x = Math.round(x0); x <= Math.round(x1); x++) this.set(x, y, c); }
  /** Even-odd scanline fill of one or more rings (pixel coordinates). */
  fill(rings, c) {
    for (let y = 0; y < this.h; y++) {
      const yc = y + 0.5, xs = [];
      for (const ring of rings) for (let i = 0; i < ring.length - 1; i++) {
        const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.ceil(xs[k] - 0.5); x <= Math.floor(xs[k + 1] - 0.5); x++) this.set(x, y, c);
    }
  }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) { raw[y * (this.w * 3 + 1)] = 0; this.px.copy(raw, y * (this.w * 3 + 1) + 1, y * this.w * 3, (y + 1) * this.w * 3); }
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0); ihdr.writeUInt32BE(this.h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
  }
}

const niceLength = (m) => { const p = 10 ** Math.floor(Math.log10(m)); return [1, 2, 5, 10].map((k) => k * p).filter((v) => v <= m).pop() ?? p; };

/**
 * @param {any} geojson FeatureCollection from the watershed run (roles basin, main_channel, outlet)
 * @param {{ width?: number, height?: number }} [o]
 * @returns {{ png: Buffer, width: number, height: number, scaleBar_m: number, extent_km: [number, number] } | null}
 */
export function basinMap(geojson, { width = 1400, height = 1050 } = {}) {
  const feats = geojson?.features ?? [];
  const basin = feats.find((f) => f.properties?.role === "basin") ?? feats.find((f) => /Polygon/.test(f.geometry?.type));
  if (!basin) return null;
  const polys = basin.geometry.type === "Polygon" ? [basin.geometry.coordinates] : basin.geometry.coordinates;
  const channel = feats.find((f) => f.properties?.role === "main_channel")?.geometry;
  const outlet = feats.find((f) => f.properties?.role === "outlet")?.geometry?.coordinates;

  const all = polys.flat(2);
  const lon0 = all.reduce((a, p) => a + p[0], 0) / all.length, lat0 = all.reduce((a, p) => a + p[1], 0) / all.length;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180), ky = 110574;
  const proj = ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky];
  const xy = all.map(proj);
  const minX = Math.min(...xy.map((p) => p[0])), maxX = Math.max(...xy.map((p) => p[0]));
  const minY = Math.min(...xy.map((p) => p[1])), maxY = Math.max(...xy.map((p) => p[1]));
  const pad = 0.08, spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
  const scale = Math.min((width * (1 - 2 * pad)) / spanX, (height * (1 - 2 * pad)) / spanY); // px per m
  const ox = (width - spanX * scale) / 2, oy = (height - spanY * scale) / 2;
  const px = (ll) => { const [x, y] = proj(ll); return [ox + (x - minX) * scale, height - (oy + (y - minY) * scale)]; };

  const r = new Raster(width, height);
  // 1 km grid for orientation
  const gridM = niceLength(Math.max(spanX, spanY) / 6);
  for (let gx = Math.ceil((minX - ox / scale) / gridM) * gridM; ox + (gx - minX) * scale < width; gx += gridM) { const X = ox + (gx - minX) * scale; if (X >= 0) r.line(X, 0, X, height - 1, C.grid, 1); }
  for (let gy = Math.ceil((minY - oy / scale) / gridM) * gridM; oy + (gy - minY) * scale < height; gy += gridM) { const Y = height - (oy + (gy - minY) * scale); if (Y >= 0) r.line(0, Y, width - 1, Y, C.grid, 1); }

  const rings = polys.flatMap((poly) => poly.map((ring) => ring.map(px)));
  r.fill(rings, C.fill);
  if (channel) {
    const lines = channel.type === "LineString" ? [channel.coordinates] : channel.coordinates;
    for (const ln of lines) for (let i = 1; i < ln.length; i++) { const a = px(ln[i - 1]), b = px(ln[i]); r.line(a[0], a[1], b[0], b[1], C.channel, 4); }
  }
  for (const ring of rings) for (let i = 1; i < ring.length; i++) r.line(ring[i - 1][0], ring[i - 1][1], ring[i][0], ring[i][1], C.edge, 4);
  if (outlet) { const [x, y] = px(outlet); r.disc(x, y, 13, [255, 255, 255]); r.disc(x, y, 10, C.outlet); }

  // scale bar (bottom left): 4 alternating segments
  const barM = niceLength((width * 0.28) / scale), barPx = barM * scale;
  const bx = width * 0.05, by = height * 0.93;
  r.rect(bx - 3, by - 11, bx + barPx + 3, by + 11, [255, 255, 255]);
  for (let k = 0; k < 4; k++) r.rect(bx + (k * barPx) / 4, by - 7, bx + ((k + 1) * barPx) / 4, by + 7, k % 2 ? [255, 255, 255] : C.bar);
  r.line(bx, by - 7, bx + barPx, by - 7, C.bar, 2); r.line(bx, by + 7, bx + barPx, by + 7, C.bar, 2);
  r.line(bx, by - 7, bx, by + 7, C.bar, 2); r.line(bx + barPx, by - 7, bx + barPx, by + 7, C.bar, 2);
  // north arrow (top right): filled triangle
  const nx = width * 0.93, ny = height * 0.07, s = 34;
  for (let y = 0; y <= 2 * s; y++) { const half = (y / (2 * s)) * (s * 0.6); r.line(nx - half, ny + y, nx + half, ny + y, y < s ? C.bar : [140, 140, 140], 1); }
  // frame
  r.line(0, 0, width - 1, 0, C.frame, 2); r.line(0, height - 1, width - 1, height - 1, C.frame, 2);
  r.line(0, 0, 0, height - 1, C.frame, 2); r.line(width - 1, 0, width - 1, height - 1, C.frame, 2);
  return { png: r.png(), width, height, scaleBar_m: barM, grid_m: gridM, extent_km: [spanX / 1000, spanY / 1000] };
}
