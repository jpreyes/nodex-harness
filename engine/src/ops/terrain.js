// Op `terrain` (HIDRO-CONTRACT §4.12): the channel bathymetry / topography of a CAD plan (DWG or DXF)
// as a surface, fused with a base surface (GLO-30, the project DEM or a survey) for the floodplains.
// Reuses koi-flow's CAD modules (js/koi/bati: dxf.js, interp.js, proj.js, place.js), imported. Every
// automatic step is recorded and can be replaced in the case: the layers, the CRS and datum, the
// method and cell, the offsets dx, dy, dz, the coverage radius, the base, its vertical shift and the
// feather width. The surface goes to the run as a GeoTIFF (z and the plan's weight), with its outline
// (footprint.geojson) and a hillshade for the map (overlay.png).

import { mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute, join, basename } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { runWorker } from "../python.js";
import { progress } from "../progress.js";
import { readCad, inventory, dxfModule } from "../terrain/cad.js";
import { cadMap, checkCrs, isApprox } from "../terrain/crs.js";
import { buildCadSurface, coverageOutline, fuse, suggestLayers, layerCounts } from "../terrain/surface.js";
import { planParsed, placePlan } from "../terrain/plan.js";
import { readLandXml } from "../terrain/landxml.js";
import { writeGeoTiff, writePng, sampleGrid, NODATA } from "../terrain/grid.js";
import { toUtm, fromUtm, frameOf, cumLength, pointAt, parseCrs } from "../reach/geo.js";
import { readSurvey } from "../reach/survey.js";
import { checkReach } from "../reach/reach.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(3));
const MAX_CELLS = 16_000_000;
const BASES = ["dem", "project_dem", "survey", "none"];

export function checkInputs(t) {
  const e = [];
  if (!isObj(t)) return ["inputs.terrain: { cad: { file, layers?, crs?, method?, cell_m?, offset? }, fuse?: { base, feather_m?, base_dz? } }"];
  const c = t.cad;
  if (!isObj(c) || typeof c.file !== "string" || !c.file) e.push("terrain.cad.file: el plano .dwg o .dxf, relativo al caso");
  else {
    if (!/\.(dwg|dxf)$/i.test(c.file)) e.push("terrain.cad.file: .dwg o .dxf");
    if (c.layers != null && !(Array.isArray(c.layers) && c.layers.length && c.layers.every((x) => typeof x === "string"))) e.push("terrain.cad.layers: nombres de capas (vacío o ausente: las sugeridas)");
    e.push(...checkCrs(c.crs));
    if (c.method != null && !["auto", "tin", "contours"].includes(c.method)) e.push('terrain.cad.method: "auto" | "tin" | "contours"');
    if (c.cell_m != null && !(num(c.cell_m) && c.cell_m >= 0.1 && c.cell_m <= 50)) e.push("terrain.cad.cell_m: m, entre 0,1 y 50");
    if (c.coverage_m != null && !(num(c.coverage_m) && c.coverage_m >= 0 && c.coverage_m <= 500)) e.push("terrain.cad.coverage_m: m, entre 0 y 500");
    if (c.offset != null && !(isObj(c.offset) && ["dx", "dy", "dz"].every((k) => c.offset[k] == null || (num(c.offset[k]) && Math.abs(c.offset[k]) <= 5000)))) e.push("terrain.cad.offset: { dx, dy, dz } en m (|valor| ≤ 5000)");
    if (c.use_text != null && typeof c.use_text !== "boolean") e.push("terrain.cad.use_text: true | false");
    if (c.swapXY != null && ![true, false, "auto"].includes(c.swapXY)) e.push('terrain.cad.swapXY: true | false | "auto" (X e Y del plano intercambiados: norte, este)');
    if (c.block_z_tag != null && !(typeof c.block_z_tag === "string" && /^[\w .\-]{1,64}$/.test(c.block_z_tag))) e.push("terrain.cad.block_z_tag: nombre del atributo de bloque con la cota (p. ej. COTA)");
  }
  const f = t.fuse;
  if (f != null) {
    if (!isObj(f) || !BASES.includes(f.base ?? "dem")) e.push(`terrain.fuse.base: ${BASES.join(" | ")}`);
    else {
      if (f.feather_m != null && !(num(f.feather_m) && f.feather_m >= 0 && f.feather_m <= 500)) e.push("terrain.fuse.feather_m: m, entre 0 y 500");
      if (f.margin_m != null && !(num(f.margin_m) && f.margin_m >= 0 && f.margin_m <= 5000)) e.push("terrain.fuse.margin_m: m, entre 0 y 5000");
      if (f.base_dz != null && f.base_dz !== "auto" && !(num(f.base_dz) && Math.abs(f.base_dz) <= 500)) e.push('terrain.fuse.base_dz: m o "auto"');
      if (f.base === "project_dem" && f.dem != null && !(isObj(f.dem) && typeof f.dem.path === "string")) e.push("terrain.fuse.dem: { path, resolution_m? } (por defecto inputs.watershed.dem)");
      if (f.base === "survey" && f.survey != null && !(isObj(f.survey) && typeof f.survey.file === "string")) e.push("terrain.fuse.survey: { file (CSV/TXT/XYZ/XLSX, KML/SHP o LandXML .xml), crs?, columns?, layer?, zField?, surface?, coverage_m? } (por defecto inputs.profiles.survey)");
    }
  }
  return e;
}

/** Colour ramp for the overlay (low → high). */
const RAMP = [[0, [33, 102, 172]], [0.2, [67, 162, 202]], [0.4, [120, 198, 121]], [0.6, [255, 237, 111]], [0.8, [191, 129, 45]], [1, [245, 245, 245]]];
function ramp(t) {
  const x = Math.max(0, Math.min(1, t));
  for (let i = 1; i < RAMP.length; i++) if (x <= RAMP[i][0]) {
    const [a, ca] = RAMP[i - 1], [b, cb] = RAMP[i], u = (x - a) / (b - a);
    return ca.map((v, k) => v + (cb[k] - v) * u);
  }
  return RAMP[RAMP.length - 1][1];
}

/** Hillshade over elevation colours, resampled to a lon/lat-aligned image for the map. */
function overlayPng(T, z, w, zone) {
  const g = { width: T.width, height: T.height, bands: [z, w], x0: T.x0, y1: T.y1, cell: T.cell, nodata: NODATA };
  const corners = [[T.x0, T.y1], [T.x1, T.y1], [T.x0, T.y0], [T.x1, T.y0], [(T.x0 + T.x1) / 2, T.y0], [(T.x0 + T.x1) / 2, T.y1], [T.x0, (T.y0 + T.y1) / 2], [T.x1, (T.y0 + T.y1) / 2]].map(([x, y]) => fromUtm(x, y, zone));
  const west = Math.min(...corners.map((p) => p[0])), east = Math.max(...corners.map((p) => p[0]));
  const south = Math.min(...corners.map((p) => p[1])), north = Math.max(...corners.map((p) => p[1]));
  const vals = [];
  for (let i = 0; i < z.length; i += Math.max(1, Math.floor(z.length / 200000))) if (z[i] !== NODATA) vals.push(z[i]);
  vals.sort((a, b) => a - b);
  const lo = vals[Math.floor(0.01 * (vals.length - 1))] ?? 0, hi = vals[Math.floor(0.99 * (vals.length - 1))] ?? 1;
  const spanX = (east - west) * 111320 * Math.cos(((south + north) / 2) * Math.PI / 180), spanY = (north - south) * 110574;
  const scale = Math.min(1, 1600 / Math.max(spanX / T.cell, spanY / T.cell));
  const PW = Math.max(2, Math.round((spanX / T.cell) * scale)), PH = Math.max(2, Math.round((spanY / T.cell) * scale));
  const rgba = new Uint8Array(PW * PH * 4);
  const at = (X, Y) => sampleGrid(g, X, Y, 0);
  const h = T.cell, az = (315 * Math.PI) / 180, alt = (45 * Math.PI) / 180;
  for (let r = 0; r < PH; r++) {
    const lat = north - ((r + 0.5) / PH) * (north - south);
    for (let c = 0; c < PW; c++) {
      const lon = west + ((c + 0.5) / PW) * (east - west);
      const u = toUtm(lon, lat, zone);
      const v = at(u.x, u.y);
      if (v == null) continue;
      const ex = (at(u.x + h, u.y) ?? v) - (at(u.x - h, u.y) ?? v), ny = (at(u.x, u.y + h) ?? v) - (at(u.x, u.y - h) ?? v);
      const dzdx = ex / (2 * h), dzdy = ny / (2 * h);
      const slope = Math.atan(Math.hypot(dzdx, dzdy)), aspect = Math.atan2(dzdy, -dzdx);
      const hs = Math.max(0, Math.cos(alt) * Math.cos(slope) + Math.sin(alt) * Math.sin(slope) * Math.cos(az - Math.PI / 2 - aspect));
      const col = ramp((v - lo) / (hi - lo || 1));
      const k = 0.45 + 0.75 * hs;
      const wc = sampleGrid(g, u.x, u.y, 1) ?? 0;
      const i = (r * PW + c) * 4;
      rgba[i] = Math.min(255, col[0] * k); rgba[i + 1] = Math.min(255, col[1] * k); rgba[i + 2] = Math.min(255, col[2] * k);
      rgba[i + 3] = Math.round(120 + 115 * wc);
    }
  }
  return { png: writePng(PW, PH, rgba), bounds: [[south, west], [north, east]], zlo: lo, zhi: hi, width: PW, height: PH };
}

export default {
  name: "terrain",
  summary: "Superficie del cauce desde un plano CAD (DWG o DXF: TIN o curvas y puntos, con koi-flow), reproyectada con el CRS y datum elegidos, con ajuste manual dx, dy, dz, fusionada con el DEM, el DEM del proyecto o un levantamiento en las planicies; GeoTIFF en la corrida.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const t = caseData.inputs?.terrain;
    const errs = checkInputs(t);
    if (errs.length) reject(errs);
    const caseDir = dirname(casePath);
    const at = (x) => (isAbsolute(x) ? x : resolve(caseDir, x));
    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const c = t.cad, f = t.fuse ?? { base: "none" };
    const baseKind = f.base ?? "dem";
    const file = at(c.file);
    if (!existsSync(file)) reject([`terrain.cad.file: no existe ${c.file}`]);

    // 1. the plan: DWG converted (cached in .nxh/cad), DXF parsed by koi-flow
    let cad;
    progress("cad", `leyendo el plano ${c.file}${/\.dwg$/i.test(c.file) ? " (un DWG se convierte con la consola de AutoCAD: puede tardar)" : ""}`);
    try { cad = await readCad(file, { cacheDir: join(caseDir, ".nxh", "cad"), label: c.file }); }
    catch (e) { if (e.code === "no_converter" || /DXF|DWG|AC10|SECTION/.test(e.message)) reject([`terrain.cad.file: ${e.message}`]); throw e; }
    let parsed = planParsed(cad, c);
    const inv = inventory(parsed);
    const { sugerirCapas } = await dxfModule();
    const sug = suggestLayers(parsed, sugerirCapas);
    let layers, layersFrom;
    if (c.layers?.length) {
      const missing = c.layers.filter((n) => !parsed.capas[n]);
      if (missing.length) reject([`terrain.cad.layers: el plano no tiene la(s) capa(s) ${missing.join(", ")} (capas: ${inv.map((l) => l.name).join(", ")})`]);
      layers = c.layers; layersFrom = "case";
    } else { layers = sug.layers; layersFrom = "suggested"; }
    const conversion = cad.conversion ? { dxf: `.nxh/cad/${basename(cad.conversion.dxf_file)}`, source_sha256: cad.conversion.source_sha256, dxf_sha256: cad.conversion.dxf_sha256, converter: cad.conversion.converter, at: cad.conversion.at, reused: cad.conversion.reused } : null;
    const cadInfo = { file: c.file, sha256: cad.source.sha256, format: cad.source.format, conversion, dxf_sha256: cad.dxf_sha256, dxf_bytes: cad.dxf_bytes, inventory: inv, suggested: { layers: sug.layers, koi: sug.koi, excluded: sug.excluded }, layers, layers_from: layersFrom };
    const near = caseData.inputs?.reach?.axis?.[0] ?? (caseData.site ? [caseData.site.lon, caseData.site.lat] : null);
    // X and Y: as in the file, swapped by the case, or swapped because the plan reads as (northing, easting) near the site
    const placed = await placePlan(parsed, c, layers.length ? layers : inv.map((l) => l.name), near);
    const swap = placed.swap;
    cadInfo.swap = { mode: swap.mode, applied: swap.applied, detected: swap.detected, from: swap.from, basis: swap.basis, candidates: swap.candidates };
    if (swap.applied && swap.from === "auto") flag("cad_xy_swapped_auto", `X e Y del plano se intercambiaron automáticamente (${swap.basis}). Confírmelo o cámbielo en terrain.cad.swapXY`);
    else if (!swap.applied && swap.detected) flag("cad_xy_swapped", `las coordenadas del plano parecen intercambiadas (${swap.basis}) y terrain.cad.swapXY es false: revise el plano`);

    const counts = layerCounts(parsed, layers, !!c.use_text);
    const geomZ = counts.faces + counts.polylines + counts.points + counts.blocks + counts.lines_used + counts.texts_used;
    if (!layers.length || geomZ === 0) {
      flag("no_terrain_layers", layers.length
        ? `las capas ${layers.join(", ")} no tienen caras 3D, polilíneas ni puntos con cota: no hay superficie. Elija capas de terreno (curvas, puntos o malla TIN) en terrain.cad.layers`
        : `el plano no tiene capas de terreno sugeridas (geometría con cota): ${inv.map((l) => `${l.name} (${l.entities} entidades, ${Math.round(l.zShare * 100)} % con z)`).join("; ")}. Si una capa es terreno, indíquela en terrain.cad.layers`);
      return {
        op: "terrain", quality: "verify", flags, warnings: flags.map((x) => x.message), surface: null, cad: { ...cadInfo, counts },
        values: [{ id: "cad_layers", label: "Capas del plano", value: inv.length, unit: "-", method: "inventario por capa del DXF (koi-flow js/koi/bati/dxf.js)", source: "koi-flow parseDXF", inputs: { file: c.file, sha256: cad.source.sha256 }, assumptions: [] }],
      };
    }
    if (layersFrom === "suggested") flag("layers_suggested", `capas elegidas automáticamente: ${layers.join(", ")}${sug.excluded.length ? ` (se dejaron fuera por su nombre: ${sug.excluded.map((x) => x.name).join(", ")})` : ""}. Confírmelas o cámbielas en terrain.cad.layers`);
    if (counts.lines > counts.lines_used) flag("cad_lines_ignored", `${counts.lines - counts.lines_used} línea(s) (LINE) de las capas elegidas no tienen cota en ambos extremos y no entran a la superficie${counts.lines_used ? ` (${counts.lines_used} con cota sí entran, como líneas de quiebre)` : ""}`);
    if (counts.zero_z) flag("cad_zero_z_ignored", `${counts.zero_z} entidad(es) de las capas elegidas tienen todos sus vértices en z = 0 (dibujo 2D) y no entran a la superficie`);
    const blk = Object.entries(parsed.blocks ?? {}).filter(([k]) => layers.includes(k));
    const blkNoZ = blk.filter(([, b]) => b.count > b.used);
    if (counts.blocks) flag("cad_blocks_used", `${counts.blocks} bloque(s) (INSERT) de las capas elegidas entran como puntos con la cota ${c.block_z_tag ? `del atributo ${c.block_z_tag}` : "de su atributo (COTA, Z, ELEV…) o de su inserción (bloques de punto)"}; revíselos en el inventario`);
    if (blkNoZ.length) flag("cad_blocks_without_z", `bloques sin cota reconocida en ${blkNoZ.map(([k, b]) => `${k} (${b.count - b.used} de ${b.count}; atributos: ${Object.keys(b.tags).join(", ") || "ninguno"})`).join("; ")}: si un atributo trae la cota, indíquelo en terrain.cad.block_z_tag`);
    if (blk.some(([, b]) => b.mismatch)) flag("cad_block_z_mismatch", `en ${blk.filter(([, b]) => b.mismatch).map(([k, b]) => `${k} (${b.mismatch})`).join(", ")} la cota del atributo difiere de la z de inserción del bloque: se usó el atributo`);
    if (parsed.unreadPolyfaces) flag("cad_polyface_unread", `${parsed.unreadPolyfaces} malla(s) policara (POLYLINE 64) no se pudieron leer como caras 3D`);
    const textLayers = inv.filter((l) => layers.includes(l.name) && l.elevationText);
    if (textLayers.length && !c.use_text) flag("text_elevations_ignored", `las capas ${textLayers.map((l) => l.name).join(", ")} traen cotas como texto y no se usaron (terrain.cad.use_text: true para usarlas como puntos)`);

    // 2. CRS and datum (resolved by placePlan, on the swapped plan when it was swapped)
    const crs = placed.crs;
    if (crs.error) reject([`terrain.cad.crs: ${crs.error}`]);
    parsed = placed.parsed;
    if (crs.from === "detected") flag("crs_detected", `sistema de coordenadas no indicado: se usó ${crs.label} (${crs.detection.basis}${crs.detection.candidates?.[0]?.distance_km != null ? `; el plano queda a ${crs.detection.candidates[0].distance_km} km del sitio` : ""}). Confírmelo en terrain.cad.crs`);
    if (isApprox(crs)) flag("datum_shift_approx", `${crs.label}: el cambio de datum a WGS84 es de 3 parámetros (koi-flow proj.js, IGM), con error de algunos metros que varía por zona; ajuste dx, dy contra la imagen o un punto conocido`);

    // 3. the plan's surface (koi-flow) and its coverage
    progress("surface", `superficie del plano (${c.method ?? "TIN"}) con ${layers.length} capa(s)`);
    const surf = await buildCadSurface(parsed, layers, { method: c.method, cell_m: c.cell_m, coverage_m: c.coverage_m, useText: !!c.use_text });
    const { demM } = surf;
    if (c.method === "tin" && surf.method !== "tin") flag("method_fallback", "se pidió TIN pero las capas no traen caras 3D (3DFACE): se usaron curvas y puntos (Laplace)");
    if (c.cell_m && Math.abs(demM.paso - c.cell_m) > 1e-9) flag("cell_enlarged", `la celda pedida (${c.cell_m} m) daba más de 4 millones de nodos: koi-flow la agrandó a ${demM.paso.toFixed(2)} m`);
    if (!surf.coveredNodes) reject(["terrain.cad: la superficie del plano no cubre ninguna celda (revise capas y celda)"]);
    const off = { dx: c.offset?.dx ?? 0, dy: c.offset?.dy ?? 0, dz: c.offset?.dz ?? 0 };
    const gridBB = { minx: demM.x0, maxx: demM.x0 + demM.ancho, miny: demM.y0, maxy: demM.y0 + demM.alto };
    const map = await cadMap(crs, off, gridBB);
    const zone = map.z;
    // vertices far outside koi-flow's robust extent (outliers: GPS points, title blocks)
    let far = 0;
    const tol = 10 * surf.cell;
    for (const e of parsed.entidades) if (layers.includes(e.capa) && e.tipo !== "texto") for (const p of e.puntos) if (p.x < gridBB.minx - tol || p.x > gridBB.maxx + tol || p.y < gridBB.miny - tol || p.y > gridBB.maxy + tol) far++;
    if (far) flag("cad_outliers", `${far} vértice(s) de las capas elegidas quedan lejos de la extensión robusta del plano (koi-flow descarta el 0,4 % extremo) y no entran a la superficie`);

    // 4. outline (footprint) in the target UTM and lon/lat
    const ringsCad = coverageOutline(surf);
    if (!ringsCad.length) reject([`terrain.cad: los datos de las capas elegidas no forman una cobertura con contorno (puntos aislados, separados más que la cobertura de ${r3(surf.coverage_m)} m): aumente terrain.cad.coverage_m o elija más capas`]);
    const ringsT = ringsCad.map((r) => r.map(([x, y]) => map.fwd(x, y)));
    const ringsLL = ringsT.map((r) => r.map(([X, Y]) => fromUtm(X, Y, zone).map((v) => +v.toFixed(7))));

    // 5. target grid: the plan's coverage (+ margin) and, with a base, the reach sections
    const cell = c.cell_m ?? Math.max(0.1, Math.round(demM.paso * 10) / 10);
    const feather = baseKind === "none" ? 0 : f.feather_m ?? Math.max(10, 5 * cell);
    let xs = ringsT.flat().map((p) => p[0]), ys = ringsT.flat().map((p) => p[1]);
    let X0 = Math.min(...xs), X1 = Math.max(...xs), Y0 = Math.min(...ys), Y1 = Math.max(...ys);
    const reach = caseData.inputs?.reach;
    const reachOk = reach && checkReach(reach).length === 0;
    if (baseKind !== "none") {
      const m = f.margin_m ?? Math.max(30, 3 * feather);
      X0 -= m; X1 += m; Y0 -= m; Y1 += m;
      if (reachOk) for (const s of reach.sections) for (const [lon, lat] of s.line) { const u = toUtm(lon, lat, zone); X0 = Math.min(X0, u.x - 10); X1 = Math.max(X1, u.x + 10); Y0 = Math.min(Y0, u.y - 10); Y1 = Math.max(Y1, u.y + 10); }
    }
    X0 = Math.floor(X0 / cell) * cell; Y0 = Math.floor(Y0 / cell) * cell; X1 = Math.ceil(X1 / cell) * cell; Y1 = Math.ceil(Y1 / cell) * cell;
    const T = { x0: X0, y0: Y0, x1: X1, y1: Y1, cell, width: Math.round((X1 - X0) / cell), height: Math.round((Y1 - Y0) / cell) };
    if (T.width * T.height > MAX_CELLS) reject([`terrain: la superficie fusionada tendría ${T.width} × ${T.height} celdas de ${cell} m (máximo ${MAX_CELLS / 1e6} millones): use una celda mayor (terrain.cad.cell_m) o un margen menor (terrain.fuse.margin_m)`]);

    // 6. the base surface on the same grid
    let base = null, baseInfo = { base: baseKind }, externals = {};
    if (baseKind === "dem" || baseKind === "project_dem") {
      const d = baseKind === "dem" ? { source: "glo30" } : f.dem ?? (caseData.inputs?.watershed?.dem?.path ? caseData.inputs.watershed.dem : null);
      if (!d) reject(['terrain.fuse.dem: base "project_dem" necesita { path } (o inputs.watershed.dem.path)']);
      const tmpDir = join(caseDir, ".nxh", "cache", "terrain");
      mkdirSync(tmpDir, { recursive: true });
      const out = join(tmpDir, `base-${randomBytes(4).toString("hex")}.f32`);
      try {
        progress("base", "superficie base: leyendo el DEM");
        const r = await runWorker("terrain.py", { epsg: crs.epsg, bounds: [T.x0, T.y0, T.x1, T.y1], cell, dem: d.path ? { ...d, absPath: at(d.path) } : { source: "glo30" }, cacheDir: join(caseDir, ".nxh", "cache"), out });
        if (!r.ok) { const e = new Error(r.kind === "internal" ? `terrain: ${r.error}` : r.error); if (r.kind === "input") e.inputErrors = [r.error]; throw e; }
        const buf = readFileSync(out);
        base = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
        baseInfo = { base: baseKind, dem: { ...r.dem, ...(d.path ? { file: d.path } : {}) }, valid_share: r.valid_share };
        externals = { python: r.env };
      } finally { rmSync(out, { force: true }); }
      if (baseKind === "dem") flag("base_surface_dem", "las planicies vienen de Copernicus GLO-30: modelo de superficie (vegetación, construcciones) de 30 m; sirve para la extensión de la planicie, no para su detalle. Use un DEM del proyecto o un levantamiento si la planicie conduce una parte importante del caudal");
      if (r3(baseInfo.valid_share) < 1) flag("base_partial", `el DEM base cubre el ${Math.round(baseInfo.valid_share * 100)} % de la ventana`);
    } else if (baseKind === "survey") {
      const s = f.survey ?? caseData.inputs?.profiles?.survey;
      if (!s?.file) reject(['terrain.fuse.survey: base "survey" necesita { file, crs? } (o inputs.profiles.survey)']);
      const sf = at(s.file);
      if (!existsSync(sf)) reject([`terrain.fuse.survey.file: no existe ${s.file}`]);
      let fake, info, method = "contours";
      if (/\.xml$/i.test(s.file)) {
        // a LandXML TIN surface: its triangles, from the file's CRS (or survey.crs) to the target UTM
        let lx, crsIn;
        try { lx = readLandXml(readFileSync(sf, "utf8"), { surface: s.surface }); crsIn = parseCrs(s.crs ?? (lx.epsg ? `EPSG:${lx.epsg}` : null)); } catch (e) { reject([`terrain.fuse.survey: ${e.message}`]); }
        if (!crsIn) reject(['terrain.fuse.survey.crs: el LandXML no declara su sistema (CoordinateSystem epsgCode): indique crs, p. ej. "EPSG:32719"']);
        const same = crsIn.zone === zone.zone && crsIn.south === zone.south;
        const tf = same ? (p) => p : (p) => { const [lon, lat] = fromUtm(p.x, p.y, crsIn); const u = toUtm(lon, lat, zone); return { x: u.x, y: u.y, z: p.z }; };
        const V = lx.vertices.map(tf);
        fake = { entidades: lx.faces.map((k) => ({ tipo: "cara", capa: "survey", puntos: k.map((i) => V[i]) })), capas: {} };
        method = "tin";
        info = { format: "LandXML", surface: lx.name, surfaces: lx.surfaces, crs: crsIn.label, points: lx.vertices.length, faces: lx.faces.length, units: lx.units, ...(lx.invisible ? { invisible_faces: lx.invisible } : {}) };
        if (lx.surfaces.length > 1 && s.surface == null) flag("survey_surface_chosen", `el LandXML tiene ${lx.surfaces.length} superficies (${lx.surfaces.map((x) => x.name).join(", ")}): se usó «${lx.name}», la de más triángulos (terrain.fuse.survey.surface elige otra)`);
      } else {
        let read;
        try { read = readSurvey(sf, { crs: s.crs, columns: s.columns, layer: s.layer, zField: s.zField, name: basename(s.file) }); } catch (e) { reject([`terrain.fuse.survey: ${e.message}`]); }
        const pts = read.points.map((p) => { const u = toUtm(p.lon, p.lat, zone); return { x: u.x, y: u.y, z: p.z }; });
        fake = { entidades: pts.map((p) => ({ tipo: "punto", capa: "survey", puntos: [p] })), capas: {} };
        info = { format: read.read?.format ?? null, crs: read.crs, points: read.points.length };
      }
      const sv = await buildCadSurface(fake, ["survey"], { method, cell_m: cell, coverage_m: s.coverage_m, raw: true });
      const ident = { inv: (X, Y) => [X, Y] };
      const fz = await fuse(sv, ident, T, null, { feather_m: 0, dz: 0, base_dz: 0 });
      base = fz.z;
      baseInfo = { base: "survey", survey: { file: s.file, sha256: sha(readFileSync(sf)), ...info, method: sv.method, coverage_m: sv.coverage_m }, valid_share: +(1 - fz.counts.nodata / base.length).toFixed(4) };
    }

    // 7. fusion
    progress("fuse", "fusión del plano con la base");
    const fz = await fuse(surf, map, T, base, { feather_m: feather, dz: off.dz, base_dz: f.base_dz ?? 0 });
    // the vertical bias between the plan and the base where they overlap: proposed, applied only when the case says so
    const E = fz.edge;
    const SPREAD_M = 0.5;
    let proposal = null;
    if (base && E.n) {
      proposal = { value: r3(E.median), median: r3(E.median), sigma: r3(E.sigma), mad: r3(E.mad), p10: r3(E.p10), p90: r3(E.p90), n: E.n, ring_m: r3(E.ring_m), spread_ok: E.sigma <= SPREAD_M,
        applied: f.base_dz === "auto" ? true : num(f.base_dz) ? Math.abs(f.base_dz - E.median) < 0.005 : false,
        basis: `mediana de (plano − base) en un anillo de ${r3(E.ring_m)} m hacia adentro del borde del plano, ${E.n} celdas; dispersión robusta 1,4826·MAD = ${r3(E.sigma)} m` };
      const rel = `en el borde del plano la superficie CAD queda ${E.median > 0 ? "sobre" : "bajo"} la base en ${Math.abs(E.median).toFixed(2)} m (mediana de ${E.n} celdas; p10 ${E.p10.toFixed(2)}, p90 ${E.p90.toFixed(2)}, dispersión ${E.sigma.toFixed(2)} m)`;
      if (f.base_dz == null && Math.abs(E.median) >= 0.05) flag("base_dz_proposed", `${rel}: se propone desplazar la base ${E.median >= 0 ? "+" : ""}${E.median.toFixed(2)} m (terrain.fuse.base_dz; no se aplicó)`);
      if (f.base_dz == null && Math.abs(E.median) > 1) flag("vertical_mismatch", `${rel}: revise la referencia vertical. Puede subir o bajar el plano (offset.dz) o la base (fuse.base_dz: la propuesta ${E.median.toFixed(2)} m o "auto")`);
      else if (E.sigma > SPREAD_M) flag("vertical_mismatch", `${rel}: la diferencia varía demasiado a lo largo del borde (dispersión > ${SPREAD_M} m) para corregirla con un desplazamiento único${fz.baseDz ? ` (se aplicó ${fz.baseDz.toFixed(2)} m)` : ""}; revise la base o recorte el plano`);
    }
    let zmin = Infinity, zmax = -Infinity;
    for (const v of fz.z) if (v !== NODATA) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }

    // 8. the reach sections against the surface
    const secCheck = [];
    if (reachOk) {
      const g = { width: T.width, height: T.height, bands: [fz.z, fz.w], x0: T.x0, y1: T.y1, cell, nodata: NODATA };
      const fr = frameOf(reach.axis);
      for (const s of reach.sections) {
        const P = s.line.map(fr.fwd), L = cumLength(P).at(-1), n = Math.max(2, Math.min(499, Math.ceil(L / cell)));
        let out = 0, cadPts = 0;
        for (let k = 0; k <= n; k++) {
          const p = pointAt(P, (L * k) / n), [lon, lat] = fr.inv([p.x, p.y]), u = toUtm(lon, lat, zone);
          const v = sampleGrid(g, u.x, u.y, 0);
          if (v == null) out++; else if ((sampleGrid(g, u.x, u.y, 1) ?? 0) >= 0.5) cadPts++;
        }
        secCheck.push({ id: s.id, points: n + 1, outside: out, cad_share: +(cadPts / (n + 1)).toFixed(3) });
      }
      const part = secCheck.filter((x) => x.outside);
      if (part.length) flag("partial_coverage", `secciones ${part.map((x) => `${x.id} (${x.outside} de ${x.points} puntos)`).join(", ")} salen de la superficie fusionada${baseKind === "none" ? " (sin base: solo el plano)" : " (la base no cubre)"}: esos puntos quedarán fuera al cortarlas`);
      const noCad = secCheck.filter((x) => x.cad_share === 0);
      if (noCad.length) flag("sections_outside_cad", `secciones ${noCad.map((x) => x.id).join(", ")} no tocan el plano: su perfil vendría solo de la base`);
    }

    // 9. files
    const tif = writeGeoTiff({ width: T.width, height: T.height, bands: [fz.z, fz.w, fz.zcad], epsg: crs.epsg, x0: T.x0, y1: T.y1, cell, nodata: NODATA, descriptions: ["z (m)", "peso del plano CAD (0-1)", "z del plano CAD sin mezcla (m)"] });
    const ov = overlayPng(T, fz.z, fz.w, zone);
    const footprint = {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: { role: "footprint", file: c.file, sha256: cad.source.sha256, layers, crs: crs.label, offset: off, swapXY: swap.applied }, geometry: { type: "MultiPolygon", coordinates: ringsLL.map((r) => [r]) } }],
    };
    const zSha = sha(Buffer.from(fz.z.buffer, fz.z.byteOffset, fz.z.byteLength));
    const cadArea = surf.area_m2;
    const inputsUsed = { file: c.file, sha256: cad.source.sha256, dxf_sha256: cad.dxf_sha256, layers, method: surf.method, crs: crs.label, swapXY: swap.applied, offset: off, base: baseKind };
    const method = `${surf.method === "tin" ? "malla TIN (3DFACE) rasterizada por interpolación baricéntrica" : "curvas y puntos quemados en la grilla y rellenados por Laplace"} (koi-flow js/koi/bati/interp.js), celda ${cell} m; ${swap.applied ? "X e Y del plano intercambiados; " : ""}${crs.label}${isApprox(crs) ? " → WGS84 con Helmert de 3 parámetros (koi-flow proj.js)" : ""}; ajuste dx ${off.dx}, dy ${off.dy}, dz ${off.dz} m`;
    const assumptions = [
      "la cobertura del plano es el cierre morfológico de sus datos (radio terrain.cad.coverage_m) con los huecos interiores rellenos; fuera de ella no se usa el plano",
      ...(base ? [`fusión: dentro de la cobertura manda el plano; en una franja de ${feather} m hacia adentro de su borde se mezcla linealmente con la base; fuera, la base${fz.baseDz ? ` desplazada ${fz.baseDz.toFixed(3)} m` : ""}`] : ["sin base: fuera del plano no hay superficie"]),
    ];
    const V = (id, label, value, unit, extra = {}) => ({ id, label, value, unit, method, source: "nxh engine/src/ops/terrain.js + koi-flow js/koi/bati", inputs: inputsUsed, assumptions, ...extra });
    const values = [
      V("cad_area", "Área cubierta por el plano", Math.round(cadArea), "m²"),
      V("cell", "Celda de la superficie", cell, "m"),
      V("z_min", "Cota mínima de la superficie", r3(zmin), "m"),
      V("z_max", "Cota máxima de la superficie", r3(zmax), "m"),
      V("cad_z_min", "Cota mínima del plano", r3(demM.zmin + off.dz), "m"),
      ...(base ? [V("feather", "Franja de mezcla en el borde del plano", feather, "m"), V("base_dz", "Desplazamiento vertical de la base", r3(fz.baseDz), "m")] : []),
      ...(base && fz.edge.n ? [V("edge_dz_median", "Plano − base en el borde (mediana)", r3(fz.edge.median), "m"), V("edge_dz_sigma", "Dispersión de plano − base en el borde (1,4826·MAD)", r3(fz.edge.sigma), "m")] : []),
    ];
    const quality = flags.some((x) => ["crs_detected", "datum_shift_approx", "layers_suggested", "vertical_mismatch", "partial_coverage", "sections_outside_cad", "cad_xy_swapped", "cad_xy_swapped_auto", "cad_block_z_mismatch", "method_fallback"].includes(x.code)) ? "verify" : "ok";
    return {
      op: "terrain",
      quality, flags, warnings: flags.map((x) => x.message), values,
      cad: {
        ...cadInfo, counts, method: surf.method, method_requested: c.method ?? "auto", use_text: !!c.use_text,
        cell_m: r3(Math.max(demM.dx, demM.dy)), grid: { nx: demM.nx, ny: demM.ny, x0: r3(demM.x0), y0: r3(demM.y0), dx: r3(demM.dx), dy: r3(demM.dy) },
        z: [r3(demM.zmin + off.dz), r3(demM.zmax + off.dz)], crs, offset: off, coverage_m: r3(surf.coverage_m), area_m2: Math.round(cadArea),
        footprint: ringsLL.slice(0, 5).map((r) => (r.length > 400 ? r.filter((_, i) => i % Math.ceil(r.length / 400) === 0 || i === r.length - 1) : r)),
      },
      fuse: { ...baseInfo, feather_m: feather, base_dz: r3(fz.baseDz), base_dz_mode: f.base_dz === "auto" ? "auto" : f.base_dz != null ? "manual" : "none", base_dz_proposed: proposal, edge: { n: fz.edge.n, median: r3(fz.edge.median), p10: r3(fz.edge.p10), p90: r3(fz.edge.p90), sigma: r3(fz.edge.sigma), ring_m: r3(fz.edge.ring_m) }, cells: fz.counts },
      surface: { file: "surface.tif", epsg: crs.epsg, crs: `EPSG:${crs.epsg}`, cell_m: cell, width: T.width, height: T.height, bounds: [T.x0, T.y0, T.x1, T.y1].map(r3), bands: ["z", "w_cad", "z_cad"], nodata: NODATA, z_sha256: zSha, z: [r3(zmin), r3(zmax)] },
      overlay: { file: "overlay.png", bounds: ov.bounds.map((p) => p.map((v) => +v.toFixed(7))), z: [r3(ov.zlo), r3(ov.zhi)] },
      sections: secCheck,
      use: "profiles con source \"terrain\" y terrain.runId (o adopted.terrain) corta las secciones del tramo de esta superficie",
      artifacts: [
        { role: "terrain", file: "surface.tif", content: tif },
        { role: "footprint", file: "footprint.geojson", content: JSON.stringify(footprint) },
        { role: "overlay", file: "overlay.png", content: ov.png },
      ],
      ...(externals.python ? { externals } : {}),
    };
  },
};
