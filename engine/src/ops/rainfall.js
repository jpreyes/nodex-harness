// Op `rainfall` (HIDRO-CONTRACT §4.3): design rainfall and IDF for the case's return
// periods, from the MC-V3 3.702.4 tables (pluviographic) or from a pluviometric P10D —
// given, downloaded for a DGA station, or from a daily series file — by hydrological year
// with a completeness filter.

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { stationName, MC_EDITION } from "../mc/tables.js";
import { makeIdf, IDF_MINUTES } from "../mc/idf.js";
import { periodsForCase } from "../mc/return-period.js";
import { parseDaily } from "../hydro/series.js";
import { DISTS, analyzeDaily, fitAnnualMax, frequencyView } from "../hydro/frequency.js";
import { dailySeries, bna } from "../data/dga.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };

/** @param {any} w */
function checkInputs(w) {
  const errs = [];
  if (!isObj(w)) return ['inputs.rainfall is required: at least { "idfStation": "..." }'];
  if (typeof w.idfStation !== "string" || !w.idfStation.trim()) errs.push("idfStation: the representative pluviographic station of Tabla 3.702.402.A");
  if (w.T != null && !(Array.isArray(w.T) && w.T.length && w.T.every((t) => Number.isInteger(t) && t >= 2 && t <= 10000))) errs.push("T: list of return periods in years (integers ≥ 2)");
  const srcs = ["p10d_mm", "dgaStation", "daily", "annualMax"].filter((k) => w[k] != null);
  if (srcs.length > 1) errs.push(`use only one of p10d_mm, dgaStation, daily, annualMax (got ${srcs.join(", ")})`);
  if (w.p10d_mm != null && !(Number.isFinite(w.p10d_mm) && w.p10d_mm > 0)) errs.push("p10d_mm: mm, > 0");
  if (w.dgaStation != null && !/^\d{6,8}$/.test(String(w.dgaStation).replace(/\D/g, ""))) errs.push('dgaStation: BNA code of a DGA rain gauge, e.g. "04810001" (see op stations)');
  if (w.daily != null && (typeof w.daily !== "string" || !w.daily)) errs.push("daily: CSV path relative to the case");
  if (w.annualMax != null && !(isObj(w.annualMax) && Object.values(w.annualMax).every((x) => Number.isFinite(x) && x >= 0))) errs.push("annualMax: { year: mm }");
  if (w.minCompleteness != null && !(Number.isFinite(w.minCompleteness) && w.minCompleteness > 0 && w.minCompleteness <= 1)) errs.push("minCompleteness: 0 < x ≤ 1");
  if (w.distribution != null && !DISTS.includes(w.distribution)) errs.push(`distribution: one of ${DISTS.join(", ")}`);
  return errs;
}

/**
 * Design rainfall of the case (inputs.rainfall): the IDF of the site, the return periods and the
 * provenance. Shared by the rainfall and design_flow ops.
 * @param {any} caseData @param {string} casePath
 */
export async function siteRainfall(caseData, casePath) {
  const w = caseData.inputs?.rainfall;
  const errs = checkInputs(w);
  if (errs.length) reject(errs);
  let station;
  try { station = stationName(w.idfStation); } catch (e) { reject([e.message]); }
  const { Ts, source: tSource } = periodsForCase(caseData, w.T);

  const flags = [];
  const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
  let p10d = w.p10d_mm, frequency = null, p10dMethod = "dato del caso (inputs.rainfall.p10d_mm)", externals = {};
  const minCompleteness = w.minCompleteness ?? 0.8;

  if (w.dgaStation != null || w.daily != null || w.annualMax != null) {
    let fit, source;
    if (w.dgaStation != null) {
      const s = await dailySeries("pr", bna(w.dgaStation));
      fit = await analyzeDaily(s.rows, { minCompleteness, distribution: w.distribution, Ts: [10] });
      source = { dgaStation: s.code, hydrologicalYear: "abril–marzo", minCompleteness, ...s.provenance };
      externals = { dga: { pr: { [s.code]: s.provenance } } };
      if (s.provenance.overlap.agreement != null && s.provenance.overlap.agreement < 0.95) {
        flag("sources_disagree", `CR2 y el Explorador coinciden solo en ${(s.provenance.overlap.agreement * 100).toFixed(0)} % de los ${s.provenance.overlap.days} días comunes: revise la serie`);
      }
    } else if (w.daily != null) {
      const p = isAbsolute(w.daily) ? w.daily : resolve(dirname(casePath), w.daily);
      if (!existsSync(p)) reject([`daily: file not found: ${w.daily}`]);
      fit = await analyzeDaily(parseDaily(readFileSync(p, "utf8")).rows, { minCompleteness, distribution: w.distribution, Ts: [10] });
      source = { daily: w.daily, hydrologicalYear: "abril–marzo", minCompleteness };
    } else {
      fit = await fitAnnualMax(Object.values(w.annualMax), { distribution: w.distribution, Ts: [10] });
      source = { annualMax: true };
      flag("completeness_unknown", "máximos anuales entregados ya calculados: no se puede verificar el año hidrológico ni la completitud de cada año");
    }
    for (const f of fit.flags) flag(f.code, f.message);
    p10d = fit.quantile(10);
    p10dMethod = `análisis de frecuencia de ${fit.n} máximos anuales de lluvia diaria, distribución ${fit.distribution} (koi-flow js/koi/hidro/frecuencia.js)`;
    frequency = { source, ...frequencyView(fit) };
  }

  const idf = makeIdf({ station, p10d });
  const mode = idf.pluviometric ? "pluviometric" : "pluviographic";
  return { w, station, idf, mode, Ts, tSource, flags, flag, frequency, externals, p10d, p10dMethod };
}

export default {
  name: "rainfall",
  summary: "Lluvia de diseño e IDF (MC-V3 3.702.4): tabla pluviográfica o P10D de una estación DGA descargada (año hidrológico y completitud); Bell bajo 1 h.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const { w, station, idf, mode, Ts, tSource, flags, flag, frequency, externals, p10d, p10dMethod } = await siteRainfall(caseData, casePath);
    const used = { idfStation: station, T: Ts, ...(idf.pluviometric ? { p10d_mm: p10d } : {}) };
    const assumptions = [
      `estación ${station} representativa del sitio (3.702.402: zona próxima y de clima similar), elegida por el ingeniero`,
      ...(idf.pluviometric ? ["CD y CF de la estación pluviográfica representativa (3.702.403); K = 1,1"] : []),
      "lluvia puntual: sin reducción por área",
    ];
    const base = `${MC_EDITION}, 3.702.4`;
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: base, inputs: used, assumptions });

    const values = [];
    if (idf.pluviometric) values.push({ ...v("p10d", "Lluvia diaria máxima T = 10 años (P10D)", p10d, "mm", p10dMethod), source: frequency ? "MC-V3 3.702.3 y 3.702.302" : "dato del caso" });
    const rows = IDF_MINUTES.map((t) => ({ t_min: t, i: {} }));
    const methods = {};
    for (const T of Ts) {
      const r24 = idf.rain(1440, T), r1 = idf.rain(60, T);
      const b50 = idf.rain(50, T);
      if (b50.mm > r1.mm) {
        flag("bell_table_mismatch", `T = ${T}: Bell (ec. 3.702.405.1, con su factor de frecuencia desde P(1 h, 10)) da ${b50.mm.toFixed(1)} mm en 50 min, más que ${r1.mm.toFixed(1)} mm en 1 h según ${r1.method}; el factor de frecuencia de la estación difiere del de Bell — revise la intensidad bajo 1 h`);
      }
      values.push(v(`p24_T${T}`, `Lluvia de 24 h, T = ${T} años`, r24.mm, "mm", r24.method));
      values.push(v(`p1h_T${T}`, `Lluvia de 1 h, T = ${T} años`, r1.mm, "mm", r1.method));
      rows.forEach((row) => {
        const r = idf.rain(row.t_min, T);
        row.i[T] = +r.mmh.toFixed(3);
        methods[r.method] = true;
        for (const f of r.flags) {
          if (f === "T_outside_table") flag(f, `T = ${T} años está fuera de la Tabla 3.702.403.B (2 a 200 años): CF extrapolado en ln T`);
          if (f === "bell_outside_range") flag(f, `Bell (ec. 3.702.405.1) es válida para T de 2 a 100 años; con T = ${T} se extrapola bajo 1 h`);
        }
      });
    }

    return {
      op: "rainfall",
      mode,
      quality: flags.length ? "verify" : "ok",
      flags,
      values,
      warnings: flags.map((f) => f.message),
      T: { values: Ts, source: tSource },
      tables: {
        idf: { unit: "mm/h", station, mode, T: Ts, rows, methods: Object.keys(methods), source: base },
      },
      ...(frequency ? { frequency } : {}),
      externals,
    };
  },
};
