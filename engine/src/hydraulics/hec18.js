// Scour at bridges by FHWA HEC-18, 5th edition (Arneson et al. 2012, FHWA-HIF-12-003), as a CONTRAST
// to the MC-V3 3.707.4 methods (scour.js), which govern the design in Chile. Same hydraulics, other
// equations: contraction scour (Laursen live-bed and clear-water, §6.2–6.4), pier scour (HEC-18/CSU
// with K1 K2 K3 and the wide-pier factor Kw, §7.2 and §7.4; coarse-bed equation, §7.11) and abutment
// scour (Froehlich and HIRE, §8.6.1–8.6.2; NCHRP 24-20, §8.6.3). SI units; sediment sizes in mm.
// Page numbers below are those printed in HEC-18 (5th ed.).

const G = 9.81;
const KU_VC = 6.19; // eq. 6.1, SI
const KU_CW = 0.025; // eq. 6.4, SI
const D_MIN_M = 0.0002; // §6.2 / §6.7: lower limit of D50 in the critical velocity and clear-water equations

/** Critical velocity for the motion of D (eq. 6.1, p. 6.2): Vc = 6.19 y^(1/6) D^(1/3), y and D in m. */
export function criticalVelocity(y, D50_mm) {
  return KU_VC * Math.pow(y, 1 / 6) * Math.pow(Math.max(D50_mm / 1000, D_MIN_M), 1 / 3);
}

/**
 * Fall velocity of a natural grain (m/s) by Ferguson and Church (2004), C1 = 18, C2 = 1, water at 20 °C,
 * Sg = 2.65 — in place of HEC-18 Figure 6.8 (it gives 0.10 m/s for 0.7 mm, as Example 1 of §6.6 reads).
 */
export function fallVelocity(D_mm, { nu = 1.0e-6, Sg = 2.65 } = {}) {
  const D = D_mm / 1000, R = Sg - 1;
  return (R * G * D * D) / (18 * nu + Math.sqrt(0.75 * 1.0 * R * G * D * D * D));
}

/** Exponent k1 of the live-bed equation by V* / ω (p. 6.10). */
export const k1Of = (r) => (r < 0.5 ? 0.59 : r <= 2 ? 0.64 : 0.69);

/**
 * Live-bed contraction scour, modified Laursen (eqs. 6.2–6.3, p. 6.10):
 * y2/y1 = (Q2/Q1)^(6/7) (W1/W2)^k1, ys = y2 − y0. k1 from V* = √(g y1 S1) and the fall velocity of D50.
 * @param {{ y1: number, Q1: number, W1: number, Q2: number, W2: number, y0: number, S1?: number, D50_mm: number, k1?: number }} p
 */
export function contractionLiveBed(p) {
  const Vstar = p.S1 != null ? Math.sqrt(G * p.y1 * p.S1) : null, omega = fallVelocity(p.D50_mm);
  const k1 = p.k1 ?? (Vstar != null ? k1Of(Vstar / omega) : 0.64);
  const y2 = p.y1 * Math.pow(p.Q2 / p.Q1, 6 / 7) * Math.pow(p.W1 / p.W2, k1);
  return { y2, ys: Math.max(0, y2 - p.y0), k1, Vstar, omega, VstarOverOmega: Vstar != null ? Vstar / omega : null };
}

/**
 * Clear-water contraction scour (eqs. 6.4–6.5, p. 6.12): y2 = (0.025 Q² / (Dm^(2/3) W²))^(3/7), Dm = 1.25 D50.
 * @param {{ Q: number, W: number, y0: number, D50_mm: number }} p
 */
export function contractionClearWater(p) {
  const Dm = 1.25 * Math.max(p.D50_mm / 1000, D_MIN_M);
  const y2 = Math.pow((KU_CW * p.Q * p.Q) / (Math.pow(Dm, 2 / 3) * p.W * p.W), 3 / 7);
  return { y2, ys: Math.max(0, y2 - p.y0), Dm };
}

/**
 * Contraction scour of one zone (channel or an overbank): live-bed if the approach velocity exceeds the
 * critical velocity of D50 at the approach depth (§6.2), else clear-water. With live-bed the clear-water
 * depth is computed too and the smaller governs (§6.3 note 8 and Example 2, p. 6.14: armoring or transport limits it).
 * @param {{ y1: number, V1: number, Q1: number, W1: number, Q2: number, W2: number, y0: number, S1?: number, D50_mm: number }} p
 */
export function contractionScour(p) {
  const Vc = criticalVelocity(p.y1, p.D50_mm);
  const clear = contractionClearWater({ Q: p.Q2, W: p.W2, y0: p.y0, D50_mm: p.D50_mm });
  if (!(p.V1 > Vc)) return { regime: "clear", Vc, V1: p.V1, clearWater: clear, liveBed: null, value: clear.ys, governs: "clear" };
  const live = contractionLiveBed(p);
  return { regime: "live", Vc, V1: p.V1, clearWater: clear, liveBed: live, value: Math.min(live.ys, clear.ys), governs: live.ys <= clear.ys ? "live" : "clear" };
}

// ------------------------------------------------------------------ piers (§7.2, §7.4, §7.11)

/** K1 of HEC-18 Table 7.1 (p. 7.4) for the pier shapes of MC-V3 Tabla 3.707.402.A. */
export const PIER_K1 = {
  circular: 1.0, rectangular: 1.1, rectangular_semicircular: 1.0, rectangular_redondeado: 1.0, nariz_semicircular_cola_triangular: 1.0,
  eliptica: 1.0, lenticular: 0.9, rectangular_nariz_triangular: 0.9, piramidal_angostandose: 1.0, piramidal_invertida: 1.1,
};
const ROUND = new Set(["circular", "rectangular_semicircular", "rectangular_redondeado", "nariz_semicircular_cola_triangular", "eliptica"]);

/** K2 for the angle of attack (eq. 7.4, p. 7.4): (cos θ + (L/a) sin θ)^0.65, L/a ≤ 12. */
export function pierK2(a, L, skew_deg) {
  const t = ((skew_deg ?? 0) * Math.PI) / 180;
  return Math.pow(Math.cos(t) + Math.min((L ?? a) / a, 12) * Math.sin(t), 0.65);
}

/**
 * Wide-pier factor Kw (eqs. 7.20–7.21, p. 7.10), when y/a < 0.8, a/D50 > 50 and Fr < 1; else 1.
 * Kw = 2.58 (y/a)^0.34 Fr^0.65 for V/Vc < 1, 1.0 (y/a)^0.13 Fr^0.25 for V/Vc ≥ 1 (never above 1).
 */
export function wideFactor({ a, y1, Fr, V1, Vc, D50_mm }) {
  if (!(y1 / a < 0.8 && a / (D50_mm / 1000) > 50 && Fr < 1)) return { Kw: 1, applies: false };
  const Kw = V1 / Vc < 1 ? 2.58 * Math.pow(y1 / a, 0.34) * Math.pow(Fr, 0.65) : 1.0 * Math.pow(y1 / a, 0.13) * Math.pow(Fr, 0.25);
  return { Kw: Math.min(1, Kw), applies: true };
}

/**
 * Coarse-bed pier scour (eq. 7.34, p. 7.37), clear-water with D50 ≥ 20 mm and σ = D84/D50 ≥ 1.5:
 * ys = 1.1 K1 K2 a^0.62 y1^0.38 tanh(H² / (1.97 σ^1.5)), H = V1 / √(g (Sg − 1) D50).
 */
export function pierScourCoarse({ a, y1, V1, K1 = 1, K2 = 1, D50_mm, D84_mm, Sg = 2.65 }) {
  const sigma = D84_mm / D50_mm, H = V1 / Math.sqrt(G * (Sg - 1) * (D50_mm / 1000));
  return { ys: 1.1 * K1 * K2 * Math.pow(a, 0.62) * Math.pow(y1, 0.38) * Math.tanh((H * H) / (1.97 * Math.pow(sigma, 1.5))), sigma, H };
}

/**
 * Local scour at a pier by HEC-18 (eq. 7.1, p. 7.3): ys/y1 = 2.0 K1 K2 K3 Kw (a/y1)^0.65 Fr1^0.43, with y1 and
 * V1 directly upstream of the pier. K1 is 1 for angles of attack over 5° (Table 7.1 note 1). For round-nose
 * piers aligned with the flow the result is capped at 2.4a (Fr ≤ 0.8) or 3.0a (eq. 7.2), as HEC-RAS does.
 * In clear-water with a coarse bed (D50 ≥ 20 mm, σ ≥ 1.5) the coarse-bed equation 7.34 replaces it (§7.11).
 * @param {{ a: number, L?: number, y1: number, V1: number, shape?: string, skew_deg?: number, K3?: number, D50_mm: number, D84_mm?: number }} p
 */
export function pierScourHec18(p) {
  const shape = p.shape ?? "circular";
  const skew = p.skew_deg ?? 0;
  const K1 = skew > 5 ? 1 : PIER_K1[shape] ?? 1;
  const K2 = pierK2(p.a, p.L, skew), K3 = p.K3 ?? 1.1;
  const Fr = p.V1 / Math.sqrt(G * p.y1);
  const Vc = criticalVelocity(p.y1, p.D50_mm);
  const w = wideFactor({ a: p.a, y1: p.y1, Fr, V1: p.V1, Vc, D50_mm: p.D50_mm });
  const csu = 2.0 * K1 * K2 * K3 * w.Kw * Math.pow(p.a / p.y1, 0.65) * Math.pow(Fr, 0.43) * p.y1;
  const capped = ROUND.has(shape) && skew <= 5;
  const cap = capped ? (Fr <= 0.8 ? 2.4 : 3.0) * p.a : Infinity;
  let value = Math.min(csu, cap), method = csu > cap ? `CSU limitada a ${Fr <= 0.8 ? 2.4 : 3.0}·a` : "CSU (ec. 7.1)", coarse = null;
  if (p.V1 < Vc && p.D50_mm >= 20 && p.D84_mm && p.D84_mm / p.D50_mm >= 1.5) {
    coarse = pierScourCoarse({ a: p.a, y1: p.y1, V1: p.V1, K1, K2, D50_mm: p.D50_mm, D84_mm: p.D84_mm });
    value = coarse.ys; method = "lecho grueso (ec. 7.34)";
  }
  return { ys: value, csu, cap: Number.isFinite(cap) ? cap : null, coarse, K1, K2, K3, Kw: w.Kw, wide: w.applies, Fr, Vc, clearWater: p.V1 < Vc, method };
}

// ------------------------------------------------------------------ abutments (§8.6)

/** K1 of HEC-18 Table 8.1 (p. 8.6) for the abutment types of MC-V3 Tabla 3.707.403.B, and the NCHRP 24-20 family. */
export const ABUTMENT_HEC18 = {
  pared_vertical: { K1: 1.0, nchrp: "wingwall" },
  pared_vertical_nariz_semicircular: { K1: 0.82, nchrp: "wingwall" },
  pared_vertical_alas_tendidas: { K1: 0.82, nchrp: "wingwall" },
  talud_1_2: { K1: 0.55, nchrp: "spill" }, talud_1_1: { K1: 0.55, nchrp: "spill" }, "talud_1.5_1": { K1: 0.55, nchrp: "spill" }, talud_2_1: { K1: 0.55, nchrp: "spill" },
};

/**
 * Froehlich (eq. 8.1, p. 8.7): ys/ya = 2.27 K1 K2 (L'/ya)^0.43 Fr^0.61 + 1, K2 = (θ/90)^0.13, Fr = Ve/√(g ya), Ve = Qe/Ae.
 * @param {{ L: number, ya: number, Ve: number, K1?: number, skew_deg?: number }} p
 */
export function abutmentFroehlich(p) {
  const K2 = Math.pow((p.skew_deg ?? 90) / 90, 0.13), Fr = p.Ve / Math.sqrt(G * p.ya);
  return { ys: p.ya * (2.27 * (p.K1 ?? 1) * K2 * Math.pow(p.L / p.ya, 0.43) * Math.pow(Fr, 0.61) + 1), K2, Fr };
}

/** HIRE (eq. 8.2, p. 8.7), for L/y1 > 25: ys/y1 = 4 Fr^0.33 (K1/0.55) K2. */
export function abutmentHIRE(p) {
  const K2 = Math.pow((p.skew_deg ?? 90) / 90, 0.13), Fr = p.V1 / Math.sqrt(G * p.y1);
  return { ys: p.y1 * 4 * Math.pow(Fr, 0.33) * ((p.K1 ?? 1) / 0.55) * K2, K2, Fr };
}

// NCHRP 24-20 amplification factors, HEC-18 Figures 8.9–8.12 (pp. 8.11, 8.12, 8.14, 8.15): the solid
// (design) curves, digitized from the figures (±0.02); linear in ln(q2/q1), held beyond the last point.
const QA = [1.0, 1.02, 1.04, 1.06, 1.08, 1.1, 1.15, 1.2, 1.25, 1.3, 1.35, 1.4, 1.45, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0, 2.25, 2.5, 2.75, 3.0];
const QB = [...QA, 3.5, 4.0, 4.5, 5.0];
export const NCHRP_CURVES = {
  A: {
    spill: [QA, [1.2, 1.324, 1.451, 1.521, 1.568, 1.603, 1.65, 1.67, 1.675, 1.678, 1.65, 1.61, 1.542, 1.455, 1.333, 1.274, 1.232, 1.203, 1.179, 1.145, 1.125, 1.111, 1.102]],
    wingwall: [QA, [1.2, 1.294, 1.419, 1.503, 1.565, 1.612, 1.692, 1.733, 1.752, 1.754, 1.741, 1.711, 1.669, 1.618, 1.513, 1.421, 1.347, 1.29, 1.243, 1.167, 1.127, 1.107, 1.101]],
  },
  B: {
    spill: [QB, [1.0, 1.273, 1.379, 1.522, 1.618, 1.705, 1.871, 1.977, 2.058, 2.112, 2.145, 2.168, 2.179, 2.181, 2.17, 2.137, 2.094, 2.046, 2.004, 1.875, 1.748, 1.626, 1.508, 1.337, 1.232, 1.165, 1.136]],
    wingwall: [QB, [1.0, 2.092, 2.25, 2.397, 2.501, 2.548, 2.613, 2.613, 2.583, 2.541, 2.504, 2.454, 2.411, 2.366, 2.279, 2.195, 2.117, 2.042, 1.975, 1.818, 1.685, 1.571, 1.477, 1.326, 1.226, 1.163, 1.137]],
  },
};

/** Amplification factor αA (live-bed) or αB (clear-water) for "spill" or "wingwall" abutments at q2/q1. */
export function nchrpAlpha(kind, type, ratio) {
  const [xs, ys] = NCHRP_CURVES[kind][type];
  const r = Math.min(Math.max(ratio, 1), xs[xs.length - 1]), x = Math.log(r);
  for (let i = 1; i < xs.length; i++) if (r <= xs[i]) { const a = Math.log(xs[i - 1]), b = Math.log(xs[i]); return ys[i - 1] + ((x - a) / (b - a)) * (ys[i] - ys[i - 1]); }
  return ys[ys.length - 1];
}

/**
 * NCHRP 24-20 (eqs. 8.3–8.6, pp. 8.8–8.12): total scour at the abutment (it includes the contraction scour).
 * Condition (a), L/Bf ≥ 0.75: yc = y1 (q2/q1)^(6/7), ymax = αA yc. Condition (b): yc = (q2/(6.19 D50^(1/3)))^(6/7),
 * ymax = αB yc with αB at q2/q1 (q1 the floodplain unit discharge upstream). ys = ymax − y0.
 * @param {{ condition: "a"|"b", type: "spill"|"wingwall", q1: number, q2: number, y1?: number, y0: number, D50_mm?: number }} p
 */
export function abutmentNCHRP(p) {
  const ratio = p.q2 / p.q1;
  const yc = p.condition === "a" ? p.y1 * Math.pow(ratio, 6 / 7) : Math.pow(p.q2 / (KU_VC * Math.pow(Math.max(p.D50_mm / 1000, D_MIN_M), 1 / 3)), 6 / 7);
  const alpha = nchrpAlpha(p.condition === "a" ? "A" : "B", p.type, ratio);
  const ymax = alpha * yc;
  return { condition: p.condition, ratio, yc, alpha, ymax, ys: Math.max(0, ymax - p.y0) };
}
