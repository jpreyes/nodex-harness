// Op `streamflow` (HIDRO-CONTRACT §4.5): frequency analysis of the annual maxima of mean
// daily flow at a DGA stream gauge (MC-V3 3.702.3), downloaded on demand. The series is the
// DAILY MEAN: the instantaneous peak needs a conversion factor that belongs to design_flow.

import { periodsForCase } from "../mc/return-period.js";
import { DISTS, analyzeDaily, frequencyView } from "../hydro/frequency.js";
import { dailySeries, bna, cr2Stations } from "../data/dga.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export default {
  name: "streamflow",
  summary: "Caudales máximos medios diarios de una estación fluviométrica DGA descargada: año hidrológico, completitud y análisis de frecuencia.",
  needsCase: true,

  /** @param {{ caseData: any }} ctx */
  async run({ caseData }) {
    const w = caseData.inputs?.streamflow;
    const errs = [];
    if (!isObj(w)) errs.push('inputs.streamflow is required: { "station": "<BNA code>" }');
    else {
      if (!/^\d{6,8}$/.test(String(w.station ?? "").replace(/\D/g, ""))) errs.push('station: BNA code of a DGA stream gauge, e.g. "04810001" (see op stations)');
      if (w.T != null && !(Array.isArray(w.T) && w.T.length && w.T.every((t) => Number.isInteger(t) && t >= 2))) errs.push("T: list of return periods in years");
      if (w.minCompleteness != null && !(w.minCompleteness > 0 && w.minCompleteness <= 1)) errs.push("minCompleteness: 0 < x ≤ 1");
      if (w.distribution != null && !DISTS.includes(w.distribution)) errs.push(`distribution: one of ${DISTS.join(", ")}`);
    }
    if (errs.length) throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs });

    const code = bna(w.station);
    const { Ts, source: tSource } = periodsForCase(caseData, w.T);
    const minCompleteness = w.minCompleteness ?? 0.8;
    const s = await dailySeries("qflx", code);
    const fit = await analyzeDaily(s.rows, { minCompleteness, distribution: w.distribution, Ts });
    const meta = (await cr2Stations("qflx")).find((x) => x.code === code) ?? null;

    const flags = [...fit.flags];
    if (s.provenance.explorer?.daysAdded) flags.push({ code: "explorer_rounded", message: `${s.provenance.explorer.daysAdded} días vienen del Explorador CR2, que redondea a 0,1 m³/s` });
    if (s.provenance.overlap.agreement != null && s.provenance.overlap.agreement < 0.95) {
      flags.push({ code: "sources_disagree", message: `CR2 y el Explorador coinciden solo en ${(s.provenance.overlap.agreement * 100).toFixed(0)} % de los días comunes` });
    }
    const maxT = Math.max(...Ts);
    if (maxT > 2 * fit.n) flags.push({ code: "long_extrapolation", message: `T = ${maxT} años con ${fit.n} años de registro: se extrapola más allá del doble del registro` });

    const used = { station: code, T: Ts, minCompleteness, distribution: fit.distribution };
    const assumptions = [
      "máximo anual del caudal MEDIO DIARIO, por año hidrológico abril–marzo; no es el máximo instantáneo",
      `años con completitud bajo ${minCompleteness * 100} % descartados`,
      "serie de la estación sin corrección por cambios de sección, extracciones ni regulación",
    ];
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: "MC-V3 3.702.3 y 3.702.302; datos DGA vía CR2", inputs: used, assumptions });
    const values = [
      v("n_years", "Años válidos en la serie", fit.n, "años", "años hidrológicos con completitud suficiente"),
      ...Ts.map((T) => v(`qmd_T${T}`, `Caudal medio diario máximo, T = ${T} años`, fit.quantile(T), "m3/s",
        `análisis de frecuencia, distribución ${fit.distribution} (koi-flow js/koi/hidro/frecuencia.js)`)),
    ];
    return {
      op: "streamflow",
      quality: flags.length ? "verify" : "ok",
      flags,
      values,
      warnings: [...flags.map((f) => f.message), "caudal medio diario: el caudal de diseño es el máximo instantáneo (factor de conversión en design_flow)"],
      T: { values: Ts, source: tSource },
      station: meta ? { code, name: meta.name, lon: meta.lon, lat: meta.lat, alt: meta.alt, basin: meta.basin, subbasin: meta.subbasin } : { code },
      frequency: { source: { dgaStation: code, hydrologicalYear: "abril–marzo", minCompleteness, ...s.provenance }, ...frequencyView(fit) },
      externals: { dga: { qflx: { [code]: s.provenance } } },
    };
  },
};
