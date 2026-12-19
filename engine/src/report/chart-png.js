// XY charts as PNG, without dependencies: filled polygons, lines, rectangles and marks in data
// coordinates, on axes with a grid and numbered ticks. The raster carries only numbers (a 5×7 digit
// font, decimal comma): what each axis and each colour means goes in the figure's caption.

import { Raster } from "./map-png.js";

const GLYPH = {
  0: "01110100011001110101110011000101110", 1: "00100011000010000100001000010001110", 2: "01110100010000100010001000100011111",
  3: "11110000010000101110000010000111110", 4: "00010001100101010010111110001000010", 5: "11111100001111000001000011000101110",
  6: "00110010001000011110100011000101110", 7: "11111000010001000100010000100001000", 8: "01110100011000101110100011000101110",
  9: "01110100011000101111000010001001100", "-": "00000000000000011111000000000000000", ",": "00000000000000000000001100010001000",
};
const INK = [70, 78, 86], GRID = [228, 232, 236], FRAME = [120, 128, 136];

class Plot extends Raster {
  constructor(w, h) { super(w, h); this.clip = null; }
  set(x, y, c) {
    if (this.clip) { const X = Math.round(x), Y = Math.round(y); if (X < this.clip[0] || Y < this.clip[1] || X > this.clip[2] || Y > this.clip[3]) return; }
    super.set(x, y, c);
  }
  dashed(x0, y0, x1, y1, c, wid, dash) {
    const len = Math.hypot(x1 - x0, y1 - y0); if (!len) return this.carry ?? 0;
    let at = 0, phase = this.carry ?? 0;
    while (at < len) {
      const on = phase < dash, left = (on ? dash : 2 * dash) - phase, step = Math.min(left, len - at);
      if (on) this.line(x0 + ((x1 - x0) * at) / len, y0 + ((y1 - y0) * at) / len, x0 + ((x1 - x0) * (at + step)) / len, y0 + ((y1 - y0) * (at + step)) / len, c, wid);
      at += step; phase = (phase + step) % (2 * dash);
    }
    this.carry = phase;
  }
  /** Text of digits; `anchor` is where (x, y) sits: "end" (right edge), "middle" or "start"; y is the vertical centre. */
  text(str, x, y, s, c, anchor = "start") {
    const w = str.length * 6 * s - s;
    let X = Math.round(anchor === "end" ? x - w : anchor === "middle" ? x - w / 2 : x);
    const Y = Math.round(y - 3.5 * s);
    for (const ch of str) {
      const g = GLYPH[ch === "−" ? "-" : ch];
      if (g) for (let r = 0; r < 7; r++) for (let k = 0; k < 5; k++) if (g[r * 5 + k] === "1") this.rect(X + k * s, Y + r * s, X + (k + 1) * s - 1, Y + (r + 1) * s - 1, c);
      X += 6 * s;
    }
  }
}

/** Tick values that read well (1, 2 or 5 × 10^n apart), about `n` of them across [lo, hi]. */
export function niceTicks(lo, hi, n = 6) {
  const span = hi - lo || Math.abs(hi) || 1, raw = span / n, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * p).find((v) => v >= raw) ?? 10 * p;
  const out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { step, ticks: out };
}
const tickText = (v, step) => { const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)); return v.toFixed(Math.min(d, 4)).replace(".", ",").replace(/^-/, "−"); };

/**
 * @param {{ width?: number, height?: number, logX?: boolean, xTicks?: number[],
 *   fills?: { pts: number[][], color: number[] }[],
 *   rects?: { x0: number, y0: number, x1: number, y1: number, color: number[] }[],
 *   lines?: { pts: number[][], color: number[], width?: number, dash?: number }[],
 *   marks?: { x: number, y: number, color: number[], r?: number }[] }} o  everything in data coordinates
 * @returns {{ png: Buffer, width: number, height: number } | null}
 */
export function chart({ width = 1600, height = 900, logX = false, xTicks, fills = [], rects = [], lines = [], marks = [] }) {
  const fx = (x) => (logX ? Math.log10(x) : x);
  const pts = [...fills.flatMap((f) => f.pts), ...lines.flatMap((l) => l.pts), ...marks.map((m) => [m.x, m.y]), ...rects.flatMap((q) => [[q.x0, q.y0], [q.x1, q.y1]])]
    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && (!logX || p[0] > 0));
  if (pts.length < 2) return null;
  let x0 = Math.min(...pts.map((p) => fx(p[0]))), x1 = Math.max(...pts.map((p) => fx(p[0])));
  let y0 = Math.min(...pts.map((p) => p[1])), y1 = Math.max(...pts.map((p) => p[1]));
  if (x1 === x0) { x0 -= 0.5; x1 += 0.5; }
  if (y1 === y0) { y0 -= 0.5; y1 += 0.5; }
  const padY = (y1 - y0) * 0.06; y0 -= padY; y1 += padY;
  if (logX) { const padX = (x1 - x0) * 0.04; x0 -= padX; x1 += padX; }
  const S = 4, L = 190, R = 70, T = 30, B = 80;
  const X = (x) => L + ((fx(x) - x0) / (x1 - x0)) * (width - L - R), Y = (y) => height - B - ((y - y0) / (y1 - y0)) * (height - T - B);
  const r = new Plot(width, height);
  const xt = logX ? { step: 1, ticks: (xTicks ?? []).filter((v) => v > 0) } : niceTicks(x0, x1, 8);
  const yt = niceTicks(y0, y1, 6);
  for (const v of xt.ticks) { const px = logX ? X(v) : L + ((v - x0) / (x1 - x0)) * (width - L - R); r.line(px, T, px, height - B, GRID, 1); r.text(tickText(v, xt.step), px, height - B + 34, S, INK, "middle"); }
  for (const v of yt.ticks) { const py = Y(v); r.line(L, py, width - R, py, GRID, 1); r.text(tickText(v, yt.step), L - 16, py, S, INK, "end"); }
  r.clip = [L, T, width - R, height - B];
  for (const f of fills) r.fill([[...f.pts, f.pts[0]].map((p) => [X(p[0]), Y(p[1])])], f.color);
  for (const q of rects) r.rect(X(Math.min(q.x0, q.x1)), Y(Math.max(q.y0, q.y1)), X(Math.max(q.x0, q.x1)), Y(Math.min(q.y0, q.y1)), q.color);
  for (const l of lines) {
    r.carry = 0;
    for (let i = 1; i < l.pts.length; i++) {
      const a = l.pts[i - 1], b = l.pts[i];
      if (l.dash) r.dashed(X(a[0]), Y(a[1]), X(b[0]), Y(b[1]), l.color, l.width ?? 4, l.dash);
      else r.line(X(a[0]), Y(a[1]), X(b[0]), Y(b[1]), l.color, l.width ?? 4);
    }
  }
  for (const m of marks) { r.disc(X(m.x), Y(m.y), (m.r ?? 9) + 3, [255, 255, 255]); r.disc(X(m.x), Y(m.y), m.r ?? 9, m.color); }
  r.clip = null;
  r.line(L, T, L, height - B, FRAME, 2); r.line(L, height - B, width - R, height - B, FRAME, 2);
  r.line(width - R, T, width - R, height - B, FRAME, 2); r.line(L, T, width - R, T, FRAME, 2);
  return { png: r.png(), width, height };
}
