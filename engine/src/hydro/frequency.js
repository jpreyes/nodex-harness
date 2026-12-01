// Frequency analysis of annual maxima (MC-V3 3.702.3 / 3.702.302), shared by rainfall and
// streamflow. The fitting is koi-flow's (6 distributions, χ² and R²); here we only choose,
// label and flag.

import { importKoi } from "../koi.js";
import { hydroYearMaxima } from "./series.js";

export const DISTS = ["normal", "lognormal", "pearson3", "logpearson3", "gumbel", "gamma"];
export const MIN_YEARS = 20; // MC-V3 3.702.3: deseable un mínimo de 20 años de registro

/**
 * Annual maxima by hydrological year from a daily series, then the fit.
 * @param {{ date: string, v: number|null }[]} rows
 * @param {{ minCompleteness?: number, distribution?: string, Ts: number[] }} o
 */
export async function analyzeDaily(rows, o) {
  const hy = hydroYearMaxima(rows, { minCompleteness: o.minCompleteness ?? 0.8 });
  const years = hy.years.map(({ year, label, max, maxDate, days, expected, completeness, valid }) =>
    ({ year, label, max, maxDate, days, expected, completeness: +completeness.toFixed(3), valid }));
  const fit = await fitAnnualMax(hy.valid.map((e) => e.max), o);
  return { ...fit, years, discarded: hy.discarded.map((e) => e.label) };
}

/**
 * @param {number[]} series annual maxima
 * @param {{ distribution?: string, Ts: number[] }} o
 */
export async function fitAnnualMax(series, { distribution, Ts }) {
  if (series.length < 5) {
    throw Object.assign(new Error(`the series has ${series.length} valid years; at least 5 are needed to fit a distribution`), { inputErrors: ["too few valid years"] });
  }
  const { analizar } = await importKoi("js/koi/hidro/frecuencia.js");
  const T = [...new Set([2, 5, 10, 25, 50, 100, ...Ts])].sort((a, b) => a - b);
  const a = analizar(series, { T });
  const dist = distribution ?? a.mejor;
  const flags = [];
  if (series.length < MIN_YEARS) flags.push({ code: "short_record", message: `${series.length} años válidos: el MC-V3 (3.702.3) pide de preferencia 20 años o más` });
  if (!distribution) flags.push({ code: "distribution_suggested", message: `distribución ${dist} tomada por menor χ² entre las aceptadas: es una sugerencia; fíjela en el caso` });
  return {
    n: series.length, distribution: dist, suggested: a.mejor, stats: a.stats, flags,
    quantile: (t) => a.resultados[dist].quantiles[t],
    fits: Object.fromEntries(Object.entries(a.resultados).map(([k, r]) => [k, { quantiles: r.quantiles, chi2: r.chi2, accepted: r.aceptado, r2: r.r2 }])),
  };
}

/** Plain JSON view of a fit for result.frequency. */
export const frequencyView = ({ quantile, flags, ...rest }) => rest;
