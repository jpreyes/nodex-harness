// The CAD plan placed for its surface (HIDRO-CONTRACT §4.12), shared by the terrain op and the viewer's
// preview: the blocks read with the case's elevation tag, X and Y swapped when the case says so or when
// the plan reads as (northing, easting) near the site, the CRS given or detected, and a lon/lat plan
// projected to the WGS84 UTM of its zone. Each automatic step is returned with its basis so it can be
// shown and overridden (terrain.cad.swapXY, terrain.cad.crs, terrain.cad.block_z_tag).

import { withExtras, transformParsed } from "./cad.js";
import { resolveCrs, detectSwap, geographicToUtm } from "./crs.js";

/** Vertices of the chosen layers (a sample, for the CRS and swap detection). */
export function samplePoints(parsed, layers, max = 20000) {
  const sel = new Set(layers), out = [];
  for (const e of parsed.entidades) if (sel.has(e.capa) && e.tipo !== "texto") for (const p of e.puntos) out.push(p);
  if (out.length <= max) return out;
  const step = out.length / max;
  return Array.from({ length: max }, (_, i) => out[Math.floor(i * step)]);
}

/** The plan as read, with the blocks' elevation taken from the case's attribute when it names one. */
export function planParsed(cad, c) {
  return c?.block_z_tag ? withExtras(cad.raw, cad.extras, { blockZTag: c.block_z_tag }) : cad.parsed;
}

/**
 * Swap and CRS of the plan, and the plan in the coordinates its surface is built in (CAD metres, or the
 * WGS84 UTM of its zone for a lon/lat plan).
 * @param {any} parsed planParsed output @param {any} c inputs.terrain.cad @param {string[]} layers
 * @param {[number, number] | null} near a [lon, lat] of the case
 * @returns {Promise<{ parsed: any, crs: any, swap: { mode: true|false|"auto", applied: boolean, detected: boolean, from: "auto"|"case", basis: string, candidates: any[] } }>}
 */
export async function placePlan(parsed, c, layers, near) {
  const sample = samplePoints(parsed, layers);
  const mode = c?.swapXY ?? "auto";
  const det = sample.length ? detectSwap(sample, near) : { swap: false, basis: "sin vértices", candidates: [] };
  const applied = mode === "auto" ? det.swap : mode === true;
  const swap = { mode, applied, detected: det.swap, from: mode === "auto" ? "auto" : "case", basis: det.basis, candidates: det.candidates };
  let out = applied ? transformParsed(parsed, (x, y) => [y, x]) : parsed;
  const pts = applied ? sample.map((p) => ({ x: p.y, y: p.x, z: p.z })) : sample;
  const crs = await resolveCrs(c?.crs, pts, near);
  if (!crs.error && crs.geographic) out = transformParsed(out, await geographicToUtm(crs));
  return { parsed: out, crs, swap };
}
