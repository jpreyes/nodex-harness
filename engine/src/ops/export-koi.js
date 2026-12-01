// Op `export_koi` (HIDRO-CONTRACT §4.10): the case as a koi-flow project (.koi), to open it in
// the koi-flow app and see the basin on the map. Like `report`, it does not recalculate: it reads
// the adopted runs (watershed, streamflow, design_flow, culvert | bridge) and writes them in the
// structure koi-flow saves itself (js/koi/capas/capas.js _proyectoKoi, js/koi/punto_contexto.js
// serializePoint), with koi-flow's own writer (js/koi/proyecto/koi_file.js escribirKoi).

import { readFileSync } from "node:fs";
import { readRun, defaultStore } from "../run-store.js";
import { importKoi } from "../koi.js";
import { CONTRACT_VERSION, ENGINE } from "../version.js";

const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const KEYS = ["watershed", "streamflow", "design_flow", "culvert", "bridge"];

function adoptedRuns(caseData, casePath) {
  const out = {}, errs = [];
  for (const k of KEYS) {
    const ad = caseData.adopted?.[k];
    if (!ad?.runId) continue;
    try {
      const r = readRun(defaultStore(casePath), ad.runId);
      if (r.manifest.op !== k || r.manifest.status !== "ok" || !r.intact) errs.push(`adopted.${k}.runId ${ad.runId}: not an intact, successful ${k} run`);
      else out[k] = { ...r, adopted: ad };
    } catch (e) { errs.push(`adopted.${k}.runId: ${e.message}`); }
  }
  if (errs.length) reject(errs);
  return out;
}

/** koi-flow morphometry keys (js/koi/cuenca/delineacion.js) from the watershed values. */
function koiMorfometria(res) {
  const v = (id) => res.values.find((x) => x.id === id)?.value;
  const r = (x, d) => (Number.isFinite(x) ? +x.toFixed(d) : null);
  return {
    A: r(v("area"), 3), L: r(v("channel_length"), 3), Lg: r(v("centroid_channel_length"), 3), S: r(v("channel_slope"), 5),
    H: r(v("z_max") - v("z_min"), 1), perimetro_km: r(v("perimeter"), 3), cotaSalida: r(v("z_outlet"), 1), cotaMax: r(v("z_max"), 1),
    Kc: r(v("compactness"), 2), centroide: [v("centroid_lon"), v("centroid_lat")], outletLonLat: [v("outlet_lon"), v("outlet_lat")],
    fuente: "nxh watershed",
  };
}

/** Compact, JSON-safe digest of a run for koi's point results (values with their provenance). */
const digest = (r) => ({
  runId: r.adopted.runId, justification: r.adopted.justification, op: r.manifest.op, contractVersion: r.manifest.contractVersion,
  quality: r.result.quality ?? null, flags: (r.result.flags ?? []).map((f) => f.message),
  values: r.result.values.map(({ id, label, value, unit, method, source }) => ({ id, label, value, unit, method, source })),
});

export default {
  name: "export_koi",
  summary: "Exporta el caso a un proyecto koi-flow (.koi) con la cuenca, el cauce, la estación y los resultados adoptados, para verlo en la app koi-flow; no recalcula.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const runs = adoptedRuns(caseData, casePath);
    const site = caseData.site;
    const ws = runs.watershed;
    let geo = null;
    if (ws) {
      const f = ws.files.find((x) => x.role === "basin" || /basin\.geojson$/.test(x.path));
      if (f) geo = JSON.parse(readFileSync(f.path, "utf8"));
    }
    const feat = (role) => geo?.features?.find((x) => x.properties?.role === role);
    const basin = feat("basin"), outlet = feat("outlet")?.geometry?.coordinates, channel = feat("main_channel");
    const lon = outlet?.[0] ?? site?.lon, lat = outlet?.[1] ?? site?.lat;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) reject(["nothing to place on the map: give site { lon, lat } or adopt a watershed run"]);
    const flags = [];
    if (!ws) flags.push({ code: "no_basin", message: "sin cuenca adoptada: el proyecto lleva solo el punto del sitio" });

    const ring = basin ? (basin.geometry.type === "Polygon" ? basin.geometry.coordinates[0] : basin.geometry.coordinates[0][0]) : null;
    const resultados = Object.fromEntries(Object.entries(runs).map(([k, r]) => [`nxh_${k}`, digest(r)]));
    const st = runs.streamflow?.result.station;
    const point = {
      id: `nxh-${(caseData.name ?? "punto").replace(/[^\w-]+/g, "_").slice(0, 40)}`,
      lon, lat, nombre: caseData.site?.label ?? caseData.name, tramo: null, snapMeters: ws ? ws.result.values.find((v) => v.id === "snap_distance")?.value ?? null : null,
      crecida: null,
      cuenca: ring ? { polygon: ring, polygonSuave: null, morfometria: koiMorfometria(ws.result), tocaBorde: false, truncada: false, enRed: false } : null,
      cuencaHB: null,
      contexto: {
        version: 1,
        estaciones: {
          cercanas: [],
          seleccion: { ctrl: st?.lat != null ? { bna: st.code, nombre: st.name, tipo: "fluviometrica", lat: st.lat, lon: st.lon, altitud_m: st.alt ?? null, cuenca: st.basin ?? null } : null, pluvio: null },
        },
        red: null,
        referencias: [],
        importados: channel ? [{ name: "Cauce principal (nxh)", geojson: { type: "FeatureCollection", features: [channel] } }] : [],
        resultados,
      },
    };
    const etiquetas = st?.lat != null ? [{ name: `Estación ${st.name ?? st.code}`, tipo: "estacion", lon: st.lon, lat: st.lat }] : [];
    const project = {
      app: "koi-flow", formato: 1, proyecto: point.id, name: caseData.name,
      puntos: [point], importados: [], etiquetas, tramos: [], estructuras: [], presas: [], eje: null, dominio: null,
      reg: { nxh: { origen: `nxh ${ENGINE.version}, contrato HIDRO ${CONTRACT_VERSION}`, caso: caseData.name, estructura: caseData.structure, corridas: Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, r.adopted.runId])), _fecha: Date.now() } },
      bati2d: null,
    };
    const { escribirKoi, leerKoi } = await importKoi("js/koi/proyecto/koi_file.js");
    const bytes = Buffer.from(await escribirKoi(project, { name: caseData.name, generador: `nxh ${ENGINE.version}` }));
    const back = await leerKoi(bytes); // the file must read back as a koi-flow project
    if (back.proyecto?.app !== "koi-flow" || back.proyecto.puntos?.length !== 1) throw new Error("the .koi did not read back as a koi-flow project");

    return {
      op: "export_koi",
      quality: flags.length ? "verify" : "ok",
      flags,
      values: [],
      warnings: flags.map((f) => f.message),
      koi: { runs: Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, r.adopted.runId])), basin: !!ring, station: !!st?.lat, bytes: bytes.length },
      artifacts: [{ role: "koi_project", file: "caso.koi", content: bytes }],
    };
  },
};
