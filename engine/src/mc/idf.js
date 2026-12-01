// Design rainfall and IDF — MC-V3 3.702.4 (2019).
//   pluviographic: Tabla 3.702.402.A intensities (T = 10, 25, 50, 100); other T scaled from the
//                  nearest table T below with CF(T)/CF(Tref) of Tabla 3.702.403.B
//   pluviometric:  P(t,T) = 1,1 · CD(t) · CF(T) · P10D           (ec. 3.702.404.1, 1–24 h)
//   under 1 hour:  Bell, P(t,T) = (0,54 t^0,25 − 0,50)(0,21 ln T + 0,52) · P(60 min, 10)   (ec. 3.702.405.1)
// Between table durations intensities are interpolated log-log; CF is interpolated in ln T.

import { MC } from "./tables.js";

const DUR_H = MC.idf_pluviographic.durations_h;          // 1 … 24 h
const TAB_T = MC.idf_pluviographic.T;                    // 10, 25, 50, 100
const CF_T = MC.frequency_coefficients.T;                // 2 … 200
const K = MC.pluviometric_K.value;                       // 1,1
const B = MC.bell;

/** Standard durations of the IDF table (minutes). */
export const IDF_MINUTES = [5, 10, 15, 20, 30, 40, 50, 60, 120, 240, 360, 480, 600, 720, 840, 1080, 1440];

/** Piecewise-linear interpolation of y(x) at x0, extrapolating the end segments. */
function interp(xs, ys, x0) {
  let i = xs.findIndex((x) => x >= x0);
  if (i === -1) i = xs.length - 1;
  if (i === 0) i = 1;
  const t = (x0 - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return ys[i - 1] + t * (ys[i] - ys[i - 1]);
}

/** CF(T) of a station, linear in ln T; `outside` when T is beyond 2–200 years. */
export function cfAt(station, T) {
  const cf = MC.frequency_coefficients.stations[station];
  const exact = CF_T.indexOf(T);
  if (exact >= 0) return { value: cf[exact], outside: false };
  return { value: interp(CF_T.map(Math.log), cf, Math.log(T)), outside: T < CF_T[0] || T > CF_T[CF_T.length - 1] };
}

/** Log-log interpolation over the table durations (hours) of a positive series. */
const loglog = (vals, h) => Math.exp(interp(DUR_H.map(Math.log), vals.map(Math.log), Math.log(h)));

/**
 * IDF of one site.
 * @param {{ station: string, p10d?: number }} spec  p10d present → pluviometric method
 */
export function makeIdf({ station, p10d }) {
  const pluvio = Number.isFinite(p10d);
  const I = MC.idf_pluviographic.stations[station];
  const CD = MC.duration_coefficients.stations[station];

  /** Rainfall depth (mm) for t ≥ 60 min. */
  function deep(tMin, T) {
    const h = tMin / 60;
    if (pluvio) {
      const cf = cfAt(station, T);
      const cd = loglog(CD, h);
      return { mm: K * cd * cf.value * p10d, cf, method: "ec. 3.702.404.1: P = 1,1·CD(t)·CF(T)·P10D (Tablas 3.702.403.A y B)" };
    }
    if (TAB_T.includes(T)) {
      return { mm: loglog(I[String(T)], h) * h, cf: null, method: "Tabla 3.702.402.A" };
    }
    // Between table periods the table governs (interpolated in ln T); outside 10–100 years it is
    // scaled from the nearest end with CF(T)/CF(Tref). Scaling with CF inside the range broke the
    // monotonicity in T, because CF (403.B) and the ratios of 402.A are not the same.
    const lo = TAB_T[0], hi = TAB_T[TAB_T.length - 1];
    if (T > lo && T < hi) {
      const j = TAB_T.findIndex((t) => t > T), T1 = TAB_T[j - 1], T2 = TAB_T[j];
      const p1 = loglog(I[String(T1)], h) * h, p2 = loglog(I[String(T2)], h) * h;
      const f = (Math.log(T) - Math.log(T1)) / (Math.log(T2) - Math.log(T1));
      return { mm: p1 + f * (p2 - p1), cf: null, method: `Tabla 3.702.402.A interpolada en ln T entre T = ${T1} y ${T2}` };
    }
    const Tref = T < lo ? lo : hi;
    const cf = cfAt(station, T), cfRef = cfAt(station, Tref);
    return { mm: loglog(I[String(Tref)], h) * h * (cf.value / cfRef.value), cf,
      method: `Tabla 3.702.402.A (T = ${Tref}) × CF(${T})/CF(${Tref}) de la Tabla 3.702.403.B` };
  }

  /**
   * @param {number} tMin duration in minutes (5 … 1440) @param {number} T return period (years)
   * @returns {{ mm: number, mmh: number, method: string, flags: string[] }}
   */
  function rain(tMin, T) {
    if (!(tMin >= 5 && tMin <= 1440)) throw new Error(`duración ${tMin} min fuera de 5 min a 24 h`);
    const flags = [];
    let mm, method;
    if (tMin >= 60) {
      const d = deep(tMin, T);
      mm = d.mm; method = d.method;
      if (d.cf?.outside) flags.push("T_outside_table");
    } else {
      const p60 = deep(60, 10).mm;
      mm = (B.a * Math.pow(tMin, B.b) - B.c) * (B.d * Math.log(T) + B.e) * p60;
      method = "Bell, ec. 3.702.405.1, desde P(60 min, T = 10)";
      if (T < B.valid_T[0] || T > B.valid_T[1]) flags.push("bell_outside_range");
    }
    return { mm, mmh: mm / (tMin / 60), method, flags };
  }

  return { station, pluviometric: pluvio, rain };
}
