// Op `design_flow` (HIDRO-CONTRACT §4.6): design peak flow by the method the MC-V3 assigns
// to the basin area, with the others as contrast.
//   A < 25 km²            Racional (3.702.5): Q = C(T)·i(Tc,T)·A/3,6
//   25 ≤ A ≤ 4.500 km²    Hidrograma unitario sintético tipo Linsley (3.702.7; DGA 1995 §3.2)
//   A > 4.500 km²         subdividir: no method governs
//   Verni-King and DGA-AC (3.702.6) only as preliminary estimate / contrast, never governing; the
//   DGA's own rational formula (DGA 1995 §3.1.3) and the Gray-type synthetic UH (§3.2.2, which §3.2.4
//   recommends computing next to the Linsley type) are contrast too.
//   With a stream gauge (inputs.design_flow.gauge), the frequency analysis of its record (3.702.3),
//   converted to instantaneous peak and transposed by area to the site, governs: a record at
//   the point of interest is the direct method the MC calls essential for important works.
//   Several gauges of similar basins (inputs.design_flow.gauges) give a regional estimate
//   (koi-flow transponerRegional; MC 3.702.8 asks for a homogeneous region): contrast unless the
//   engineer says it governs.
// Pluvial area (DGA §2.1–2.2): the DGA methods, the area transposition and the synthetic UH use the
// part of the basin below the storm snow line (Tabla 2.1), with the morphometry of that pluvial
// basin, read from the hypsometry of the watershed run. The MC rational (3.702.5) uses the
// contributing area as it stands.
// The basin comes from a recorded watershed run adopted in the case (adopted.watershed.runId), or
// from inputs.design_flow.basin. The rainfall is the case's (inputs.rainfall, same as op rainfall).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun, defaultStore } from "../run-store.js";
import { siteRainfall } from "./rainfall.js";
import { tcAll, tcSuggested, TC_FORMULAS, TC_MIN_MINUTES } from "../mc/tc.js";
import { huPeak, cnDga, zoneFromLatitude, ZONES } from "../hydro/linsley.js";
import { grayPeak } from "../hydro/gray.js";
import { dgaRational, freqFactorObject, FREQ_FACTOR, REGIONS as DGA_REGIONS } from "../hydro/dga-rational.js";
import { snowLineDga, pluvialFromHypsometry } from "../hydro/snowline.js";
import { cfAt } from "../mc/idf.js";
import { importKoi, koiDir } from "../koi.js";
import { MC_EDITION } from "../mc/tables.js";
import { tcScope, methodScope, IDF_MAX_MIN } from "../mc/scope.js";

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
      zMin: v("z_min"), zMax: v("z_max"), zOutlet: v("z_outlet"),
      outlet: Number.isFinite(v("outlet_lon")) ? { lon: v("outlet_lon"), lat: v("outlet_lat") } : null,
      hypsometry: run.result.hypsometry ?? null,
      flatReach: (run.result.flags ?? []).find((f) => f.code === "channel_flat_reach")?.message ?? null,
    };
  }
  const b = w.basin;
  if (!isObj(b)) reject(["basin: adopt a watershed run in adopted.watershed { runId, justification } or give inputs.design_flow.basin { A_km2, L_km, Lg_km, S, H_m, Hm_m, lat }"]);
  const need = ["A_km2", "L_km", "S"];
  const miss = need.filter((k) => !(Number.isFinite(b[k]) && b[k] > 0));
  if (miss.length) reject(miss.map((k) => `basin.${k}: required, > 0`));
  if (b.pluvialArea_km2 != null && !(Number.isFinite(b.pluvialArea_km2) && b.pluvialArea_km2 > 0 && b.pluvialArea_km2 <= b.A_km2))
    reject(["basin.pluvialArea_km2: area below the snow line, 0 < Ap ≤ A_km2"]);
  return { source: { manual: true }, A: b.A_km2, L: b.L_km, Lg: b.Lg_km, S: b.S, H: b.H_m, Hm: b.Hm_m, lat: b.lat, slopeMean: b.slope_mean,
    zMax: b.z_max_m, pluvialArea: b.pluvialArea_km2, hypsometry: null, outlet: null, flatReach: null };
}

const r1 = (x) => x.toFixed(1).replace(".", ",");

/**
 * Pluvial basin (DGA 1995 §2.1–2.2): the part of the basin below the storm snow line of Tabla 2.1
 * (or inputs.design_flow.snowLine_m), with its own morphometry when the watershed run carries the
 * hypsometry. Without a way to cut the basin, the total area is used and flagged.
 */
async function pluvialBasin(basin, w, flag) {
  if (w.snowLine_m != null && !(Number.isFinite(w.snowLine_m) && w.snowLine_m > 0)) reject(["snowLine_m: elevation of the storm snow line, m a.s.l."]);
  const snow = w.snowLine_m != null ? { m: w.snowLine_m, method: "dada en el caso (inputs.design_flow.snowLine_m)", source: "caso" }
    : Number.isFinite(basin.lat) ? await snowLineDga(basin.lat) : { m: null, method: "sin latitud del centroide", source: "DGA (1995) Tabla 2.1" };
  const total = { A: basin.A, L: basin.L, Lg: basin.Lg, S: basin.S, H: basin.H, Hm: basin.Hm, slopeMean: basin.slopeMean, lat: basin.lat };
  const out = (A, how, geo = total, extra = {}) => ({ snowLine: snow.m != null ? snow : { ...snow, m: null }, A, total: basin.A, fraction: A / basin.A,
    reduced: A < basin.A, how, basin: { ...geo, A }, ...extra });
  const why = "los métodos de la DGA, la transposición por área y los hidrogramas sintéticos usan el área pluvial (DGA §2.2)";
  if (snow.between) flag("snow_line_block_boundary", snow.method);

  if (basin.pluvialArea != null) { // manual basin with the pluvial area given by the engineer
    if (basin.pluvialArea < basin.A) {
      flag("pluvial_area", `área pluvial ${r1(basin.pluvialArea)} km² de ${r1(basin.A)} km², dada en el caso: ${why}`);
      flag("pluvial_morphometry_total", "la cuenca se dio a mano: L, Lg, S y H son los de la cuenca total, y la DGA (§2.1) los pide para la cuenca pluvial");
    }
    return out(basin.pluvialArea, "dada en el caso (basin.pluvialArea_km2)");
  }
  if (snow.m == null) {
    flag("snow_line_unknown", `${snow.method}: sin línea de nieves no se separa el área pluvial y se usa el área total (la mayor, conservadora); dé inputs.design_flow.snowLine_m`);
    return out(basin.A, "área total: sin línea de nieves");
  }
  if (Number.isFinite(basin.zMax) && snow.m >= basin.zMax) return out(basin.A, `toda la cuenca bajo la línea de nieves (${r1(snow.m)} m ≥ cota máxima ${r1(basin.zMax)} m)`);
  const h = basin.hypsometry;
  if (!h) {
    flag("pluvial_area_unknown", `la línea de nieves (${r1(snow.m)} m, ${snow.method}) puede cortar la cuenca, pero ${basin.source.manual ? "la cuenca se dio a mano sin basin.pluvialArea_km2" : `la corrida de cuenca ${basin.source.runId} no trae la curva hipsométrica (vuelva a correr watershed)`}: se usa el área total (conservador)`);
    return out(basin.A, "área total: sin curva hipsométrica");
  }
  const p = await pluvialFromHypsometry(h, snow.m);
  if (p.below === "all") return out(basin.A, `toda la cuenca bajo la línea de nieves (${r1(snow.m)} m ≥ cota máxima ${r1(p.zTop)} m)`);
  if (p.below === "none") {
    flag("no_pluvial_area", `la línea de nieves (${r1(snow.m)} m, ${snow.method}) queda bajo la cota mínima de la cuenca: no hay área pluvial y no se calculan los métodos de lluvia`);
    return out(0, "sin área pluvial", total, { none: true });
  }
  const A = p.A * (basin.A / p.total); // the curve ends at the run's area
  const L = p.L, drop = p.drop;
  const geo = { L, Lg: p.Lg, S: L > 0 ? drop / (L * 1000) : null, H: snow.m - basin.zMin, Hm: p.zMean - basin.zOutlet, slopeMean: p.slopeMean, lat: basin.lat, drop };
  flag("pluvial_area", `área pluvial ${r1(A)} km² de ${r1(basin.A)} km² (${(100 * A / basin.A).toFixed(0)} %) bajo la línea de nieves de ${r1(snow.m)} m (${snow.method}): ${why}, con la morfometría de la cuenca pluvial (§2.1) de la curva hipsométrica`);
  return out(A, `curva hipsométrica de la corrida ${basin.source.runId}, interpolada entre las cotas ${p.levels.map(r1).join(" y ")} m`, geo);
}

// Exponents of the Verni-King formula Q ∝ P24^1,24 · A^0,88 (DGA 1995 §3.1), used to transpose
// a gauged flow by area (and optionally by daily rainfall) to an ungauged site.
const VK_EXP = { area: 0.88, rain: 1.24 };

/**
 * Stream-gauge method (MC-V3 3.702.3): quantiles of the gauge (an adopted streamflow run of mean
 * daily maxima, or published instantaneous quantiles), × instantaneous factor, × (A/Ac)^0,88.
 * Returns the method, or null when it cannot be computed (flagged).
 */
/** Quantiles of a streamflow run in the case's store (mean daily maxima), hash-checked. */
function streamflowRun(casePath, runId, Ts, errs, where) {
  let run;
  try { run = readRun(defaultStore(casePath), runId); } catch (e) { reject([`${where}: ${e.message}`]); }
  if (run.manifest.op !== "streamflow" || run.manifest.status !== "ok") reject([`${where} ${runId} is not a successful streamflow run`]);
  if (!run.intact) reject([`run ${runId}: its files no longer match the hashes of its manifest`]);
  const Qc = {};
  for (const T of Ts) {
    const q = run.result.values.find((v) => v.id === `qmd_T${T}`)?.value;
    if (q == null) errs.push(`run ${runId} has no qmd_T${T}: re-run streamflow with the T of the case`);
    Qc[T] = q;
  }
  return { Qc, daily: true, n: run.result.values.find((v) => v.id === "n_years")?.value ?? null, station: run.result.station,
    src: { runId, distribution: run.result.frequency?.distribution }, flags: run.result.flags ?? [] };
}

/** Quantiles given in the case: { quantiles: { T: m³/s }, source, daily?, years?, name? }. */
function givenQuantiles(g, Ts, errs, where) {
  const Qc = {};
  for (const T of Ts) {
    const q = g.quantiles[T];
    if (!(Number.isFinite(q) && q > 0)) errs.push(`${where}.quantiles["${T}"]: quantile of the gauge for T = ${T}, m³/s`);
    Qc[T] = q;
  }
  if (!g.source) errs.push(`${where}.source: where the quantiles come from (study, table, station series)`);
  return { Qc, daily: g.daily === true, n: Number.isFinite(g.years) ? g.years : null, station: { name: g.name ?? "estación de control" }, src: { manual: true, reference: g.source } };
}

const factorError = (where) => `${where}.instantaneousFactor: Q instantáneo / Q medio diario (1–5), o "dga_ac" para el α de la zona DGA-AC`;
const badFactor = (f) => f != null && f !== "dga_ac" && !(Number.isFinite(f) && f >= 1 && f <= 5);

/** Factor from mean daily to instantaneous peak; null when it cannot be set. */
function instFactor(daily, f, dgaAlpha) {
  if (!daily) return { fi: 1, note: "cuantiles de crecidas instantáneas" };
  if (f === "dga_ac") return dgaAlpha ? { fi: dgaAlpha.alfa, note: `α de la zona homogénea ${dgaAlpha.zona} (DGA 1995, Tabla 3.24)` } : null;
  if (Number.isFinite(f)) return { fi: f, note: "factor dado en el caso" };
  return null;
}

/**
 * Areas of the transposition by area. The Verni-King exponent applies to pluvial areas (DGA §3.1;
 * koi-flow transposicion.js): with the gauge's pluvial area given, Ap/Apc; when the site basin is
 * cut by the snow line and the gauge's pluvial area is not given, total areas on both sides.
 */
function transposeAreas(g, area) {
  if (Number.isFinite(g.pluvialArea_km2)) return { site: area.Ap, gauge: g.pluvialArea_km2, kind: "pluvial" };
  if (area.reduced) return { site: area.A, gauge: g.area_km2, kind: "total", mixed: true };
  return { site: area.A, gauge: g.area_km2, kind: "total" };
}

/**
 * Stream-gauge method (MC-V3 3.702.3): quantiles of the gauge (an adopted streamflow run of mean
 * daily maxima, or published instantaneous quantiles), × instantaneous factor, × (A/Ac)^0,88.
 * Returns the method, or null when it cannot be computed (flagged).
 */
function gaugeMethod({ caseData, casePath, g, Ts, area, flag, dgaAlpha }) {
  const errs = [];
  if (badFactor(g.instantaneousFactor)) errs.push(factorError("gauge"));
  if (!g.atSite && !(Number.isFinite(g.area_km2) && g.area_km2 > 0)) errs.push("gauge.area_km2: basin area at the gauge, km² (or atSite: true when the gauge is at the site)");
  if (g.pluvialArea_km2 != null && !(Number.isFinite(g.pluvialArea_km2) && g.pluvialArea_km2 > 0 && !(g.pluvialArea_km2 > g.area_km2)))
    errs.push("gauge.pluvialArea_km2: area of the gauge basin below the snow line, 0 < Apc ≤ area_km2");
  if (g.P24ratio != null && !(Number.isFinite(g.P24ratio) && g.P24ratio > 0)) errs.push("gauge.P24ratio: P24 of the site / P24 of the gauge basin");
  if (g.role != null && !["governs", "contrast"].includes(g.role)) errs.push('gauge.role: "governs" (default) or "contrast"');
  let q;
  const ad = caseData.adopted?.streamflow;
  if (ad?.runId) {
    q = streamflowRun(casePath, ad.runId, Ts, errs, "adopted.streamflow.runId");
    q.src.justification = ad.justification;
    for (const f of q.flags) flag(`gauge_${f.code}`, `estación ${q.station?.code ?? ""}: ${f.message}`);
  } else if (isObj(g.quantiles)) {
    q = givenQuantiles(g, Ts, errs, "gauge");
    if (!errs.length) flag("gauge_quantiles_given", `cuantiles de la estación ${q.station.name} dados en el caso (${g.source}), sin corrida streamflow que los respalde`);
  } else errs.push("gauge: adopt a streamflow run in adopted.streamflow { runId, justification } or give gauge.quantiles { T: m³/s } with gauge.source");
  if (errs.length) reject(errs);
  const { Qc, daily, n, station, src } = q;

  const fx = instFactor(daily, g.instantaneousFactor, dgaAlpha);
  if (!fx) {
    flag("gauge_no_factor", g.instantaneousFactor === "dga_ac" ? "la estación da caudales medios diarios y falta el factor a instantáneo: dga.zone no está para tomar el α de la DGA"
      : 'la estación da caudales medios diarios: dé gauge.instantaneousFactor (Q instantáneo / Q medio diario) o "dga_ac" para el α de la zona DGA-AC; no se calcula el método con estación');
    return null;
  }
  const { fi, note: fiNote } = fx;
  const ar = g.atSite ? null : transposeAreas(g, area);
  const ratio = g.atSite ? 1 : ar.site / ar.gauge;
  const exp = g.exponent ?? VK_EXP.area;
  const fA = g.atSite ? 1 : ratio ** exp;
  const fP = g.P24ratio != null ? g.P24ratio ** VK_EXP.rain : 1;
  if (ar?.mixed) flag("gauge_total_areas", `la línea de nieves corta la cuenca del sitio, pero falta gauge.pluvialArea_km2 (área pluvial de la estación): la transposición usa las áreas totales de ambas cuencas`);
  if (n != null && n < 20) flag("gauge_short_record", `la estación tiene ${n} años válidos: el MC (3.702.3) pide un mínimo deseable de 20`);
  if (!g.atSite && (ratio < 0.5 || ratio > 2)) flag("gauge_area_ratio", `la cuenca del sitio es ${ratio.toFixed(2)} veces la de la estación: transponer fuera de 0,5–2 veces el área es poco confiable`);
  if (g.atSite && Number.isFinite(g.area_km2) && Math.abs(g.area_km2 / area.A - 1) > 0.15) flag("gauge_area_mismatch", `atSite, pero el área de la estación (${g.area_km2} km²) difiere más de 15 % de la cuenca (${area.A.toFixed(1)} km²)`);
  const values = Object.fromEntries(Ts.map((T) => [T, { Q_gauge: Qc[T], f_inst: fi, f_area: fA, ...(fP !== 1 ? { f_rain: fP } : {}), Q: Qc[T] * fi * fA * fP }]));
  const label = station?.name ?? station?.code ?? "";
  return {
    id: "gauge", name: g.atSite ? `Análisis de frecuencia en la estación ${label}`.trim() : `Transposición desde la estación ${label}`.trim(),
    source: `${MC_EDITION}, 3.702.3 (análisis de frecuencia de la serie anual)${g.atSite ? "" : `; transposición por área ${ar.kind === "pluvial" ? "pluvial (Ap/Apc)" : "(A/Ac)"}^${exp}${fP !== 1 ? ` y lluvia (P/Pc)^${VK_EXP.rain}` : ""}, exponentes de la fórmula de Verni-King (DGA 1995 §3.1)`}`,
    range: "con registro fluviométrico", role: g.role ?? "governs", area: g.atSite ? "total" : ar.kind, A_km2: g.atSite ? area.A : ar.site,
    station: { ...station, area_km2: g.atSite ? area.A : g.area_km2, ...(ar?.kind === "pluvial" ? { pluvialArea_km2: ar.gauge } : {}), atSite: !!g.atSite, years: n, daily, factorNote: fiNote, ...src },
    values,
  };
}

const WEIGHTING = { distance: "distancia", area: "area", equal: "igual" };
const WEIGHT_NOTE = { distance: "inverso de la distancia de cada estación al sitio (mínimo 1 km)", area: "similitud de área, 1/|ln(A/Ac)|", equal: "pesos iguales" };

/**
 * Regional estimate from several gauges of similar basins ("cuenca similar (regional)" of
 * koi-flow js/koi/hidro/transposicion.js transponerRegional): each donor's instantaneous quantiles
 * transposed by area with the Verni-King exponent, combined with weights. MC-V3 3.702.8: a
 * regional analysis needs a homogeneous region (test of 3.702.801) — the engine does not check it.
 */
async function regionalMethod({ casePath, rg, Ts, area, site, flag, dgaAlpha }) {
  const errs = [];
  const st = rg.stations;
  if (!Array.isArray(st) || st.length < 2) reject(["gauges.stations: two or more gauges of similar basins (with one gauge use inputs.design_flow.gauge)"]);
  const weighting = rg.weighting ?? (site && st.every((d) => (Number.isFinite(d.lon) && Number.isFinite(d.lat)) || d.runId) ? "distance" : "area");
  if (!WEIGHTING[weighting]) errs.push('gauges.weighting: "distance" (default with coordinates), "area" or "equal"');
  if (rg.role != null && !["governs", "contrast"].includes(rg.role)) errs.push('gauges.role: "contrast" (default) or "governs"');
  if (rg.homogeneity != null && !(typeof rg.homogeneity === "string" && rg.homogeneity.trim())) errs.push("gauges.homogeneity: how the engineer checked that the gauges and the site form a homogeneous region (MC 3.702.801)");
  const donors = [], dropped = [];
  st.forEach((d, i) => {
    const where = `gauges.stations[${i}]`;
    if (!isObj(d)) { errs.push(`${where}: { runId | quantiles + source, area_km2, lon, lat, instantaneousFactor? }`); return; }
    if (!(Number.isFinite(d.area_km2) && d.area_km2 > 0)) errs.push(`${where}.area_km2: basin area at the gauge, km²`);
    if (d.pluvialArea_km2 != null && !(Number.isFinite(d.pluvialArea_km2) && d.pluvialArea_km2 > 0 && !(d.pluvialArea_km2 > d.area_km2))) errs.push(`${where}.pluvialArea_km2: 0 < Apc ≤ area_km2`);
    if (badFactor(d.instantaneousFactor)) errs.push(factorError(where));
    let q;
    if (d.runId) {
      q = streamflowRun(casePath, d.runId, Ts, errs, `${where}.runId`);
      for (const f of q.flags) flag(`regional_${f.code}`, `estación ${q.station?.code ?? i}: ${f.message}`);
    } else if (isObj(d.quantiles)) q = givenQuantiles(d, Ts, errs, where);
    else { errs.push(`${where}: give runId (a streamflow run in the case's store) or quantiles { T: m³/s } with source`); return; }
    const lon = Number.isFinite(d.lon) ? d.lon : q.station?.lon, lat = Number.isFinite(d.lat) ? d.lat : q.station?.lat;
    donors.push({ d, q, lon, lat, i });
  });
  if (weighting === "distance") {
    if (!site) errs.push("gauges.weighting \"distance\": the site needs coordinates (case site or the adopted watershed outlet)");
    for (const x of donors) if (!(Number.isFinite(x.lon) && Number.isFinite(x.lat))) errs.push(`gauges.stations[${x.i}]: lon and lat of the gauge, for the weighting by distance`);
  }
  if (errs.length) reject(errs);

  const used = [];
  for (const x of donors) {
    const fx = instFactor(x.q.daily, x.d.instantaneousFactor, dgaAlpha);
    const name = x.q.station?.name ?? x.d.name ?? `estación ${x.i}`;
    if (!fx) { dropped.push(`${name}: caudales medios diarios sin factor a instantáneo`); continue; }
    const ar = transposeAreas(x.d, area);
    used.push({ ...x, name, fx, ar, Qinst: Object.fromEntries(Ts.map((T) => [T, x.q.Qc[T] * fx.fi])) });
  }
  if (dropped.length) flag("regional_no_factor", `quedan fuera de la estimación regional: ${dropped.join("; ")} (dé instantaneousFactor o "dga_ac")`);
  if (used.length < 2) { flag("regional_too_few", "menos de dos estaciones con caudal instantáneo: no se calcula la estimación regional"); return null; }
  // the areas of the transposition must be of one kind on all donors: pluvial only if all give it
  const kind = used.every((u) => u.ar.kind === "pluvial") ? "pluvial" : "total";
  if (kind === "total" && area.reduced) flag("regional_total_areas", "la línea de nieves corta la cuenca del sitio, pero no todas las estaciones traen pluvialArea_km2: la estimación regional transpone con áreas totales");
  const Asite = kind === "pluvial" ? area.Ap : area.A;
  const { transponerRegional } = await importKoi("js/koi/hidro/transposicion.js");
  const rr = transponerRegional(used.map((u) => ({ nombre: u.name, area_km2: kind === "pluvial" ? u.d.pluvialArea_km2 : u.d.area_km2, lon: u.lon, lat: u.lat, Qc: u.Qinst })),
    { Apx: Asite, lon: site?.lon, lat: site?.lat }, { T: Ts, pesos: WEIGHTING[weighting] });
  const short = used.filter((u) => u.q.n != null && u.q.n < 20).map((u) => `${u.name} (${u.q.n} años)`);
  if (short.length) flag("regional_short_record", `estaciones con menos de 20 años válidos (mínimo deseable, MC 3.702.3): ${short.join(", ")}`);
  const far = used.filter((u) => { const r = Asite / (kind === "pluvial" ? u.d.pluvialArea_km2 : u.d.area_km2); return r < 0.5 || r > 2; }).map((u) => u.name);
  if (far.length) flag("regional_area_ratio", `la cuenca del sitio está fuera de 0,5–2 veces el área de: ${far.join(", ")} (transposición poco confiable)`);
  if (!rg.homogeneity) flag("regional_homogeneity", "el análisis regional exige una región homogénea (MC 3.702.8; dócima de 3.702.801 con la Tabla 3.702.801.A): el motor no la verifica; el ingeniero la comprueba y la declara en gauges.homogeneity");
  const stations = used.map((u, k) => ({ name: u.name, code: u.q.station?.code, lon: u.lon, lat: u.lat, area_km2: u.d.area_km2, ...(kind === "pluvial" ? { pluvialArea_km2: u.d.pluvialArea_km2 } : {}),
    years: u.q.n, daily: u.q.daily, f_inst: u.fx.fi, factorNote: u.fx.note, weight: rr.donantes[k].peso, ...u.q.src,
    f_area: (Asite / (kind === "pluvial" ? u.d.pluvialArea_km2 : u.d.area_km2)) ** VK_EXP.area,
    Q: Object.fromEntries(Ts.map((T) => [T, u.Qinst[T] * (Asite / (kind === "pluvial" ? u.d.pluvialArea_km2 : u.d.area_km2)) ** VK_EXP.area])) }));
  return {
    id: "regional", name: `Transposición regional desde ${used.length} estaciones (cuenca similar)`,
    source: `${MC_EDITION}, 3.702.8 (análisis regional en una región homogénea); transposición por área ${kind === "pluvial" ? "pluvial " : ""}(A/Ac)^${VK_EXP.area} de cada estación, exponente de Verni-King (DGA 1995 §3.1), ponderada por ${WEIGHT_NOTE[weighting]} (koi-flow js/koi/hidro/transposicion.js, transponerRegional)`,
    range: "con registros fluviométricos de cuencas similares", role: rg.role ?? "contrast", area: kind, A_km2: Asite, weighting, homogeneity: rg.homogeneity ?? null,
    stations, values: Object.fromEntries(Ts.map((T) => [T, { Q: rr.Qx[T] }])),
  };
}

export default {
  name: "design_flow",
  summary: "Caudal de diseño según el MC-V3: estación fluviométrica si la hay, Racional (A < 25 km²) o hidrograma unitario sintético Linsley (25–4.500 km²); como contraste el hidrograma tipo Gray, Verni-King, DGA-AC, la racional de la DGA y la transposición regional desde varias estaciones; área pluvial bajo la línea de nieves (DGA 1995 §2.2); cada método y fórmula de Tc solo dentro de su alcance (MC-V3 y DGA 1995).",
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
    if (!Number.isFinite(tc)) reject(["tc: no formula of Tabla 3.702.501.A has its inputs (L, S, H, Hm, A, CN)"]);
    // beyond 24 h the IDF has no rain: the methods that read it at Tc fall out of scope (a gauge may still govern)
    if (tc > IDF_MAX_MIN) flag("tc_beyond_idf", `Tc = ${tc.toFixed(0)} min supera las 24 h de la curva IDF (3.702.4): los métodos que leen la lluvia de duración Tc no se calculan con ese Tc`);

    const A = basin.A;
    // --- pluvial basin (DGA §2.1–2.2)
    const pl = await pluvialBasin(basin, w, flag);
    const Ap = pl.A, pb = pl.basin;
    const area = { A, Ap, reduced: pl.reduced };
    const methods = [];
    const notApplicable = [];
    if (w.regulation != null && !(isObj(w.regulation) && w.regulation.significant === false && w.regulation.justification))
      reject(['regulation: { "significant": false, "justification": "…" } — the engineer states that lakes or reservoirs in the basin do not alter the flood wave']);
    const regulated = { flagged: !!basin.flatReach, cleared: w.regulation?.significant === false, note: w.regulation?.justification };
    // the MC rules (3.702.5, 3.702.7) read the basin area; the DGA methods its pluvial area
    const scopeOf = (id, Aof = Ap, tcStorm) => methodScope(id, { A: Aof, lat: basin.lat, Ts, regulated, landUse: w.landUse, tcStorm });
    const skip = (id, name, sc) => notApplicable.push({ id, name, reasons: sc.reasons, source: sc.source });
    const qv = []; // citable values
    const used = { A_km2: A, ...(pl.reduced ? { A_pluvial_km2: +Ap.toFixed(3) } : {}), tc_min: +tc.toFixed(2), CN: CN != null ? +CN.toFixed(1) : null, idfStation: rain.station, T: Ts, basin: basin.source };
    const areaNote = (m) => m.area === "pluvial" ? `área pluvial ${Ap.toFixed(2)} km² bajo la línea de nieves${pl.snowLine.m != null ? ` de ${pl.snowLine.m.toFixed(0)} m` : ""} (DGA §2.2)` : `área aportante total ${A.toFixed(2)} km²`;
    const base = (extra = []) => ["caudal peak de escorrentía directa, sin caudal base", "lluvia puntual de la IDF como lluvia media de la cuenca, sin reducción areal: el MC-V3 (3.702) y la DGA (1995) no la prescriben y los métodos DGA están calibrados con lluvia puntual", ...extra];
    const val = (id, label, value, unit, method, source, assumptions = base()) => ({ id, label, value, unit, method, source, inputs: used, assumptions });
    const rainMethods = !pl.none;

    // --- Racional (3.702.5): A = «área aportante» (ec. 3.702.5.1), the basin as delineated
    const C10 = w.C10;
    const scRat = scopeOf("rational", A, tc);
    if (pl.reduced && scRat.applies) scRat.notes.push(`usa el área aportante de la cuenca, ${A.toFixed(2)} km² (3.702.5); los procedimientos del MC estiman crecidas de lluvia y no tratan cuencas cubiertas de nieve (3.702.1): el área pluvial (${Ap.toFixed(2)} km²) la usan los métodos de la DGA`);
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
        methods.push({ id: "rational", name: "Racional", source: `${MC_EDITION}, 3.702.5 (ec. 3.702.5.1)`, range: "A < 25 km²", role: A < 25 ? "governs" : "contrast", area: "total", A_km2: A, scope: scRat, tc_min: tc, values: vals });
      }
    }

    // --- Tc of the DGA methods: California (§2.3) on the pluvial basin
    const allP = pl.reduced ? tcAll({ L: pb.L, S: pb.S, A: Ap, H: pb.H, Hm: pb.Hm, CN: CN ?? undefined }) : all;
    const tcHu = w.huTc === "adopted" || !allP.california ? tc : allP.california.min;
    const tcHuNote = tcHu === tc && (w.huTc === "adopted" || !allP.california) ? `${tcMethod}${pl.reduced ? " (Tc de la cuenca total)" : ""}`
      : `California Culverts Practice, la fórmula que adoptó la DGA para sus métodos (DGA 1995 §2.3)${pl.reduced ? `, sobre la cuenca pluvial (L = ${pb.L.toFixed(2)} km, H = ${pb.H.toFixed(0)} m)` : ""}`;

    // --- Linsley synthetic UH (3.702.7, DGA 1995 §3.2.1), on the pluvial basin
    let zone = w.hydroZone, zoneNote = "dado en el caso";
    if (!zone) {
      zone = Number.isFinite(basin.lat) ? zoneFromLatitude(basin.lat) : null;
      zoneNote = "por la latitud del centroide (límites regionales aproximados)";
      if (zone) flag("zone_from_latitude", `zona ${zone} del hidrograma sintético (${ZONES[zone].regions}) asignada por la latitud ${basin.lat.toFixed(2)}°: confírmela en inputs.design_flow.hydroZone`);
    }
    if (zone && !ZONES[zone]) reject([`hydroZone: one of ${Object.keys(ZONES).join(", ")}`]);
    const scHu = scopeOf("hu_linsley", Ap, tcHu);
    const huRole = A >= 25 ? "governs" : "contrast"; // MC 3.702.7: unit hydrographs for basins of 25–4.500 km²
    if (!scHu.applies) { skip("hu_linsley", "Hidrograma unitario sintético tipo Linsley", scHu); if (basin.flatReach && !regulated.cleared) flag("hu_regulated", "el hidrograma sintético no se calcula: la cuenca tiene un probable embalse, tranque o lago en el cauce (DGA §3.2.4)"); }
    else if (rainMethods) {
      if (CN == null) { /* flagged above */ }
      else if (!zone) flag("outside_method_region", "el hidrograma sintético de la DGA vale entre las regiones III y X; el centroide está fuera — no se calcula");
      else if (!(Number.isFinite(pb.Lg) && pb.Lg > 0)) flag("hu_missing_lg", "falta la longitud al centro de gravedad (Lg): no se calcula el hidrograma sintético");
      else {
        // DGA (1995) §2.1 and §3.2.1: S of the synthetic UH relations is the mean slope of the BASIN
        const huS = Number.isFinite(pb.slopeMean) && pb.slopeMean > 0 ? pb.slopeMean : pb.S;
        if (huS === pb.S) flag("linsley_channel_slope", "falta la pendiente media de la cuenca (DGA §2.1): el hidrograma Linsley usa la pendiente del cauce (dé basin.slope_mean)");
        const vals = {};
        for (const T of Ts) {
          const P = idf.rain(tcHu, T).mm;
          const r = huPeak({ zone, A: Ap, tc_h: tcHu / 60, P, CN, basin: { L: pb.L, Lg: pb.Lg, S: huS } });
          if (r.shortStorm) flag("storm_shorter_than_tu", `Tc (${(tcHu / 60).toFixed(2)} h) es menor que la mitad del tiempo unitario tu (${r.tu.toFixed(2)} h)`);
          vals[T] = { P_tc: P, Pe: r.Pe, Q: r.Qp, tPeak_h: r.tPeak, tp_h: r.tp, tB_h: r.tB, qp: r.qp, N: r.N, tR_h: r.tR };
        }
        if (Ap < 80) flag("hu_small_basin", "las relaciones del hidrograma sintético se derivaron con cuencas de 80 a 4.500 km² (MC 3.702.7)");
        if (Ts.some((T) => T > 100)) flag("hu_beyond_dga_T", `T = ${Ts.filter((T) => T > 100).join(", ")} años supera los 100 años en que la DGA validó sus métodos (§1); el MC (3.702.7) no limita el T del hidrograma unitario`);
        methods.push({ id: "hu_linsley", name: "Hidrograma unitario sintético tipo Linsley", zone, zoneNote,
          source: `${MC_EDITION}, 3.702.7; DGA (1995) §3.2.1, ecs. ${ZONES[zone].eqs}, Tabla 3.43; pérdidas por curva número §3.2.3`,
          range: "25–4.500 km² (MC); 10–4.500 km² de área pluvial (DGA)", role: huRole, area: "pluvial", A_km2: Ap, scope: scHu, tc_min: tcHu, tcNote: tcHuNote, values: vals });
      }
    }

    // --- Gray synthetic UH (DGA 1995 §3.2.2): contrast of the Linsley type (§3.2.4), same scope
    const scGray = scopeOf("hu_gray", Ap, tcHu);
    if (!scGray.applies) skip("hu_gray", "Hidrograma unitario sintético tipo Gray", scGray);
    else if (rainMethods && CN != null) {
      if (!(Number.isFinite(pb.slopeMean) && pb.slopeMean > 0)) flag("gray_missing_slope", "el hidrograma tipo Gray usa la pendiente media de la cuenca (DGA §3.2.2, ec. 3.16) y falta: no se calcula (dé basin.slope_mean)");
      else {
        const vals = {};
        let undefinedParams = null;
        for (const T of Ts) {
          const P = idf.rain(tcHu, T).mm;
          const r = grayPeak({ A: Ap, tc_h: tcHu / 60, P, CN, L: pb.L, S: pb.slopeMean });
          if (!r.defined) { undefinedParams = r; break; }
          if (r.shortStorm) flag("storm_shorter_than_tu", `Tc (${(tcHu / 60).toFixed(2)} h) es menor que la mitad del tiempo unitario tu (${r.tu.toFixed(2)} h)`);
          vals[T] = { P_tc: P, Pe: r.Pe, Q: r.Qp, tPeak_h: r.tPeak, tp_h: r.tp, tp_over_gamma_min: r.tpOverGamma, gamma: r.gamma, N: r.N, tR_h: r.tR };
        }
        if (undefinedParams) flag("gray_undefined", `hidrograma tipo Gray sin solución: 0,34·(L/√S)^0,155 = ${(0.34 * undefinedParams.X).toFixed(2)} ≥ 1 (ecs. 3.17–3.18, L = ${pb.L.toFixed(1)} km, S = ${pb.slopeMean.toFixed(3)}); no se calcula`);
        else {
          if (vals[Ts[0]].gamma > 10) flag("gray_gamma_beyond_table", `γ = ${vals[Ts[0]].gamma.toFixed(1)}: la Tabla 3.44 llega a γ = 10; se usa la ec. 3.19`);
          methods.push({ id: "hu_gray", name: "Hidrograma unitario sintético tipo Gray",
            source: "DGA (1995) §3.2.2, ecs. 3.15–3.22 (forma gamma, Tabla 3.44); pérdidas por curva número §3.2.3; contraste del tipo Linsley según §3.2.4",
            range: "10–4.500 km² de área pluvial (DGA)", role: "contrast", area: "pluvial", A_km2: Ap, scope: scGray, tc_min: tcHu, tcNote: tcHuNote, slopeNote: "pendiente media de la cuenca pluvial (S de la ec. 3.16)", values: vals });
        }
      }
    }
    if (A > 4500 && !w.gauge && !(w.gauges?.role === "governs")) flag("basin_too_large", "cuenca mayor que 4.500 km²: el MC (3.702.7) pide subdividirla; ningún método gobierna");

    // --- DGA methods (3.702.6; DGA §3.1): contrast only, on the pluvial area
    let dgaAlpha = null;
    if (isObj(w.dga) && (w.dga.region || w.dga.zone)) {
      const coef = JSON.parse(readFileSync(join(koiDir(), "data", "coef_hidro.json"), "utf8"));
      const Q = await importKoi("js/koi/hidro/caudales.js");
      // daily rainfall of period T: CF(T)·P10D (pluviometric) or P24(T)/1,1 (pluviographic)
      const daily = Object.fromEntries([...new Set([10, ...Ts])].map((T) => [T,
        idf.pluviometric ? cfAt(rain.station, T).value * rain.p10d : idf.rain(1440, T).mm / 1.1]));
      const src = "MC-V3 3.702.6 (solo estimación preliminar o contraste); DGA (1995) §3.1, coeficientes de koi-flow data/coef_hidro.json";
      const perT = (sc, f) => Object.fromEntries(Ts.map((T) => [T, sc.outT[T] ? { Q: null, outOfScope: sc.outT[T] } : f(T)]));
      if (w.dga.region && rainMethods) {
        // Tabla 3.26 depends on the region; koi-flow's coef_hidro.json carries only the III column
        const regional = FREQ_FACTOR[w.dga.region] ? { ...coef, racional: { ...coef.racional, factor_frecuencia_C: freqFactorObject(w.dga.region) } } : coef;
        const vk = Q.verniKing({ A: Ap, region: w.dga.region, pp24: daily }, regional, Ts);
        const sc = scopeOf("verni_king");
        if (vk.sinCoef) flag("dga_region_unknown", `dga.region "${w.dga.region}" sin coeficiente — use una de: ${vk.regiones.join(", ")}`);
        else if (!sc.applies) skip("verni_king", "Verni-King modificada", sc);
        else methods.push({ id: "verni_king", name: "Verni-King modificada", source: `${src}; C(T)/C(T=10) de la Tabla 3.26 por región`, range: vk.rango, role: "contrast", area: "pluvial", A_km2: Ap, scope: sc,
          values: perT(sc, (T) => ({ Q: vk.valores[T].Q, C: vk.valores[T].C, P_daily: daily[T] })) });
        // DGA rational formula (§3.1.3): C(T=10) of Tabla 3.27 × Tabla 3.26, i(Tc of the pluvial basin)
        const scR = scopeOf("dga_rational", Ap, tcHu);
        if (!DGA_REGIONS.includes(w.dga.region)) { /* flagged as dga_region_unknown */ }
        else if (!scR.applies) skip("dga_rational", "Fórmula racional de la DGA", scR);
        else methods.push({ id: "dga_rational", name: "Fórmula racional de la DGA", source: "MC-V3 3.702.6 (solo contraste); DGA (1995) §3.1.3, ec. 3.5, C(T=10) de la Tabla 3.27 y C(T)/C(T=10) de la Tabla 3.26",
          range: "20–10.000 km² de área pluvial, regiones III a IX", role: "contrast", area: "pluvial", A_km2: Ap, scope: scR, tc_min: tcHu, tcNote: tcHuNote,
          values: perT(scR, (T) => { const i = idf.rain(tcHu, T).mmh; const r = dgaRational({ A: Ap, region: w.dga.region, i, T }); return { C10: r.C10, fT: r.fT, C: r.C, i, Q: r.Q }; }) });
      }
      if (w.dga.zone) {
        const ac = Q.dgaAC({ A: Ap, pp24: daily, zona: w.dga.zone }, coef, Ts);
        if (!ac.sinZona) {
          dgaAlpha = { zona: ac.zona, alfa: ac.alfa };
          const sc = scopeOf("dga_ac");
          if (!rainMethods) { /* no pluvial area: only α is used, by the gauges */ }
          else if (!sc.applies) skip("dga_ac", "DGA-AC", sc);
          else methods.push({ id: "dga_ac", name: "DGA-AC", zone: ac.zona, source: src, range: ac.rango, role: "contrast", area: "pluvial", A_km2: Ap, scope: sc, values: perT(sc, (T) => ({ Q: ac.valores[T].Q, Q10_md: ac.Q10, alfa: ac.alfa })) });
        } else flag("dga_zone_unknown", `dga.zone "${w.dga.zone}" no existe — use una de: ${ac.zonas.join(", ")}`);
      }
      // only when a daily-rain method was computed: dga.zone may be there just for the α of a gauge
      if (!idf.pluviometric && methods.some((m) => m.id === "verni_king" || m.id === "dga_ac"))
        flag("daily_from_p24", "Verni-King y DGA-AC usan lluvia diaria; se estimó como P24/1,1 de la IDF pluviográfica");
    }

    // the zone of the synthetic UH only matters when the UH is computed
    if (!methods.some((m) => m.id === "hu_linsley")) { const k = flags.findIndex((f) => f.code === "zone_from_latitude"); if (k >= 0) flags.splice(k, 1); }

    // --- stream gauge (3.702.3): governs unless the engineer sets it as contrast
    if (w.gauges != null && !isObj(w.gauges)) reject(["gauges: { stations: [ … ], weighting?, role?, homogeneity? }"]);
    if (w.gauge != null) {
      if (!isObj(w.gauge)) reject(["gauge: { atSite | area_km2, instantaneousFactor?, quantiles?, source? }"]);
      if (w.gauges?.role === "governs" && (w.gauge.role ?? "governs") === "governs") reject(['gauge.role and gauges.role: only one gauged method governs — set gauge.role "contrast" or leave gauges as contrast']);
      const gm = gaugeMethod({ caseData, casePath, g: w.gauge, Ts, area, flag, dgaAlpha });
      if (gm) {
        gm.scope = scopeOf("gauge");
        if (gm.role === "governs") for (const m of methods) m.role = "contrast";
        methods.push(gm);
      }
    }
    // --- several gauges of similar basins (koi-flow transponerRegional; MC 3.702.8): contrast unless stated
    if (w.gauges != null) {
      const site = caseData.site && Number.isFinite(caseData.site.lon) ? { lon: caseData.site.lon, lat: caseData.site.lat } : basin.outlet;
      const rm = await regionalMethod({ casePath, rg: w.gauges, Ts, area, site, flag, dgaAlpha });
      if (rm) {
        rm.scope = methodScope("regional", { A, Ts, homogeneity: w.gauges.homogeneity });
        if (rm.role === "governs") for (const m of methods) m.role = "contrast";
        methods.push(rm);
      }
    }

    // --- values
    for (const [id, t] of Object.entries(all)) {
      qv.push(val(`tc_${id}`, `Tc ${t.label}`, t.min, "min", `${t.expr}${t.floored ? " (mínimo 10 min, MC 3.702.501)" : ""}`, `${MC_EDITION}, Tabla 3.702.501.A`, ["fórmula empírica: juzgar su factibilidad física (3.702.501)"]));
    }
    qv.push(val("tc", "Tiempo de concentración adoptado", tc, "min", tcMethod, `${MC_EDITION}, 3.702.501`, ["Tc ≥ 10 min (3.702.501)"]));
    if (pl.reduced && allP.california) qv.push(val("tc_dga", "Tc de la cuenca pluvial (métodos DGA)", tcHu, "min", tcHuNote, "DGA (1995) §2.3", ["fórmula empírica: juzgar su factibilidad física (3.702.501)"]));
    if (CN != null) qv.push(val("CN", "Curva número", CN, "-", cnMethod, "DGA (1995) §3.2.3", ["condición de humedad implícita en la relación regional de la DGA"]));
    if (pl.snowLine.m != null) qv.push(val("snow_line", "Línea de nieves (crecidas pluviales)", pl.snowLine.m, "m", pl.snowLine.method, pl.snowLine.source === "caso" ? "dato del caso" : pl.snowLine.source,
      ["cota promedio de la interfase lluvia-nieve durante tormentas; la Tabla 2.1 es referencia para áreas promedio en cuencas sin control fluviométrico"]));
    qv.push(val("area_pluvial", "Área pluvial aportante", Ap, "km2", pl.how, "DGA (1995) §2.2 y Tabla 2.1", ["área bajo la línea de nieves de las tormentas; sobre ella la precipitación es nival y no aporta al peak pluvial"]));
    const gov = methods.find((m) => m.role === "governs");
    const gaugeNotes = (m, T) => [m.station.daily ? `máximo medio diario × ${m.values[T].f_inst.toFixed(2)} (${m.station.factorNote})` : "cuantiles de crecidas instantáneas",
      ...(m.station.atSite ? [] : [`transposición por área: factor ${m.values[T].f_area.toFixed(3)}`]), "serie sin corrección por regulación ni extracciones"];
    const regionalNotes = (m) => [`${m.stations.length} estaciones, ponderadas por ${WEIGHT_NOTE[m.weighting]}`, `transposición por área ${m.area === "pluvial" ? "pluvial" : "total"} con exponente ${VK_EXP.area}`,
      m.homogeneity ? `región homogénea según el ingeniero: ${m.homogeneity}` : "homogeneidad regional no verificada (MC 3.702.801)", "series sin corrección por regulación ni extracciones"];
    const govText = (m) => m.id === "gauge" ? "método que gobierna: registro fluviométrico" : m.id === "regional" ? "método que gobierna: registros fluviométricos de cuencas similares, adoptado por el ingeniero" : "método que gobierna según el área";
    for (const m of methods) {
      for (const T of Ts.filter((t) => m.values[t].Q != null)) qv.push(val(`q_${m.id}_T${T}`, `Caudal ${m.name}, T = ${T} años`, m.values[T].Q, "m3/s",
        m.role === "governs" ? govText(m) : "contraste", m.source, m.id === "gauge" ? gaugeNotes(m, T) : m.id === "regional" ? regionalNotes(m) : base([areaNote(m)])));
    }
    if (gov) for (const T of Ts) qv.push(val(`q_design_T${T}`, `Caudal de diseño, T = ${T} años`, gov.values[T].Q, "m3/s", `${gov.name} (gobierna: ${gov.range})`, gov.source));
    else flag("no_governing_method", "ningún método gobierna para esta cuenca: no hay caudal de diseño");

    const reason = !gov ? null : gov.id === "gauge" ? "hay registro fluviométrico: el análisis de frecuencia en el punto de interés es el método directo (3.702.3)"
      : gov.id === "regional" ? "el ingeniero adoptó la estimación regional con estaciones de cuencas similares (3.702.8; gauges.role)" : `área ${A.toFixed(2)} km² en el rango ${gov.range}`;
    return {
      op: "design_flow",
      quality: flags.length ? "verify" : "ok",
      flags,
      values: qv,
      warnings: [...flags.map((f) => f.message), "el caudal adoptado lo decide el ingeniero en adopted.design_flow, con justificación"],
      governs: gov ? { method: gov.id, name: gov.name, reason } : null,
      basin: { ...basin, hypsometry: undefined, CN, zone },
      pluvial: { snowLine: pl.snowLine, A_km2: Ap, A_total_km2: A, fraction: pl.fraction, reduced: pl.reduced, how: pl.how,
        basin: pl.reduced ? pb : null, source: "DGA (1995) §2.1, §2.2 y Tabla 2.1",
        areaByMethod: Object.fromEntries(methods.map((m) => [m.id, { area: m.area, A_km2: m.A_km2 }])) },
      tc: { adopted: tc, method: tcMethod, formulas: all, note: TC_FORMULAS.scs.expr,
        hu: methods.some((m) => m.id === "hu_linsley" || m.id === "hu_gray") ? { min: tcHu, note: tcHuNote } : null,
        ...(pl.reduced ? { pluvialFormulas: allP } : {}) },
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
