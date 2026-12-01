// Op `watershed` (HIDRO-CONTRACT §4.1): contributing basin at a point — delineated on
// a DEM (GLO-30 or the project's) or imported from a drawn GeoJSON — with its
// morphometry on the raster. The computation lives in engine/py/watershed.py; this
// file validates inputs, calls it and labels every number.

import { dirname, resolve, isAbsolute, join, extname, basename } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { runWorker } from "../python.js";
import { readGis } from "../import/gis.js";
import { readRun } from "../run-store.js";

const SRC = "nxh engine/py/watershed.py";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => Number.isFinite(v);
const lonLat = (p) => Array.isArray(p) && p.length >= 2 && num(p[0]) && num(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

// DEM conditioning defaults (watershed.py states the same numbers)
export const BURN_DEPTH_M = 5, BURN_WIDTH_CELLS = 1, BREACH_RADIUS_M = 60;

/** LineStrings of a GeoJSON object (geometry, Feature, FeatureCollection, Multi*, GeometryCollection) as [[lon, lat], ...]. */
export function geoLines(g) {
  if (!isObj(g)) return [];
  if (g.type === "FeatureCollection") return (g.features ?? []).flatMap(geoLines);
  if (g.type === "Feature") return geoLines(g.geometry);
  if (g.type === "GeometryCollection") return (g.geometries ?? []).flatMap(geoLines);
  if (g.type === "LineString") return [g.coordinates];
  if (g.type === "MultiLineString") return g.coordinates ?? [];
  return [];
}

export function checkCondition(w) {
  const errs = [];
  if (w.burn != null) {
    const b = w.burn;
    if (!isObj(b)) errs.push('burn: { lines?: GeoJSON, from?: "reach", path?: "file.kml|kmz|shp|zip|geojson", layer?, crs?, depth_m?, width_cells? }');
    else {
      if (b.lines == null && b.from == null && b.path == null) errs.push('burn: give lines (GeoJSON LineString), from: "reach" or path (KML/KMZ/shapefile/GeoJSON)');
      if (b.lines != null) {
        const ls = geoLines(b.lines);
        if (!ls.length || !ls.every((l) => Array.isArray(l) && l.length >= 2 && l.every(lonLat))) errs.push("burn.lines: GeoJSON with LineString(s) of at least 2 [lon, lat] points in WGS84");
      }
      if (b.from != null && b.from !== "reach") errs.push('burn.from: only "reach" (the axis of inputs.reach)');
      if (b.path != null && (typeof b.path !== "string" || !b.path)) errs.push("burn.path: a KML/KMZ/shapefile/GeoJSON path relative to the case");
      if (b.layer != null && typeof b.layer !== "string") errs.push("burn.layer: a layer name of the file");
      if (b.depth_m != null && !(num(b.depth_m) && b.depth_m > 0 && b.depth_m <= 50)) errs.push("burn.depth_m: metres, > 0 and ≤ 50");
      if (b.width_cells != null && !(Number.isInteger(b.width_cells) && b.width_cells >= 1 && b.width_cells <= 15 && b.width_cells % 2 === 1)) errs.push("burn.width_cells: odd integer, 1 to 15");
    }
  }
  if (w.breach != null) {
    if (!Array.isArray(w.breach) || !w.breach.length || w.breach.length > 50) errs.push("breach: [{ lon, lat, radius_m? } | { line: [[lon, lat], ...] }], 1 to 50 items");
    else w.breach.forEach((x, i) => {
      if (isObj(x) && x.line != null) {
        if (!Array.isArray(x.line) || x.line.length < 2 || !x.line.every(lonLat)) errs.push(`breach[${i}].line: at least 2 [lon, lat] points in WGS84, from one toe of the fill to the other`);
      } else if (!isObj(x) || !lonLat([x.lon, x.lat])) errs.push(`breach[${i}]: { lon, lat, radius_m? } or { line }`);
      else if (x.radius_m != null && !(num(x.radius_m) && x.radius_m > 0 && x.radius_m <= 500)) errs.push(`breach[${i}].radius_m: metres, > 0 and ≤ 500`);
    });
  }
  return errs;
}

/**
 * inputs.watershed.burn / breach → the worker's `condition` (WGS84 lines and points), with where each
 * line came from. Throws an input error when a source cannot be read. Null when there is nothing to do.
 * @param {any} w inputs.watershed @param {any} caseData @param {string} caseDir
 */
export function resolveCondition(w, caseData, caseDir) {
  if (w?.burn == null && w?.breach == null) return null;
  const fail = (m) => { throw Object.assign(new Error(m), { inputErrors: [m] }); };
  const out = {};
  if (w.burn != null) {
    const b = w.burn, lines = [], sources = [];
    if (b.lines != null) {
      const ls = geoLines(b.lines);
      lines.push(...ls);
      sources.push({ from: "lines", lines: ls.length });
    }
    if (b.from === "reach") {
      const axis = caseData.inputs?.reach?.axis;
      if (!Array.isArray(axis) || axis.length < 2 || !axis.every(lonLat)) fail('burn.from: "reach" needs the reach axis (inputs.reach.axis)');
      lines.push(axis.map((p) => [p[0], p[1]]));
      sources.push({ from: "reach", vertices: axis.length });
    }
    if (b.path != null) {
      const abs = isAbsolute(b.path) ? b.path : resolve(caseDir, b.path);
      if (!existsSync(abs)) fail(`burn.path: no existe el archivo ${b.path}`);
      const ext = extname(abs).toLowerCase();
      let ls = [];
      try {
        if (ext === ".geojson" || ext === ".json") ls = geoLines(JSON.parse(readFileSync(abs, "utf8").replace(/^﻿/, "")));
        else {
          const g = readGis(abs, { crs: b.crs, name: basename(abs) });
          const layers = b.layer != null ? g.layers.filter((l) => l.name === b.layer) : g.layers;
          if (b.layer != null && !layers.length) fail(`burn.layer: la capa "${b.layer}" no está en ${b.path} (capas: ${g.layers.map((l) => l.name).join(", ")})`);
          ls = layers.flatMap((l) => l.features.filter((f) => f.type === "LineString").map((f) => f.coords.map((c) => [c[0], c[1]])));
        }
      } catch (e) {
        if (e.inputErrors) throw e;
        fail(`burn.path: ${b.path}: ${e.message}`);
      }
      ls = ls.filter((l) => Array.isArray(l) && l.length >= 2 && l.every(lonLat));
      if (!ls.length) fail(`burn.path: ${b.path} no tiene líneas${b.layer != null ? ` en la capa ${b.layer}` : ""}`);
      lines.push(...ls);
      sources.push({ from: "path", file: b.path, sha256: createHash("sha256").update(readFileSync(abs)).digest("hex"), ...(b.layer != null ? { layer: b.layer } : {}), lines: ls.length });
    }
    out.burn = { lines, depth_m: b.depth_m ?? BURN_DEPTH_M, width_cells: b.width_cells ?? BURN_WIDTH_CELLS, sources };
  }
  if (w.breach != null) {
    out.breach = w.breach.map((x) => (x.line != null ? { kind: "line", coords: x.line.map((p) => [p[0], p[1]]) }
      : { kind: "point", lon: x.lon, lat: x.lat, radius_m: x.radius_m ?? BREACH_RADIUS_M }));
  }
  return out;
}

/** @param {any} inp @param {any} site @returns {string[]} */
function checkInputs(inp, site) {
  const errs = [];
  if (inp != null && !isObj(inp)) return ["inputs.watershed must be an object"];
  const w = inp ?? {};
  const outlet = w.outlet ?? site;
  if (!isObj(outlet) || !num(outlet.lon) || !num(outlet.lat)) errs.push("outlet: { lon, lat } in WGS84 (or set the case's site)");
  if (isObj(w.outlet) && (w.outlet.window_km != null || w.outlet.window_center != null)) {
    // a pinned outlet: a D8 stream cell chosen on the network of an earlier run (streams.geojson)
    if (!(num(w.outlet.window_km) && w.outlet.window_km > 0 && w.outlet.window_km <= 400)) errs.push("outlet.window_km: km, > 0 and ≤ 400 (the network's window_km)");
    const c = w.outlet.window_center ?? site;
    if (!isObj(c) || !num(c.lon) || !num(c.lat)) errs.push("outlet.window_center: { lon, lat } of the routing window (the network's window_center), or set the case's site");
  }
  if (w.snap != null) {
    if (!isObj(w.snap)) errs.push("snap: { radius_m, minArea_km2, pick }");
    else {
      if (w.snap.radius_m != null && !(num(w.snap.radius_m) && w.snap.radius_m >= 0 && w.snap.radius_m <= 1000)) errs.push("snap.radius_m: metres, 0 to 1000");
      if (w.snap.minArea_km2 != null && !(num(w.snap.minArea_km2) && w.snap.minArea_km2 > 0)) errs.push("snap.minArea_km2: km2, > 0");
      const p = w.snap.pick;
      if (p != null && !(p === "largest" || p === "nearest" || (Number.isInteger(p) && p >= 0))) errs.push('snap.pick: "largest", "nearest" or a candidate index');
    }
  }
  if (w.dem != null) {
    if (!isObj(w.dem)) errs.push('dem: { "source": "glo30" } or { "path": "...", "resolution_m"? }');
    else if (w.dem.path != null) {
      if (typeof w.dem.path !== "string" || !w.dem.path) errs.push("dem.path: a GeoTIFF path relative to the case");
      if (w.dem.resolution_m != null && !(num(w.dem.resolution_m) && w.dem.resolution_m > 0)) errs.push("dem.resolution_m: metres, > 0");
    } else if ((w.dem.source ?? "glo30") !== "glo30") errs.push('dem.source: only "glo30" (or give dem.path)');
  }
  if (w.window != null) {
    if (!isObj(w.window)) errs.push("window: { initial_km, max_km }");
    else {
      const { initial_km = 6, max_km = 100 } = w.window;
      if (!(num(initial_km) && num(max_km) && initial_km > 0 && initial_km <= max_km && max_km <= 400)) errs.push("window: 0 < initial_km ≤ max_km ≤ 400");
    }
  }
  if (w.boundary != null && (typeof w.boundary !== "string" || !w.boundary)) errs.push("boundary: a GeoJSON path relative to the case");
  errs.push(...checkCondition(w));
  return errs;
}

export default {
  name: "watershed",
  summary: "Cuenca aportante en un punto: delineación D8 sobre GLO-30 o el DEM del proyecto, snap con candidatos y morfometría.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const w = caseData.inputs?.watershed ?? {};
    const errs = checkInputs(caseData.inputs?.watershed, caseData.site);
    if (errs.length) throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs });

    const caseDir = dirname(casePath);
    const at = (p) => (isAbsolute(p) ? p : resolve(caseDir, p));
    const outlet = w.outlet ?? { lon: caseData.site.lon, lat: caseData.site.lat };
    const pinned = outlet.window_km != null;
    const center = pinned ? (outlet.window_center ?? { lon: caseData.site.lon, lat: caseData.site.lat }) : null;
    const req = {
      outlet: { lon: outlet.lon, lat: outlet.lat },
      pin: pinned ? { window_km: outlet.window_km, center: { lon: center.lon, lat: center.lat } } : null,
      snap: w.snap ?? {},
      window: w.window ?? {},
      dem: w.dem?.path ? { ...w.dem, absPath: at(w.dem.path) } : { source: "glo30" },
      boundary: w.boundary ? { path: w.boundary, absPath: at(w.boundary) } : null,
      condition: resolveCondition(w, caseData, caseDir),
      cacheDir: join(caseDir, ".nxh", "cache"),
    };

    const r = await runWorker("watershed.py", req);
    if (!r.ok) {
      const e = new Error(r.kind === "internal" ? `watershed: ${r.error}` : r.error);
      if (r.kind === "input") e.inputErrors = [r.error];
      throw e;
    }

    const m = r.metrics, dem = r.dem;
    const demLabel = `${dem.name}, celda ${dem.resolution_m} m, ${dem.crs}`;
    const used = {
      outlet: pinned ? { lon: outlet.lon, lat: outlet.lat, window_km: outlet.window_km, window_center: { lon: center.lon, lat: center.lat } } : { lon: outlet.lon, lat: outlet.lat },
      dem: demLabel,
      snap: { radius_m: r.outlet.radius_m, minArea_km2: r.outlet.minArea_km2, pick: r.outlet.pick },
      ...(r.mode === "boundary" ? { boundary: w.boundary } : {}),
      ...(req.condition?.burn ? { burn: { depth_m: req.condition.burn.depth_m, width_cells: req.condition.burn.width_cells, sources: req.condition.burn.sources } } : {}),
      ...(req.condition?.breach ? { breach: req.condition.breach.map((x) => (x.kind === "point" ? { lon: x.lon, lat: x.lat, radius_m: x.radius_m } : { line: x.coords })) } : {}),
    };
    const cond = r.conditioning ?? null;
    const routing = `${SRC} · pysheds D8 (${cond ? "DEM quemado/roto por el ingeniero, luego " : ""}relleno de pozos y depresiones, resolución de planos) sobre ${demLabel}`;
    const assumptions = [
      "divisoria topográfica del DEM: no considera canales, obras de drenaje ni aguas subterráneas",
      "una dirección de flujo por celda (D8) sobre el DEM condicionado",
      ...(pinned ? ["exutorio fijado por el ingeniero sobre una celda de cauce de la red D8, ruteada con la misma ventana en que la vio (sin snap)"] : []),
      ...(r.mode === "boundary" ? ["el polígono importado define la cuenca; el DEM solo da cotas, pendientes y el cauce"] : []),
      ...(cond?.burn ? [`DEM quemado a lo largo de ${cond.burn.lines} línea(s) dadas por el ingeniero (${cond.burn.sources.map((s) => s.from === "path" ? s.file : s.from === "reach" ? "eje del tramo" : "líneas del caso").join(", ")}): ` +
        `celdas bajo la línea rebajadas ${cond.burn.depth_m} m en ${cond.burn.width_cells} celda(s) de ancho antes del relleno y del D8 (${cond.burn.cells} celdas)`] : []),
      ...(cond?.breach?.length ? [`terraplenes rotos en ${cond.breach.length} punto(s) o línea(s) dados por el ingeniero (alcantarillas o puentes): un punto baja su círculo a la cota mínima dentro de él; ` +
        "una línea baja sus celdas a la rasante recta entre las cotas de sus extremos"] : []),
      ...(cond ? ["las cotas, pendientes e hipsometría son del DEM original; el perfil del cauce es el DEM original a lo largo del recorrido, con mínimo acumulado desde la cabecera"] : []),
    ];
    const v = (id, label, value, unit, method, source = routing) => ({ id, label, value, unit, method, source, inputs: used, assumptions });
    const areaMethod = r.mode === "boundary" ? "área del polígono importado, en UTM" : "conteo de celdas de la cuenca × área de celda";

    const values = [
      v("area", "Área de la cuenca", m.area_km2, "km2", areaMethod),
      v("perimeter", "Perímetro", m.perimeter_km, "km", r.mode === "boundary" ? "perímetro del polígono importado" : "contorno de la cuenca simplificado (Douglas–Peucker, tolerancia 1 celda)"),
      v("compactness", "Coeficiente de compacidad (Kc)", m.compactness, "-", "Gravelius: Kc = 0,282·P/√A"),
      v("z_outlet", "Cota del exutorio", m.z_outlet, "m", "DEM sin condicionar en la celda del exutorio"),
      v("z_min", "Cota mínima", m.z_min, "m", "mínimo del DEM sin condicionar en la cuenca"),
      v("z_max", "Cota máxima", m.z_max, "m", "máximo del DEM sin condicionar en la cuenca"),
      v("z_mean", "Cota media", m.z_mean, "m", "promedio del DEM sin condicionar en la cuenca"),
      v("slope_mean", "Pendiente media de la cuenca", m.slope_mean, "m/m", "promedio de la pendiente por celda (diferencias centrales)"),
      ...(m.hypsometric_integral != null ? [v("hypsometric_integral", "Integral hipsométrica", m.hypsometric_integral, "-",
        "(cota media − cota mínima) / (cota máxima − cota mínima), DEM sin condicionar (Strahler); la curva hipsométrica completa va en result.hypsometry")] : []),
      v("channel_length", "Longitud del cauce principal", m.channel_length_km, "km", "recorrido de flujo D8 más largo, desde la divisoria hasta el exutorio"),
      v("channel_drop", "Desnivel del cauce principal", m.channel_drop_m, "m", cond
        ? "cota inicial − cota del exutorio, sobre el DEM original a lo largo del recorrido con mínimo acumulado desde la cabecera (DEM quemado o roto)"
        : "cota inicial − cota del exutorio, sobre el DEM condicionado"),
      v("channel_slope", "Pendiente media del cauce", m.channel_slope, "m/m", "desnivel / longitud"),
      v("channel_slope_ts", "Pendiente equivalente del cauce", m.channel_slope_ts, "m/m",
        m.channel_flats?.length ? "Taylor–Schwarz en 10 tramos de igual longitud, sin los tramos a cota constante del DEM (embalses, tranques, depresiones rellenadas)" : "Taylor–Schwarz en 10 tramos de igual longitud"),
      ...(m.channel_flats?.length ? [
        v("channel_flat_length", "Longitud del cauce a cota constante", m.channel_flats.reduce((a, f) => a + f.length_km, 0), "km", `tramos planos de 300 m o más en el perfil del DEM condicionado (${m.channel_flats.map((f) => `cota ${f.z.toFixed(1).replace(".", ",")} m`).join("; ")})`),
        v("channel_slope_ts_all", "Pendiente equivalente con los tramos planos", m.channel_slope_ts_all, "m/m", "Taylor–Schwarz en 10 tramos sobre el perfil completo (referencia)"),
      ] : []),
      v("centroid_channel_length", "Longitud al centro de gravedad", m.centroid_channel_length_km, "km", "distancia por el cauce desde el exutorio hasta el punto del cauce más cercano al centroide"),
      v("depression_share", "Fracción de la cuenca en depresiones rellenadas", m.depression_share, "-", "celdas donde el DEM condicionado supera al original en más de 5 cm / celdas de la cuenca"),
      v("outlet_lon", "Longitud del exutorio", m.outlet_lon, "°", "centro de la celda del exutorio adoptado, WGS84"),
      v("outlet_lat", "Latitud del exutorio", m.outlet_lat, "°", "centro de la celda del exutorio adoptado, WGS84"),
      v("snap_distance", "Distancia del snap", m.snap_distance_m, "m", pinned ? "distancia entre el punto fijado y el centro de su celda (exutorio fijado, sin snap)" : "distancia entre el punto pedido y el exutorio adoptado"),
      v("centroid_lon", "Longitud del centroide", m.centroid_lon, "°", "centroide de las celdas de la cuenca, WGS84"),
      v("centroid_lat", "Latitud del centroide", m.centroid_lat, "°", "centroide de las celdas de la cuenca, WGS84"),
    ];

    const quality = r.flags.length ? "verify" : "ok";
    return {
      op: "watershed",
      mode: r.mode,
      quality,
      flags: r.flags,
      values,
      warnings: r.flags.map((f) => f.message),
      outlet: r.outlet,
      hypsometry: r.hypsometry ? {
        ...r.hypsometry,
        method: "curva hipsométrica sobre el DEM sin condicionar: área de la cuenca bajo cada una de las cotas, equiespaciadas entre la mínima y la máxima; " +
          "para la parte de la cuenca bajo cada cota, el recorrido de flujo D8 más largo (channel_length_km), la distancia por ese cauce hasta el punto más cercano a su centroide " +
          "(centroid_channel_length_km), su desnivel sobre el DEM condicionado (channel_drop_m), la pendiente media por celda y la cota media",
        use: "área pluvial bajo la línea de nieves y morfometría de la cuenca pluvial (DGA 1995 §2.1 y §2.2), que lee design_flow",
        source: SRC,
      } : null,
      dem: r.dem,
      network: {
        ...r.network,
        method: "celdas D8 con área aportante ≥ threshold_km2 en la ventana de ruteo final, alrededor de la cuenca (más un margen) y del punto; " +
          "el umbral parte en start_km2 y se duplica hasta que la red tiene max_vertices celdas o menos. Líneas por los centros de celda, de una cabecera o confluencia a la siguiente confluencia",
        use: "ver la red del DEM (nxh map) y fijar el exutorio sobre ella: outlet { lon, lat, window_km, window_center } con los valores de esta red",
      },
      comparison: r.comparison,
      ...(cond ? {
        conditioning: {
          ...cond,
          flag: "dem_burned",
          method: "antes del relleno y del D8: quemado (las celdas que toca cada línea, ensanchadas (width_cells − 1)/2 a cada lado, bajan depth_m) y luego rotura " +
            "(punto: las celdas a radius_m o menos bajan a la cota mínima entre ellas; línea: sus celdas bajan a la rasante recta entre las cotas del DEM en sus extremos). " +
            "sha256 es el del DEM condicionado; dem.sha256 sigue siendo el del DEM original",
        },
      } : {}),
      seconds: r.seconds,
      artifacts: [
        { role: "basin", file: "basin.geojson", content: JSON.stringify(r.geojson) + "\n" },
        { role: "streams", file: "streams.geojson", content: JSON.stringify(r.streams) + "\n" },
        ...(cond ? [{ role: "burn", file: "burn.geojson", content: JSON.stringify(r.conditioning_geojson) + "\n" }] : []),
      ],
      externals: { python: r.env },
    };
  },
};

// ------------------------------------------------------------------ network of an earlier run
// Runs made before streams.geojson existed (contract < 0.12.0) have no D8 network, and an adopted run
// must not be rewritten (its hashes and the adoption chain would break). The network is computed again,
// on demand, for the same DEM window (checked by its sha256) and the same conditioning, and kept as a
// derived file OUTSIDE the run: <store>/../derived/streams/<runId>.geojson. It is not part of the run nor
// of its sha256; it only lets the engineer see the network and pin the outlet, which makes a NEW run.

/** Where the derived network of a run is kept. @param {string} store @param {string} runId */
export const derivedStreamsPath = (store, runId) => join(dirname(store), "derived", "streams", `${runId}.geojson`);

/** The derived network of a run, or null. @param {string} store @param {string} runId */
export function readDerivedStreams(store, runId) {
  const p = derivedStreamsPath(store, runId);
  if (!existsSync(p)) return null;
  try {
    const gj = JSON.parse(readFileSync(p, "utf8"));
    return gj?.derived?.from_run === runId ? gj : null;
  } catch { return null; }
}

/**
 * Compute (or read from the derived cache) the D8 network of a watershed run that has none.
 * @param {{ casePath: string, store: string, runId: string, force?: boolean }} o
 * @returns {Promise<{ ok: true, runId: string, inRun: boolean, cached?: boolean, file?: string, streams: any } | { ok: false, error: string }>}
 */
export async function streamsForRun({ casePath, store, runId, force = false }) {
  let run;
  try { run = readRun(store, runId); } catch (e) { return { ok: false, error: e.message }; }
  const { manifest: m, result: r, files, intact } = run;
  if (m.op !== "watershed" || m.status !== "ok") return { ok: false, error: `${runId} no es una corrida de cuenca terminada` };
  const own = files.find((f) => f.role === "streams");
  if (own) return { ok: true, runId, inRun: true, file: own.path, streams: JSON.parse(readFileSync(own.path, "utf8")) };
  if (!intact) return { ok: false, error: `la corrida ${runId} no está íntegra (sus hashes no coinciden)` };
  const out = derivedStreamsPath(store, runId);
  if (!force) {
    const have = readDerivedStreams(store, runId);
    if (have) return { ok: true, runId, inRun: false, cached: true, file: out, streams: have };
  }
  if (!r?.dem?.window || !r?.dem?.crs || !r?.outlet) return { ok: false, error: `la corrida ${runId} no registra la ventana del DEM: no se puede reproducir su ruteo` };
  let snap = {};
  try { snap = JSON.parse(readFileSync(join(store, runId, "case.snapshot.json"), "utf8").replace(/^﻿/, "")); } catch { /* an older store: no snapshot */ }
  const caseDir = dirname(casePath);
  const ws = snap.inputs?.watershed ?? {};
  const at = (p) => (isAbsolute(p) ? p : resolve(caseDir, p));
  let condition = null;
  try { condition = resolveCondition(ws, snap, caseDir); } catch (e) { return { ok: false, error: e.message }; }
  const cands = [];
  const o = ws.outlet;
  if (o?.window_km != null) {
    const c = o.window_center ?? snap.site;
    if (c) cands.push({ lon: c.lon, lat: c.lat, window_km: o.window_km, from: "pin" });
  } else if (r.mode !== "boundary" && r.outlet.click) {
    cands.push({ lon: r.outlet.click.lon, lat: r.outlet.click.lat, window_km: (ws.window?.initial_km ?? 6) * 2 ** (r.dem.expansions ?? 0), from: "outlet" });
  }
  const req = {
    action: "streams",
    dem: r.dem.source === "project" ? { path: ws.dem?.path, absPath: at(ws.dem?.path ?? ""), resolution_m: ws.dem?.resolution_m } : { source: "glo30", resolution_m: r.dem.resolution_m },
    crs: r.dem.crs, window: r.dem.window,
    outlet: { lon: r.outlet.lon, lat: r.outlet.lat }, click: r.outlet.click ?? { lon: r.outlet.lon, lat: r.outlet.lat },
    window_candidates: cands, condition, cacheDir: join(caseDir, ".nxh", "cache"),
  };
  if (r.dem.source === "project" && !ws.dem?.path) return { ok: false, error: `la corrida ${runId} usó un DEM del proyecto que su copia del caso no nombra` };
  const py = await runWorker("watershed.py", req);
  if (!py.ok) return { ok: false, error: py.error };
  const area = r.values?.find((v) => v.id === "area")?.value ?? null;
  const net = py.network;
  if (net.window_from === "window") net.window_from = r.mode === "boundary" ? "boundary" : "outlet";
  const derived = {
    from_run: runId,
    computed_at: new Date().toISOString(),
    note: "red D8 calculada después de la corrida, para verla y fijar el exutorio: no es parte de la corrida ni de su sha256; fijar el exutorio crea una corrida nueva",
    dem: { source: py.dem.source, resolution_m: py.dem.resolution_m, window: py.dem.window, sha256: py.dem.sha256, run_sha256: r.dem.sha256 ?? null,
      same_as_run: r.dem.sha256 ? py.dem.sha256 === r.dem.sha256 : null, tiles: py.dem.tiles?.length ?? 0 },
    conditioning: py.conditioning ?? null,
    outlet_area_km2: py.outlet_area_km2,
    run_area_km2: area,
    mode: r.mode,
    pinnable: py.pinnable,
    ...(py.pinnable ? {} : { pin_note: "ninguna ventana (centro y lado) reproduce exactamente la de la corrida: la red se puede ver, pero no fijar el exutorio sobre ella" }),
    externals: { python: py.env },
  };
  const gj = { type: "FeatureCollection", network: { ...net, derived: true }, derived, features: py.streams.features };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(gj) + "\n");
  return { ok: true, runId, inRun: false, cached: false, file: out, streams: gj };
}
