// Op `stations` (HIDRO-CONTRACT §4.4): DGA rain gauges and stream gauges nearest to the
// case's site, with distance, period and years of record. It only lists: which station
// represents the site is the engineer's decision (rainfall.dgaStation, streamflow.station).

import { nearest, VARS } from "../data/dga.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export default {
  name: "stations",
  summary: "Estaciones pluviométricas y fluviométricas DGA más cercanas al sitio (catálogo CR2 + Explorador), con distancia y años de registro.",
  needsCase: true,

  /** @param {{ caseData: any }} ctx */
  async run({ caseData }) {
    const w = caseData.inputs?.stations ?? {};
    const errs = [];
    if (!isObj(w)) errs.push("inputs.stations must be an object");
    const site = caseData.site;
    if (!isObj(site) || !Number.isFinite(site.lon) || !Number.isFinite(site.lat)) errs.push("site: { lon, lat } is required");
    const vars = w.variables ?? ["pr", "qflx"];
    if (!Array.isArray(vars) || !vars.length || !vars.every((v) => v in VARS)) errs.push('variables: any of "pr", "qflx"');
    const n = w.n ?? 8, radius = w.radius_km ?? 100;
    if (!(Number.isInteger(n) && n >= 1 && n <= 50)) errs.push("n: 1 to 50");
    if (!(Number.isFinite(radius) && radius > 0)) errs.push("radius_km: > 0");
    if (errs.length) throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs });

    const tables = {}, values = [];
    for (const v of vars) {
      const list = await nearest(v, site.lon, site.lat, { n, radius_km: radius });
      tables[v] = {
        variable: VARS[v].label, unit: VARS[v].unit,
        rows: list.map((s) => ({
          code: s.code, name: s.name, institution: s.institution, distance_km: +s.distance_km.toFixed(2),
          start: s.start, end: s.end, years: s.years != null ? +s.years.toFixed(1) : null,
          alt: s.alt, basin: s.basin ?? null, subbasin: s.subbasin ?? null, lon: s.lon, lat: s.lat,
          catalog: s.origin === "cr2" ? "CR2 2020" : "Explorador CR2 (sin historia en CR2)",
        })),
      };
      if (list.length) {
        values.push({
          id: `nearest_${v}_km`, label: `Distancia a la estación ${v === "pr" ? "pluviométrica" : "fluviométrica"} más cercana (${list[0].code})`,
          value: list[0].distance_km, unit: "km", method: "distancia geodésica (haversine) al sitio del caso",
          source: "catálogo CR2 (DGA) y Explorador Climático CR2", inputs: { site: { lon: site.lon, lat: site.lat } },
          assumptions: ["cercanía no es representatividad: la estación la elige el ingeniero"],
        });
      }
    }
    const warnings = vars.filter((v) => !tables[v].rows.length).map((v) => `no hay estaciones de ${VARS[v].label} a ${radius} km o menos`);
    return { op: "stations", values, warnings, tables };
  },
};
