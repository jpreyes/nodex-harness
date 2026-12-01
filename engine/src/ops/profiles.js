// Op `profiles` (HIDRO-CONTRACT §4.11): ground profiles of the reach's cross sections, cut from the case
// DEM (GLO-30 from the same cache as `watershed`, or a project GeoTIFF; engine/py/profiles.py) or from a
// survey (CSV/XLSX table or GIS points; engine/src/reach/survey.js) or from the fused surface of a terrain run
// (a CAD plan, §4.12). The op does not write the case: the
// viewer (`nxh map`) or `nxh reach apply <runId>` writes the points into inputs.reach with the run as
// their provenance.

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute, join, basename } from "node:path";
import { runWorker } from "../python.js";
import { checkReach } from "../reach/reach.js";
import { readSurvey, cutSections } from "../reach/survey.js";
import { readRun, defaultStore, RUN_ID_RE } from "../run-store.js";
import { readGeoTiff, sampleGrid } from "../terrain/grid.js";
import { frameOf, cumLength, pointAt, toUtm } from "../reach/geo.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const LAYOUT_CELL_M = 5; // a surface DEM coarser than this is for layout only
const TERRAIN_MODES = ["surface", "splice"];
const STEP_FLAG_M = 0.5; // a splice junction step above this is flagged

function checkInputs(p, reach) {
  const e = checkReach(reach).map((x) => `inputs.${x}`);
  if (p != null && !isObj(p)) return [...e, "inputs.profiles: { source: \"dem\" | \"survey\" | \"terrain\", sections?, dem?, survey?, terrain?, step_m? }"];
  const w = p ?? {};
  const src = w.source ?? "dem";
  if (!["dem", "survey", "terrain"].includes(src)) e.push('profiles.source: "dem", "survey" or "terrain"');
  if (src === "terrain" && w.terrain != null) {
    const t = w.terrain;
    if (!isObj(t) || (t.runId != null && !(typeof t.runId === "string" && RUN_ID_RE.test(t.runId)))) e.push("profiles.terrain: { runId?, mode?, junction_m? } of a terrain run (default runId: adopted.terrain)");
    else {
      if (t.mode != null && !TERRAIN_MODES.includes(t.mode)) e.push('profiles.terrain.mode: "surface" (the whole line from the fused surface) or "splice" (only the part on the CAD plan; the existing section outside)');
      if (t.junction_m != null && !(num(t.junction_m) && t.junction_m >= 0 && t.junction_m <= 50)) e.push("profiles.terrain.junction_m: m, between 0 (a step at the plan's edge) and 50 (a linear blend over that length inside the plan)");
    }
  }
  if (w.sections != null && !(Array.isArray(w.sections) && w.sections.every((x) => typeof x === "string"))) e.push("profiles.sections: ids of reach sections (all when absent)");
  if (w.step_m != null && !(num(w.step_m) && w.step_m > 0)) e.push("profiles.step_m: m, > 0");
  if (src === "dem" && w.dem != null && !(isObj(w.dem) && (w.dem.path ? typeof w.dem.path === "string" : (w.dem.source ?? "glo30") === "glo30"))) e.push('profiles.dem: { "source": "glo30" } or { "path": "...", "resolution_m"? } (default: inputs.watershed.dem)');
  if (src === "survey") {
    const s = w.survey;
    if (!isObj(s) || typeof s.file !== "string" || !s.file) e.push("profiles.survey: { file (CSV, XLSX, KML, KMZ, SHP or ZIP, relative to the case), crs?, columns?, layer?, zField?, buffer_m? }");
    else if (s.buffer_m != null && !(num(s.buffer_m) && s.buffer_m > 0 && s.buffer_m <= 100)) e.push("profiles.survey.buffer_m: m, > 0 and ≤ 100");
  }
  return e;
}

export default {
  name: "profiles",
  summary: "Perfiles del terreno en las secciones del tramo: cortados del DEM (GLO-30 o del proyecto), de un levantamiento (CSV/XLSX/KML/SHP) o de la superficie de una corrida terrain (plano CAD fusionado), con su procedencia.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const reach = caseData.inputs?.reach;
    const p = caseData.inputs?.profiles ?? {};
    const errs = checkInputs(caseData.inputs?.profiles, reach);
    if (errs.length) reject(errs);
    const ids = p.sections ?? reach.sections.map((s) => s.id);
    const missing = ids.filter((id) => !reach.sections.some((s) => s.id === id));
    if (missing.length) reject([`profiles.sections: no reach section ${missing.join(", ")}`]);
    const secs = reach.sections.filter((s) => ids.includes(s.id));
    if (!secs.length) reject(["profiles.sections: no sections to cut"]);
    const caseDir = dirname(casePath);
    const at = (x) => (isAbsolute(x) ? x : resolve(caseDir, x));
    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const src = p.source ?? "dem";
    let sections, dem = null, survey = null, terrain = null, layoutOnly = false, externals = {};

    if (src === "dem") {
      const d = p.dem ?? caseData.inputs?.watershed?.dem ?? { source: "glo30" };
      const req = {
        lines: secs.map((s) => ({ id: s.id, coords: s.line })),
        dem: d.path ? { ...d, absPath: at(d.path) } : { source: "glo30" },
        cacheDir: join(caseDir, ".nxh", "cache"),
        ...(p.step_m ? { step_m: p.step_m } : {}),
      };
      const r = await runWorker("profiles.py", req);
      if (!r.ok) { const e = new Error(r.kind === "internal" ? `profiles: ${r.error}` : r.error); if (r.kind === "input") e.inputErrors = [r.error]; throw e; }
      dem = { ...r.dem, ...(d.path ? { file: d.path } : {}) };
      layoutOnly = dem.source === "glo30" || dem.cell_m > LAYOUT_CELL_M;
      if (layoutOnly) flag("surface_dem_layout_only", `${dem.name}, celda ${dem.cell_m} m: un DEM de superficie no ve el cauce bajo el agua y, con esa celda, tampoco su forma; estos perfiles sirven para trazar el tramo y ubicar las secciones, no para la hidráulica del puente o la alcantarilla. Reemplácelos por levantamiento topográfico o batimetría`);
      else flag("dem_no_bathymetry", `${dem.name}, celda ${dem.cell_m} m: el DEM no ve bajo la superficie del agua; contraste el fondo del cauce con un levantamiento`);
      sections = r.sections.map((x) => ({ ...x, line: secs.find((s) => s.id === x.id).line }));
      for (const x of sections) {
        if (x.nodata) flag("dem_nodata", `sección ${x.id}: ${x.nodata} punto(s) sin dato en el DEM (fuera del DEM o sin dato); quedaron fuera`);
        x.n_points = x.pts.length;
        if (x.pts.length < 3) x.problem = "menos de 3 puntos con dato en el DEM";
      }
      externals = { python: r.env };
    } else if (src === "terrain") {
      ({ sections, terrain } = cutTerrain(caseData, casePath, secs, p, flag));
    } else {
      const s = p.survey;
      const file = at(s.file);
      if (!existsSync(file)) reject([`profiles.survey.file: no existe ${s.file}`]);
      let read;
      try { read = readSurvey(file, { crs: s.crs, columns: s.columns, layer: s.layer, zField: s.zField, name: basename(s.file) }); }
      catch (e) { reject([`profiles.survey: ${e.message}`]); }
      const buffer_m = s.buffer_m ?? 5;
      const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
      // a .shp has its .dbf and .prj next to it: their bytes are part of what was read
      survey = { file: s.file, sha256, crs: read.crs, buffer_m, points: read.points.length, skipped: read.skipped, read: read.read };
      for (const w of read.warnings ?? []) flag("survey_assumption", w);
      sections = cutSections(read.points, secs, { buffer_m, zone: read.zone ?? null });
      for (const x of sections) {
        if (x.n_points < 3) { x.problem = `${x.n_points} punto(s) a menos de ${buffer_m} m de la línea`; flag("survey_section_empty", `sección ${x.id}: ${x.problem}; no se cortó`); }
        else if (x.max_gap_m > Math.max(10, 0.25 * x.length_m)) flag("survey_gap", `sección ${x.id}: hueco de ${x.max_gap_m} m sin puntos (largo ${x.length_m} m); revise la cobertura del levantamiento`);
      }
      if (read.skipped) flag("survey_rows_skipped", `${read.skipped} fila(s) o punto(s) sin x, y o z numéricos quedaron fuera`);
    }

    const zmin = (pts) => Math.min(...pts.map((q) => q.z));
    const methodDem = dem ? `${dem.name}, celda ${dem.cell_m} m, ${dem.crs}; interpolación bilineal entre centros de celda cada ${p.step_m ?? dem.cell_m / 2} m` : null;
    const methodTerrain = terrain ? `${terrain.mode === "splice" ? "empalme del plano CAD en las secciones existentes, desde" : "superficie de"} la corrida terrain ${terrain.runId} (${terrain.cad.file}, capas ${terrain.cad.layers.join(", ")}, ${terrain.cad.method === "tin" ? "TIN" : "curvas"}, ${terrain.crs}; base ${terrain.base}), celda ${terrain.cell_m} m; interpolación bilineal entre centros de celda cada ${terrain.step_m} m` : null;
    const methodSurvey = survey ? `puntos de ${survey.file} (${survey.crs}) a menos de ${survey.buffer_m} m de la línea, proyectados sobre ella` : null;
    const used = { source: src, sections: ids, ...(terrain ? { terrain: terrain.runId, surface_sha256: terrain.surface_sha256, mode: terrain.mode, ...(terrain.mode === "splice" ? { junction_m: terrain.junction_m } : {}) } : {}), ...(dem ? { dem: `${dem.name}${dem.file ? ` (${dem.file})` : ""}`, dem_sha256: dem.sha256 } : {}), ...(survey ? { survey: survey.file, survey_sha256: survey.sha256 } : {}) };
    const assumptions = src === "terrain"
      ? ["la línea de la sección va de la ribera izquierda a la derecha mirando hacia aguas abajo; s es la distancia desde su primer punto", terrain.mode === "splice"
        ? `empalme: dentro de la cobertura del plano CAD, el plano sin mezcla; fuera, los puntos de la sección existente (mismo s sobre la misma línea)${terrain.junction_m ? `; transición lineal de ${terrain.junction_m} m hacia adentro del borde del plano` : "; escalón explícito en el borde del plano, informado por sección"}`
        : "dentro de la cobertura del plano CAD manda el plano; fuera, la base de la corrida terrain"]
      : src === "dem"
      ? ["la línea de la sección va de la ribera izquierda a la derecha mirando hacia aguas abajo; s es la distancia desde su primer punto", "superficie del DEM: no ve bajo el agua"]
      : ["la línea de la sección va de la ribera izquierda a la derecha mirando hacia aguas abajo; s es la distancia desde su primer punto", "los puntos se proyectan perpendicularmente sobre la línea; los que caen más allá de sus extremos quedan fuera"];
    const values = [
      { id: "n_sections", label: "Secciones cortadas", value: sections.filter((x) => !x.problem).length, unit: "-", method: src === "dem" ? methodDem : src === "terrain" ? methodTerrain : methodSurvey, source: src === "dem" ? "nxh engine/py/profiles.py" : src === "terrain" ? "nxh engine/src/ops/profiles.js (superficie terrain)" : "nxh engine/src/reach/survey.js", inputs: used, assumptions },
      ...(dem ? [{ id: "dem_cell", label: "Celda del DEM", value: dem.cell_m, unit: "m", method: methodDem, source: "nxh engine/py/profiles.py", inputs: used, assumptions }] : []),
      ...sections.filter((x) => !x.problem).map((x) => ({ id: `zmin_${x.id}`, label: `Cota mínima de la sección ${x.id}`, value: zmin(x.pts), unit: "m", method: src === "dem" ? methodDem : src === "terrain" ? methodTerrain : methodSurvey, source: src === "dem" ? "nxh engine/py/profiles.py" : src === "terrain" ? "nxh engine/src/ops/profiles.js (superficie terrain)" : "nxh engine/src/reach/survey.js", inputs: used, assumptions })),
    ];
    return {
      op: "profiles",
      source: src,
      quality: flags.some((f) => !["dem_no_bathymetry", "terrain_base_in_section"].includes(f.code)) || layoutOnly ? "verify" : "ok",
      flags,
      values,
      warnings: flags.map((f) => f.message),
      layoutOnly,
      dem,
      survey,
      terrain,
      sections,
      use: "nxh reach apply <runId> --case <caso> (o el visor nxh map) escribe estos puntos en inputs.reach.sections con esta corrida como procedencia",
      ...(externals.python ? { externals } : {}),
    };
  },
};

/**
 * Sections cut from the fused surface of a terrain run (HIDRO-CONTRACT §4.12): the run must be a finished,
 * intact terrain run of the case's store; each line is sampled every step_m (half a cell by default, at most
 * 500 points) with bilinear interpolation between cell centres; s is measured in the reach frame.
 */
function cutTerrain(caseData, casePath, secs, p, flag) {
  const runId = p.terrain?.runId ?? caseData.adopted?.terrain?.runId;
  if (!runId || !RUN_ID_RE.test(runId)) reject(["profiles.terrain.runId: the terrain run to cut from (or adopted.terrain)"]);
  let run;
  try { run = readRun(defaultStore(casePath), runId); } catch (e) { reject([`profiles.terrain.runId: ${e.message}`]); }
  if (run.manifest.op !== "terrain" || run.manifest.status !== "ok") reject([`profiles.terrain.runId: ${runId} is not a finished terrain run`]);
  if (!run.intact) reject([`profiles.terrain.runId: run ${runId} is not intact (its hashes do not match)`]);
  const res = run.result;
  const f = run.files.find((x) => x.role === "terrain");
  if (!res.surface || !f) reject([`profiles.terrain.runId: run ${runId} has no surface (${(res.flags ?? []).map((x) => x.code).join(", ") || "sin superficie"})`]);
  const g = readGeoTiff(readFileSync(f.path));
  const zone = { zone: res.cad.crs.zone, south: res.cad.crs.south };
  const step = p.step_m ?? g.cell / 2;
  const mode = p.terrain?.mode ?? "surface", junction = p.terrain?.junction_m ?? 0;
  const cadBand = g.bands.length >= 3;
  if (mode === "splice" && !cadBand) flag("terrain_no_cad_band", `la corrida ${runId} no guarda la cota del plano sin mezcla (corrida anterior a la banda z_cad): el empalme usa solo donde el plano pesa 100 %; la franja de mezcla queda con la sección existente. Reconstruya la superficie para empalmar hasta el borde del plano`);
  const fr = frameOf(caseData.inputs.reach.axis);
  const sections = secs.map((s) => {
    const P = s.line.map(fr.fwd), L = cumLength(P).at(-1);
    const n = Math.min(499, Math.max(2, Math.ceil(L / step - 0.01)));
    const samples = [];
    for (let k = 0; k <= n; k++) {
      const t = (L * k) / n, q = pointAt(P, t), [lon, lat] = fr.inv([q.x, q.y]), u = toUtm(lon, lat, zone);
      const z = sampleGrid(g, u.x, u.y, 0), w = sampleGrid(g, u.x, u.y, 1) ?? 0;
      const zc = cadBand ? sampleGrid(g, u.x, u.y, 2) : z != null && w >= 0.999 ? z : null;
      samples.push({ s: t, z, w, zc });
    }
    const pts = [];
    let nodata = 0, cad = 0;
    for (const q of samples) {
      if (q.z == null) { nodata++; continue; }
      if (q.w >= 0.5) cad++;
      pts.push({ s: +q.s.toFixed(3), z: +q.z.toFixed(3) });
    }
    const x = { id: s.id, line: s.line, length_m: +L.toFixed(3), step_m: +(L / n).toFixed(3), pts, n_points: pts.length, nodata, cad_share: pts.length ? +(cad / pts.length).toFixed(3) : 0 };
    if (mode === "splice") {
      const sp = spliceSection(s, samples, { junction, step: L / n });
      if (sp.fallback) flag(`splice_${sp.fallback}`, sp.fallback === "no_existing"
        ? `secciones sin puntos existentes (${secs.filter((q) => !(q.pts?.length >= 2)).map((q) => q.id).join(", ")}): el empalme no tiene planicies que conservar; se cortaron enteras de la superficie (plano y base)`
        : `secciones cuya línea cambió después de cortar sus puntos (${secs.filter((q) => q.provenance?.stale).map((q) => q.id).join(", ")}): sus puntos no corresponden a la línea; se cortaron enteras de la superficie`);
      else Object.assign(x, { pts: sp.pts, n_points: sp.pts.length, nodata: 0, cad_share: sp.cad_share, splice: sp.info });
    } else if (nodata) flag("terrain_partial_coverage", `sección ${x.id}: ${nodata} punto(s) fuera de la superficie de ${runId}; quedaron fuera`);
    if (x.pts.length < 3) x.problem = "menos de 3 puntos con dato en la superficie";
    return x;
  });
  if (mode === "splice") {
    const big = sections.filter((x) => x.splice?.steps.some((q) => q.dz != null && Math.abs(q.dz) > STEP_FLAG_M));
    if (big.length) flag("splice_step", `escalón en el borde del plano mayor que ${STEP_FLAG_M} m en ${big.map((x) => `${x.id} (${x.splice.steps.filter((q) => q.dz != null).map((q) => `${q.side === "left" ? "izq." : "der."} ${q.dz > 0 ? "+" : ""}${q.dz.toFixed(2)} m`).join(", ")})`).join("; ")}: el plano y la sección existente no calzan en cota ahí; revise la referencia vertical${junction ? "" : " o use una transición (junction_m)"}`);
    const none = sections.filter((x) => x.splice && !x.splice.cad.length);
    if (none.length) flag("splice_outside_cad", `secciones ${none.map((x) => x.id).join(", ")} no tocan el plano: quedan como estaban`);
  } else {
    const base = sections.filter((x) => !x.problem && x.cad_share < 1);
    if (base.length) flag("terrain_base_in_section", `secciones ${base.map((x) => `${x.id} (${Math.round(x.cad_share * 100)} % del plano)`).join(", ")}: parte del perfil viene de la base (${res.fuse?.base === "dem" ? "GLO-30" : res.fuse?.base}), fuera de la cobertura del plano`);
  }
  const kept = [...new Set(sections.filter((x) => x.splice).map((x) => x.splice.kept.source ?? "sin fuente"))];
  const terrain = {
    runId, file: f.path.split(/[\/]/).pop(), surface_sha256: run.manifest.outputs.find((o) => o.role === "terrain")?.sha256 ?? null,
    cad: { file: res.cad.file, sha256: res.cad.sha256, dxf_sha256: res.cad.dxf_sha256, layers: res.cad.layers, method: res.cad.method },
    crs: res.cad.crs.label, offset: res.cad.offset, base: mode === "splice" ? `sección existente (${kept.join(", ") || "—"})` : res.fuse?.base ?? "none", surface_base: res.fuse?.base ?? "none",
    mode, ...(mode === "splice" ? { junction_m: junction } : {}), cell_m: g.cell, step_m: +step.toFixed(3),
  };
  return { sections, terrain };
}

/**
 * Splice the CAD plan into an existing section: the samples of the line that fall on the plan (its own z,
 * before the blend with the base) replace the existing points there; the existing points elsewhere stay.
 * At each edge of the plan inside the line the step z_plan − z_existing is reported; with junction > 0 the
 * plan's samples within that distance of the edge blend linearly into the existing section.
 * @param {any} sec the existing reach section @param {{ s: number, zc: number|null }[]} samples along its line
 * @param {{ junction: number, step: number }} o
 */
export function spliceSection(sec, samples, { junction, step }) {
  if (sec.provenance?.stale) return { fallback: "stale_existing" };
  if (!(Array.isArray(sec.pts) && sec.pts.length >= 2)) return { fallback: "no_existing" };
  const ex = [...sec.pts].sort((a, b) => a.s - b.s);
  const exAt = (s) => {
    if (s < ex[0].s - 1e-9 || s > ex[ex.length - 1].s + 1e-9) return null;
    for (let i = 1; i < ex.length; i++) if (s <= ex[i].s) { const a = ex[i - 1], b = ex[i]; return b.s === a.s ? b.z : a.z + ((b.z - a.z) * (s - a.s)) / (b.s - a.s); }
    return ex[ex.length - 1].z;
  };
  const runs = [];
  for (let k = 0; k < samples.length; k++) if (samples[k].zc != null) { if (runs.length && runs[runs.length - 1][1] === k - 1) runs[runs.length - 1][1] = k; else runs.push([k, k]); }
  const last = samples.length - 1;
  const r3 = (v) => +v.toFixed(3);
  const keptInfo = { source: sec.source ?? null, ...(sec.provenance?.runId ? { runId: sec.provenance.runId } : {}), ...(sec.provenance?.file ? { file: sec.provenance.file } : {}), ...(sec.provenance?.sha256 ? { sha256: sec.provenance.sha256 } : {}) };
  if (!runs.length) return { pts: ex.map((q) => ({ s: q.s, z: q.z })), cad_share: 0, info: { kept: keptInfo, cad: [], steps: [], junction_m: junction, kept_points: ex.length, cad_points: 0 } };
  const tol = step / 2;
  const S = samples.map((q) => q.s);
  const inside = (s) => runs.some(([a, b]) => s >= S[a] - tol && s <= S[b] + tol);
  const out = ex.filter((q) => !inside(q.s)).map((q) => ({ s: q.s, z: q.z, from: "existing" }));
  const steps = [];
  for (const [a, b] of runs) {
    for (const [k, side] of [[a, "left"], [b, "right"]]) {
      if ((side === "left" && k === 0) || (side === "right" && k === last)) continue; // the plan reaches the end of the line: no junction
      const ze = exAt(S[k]);
      steps.push({ side, s: r3(S[k]), z_cad: r3(samples[k].zc), z_existing: ze == null ? null : r3(ze), dz: ze == null ? null : r3(samples[k].zc - ze) });
    }
    for (let k = a; k <= b; k++) {
      let z = samples[k].zc;
      if (junction > 0) {
        const d = Math.min(a > 0 ? S[k] - S[a] : Infinity, b < last ? S[b] - S[k] : Infinity);
        const ze = d < junction ? exAt(S[k]) : null;
        if (ze != null) { const t = d / junction; z = t * z + (1 - t) * ze; }
      }
      out.push({ s: S[k], z, from: "cad" });
    }
  }
  out.sort((p, q) => p.s - q.s);
  const pts = [];
  for (const q of out) { const v = { s: r3(q.s), z: r3(q.z) }; if (pts.length && Math.abs(pts[pts.length - 1].s - v.s) < 1e-3) { if (q.from === "cad") pts[pts.length - 1] = v; continue; } pts.push(v); }
  const nCad = out.filter((q) => q.from === "cad").length;
  return {
    pts, cad_share: +(nCad / out.length).toFixed(3),
    info: { kept: keptInfo, cad: runs.map(([a, b]) => [r3(S[a]), r3(S[b])]), steps, junction_m: junction, kept_points: out.length - nCad, cad_points: nCad },
  };
}

/**
 * The splice record of a profiles run in the provenance of the sections it wrote (after applyProfiles):
 * provenance.splice = { kept (the source of the points kept outside the plan), cad intervals, steps, junction_m }.
 * Returns the case (mutated in place).
 * @param {any} caseData output of applyProfiles @param {any} result the profiles run result
 */
export function withSpliceProvenance(caseData, result) {
  if (result?.terrain?.mode !== "splice") return caseData;
  for (const x of result.sections ?? []) {
    const s = caseData.inputs?.reach?.sections?.find((q) => q.id === x.id);
    if (!s || !x.splice || s.provenance?.runId == null) continue;
    s.provenance.mode = "splice";
    s.provenance.splice = { kept: x.splice.kept, cad: x.splice.cad, steps: x.splice.steps.map((q) => ({ side: q.side, s: q.s, dz: q.dz })), junction_m: x.splice.junction_m };
  }
  return caseData;
}
