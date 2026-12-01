// Op `watershed` (HIDRO-CONTRACT §4.1): contributing basin at a point — delineated on
// a DEM (GLO-30 or the project's) or imported from a drawn GeoJSON — with its
// morphometry on the raster. The computation lives in engine/py/watershed.py; this
// file validates inputs, calls it and labels every number.

import { dirname, resolve, isAbsolute, join } from "node:path";
import { runWorker } from "../python.js";

const SRC = "nxh engine/py/watershed.py";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => Number.isFinite(v);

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
    };
    const routing = `${SRC} · pysheds D8 (relleno de pozos y depresiones, resolución de planos) sobre ${demLabel}`;
    const assumptions = [
      "divisoria topográfica del DEM: no considera canales, obras de drenaje ni aguas subterráneas",
      "una dirección de flujo por celda (D8) sobre el DEM condicionado",
      ...(pinned ? ["exutorio fijado por el ingeniero sobre una celda de cauce de la red D8, ruteada con la misma ventana en que la vio (sin snap)"] : []),
      ...(r.mode === "boundary" ? ["el polígono importado define la cuenca; el DEM solo da cotas, pendientes y el cauce"] : []),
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
      v("channel_drop", "Desnivel del cauce principal", m.channel_drop_m, "m", "cota inicial − cota del exutorio, sobre el DEM condicionado"),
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
      seconds: r.seconds,
      artifacts: [
        { role: "basin", file: "basin.geojson", content: JSON.stringify(r.geojson) + "\n" },
        { role: "streams", file: "streams.geojson", content: JSON.stringify(r.streams) + "\n" },
      ],
      externals: { python: r.env },
    };
  },
};
