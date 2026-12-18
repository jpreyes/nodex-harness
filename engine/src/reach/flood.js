// Flood extent of a 1D profile on the map (HIDRO-CONTRACT §4.13). It computes no hydraulics: it reads
// the water level of each section from a stored bridge run and intersects it with that section's own
// ground, then places the wet edges on the section's map line. Between sections the outline is a
// straight join of those edges — an interpolation of a 1D result, not a 2D model, and it says so.
// The reach used is the one of the run's case snapshot, so the outline always matches the run.

import { frameOf, cumLength, pointAt } from "./geo.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
/** Sources whose points are measured along the map line from its first vertex (the left bank). */
const ALONG_LINE = ["dem", "project_dem", "survey", "terrain"];
const round = (v, d = 3) => +v.toFixed(d);

/**
 * Wet intervals of a section below a level: [{ s0, s1, zmin }] by increasing s. A section whose first or
 * last point is under the level is `open` on that side: the water reaches the end of the surveyed ground.
 * @param {{ s: number, z: number }[]} pts @param {number} wse
 */
export function wetIntervals(pts, wse) {
  const p = [...pts].sort((a, b) => a.s - b.s);
  const out = [];
  let cur = null;
  const wet = (q) => q.z < wse;
  if (wet(p[0])) cur = { s0: p[0].s, zmin: p[0].z };
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i];
    if (wet(a) !== wet(b)) {
      // a vertical step (same s) crosses at that s
      const sx = b.s === a.s ? a.s : a.s + ((wse - a.z) / (b.z - a.z)) * (b.s - a.s);
      if (cur) { out.push({ ...cur, s1: sx }); cur = null; } else cur = { s0: sx, zmin: b.z };
    }
    if (cur && wet(b)) cur.zmin = Math.min(cur.zmin, b.z);
  }
  if (cur) out.push({ ...cur, s1: p[p.length - 1].s });
  const open = { left: wet(p[0]), right: wet(p[p.length - 1]) };
  return { intervals: out.filter((x) => x.s1 > x.s0), open };
}

/**
 * How a section's point stations sit on its map line: for ground cut along the line (DEM, survey, CAD
 * surface) `s` is the distance from the line's first vertex. For the rest (HEC-RAS, by hand) it is too
 * when the points fit in the line; otherwise the span of the points is stretched over the line, as
 * RAS Mapper does with a cut line of another length.
 */
function mappingOf(sec, L) {
  const ss = sec.pts.map((q) => q.s), s0 = Math.min(...ss), s1 = Math.max(...ss);
  const tol = Math.max(0.5, 0.02 * L);
  if (ALONG_LINE.includes(sec.source) || (s0 >= -tol && s1 <= L + tol)) return { kind: "line", at: (s) => s };
  return { kind: "scaled", at: (s) => ((s - s0) / (s1 - s0 || 1)) * L };
}

/** The part of a polyline (metric) between two distances along it, with the vertices in between. */
function slice(P, c, t0, t1) {
  const out = [pointAt(P, t0)];
  for (let i = 1; i < P.length - 1; i++) if (c[i] > t0 && c[i] < t1) out.push({ x: P[i][0], y: P[i][1] });
  out.push(pointAt(P, t1));
  return out.map((q) => [q.x, q.y]);
}

const area = (ring) => { let a = 0; for (let i = 0; i < ring.length; i++) { const [x0, y0] = ring[i], [x1, y1] = ring[(i + 1) % ring.length]; a += x0 * y1 - x1 * y0; } return Math.abs(a) / 2; };

/**
 * Flood extent of every flow case of a bridge run.
 * @param {{ snapshot: any, result: any }} run the run's case snapshot and its result
 * @returns {{ ok: true, cases: any[], notes: string[] } | { ok: false, reason: string }}
 */
export function floodExtent({ snapshot, result }) {
  // design and verification, then the informative flow profiles of the run (result.profiles, 0.19.0)
  const cases = Array.isArray(result?.cases) ? [...result.cases, ...(result.profiles ?? [])] : result?.cases;
  if (!Array.isArray(cases) || !cases.some((c) => Array.isArray(c.profile))) return { ok: false, reason: "la corrida no tiene un perfil de niveles por sección" };
  const reach = snapshot?.inputs?.reach;
  if (!result?.bridge?.fromReach || !isObj(reach) || !Array.isArray(reach.axis) || !Array.isArray(reach.sections)) {
    return { ok: false, reason: "las secciones de esta corrida no están en el mapa: se escribieron en inputs.bridge, sin tramo (inputs.reach)" };
  }
  const f = frameOf(reach.axis);
  const secs = reach.sections.filter((s) => Array.isArray(s.pts) && s.pts.length >= 2 && Array.isArray(s.line) && s.line.length >= 2).map((s) => {
    const P = s.line.map(f.fwd), c = cumLength(P), L = c[c.length - 1];
    return { s, P, c, L, map: mappingOf(s, L), thalweg: s.pts.reduce((m, q) => (q.z < m.z ? q : m)) };
  });
  const notes = new Set();
  const out = [];
  for (const cs of cases) {
    if (!Array.isArray(cs.profile)) continue;
    const rows = [];
    for (const row of cs.profile) {
      const g = secs.find((x) => Math.abs(x.s.station - row.station) < 0.01 && (row.name == null || row.name === (x.s.name ?? x.s.id))) ?? secs.find((x) => Math.abs(x.s.station - row.station) < 0.01);
      if (!g || !num(row.wse)) continue;
      const { intervals, open } = wetIntervals(g.s.pts, row.wse);
      if (!intervals.length) continue;
      const main = intervals.find((x) => g.thalweg.s >= x.s0 && g.thalweg.s <= x.s1) ?? intervals[0];
      const clampT = (s) => Math.max(0, Math.min(g.L, g.map.at(s)));
      const wet = intervals.map((x) => {
        const t0 = clampT(x.s0), t1 = clampT(x.s1);
        return { s0: round(x.s0), s1: round(x.s1), width: round(x.s1 - x.s0, 2), depth: round(row.wse - x.zmin, 3), main: x === main,
          _m: slice(g.P, g.c, t0, t1) };
      });
      if (g.map.kind === "scaled") notes.add("mapping_scaled");
      if (open.left || open.right) notes.add("open_section");
      if (wet.length > 1) notes.add("detached_areas");
      rows.push({ id: g.s.id, name: g.s.name ?? g.s.id, station: g.s.station, source: g.s.source ?? null, mapping: g.map.kind,
        wse: row.wse, bed: num(row.bed) ? row.bed : g.thalweg.z, depth: round(row.wse - g.thalweg.z, 3), topWidth: round(wet.reduce((a, x) => a + x.width, 0), 2),
        V: num(row.V) ? row.V : null, Fr: num(row.Fr) ? row.Fr : null, open, wet });
    }
    rows.sort((a, b) => a.station - b.station);
    let polygon = null, area_m2 = null;
    if (rows.length >= 2) {
      const mains = rows.map((r) => r.wet.find((w) => w.main)._m);
      // left edges going downstream, then right edges coming back: one ring
      const ring = [...mains.map((m) => m[0]), ...mains.map((m) => m[m.length - 1]).reverse()];
      area_m2 = Math.round(area(ring));
      polygon = ring.map(f.inv).map(([lon, lat]) => [round(lon, 7), round(lat, 7)]);
    }
    for (const r of rows) for (const w of r.wet) { w.coords = w._m.map(f.inv).map(([lon, lat]) => [round(lon, 7), round(lat, 7)]); delete w._m; }
    out.push({ kind: cs.kind, ...(cs.name ? { name: cs.name } : {}), T: cs.T ?? null, Q: cs.Q ?? null, polygon, area_m2, sections: rows });
  }
  if (!out.some((c) => c.sections.length)) return { ok: false, reason: "ninguna sección del perfil tiene su línea y su terreno en el tramo de la corrida" };
  const TEXT = {
    mapping_scaled: "en alguna sección las abscisas de los puntos no calzan con el largo de su línea en el mapa: se repartieron proporcionalmente a lo largo de la línea",
    open_section: "en alguna sección el agua llega al extremo del terreno levantado: el borde real queda más afuera y no se conoce (sección corta)",
    detached_areas: "hay zonas bajo el nivel separadas del cauce por terreno más alto: el modelo 1D las cuenta como mojadas; en el mapa van como tramos sueltos de la sección, fuera del contorno",
  };
  return {
    ok: true, cases: out,
    method: "Nivel de cada sección del eje hidráulico 1D de la corrida, cortado contra el terreno de esa sección; entre secciones el contorno une los bordes con rectas (interpolación, no un modelo 2D)",
    notes: [...notes].map((code) => ({ code, message: TEXT[code] })),
  };
}

/** The extent as GeoJSON (WGS84): one polygon per flow case and the wet stretch of every section. */
export function floodGeoJson(extent, { runId = null } = {}) {
  const features = [];
  for (const c of extent.cases) {
    if (c.polygon) features.push({ type: "Feature", properties: { role: "extent", runId, kind: c.kind, ...(c.name ? { name: c.name } : {}), T: c.T, Q: c.Q, area_m2: c.area_m2 }, geometry: { type: "Polygon", coordinates: [[...c.polygon, c.polygon[0]]] } });
    for (const s of c.sections) for (const w of s.wet) {
      features.push({ type: "Feature", properties: { role: "wet", runId, kind: c.kind, T: c.T, section: s.id, station: s.station, wse: s.wse, depth: w.depth, width: w.width, V: s.V, main: w.main }, geometry: { type: "LineString", coordinates: w.coords } });
    }
  }
  return { type: "FeatureCollection", method: extent.method, notes: extent.notes, features };
}
