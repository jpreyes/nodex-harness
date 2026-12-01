// Op `design_flow` (HIDRO-CONTRACT §4.6): design peak flow by the method the MC-V3 assigns
// to the basin area, with the others as contrast.
//   A < 25 km²            Racional (3.702.5): Q = C(T)·i(Tc,T)·A/3,6
//   25 ≤ A ≤ 4.500 km²    Hidrograma unitario sintético tipo Linsley (3.702.7; DGA 1995 §3.2)
//   A > 4.500 km²         subdividir: no method governs
//   Verni-King and DGA-AC (3.702.6) only as preliminary estimate / contrast, never governing.
//   With a stream gauge (inputs.design_flow.gauge), the frequency analysis of its record (3.702.3),
//   converted to instantaneous peak and transposed by area to the site, governs: a record at
//   the point of interest is the direct method the MC calls essential for important works.
// The basin comes from a recorded watershed run adopted in the case (adopted.watershed.runId), or
// from inputs.design_flow.basin. The rainfall is the case's (inputs.rainfall, same as op rainfall).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun, defaultStore } from "../run-store.js";
import { siteRainfall } from "./rainfall.js";
import { tcAll, tcSuggested, TC_FORMULAS, TC_MIN_MINUTES } from "../mc/tc.js";
import { huPeak, cnDga, zoneFromLatitude, ZONES } from "../hydro/linsley.js";
import { cfAt } from "../mc/idf.js";
import { importKoi, koiDir } from "../koi.js";
import { MC_EDITION } from "../mc/tables.js";
import { tcScope, methodScope } from "../mc/scope.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const RATIONAL_FACTOR = [[10, 1.0], [25, 1.1], [50, 1.2], [100, 1.25]]; // MC 3.702.503: C × 1,1 / 1,2 / 1,25

/** C(T)/C10 of MC 3.702.503, linear in ln T between the tabulated periods. */
function rationalFactor(T) {
  if (T <= 10) return { f: 1.0, outside: T < 10 };
  if (T >= 100) return { f: 1.25, outside: T > 100 };
  const j = RATIONAL_FACTOR.findIndex(([t]) => t >= T);
  const [t0, f0] = RATIONAL_FACTOR[j - 1], [t1, f1] = RATIONAL_FACTOR[j];
  return { f: f0 + ((Math.log(T) - Math.log(t0)) / (Math.log(t1) - Math.log(t0))) * (f1 - f0), outside: false };
}

/** Basin geometry from an adopted watershed run, checked intact, or from the case. */
function basinOf(caseData, casePath, w) {
  const ad = caseData.adopted?.watershed;
  if (ad?.runId) {
    let run;
    try { run = readRun(defaultStore(casePath), ad.runId); } catch (e) { reject([`adopted.watershed.runId: ${e.message}`]); }
    if (run.manifest.op !== "watershed" || run.manifest.status !== "ok") reject([`adopted.watershed.runId ${ad.runId} is not a successful watershed run`]);
    if (!run.intact) reject([`run ${ad.runId}: its files no longer match the hashes of its manifest`]);
    const v = (id) => run.result.values.find((x) => x.id === id)?.value;
    return {
      source: { runId: ad.runId, justification: ad.justification, quality: run.result.quality },
      A: v("area"), L: v("channel_length"), Lg: v("centroid_channel_length"), S: v("channel_slope"),
      H: v("z_max") - v("z_min"), Hm: v("z_mean") - v("z_outlet"), lat: v("centroid_lat"), slopeMean: v("slope_mean"),
      flatReach: (run.result.flags ?? []).find((f) => f.code === "channel_flat_reach")?.message ?? null,
    };
  }
  const b = w.basin;
  if (!isObj(b)) reject(["basin: adopt a watershed run in adopted.watershed { runId, justification } or give inputs.design_flow.basin { A_km2, L_km, Lg_km, S, H_m, Hm_m, lat }"]);
  const need = ["A_km2", "L_km", "S"];
  const miss = need.filter((k) => !(Number.isFinite(b[k]) && b[k] > 0));
  if (miss.length) reject(miss.map((k) => `basin.${k}: required, > 0`));
  return { source: { manual: true }, A: b.A_km2, L: b.L_km, Lg: b.Lg_km, S: b.S, H: b.H_m, Hm: b.Hm_m, lat: b.lat, slopeMean: b.slope_mean, flatReach: null };
}

// Exponents of the Verni-King formula Q ∝ P24^1,24 · A^0,88 (DGA 1995 §3.1), used to transpose
// a gauged flow by area (and optionally by daily rainfall) to an ungauged site.
const VK_EXP = { area: 0.88, rain: 1.24 };

/**
 * Stream-gauge method (MC-V3 3.702.3): quantiles of the gauge (an adopted streamflow run of mean
 * daily maxima, or published instantaneous quantiles), × instantaneous factor, × (A/Ac)^0,88.
 * Returns the method, or null when it cannot be computed (flagged).
 */
function gaugeMethod({ caseData, casePath, g, Ts, A, flag, dgaAlpha }) {
  const errs = [];
  if (g.instantaneousFactor != null && g.instantaneousFactor !== "dga_ac" && !(Number.isFinite(g.instantaneousFactor) && g.instantaneousFactor >= 1 && g.instantaneousFactor <= 5))
    errs.push('gauge.instantaneousFactor: Q instantáneo / Q medio diario (1–5), o "dga_ac" para el α de la zona DGA-AC');
  if (!g.atSite && !(Number.isFinite(g.area_km2) && g.area_km2 > 0)) errs.push("gauge.area_km2: basin area at the gauge, km² (or atSite: true when the gauge is at the site)");
  if (g.P24ratio != null && !(Number.isFinite(g.P24ratio) && g.P24ratio > 0)) errs.push("gauge.P24ratio: P24 of the site / P24 of the gauge basin");
  if (g.role != null && !["governs", "contrast"].includes(g.role)) errs.push('gauge.role: "governs" (default) or "contrast"');
  const Qc = {};
  let daily, n = null, station, src;
  const ad = caseData.adopted?.streamflow;
  if (ad?.runId) {
    let run;
    try { run = readRun(defaultStore(casePath), ad.runId); } catch (e) { reject([`adopted.streamflow.runId: ${e.message}`]); }
    if (run.manifest.op !== "streamflow" || run.manifest.status !== "ok") reject([`adopted.streamflow.runId ${ad.runId} is not a successful streamflow run`]);
    if (!run.intact) reject([`run ${ad.runId}: its files no longer match the hashes of its manifest`]);
    for (const T of Ts) {
      const q = run.result.values.find((v) => v.id === `qmd_T${T}`)?.value;
      if (q == null) errs.push(`run ${ad.runId} has no qmd_T${T}: re-run streamflow with the T of the case`);
      Qc[T] = q;
    }
    daily = true;
    n = run.result.values.find((v) => v.id === "n_years")?.value ?? null;
    station = run.result.station;
    src = { runId: ad.runId, justification: ad.justification, distribution: run.result.frequency?.distribution };
    for (const f of run.result.flags ?? []) flag(`gauge_${f.code}`, `estación ${station?.code ?? ""}: ${f.message}`);
  } else if (isObj(g.quantiles)) {
    for (const T of Ts) {
      const q = g.quantiles[T];
      if (!(Number.isFinite(q) && q > 0)) errs.push(`gauge.quantiles["${T}"]: quantile of the gauge for T = ${T}, m³/s`);
      Qc[T] = q;
    }
    if (!g.source) errs.push("gauge.source: where the quantiles come from (study, table, station series)");
    daily = g.daily === true;
    n = Number.isFinite(g.years) ? g.years : null;
    station = { name: g.name ?? "estación de control" };
    src = { manual: true, reference: g.source };
    flag("gauge_quantiles_given", `cuantiles de la estación ${station.name} dados en el caso (${g.source}), sin corrida streamflow que los respalde`);
  } else errs.push("gauge: adopt a streamflow run in adopted.streamflow { runId, justification } or give gauge.quantiles { T: m³/s } with gauge.source");
  if (errs.length) reject(errs);

  let fi = 1, fiNote = "cuantiles de crecidas instantáneas";
  if (daily) {
    if (g.instantaneousFactor === "dga_ac") {
      if (dgaAlpha == null) { flag("gauge_no_factor", "la estación da caudales medios diarios y falta el factor a instantáneo: dga.zone no está para tomar el α de la DGA"); return null; }
      fi = dgaAlpha.alfa; fiNote = `α de la zona homogénea ${dgaAlpha.zona} (DGA 1995, Tabla 3.24)`;
    } else if (Number.isFinite(g.instantaneousFactor)) { fi = g.instantaneousFactor; fiNote = "factor dado en el caso"; }
    else { flag("gauge_no_factor", 'la estación da caudales medios diarios: dé gauge.instantaneousFactor (Q instantáneo / Q medio diario) o "dga_ac" para el α de la zona DGA-AC; no se calcula el método con estación'); return null; }
  }
  const Ac = g.atSite ? A : g.area_km2;
  const ratio = A / Ac;
  const exp = g.exponent ?? VK_EXP.area;
  const fA = g.atSite ? 1 : ratio ** exp;
  const fP = g.P24ratio != null ? g.P24ratio ** VK_EXP.rain : 1;
  if (n != null && n < 20) flag("gauge_short_record", `la estación tiene ${n} años válidos: el MC (3.702.3) pide un mínimo deseable de 20`);
  if (!g.atSite && (ratio < 0.5 || ratio > 2)) flag("gauge_area_ratio", `la cuenca del sitio es ${ratio.toFixed(2)} veces la de la estación: transponer fuera de 0,5–2 veces el área es poco confiable`);
  if (g.atSite && Number.isFinite(g.area_km2) && Math.abs(g.area_km2 / A - 1) > 0.15) flag("gauge_area_mismatch", `atSite, pero el área de la estación (${g.area_km2} km²) difiere más de 15 % de la cuenca (${A.toFixed(1)} km²)`);
  const values = Object.fromEntries(Ts.map((T) => [T, { Q_gauge: Qc[T], f_inst: fi, f_area: fA, ...(fP !== 1 ? { f_rain: fP } : {}), Q: Qc[T] * fi * fA * fP }]));
  const label = station?.name ?? station?.code ?? "";
  return {
    id: "gauge", name: g.atSite ? `Análisis de frecuencia en la estación ${label}`.trim() : `Transposición desde la estación ${label}`.trim(),
    source: `${MC_EDITION}, 3.702.3 (análisis de frecuencia de la serie anual)${g.atSite ? "" : `; transposición por área (A/Ac)^${exp}${fP !== 1 ? ` y lluvia (P/Pc)^${VK_EXP.rain}` : ""}, exponentes de la fórmula de Verni-King (DGA 1995 §3.1)`}`,
    range: "con registro fluviométrico", role: g.role ?? "governs",
    station: { ...station, area_km2: Ac, atSite: !!g.atSite, years: n, daily, factorNote: fiNote, ...src },
    values,
  };
}

export default {
  name: "design_flow",
  summary: "Caudal de diseño según el MC-V3: estación fluviométrica si la hay, Racional (A < 25 km²) o hidrograma unitario sintético Linsley (25–4.500 km²); Verni-King y DGA-AC como contraste; cada método y fórmula de Tc solo dentro de su alcance (MC-V3 y DGA 1995).",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const w = caseData.inputs?.design_flow ?? {};
    if (!isObj(w)) reject(["inputs.design_flow must be an object"]);
    const basin = basinOf(caseData, casePath, w);
    const rain = await siteRainfall(caseData, casePath);
    const { idf, Ts, flags } = rain;
    const flag = rain.flag;
    if (basin.source.quality === "verify" && !basin.source.justification) flag("basin_unconfirmed", `la cuenca de la corrida ${basin.source.runId} quedó por verificar y su adopción no tiene justificación`);
    if (basin.source.manual) flag("basin_manual", "geometría de la cuenca ingresada a mano, sin corrida de cuenca que la respalde");

    // Curve number: case value, or the DGA regional envelope (ec. 3.24) recommended by the DGA (§3.2.4)
    let CN = w.CN, cnMethod = "dato del caso";
    if (CN == null || CN === "dga_envelope" || CN === "dga_mean") {
      const which = CN === "dga_mean" ? "mean" : "envelope";
      CN = Number.isFinite(basin.lat) ? cnDga(basin.lat, which) : null;
      cnMethod = `DGA (1995) ec. ${which === "mean" ? "3.23 (tendencia media)" : "3.24 (envolvente superior)"} con la latitud del centroide ${basin.lat?.toFixed(2)}°`;
      if (CN == null) flag("cn_unavailable", "sin curva número: la relación regional de la DGA necesita el centroide al sur de 25° S; sin CN no se calculan el Tc del SCS ni el hidrograma sintético (dé inputs.design_flow.CN)");
    } else if (!(Number.isFinite(CN) && CN > 30 && CN <= 100)) reject(["CN: curve number, 30 < CN ≤ 100"]);

    // Time of concentration: all formulas with their scope (Tabla 3.702.501.A); the engineer adopts one
    if (w.landUse != null && !["rural", "urban"].includes(w.landUse)) reject(['landUse: "rural" or "urban"']);
    const all = tcAll({ L: basin.L, S: basin.S, A: basin.A, H: basin.H, Hm: basin.Hm, CN: CN ?? undefined });
    for (const [id, t] of Object.entries(all)) t.scope = tcScope(id, { A: basin.A, slopeMean: basin.slopeMean }, { landUse: w.landUse, CN });
    const inScope = Object.fromEntries(Object.entries(all).filter(([, t]) => t.scope.applies !== false));
    for (const t of Object.values(all)) if (t.scope.applies === null) flag("tc_scope_unchecked", `Tc ${t.label}: ${t.scope.reason}`);
    let tc, tcMethod;
    if (w.tc?.min != null) { tc = Math.max(TC_MIN_MINUTES, w.tc.min); tcMethod = "adoptado en el caso"; }
    else if (w.tc?.method) {
      if (!all[w.tc.method]) reject([`tc.method: "${w.tc.method}" not available — computed: ${Object.keys(all).join(", ")}`]);
      tc = all[w.tc.method].min; tcMethod = `${all[w.tc.method].label}, adoptada en el caso`;
      if (all[w.tc.method].scope.applies === false) flag("tc_out_of_scope", `el ingeniero adoptó ${all[w.tc.method].label} fuera de su alcance: ${all[w.tc.method].scope.reason}`);
    } else {
      const pool = Object.keys(inScope).length ? inScope : all;
      if (!Object.keys(inScope).length) flag("tc_none_in_scope", "ninguna fórmula de la Tabla 3.702.501.A cae en su alcance para esta cuenca: la sugerencia usa todas");
      tc = tcSuggested(pool); tcMethod = `mediana de las fórmulas de la Tabla 3.702.501.A aplicables a la cuenca (${Object.values(pool).map((x) => x.label).join(", ")}), sugerencia`;
      const out = Object.values(all).filter((x) => x.scope.applies === false);
      flag("tc_suggested", `Tc = ${tc.toFixed(0)} min es la mediana de ${Object.keys(pool).length} fórmulas aplicables (${Object.values(pool).map((x) => `${x.label} ${x.min.toFixed(0)}`).join(", ")})` +
        `${out.length ? `; quedan fuera ${out.map((x) => x.label).join(", ")}` : ""}: adopte una en inputs.design_flow.tc`);
    }
    const tcH = tc / 60;
    if (!Number.isFinite(tc)) reject(["tc: no formula of Tabla 3.702.501.A has its inputs (L, S, H, Hm, A, CN)"]);
    if (tc > 1440) reject([`Tc = ${tc.toFixed(0)} min exceeds 24 h, the range of the IDF`]);

    const A = basin.A;
    const methods = [];
    const notApplicable = [];
    if (w.regulation != null && !(isObj(w.regulation) && w.regulation.significant === false && w.regulation.justification))
      reject(['regulation: { "significant": false, "justification": "…" } — the engineer states that lakes or reservoirs in the basin do not alter the flood wave']);
    const regulated = { flagged: !!basin.flatReach, cleared: w.regulation?.significant === false, note: w.regulation?.justification };
    const scopeOf = (id) => methodScope(id, { A, lat: basin.lat, Ts, regulated });
    const skip = (id, name, sc) => notApplicable.push({ id, name, reasons: sc.reasons, source: sc.source });
    const qv = []; // citable values
    const used = { A_km2: A, tc_min: +tc.toFixed(2), CN: CN != null ? +CN.toFixed(1) : null, idfStation: rain.station, T: Ts, basin: basin.source };
    const base = (extra = []) => ["caudal peak de escorrentía directa, sin caudal base", "lluvia puntual de la IDF como lluvia media de la cuenca (sin reducción por área)", ...extra];
    const val = (id, label, value, unit, method, source, assumptions = base()) => ({ id, label, value, unit, method, source, inputs: used, assumptions });

    // --- Racional (3.702.5)
    const C10 = w.C10;
    const scRat = scopeOf("rational");
    if (!scRat.applies) skip("rational", "Racional", scRat);
    else if (A < 25 || C10 != null) {
      if (!(Number.isFinite(C10) && C10 > 0 && C10 <= 1)) {
        if (A < 25) reject(["C10: runoff coefficient for T = 10 (Tablas 3.702.503.A/B) is required for basins under 25 km²"]);
      } else {
        const vals = {};
        for (const T of Ts) {
          const { f, outside } = rationalFactor(T);
          if (outside) flag("C_outside_table", `T = ${T}: el MC (3.702.503) amplifica C solo para 25, 50 y 100 años; se usa ${f}`);
          const i = idf.rain(tc, T).mmh;
          vals[T] = { C: C10 * f, i, Q: (C10 * f * i * A) / 3.6 };
        }
        methods.push({ id: "rational", name: "Racional", source: `${MC_EDITION}, 3.702.5 (ec. 3.702.5.1)`, range: "A < 25 km²", role: A < 25 ? "governs" : "contrast", scope: scRat, tc_min: tc, values: vals });
      }
    }

    // --- Linsley synthetic UH (3.702.7, DGA 1995 §3.2.1)
    let zone = w.hydroZone, zoneNote = "dado en el caso";
    if (!zone) {
      zone = Number.isFinite(basin.lat) ? zoneFromLatitude(basin.lat) : null;
      zoneNote = "por la latitud del centroide (límites regionales aproximados)";
      if (zone) flag("zone_from_latitude", `zona ${zone} del hidrograma sintético (${ZONES[zone].regions}) asignada por la latitud ${basin.lat.toFixed(2)}°: confírmela en inputs.design_flow.hydroZone`);
    }
    if (zone && !ZONES[zone]) reject([`hydroZone: one of ${Object.keys(ZONES).join(", ")}`]);
    const scHu = scopeOf("hu_linsley");
    // DGA §2.3: the DGA methods were built with the California Tc; the synthetic UH storm uses it
    const tcHu = w.huTc === "adopted" || !all.california ? tc : all.california.min;
    const tcHuNote = tcHu === tc ? tcMethod : "California Culverts Practice, la fórmula que adoptó la DGA para sus métodos (DGA 1995 §2.3)";
    if (!scHu.applies) { skip("hu_linsley", "Hidrograma unitario sintético tipo Linsley", scHu); if (basin.flatReach && !regulated.cleared) flag("hu_regulated", "el hidrograma sintético no se calcula: la cuenca tiene un probable embalse, tranque o lago en el cauce (DGA §3.2.4)"); }
    else if (A >= 10 && A <= 4500) {
      if (CN == null) { /* flagged above */ }
      else if (!zone) flag("outside_method_region", "el hidrograma sintético de la DGA vale entre las regiones III y X; el centroide está fuera — no se calcula");
      else if (!(Number.isFinite(basin.Lg) && basin.Lg > 0)) flag("hu_missing_lg", "falta la longitud al centro de gravedad (Lg): no se calcula el hidrograma sintético");
      else {
        const vals = {};
        for (const T of Ts) {
          const P = idf.rain(tcHu, T).mm;
          const r = huPeak({ zone, A, tc_h: tcHu / 60, P, CN, basin: { L: basin.L, Lg: basin.Lg, S: basin.S } });
          if (r.shortStorm) flag("storm_shorter_than_tu", `Tc (${(tcHu / 60).toFixed(2)} h) es menor que la mitad del tiempo unitario tu (${r.tu.toFixed(2)} h)`);
          vals[T] = { P_tc: P, Pe: r.Pe, Q: r.Qp, tPeak_h: r.tPeak, tp_h: r.tp, tB_h: r.tB, qp: r.qp, N: r.N, tR_h: r.tR };
        }
        if (A < 80) flag("hu_small_basin", "las relaciones del hidrograma sintético se derivaron con cuencas de 80 a 4.500 km² (MC 3.702.7)");
        if (Ts.some((T) => T > 100)) flag("hu_beyond_dga_T", `T = ${Ts.filter((T) => T > 100).join(", ")} años supera los 100 años en que la DGA validó sus métodos (§1); el MC (3.702.7) no limita el T del hidrograma unitario`);
        methods.push({ id: "hu_linsley", name: "Hidrograma unitario sintético tipo Linsley", zone, zoneNote,
          source: `${MC_EDITION}, 3.702.7; DGA (1995) §3.2.1, ecs. ${ZONES[zone].eqs}, Tabla 3.43; pérdidas por curva número §3.2.3`,
          range: "25–4.500 km² (MC); 10–4.500 km² (DGA)", role: A >= 25 ? "governs" : "contrast", scope: scHu, tc_min: tcHu, tcNote: tcHuNote, values: vals });
      }
    }
    if (A > 4500 && !w.gauge) flag("basin_too_large", "cuenca mayor que 4.500 km²: el MC (3.702.7) pide subdividirla; ningún método gobierna");

    // --- DGA preliminary methods (3.702.6): contrast only
    let dgaAlpha = null;
    if (isObj(w.dga) && (w.dga.region || w.dga.zone)) {
      const coef = JSON.parse(readFileSync(join(koiDir(), "data", "coef_hidro.json"), "utf8"));
      const Q = await importKoi("js/koi/hidro/caudales.js");
      // daily rainfall of period T: CF(T)·P10D (pluviometric) or P24(T)/1,1 (pluviographic)
      const daily = Object.fromEntries([...new Set([10, ...Ts])].map((T) => [T,
        idf.pluviometric ? cfAt(rain.station, T).value * rain.p10d : idf.rain(1440, T).mm / 1.1]));
      if (!idf.pluviometric && (w.dga.region || w.dga.zone)) flag("daily_from_p24", "Verni-King y DGA-AC usan lluvia diaria; se estimó como P24/1,1 de la IDF pluviográfica");
      const src = "MC-V3 3.702.6 (solo estimación preliminar o contraste); DGA (1995) §3.1, coeficientes de koi-flow data/coef_hidro.json";
      const perT = (sc, f) => Object.fromEntries(Ts.map((T) => [T, sc.outT[T] ? { Q: null, outOfScope: sc.outT[T] } : f(T)]));
      if (w.dga.region) {
        const vk = Q.verniKing({ A, region: w.dga.region, pp24: daily }, coef, Ts);
        const sc = scopeOf("verni_king");
        if (vk.sinCoef) flag("dga_region_unknown", `dga.region "${w.dga.region}" sin coeficiente — use una de: ${vk.regiones.join(", ")}`);
        else if (!sc.applies) skip("verni_king", "Verni-King modificada", sc);
        else methods.push({ id: "verni_king", name: "Verni-King modificada", source: src, range: vk.rango, role: "contrast", scope: sc, values: perT(sc, (T) => ({ Q: vk.valores[T].Q, C: vk.valores[T].C, P_daily: daily[T] })) });
      }
      if (w.dga.zone) {
        const ac = Q.dgaAC({ A, pp24: daily, zona: w.dga.zone }, coef, Ts);
        if (!ac.sinZona) {
          dgaAlpha = { zona: ac.zona, alfa: ac.alfa };
          const sc = scopeOf("dga_ac");
          if (!sc.applies) skip("dga_ac", "DGA-AC", sc);
          else methods.push({ id: "dga_ac", name: "DGA-AC", zone: ac.zona, source: src, range: ac.rango, role: "contrast", scope: sc, values: perT(sc, (T) => ({ Q: ac.valores[T].Q, Q10_md: ac.Q10, alfa: ac.alfa })) });
        } else flag("dga_zone_unknown", `dga.zone "${w.dga.zone}" no existe — use una de: ${ac.zonas.join(", ")}`);
      }
    }

    // the zone of the synthetic UH only matters when the UH is computed
    if (!methods.some((m) => m.id === "hu_linsley")) { const k = flags.findIndex((f) => f.code === "zone_from_latitude"); if (k >= 0) flags.splice(k, 1); }

    // --- stream gauge (3.702.3): governs unless the engineer sets it as contrast
    if (w.gauge != null) {
      if (!isObj(w.gauge)) reject(["gauge: { atSite | area_km2, instantaneousFactor?, quantiles?, source? }"]);
      const gm = gaugeMethod({ caseData, casePath, g: w.gauge, Ts, A, flag, dgaAlpha });
      if (gm) {
        gm.scope = scopeOf("gauge");
        if (gm.role === "governs") for (const m of methods) m.role = "contrast";
        methods.push(gm);
      }
    }

    // --- values
    for (const [id, t] of Object.entries(all)) {
      qv.push(val(`tc_${id}`, `Tc ${t.label}`, t.min, "min", `${t.expr}${t.floored ? " (mínimo 10 min, MC 3.702.501)" : ""}`, `${MC_EDITION}, Tabla 3.702.501.A`, ["fórmula empírica: juzgar su factibilidad física (3.702.501)"]));
    }
    qv.push(val("tc", "Tiempo de concentración adoptado", tc, "min", tcMethod, `${MC_EDITION}, 3.702.501`, ["Tc ≥ 10 min (3.702.501)"]));
    if (CN != null) qv.push(val("CN", "Curva número", CN, "-", cnMethod, "DGA (1995) §3.2.3", ["condición de humedad implícita en la relación regional de la DGA"]));
    const gov = methods.find((m) => m.role === "governs");
    for (const m of methods) {
      const gaugeNotes = (T) => [m.station.daily ? `máximo medio diario × ${m.values[T].f_inst.toFixed(2)} (${m.station.factorNote})` : "cuantiles de crecidas instantáneas",
        ...(m.station.atSite ? [] : [`transposición por área: factor ${m.values[T].f_area.toFixed(3)}`]), "serie sin corrección por regulación ni extracciones"];
      for (const T of Ts.filter((t) => m.values[t].Q != null)) qv.push(val(`q_${m.id}_T${T}`, `Caudal ${m.name}, T = ${T} años`, m.values[T].Q, "m3/s",
        m.role === "governs" ? (m.id === "gauge" ? "método que gobierna: registro fluviométrico" : "método que gobierna según el área") : "contraste", m.source, m.id === "gauge" ? gaugeNotes(T) : base()));
    }
    if (gov) for (const T of Ts) qv.push(val(`q_design_T${T}`, `Caudal de diseño, T = ${T} años`, gov.values[T].Q, "m3/s", `${gov.name} (gobierna: ${gov.range})`, gov.source));
    else flag("no_governing_method", "ningún método gobierna para esta cuenca: no hay caudal de diseño");

    return {
      op: "design_flow",
      quality: flags.length ? "verify" : "ok",
      flags,
      values: qv,
      warnings: [...flags.map((f) => f.message), "el caudal adoptado lo decide el ingeniero en adopted.design_flow, con justificación"],
      governs: gov ? { method: gov.id, name: gov.name, reason: gov.id === "gauge" ? "hay registro fluviométrico: el análisis de frecuencia en el punto de interés es el método directo (3.702.3)" : `área ${A.toFixed(2)} km² en el rango ${gov.range}` } : null,
      basin: { ...basin, CN, zone },
      tc: { adopted: tc, method: tcMethod, formulas: all, note: TC_FORMULAS.scs.expr, hu: methods.some((m) => m.id === "hu_linsley") ? { min: tcHu, note: tcHuNote } : null },
      methods,
      scope: {
        tc: Object.fromEntries(Object.entries(all).map(([id, t]) => [id, t.scope])),
        methods: [...methods.map((m) => ({ id: m.id, name: m.name, applies: true, reasons: [], notes: m.scope?.notes ?? [], outT: m.scope?.outT ?? {}, source: m.scope?.source ?? m.source })),
          ...notApplicable.map((x) => ({ ...x, applies: false, notes: [], outT: {} }))],
      },
      T: { values: Ts, source: rain.tSource },
      externals: rain.externals,
    };
  },
};
