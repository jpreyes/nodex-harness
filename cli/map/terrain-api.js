// `nxh map` — the terrain API (HIDRO-CONTRACT §4.12). The engineer uploads a CAD plan (DWG or DXF),
// sees its layer inventory, the suggested terrain layers, the detected CRS and a preview of the chosen
// geometry and its footprint on the map, adjusts everything by hand (layers, CRS and datum, method,
// cell, dx/dy/dz, coverage, base, feather, base shift), builds the surface (the `terrain` op) and cuts
// the reach sections from it (the `profiles` op, source "terrain"). Same rules as the reach API: input
// validated, writes only the case and its .nxh folder, the case restored when a run fails.

import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, resolve, relative, sep, extname } from "node:path";
import { run, show } from "../../engine/src/index.js";
import { listRuns, RUN_ID_RE } from "../../engine/src/run-store.js";
import { readCad, inventory, dxfModule, findAccoreconsole } from "../../engine/src/terrain/cad.js";
import { resolveCrs, cadMap, checkCrs, DATUM_CHOICES } from "../../engine/src/terrain/crs.js";
import { buildCadSurface, coverageOutline, suggestLayers, layerCounts } from "../../engine/src/terrain/surface.js";
import { checkInputs as checkTerrain } from "../../engine/src/ops/terrain.js";
import { applyProfiles } from "../../engine/src/reach/reach.js";
import { fromUtm } from "../../engine/src/reach/geo.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);

/** @param {{ CASE: string, STORE: string, readCaseFile: Function, writeCaseFile: Function, body: Function, HttpError: any, lock: { job: any }, log: Function }} ctx */
export function terrainApi(ctx) {
  const { CASE, STORE, readCaseFile, writeCaseFile, body, HttpError, lock, log } = ctx;
  const CASE_DIR = dirname(CASE);
  const bad = (msg) => { throw new HttpError(400, msg); };
  const inside = (p) => {
    if (typeof p !== "string" || !p || p.length > 400) bad("file: ruta relativa al caso");
    const abs = resolve(CASE_DIR, p);
    if (!abs.startsWith(CASE_DIR + sep)) bad("file: la ruta debe quedar dentro de la carpeta del caso");
    if (!existsSync(abs)) bad(`file: no existe ${p}`);
    return abs;
  };
  const rel = (abs) => relative(CASE_DIR, abs).split(sep).join("/");
  /** parsed plans, by path + size + mtime (a 16 MB DXF takes a second to parse) */
  const cache = new Map();
  async function plan(abs) {
    const st = statSync(abs), key = `${abs}|${st.size}|${st.mtimeMs}`;
    if (cache.has(key)) return cache.get(key);
    const p = await readCad(abs, { cacheDir: join(CASE_DIR, ".nxh", "cad"), label: rel(abs) });
    cache.clear();
    cache.set(key, p);
    return p;
  }

  /** The cad block the page sends → inputs.terrain.cad (validated). */
  function cadFrom(b) {
    const file = rel(inside(b.file));
    if (!/\.(dwg|dxf)$/i.test(file)) bad("file: un plano .dwg o .dxf");
    const c = { file };
    if (b.layers != null) { if (!Array.isArray(b.layers) || !b.layers.every((x) => typeof x === "string" && x.length <= 255) || b.layers.length > 500) bad("layers: nombres de capas"); if (b.layers.length) c.layers = b.layers; }
    if (b.crs != null) { const e = checkCrs(b.crs); if (e.length) bad(e.join("; ")); c.crs = b.crs.epsg != null ? { epsg: Number(String(b.crs.epsg).replace(/^EPSG:/i, "")) } : { zone: b.crs.zone, hemisphere: b.crs.hemisphere ?? "S", datum: b.crs.datum ?? "WGS84" }; }
    if (b.method != null) c.method = b.method;
    for (const k of ["cell_m", "coverage_m"]) if (b[k] != null) c[k] = b[k];
    if (b.offset != null) c.offset = { dx: b.offset.dx ?? 0, dy: b.offset.dy ?? 0, dz: b.offset.dz ?? 0 };
    if (b.use_text) c.use_text = true;
    return c;
  }

  function terrainRuns(adopted) {
    return listRuns(STORE).filter((m) => m.op === "terrain").map((m) => {
      let r = null;
      if (m.status === "ok") { try { r = JSON.parse(readFileSync(join(STORE, m.runId, "result.json"), "utf8")); } catch { /* listed anyway */ } }
      return { runId: m.runId, status: m.status, startedAt: m.startedAt, error: m.error?.message ?? null, quality: r?.quality ?? null, flags: (r?.flags ?? []).map((f) => f.code),
        file: r?.cad?.file ?? null, layers: r?.cad?.layers ?? null, base: r?.fuse?.base ?? null, surface: !!r?.surface, adopted: adopted?.runId === m.runId };
    });
  }

  return async function handle(req, url, route) {
    if (route === "GET /api/terrain") {
      const { data } = readCaseFile(CASE);
      const acc = findAccoreconsole();
      return {
        ok: true, terrain: data.inputs?.terrain ?? null, adopted: data.adopted?.terrain ?? null, runs: terrainRuns(data.adopted?.terrain),
        converter: acc ? { available: true, version: acc.version, from: acc.from } : { available: false },
        datums: DATUM_CHOICES, watershedDem: data.inputs?.watershed?.dem ?? null,
        job: lock.job ? { startedAt: lock.job.startedAt, op: lock.job.op } : null,
      };
    }

    if (route === "POST /api/terrain/inspect") {
      const b = await body(req);
      if (!isObj(b)) bad("cuerpo: { file, layers?, crs?, offset?, method?, cell_m?, coverage_m?, use_text? }");
      const c = cadFrom(b);
      let p;
      try { p = await plan(inside(c.file)); } catch (e) { bad(e.message); }
      const { parsed } = p;
      const { sugerirCapas } = await dxfModule();
      const sug = suggestLayers(parsed, sugerirCapas);
      const layers = c.layers ?? sug.layers;
      const missing = layers.filter((n) => !parsed.capas[n]);
      if (missing.length) bad(`el plano no tiene la(s) capa(s) ${missing.join(", ")}`);
      const { data } = readCaseFile(CASE);
      const near = data.inputs?.reach?.axis?.[0] ?? (data.site ? [data.site.lon, data.site.lat] : null);
      const sel = new Set(layers);
      const pts = [];
      for (const e of parsed.entidades) if (sel.has(e.capa) && e.tipo !== "texto") for (const q of e.puntos) pts.push(q);
      const out = {
        ok: true, file: c.file, source: p.source, conversion: p.conversion ? { source_sha256: p.conversion.source_sha256, dxf_sha256: p.conversion.dxf_sha256, converter: p.conversion.converter, reused: p.conversion.reused } : null,
        dxf_sha256: p.dxf_sha256, inventory: inventory(parsed), suggested: sug, layers, counts: layerCounts(parsed, layers, !!c.use_text),
      };
      if (!pts.length) return { ...out, preview: null, crs: null, warning: "las capas elegidas no tienen geometría con cota" };
      const sample = pts.length > 20000 ? Array.from({ length: 20000 }, (_, i) => pts[Math.floor((i * pts.length) / 20000)]) : pts;
      const crs = await resolveCrs(c.crs, sample, near);
      if (crs.error) return { ...out, crs, preview: null, warning: crs.error };
      // a coarse surface for the footprint (fast), the chosen geometry decimated, all in lon/lat
      const xs = sample.map((q) => q.x).sort((a, b2) => a - b2), ys = sample.map((q) => q.y).sort((a, b2) => a - b2);
      const span = Math.max(xs[Math.floor(xs.length * 0.996)] - xs[Math.floor(xs.length * 0.004)], ys[Math.floor(ys.length * 0.996)] - ys[Math.floor(ys.length * 0.004)]);
      let surf = null, rings = [];
      try {
        surf = await buildCadSurface(parsed, layers, { method: c.method, cell_m: Math.max(c.cell_m ?? 0, span / 250, 0.5), coverage_m: c.coverage_m, useText: !!c.use_text, iters: 150 });
        rings = coverageOutline(surf);
      } catch (e) { out.warning = e.message; }
      const bb = surf ? { minx: surf.demM.x0, maxx: surf.demM.x0 + surf.demM.ancho, miny: surf.demM.y0, maxy: surf.demM.y0 + surf.demM.alto } : { minx: xs[0], maxx: xs.at(-1), miny: ys[0], maxy: ys.at(-1) };
      const map = await cadMap(crs, { dx: c.offset?.dx ?? 0, dy: c.offset?.dy ?? 0 }, bb);
      const ll = (x, y) => { const [X, Y] = map.fwd(x, y); return fromUtm(X, Y, map.z).map((v) => +v.toFixed(7)); };
      const lines = [], points = [];
      let budget = 30000;
      const inBox = (q) => q.x >= bb.minx - 50 && q.x <= bb.maxx + 50 && q.y >= bb.miny - 50 && q.y <= bb.maxy + 50;
      const polys = parsed.entidades.filter((e) => sel.has(e.capa) && (e.tipo === "polilinea" || e.tipo === "linea") && e.puntos.length > 1);
      const nv = polys.reduce((a, e) => a + e.puntos.length, 0);
      const keep = Math.max(1, Math.ceil(nv / budget));
      for (const e of polys) {
        const q = e.puntos.filter((v, i) => (i % keep === 0 || i === e.puntos.length - 1) && inBox(v));
        if (q.length > 1) lines.push({ layer: e.capa, z: +(q[0].z + (c.offset?.dz ?? 0)).toFixed(2), c: q.map((v) => ll(v.x, v.y)) });
      }
      for (const e of parsed.entidades) if (sel.has(e.capa) && e.tipo === "punto" && points.length < 5000 && inBox(e.puntos[0])) points.push([...ll(e.puntos[0].x, e.puntos[0].y), +(e.puntos[0].z + (c.offset?.dz ?? 0)).toFixed(2)]);
      return {
        ...out, crs, offset: { dx: c.offset?.dx ?? 0, dy: c.offset?.dy ?? 0, dz: c.offset?.dz ?? 0 },
        preview: {
          footprint: rings.map((r) => r.map(([x, y]) => ll(x, y))), lines, points,
          method: surf?.method ?? null, cell_m: surf ? +surf.cell.toFixed(2) : null, area_m2: surf ? Math.round(surf.area_m2) : null,
          z: surf ? [+(surf.demM.zmin + (c.offset?.dz ?? 0)).toFixed(2), +(surf.demM.zmax + (c.offset?.dz ?? 0)).toFixed(2)] : null,
          center: ll((bb.minx + bb.maxx) / 2, (bb.miny + bb.maxy) / 2),
        },
      };
    }

    if (route === "POST /api/terrain/build") {
      const b = await body(req);
      if (!isObj(b) || !isObj(b.cad)) bad("cuerpo: { cad: { file, layers, crs, method, cell_m, offset, coverage_m, use_text }, fuse: { base, feather_m, base_dz, margin_m, dem? } }");
      const cad = cadFrom(b.cad);
      const t = { cad };
      if (b.fuse != null) {
        if (!isObj(b.fuse)) bad("fuse: { base, feather_m?, base_dz?, margin_m?, dem? }");
        const f = { base: b.fuse.base ?? "dem" };
        for (const k of ["feather_m", "margin_m", "base_dz"]) if (b.fuse[k] != null && b.fuse[k] !== "") f[k] = b.fuse[k];
        if (f.base === "project_dem" && b.fuse.dem?.path) f.dem = { path: rel(inside(b.fuse.dem.path)), ...(num(b.fuse.dem.resolution_m) ? { resolution_m: b.fuse.dem.resolution_m } : {}) };
        if (f.base === "survey" && b.fuse.survey?.file) { f.survey = { file: rel(inside(b.fuse.survey.file)) }; for (const k of ["crs", "layer", "zField", "columns", "coverage_m"]) if (b.fuse.survey[k] != null) f.survey[k] = b.fuse.survey[k]; }
        t.fuse = f;
      }
      const errs = checkTerrain(t);
      if (errs.length) bad(errs.join("; "));
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      const { bytes, data, eol } = readCaseFile(CASE);
      const nd = structuredClone(data);
      if (!isObj(nd.inputs)) nd.inputs = {};
      nd.inputs.terrain = t;
      lock.job = { startedAt: new Date().toISOString(), op: "terrain" };
      try {
        writeCaseFile(CASE, nd, eol);
        const out = await run("terrain", CASE);
        if (!out.ok) {
          writeFileSync(CASE, bytes);
          const error = out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ");
          log(`terrain falló (${out.runId ?? "sin corrida"}): ${error}`);
          return { ok: false, runId: out.runId ?? null, restored: true, error };
        }
        log(`terrain ${out.runId}: ${out.result.surface ? `${out.result.surface.width}×${out.result.surface.height} celdas de ${out.result.surface.cell_m} m` : "sin superficie"}`);
        return { ok: true, runId: out.runId, quality: out.result.quality, flags: out.result.flags, surface: !!out.result.surface };
      } finally { lock.job = null; }
    }

    if (route === "GET /api/terrain/run" || route === "GET /api/terrain/overlay") {
      const id = url.searchParams.get("id");
      if (!id || !RUN_ID_RE.test(id)) bad("id: no es un runId");
      const s = show(STORE, id);
      if (!s.ok) throw new HttpError(404, s.error.message);
      if (s.manifest.op !== "terrain") bad(`la corrida ${id} es de ${s.manifest.op}`);
      if (route === "GET /api/terrain/overlay") {
        if (!s.intact) throw new HttpError(409, `la corrida ${id} no está íntegra`);
        const f = s.files.find((x) => x.role === "overlay");
        if (!f) throw new HttpError(404, "la corrida no tiene imagen de la superficie");
        return { __binary: { type: "image/png", bytes: readFileSync(f.path) } };
      }
      const fp = s.files.find((x) => x.role === "footprint");
      return { ok: true, runId: id, status: s.manifest.status, intact: s.intact, startedAt: s.manifest.startedAt, error: s.manifest.error?.message ?? null,
        result: s.manifest.status === "ok" ? s.result : null, footprint: fp && s.intact ? JSON.parse(readFileSync(fp.path, "utf8")) : null };
    }

    if (route === "POST /api/terrain/cut") {
      const b = await body(req);
      if (!isObj(b) || typeof b.runId !== "string" || !RUN_ID_RE.test(b.runId)) bad("cuerpo: { runId (corrida terrain), sections?: [ids], step_m? }");
      const { bytes, data, eol } = readCaseFile(CASE);
      if (!data.inputs?.reach) bad("el caso no tiene tramo (inputs.reach): trace el eje y las secciones en el modo Tramo");
      const p = { source: "terrain", terrain: { runId: b.runId } };
      if (b.sections != null) { if (!Array.isArray(b.sections) || !b.sections.every((x) => typeof x === "string")) bad("sections: ids"); p.sections = b.sections; }
      if (num(b.step_m) && b.step_m > 0) p.step_m = b.step_m;
      const nd = structuredClone(data);
      nd.inputs.profiles = p;
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      lock.job = { startedAt: new Date().toISOString(), op: "profiles" };
      try {
        writeCaseFile(CASE, nd, eol);
        const out = await run("profiles", CASE);
        if (!out.ok) { writeFileSync(CASE, bytes); return { ok: false, runId: out.runId ?? null, restored: true, error: out.error?.message ?? JSON.stringify(out.errors) }; }
        let ap;
        try { ap = applyProfiles(nd, { runId: out.runId, result: out.result }); } catch (e) { writeFileSync(CASE, bytes); return { ok: false, runId: out.runId, restored: true, error: e.message }; }
        writeCaseFile(CASE, ap.caseData, eol);
        log(`secciones cortadas de la superficie ${b.runId}: ${ap.applied.join(", ")}`);
        return { ok: true, runId: out.runId, applied: ap.applied, skipped: ap.skipped, flags: out.result.flags };
      } finally { lock.job = null; }
    }
    return undefined;
  };
}

export const CAD_EXT = [".dwg", ".dxf"];
export const isCad = (name) => CAD_EXT.includes(extname(name).toLowerCase());
