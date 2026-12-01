// Scour at bridges — MC-V3 3.707.4 (2019): local scour at piers (3.707.402) and abutments
// (3.707.403), general scour of the channel by strips (3.707.405: Neill, Lischtvan-Lebediev).
// SI units; sediment sizes in mm as the MC tables use them. The MC states these are approximate
// models of a complex phenomenon (3.707.4): every result carries its formula and the engineer adopts.

import { MC } from "../mc/tables.js";

const G = 9.81;
const SC = MC.scour;

const interp = (xs, ys, x) => {
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  const i = xs.findIndex((v) => v >= x);
  return ys[i - 1] + ((x - xs[i - 1]) / (xs[i] - xs[i - 1])) * (ys[i] - ys[i - 1]);
};
const interpLog = (xs, ys, x) => interp(xs.map(Math.log), ys, Math.log(x));

// ------------------------------------------------------------------ piers (3.707.402)

/** Clear-water scour of a circular pier in sand, ecs. 3.707.402(1).1–3. */
export function pierScourCircular(b, h, F) {
  const r = h / b;
  const BNSh = 2 * Math.tanh(r) * b;
  const EDE = (r <= 2 ? 2 * r ** 0.35 : 2.5) * b;
  const R = F > 0.5 ? 2 * r ** 0.35 * F ** 0.43 * b : null;
  // 3.707.402(1): F ≲ 0,5 → BNSh; F > 0,7 → EDE; in between the larger (conservative choice, flagged)
  const chosen = F <= 0.5 ? "BNSh" : F > 0.7 ? "EDE" : (EDE >= BNSh ? "EDE" : "BNSh");
  return { BNSh, EDE, R, chosen, value: chosen === "EDE" ? EDE : BNSh, between: F > 0.5 && F <= 0.7 };
}

/** Correction factor K = Ks·Kω·Kg·Kgr·KR·Kd (ec. 3.707.402(2).2), each with its source. */
export function pierK(p) {
  const f = {};
  const ks = SC.pier.Ks.rows[p.shape ?? "circular"];
  if (!ks) throw new Error(`pier shape "${p.shape}": one of ${Object.keys(SC.pier.Ks.rows).join(", ")}`);
  f.Ks = p.Ks ?? ks[1]; // upper end of the table range unless the engineer gives it
  const w = ((p.skew_deg ?? 0) * Math.PI) / 180;
  f.Kw = p.shape === "circular" || !w ? 1 : (Math.cos(w) + ((p.length_m ?? p.width_m) / p.width_m) * Math.sin(w)) ** 0.62;
  f.Kg = p.D84_mm && p.D50_mm ? Math.min(1, (p.D84_mm / p.D50_mm) ** -0.24) : 1;
  f.Kgr = p.spacing_m && p.spacing_m > p.width_m ? ((p.spacing_m - p.width_m) / p.spacing_m) ** -0.3 : 1;
  f.KR = p.KR ?? 1;
  const r = p.width_m / (p.D50_mm / 1000);
  f.Kd = r < 25 ? 0.25 * Math.log(2.24 * r) : 1;
  const K = f.Ks * f.Kw * f.Kg * f.Kgr * f.KR * f.Kd;
  return { K, factors: f, bOverD50: r, noScour: r < SC.pier.Kd.no_scour_below_b_over_D50 };
}

// ------------------------------------------------------------------ critical velocity (Neill)

/** Neill critical velocity at depth h, ecs. 3.707.405(2).1 (fine) and (2).2 (coarse). */
export function criticalVelocity(h, D50_mm, { ks_mm, coarse } = {}) {
  const D = D50_mm / 1000;
  const isCoarse = coarse ?? D50_mm > 2;
  if (isCoarse) return 1.81 * Math.sqrt(G * h) * (h / D) ** -0.33;
  const ks = (ks_mm ?? D50_mm) / 1000;
  return 0.787 * Math.sqrt(G * h) * (h / D) ** -0.5 * Math.log((12 * h) / ks);
}

// ------------------------------------------------------------------ abutments (3.707.403)

/** Local scour at an abutment: Melville (ec. 3.707.403(1).1) and Liu, U. de Chile (ec. 3.707.403(2).3). */
export function abutmentScour(a) {
  const { L, h, V } = a;
  const F = V / Math.sqrt(G * h);
  const KF = SC.abutment.KF.rows[a.type ?? "pared_vertical"];
  if (KF == null) throw new Error(`abutment type "${a.type}": one of ${Object.keys(SC.abutment.KF.rows).join(", ")}`);
  const Kphi = ((a.skew_deg ?? 90) / 90) ** -0.13;
  const r = L / h;
  const KphiKFKh = r < 1 ? 2 * KF * r : r < 25 ? 2 * KF * Kphi * Math.sqrt(r) : 10 * Kphi;
  const KI = a.Vc ? Math.min(1, V / a.Vc) : 1;
  const melville = KphiKFKh * 1 * KI * h;
  const Kh = r < 25 ? 2.4 * r ** 0.4 * F ** 0.33 : 4.0 * F ** 0.33;
  const luch = Kphi * KF * Kh * KI * h;
  return { melville, luch, F, KF, Kphi, KI, LoverH: r, chosen: F >= 0.7 ? "Melville" : "both", value: F >= 0.7 ? melville : Math.max(melville, luch) };
}

// ------------------------------------------------------------------ general scour (3.707.405)

export const betaOf = (T) => interpLog(SC.general.beta.T, SC.general.beta.beta, T);
export const xNonCohesive = (D50_mm) => interpLog(SC.general.X.non_cohesive_d_mm, SC.general.X.non_cohesive_X, D50_mm);
export const xCohesive = (gamma) => interp(SC.general.X.cohesive_gamma, SC.general.X.cohesive_X, gamma);
export const psiOf = (gammaMix) => (gammaMix == null || gammaMix <= 1 ? 1 : interp([1, ...SC.general.psi.gamma_mix], [1, ...SC.general.psi.psi], gammaMix));

/**
 * Strips of a section at a water level: width, area, hydraulic radius (Ωj/Bj) and unit flow qj by
 * ec. 3.707.405(2).6. That equation assumes one n; with `nAt` (n at a station) each strip is
 * weighted by its own conveyance Ωj·Rj^(2/3)/nj, which reduces to (2).6 when n is uniform.
 * @param {{ s: number, z: number }[]} pts @param {number} wse @param {number} Q @param {number} [nStrips]
 * @param {(s: number) => number} [nAt]
 */
export function strips(pts, wse, Q, nStrips = 12, nAt = () => 1) {
  const wet = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (wse <= Math.min(a.z, b.z)) continue;
    let s0 = a.s, s1 = b.s;
    if (a.z > wse) s0 = a.s + ((a.z - wse) / (a.z - b.z)) * (b.s - a.s);
    if (b.z > wse) s1 = a.s + ((wse - a.z) / (b.z - a.z)) * (b.s - a.s);
    wet.push([s0, s1]);
  }
  if (!wet.length) return [];
  const sL = wet[0][0], sR = wet[wet.length - 1][1];
  const zAt = (s) => { for (let i = 1; i < pts.length; i++) if (s <= pts[i].s) { const a = pts[i - 1], b = pts[i]; return a.z + ((s - a.s) / ((b.s - a.s) || 1)) * (b.z - a.z); } return pts[pts.length - 1].z; };
  const dw = (sR - sL) / nStrips, out = [];
  for (let k = 0; k < nStrips; k++) {
    const x0 = sL + k * dw, x1 = x0 + dw, m = 20;
    let A = 0;
    for (let j = 0; j < m; j++) { const s = x0 + (j + 0.5) * (dw / m); A += Math.max(0, wse - zAt(s)) * (dw / m); }
    out.push({ s0: x0, s1: x1, sMid: (x0 + x1) / 2, B: dw, A, h: A / dw, zBed: wse - A / dw });
  }
  const Atot = out.reduce((a, x) => a + x.A, 0);
  const Rtot = Atot / (sR - sL); // R ≈ Ω/B for the whole wetted width, consistent with Rj = Ωj/Bj
  for (const x of out) { const R = x.A / x.B; x.n = nAt(x.sMid); x.q = x.A > 0 ? (1 / x.B) * (x.A / Atot) * (R / Rtot) ** (2 / 3) * (1 / x.n) * Q : 0; }
  // normalise so that Σ qj·Bj = Q exactly (the (R/R)^(2/3) weighting does not add up to 1 by itself)
  const sum = out.reduce((a, x) => a + x.q * x.B, 0);
  for (const x of out) x.q *= Q / sum;
  return out;
}

/** General scour per strip: Lischtvan-Lebediev (granular or cohesive) and Neill (granular). */
export function generalScour(strip, o) {
  const { q, h } = strip;
  const beta = betaOf(o.T), psi = psiOf(o.gammaMix);
  let hLL;
  if (o.cohesive) hLL = (q / (0.60 * beta * o.gammaS ** 1.18 * psi)) ** (1 / (xCohesive(o.gammaS) + 1));
  else hLL = (q / (0.68 * beta * o.D50_mm ** 0.28 * psi)) ** (1 / (xNonCohesive(o.D50_mm) + 1));
  let hN = null;
  if (!o.cohesive) {
    const D = (o.D_neill_mm ?? o.D50_mm) / 1000;
    if ((o.D50_mm ?? 0) > 2) hN = (q / (1.81 * Math.sqrt(G) * D ** 0.33)) ** 0.855;
    else {
      const ks = (o.ks_mm ?? o.D50_mm) / 1000, rhs = q / (0.787 * Math.sqrt(G * D));
      let lo = 1e-4, hi = 200;
      for (let i = 0; i < 100; i++) { const m = (lo + hi) / 2; if (m * Math.log((12 * m) / ks) < rhs) lo = m; else hi = m; }
      hN = (lo + hi) / 2;
    }
  }
  return { hLL, sLL: Math.max(0, hLL - h), hNeill: hN, sNeill: hN != null ? Math.max(0, hN - h) : null, beta, psi };
}
