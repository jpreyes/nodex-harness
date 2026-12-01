// Coordinate systems of a CAD plan (HIDRO-CONTRACT §4.12): UTM on WGS84 / SIRGAS, or on PSAD56 /
// SAD69 with koi-flow's 3-parameter Helmert shift (js/koi/bati/proj.js, imported). The CAD's
// coordinates (plus the engineer's manual offset dx, dy) map to WGS84 UTM in the CAD's zone, where
// the fused surface is written.

import { importKoi } from "../koi.js";
import { toUtm, fromUtm, utmZoneOf } from "../reach/geo.js";

export const PROJ_MODULE = "js/koi/bati/proj.js";
let projMod = null;
export async function projModule() { projMod ??= await importKoi(PROJ_MODULE); return projMod; }

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const MODERN = ["WGS84", "SIRGAS"];
export const DATUM_CHOICES = ["WGS84", "SIRGAS", "PSAD56", "PSAD56_CL_S", "PSAD56_N", "SAD69", "SAD69_CL"];

/** EPSG codes of projected CRS this op reads: { zone, south, datum }. */
const EPSG = (() => {
  const m = new Map();
  for (let z = 1; z <= 60; z++) { m.set(32600 + z, { zone: z, south: false, datum: "WGS84" }); m.set(32700 + z, { zone: z, south: true, datum: "WGS84" }); }
  m.set(5361, { zone: 19, south: true, datum: "SIRGAS" }); m.set(5362, { zone: 18, south: true, datum: "SIRGAS" });
  for (const [c, z] of [[31977, 17], [31978, 18], [31979, 19], [31980, 20]]) m.set(c, { zone: z, south: true, datum: "SIRGAS" });
  for (const [c, z] of [[24877, 17], [24878, 18], [24879, 19], [24880, 20]]) m.set(c, { zone: z, south: true, datum: "PSAD56" });
  for (const [c, z] of [[29187, 17], [29188, 18], [29189, 19], [29190, 20], [29177, 17], [29178, 18], [29179, 19], [29180, 20]]) m.set(c, { zone: z, south: true, datum: "SAD69" });
  return m;
})();

/** Validation messages for inputs.terrain.cad.crs (empty when valid or absent). */
export function checkCrs(c) {
  if (c == null) return [];
  if (!isObj(c)) return ['terrain.cad.crs: { epsg } o { zone, hemisphere: "S" | "N", datum }'];
  if (c.epsg != null) {
    const n = Number(String(c.epsg).replace(/^EPSG:/i, ""));
    return EPSG.has(n) ? [] : [`terrain.cad.crs.epsg: ${c.epsg} no es un UTM conocido (WGS84 326zz/327zz, SIRGAS 5361/5362/319zz, PSAD56 2487z, SAD69 2918z)`];
  }
  const e = [];
  if (!(Number.isInteger(c.zone) && c.zone >= 1 && c.zone <= 60)) e.push("terrain.cad.crs.zone: huso UTM 1–60");
  if (c.hemisphere != null && !["S", "N"].includes(c.hemisphere)) e.push('terrain.cad.crs.hemisphere: "S" o "N"');
  if (c.datum != null && !DATUM_CHOICES.includes(c.datum)) e.push(`terrain.cad.crs.datum: ${DATUM_CHOICES.join(" | ")}`);
  return e;
}

/** Variant of a datum family for a latitude (PSAD56: koi-flow's Chile 19–43°S or the northern preset). */
function datumKey(datum, latApprox) {
  if (datum === "PSAD56") return latApprox > -19 ? "PSAD56_N" : "PSAD56_CL_S";
  if (datum === "SAD69") return "SAD69_CL";
  return datum;
}

/**
 * The CRS of the plan: from the case (`crs`) or detected from the coordinates and the site. Returns
 * { zone, south, datum (koi-flow DATUMS key), family, epsg (target WGS84 UTM), label, from, detection? }.
 * @param {any} crs inputs.terrain.cad.crs @param {{ x: number, y: number }[]} pts CAD vertices
 * @param {[number, number] | null} near a [lon, lat] of the case (site or reach axis), to pick the zone
 */
export async function resolveCrs(crs, pts, near) {
  const { detectarSistema, utmInverse, ELIPSOIDES } = await projModule();
  const det = detectarSistema(pts);
  const cy = det.bbox?.cy ?? 0;
  if (isObj(crs)) {
    let z;
    if (crs.epsg != null) z = { ...EPSG.get(Number(String(crs.epsg).replace(/^EPSG:/i, ""))), epsgIn: Number(String(crs.epsg).replace(/^EPSG:/i, "")) };
    else z = { zone: crs.zone, south: (crs.hemisphere ?? "S") === "S", datum: crs.datum ?? "WGS84" };
    const lat = det.tipo === "utm" ? utmInverse(det.bbox.cx, cy, { zona: z.zone, sur: z.south, elip: ELIPSOIDES.WGS84 }).lat : -30;
    const key = datumKey(z.datum, lat);
    return { zone: z.zone, south: z.south, datum: key, family: z.datum, epsg: (z.south ? 32700 : 32600) + z.zone, ...(z.epsgIn ? { epsgIn: z.epsgIn } : {}), label: label(z.zone, z.south, key, z.epsgIn), from: "case", detection: describeDet(det) };
  }
  if (det.tipo !== "utm") return { error: "el plano parece estar en coordenadas geográficas (grados); el terreno necesita un plano en UTM (metros)", detection: describeDet(det) };
  // the zone: the one whose inverse puts the plan nearest to the case (site or reach), else koi-flow's default
  const cands = [];
  const zones = near ? [...new Set([utmZoneOf(near[0], near[1]).zone, utmZoneOf(near[0], near[1]).zone - 1, utmZoneOf(near[0], near[1]).zone + 1])].filter((z) => z >= 1 && z <= 60) : [det.zona];
  for (const zone of zones) {
    const ll = fromUtm(det.bbox.cx, cy, { zone, south: det.sur });
    const d = near ? Math.hypot((ll[0] - near[0]) * 111320 * Math.cos(near[1] * Math.PI / 180), (ll[1] - near[1]) * 110574) : null;
    cands.push({ zone, distance_km: d == null ? null : +(d / 1000).toFixed(2) });
  }
  cands.sort((a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0));
  const best = cands[0];
  return {
    zone: best.zone, south: det.sur, datum: "WGS84", family: "WGS84", epsg: (det.sur ? 32700 : 32600) + best.zone,
    label: label(best.zone, det.sur, "WGS84"), from: "detected",
    detection: { ...describeDet(det), candidates: cands, basis: near ? "huso que deja el plano más cerca del sitio o del tramo del caso; datum supuesto WGS84/SIRGAS" : "sin sitio en el caso: huso por defecto de koi-flow (19S); datum supuesto WGS84/SIRGAS" },
  };
}

function describeDet(det) {
  return { tipo: det.tipo, sur: det.sur, motivo: det.motivo, ...(det.bbox ? { bbox: { minx: +det.bbox.minx.toFixed(2), maxx: +det.bbox.maxx.toFixed(2), miny: +det.bbox.miny.toFixed(2), maxy: +det.bbox.maxy.toFixed(2) } } : {}) };
}

function label(zone, south, datumKey_, epsgIn) {
  const names = { WGS84: "WGS84", SIRGAS: "SIRGAS", PSAD56_CL_S: "PSAD56 (Chile 19°–43°S)", PSAD56_N: "PSAD56 (norte)", SAD69_CL: "SAD69 (Chile)" };
  return `UTM ${zone}${south ? "S" : "N"} ${names[datumKey_] ?? datumKey_}${epsgIn ? ` (EPSG:${epsgIn})` : ""}`;
}

export const isApprox = (crs) => !MODERN.includes(crs.datum);

/**
 * Map between CAD coordinates and the target WGS84 UTM (same zone). With WGS84/SIRGAS it is a
 * translation by the offset; with PSAD56/SAD69, koi-flow's aWGS84 (UTM inverse on the datum's
 * ellipsoid + 3-parameter Helmert) then the Krüger UTM of geo.js, inverted by Newton steps.
 * @param {any} crs from resolveCrs @param {{ dx: number, dy: number }} off
 * @param {{ minx: number, maxx: number, miny: number, maxy: number }} bb CAD extent (for the Jacobian)
 */
export async function cadMap(crs, off, bb) {
  const z = { zone: crs.zone, south: crs.south };
  const dx = off.dx ?? 0, dy = off.dy ?? 0;
  if (!isApprox(crs)) {
    return {
      fwd: (x, y) => [x + dx, y + dy], inv: (X, Y) => [X - dx, Y - dy],
      toLonLat: (x, y) => fromUtm(x + dx, y + dy, z), z,
    };
  }
  const { aWGS84 } = await projModule();
  const sistema = { tipo: "utm", zona: crs.zone, sur: crs.south, datum: crs.datum };
  const fwd = (x, y) => { const p = aWGS84(x, y, sistema, { dx, dy }); const u = toUtm(p.lon, p.lat, z); return [u.x, u.y]; };
  // Jacobian at the centre (the map is affine to well under a millimetre over a plan)
  const cx = (bb.minx + bb.maxx) / 2, cy = (bb.miny + bb.maxy) / 2, h = 50;
  const f0 = fwd(cx, cy), fx = fwd(cx + h, cy), fy = fwd(cx, cy + h);
  const J = [[(fx[0] - f0[0]) / h, (fy[0] - f0[0]) / h], [(fx[1] - f0[1]) / h, (fy[1] - f0[1]) / h]];
  const det = J[0][0] * J[1][1] - J[0][1] * J[1][0];
  const Ji = [[J[1][1] / det, -J[0][1] / det], [-J[1][0] / det, J[0][0] / det]];
  const inv = (X, Y) => {
    let x = cx + Ji[0][0] * (X - f0[0]) + Ji[0][1] * (Y - f0[1]);
    let y = cy + Ji[1][0] * (X - f0[0]) + Ji[1][1] * (Y - f0[1]);
    for (let k = 0; k < 2; k++) {
      const f = fwd(x, y), rx = f[0] - X, ry = f[1] - Y;
      x -= Ji[0][0] * rx + Ji[0][1] * ry; y -= Ji[1][0] * rx + Ji[1][1] * ry;
    }
    return [x, y];
  };
  return { fwd, inv, toLonLat: (x, y) => { const p = aWGS84(x, y, sistema, { dx, dy }); return [p.lon, p.lat]; }, z };
}
