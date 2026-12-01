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

/**
 * EPSG codes this op reads: projected UTM { zone, south, datum } and geographic { geographic, datum }.
 * WGS84 UTM (326zz, 327zz), SIRGAS 2000 UTM 11N–22N and 17S–25S (31965–31985), SIRGAS-Chile UTM 19S/18S
 * (5361, 5362), PSAD56 UTM 17N–21N and 17S–22S (24817–24821, 24877–24882), SAD69 UTM 18N–22N and
 * 17S–25S (29168–29172, 29187–29195 and the older 29177–29185); geographic WGS84 (4326), SIRGAS 2000
 * (4674), SIRGAS-Chile (5360), PSAD56 (4248), SAD69 (4618, 4291).
 */
export const EPSG = (() => {
  const m = new Map();
  for (let z = 1; z <= 60; z++) { m.set(32600 + z, { zone: z, south: false, datum: "WGS84" }); m.set(32700 + z, { zone: z, south: true, datum: "WGS84" }); }
  m.set(5361, { zone: 19, south: true, datum: "SIRGAS" }); m.set(5362, { zone: 18, south: true, datum: "SIRGAS" });
  for (let z = 11; z <= 22; z++) m.set(31965 + z - 11, { zone: z, south: false, datum: "SIRGAS" });
  for (let z = 17; z <= 25; z++) m.set(31977 + z - 17, { zone: z, south: true, datum: "SIRGAS" });
  for (let z = 17; z <= 21; z++) m.set(24817 + z - 17, { zone: z, south: false, datum: "PSAD56" });
  for (let z = 17; z <= 22; z++) m.set(24877 + z - 17, { zone: z, south: true, datum: "PSAD56" });
  for (let z = 18; z <= 22; z++) m.set(29168 + z - 18, { zone: z, south: false, datum: "SAD69" });
  for (let z = 17; z <= 25; z++) { m.set(29187 + z - 17, { zone: z, south: true, datum: "SAD69" }); m.set(29177 + z - 17, { zone: z, south: true, datum: "SAD69" }); }
  for (const [c, d] of [[4326, "WGS84"], [4674, "SIRGAS"], [5360, "SIRGAS"], [4248, "PSAD56"], [4618, "SAD69"], [4291, "SAD69"]]) m.set(c, { geographic: true, datum: d });
  return m;
})();
const epsgNum = (v) => Number(String(v).trim().replace(/^EPSG:/i, ""));

/** Validation messages for inputs.terrain.cad.crs (empty when valid or absent). */
export function checkCrs(c) {
  if (c == null) return [];
  if (!isObj(c)) return ['terrain.cad.crs: { epsg } o { zone, hemisphere: "S" | "N", datum } o { geographic: true, datum }'];
  if (c.epsg != null) {
    return EPSG.has(epsgNum(c.epsg)) ? [] : [`terrain.cad.crs.epsg: ${c.epsg} no es un sistema conocido (UTM WGS84 326zz/327zz, SIRGAS 5361/5362/31965–31985, PSAD56 24817–24821/24877–24882, SAD69 29168–29172/29177–29195; geográficas 4326, 4674, 5360, 4248, 4618)`];
  }
  const e = [];
  if (c.datum != null && !DATUM_CHOICES.includes(c.datum)) e.push(`terrain.cad.crs.datum: ${DATUM_CHOICES.join(" | ")}`);
  if (c.geographic != null) { if (c.geographic !== true) e.push("terrain.cad.crs.geographic: true (lon/lat en grados)"); return e; }
  if (!(Number.isInteger(c.zone) && c.zone >= 1 && c.zone <= 60)) e.push("terrain.cad.crs.zone: huso UTM 1–60");
  if (c.hemisphere != null && !["S", "N"].includes(c.hemisphere)) e.push('terrain.cad.crs.hemisphere: "S" o "N"');
  return e;
}

/** Variant of a datum family for a latitude (PSAD56: koi-flow's Chile 19–43°S or the northern preset). */
function datumKey(datum, latApprox) {
  if (datum === "PSAD56") return latApprox > -19 ? "PSAD56_N" : "PSAD56_CL_S";
  if (datum === "SAD69") return "SAD69_CL";
  return datum;
}

const distKm = (ll, near) => Math.hypot((ll[0] - near[0]) * 111.32 * Math.cos(near[1] * Math.PI / 180), (ll[1] - near[1]) * 110.574);
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

/** Centre of the plan (medians, robust to stray points) and its extent. */
function centreOf(pts) {
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return { cx: median(xs), cy: median(ys) };
}

/** How a coordinate pair reads: as lon/lat and/or as a UTM easting, northing; the reading nearest to `near`. */
function reading(x, y, near) {
  const out = { geo: Math.abs(x) <= 180 && Math.abs(y) <= 90, utm: x >= 100_000 && x <= 900_000 && y >= 0 && y <= 10_000_000, distance_km: null, as: null };
  if (!near) return out;
  let best = Infinity, as = null;
  if (out.geo) { const d = distKm([x, y], near); if (d < best) { best = d; as = "lon/lat"; } }
  if (out.utm) {
    const z0 = utmZoneOf(near[0], near[1]).zone;
    for (const zone of [z0 - 1, z0, z0 + 1].filter((z) => z >= 1 && z <= 60)) for (const south of [true, false]) {
      const d = distKm(fromUtm(x, y, { zone, south }), near);
      if (d < best) { best = d; as = `UTM ${zone}${south ? "S" : "N"}`; }
    }
  }
  if (Number.isFinite(best)) { out.distance_km = +best.toFixed(2); out.as = as; }
  return out;
}

/**
 * Are the plan's X and Y swapped (northing, easting or lat, lon)? Both orders are read as UTM and as
 * lon/lat; with a case location the order that lands the plan nearest to it wins (within 200 km), else
 * the only plausible one. Returns { swap, basis, candidates: [{ order, utm, geo, distance_km, as }] }.
 * @param {{ x: number, y: number }[]} pts @param {[number, number] | null} near
 */
export function detectSwap(pts, near) {
  const c = centreOf(pts);
  const A = { order: "x, y", ...reading(c.cx, c.cy, near) }, B = { order: "y, x", ...reading(c.cy, c.cx, near) };
  const candidates = [A, B];
  const plaus = (r) => r.utm || r.geo;
  const NEAR_KM = 200;
  if (near && B.distance_km != null && B.distance_km <= NEAR_KM && (A.distance_km == null || B.distance_km < A.distance_km)) {
    return { swap: true, basis: `con X e Y intercambiados el plano cae a ${B.distance_km} km del sitio (${B.as}); en el orden del archivo, ${A.distance_km == null ? "no es UTM ni lon/lat" : `a ${A.distance_km} km`}`, candidates };
  }
  if (near && A.distance_km != null && A.distance_km <= NEAR_KM) return { swap: false, basis: `en el orden del archivo el plano cae a ${A.distance_km} km del sitio (${A.as})`, candidates };
  if (!plaus(A) && plaus(B)) return { swap: true, basis: `X ${c.cx.toFixed(0)} no es un este UTM ni una longitud y Y ${c.cy.toFixed(0)} sí: el plano parece escrito como (norte, este)${near ? "; ninguna lectura cae a menos de 200 km del sitio" : ""}`, candidates };
  return { swap: false, basis: near ? "ninguna lectura cae a menos de 200 km del sitio: se deja el orden del archivo" : "sin sitio en el caso: se deja el orden del archivo", candidates };
}

/**
 * The CRS of the plan: from the case (`crs`) or detected from the coordinates and the site. Returns
 * { zone, south, datum (koi-flow DATUMS key), family, epsg (target WGS84 UTM), geographic?, label, from,
 * detection? }. A geographic plan (lon/lat) is projected to the WGS84 UTM of its zone (geographicToUtm)
 * before its surface is built.
 * @param {any} crs inputs.terrain.cad.crs @param {{ x: number, y: number }[]} pts CAD vertices
 * @param {[number, number] | null} near a [lon, lat] of the case (site or reach axis), to pick the zone
 */
export async function resolveCrs(crs, pts, near) {
  const { detectarSistema, utmInverse, ELIPSOIDES } = await projModule();
  const det = detectarSistema(pts);
  const c = centreOf(pts);
  const geoTarget = (family, from, epsgIn) => {
    const key = datumKey(family, c.cy);
    const z = utmZoneOf(c.cx, c.cy);
    return { geographic: true, zone: z.zone, south: z.south, datum: key, family, epsg: (z.south ? 32700 : 32600) + z.zone, ...(epsgIn ? { epsgIn } : {}),
      label: `lon/lat ${NAMES[key] ?? key}${epsgIn ? ` (EPSG:${epsgIn})` : ""} → UTM ${z.zone}${z.south ? "S" : "N"} WGS84`, from };
  };
  if (isObj(crs)) {
    const epsgIn = crs.epsg != null ? epsgNum(crs.epsg) : null;
    const z = epsgIn ? EPSG.get(epsgIn) : crs.geographic ? { geographic: true, datum: crs.datum ?? "WGS84" } : { zone: crs.zone, south: (crs.hemisphere ?? "S") === "S", datum: crs.datum ?? "WGS84" };
    if (z.geographic) {
      if (!(Math.abs(c.cx) <= 180 && Math.abs(c.cy) <= 90)) return { error: `el plano no está en grados (centro ${c.cx.toFixed(0)}, ${c.cy.toFixed(0)}): no es lon/lat`, detection: describeDet(det) };
      return { ...geoTarget(z.datum, "case", epsgIn), detection: describeDet(det) };
    }
    const lat = det.tipo === "utm" ? utmInverse(c.cx, c.cy, { zona: z.zone, sur: z.south, elip: ELIPSOIDES.WGS84 }).lat : -30;
    const key = datumKey(z.datum, lat);
    return { zone: z.zone, south: z.south, datum: key, family: z.datum, epsg: (z.south ? 32700 : 32600) + z.zone, ...(epsgIn ? { epsgIn } : {}), label: label(z.zone, z.south, key, epsgIn), from: "case", detection: describeDet(det) };
  }
  if (det.tipo !== "utm") {
    if (!(Math.abs(c.cx) <= 180 && Math.abs(c.cy) <= 90)) return { error: "no se reconoce el sistema del plano (ni UTM ni lon/lat): indíquelo en terrain.cad.crs", detection: describeDet(det) };
    const g = geoTarget("WGS84", "detected");
    return { ...g, detection: { ...describeDet(det), ...(near ? { candidates: [{ zone: g.zone, distance_km: +distKm([c.cx, c.cy], near).toFixed(2) }] } : {}), basis: "valores en rango de longitud y latitud: plano en grados; datum supuesto WGS84/SIRGAS" } };
  }
  // the zone and hemisphere: those whose inverse puts the plan nearest to the case (site or reach), else koi-flow's default
  const cands = [];
  if (near) {
    const z0 = utmZoneOf(near[0], near[1]).zone;
    for (const zone of [z0, z0 - 1, z0 + 1].filter((z) => z >= 1 && z <= 60)) for (const south of [det.sur, !det.sur]) {
      cands.push({ zone, south, distance_km: +distKm(fromUtm(c.cx, c.cy, { zone, south }), near).toFixed(2) });
    }
  } else cands.push({ zone: det.zona, south: det.sur, distance_km: null });
  cands.sort((a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0));
  const best = cands[0];
  return {
    zone: best.zone, south: best.south, datum: "WGS84", family: "WGS84", epsg: (best.south ? 32700 : 32600) + best.zone,
    label: label(best.zone, best.south, "WGS84"), from: "detected",
    detection: { ...describeDet(det), candidates: cands.filter((x) => x.south === best.south), basis: near ? "huso y hemisferio que dejan el plano más cerca del sitio o del tramo del caso; datum supuesto WGS84/SIRGAS" : "sin sitio en el caso: huso por defecto de koi-flow (19S); datum supuesto WGS84/SIRGAS" },
  };
}

/** A lon/lat plan mapped to the WGS84 UTM of its zone (datum shifted with koi-flow's aWGS84 for PSAD56/SAD69). */
export async function geographicToUtm(crs) {
  const { aWGS84 } = await projModule();
  const z = { zone: crs.zone, south: crs.south };
  const sistema = { tipo: "geo", datum: crs.datum };
  return (x, y) => { const p = isApprox(crs) ? aWGS84(x, y, sistema) : { lon: x, lat: y }; const u = toUtm(p.lon, p.lat, z); return [u.x, u.y]; };
}

function describeDet(det) {
  return { tipo: det.tipo, sur: det.sur, motivo: det.motivo, ...(det.bbox ? { bbox: { minx: +det.bbox.minx.toFixed(2), maxx: +det.bbox.maxx.toFixed(2), miny: +det.bbox.miny.toFixed(2), maxy: +det.bbox.maxy.toFixed(2) } } : {}) };
}

const NAMES = { WGS84: "WGS84", SIRGAS: "SIRGAS", PSAD56_CL_S: "PSAD56 (Chile 19°–43°S)", PSAD56_N: "PSAD56 (norte)", SAD69_CL: "SAD69 (Chile)" };
function label(zone, south, datumKey_, epsgIn) {
  return `UTM ${zone}${south ? "S" : "N"} ${NAMES[datumKey_] ?? datumKey_}${epsgIn ? ` (EPSG:${epsgIn})` : ""}`;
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
  if (!isApprox(crs) || crs.geographic) {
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
