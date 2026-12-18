// `nxh map` — the reach and structure API (HIDRO-CONTRACT §1 and §4.11). The viewer lays out a reach
// (axis and cross sections), gets each section's ground from the DEM, a survey, a HEC-RAS model or by
// hand, fills the bridge or culvert, runs the op and adopts the run. Every endpoint validates its input,
// writes only the case file (and uploads under <case>/.nxh/inputs/), and restores the case bytes when
// the run it triggers fails. Runs go through the engine and its run store like any other.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, basename, extname, resolve, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { run, show, flood } from "../../engine/src/index.js";
import { listCaseRuns, RUN_ID_RE } from "../../engine/src/run-store.js";
import { returnPeriods } from "../../engine/src/mc/return-period.js";
import { checkReach, mergeReach, applyProfiles, bridgeFromReach, culvertFromReach, ID_RE } from "../../engine/src/reach/reach.js";
import { stationOfLine, frameOf, project } from "../../engine/src/reach/geo.js";
import { readGis, pickFeature } from "../../engine/src/import/gis.js";
import { readSurvey } from "../../engine/src/reach/survey.js";
import { hecrasReachCase } from "../../engine/src/import/hecras.js";
import { exportHecras } from "../case-io.js";
import { checkInputs as checkBridge } from "../../engine/src/ops/bridge.js";
import { checkInputs as checkCulvert } from "../../engine/src/ops/culvert.js";
import { MC } from "../../engine/src/mc/tables.js";
import { INLET_CODES } from "../../engine/src/hydraulics/culvert.js";
import { readDerivedStreams } from "../../engine/src/ops/watershed.js";

/** Choices of the structure forms, from the MC tables the ops read. */
const OPTIONS = {
  materials: Object.keys(MC.culverts.manning_n.rows),
  entrances: Object.keys(MC.culverts.ke.rows),
  soils: Object.keys(MC.culverts.v_max.rows),
  inletCodes: Object.entries(INLET_CODES).map(([code, x]) => ({ code: Number(code), label: x.label, shape: x.shape })),
  pierShapes: Object.keys(MC.scour.pier.Ks.rows),
  abutmentTypes: Object.keys(MC.scour.abutment.KF.rows),
};

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
const STRUCT_OPS = ["bridge", "culvert", "profiles"];
const UPLOAD_EXT = [".dwg", ".dxf", ".csv", ".txt", ".xlsx", ".kml", ".kmz", ".zip", ".shp", ".dbf", ".prj", ".shx", ".cpg", ".g01", ".g02", ".g03", ".g04", ".g05", ".g06", ".g07", ".g08", ".g09", ".f01", ".f02", ".f03", ".f04", ".f05", ".f06", ".f07", ".f08", ".f09"];
export const MAX_UPLOAD = 24 * 1024 * 1024;
export const MAX_CAD_UPLOAD = 64 * 1024 * 1024; // a DXF export of a survey plan is often tens of MB

/**
 * @param {{ CASE: string, STORE: string, readCaseFile: Function, writeCaseFile: Function, body: Function, HttpError: any,
 *   lock: { job: any }, log: Function, streamsOf: (runId?: string) => any }} ctx
 */
export function reachApi(ctx) {
  const { CASE, STORE, readCaseFile, writeCaseFile, body, HttpError, lock, log } = ctx;
  const CASE_DIR = dirname(CASE);
  const INPUTS = join(CASE_DIR, ".nxh", "inputs");
  const bad = (msg) => { throw new HttpError(400, msg); };
  /** A path given by the page: relative to the case, inside the case folder. */
  const inside = (p) => {
    if (typeof p !== "string" || !p || p.length > 400) bad("file: ruta relativa al caso");
    const abs = resolve(CASE_DIR, p);
    if (!abs.startsWith(CASE_DIR + sep)) bad("file: la ruta debe quedar dentro de la carpeta del caso");
    if (!existsSync(abs)) bad(`file: no existe ${p}`);
    return abs;
  };
  const rel = (abs) => relative(CASE_DIR, abs).split(sep).join("/");
  const sha = (abs) => createHash("sha256").update(readFileSync(abs)).digest("hex");

  /** Write the case, run an op, restore the case bytes if the run fails. */
  async function writeAndRun(op, next, eol, bytes, after) {
    if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
    lock.job = { startedAt: new Date().toISOString(), op };
    try {
      writeCaseFile(CASE, next, eol);
      const out = await run(op, CASE);
      if (!out.ok) {
        writeFileSync(CASE, bytes);
        const error = out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ");
        log(`${op} falló (${out.runId ?? "sin corrida"}): ${error}`);
        return { ok: false, runId: out.runId ?? null, restored: true, error };
      }
      let extra = {};
      if (after) {
        try { extra = after(out) ?? {}; } catch (e) { writeFileSync(CASE, bytes); return { ok: false, runId: out.runId, restored: true, error: e.message }; }
      }
      log(`${op} ${out.runId}`);
      return { ok: true, runId: out.runId, quality: out.result.quality, flags: out.result.flags ?? [], ...extra };
    } finally {
      lock.job = null;
    }
  }

  function runsOf(adopted) {
    return listCaseRuns(STORE, CASE).filter((m) => STRUCT_OPS.includes(m.op)).map((m) => {
      let r = null;
      if (m.status === "ok") { try { r = JSON.parse(readFileSync(join(STORE, m.runId, "result.json"), "utf8")); } catch { /* listed anyway */ } }
      return { runId: m.runId, op: m.op, status: m.status, startedAt: m.startedAt, error: m.error?.message ?? null,
        compliant: r?.compliant ?? null, quality: r?.quality ?? null, flags: (r?.flags ?? []).map((f) => f.code), source: r?.source ?? null,
        adopted: adopted?.[m.op]?.runId === m.runId };
    });
  }

  function flowsOf(data) {
    let T = null;
    try { T = returnPeriods({ type: data.structure?.type, roadCategory: data.structure?.roadCategory, culvertClass: data.inputs?.return_period?.culvertClass }); } catch (e) { T = { error: e.message }; }
    const ad = data.adopted?.design_flow;
    let adopted = null;
    if (ad?.runId && RUN_ID_RE.test(ad.runId)) {
      const s = show(STORE, ad.runId);
      if (s.ok && s.manifest.status === "ok") {
        const q = (t) => s.result.values.find((v) => v.id === `q_design_T${t}`)?.value ?? null;
        adopted = { runId: ad.runId, justification: ad.justification ?? null, intact: s.intact, design: T?.T_design ? q(T.T_design) : null, verification: T?.T_verification ? q(T.T_verification) : null };
      } else adopted = { runId: ad.runId, error: s.ok ? `corrida ${s.manifest.status}` : s.error.message };
    }
    return { T, adopted };
  }

  function uploads() {
    if (!existsSync(INPUTS)) return [];
    const out = [];
    for (const d of readdirSync(INPUTS)) {
      const p = join(INPUTS, d);
      if (!statSync(p).isDirectory()) continue;
      for (const f of readdirSync(p)) if (!/\.(dbf|prj|shx|cpg)$/i.test(f)) out.push({ file: rel(join(p, f)), name: f, dir: d });
    }
    return out;
  }

  // ------------------------------------------------------------------ validation helpers
  const okLL = (p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

  /** Points of a GeoJSON-like stream network of a watershed run: the nearest vertex to a point. */
  function nearestStreamVertex(runId, lon, lat) {
    const s = show(STORE, runId);
    if (!s.ok || s.manifest.op !== "watershed" || s.manifest.status !== "ok") bad(`run: ${runId} no es una corrida de cuenca terminada`);
    const f = s.files.find((x) => x.role === "streams");
    // a run without its own network may have one computed afterwards (nxh map, nxh streams), outside the run
    const dv = f ? null : readDerivedStreams(STORE, runId);
    if (!f && !dv?.derived?.pinnable) bad(`la corrida ${runId} no tiene red del DEM (streams.geojson): calcúlela en el visor o con nxh streams, o recalcule la cuenca`);
    const gj = f ? JSON.parse(readFileSync(f.path, "utf8")) : dv;
    const frame = frameOf([[lon, lat], [lon + 1e-4, lat]]);
    const p0 = frame.fwd([lon, lat]);
    let best = null;
    for (const ft of gj.features) ft.geometry.coordinates.forEach((c, i) => {
      const q = frame.fwd(c), d = Math.hypot(q[0] - p0[0], q[1] - p0[1]);
      if (!best || d < best.d) best = { d, lon: c[0], lat: c[1], area: ft.properties.areas?.[i] ?? null };
    });
    return { best, network: f ? s.result.network : dv.network };
  }

  return async function handle(req, url, route) {
    // ---------------------------------------------------------------- reads
    if (route === "GET /api/reach") {
      const { data } = readCaseFile(CASE);
      const adopted = { bridge: data.adopted?.bridge ?? null, culvert: data.adopted?.culvert ?? null };
      return {
        ok: true,
        case: { file: basename(CASE), name: data.name ?? null, site: data.site ?? null, structure: data.structure ?? null },
        reach: data.inputs?.reach ?? null,
        bridge: data.inputs?.bridge ?? null,
        culvert: data.inputs?.culvert ?? null,
        culvertClass: data.inputs?.return_period?.culvertClass ?? null,
        profiles: data.inputs?.profiles ?? null,
        watershedDem: data.inputs?.watershed?.dem ?? null,
        flows: flowsOf(data),
        runs: runsOf(data.adopted),
        adopted,
        uploads: uploads(),
        options: OPTIONS,
        job: lock.job ? { startedAt: lock.job.startedAt, op: lock.job.op } : null,
      };
    }
    if (route === "GET /api/run") {
      const id = url.searchParams.get("id");
      if (!id || !RUN_ID_RE.test(id)) bad("id: no es un runId");
      const s = show(STORE, id);
      if (!s.ok) throw new HttpError(404, s.error.message);
      if (!STRUCT_OPS.includes(s.manifest.op)) bad(`la corrida ${id} es de ${s.manifest.op}`);
      return { ok: true, runId: id, op: s.manifest.op, status: s.manifest.status, intact: s.intact, startedAt: s.manifest.startedAt, error: s.manifest.error?.message ?? null, result: s.manifest.status === "ok" ? s.result : null };
    }

    if (route === "GET /api/flood") {
      const id = url.searchParams.get("id");
      if (!id || !RUN_ID_RE.test(id)) bad("id: no es un runId");
      const fl = flood(STORE, id);
      return fl.ok ? fl : { ok: false, runId: id, error: fl.error.message };
    }

    // ---------------------------------------------------------------- reach layout
    if (route === "POST /api/reach") {
      const b = await body(req, 8 * 1024 * 1024);
      if (!isObj(b) || !Array.isArray(b.axis) || !Array.isArray(b.sections)) bad("cuerpo: { axis: [[lon, lat], …], sections: [{ id, station, line, pts?, banks?, n?, name?, ineffective? }], n? }");
      const { bytes, data, eol } = readCaseFile(CASE);
      void bytes;
      const prev = data.inputs?.reach ?? null;
      const clean = (s) => {
        if (!isObj(s)) return s;
        const o = {};
        for (const k of ["id", "name", "station", "line", "pts", "banks", "n", "ineffective", "lengths", "Cc", "Ce", "otherBridge", "source", "provenance", "lineFrom"]) if (s[k] !== undefined && s[k] !== null) o[k] = s[k];
        return o;
      };
      const next = { axis: b.axis, ...(b.n != null ? { n: b.n } : {}), sections: b.sections.map(clean).sort((x, y) => x.station - y.station) };
      if (b.n === null && prev) delete prev.n;
      const merged = mergeReach(prev, next);
      const errs = checkReach(merged);
      if (errs.length) bad(errs.join("; "));
      const nd = structuredClone(data);
      if (!isObj(nd.inputs)) nd.inputs = {};
      nd.inputs.reach = merged;
      // a bridge or culvert built on the reach must still find its sections
      const fb = nd.inputs.bridge?.fromReach?.bridgeSection;
      const warnings = [];
      if (fb && !merged.sections.some((s) => s.id === fb)) warnings.push(`la sección del puente (${fb}) ya no está en el tramo: elíjala de nuevo en Estructura`);
      const ft = nd.inputs.culvert?.fromReach?.tailwaterSection;
      if (ft && !merged.sections.some((s) => s.id === ft)) warnings.push(`la sección de salida de la alcantarilla (${ft}) ya no está en el tramo`);
      writeCaseFile(CASE, nd, eol);
      log(`tramo guardado: ${merged.axis.length} vértices, ${merged.sections.length} secciones`);
      return { ok: true, reach: merged, warnings };
    }

    // ---------------------------------------------------------------- uploads (inside .nxh/inputs)
    if (route === "POST /api/upload") {
      const b = await body(req, Math.ceil(MAX_CAD_UPLOAD * 1.4));
      if (!isObj(b) || !Array.isArray(b.files) || !b.files.length || b.files.length > 8) bad("cuerpo: { files: [{ name, base64 }] } (1 a 8 archivos: un .shp va con su .dbf y su .prj)");
      const files = b.files.map((f) => {
        if (!isObj(f) || typeof f.name !== "string" || typeof f.base64 !== "string") bad("files[]: { name, base64 }");
        const name = basename(f.name).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80);
        const ext = extname(name).toLowerCase();
        if (!UPLOAD_EXT.includes(ext)) bad(`${name}: tipo no admitido (${UPLOAD_EXT.join(" ")})`);
        const buf = Buffer.from(f.base64, "base64");
        const max = [".dwg", ".dxf"].includes(ext) ? MAX_CAD_UPLOAD : MAX_UPLOAD;
        if (!buf.length || buf.length > max) bad(`${name}: vacío o mayor que ${max / 1048576} MB`);
        return { name, ext, buf };
      });
      const h = createHash("sha256");
      for (const f of [...files].sort((a, c) => a.name.localeCompare(c.name))) h.update(f.name).update(f.buf);
      const dir = join(INPUTS, h.digest("hex").slice(0, 12));
      mkdirSync(dir, { recursive: true });
      for (const f of files) writeFileSync(join(dir, f.name), f.buf);
      const main = files.find((f) => [".dwg", ".dxf", ".kml", ".kmz", ".zip", ".shp", ".csv", ".txt", ".xlsx"].includes(f.ext) || /^\.g\d\d$/.test(f.ext)) ?? files[0];
      const abs = join(dir, main.name);
      const out = { ok: true, file: rel(abs), sha256: sha(abs), files: files.map((f) => rel(join(dir, f.name))) };
      try {
        if ([".kml", ".kmz", ".zip", ".shp"].includes(main.ext)) {
          const g = readGis(abs, { crs: b.crs });
          out.kind = "gis";
          out.gis = { format: g.format, warnings: g.warnings, layers: g.layers.map((l) => ({ name: l.name, crs: l.crs, features: l.features.slice(0, 20000).map((f) => ({ index: f.index, name: f.name, type: f.type, coords: f.coords, props: f.props })) })) };
        } else if ([".csv", ".txt", ".xlsx"].includes(main.ext)) {
          out.kind = "table";
          try { const r = readSurvey(abs, { crs: b.crs, columns: b.columns }); out.table = { points: r.points.length, skipped: r.skipped, crs: r.crs, read: r.read, warnings: r.warnings, sample: r.points.slice(0, 5000).map((p) => [p.lon, p.lat, p.z]) }; }
          catch (e) { out.table = { error: e.message }; }
        } else if (/^\.g\d\d$/.test(main.ext)) out.kind = "hecras";
        else if ([".dwg", ".dxf"].includes(main.ext)) out.kind = "cad"; // the page asks /api/terrain/inspect next
      } catch (e) { out.error = e.message; }
      log(`archivo recibido: ${out.file}`);
      return out;
    }

    // ---------------------------------------------------------------- GIS features → case
    if (route === "POST /api/gis/apply") {
      const b = await body(req);
      if (!isObj(b) || !["axis", "sections", "outlet", "boundary"].includes(b.use)) bad('cuerpo: { file, layer, features?: [índices], use: "axis" | "sections" | "outlet" | "boundary", crs?, reverse?, snap_m?, run? }');
      const abs = inside(b.file);
      let g;
      try { g = readGis(abs, { crs: b.crs }); } catch (e) { bad(e.message); }
      let layer;
      try { layer = pickFeature(g, b.layer).layer; } catch (e) { bad(e.message); }
      const idx = b.features == null ? layer.features.map((f) => f.index) : b.features;
      if (!Array.isArray(idx) || !idx.length || !idx.every((i) => Number.isInteger(i))) bad("features: índices de elementos de la capa");
      const feats = idx.map((i) => layer.features.find((f) => f.index === i) ?? bad(`la capa ${layer.name} no tiene el elemento ${i}`));
      const from = (f) => ({ file: b.file, sha256: sha(abs), layer: layer.name, feature: f.index, ...(f.name ? { name: f.name } : {}), crs: layer.crs });
      const { bytes, data, eol } = readCaseFile(CASE);
      const nd = structuredClone(data);
      if (!isObj(nd.inputs)) nd.inputs = {};

      if (b.use === "axis") {
        if (feats.length !== 1 || feats[0].type !== "LineString") bad("eje: elija un solo elemento de tipo línea");
        let axis = feats[0].coords.map((c) => [c[0], c[1]]);
        if (b.reverse) axis = axis.reverse();
        const r = nd.inputs.reach ?? { sections: [] };
        r.axis = axis;
        r.axisFrom = { ...from(feats[0]), ...(b.reverse ? { reversed: true } : {}) };
        r.sections = (r.sections ?? []).map((s) => (s.source === "hecras" ? s : { ...s, station: +stationOfLine(axis, s.line).station.toFixed(3) })).sort((x, y) => x.station - y.station);
        const errs = checkReach(r);
        if (errs.length) bad(`con este eje el tramo no es válido: ${errs.join("; ")}`);
        nd.inputs.reach = r;
        writeCaseFile(CASE, nd, eol);
        return { ok: true, reach: r };
      }
      if (b.use === "sections") {
        const r = nd.inputs.reach;
        if (!r?.axis) bad("primero el eje del tramo (dibujado o importado): las secciones se ubican por su cruce con él");
        const lines = feats.filter((f) => f.type === "LineString");
        if (!lines.length) bad("secciones: la selección no tiene líneas");
        const f0 = frameOf(r.axis), A = r.axis.map(f0.fwd);
        const ids = new Set(r.sections.map((s) => s.id));
        const added = [];
        for (const f of lines) {
          let line = f.coords.map((c) => [c[0], c[1]]);
          // left bank first, looking downstream: the first point must lie left of the axis
          const pa = project(A, f0.fwd(line[0])), pb = project(A, f0.fwd(line[line.length - 1]));
          if (pa.offset < pb.offset) line = line.reverse();
          let id = (f.name && ID_RE.test(f.name) ? f.name : `K${f.index + 1}`);
          while (ids.has(id)) id = `${id.slice(0, 28)}_${ids.size}`;
          ids.add(id);
          const st = stationOfLine(r.axis, line);
          added.push({ id, ...(f.name ? { name: String(f.name).slice(0, 80) } : {}), station: +st.station.toFixed(3), line, lineFrom: from(f) });
        }
        r.sections = [...r.sections, ...added].sort((x, y) => x.station - y.station);
        const errs = checkReach(r);
        if (errs.length) bad(errs.join("; "));
        writeCaseFile(CASE, nd, eol);
        return { ok: true, reach: r, added: added.map((s) => s.id) };
      }
      if (b.use === "outlet") {
        if (feats.length !== 1 || feats[0].type !== "Point") bad("exutorio: elija un solo punto");
        if (typeof b.run !== "string" || !RUN_ID_RE.test(b.run)) bad("run: la corrida de cuenca cuya red del DEM se usa para fijar el punto");
        const [lon, lat] = feats[0].coords;
        const snap = num(b.snap_m) ? Math.min(Math.max(b.snap_m, 0), 500) : 60;
        const { best, network } = nearestStreamVertex(b.run, lon, lat);
        if (!best || best.d > snap) bad(`el punto queda a ${best ? best.d.toFixed(0) : "?"} m del cauce más cercano de la red del DEM (máximo ${snap} m): no cae en un cauce`);
        if (!isObj(nd.inputs.watershed)) nd.inputs.watershed = {};
        nd.inputs.watershed.outlet = { lon: best.lon, lat: best.lat, window_km: network.window_km, window_center: network.window_center,
          from: { ...from(feats[0]), point: [lon, lat], to_stream_m: +best.d.toFixed(1) } };
        return writeAndRun("watershed", nd, eol, bytes);
      }
      // boundary
      if (feats.length !== 1 || feats[0].type !== "Polygon") bad("cuenca: elija un solo polígono");
      const dir = dirname(abs);
      const gjPath = join(dir, `boundary-${String(feats[0].index)}.geojson`);
      writeFileSync(gjPath, JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: { from: from(feats[0]) }, geometry: { type: "Polygon", coordinates: [feats[0].coords.map((c) => [c[0], c[1]])] } }] }));
      if (!isObj(nd.inputs.watershed)) nd.inputs.watershed = {};
      nd.inputs.watershed.boundary = rel(gjPath);
      nd.inputs.watershed.boundaryFrom = from(feats[0]);
      return writeAndRun("watershed", nd, eol, bytes);
    }

    // ---------------------------------------------------------------- section geometry
    if (route === "POST /api/profiles") {
      const b = await body(req);
      if (!isObj(b) || !["dem", "survey"].includes(b.source ?? "dem")) bad('cuerpo: { source: "dem" | "survey", sections?: [ids], dem?, step_m?, survey?: { file, crs?, layer?, zField?, buffer_m?, columns? } }');
      const { bytes, data, eol } = readCaseFile(CASE);
      if (!data.inputs?.reach) bad("el caso no tiene tramo (inputs.reach)");
      const p = { source: b.source ?? "dem" };
      if (b.sections != null) { if (!Array.isArray(b.sections) || !b.sections.every((x) => typeof x === "string")) bad("sections: ids"); p.sections = b.sections; }
      if (num(b.step_m)) p.step_m = b.step_m;
      if (p.source === "dem" && b.dem != null) {
        if (!isObj(b.dem)) bad("dem: { source: \"glo30\" } o { path }");
        p.dem = b.dem.path ? { path: rel(inside(b.dem.path)), ...(num(b.dem.resolution_m) ? { resolution_m: b.dem.resolution_m } : {}) } : { source: "glo30" };
      }
      if (p.source === "survey") {
        const s = b.survey;
        if (!isObj(s)) bad("survey: { file, crs?, layer?, zField?, buffer_m?, columns? }");
        inside(s.file);
        p.survey = { file: s.file };
        for (const k of ["crs", "layer", "zField", "columns"]) if (s[k] != null) p.survey[k] = s[k];
        if (s.buffer_m != null) { if (!num(s.buffer_m) || s.buffer_m <= 0 || s.buffer_m > 100) bad("survey.buffer_m: m, > 0 y ≤ 100"); p.survey.buffer_m = s.buffer_m; }
      }
      const nd = structuredClone(data);
      nd.inputs.profiles = p;
      return writeAndRun("profiles", nd, eol, bytes, (out) => {
        const ap = applyProfiles(nd, { runId: out.runId, result: out.result });
        const fresh = readCaseFile(CASE);
        writeCaseFile(CASE, ap.caseData, fresh.eol);
        return { applied: ap.applied, skipped: ap.skipped, layoutOnly: out.result.layoutOnly };
      });
    }

    if (route === "POST /api/hecras") {
      const b = await body(req);
      if (!isObj(b)) bad("cuerpo: { file (geometría .gNN subida), flow?, crs?, bridge?, profile? }");
      const g = inside(b.file);
      const f = b.flow ? inside(b.flow) : null;
      const { data, eol } = readCaseFile(CASE);
      let r;
      try {
        r = hecrasReachCase(readFileSync(g, "latin1"), f ? readFileSync(f, "latin1") : null, {
          crs: b.crs || null, axis: data.inputs?.reach?.axis ?? null, bridge: b.bridge ?? undefined, profile: b.profile ?? undefined, base: data,
          source: { geometry: b.file, sha256: sha(g), flow: b.flow ?? null },
        });
      } catch (e) { bad(`HEC-RAS: ${e.message}`); }
      const errs = checkReach(r.caseData.inputs.reach);
      if (errs.length) bad(errs.join("; "));
      r.caseData.structure = { ...(r.caseData.structure ?? {}), type: "bridge" };
      writeCaseFile(CASE, r.caseData, eol);
      log(`modelo HEC-RAS importado al tramo: ${r.caseData.inputs.reach.sections.length} secciones`);
      return { ok: true, notes: r.notes, todo: r.todo, gis: r.gis, profile: r.profile, bridgeSection: r.caseData.inputs.bridge.fromReach.bridgeSection };
    }

    // ---------------------------------------------------------------- structures
    if (route === "POST /api/structure") {
      const b = await body(req);
      if (!isObj(b) || !["bridge", "culvert"].includes(b.kind) || !isObj(b.data)) bad('cuerpo: { kind: "bridge" | "culvert", data: { … } }');
      const { data, eol } = readCaseFile(CASE);
      const nd = structuredClone(data);
      if (!isObj(nd.inputs)) nd.inputs = {};
      const d = b.data;
      const pending = [];
      if (b.kind === "bridge") {
        if (typeof d.bridgeSection !== "string" || !nd.inputs.reach?.sections?.some((s) => s.id === d.bridgeSection)) bad("bridgeSection: una sección del tramo");
        const prev = isObj(nd.inputs.bridge) ? nd.inputs.bridge : {};
        const { sections: _old, ...keep } = prev; // fields the form does not carry (deck profile, Cc, Ce, …) stay
        const w = { ...keep };
        for (const k of ["lowChord_m", "deckTop_m", "deckLength_m", "deckWidth_m", "piers", "abutments", "bed", "downstream", "Q", "n", "Cc", "Ce", "profiles", "regime"]) {
          if (k in d) { if (d[k] === null) delete w[k]; else w[k] = d[k]; }
        }
        if (num(d.lowChord_m) || num(d.deckTop_m)) delete w.deck; // scalars from the form replace a HEC-RAS deck profile
        w.fromReach = { bridgeSection: d.bridgeSection };
        nd.inputs.bridge = w;
        const fr = bridgeFromReach(nd);
        const errs = fr.errors.length ? [] : checkBridge(fr.w);
        pending.push(...fr.errors);
        const blocking = errs.filter((e) => !e.startsWith("sections"));
        pending.push(...errs.filter((e) => e.startsWith("sections")));
        if (blocking.length) bad(blocking.join("; "));
      } else {
        if (!num(d.station)) bad("station: estación de la entrada sobre el eje (m)");
        const prev = isObj(nd.inputs.culvert) ? nd.inputs.culvert : {};
        const w = { ...prev };
        for (const k of ["shape", "code", "D_m", "B_m", "barrels", "length_m", "slope", "material", "n", "entrance", "Ke", "stream", "sapAboveInvert_m", "embankment_m", "soil", "flowRegime", "localRoad", "Q", "tailwater"]) {
          if (k in d) { if (d[k] === null || d[k] === "") delete w[k]; else w[k] = d[k]; }
        }
        w.fromReach = { station: d.station, ...(d.tailwaterSection ? { tailwaterSection: d.tailwaterSection } : {}), ...(num(d.tailwaterSlope) ? { tailwaterSlope: d.tailwaterSlope } : {}) };
        nd.inputs.culvert = w;
        if (d.culvertClass != null) {
          if (!["small", "large"].includes(d.culvertClass)) bad('culvertClass: "small" o "large"');
          nd.inputs.return_period = { ...(nd.inputs.return_period ?? {}), culvertClass: d.culvertClass };
        }
        const fr = culvertFromReach(nd);
        pending.push(...fr.errors);
        const errs = checkCulvert(fr.errors.length ? (({ fromReach, ...x }) => x)(w) : fr.w);
        if (errs.length) bad(errs.join("; "));
      }
      const changed = nd.structure?.type !== b.kind;
      nd.structure = { ...(nd.structure ?? {}), type: b.kind };
      writeCaseFile(CASE, nd, eol);
      log(`${b.kind === "bridge" ? "puente" : "alcantarilla"} guardado en el caso`);
      return { ok: true, pending, structureChanged: changed ? b.kind : null, [b.kind]: nd.inputs[b.kind] };
    }

    // the case as a HEC-RAS project: a recorded run whose files are the project, opened from its folder
    if (route === "POST /api/export/hecras") {
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      lock.job = { startedAt: new Date().toISOString(), op: "export_hecras" };
      try {
        const out = await exportHecras(CASE, { store: STORE });
        if (!out.ok) return { ok: false, runId: out.runId ?? null, error: out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ") };
        log(`export_hecras ${out.runId}: ${out.project}`);
        const h = out.result.hecras;
        return { ok: true, runId: out.runId, folder: out.folder, project: out.project, files: h.files, river: h.river, reach: h.reach, crs: h.crs, profiles: h.profiles,
          sections: h.nodes.filter((n) => n.kind === "xs").length, bridges: h.nodes.filter((n) => n.kind !== "xs").length, notes: out.result.flags };
      } finally { lock.job = null; }
    }
    if (route === "GET /api/export/file") {
      const id = url.searchParams.get("id"), name = url.searchParams.get("name") ?? "";
      if (!id || !RUN_ID_RE.test(id)) bad("id: no es un runId");
      const s = show(STORE, id);
      if (!s.ok || s.manifest.op !== "export_hecras" || !(s.result?.hecras?.files ?? []).includes(name)) bad("ese archivo no es de una exportación a HEC-RAS de este caso");
      return { __binary: { type: "application/octet-stream", bytes: readFileSync(join(STORE, id, name)), name } };
    }
    if (route === "POST /api/run") {
      const b = await body(req);
      if (!isObj(b) || !["bridge", "culvert"].includes(b.op)) bad('cuerpo: { op: "bridge" | "culvert" }');
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      lock.job = { startedAt: new Date().toISOString(), op: b.op };
      try {
        const out = await run(b.op, CASE);
        if (!out.ok) return { ok: false, runId: out.runId ?? null, error: out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ") };
        log(`${b.op} ${out.runId}: ${out.result.compliant ? "cumple" : "no cumple"}`);
        return { ok: true, runId: out.runId, compliant: out.result.compliant, quality: out.result.quality };
      } finally { lock.job = null; }
    }
    return undefined;
  };
}
