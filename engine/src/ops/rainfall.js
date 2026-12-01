// Op `rainfall` (HIDRO-CONTRACT §4.3): design rainfall and IDF for the case's return
// periods, from the MC-V3 3.702.4 tables (pluviographic) or from a pluviometric P10D —
// given, or obtained from a daily series by hydrological year with a completeness filter.

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, isAbsolute } from "node:path";
import { importKoi } from "../koi.js";
import { stationName, MC_EDITION } from "../mc/tables.js";
import { makeIdf, IDF_MINUTES } from "../mc/idf.js";
import { returnPeriods } from "../mc/return-period.js";
import { parseDaily, hydroYearMaxima } from "../hydro/series.js";

const DISTS = ["normal", "lognormal", "pearson3", "logpearson3", "gumbel", "gamma"];
const MIN_YEARS = 20; // MC-V3 3.702.3: deseable un mínimo de 20 años de registro
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };

/** @param {any} w */
function checkInputs(w) {
  const errs = [];
  if (!isObj(w)) return ['inputs.rainfall is required: at least { "idfStation": "..." }'];
  if (typeof w.idfStation !== "string" || !w.idfStation.trim()) errs.push("idfStation: the representative pluviographic station of Tabla 3.702.402.A");
  if (w.T != null && !(Array.isArray(w.T) && w.T.length && w.T.every((t) => Number.isInteger(t) && t >= 2 && t <= 10000))) errs.push("T: list of return periods in years (integers ≥ 2)");
  const srcs = ["p10d_mm", "daily", "annualMax"].filter((k) => w[k] != null);
  if (srcs.length > 1) errs.push(`use only one of p10d_mm, daily, annualMax (got ${srcs.join(", ")})`);
  if (w.p10d_mm != null && !(Number.isFinite(w.p10d_mm) && w.p10d_mm > 0)) errs.push("p10d_mm: mm, > 0");
  if (w.daily != null && (typeof w.daily !== "string" || !w.daily)) errs.push("daily: CSV path relative to the case");
  if (w.annualMax != null && !(isObj(w.annualMax) && Object.values(w.annualMax).every((x) => Number.isFinite(x) && x >= 0))) errs.push("annualMax: { year: mm }");
  if (w.minCompleteness != null && !(Number.isFinite(w.minCompleteness) && w.minCompleteness > 0 && w.minCompleteness <= 1)) errs.push("minCompleteness: 0 < x ≤ 1");
  if (w.distribution != null && !DISTS.includes(w.distribution)) errs.push(`distribution: one of ${DISTS.join(", ")}`);
  return errs;
}

export default {
  name: "rainfall",
  summary: "Lluvia de diseño e IDF (MC-V3 3.702.4): tabla pluviográfica, P10D pluviométrica o serie diaria por año hidrológico; Bell bajo 1 h.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const w = caseData.inputs?.rainfall;
    const errs = checkInputs(w);
    if (errs.length) reject(errs);
    let station;
    try { station = stationName(w.idfStation); } catch (e) { reject([e.message]); }

    // Return periods: from the case, or from Tabla 3.702.2.B for its structure
    let Ts = w.T, tSource = "inputs.rainfall.T";
    if (!Ts) {
      try {
        const r = returnPeriods({ type: caseData.structure.type, roadCategory: caseData.structure.roadCategory, culvertClass: caseData.inputs?.return_period?.culvertClass });
        Ts = [r.T_design, r.T_verification].filter((t) => t != null);
        tSource = "Tabla 3.702.2.B (op return_period)";
      } catch (e) {
        reject([`T: not given and not derivable from the structure — ${e.message}`]);
      }
    }
    Ts = [...new Set(Ts)].sort((a, b) => a - b);

    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    let p10d = w.p10d_mm, frequency = null, p10dMethod = "dato del caso (inputs.rainfall.p10d_mm)";

    if (w.daily != null || w.annualMax != null) {
      let series, years = null, discarded = [];
      if (w.daily != null) {
        const p = isAbsolute(w.daily) ? w.daily : resolve(dirname(casePath), w.daily);
        if (!existsSync(p)) reject([`daily: file not found: ${w.daily}`]);
        const { rows } = parseDaily(readFileSync(p, "utf8"));
        const hy = hydroYearMaxima(rows, { minCompleteness: w.minCompleteness ?? 0.8 });
        years = hy.years.map(({ year, label, max, maxDate, days, expected, completeness, valid }) => ({ year, label, max, maxDate, days, expected, completeness: +completeness.toFixed(3), valid }));
        discarded = hy.discarded.map((e) => e.label);
        series = hy.valid.map((e) => e.max);
      } else {
        series = Object.values(w.annualMax);
        flag("completeness_unknown", "máximos anuales entregados ya calculados: no se puede verificar el año hidrológico ni la completitud de cada año");
      }
      if (series.length < 5) reject([`the series has ${series.length} valid years; at least 5 are needed to fit a distribution`]);
      if (series.length < MIN_YEARS) flag("short_record", `${series.length} años válidos: el MC-V3 (3.702.3) pide de preferencia 20 años o más`);
      const { analizar } = await importKoi("js/koi/hidro/frecuencia.js");
      const a = analizar(series, { T: [2, 5, 10, 25, 50, 100] });
      const dist = w.distribution ?? a.mejor;
      if (!w.distribution) flag("distribution_suggested", `distribución ${dist} tomada por menor χ² entre las aceptadas: es una sugerencia; fíjela en inputs.rainfall.distribution`);
      p10d = a.resultados[dist].quantiles[10];
      p10dMethod = `análisis de frecuencia de ${series.length} máximos anuales de lluvia diaria, distribución ${dist} (koi-flow js/koi/hidro/frecuencia.js)`;
      frequency = {
        source: w.daily != null ? { daily: w.daily, hydrologicalYear: "abril–marzo", minCompleteness: w.minCompleteness ?? 0.8 } : { annualMax: true },
        n: series.length, years, discarded, distribution: dist, suggested: a.mejor, stats: a.stats,
        fits: Object.fromEntries(Object.entries(a.resultados).map(([k, r]) => [k, { quantiles: r.quantiles, chi2: r.chi2, accepted: r.aceptado, r2: r.r2 }])),
      };
    }

    const idf = makeIdf({ station, p10d });
    const mode = idf.pluviometric ? "pluviometric" : "pluviographic";
    const used = { idfStation: station, T: Ts, ...(idf.pluviometric ? { p10d_mm: p10d } : {}) };
    const assumptions = [
      `estación ${station} representativa del sitio (3.702.402: zona próxima y de clima similar), elegida por el ingeniero`,
      ...(idf.pluviometric ? ["CD y CF de la estación pluviográfica representativa (3.702.403); K = 1,1"] : []),
      "lluvia puntual: sin reducción por área",
    ];
    const base = `${MC_EDITION}, 3.702.4`;
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: base, inputs: used, assumptions });

    const values = [];
    if (idf.pluviometric) values.push({ ...v("p10d", "Lluvia diaria máxima T = 10 años (P10D)", p10d, "mm", p10dMethod), source: w.daily || w.annualMax ? "MC-V3 3.702.3 y 3.702.302" : "dato del caso" });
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
    };
  },
};
