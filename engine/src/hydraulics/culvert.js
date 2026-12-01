// Culvert hydraulics — MC-V3 3.703.3 (procedure taken by the MC from FHWA HDS-5 and HYDRAIN).
//   inlet control:  ec. 3.703.303(1).1, FHWA 5th-degree polynomials of Tabla 3.703.303.A (codes 1–10),
//                   slope term +0,7·i for the mitered inlet (HDS-5 App. A)
//   outlet control: barrel full at the outlet → ecs. 3.703.304(1).1 and 3.703.304(2).1 (H1 = TW or
//                   max(TW, (hc + D)/2)); partly full → energy balance over the water-surface profile
//                   in the barrel (HDS-5 §3.2), or the approximate method when it is larger and valid
//                   (He ≥ 0,75·D, 3.703.304(2))
//   outlet velocity: 3.703.301(4) — normal depth (inlet control, or a steep barrel with a free
//                   outlet) or the flow area at the outlet
//   He = the larger of the two; the control is the one that gives it (3.703.301).
// SI units: Q m³/s, D (diameter or box height) m, B m, L m, slope m/m. Per barrel; identical
// barrels in parallel share the headwater and each carries Q/N.

import { MC } from "../mc/tables.js";

const G = 9.81;
const T = MC.culverts;
export const INLET_CODES = T.inlet_polynomial.codes;

/** Flow area, top width and wetted perimeter at depth y. */
export function section(shape, y, { D, B }) {
  y = Math.max(0, Math.min(y, D));
  if (shape === "box") return { A: B * y, T: B, P: B + 2 * y };
  const r = D / 2, th = 2 * Math.acos(Math.max(-1, Math.min(1, (r - y) / r)));
  return { A: (r * r / 2) * (th - Math.sin(th)), T: Math.max(2 * r * Math.sin(th / 2), 1e-9), P: Math.max(r * th, 1e-9) };
}
export const fullArea = (shape, g) => (shape === "box" ? g.B * g.D : Math.PI * g.D ** 2 / 4);
export const fullRadius = (shape, g) => fullArea(shape, g) / (shape === "box" ? 2 * (g.B + g.D) : Math.PI * g.D);

/** Critical depth (capped at D). Box: ec. 3.703.304(2).2, hc = 0,467·(Q/B)^(2/3). */
export function criticalDepth(shape, Q, g) {
  if (Q <= 0) return 0;
  if (shape === "box") return Math.min(0.467 * (Q / g.B) ** (2 / 3), g.D);
  let lo = 1e-6, hi = g.D * 0.9999;
  const f = (y) => { const s = section(shape, y, g); return (s.A ** 3) / s.T - (Q * Q) / G; };
  if (f(hi) < 0) return g.D;
  for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (f(m) < 0) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

/** Normal depth in the barrel (Manning); D when the barrel flows full. */
export function normalDepth(shape, Q, g, n, S) {
  if (Q <= 0 || S <= 0) return null;
  const q = (y) => { const s = section(shape, y, g); return (1 / n) * s.A * (s.A / s.P) ** (2 / 3) * Math.sqrt(S); };
  if (q(g.D * 0.9999) < Q) return g.D;
  let lo = 1e-6, hi = g.D * 0.9999;
  for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (q(m) < Q) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

// Slope term of the inlet-control equation: −0,5·i (ec. 3.703.303(1).1), except mitered inlets,
// where FHWA HDS-5 (2012, Appendix A, eqs. A.1–A.3, Ks) uses +0,7·i. Code 5 is the mitered CMP.
const MITERED = new Set(["5"]);
export const slopeCoefficient = (code) => (MITERED.has(String(code)) ? 0.7 : -0.5);

/** Inlet control headwater, ec. 3.703.303(1).1. */
export function inletControl(code, Q, g, S) {
  const k = INLET_CODES[String(code)];
  const F = k.shape === "box" ? Q / (g.B * g.D ** 1.5) : Q / g.D ** 2.5;
  const x = T.inlet_polynomial.z * F;
  const [a, b, c, d, e, f] = k.c;
  const HeD = a + b * x + c * x ** 2 + d * x ** 3 + e * x ** 4 + f * x ** 5 + slopeCoefficient(code) * S;
  const [lo, hi] = T.inlet_polynomial.valid_he_over_d;
  return { He: HeD * g.D, HeD, F, inRange: HeD >= lo && HeD <= hi };
}

/** Outlet control headwater by the approximate method, ecs. 3.703.304(1).1 and 3.703.304(2).1. */
export function outletControl(shape, Q, g, { n, L, S, Ke, TW, hc }) {
  const A = fullArea(shape, g), R = fullRadius(shape, g), V = Q / A;
  const H = (1 + Ke + (19.6 * n * n * L) / R ** 1.33) * (V * V) / 19.6;
  const H1 = TW >= g.D ? TW : Math.max(TW, (Math.min(hc, g.D) + g.D) / 2);
  return { He: H1 + H - L * S, H, H1, Vfull: V };
}

/**
 * Outlet control headwater from the energy balance along the barrel with its water-surface profile
 * (FHWA HDS-5, 2012, §3.2 "outlet control": HW = energy at the inlet inside the barrel + entrance
 * loss, the barrel losses being friction over the actual profile; the "backwater calculation" that
 * MC-V3 3.703.304(2) asks for below He = 0,75·D). The profile starts at the outlet with the
 * tailwater if it is above the crown (pressure head TW), else with max(TW, hc) — HDS-5 outlet
 * depth — and is marched upstream (direct step on the subcritical branch). Where the specific
 * energy falls below critical (steep barrel, S2) the section is critical: the inlet then sees
 * critical depth and HW = Ec + Ke·Vc²/2g, the same convention as HEC-RAS and HY-8.
 */
export function outletProfile(shape, Q, g, { n, L, S, Ke, TW, hc }) {
  const D = g.D, Af = fullArea(shape, g), Rf = fullRadius(shape, g), Vf = Q / Af;
  const hv = (A) => (Q / A) ** 2 / (2 * G);
  const Ec = hc >= D ? D + hv(Af) : hc + hv(section(shape, hc, g).A);
  const Efull = D + hv(Af);
  const sf = (st) => st.full ? (n * Vf) ** 2 / Rf ** (4 / 3) : (() => { const s = section(shape, st.y, g); return (n * Q / s.A) ** 2 / (s.A / s.P) ** (4 / 3); })();
  // state from the specific energy above the local invert
  const state = (Es) => {
    if (Es >= Efull) return { full: true, y: D, A: Af, Es };
    if (hc >= D || Es <= Ec) return hc >= D ? { full: true, y: D, A: Af, Es: Efull } : { critical: true, y: hc, A: section(shape, hc, g).A, Es: Ec };
    let lo = hc, hi = D * 0.99999;
    for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (m + hv(section(shape, m, g).A) < Es) lo = m; else hi = m; }
    const y = (lo + hi) / 2;
    return { y, A: section(shape, y, g).A, Es };
  };
  let st;
  if (TW >= D) st = { full: true, y: D, A: Af, Es: TW + hv(Af) };
  else { const y0 = Math.min(Math.max(TW, hc), D); st = y0 >= D ? state(Efull) : state(y0 + hv(section(shape, y0, g).A)); }
  const yOut = st.y;
  const N = 400, dx = L / N;
  let H = st.Es, fullLength = 0, critical = !!st.critical; // H: energy above the outlet invert
  for (let i = 1; i <= N; i++) {
    const z = S * dx * i, s0 = sf(st);
    let up = state(H + s0 * dx - z);
    up = state(H + 0.5 * (s0 + sf(up)) * dx - z);
    H = up.Es + z;
    if (up.full) fullLength += dx;
    critical = !!up.critical;
    st = up;
  }
  const He = st.Es + Ke * hv(st.A);
  return { He, yIn: st.y, yOut, fullLength, criticalInlet: critical, inletFull: !!st.full };
}

/**
 * One flow through the culvert.
 * @param {{ shape: "circular"|"box", code: string|number, D: number, B?: number, barrels?: number,
 *           L: number, S: number, n: number, Ke: number, TW?: number }} c  @param {number} Q total flow
 */
export function culvertFlow(c, Q) {
  const N = Math.max(1, c.barrels ?? 1), Qb = Q / N;
  const g = { D: c.D, B: c.shape === "box" ? c.B : c.D };
  const TW = c.TW ?? 0;
  const hc = criticalDepth(c.shape, Qb, g);
  const hn = normalDepth(c.shape, Qb, g, c.n, c.S);
  const ic = inletControl(c.code, Qb, g, c.S);
  const opt = { n: c.n, L: c.L, S: c.S, Ke: c.Ke, TW, hc };
  const oc = outletControl(c.shape, Qb, g, opt);
  // outlet control: the MC approximate method when the barrel is full at the outlet (it is then the
  // exact energy balance); partly full, the profile in the barrel, or the approximate method if it
  // is larger and inside its range (He ≥ 0,75·D, 3.703.304(2)) — never below what the MC accepts
  const partly = TW < g.D && hc < g.D;
  const pr = partly ? outletProfile(c.shape, Qb, g, opt) : null;
  let HeOutlet = oc.He, outletMethod = "full";
  if (partly) {
    const approxValid = oc.He >= 0.75 * g.D;
    if (approxValid && oc.He >= pr.He) outletMethod = "approx";
    else { HeOutlet = pr.He; outletMethod = pr.criticalInlet ? "profile_critical_inlet" : "profile"; }
  }
  const control = ic.He >= HeOutlet ? "inlet" : "outlet";
  const He = Math.max(ic.He, HeOutlet);
  const steep = hn != null && hn < hc;
  // 3.703.301(4): inlet control → normal depth; outlet control → critical depth, tailwater below
  // the crown, or the full section. A steep barrel with the outlet free runs supercritical to the
  // outlet whatever control sets the headwater: normal depth (ec. 3.703.301(4).1, HDS-5 §3.3)
  let yOut;
  if (control === "inlet" || (steep && TW < g.D)) yOut = hn ?? hc;
  else yOut = TW >= g.D ? g.D : Math.max(hc, TW);
  const Aout = yOut >= g.D ? fullArea(c.shape, g) : section(c.shape, yOut, g).A;
  return {
    Q, Qbarrel: Qb, barrels: N, He, control, HeInlet: ic.He, HeOutlet, HeOutletApprox: oc.He, HeOutletProfile: pr?.He ?? null,
    outletMethod, HeD: He / g.D, inletInRange: ic.inRange, steep,
    hc, hn, TW, yOut, Vout: Qb / Aout, Vfull: oc.Vfull, H: oc.H, H1: oc.H1,
  };
}

/** Maximum headwater of Tabla 3.703.301.A (pipes and boxes), capped at the SAP edge − 0,30 m. */
export function heMax({ shape, D, stream, check, sapAboveInvert }) {
  const add = stream === "canal" ? 0 : check === "verification" ? 0.6 : 0.3;
  const table = D + add;
  const sap = Number.isFinite(sapAboveInvert) ? sapAboveInvert - T.he_max.sap_margin_m : Infinity;
  return { value: Math.min(table, sap), table, sap: Number.isFinite(sap) ? sap : null, governedBy: sap < table ? "SAP − 0,30 m" : "Tabla 3.703.301.A",
    rule: `${stream === "canal" ? "canal" : `cauce natural, ${check === "verification" ? "verificación" : "diseño"}`}: ${shape === "box" ? "H" : "D"}${add ? ` + ${add}` : ""} m` };
}
