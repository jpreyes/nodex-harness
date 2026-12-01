// Gray-type synthetic unit hydrograph — DGA (1995) Manual de Cálculo de Crecidas y Caudales Mínimos
// en Cuencas sin Información Fluviométrica, §3.2.2 (Gray, after Bras 1990, fitted to the unit
// hydrographs of 61 stations between the III and X Regions). §3.2.4 recommends computing it together
// with the Linsley type (§3.2.1) to contrast both before choosing the design hydrograph.
//
//   tp/γ = 1 / (2,676/tp + 0,0139)              (3.15)  tp in minutes
//   tp/γ = 24,48·(L/√S)^0,155                    (3.16)  L km, S mean slope of the BASIN, m/m
//   tp   = 192,5 / (2,94·(√S/L)^0,155 − 1)       (3.17)
//   γ    = 2,68 / (1 − 0,34·(L/√S)^0,155)        (3.18)
//   Q(t/tp) = 25·γ^q·e^(−γ·t/tp)·(t/tp)^(q−1) / Γ(q),  q = γ + 1   (3.19–3.21)
//     ordinate as a percentage of the volume per interval 0,25·tp (Tabla 3.44 tabulates it)
//   Q = Q(t/tp)·Pef·A / (360·0,25·tp)            (3.22)  m³/s, tp in hours, A km², Pef mm
// The unit hydrograph is that of an effective rain of duration tu = tp/5,5.
//
// Procedure of the DGA worked examples (§3.2.5 b2, c2): storm of constant intensity and duration
// Tc split in N = round(Tc/tu) blocks of tR = Tc/N, each with Pe/N; the unit hydrograph of tu is
// accepted for tR ("aceptando que el hidrograma unitario de tu es el mismo que el de tR") and the N
// hydrographs are shifted by tR and superposed. Unlike the Linsley type (§3.2.1 b), the manual gives
// no tp correction for the Gray type, and none is applied. Here the gamma ordinates are evaluated
// continuously (eq. 3.19), not only at the t/tp points of Tabla 3.44.

import { scsPe } from "./linsley.js";

/** ln Γ(x), Lanczos (g = 7, n = 9), x > 0. */
export function lnGamma(x) {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/**
 * Basic parameters (ecs. 3.16–3.18). The system has no solution when 0,34·(L/√S)^0,155 ≥ 1
 * (L/√S ≳ 1.050): tp and γ grow without bound — `defined` is then false.
 * @param {{ L: number, S: number }} b  L km, S basin mean slope m/m
 */
export function grayParams({ L, S }) {
  const X = (L / Math.sqrt(S)) ** 0.155;
  const tpOverGamma = 24.48 * X;
  const den = 2.94 / X - 1;
  if (!(den > 0) || !(1 - 0.34 * X > 0)) return { X, tpOverGamma, defined: false };
  const tpMin = 192.5 / den;
  return { X, tpOverGamma, tpMin, tp: tpMin / 60, gamma: 2.68 / (1 - 0.34 * X), defined: true };
}

/** Ordinate of eq. 3.19: percent of the unit volume per interval 0,25·tp, at x = t/tp. */
export function grayOrdinate(x, gamma) {
  if (!(x > 0)) return 0;
  const q = gamma + 1;
  return 25 * Math.exp(q * Math.log(gamma) - gamma * x + (q - 1) * Math.log(x) - lnGamma(q));
}

/**
 * Peak of the direct runoff of a constant-intensity storm of duration D = Tc.
 * @param {{ A: number, tc_h: number, P: number, CN: number, L?: number, S?: number, tp?: number, gamma?: number }} o
 *   tp (h) and gamma override ecs. 3.17–3.18
 */
export function grayPeak(o) {
  const par = o.tp != null && o.gamma != null ? { tp: o.tp, tpMin: o.tp * 60, gamma: o.gamma, tpOverGamma: (o.tp * 60) / o.gamma, defined: true } : grayParams({ L: o.L, S: o.S });
  if (!par.defined) return { defined: false, ...par };
  const { tp, gamma } = par;
  const tu = tp / 5.5;
  const N = Math.max(1, Math.round(o.tc_h / tu));
  const tR = o.tc_h / N;
  const { Pe, S } = scsPe(o.P, o.CN);
  const k = (o.A * (Pe / N)) / (360 * 0.25 * tp); // m³/s per percent ordinate
  const end = N * tR + tp * Math.max(6, 1 + 12 / Math.sqrt(gamma));
  const dt = tp / 400;
  let Qp = 0, tPeak = 0;
  for (let t = dt; t <= end; t += dt) {
    let q = 0;
    for (let j = 0; j < N; j++) q += grayOrdinate((t - j * tR) / tp, gamma);
    const Q = k * q;
    if (Q > Qp) { Qp = Q; tPeak = t; }
  }
  return { defined: true, Qp, tPeak, Pe, S, tp, tpMin: par.tpMin, tpOverGamma: par.tpOverGamma, gamma, tu, N, tR,
    tRoff: Math.abs(tR - tu) / tu, shortStorm: tR < 0.5 * tu, peakPerMm: (o.A * grayOrdinate(1, gamma)) / (360 * 0.25 * tp) };
}
