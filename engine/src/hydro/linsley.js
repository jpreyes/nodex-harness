// Linsley-type synthetic unit hydrograph — DGA (1995) Manual de Cálculo de Crecidas y Caudales
// Mínimos en Cuencas sin Información Fluviométrica, §3.2.1 (Benítez y Arteaga, ampliado a 61
// estaciones), referred to by MC-V3 3.702.7. Effective rainfall by the curve number, §3.2.3.
//
// Procedure of the DGA worked examples (§3.2.5): storm of constant intensity with duration = Tc;
// tu = tp/5,5; the storm is split in N = round(Tc/tu) blocks of tR = Tc/N; if tR is outside
// tu ± 10 %, tp is corrected to tp + 0,25·(tR − tu); the unit hydrograph (Tabla 3.43) is corrected
// to unit volume; N hydrographs shifted by tR, each times Pe/N, are superposed.

/** Ecs. 3.6–3.14: tp and tB in hours, qp in l/s/km²/mm. Zone I: regions III–VI; II: VII; III: VIII–X. */
export const ZONES = {
  I: { regions: "III a VI", tp: [0.323, 0.422], tB: [5.377, 0.805], qp: [144.141, -0.796], eqs: "3.6–3.8" },
  II: { regions: "VII", tp: [0.584, 0.327], tB: [1.822, 1.412], qp: [522.514, -1.511], eqs: "3.9–3.11" },
  III: { regions: "VIII a X", tp: [1.351, 0.237], tB: [5.428, 0.717], qp: [172.775, -0.835], eqs: "3.12–3.14" },
};

/** Tabla 3.43: t/tp → q/qp. */
export const DISTRIBUTION = [[0, 0], [0.3, 0.2], [0.5, 0.4], [0.6, 0.6], [0.75, 0.8], [1, 1], [1.3, 0.8], [1.5, 0.6], [1.8, 0.4], [2.3, 0.2], [2.7, 0.1]];

/** Zone from the latitude of the basin centroid (approximate regional boundaries, to be verified). */
export function zoneFromLatitude(latDeg) {
  const lat = Math.abs(latDeg);
  if (lat < 26 || lat > 44) return null;
  return lat <= 34.9 ? "I" : lat <= 36.2 ? "II" : "III";
}

export const tpFormula = (zone, { L, Lg, S }) => { const z = ZONES[zone]; return z.tp[0] * ((L * Lg) / Math.sqrt(S)) ** z.tp[1]; };
export const tBAt = (zone, tp) => ZONES[zone].tB[0] * tp ** ZONES[zone].tB[1];
export const qpAt = (zone, tp) => ZONES[zone].qp[0] * tp ** ZONES[zone].qp[1];

/** Regional curve number by latitude (ecs. 3.23 and 3.24), capped at 98; null north of 25° S. */
export function cnDga(latDeg, which = "envelope") {
  const lat = Math.abs(latDeg);
  if (!(lat > 25)) return null;
  const cn = (which === "mean" ? 11.9 : 29.9) + 73.7 * Math.log10(lat - 25);
  return Math.min(98, cn);
}

/** Effective rainfall (mm), ecs. 3.25–3.26. */
export function scsPe(P, CN) {
  const S = 25400 / CN - 254;
  const Pe = P > 0.2 * S ? (P - 0.2 * S) ** 2 / (P + 0.8 * S) : 0;
  return { S, Ia: 0.2 * S, Pe };
}

/** Unit hydrograph ordinates (l/s/km²/mm vs h), corrected to unit volume. */
export function unitHydrograph(zone, tp) {
  const tB = tBAt(zone, tp), qp = qpAt(zone, tp);
  const pts = DISTRIBUTION.map(([r, f]) => [r * tp, f * qp]);
  if (tB > pts[pts.length - 1][0]) pts.push([tB, 0]);
  else pts.push([pts[pts.length - 1][0] * 1.0001, 0]);
  let vol = 0; // ∫ q dt, l/s/km²/mm·h → fraction of 1 mm: ×3600 s /1000 l/m³ /1000 m³ per mm·km²
  for (let i = 1; i < pts.length; i++) vol += 0.5 * (pts[i][1] + pts[i - 1][1]) * (pts[i][0] - pts[i - 1][0]) * 3.6 / 1000;
  return { tp, tB, qp, volume: vol, points: pts.map(([t, q]) => [t, q / vol]) };
}

const at = (pts, t) => {
  if (t <= 0 || t >= pts[pts.length - 1][0]) return 0;
  let i = 1;
  while (pts[i][0] < t) i++;
  const [t0, q0] = pts[i - 1], [t1, q1] = pts[i];
  return q0 + ((t - t0) / (t1 - t0)) * (q1 - q0);
};

/**
 * Peak of the direct runoff of a constant-intensity storm of duration D = Tc.
 * @param {{ zone: string, A: number, tc_h: number, P: number, CN: number, tp?: number,
 *           basin?: { L: number, Lg: number, S: number } }} o  tp overrides the formula
 */
export function huPeak(o) {
  const tp0 = o.tp ?? tpFormula(o.zone, o.basin);
  const tu = tp0 / 5.5;
  const N = Math.max(1, Math.round(o.tc_h / tu));
  const tR = o.tc_h / N;
  const corrected = Math.abs(tR - tu) > 0.1 * tu;
  const tp = corrected ? tp0 + 0.25 * (tR - tu) : tp0;
  const uh = unitHydrograph(o.zone, tp);
  const { Pe, S } = scsPe(o.P, o.CN);
  const end = uh.points[uh.points.length - 1][0] + N * tR;
  const dt = tp / 200;
  let Qp = 0, tPeak = 0;
  for (let t = 0; t <= end; t += dt) {
    let q = 0;
    for (let k = 0; k < N; k++) q += at(uh.points, t - k * tR);
    const Q = (o.A * (Pe / N) * q) / 1000;
    if (Q > Qp) { Qp = Q; tPeak = t; }
  }
  return { Qp, tPeak, Pe, S, tp0, tp, tu, N, tR, corrected, tB: uh.tB, qp: uh.qp, uhVolume: uh.volume, shortStorm: tR < 0.5 * tu };
}
