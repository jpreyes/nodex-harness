// The reach of a case (HIDRO-CONTRACT §4.11): `inputs.reach` holds the axis drawn on the map and the
// cross sections placed on it, each with its geometry and where that geometry came from. The bridge
// and culvert ops read it with `fromReach` (converted here, at run time, so the case has a single
// source for the sections), and `applyProfiles` writes a `profiles` run back into it.

import { stationOfLine } from "./geo.js";

export const SOURCES = ["dem", "project_dem", "survey", "terrain", "hecras", "manual"];
export const ID_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
/** Reach lengths of a section to the next one downstream: { left?, channel?, right? } in m. */
export function lengthsError(L) {
  if (L == null) return null;
  const ok = isObj(L) && ["left", "channel", "right"].every((k) => L[k] == null || (num(L[k]) && L[k] > 0)) && ["left", "channel", "right"].some((k) => L[k] != null);
  return ok ? null : "lengths: { left?, channel?, right? } — reach lengths to the next section downstream, m (> 0); what is missing is the distance between stations";
}
/** Contraction and expansion coefficients of a section (they act on the reach to the next one downstream). */
export function coefError(s) {
  for (const k of ["Cc", "Ce"]) if (s[k] != null && !(num(s[k]) && s[k] >= 0 && s[k] <= 1)) return `${k}: ${k === "Cc" ? "contraction" : "expansion"} coefficient of the reach to the next section downstream, 0 to 1`;
  return null;
}

const okLonLat = (p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const okN = (v) => num(v) && v > 0 && v < 0.3;
const okRug = (n) => okN(n) || (isObj(n) && okN(n.channel) && (n.left == null || okN(n.left)) && (n.right == null || okN(n.right)))
  || (Array.isArray(n) && n.length >= 1 && n.every((x, i) => isObj(x) && num(x.s) && okN(x.n) && (i === 0 || x.s > n[i - 1].s)));
const okBanks = (b) => Array.isArray(b) && b.length === 2 && num(b[0]) && num(b[1]) && b[0] < b[1];
const okSide = (x) => x == null || (isObj(x) && num(x.s) && num(x.elev));
export const okPts = (pts) => Array.isArray(pts) && pts.length >= 3 && pts.every((p, i) => isObj(p) && num(p.s) && num(p.z) && (i === 0 || p.s >= pts[i - 1].s));

/**
 * Errors of an `inputs.reach` (empty when valid).
 * @param {any} r @returns {string[]}
 */
export function checkReach(r) {
  const e = [];
  if (!isObj(r)) return ["inputs.reach: { axis: [[lon, lat], …], sections: [{ id, station, line, … }] }"];
  if (!Array.isArray(r.axis) || r.axis.length < 2 || !r.axis.every(okLonLat)) e.push("reach.axis: ≥ 2 vertices [lon, lat] (WGS84), from upstream to downstream");
  if (r.n != null && !okRug(r.n)) e.push("reach.n: Manning n of the reach — number, { left, channel, right } or [{ s, n }]");
  if (!Array.isArray(r.sections)) { e.push("reach.sections: array of cross sections"); return e; }
  const ids = new Set();
  r.sections.forEach((s, i) => {
    const at = `reach.sections[${i}]`;
    if (!isObj(s)) { e.push(`${at}: object`); return; }
    if (typeof s.id !== "string" || !ID_RE.test(s.id)) e.push(`${at}.id: 1–32 characters A–Z, 0–9, _ . + -`);
    else if (ids.has(s.id)) e.push(`${at}.id: "${s.id}" is repeated`);
    else ids.add(s.id);
    if (!num(s.station)) e.push(`${at}.station: m along the axis, increasing downstream`);
    else if (i > 0 && num(r.sections[i - 1].station) && !(s.station > r.sections[i - 1].station)) e.push(`${at}.station: sections are ordered by station, increasing downstream, without repeats`);
    if (!Array.isArray(s.line) || s.line.length < 2 || !s.line.every(okLonLat)) e.push(`${at}.line: ≥ 2 points [lon, lat], from the left bank to the right bank looking downstream`);
    if (s.name != null && (typeof s.name !== "string" || s.name.length > 80)) e.push(`${at}.name: text, ≤ 80 characters`);
    if (s.source != null && !SOURCES.includes(s.source)) e.push(`${at}.source: ${SOURCES.join(" | ")}`);
    if (s.pts != null && !okPts(s.pts)) e.push(`${at}.pts: ≥ 3 points { s, z } with s non-decreasing`);
    if (s.pts != null && s.source == null) e.push(`${at}.source: the geometry needs its source (${SOURCES.join(" | ")})`);
    if (s.banks != null && !okBanks(s.banks)) e.push(`${at}.banks: [left bank station, right bank station] (m)`);
    if (s.n != null && !okRug(s.n)) e.push(`${at}.n: number, { left, channel, right } or [{ s, n }]`);
    if (s.ineffective != null && !(isObj(s.ineffective) && okSide(s.ineffective.left) && okSide(s.ineffective.right))) e.push(`${at}.ineffective: { left?: { s, elev }, right?: { s, elev } }`);
    const le = lengthsError(s.lengths) ?? coefError(s);
    if (le) e.push(`${at}.${le}`);
    if (s.provenance != null && !isObj(s.provenance)) e.push(`${at}.provenance: object`);
  });
  return e;
}

const zMin = (pts) => Math.min(...pts.map((p) => p.z));

/** What the hydraulics read from a reach (the stale-run check of `report` compares this, not the map lines). */
export function hydraulicReach(r) {
  if (!isObj(r) || !Array.isArray(r.sections)) return null;
  return { n: r.n ?? null, sections: r.sections.map((s) => ({ id: s.id, station: s.station, pts: s.pts ?? null, banks: s.banks ?? null, n: s.n ?? null, ineffective: s.ineffective ?? null, otherBridge: s.otherBridge ?? null,
    ...(s.lengths ? { lengths: s.lengths } : {}), ...(s.Cc != null ? { Cc: s.Cc } : {}), ...(s.Ce != null ? { Ce: s.Ce } : {}) })) };
}

/** Provenance flags of the sections a run uses. */
function provenanceFlags(secs) {
  const flags = [];
  const layout = secs.filter((s) => (s.source === "dem" || s.source === "project_dem") && s.provenance?.layoutOnly !== false);
  if (layout.length) flags.push({ code: "sections_surface_dem", message: `secciones ${layout.map((s) => s.id).join(", ")} cortadas de un DEM de superficie (${[...new Set(layout.map((s) => s.provenance?.dem ?? "DEM"))].join(", ")}): el DEM no ve el cauce bajo el agua ni su forma real; sirven para trazar el tramo, no para la hidráulica. Reemplácelas por levantamiento topográfico o batimetría` });
  const stale = secs.filter((s) => s.provenance?.stale);
  if (stale.length) flags.push({ code: "section_geometry_stale", message: `secciones ${stale.map((s) => s.id).join(", ")}: la línea se movió después de cortar su geometría; vuelva a cortarla` });
  const tb = secs.filter((s) => s.source === "terrain" && s.provenance?.cad_share != null && s.provenance.cad_share < 1);
  if (tb.length) flags.push({ code: "sections_terrain_base", message: `secciones ${tb.map((s) => `${s.id} (${Math.round(s.provenance.cad_share * 100)} % del plano)`).join(", ")}: parte del perfil viene de la base de la superficie (${[...new Set(tb.map((s) => s.provenance.base))].join(", ")}), fuera de la cobertura del plano CAD` });
  const manual = secs.filter((s) => s.source === "manual");
  if (manual.length) flags.push({ code: "sections_manual", message: `secciones ${manual.map((s) => s.id).join(", ")} con geometría ingresada o editada a mano` });
  return flags;
}

/** Summary of one section's geometry and its provenance (what a run records). */
const infoOf = (s) => ({ id: s.id, name: s.name ?? null, station: s.station, source: s.source ?? null, points: s.pts?.length ?? 0, zmin: s.pts ? zMin(s.pts) : null, banks: s.banks ?? null, provenance: s.provenance ?? null });

/**
 * `inputs.bridge` for the bridge op. With `fromReach: { bridgeSection }`, the sections come from
 * `inputs.reach` (station, pts, banks, n, ineffective areas, other bridges) and the section whose id is
 * `bridgeSection` is the bridge; `n` defaults to the reach's. Without it, `inputs.bridge` as written.
 * @param {any} caseData
 * @returns {{ w: any, reach: null | { bridgeSection: string, sections: any[] }, flags: { code: string, message: string }[], errors: string[] }}
 */
export function bridgeFromReach(caseData) {
  const b = caseData.inputs?.bridge;
  if (!isObj(b) || b.fromReach == null) return { w: b, reach: null, flags: [], errors: [] };
  const errors = [];
  const fr = b.fromReach;
  if (!isObj(fr) || typeof fr.bridgeSection !== "string") errors.push('bridge.fromReach: { bridgeSection: "<id of the reach section at the bridge>" }');
  const r = caseData.inputs?.reach;
  const re = checkReach(r);
  if (re.length) return { w: null, reach: null, flags: [], errors: [...errors, ...re.map((x) => `inputs.${x}`)] };
  if (errors.length) return { w: null, reach: null, flags: [], errors };
  const secs = r.sections;
  if (!secs.some((s) => s.id === fr.bridgeSection)) errors.push(`bridge.fromReach.bridgeSection: no reach section "${fr.bridgeSection}" (sections: ${secs.map((s) => s.id).join(", ")})`);
  const noGeo = secs.filter((s) => !s.pts);
  if (noGeo.length) errors.push(`reach.sections ${noGeo.map((s) => s.id).join(", ")}: no geometry yet (sample the DEM, import a survey or enter the points)`);
  if (secs.length < 2) errors.push("reach.sections: at least 2 sections");
  const nReach = b.n ?? r.n;
  if (nReach == null && secs.some((s) => s.n == null)) errors.push("n: Manning n of the reach (inputs.bridge.n or inputs.reach.n) or of each section");
  if (errors.length) return { w: null, reach: null, flags: [], errors };
  const { fromReach, sections: _ignored, ...rest } = b;
  const sections = secs.map((s) => ({
    station: s.station, name: s.name ?? s.id, pts: s.pts,
    ...(s.banks ? { banks: s.banks } : {}), ...(s.n != null ? { n: s.n } : {}),
    ...(s.ineffective ? { ineffective: s.ineffective } : {}), ...(s.otherBridge ? { otherBridge: s.otherBridge } : {}),
    ...(s.lengths ? { lengths: s.lengths } : {}), ...(s.Cc != null ? { Cc: s.Cc } : {}), ...(s.Ce != null ? { Ce: s.Ce } : {}),
    ...(s.id === fr.bridgeSection ? { bridge: true } : {}),
  }));
  const w = { ...rest, n: nReach ?? secs.find((s) => s.n != null).n, sections };
  return { w, reach: { bridgeSection: fr.bridgeSection, sections: secs.map(infoOf) }, flags: provenanceFlags(secs), errors };
}

/** Thalweg (lowest point) along the reach, interpolated linearly between sections at a station. */
export function thalwegAt(secs, station) {
  const g = secs.filter((s) => s.pts).map((s) => ({ st: s.station, z: zMin(s.pts) }));
  if (!g.length) return null;
  if (station <= g[0].st) return g[0].z;
  for (let i = 1; i < g.length; i++) if (station <= g[i].st) return g[i - 1].z + ((station - g[i - 1].st) / (g[i].st - g[i - 1].st)) * (g[i].z - g[i - 1].z);
  return g[g.length - 1].z;
}

/**
 * `inputs.culvert` for the culvert op. With `fromReach: { station, tailwaterSection?, tailwaterSlope? }`:
 * the inlet invert is the thalweg of the reach at `station` (so the op reports the headwater as an
 * elevation), and the tailwater is the normal depth in the reach section `tailwaterSection` (its points
 * and channel n; slope `tailwaterSlope` or the mean bed slope of the reach) unless `tailwater` is given.
 * @param {any} caseData
 */
export function culvertFromReach(caseData) {
  const c = caseData.inputs?.culvert;
  if (!isObj(c) || c.fromReach == null) return { w: c, reach: null, flags: [], errors: [] };
  const fr = c.fromReach, errors = [];
  if (!isObj(fr) || !num(fr.station)) errors.push("culvert.fromReach: { station (m along the axis, inlet), tailwaterSection?, tailwaterSlope? }");
  const r = caseData.inputs?.reach;
  const re = checkReach(r);
  if (re.length) return { w: null, reach: null, flags: [], errors: [...errors, ...re.map((x) => `inputs.${x}`)] };
  if (errors.length) return { w: null, reach: null, flags: [], errors };
  const secs = r.sections.filter((s) => s.pts);
  if (!secs.length) errors.push("reach.sections: no section has geometry yet; the culvert inlet invert comes from the reach thalweg");
  let tw = c.tailwater, twSec = null;
  if (fr.tailwaterSection != null) {
    twSec = r.sections.find((s) => s.id === fr.tailwaterSection);
    if (!twSec) errors.push(`culvert.fromReach.tailwaterSection: no reach section "${fr.tailwaterSection}"`);
    else if (!twSec.pts) errors.push(`reach section ${twSec.id}: no geometry yet`);
  }
  if (fr.tailwaterSlope != null && !(num(fr.tailwaterSlope) && fr.tailwaterSlope > 0)) errors.push("culvert.fromReach.tailwaterSlope: m/m, > 0");
  if (errors.length) return { w: null, reach: null, flags: [], errors };
  const flags = [];
  const first = secs[0], last = secs[secs.length - 1];
  const bedSlope = secs.length > 1 ? (zMin(first.pts) - zMin(last.pts)) / (last.station - first.station) : null;
  if (twSec && tw == null) {
    const n = twSec.n ?? r.n ?? c.n;
    const nNum = num(n) ? n : isObj(n) ? n.channel : Array.isArray(n) ? n[0].n : null;
    if (nNum == null) return { w: null, reach: null, flags: [], errors: [`reach section ${twSec.id}: Manning n (section n or inputs.reach.n) for the tailwater`] };
    if (!num(n)) flags.push({ code: "tailwater_channel_n", message: `nivel de salida en la sección ${twSec.id} con el n del cauce (${nNum}) en todo el ancho` });
    const slope = fr.tailwaterSlope ?? bedSlope;
    if (!(num(slope) && slope > 0)) return { w: null, reach: null, flags: [], errors: ["culvert.fromReach.tailwaterSlope: the reach bed is flat or adverse; give the slope for the tailwater normal depth"] };
    tw = { channel: { section: twSec.pts, n: nNum, slope } };
  }
  const invert = thalwegAt(secs, fr.station);
  const { fromReach, ...rest } = c;
  const w = { ...rest, ...(tw != null ? { tailwater: tw } : {}) };
  const used = [first, ...(twSec ? [twSec] : [])];
  return {
    w, flags: provenanceFlags(secs.filter((s) => used.includes(s) || Math.abs(s.station - fr.station) <= (c.length_m ?? 0) + 1)),
    reach: { station: fr.station, invert_m: invert, tailwaterSection: twSec?.id ?? null, tailwaterSlope: twSec ? tw.channel?.slope ?? null : null, bedSlope, sections: r.sections.map(infoOf) },
    errors,
  };
}

/**
 * Write the sections of a successful `profiles` run into `inputs.reach` (returns a new case object).
 * Each section gets the points, its source and a provenance that cites the run. The banks are kept only
 * if they still fall inside the new points.
 * @param {any} caseData @param {{ runId: string, result: any }} run
 */
export function applyProfiles(caseData, run) {
  const res = run.result;
  if (res?.op !== "profiles") throw new Error(`run ${run.runId} is not a profiles run`);
  const next = structuredClone(caseData);
  const r = next.inputs?.reach;
  if (!isObj(r) || !Array.isArray(r.sections)) throw new Error("the case has no inputs.reach");
  const applied = [], skipped = [];
  const src = res.source === "survey" ? "survey" : res.source === "terrain" ? "terrain" : res.dem?.source === "glo30" ? "dem" : "project_dem";
  for (const p of res.sections ?? []) {
    const s = r.sections.find((x) => x.id === p.id);
    if (!s) { skipped.push({ id: p.id, why: "la sección ya no existe en el caso" }); continue; }
    if (!okPts(p.pts)) { skipped.push({ id: p.id, why: p.problem ?? "sin puntos suficientes" }); continue; }
    if (JSON.stringify(s.line) !== JSON.stringify(p.line)) { skipped.push({ id: p.id, why: "la línea de la sección cambió después de la corrida" }); continue; }
    s.pts = p.pts;
    s.source = src;
    s.provenance = src === "terrain"
      ? { runId: run.runId, terrainRunId: res.terrain.runId, cad: res.terrain.cad.file, cad_sha256: res.terrain.cad.sha256, dxf_sha256: res.terrain.cad.dxf_sha256, layers: res.terrain.cad.layers, method: res.terrain.cad.method, crs: res.terrain.crs, offset: res.terrain.offset, base: res.terrain.base, cell_m: res.terrain.cell_m, surface_sha256: res.terrain.surface_sha256, cad_share: p.cad_share }
      : src === "survey"
      ? { runId: run.runId, file: res.survey.file, sha256: res.survey.sha256, crs: res.survey.crs, buffer_m: res.survey.buffer_m, points: p.n_points, max_gap_m: p.max_gap_m }
      : { runId: run.runId, dem: res.dem.name, ...(res.dem.file ? { file: res.dem.file } : {}), cell_m: res.dem.cell_m, crs: res.dem.crs, sha256: res.dem.sha256, layoutOnly: res.layoutOnly };
    // splice mode: record which part came from the plan and the step at each junction (same as the viewer)
    if (src === "terrain" && res.terrain?.mode === "splice" && p.splice)
      Object.assign(s.provenance, { mode: "splice", splice: { kept: p.splice.kept, cad: p.splice.cad, steps: (p.splice.steps ?? []).map((q) => ({ side: q.side, s: q.s, dz: q.dz })), junction_m: p.splice.junction_m } });
    if (s.banks && !(s.banks[0] >= p.pts[0].s && s.banks[1] <= p.pts[p.pts.length - 1].s)) delete s.banks;
    applied.push(p.id);
  }
  return { caseData: next, applied, skipped };
}

/**
 * Merge an edited reach (from the viewer) into the stored one, keeping provenance honest: points that
 * changed become `manual` (with the previous provenance under `editedFrom`), a moved line marks cut
 * geometry as stale. Returns the reach to store.
 * @param {any} prev stored inputs.reach (or null) @param {any} next edited reach
 */
export function mergeReach(prev, next) {
  const old = new Map((prev?.sections ?? []).map((s) => [s.id, s]));
  const moved = (a, b) => !Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.some((p, i) => Math.abs(p[0] - b[i][0]) > 1e-7 || Math.abs(p[1] - b[i][1]) > 1e-7);
  const sections = next.sections.map((s) => {
    const o = old.get(s.id);
    const out = { ...s };
    if (!s.pts) { delete out.source; delete out.provenance; return out; }
    if (o?.pts && JSON.stringify(o.pts) === JSON.stringify(s.pts)) {
      out.source = o.source; out.provenance = o.provenance ? { ...o.provenance } : undefined;
      if (!out.provenance) delete out.provenance;
      if (out.source !== "manual" && moved(o.line, s.line)) out.provenance = { ...(out.provenance ?? {}), stale: true };
    } else {
      out.source = "manual";
      out.provenance = { at: new Date().toISOString(), ...(o?.pts ? { editedFrom: { source: o.source, ...(o.provenance ?? {}) } } : {}) };
    }
    return out;
  });
  return { ...(prev ?? {}), ...next, sections };
}

/** Station of each section recomputed from its line and the axis (the viewer does the same with geo.js). */
export function restation(reach) {
  return reach.sections.map((s) => stationOfLine(reach.axis, s.line).station);
}
