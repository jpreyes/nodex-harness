// The terrain surface of a CAD plan (HIDRO-CONTRACT §4.12). koi-flow builds the metric DEM of the
// chosen layers (js/koi/bati/interp.js construirDEMmetrico: a 3DFACE TIN rasterised by barycentric
// interpolation, or contours and points burned into the grid and Laplace-filled); here we add what an
// engineering surface needs on top: the real coverage of the plan (the filled grid is a rectangle),
// its outline, the exact CRS map, and the fusion with a base surface for the floodplains.

import { importKoi } from "../koi.js";
import { distanceTo, fillEnclosed, outlineRings, simplify, ringArea, NODATA } from "./grid.js";

export const INTERP_MODULE = "js/koi/bati/interp.js";
export const PLACE_MODULE = "js/koi/bati/place.js";
let mods = null;
async function koi() {
  mods ??= { interp: await importKoi(INTERP_MODULE), place: await importKoi(PLACE_MODULE) };
  return mods;
}

const STRUCTURE_RE = /(puente|vereda|berma|solera|muro|baranda|tubo|pilar|\bpila|estrib|losa|tablero|calzada|cerco|poste|marco|vi[ñn]eta|cajet|grilla|perfil|secci|pelo|agua|water|espejo|edific|casa|construc)/i;

/**
 * Terrain layers suggested for a plan: koi-flow's sugerirCapas (geometry whose vertices mostly carry
 * z, or numeric elevation texts) minus the layers whose name says they are structures, water surface,
 * annotations or section lines. Returns { layers, koi, excluded: [{ name, why }] }.
 */
export function suggestLayers(parsed, sugerirCapas) {
  const s = sugerirCapas(parsed);
  const excluded = [];
  const layers = s.terreno.filter((n) => {
    if (STRUCTURE_RE.test(n)) { excluded.push({ name: n, why: "el nombre de la capa sugiere estructura, agua, texto o secciones" }); return false; }
    return true;
  });
  return { layers, koi: s.terreno, excluded };
}

const allZero = (e) => e.puntos.length > 0 && e.puntos.every((p) => p.z === 0);
/** A LINE enters the surface as a breakline when both ends carry an elevation. */
const lineWithZ = (e) => e.tipo === "linea" && e.puntos.length === 2 && e.puntos.every((p) => Number.isFinite(p.z) && p.z !== 0);

/** Counts of what the chosen layers contribute. */
export function layerCounts(parsed, layers, useText) {
  const sel = new Set(layers);
  const n = { faces: 0, polylines: 0, points: 0, blocks: 0, lines: 0, lines_used: 0, texts: 0, texts_used: 0, zero_z: 0, vertices: 0 };
  for (const e of parsed.entidades) {
    if (!sel.has(e.capa)) continue;
    if (e.tipo === "texto") { n.texts++; if (useText && Number.isFinite(e.valor)) n.texts_used++; continue; }
    if (e.tipo === "linea") { n.lines++; if (lineWithZ(e)) n.lines_used++; else continue; }
    else if (allZero(e)) { n.zero_z++; continue; }
    else if (e.tipo === "cara") n.faces++; else if (e.tipo === "polilinea") n.polylines++; else if (e.tipo === "punto") { if (e.bloque) n.blocks++; else n.points++; }
    n.vertices += e.puntos.length;
  }
  return n;
}

/**
 * What koi-flow's surface builder is given: LINEs with z at both ends as two-vertex breaklines (koi-flow
 * leaves LINE out), and no geometry whose every vertex is at z = 0 (2D drawing on a terrain layer).
 */
export function surfaceView(parsed, layers) {
  const sel = new Set(layers);
  const entidades = [];
  for (const e of parsed.entidades) {
    if (!sel.has(e.capa)) continue;
    if (e.tipo === "linea") { if (lineWithZ(e)) entidades.push({ ...e, tipo: "polilinea", linea: true }); continue; }
    if (e.tipo !== "texto" && allZero(e)) continue;
    entidades.push(e);
  }
  return { ...parsed, entidades };
}

/**
 * Build the metric surface of the chosen layers with koi-flow and its coverage.
 * @param {any} parsed parseDXF output @param {string[]} layers
 * @param {{ method?: "auto"|"tin"|"contours", cell_m?: number, coverage_m?: number, useText?: boolean, maxNodes?: number, raw?: boolean }} o raw: the entities as given (a survey base)
 */
export async function buildCadSurface(parsed, layers, o = {}) {
  const { interp } = await koi();
  const metodo = o.method === "contours" ? "curvas" : o.method === "tin" ? "tin" : "auto";
  // koi-flow's LINE entities are not part of its surface: those with z go in as breaklines (surfaceView)
  const demM = interp.construirDEMmetrico(o.raw ? parsed : surfaceView(parsed, layers), layers, { paso: o.cell_m, metodo, usarCotasTexto: !!o.useText, maxNodos: o.maxNodes ?? 4_000_000, iters: o.iters });
  const { nx, ny, dx, dy, mask } = demM;
  const method = demM.metodo === "tin" ? "tin" : "contours";
  // data nodes: the rasterised TIN (mask 1) or the burned contours and points (mask 2)
  const data = new Uint8Array(nx * ny);
  for (let i = 0; i < data.length; i++) data[i] = method === "tin" ? (mask[i] === 1 ? 1 : 0) : (mask[i] === 2 ? 1 : 0);
  const cell = Math.max(dx, dy);
  const R = o.coverage_m ?? (method === "tin" ? 2 * cell : Math.max(3 * cell, 20));
  // closing (dilate R, erode R) and enclosed holes filled: the plan's coverage
  const dData = distanceTo(data, nx, ny, dx, dy);
  const dil = new Uint8Array(nx * ny);
  for (let i = 0; i < dil.length; i++) dil[i] = dData[i] <= R + 1e-9 ? 1 : 0;
  // erosion with the grid edge as outside: pad by one node
  const px = nx + 2, py = ny + 2, outside = new Uint8Array(px * py);
  for (let r = 0; r < py; r++) for (let c = 0; c < px; c++) outside[r * px + c] = r === 0 || c === 0 || r === py - 1 || c === px - 1 ? 1 : dil[(r - 1) * nx + (c - 1)] ? 0 : 1;
  const dOut = distanceTo(outside, px, py, dx, dy);
  let cov = new Uint8Array(nx * ny);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) cov[r * nx + c] = (data[r * nx + c] || dOut[(r + 1) * px + (c + 1)] > R + 1e-9) ? 1 : 0;
  cov = fillEnclosed(cov, nx, ny);
  let n = 0;
  for (const v of cov) n += v;
  return { demM, method, requested: o.method ?? "auto", coverage: cov, coverage_m: R, cell, coveredNodes: n, area_m2: n * dx * dy };
}

/** Inward distance (m) from each covered node to the coverage edge (the grid edge counts as edge). */
export function inwardDistance(cov, nx, ny, dx, dy) {
  const px = nx + 2, py = ny + 2, out = new Uint8Array(px * py);
  for (let r = 0; r < py; r++) for (let c = 0; c < px; c++) out[r * px + c] = r === 0 || c === 0 || r === py - 1 || c === px - 1 ? 1 : cov[(r - 1) * nx + (c - 1)] ? 0 : 1;
  const d = distanceTo(out, px, py, dx, dy);
  const res = new Float32Array(nx * ny);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) res[r * nx + c] = cov[r * nx + c] ? Math.max(0, d[(r + 1) * px + (c + 1)] - Math.min(dx, dy) / 2) : 0;
  return res;
}

/** Outline of the coverage in CAD coordinates: rings simplified to about one cell. */
export function coverageOutline(surf) {
  const { demM, coverage } = surf;
  const rings = outlineRings(coverage, demM.nx, demM.ny)
    .map((r) => r.map(([c, rr]) => [demM.x0 + c * demM.dx, demM.y0 + rr * demM.dy]))
    .map((r) => simplify(r, surf.cell))
    .filter((r) => r.length >= 4 && Math.abs(ringArea(r)) > 4 * surf.cell * surf.cell);
  return rings.sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
}

/** Bilinear value of a node grid (row 0 = y0, the south edge) at CAD (x, y); null outside. */
function nodeValue(g, arr, x, y) {
  const fx = (x - g.x0) / g.dx, fy = (y - g.y0) / g.dy;
  if (fx < 0 || fy < 0 || fx > g.nx - 1 || fy > g.ny - 1) return null;
  const c0 = Math.min(g.nx - 2, Math.floor(fx)), r0 = Math.min(g.ny - 2, Math.floor(fy)), tx = fx - c0, ty = fy - r0;
  return arr[r0 * g.nx + c0] * (1 - tx) * (1 - ty) + arr[r0 * g.nx + c0 + 1] * tx * (1 - ty) + arr[(r0 + 1) * g.nx + c0] * (1 - tx) * ty + arr[(r0 + 1) * g.nx + c0 + 1] * tx * ty;
}

/**
 * Fuse the CAD surface with a base grid on the target grid (WGS84 UTM, row 0 = north). Inside the
 * coverage the plan governs; within `feather_m` of its edge the two blend linearly with the inward
 * distance (koi-flow's fusion law, w = clamp(d / feather, 0, 1), but on the real coverage instead of
 * the plan's bounding rectangle); outside it, the base. Returns the z and weight bands and the CAD −
 * base differences in the blend band.
 * @param {any} surf buildCadSurface output @param {{ inv: (X: number, Y: number) => number[] }} map CAD↔target
 * @param {{ x0: number, y1: number, cell: number, width: number, height: number }} T target grid
 * @param {Float32Array|null} base target-grid base (NODATA where none) @param {{ feather_m: number, dz: number, base_dz: number|"auto" }} o
 */
export async function fuse(surf, map, T, base, o) {
  const { place } = await koi();
  const { demM } = surf;
  const W = T.width, H = T.height;
  const dIn = inwardDistance(surf.coverage, demM.nx, demM.ny, demM.dx, demM.dy);
  const wNode = new Float32Array(dIn.length);
  for (let i = 0; i < dIn.length; i++) wNode[i] = surf.coverage[i] ? (o.feather_m > 0 ? Math.min(1, dIn[i] / o.feather_m) : 1) : 0;
  const zc = new Float32Array(W * H).fill(NaN), w = new Float32Array(W * H);
  const edgeDiffs = [];
  const edgeBand = 3 * surf.cell; // where the two surfaces meet
  for (let r = 0; r < H; r++) {
    const Y = T.y1 - (r + 0.5) * T.cell;
    for (let c = 0; c < W; c++) {
      const X = T.x0 + (c + 0.5) * T.cell;
      const [x, y] = map.inv(X, Y);
      const i = r * W + c;
      const fx = (x - demM.x0) / demM.dx, fy = (y - demM.y0) / demM.dy;
      if (fx < -0.5 || fy < -0.5 || fx > demM.nx - 0.5 || fy > demM.ny - 0.5) continue;
      const nr = Math.min(demM.ny - 1, Math.max(0, Math.round(fy))), nc = Math.min(demM.nx - 1, Math.max(0, Math.round(fx)));
      if (!surf.coverage[nr * demM.nx + nc]) continue;
      const wi = nodeValue(demM, wNode, x, y) ?? wNode[nr * demM.nx + nc];
      zc[i] = place.elevAtMetrico(demM, x, y, o.dz);
      w[i] = Math.max(wi, o.feather_m > 0 ? 0 : 1);
      if (base && base[i] !== NODATA && Number.isFinite(base[i]) && dIn[nr * demM.nx + nc] <= edgeBand) edgeDiffs.push(zc[i] - base[i]);
    }
  }
  const edge = robustStats(edgeDiffs);
  edge.ring_m = edgeBand;
  const baseDz = o.base_dz === "auto" ? edge.median ?? 0 : o.base_dz ?? 0;
  const z = new Float32Array(W * H).fill(NODATA);
  let nCad = 0, nBase = 0, nNone = 0;
  for (let i = 0; i < z.length; i++) {
    const hasC = Number.isFinite(zc[i]);
    const hasB = base != null && base[i] !== NODATA && Number.isFinite(base[i]);
    const b = hasB ? base[i] + baseDz : null;
    if (hasC && hasB) { z[i] = w[i] * zc[i] + (1 - w[i]) * b; }
    else if (hasC) { z[i] = zc[i]; w[i] = 1; }
    else if (hasB) { z[i] = b; w[i] = 0; }
    else { w[i] = 0; nNone++; continue; }
    if (w[i] >= 0.5) nCad++; else nBase++;
  }
  // the plan's own surface (before the blend), for sections that keep their floodplains (profiles splice)
  const zcad = new Float32Array(W * H);
  for (let i = 0; i < zc.length; i++) zcad[i] = Number.isFinite(zc[i]) ? zc[i] : NODATA;
  return { z, w, zcad, edge, baseDz, counts: { cad: nCad, base: nBase, nodata: nNone } };
}

/**
 * Robust statistics of differences: median, the 10/25/75/90 % quantiles, the median absolute deviation
 * and its normal-consistent sigma (1.4826·MAD). Null fields when there is no difference.
 * @param {number[]} d
 */
export function robustStats(d) {
  const a = [...d].sort((x, y) => x - y);
  const q = (f) => (a.length ? a[Math.min(a.length - 1, Math.floor(f * a.length))] : null);
  const median = q(0.5);
  const dev = a.map((v) => Math.abs(v - median)).sort((x, y) => x - y);
  const mad = dev.length ? dev[Math.floor(0.5 * dev.length)] : null;
  return { n: a.length, median, p10: q(0.1), p25: q(0.25), p75: q(0.75), p90: q(0.9), mad, sigma: mad == null ? null : 1.4826 * mad };
}

export { NODATA };
