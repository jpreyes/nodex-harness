// Op `profiles` (HIDRO-CONTRACT §4.11): ground profiles of the reach's cross sections, cut from the case
// DEM (GLO-30 from the same cache as `watershed`, or a project GeoTIFF; engine/py/profiles.py) or from a
// survey (CSV/XLSX table or GIS points; engine/src/reach/survey.js). The op does not write the case: the
// viewer (`nxh map`) or `nxh reach apply <runId>` writes the points into inputs.reach with the run as
// their provenance.

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute, join, basename } from "node:path";
import { runWorker } from "../python.js";
import { checkReach } from "../reach/reach.js";
import { readSurvey, cutSections } from "../reach/survey.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const LAYOUT_CELL_M = 5; // a surface DEM coarser than this is for layout only

function checkInputs(p, reach) {
  const e = checkReach(reach).map((x) => `inputs.${x}`);
  if (p != null && !isObj(p)) return [...e, "inputs.profiles: { source: \"dem\" | \"survey\", sections?, dem?, survey?, step_m? }"];
  const w = p ?? {};
  const src = w.source ?? "dem";
  if (!["dem", "survey"].includes(src)) e.push('profiles.source: "dem" or "survey"');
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
  summary: "Perfiles del terreno en las secciones del tramo: cortados del DEM (GLO-30 o del proyecto) o de un levantamiento (CSV/XLSX/KML/SHP), con su procedencia.",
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
    let sections, dem = null, survey = null, layoutOnly = false, externals = {};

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
    const methodSurvey = survey ? `puntos de ${survey.file} (${survey.crs}) a menos de ${survey.buffer_m} m de la línea, proyectados sobre ella` : null;
    const used = { source: src, sections: ids, ...(dem ? { dem: `${dem.name}${dem.file ? ` (${dem.file})` : ""}`, dem_sha256: dem.sha256 } : {}), ...(survey ? { survey: survey.file, survey_sha256: survey.sha256 } : {}) };
    const assumptions = src === "dem"
      ? ["la línea de la sección va de la ribera izquierda a la derecha mirando hacia aguas abajo; s es la distancia desde su primer punto", "superficie del DEM: no ve bajo el agua"]
      : ["la línea de la sección va de la ribera izquierda a la derecha mirando hacia aguas abajo; s es la distancia desde su primer punto", "los puntos se proyectan perpendicularmente sobre la línea; los que caen más allá de sus extremos quedan fuera"];
    const values = [
      { id: "n_sections", label: "Secciones cortadas", value: sections.filter((x) => !x.problem).length, unit: "-", method: src === "dem" ? methodDem : methodSurvey, source: src === "dem" ? "nxh engine/py/profiles.py" : "nxh engine/src/reach/survey.js", inputs: used, assumptions },
      ...(dem ? [{ id: "dem_cell", label: "Celda del DEM", value: dem.cell_m, unit: "m", method: methodDem, source: "nxh engine/py/profiles.py", inputs: used, assumptions }] : []),
      ...sections.filter((x) => !x.problem).map((x) => ({ id: `zmin_${x.id}`, label: `Cota mínima de la sección ${x.id}`, value: zmin(x.pts), unit: "m", method: src === "dem" ? methodDem : methodSurvey, source: src === "dem" ? "nxh engine/py/profiles.py" : "nxh engine/src/reach/survey.js", inputs: used, assumptions })),
    ];
    return {
      op: "profiles",
      source: src,
      quality: flags.some((f) => f.code !== "dem_no_bathymetry") || layoutOnly ? "verify" : "ok",
      flags,
      values,
      warnings: flags.map((f) => f.message),
      layoutOnly,
      dem,
      survey,
      sections,
      use: "nxh reach apply <runId> --case <caso> (o el visor nxh map) escribe estos puntos en inputs.reach.sections con esta corrida como procedencia",
      ...(externals.python ? { externals } : {}),
    };
  },
};
