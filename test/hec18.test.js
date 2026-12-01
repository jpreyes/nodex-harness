// HEC-18 scour contrast (engine/src/hydraulics/hec18.js) against the worked examples published in
// FHWA HEC-18 "Evaluating Scour at Bridges", 5th edition (Arneson et al. 2012, FHWA-HIF-12-003).
// Page numbers are those printed in the manual. The examples are in US units with SI in brackets;
// where only feet are reliable the inputs are converted (1 ft = 0.3048 m) and compared in feet.
import test from "node:test";
import assert from "node:assert/strict";
import {
  criticalVelocity, fallVelocity, k1Of, contractionLiveBed, contractionClearWater, contractionScour,
  pierScourHec18, pierScourCoarse, pierK2, wideFactor, abutmentFroehlich, abutmentHIRE, abutmentNCHRP, nchrpAlpha,
} from "../engine/src/hydraulics/hec18.js";

const near = (a, b, tol) => Math.abs(a - b) <= tol;
const ft = 0.3048;

test("§6.6.1 Example 1 (p. 6.13): live-bed contraction scour, Vc, V*/ω and k1", () => {
  // Q = 773 m³/s in the channel, W1 = 98.2 m, y1 = 2.62 m, S = 0.004, W2 = 122 ft − 3 piers × 15 in = 118.25 ft, y0 = 2.16 m, D50 = 0.7 mm
  assert.ok(near(criticalVelocity(2.62, 0.7), 0.65, 0.01), "Vc = 0.65 m/s (2.11 ft/s)");
  assert.ok(near(fallVelocity(0.7), 0.10, 0.006), "ω = 0.10 m/s for 0.7 mm");
  const r = contractionLiveBed({ y1: 2.62, Q1: 773, W1: 98.2, Q2: 773, W2: 118.25 * ft, y0: 2.16, S1: 0.004, D50_mm: 0.7 });
  assert.ok(near(r.Vstar, 0.32, 0.005) && r.VstarOverOmega > 2 && r.k1 === 0.69, "V* = 0.32 m/s, V*/ω ≈ 3.2 → k1 = 0.69");
  assert.ok(near(r.y2, 5.24, 0.03), `y2 = 5.24 m (17.2 ft): ${r.y2.toFixed(3)}`);
  assert.ok(near(r.ys, 3.08, 0.03), `ys = 3.08 m (10.1 ft): ${r.ys.toFixed(3)}`);
  assert.deepEqual([k1Of(0.3), k1Of(1), k1Of(2.5)], [0.59, 0.64, 0.69]);
});

test("§6.6.2 Example 2 (p. 6.14): clear-water check of Example 1, the smaller governs", () => {
  // Dm = 1.25 D50 rounded in the example to 0.0030 ft
  const cw = contractionClearWater({ Q: 773, W: 118.25 * ft, y0: 2.16, D50_mm: (0.0030 * ft * 1000) / 1.25 });
  assert.ok(near(cw.y2 / 21.12, 1, 0.01), `y2 = 21.12 m (69.31 ft): ${cw.y2.toFixed(2)}`);
  const c = contractionScour({ y1: 2.62, V1: 773 / (2.62 * 98.2), Q1: 773, W1: 98.2, Q2: 773, W2: 118.25 * ft, y0: 2.16, S1: 0.004, D50_mm: 0.7 });
  assert.equal(c.regime, "live");
  assert.equal(c.governs, "live");
  assert.ok(near(c.value, 3.08, 0.03), "live-bed 3.08 m < clear-water: the sediment transport limits the scour");
});

test("§6.6.3 Example 3 (p. 6.14): clear-water contraction scour at a relief bridge", () => {
  const r = contractionClearWater({ Q: 368, W: 91.4, y0: 1.95, D50_mm: 0.24 });
  assert.ok(near(r.Dm, 0.0003, 1e-9));
  assert.ok(near(r.y2, 6.89, 0.02), `y2 = 6.89 m (22.6 ft): ${r.y2.toFixed(3)}`);
  assert.ok(near(r.ys, 4.94, 0.02), "ys = 4.94 m (16.2 ft)");
  // the example takes clear water by judgment (floodplain, vegetation; §6.2 case 3), not by the Vc check:
  // with V = 1.71 ft/s over 0.24 mm sand the check would say live bed, so the op reports both regimes' depths
  const c = contractionScour({ y1: 1.95, V1: 1.71 * ft, Q1: 368, W1: 91.4, Q2: 368, W2: 91.4, y0: 1.95, D50_mm: 0.24 });
  assert.ok(near(c.clearWater.ys, 4.94, 0.02));
});

test("§7.10.1 Example 1 (p. 7.27): pier scour, round nose; the 2.4a rule of thumb of eq. 7.2", () => {
  const r = pierScourHec18({ a: 1.22, L: 18, y1: 3.12, V1: 3.36, shape: "rectangular_semicircular", D50_mm: 0.32 });
  assert.ok(near(r.Fr, 0.61, 0.005) && r.K1 === 1 && r.K2 === 1 && r.K3 === 1.1 && r.Kw === 1);
  assert.ok(near(r.csu / 3.12, 0.97, 0.01), `ys/y1 = 0.97 (Fr rounded to 0.61 in the example): ${(r.csu / 3.12).toFixed(3)}`);
  assert.ok(near(r.csu, 9.9 * ft, 0.03), "ys = 9.9 ft (3.0 m)");
  assert.ok(near(r.ys, 2.4 * 1.22, 1e-9) && /2,4|2\.4/.test(r.method), "capped at 2.4a = 9.6 ft (the example's check)");
});

test("§7.10.2 Example 2 (p. 7.28): angle of attack 20°, L/a capped at 12", () => {
  assert.ok(near(pierK2(4.0, 59, 20), 2.86, 0.005), "K2 = (cos 20 + 12 sin 20)^0.65 = 2.86");
  const r = pierScourHec18({ a: 1.22, L: 18, y1: 3.12, V1: 3.36, shape: "rectangular", skew_deg: 20, D50_mm: 0.32 });
  assert.equal(r.K1, 1, "K1 = 1 for angles over 5°");
  assert.equal(r.cap, null, "no cap for a skewed pier");
  assert.ok(near(r.ys, 8.6, 0.05), `ys = 8.6 m (28.3 ft): ${r.ys.toFixed(3)}`);
});

test("§7.11 example application (p. 7.37): coarse-bed pier scour, eq. 7.34", () => {
  const c = pierScourCoarse({ a: 1.22, y1: 3.12, V1: 3.36, D50_mm: 150, D84_mm: 255 });
  assert.ok(near(c.sigma, 1.70, 0.005) && near(c.H, 2.16, 0.01));
  assert.ok(near(c.ys, 1.51, 0.01), `ys = 1.51 m (5.0 ft): ${c.ys.toFixed(3)}`);
  const r = pierScourHec18({ a: 1.22, y1: 3.12, V1: 3.36, shape: "circular", D50_mm: 150, D84_mm: 255 });
  assert.ok(near(r.Vc, 4.0, 0.03) && r.clearWater, "Vc = 4.0 m/s (13.0 ft/s) > V1: clear water");
  assert.ok(near(r.ys, 1.51, 0.01) && /7\.34/.test(r.method), "with D50 ≥ 20 mm and σ ≥ 1.5 the coarse-bed equation governs");
  // without D84 (σ unknown) the op falls back to eq. 7.1
  assert.match(pierScourHec18({ a: 1.22, y1: 3.12, V1: 3.36, shape: "circular", D50_mm: 150 }).method, /CSU/);
});

test("§7.4 wide piers (p. 7.10): Kw only with y/a < 0.8, a/D50 > 50 and subcritical flow", () => {
  const w = wideFactor({ a: 10, y1: 4, Fr: 0.3, V1: 1.9, Vc: 2.5, D50_mm: 2 });
  assert.ok(w.applies && near(w.Kw, 2.58 * 0.4 ** 0.34 * 0.3 ** 0.65, 1e-12), "eq. 7.20 for V/Vc < 1");
  const l = wideFactor({ a: 10, y1: 4, Fr: 0.3, V1: 3, Vc: 2.5, D50_mm: 2 });
  assert.ok(near(l.Kw, 0.4 ** 0.13 * 0.3 ** 0.25, 1e-12), "eq. 7.21 for V/Vc ≥ 1");
  assert.equal(wideFactor({ a: 2, y1: 4, Fr: 0.3, V1: 1, Vc: 2, D50_mm: 2 }).applies, false, "y/a ≥ 0.8");
});

test("§8.7.1 Example 1 (p. 8.20): Froehlich, vertical wall with wingwalls, 70° embankment", () => {
  const r = abutmentFroehlich({ L: 42 * ft, ya: 3.5 * ft, Ve: 3.65 * ft, K1: 0.82, skew_deg: 70 });
  assert.ok(near(r.K2, 0.97, 0.005) && near(r.Fr, 0.34, 0.005));
  assert.ok(near(r.ys / ft, 13.0, 0.1), `ys = 13.0 ft (3.9 m): ${(r.ys / ft).toFixed(2)} ft`);
});

test("§8.7.2 Example 2 (p. 8.22): HIRE, L/y1 = 120 > 25, 110° embankment", () => {
  const r = abutmentHIRE({ y1: 6.2 * ft, V1: 9.9 * ft, K1: 0.82, skew_deg: 110 });
  assert.ok(near(r.Fr, 0.70, 0.005) && near(r.K2, 1.03, 0.005));
  assert.ok(near(r.ys / (6.2 * ft), 5.46, 0.03), `ys/y1 = 5.46: ${(r.ys / (6.2 * ft)).toFixed(3)}`);
  assert.ok(near(r.ys / ft, 33.9, 0.3), "ys = 33.9 ft");
});

test("§8.7.3 Example 3 (p. 8.23): NCHRP 24-20 live-bed, wingwall, αA from Figure 8.10", () => {
  assert.ok(near(nchrpAlpha("A", "wingwall", 1.4), 1.7, 0.03), "αA(1.4) = 1.7 read in the example");
  const r = abutmentNCHRP({ condition: "a", type: "wingwall", q1: 57.0, q2: 78.6, y1: 10.0, y0: 10.0 });
  assert.ok(near(r.yc, 13.3, 0.15), `yc = 13.3 ft: ${r.yc.toFixed(2)}`);
  assert.ok(near(r.ymax, 22.6, 0.3) && near(r.ys, 12.6, 0.3), `ymax = 22.6 ft, ys = 12.6 ft: ${r.ys.toFixed(2)}`);
});

test("§8.7.4 Example 4 (p. 8.23): NCHRP 24-20 clear-water, spill-through, αB from Figure 8.11", () => {
  assert.ok(near(nchrpAlpha("B", "spill", 1.8), 2.1, 0.03), "αB(1.8) = 2.1 read in the example");
  const r = abutmentNCHRP({ condition: "b", type: "spill", q1: 5.7 * ft * ft, q2: 10.1 * ft * ft, y0: 3.5 * ft, D50_mm: 0.3 });
  assert.ok(near(r.yc / ft, 6.6, 0.05), `yc = 6.6 ft (2.0 m): ${(r.yc / ft).toFixed(2)}`);
  assert.ok(near(r.ymax / ft, 13.9, 0.3) && near(r.ys / ft, 10.4, 0.3), `ys = 10.4 ft (3.2 m): ${(r.ys / ft).toFixed(2)}`);
});

test("NCHRP 24-20 curves: shape of Figures 8.9–8.12 (start, peak, tail) and clamping", () => {
  assert.equal(nchrpAlpha("A", "spill", 1), 1.2);
  assert.equal(nchrpAlpha("A", "wingwall", 0.5), 1.2, "q2/q1 < 1 is read at 1");
  assert.ok(near(nchrpAlpha("A", "spill", 1.3), 1.68, 0.02) && near(nchrpAlpha("A", "wingwall", 1.3), 1.75, 0.02), "peaks");
  assert.ok(near(nchrpAlpha("A", "spill", 3), 1.10, 0.01) && near(nchrpAlpha("A", "wingwall", 9), 1.10, 0.01), "tail, held beyond 3");
  assert.ok(near(nchrpAlpha("B", "spill", 2), 2.0, 0.02) && near(nchrpAlpha("B", "wingwall", 2), 1.98, 0.02) && near(nchrpAlpha("B", "wingwall", 3), 1.48, 0.02));
  assert.ok(nchrpAlpha("B", "wingwall", 1.2) > 2.6 && nchrpAlpha("B", "spill", 1.5) > 2.17);
});
