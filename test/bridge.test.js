// bridge: the 1D standard-step profile against an independent integration of the gradually varied
// flow equation, the scour formulas of MC-V3 3.707.4 against its own tables and hand calculations,
// and the op end to end (freeboard, pressure flow, flows from an adopted design_flow run).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { run } from "../engine/src/index.js";
import { writeRun } from "../engine/src/run-store.js";
import { importKoi } from "../engine/src/koi.js";
import { MC } from "../engine/src/mc/tables.js";
import { pierK, pierScourCircular, abutmentScour, strips, generalScour, betaOf, xNonCohesive } from "../engine/src/hydraulics/scour.js";
import { tmp, writeCase } from "./helpers.js";

const near = (a, b, tol) => Math.abs(a - b) <= tol;

test("standard step (koi-flow) matches an RK4 integration of the GVF equation in a prismatic channel", async () => {
  const { ejeRemanso } = await importKoi("js/koi/hidraulica/remanso.js");
  const b = 20, n = 0.03, S0 = 0.001, Q = 60, L = 3000, dz = 25, g = 9.81;
  const sec = (x) => ({ station: x, pts: [{ s: 0, z: 30 - S0 * x + 10 }, { s: 0, z: 30 - S0 * x }, { s: b, z: 30 - S0 * x }, { s: b, z: 30 - S0 * x + 10 }] });
  const secs = Array.from({ length: L / dz + 1 }, (_, i) => sec(i * dz));
  const yd = 3.5; // downstream depth above normal → M1 backwater curve
  const zEnd = 30 - S0 * L;
  const prof = ejeRemanso(secs, { Q, n, regimen: "sub", wseAguasAbajo: zEnd + yd, Cc: 0, Ce: 0 });
  // dy/dx = (S0 − Sf)/(1 − Fr²) with x downstream; integrated upstream (ξ = −x) from the downstream end, RK4, h = 1 m
  const f = (y) => { const A = b * y, P = b + 2 * y, R = A / P, Sf = (Q * n / (A * R ** (2 / 3))) ** 2, Fr2 = Q * Q * b / (g * A ** 3); return -(S0 - Sf) / (1 - Fr2); };
  let y = yd;
  for (let x = 0; x < L; x += 1) { const k1 = f(y), k2 = f(y + 0.5 * k1), k3 = f(y + 0.5 * k2), k4 = f(y + k3); y += (k1 + 2 * k2 + 2 * k3 + k4) / 6; }
  const yUp = prof.perfil[0].WSE - 30;
  assert.ok(near(yUp, y, 0.01), `upstream depth: standard step ${yUp.toFixed(4)} vs RK4 ${y.toFixed(4)}`);
});

test("pier and abutment factors reproduce the MC tables; formulas by hand", () => {
  const T = MC.scour;
  T.pier.Kd.b_over_D50.forEach((r, i) => {
    const kd = pierK({ width_m: r * 0.01, D50_mm: 10 }).factors.Kd;
    assert.ok(near(kd, T.pier.Kd.ettema_values[i], 0.015), `Kd(b/D50=${r}) ${kd.toFixed(3)} vs Tabla 3.707.402.D ${T.pier.Kd.ettema_values[i]}`);
  });
  T.abutment.Kphi_table.phi_deg.forEach((phi, i) => {
    const k = abutmentScour({ L: 30, h: 1, V: 1, skew_deg: phi }).Kphi;
    assert.ok(near(k, T.abutment.Kphi_table.froelich[i], 0.01), `Kφ(${phi}°) ${k.toFixed(3)} vs Froelich column`);
  });
  assert.equal(betaOf(100), 1); assert.equal(betaOf(10), 0.9); assert.equal(xNonCohesive(1), 0.40);
  const p = pierScourCircular(1.5, 3, 0.4);
  assert.ok(near(p.BNSh, 2 * Math.tanh(2) * 1.5, 1e-12) && near(p.EDE, 2 * 2 ** 0.35 * 1.5, 1e-12) && p.chosen === "BNSh");
  assert.equal(pierScourCircular(1.5, 3, 0.8).chosen, "EDE");
  const a = abutmentScour({ L: 10, h: 3, V: 2, type: "talud_1_1" });
  assert.ok(near(a.melville, 2 * 0.5 * Math.sqrt(10 / 3) * 3, 1e-12), "Melville, 1 ≤ L/h < 25");
});

test("strips carry Q and general scour follows ecs. 3.707.405(2).5 and (2).7 by hand", () => {
  const pts = [{ s: 0, z: 5 }, { s: 10, z: 0 }, { s: 40, z: 0 }, { s: 50, z: 5 }];
  const st = strips(pts, 3, 300, 10);
  assert.ok(near(st.reduce((a, x) => a + x.q * x.B, 0), 300, 1e-9));
  const s = st[5], r = generalScour(s, { T: 100, D50_mm: 20 });
  assert.ok(near(r.hLL, (s.q / (0.68 * 1 * 20 ** 0.28 * 1)) ** (1 / (xNonCohesive(20) + 1)), 1e-12));
  assert.ok(near(r.hNeill, (s.q / (1.81 * Math.sqrt(9.81) * 0.02 ** 0.33)) ** 0.855, 1e-12));
  assert.ok(r.hNeill > r.hLL, "Neill gives deeper scour than Lischtvan-Lebediev (3.707.405(3))");
});

const valley = (lowChord, piers = [{ s: 45, width_m: 1.2, length_m: 6, shape: "rectangular_redondeado" }]) => {
  const sec = (st) => ({ station: st, pts: [{ s: 0, z: 106 - 0.002 * st }, { s: 20, z: 101.5 - 0.002 * st }, { s: 30, z: 100 - 0.002 * st }, { s: 60, z: 100 - 0.002 * st }, { s: 70, z: 101.5 - 0.002 * st }, { s: 90, z: 106 - 0.002 * st }] });
  const S = [0, 100, 200, 300, 400].map(sec); S[2].bridge = true;
  return { sections: S, n: 0.035, lowChord_m: lowChord, deckTop_m: lowChord + 1.1, piers, abutments: [{ side: "left", length_m: 8, type: "talud_1.5_1" }], bed: { D50_mm: 25, D84_mm: 80 } };
};
const caseOf = (bridge, adopted) => ({ contract: "hidro/0.1", name: "Puente", structure: { type: "bridge", roadCategory: "collector" }, inputs: { bridge }, ...(adopted ? { adopted } : {}) });

test("bridge op: flows from the adopted design_flow (T 100/150), freeboard 1,0/0,30 m, piers raise the water", async () => {
  const d = tmp();
  const { manifest } = writeRun({
    store: join(d, ".nxh", "runs"), op: "design_flow", caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from("{}") },
    result: { op: "design_flow", values: [{ id: "q_design_T100", value: 180 }, { id: "q_design_T150", value: 240 }] },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  });
  const ad = { design_flow: { runId: manifest.runId, justification: "HU sintético" } };
  const out = await run("bridge", writeCase(d, caseOf(valley(104.5), ad)));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.deepEqual(out.result.cases.map((c) => [c.kind, c.T, c.Q]), [["design", 100, 180], ["verification", 150, 240]]);
  const fb = Object.fromEntries(out.result.checks.map((c) => [c.id, c]));
  assert.equal(fb.freeboard_design.limit, 1.0); assert.equal(fb.freeboard_verification.limit, 0.3);
  assert.equal(out.result.compliant, true);
  const noPiers = await run("bridge", writeCase(d, caseOf(valley(104.5, []), ad), "np.hidro.json"));
  assert.ok(out.result.cases[0].wse > noPiers.result.cases[0].wse, "the pier obstructs the section");
  assert.ok(out.result.cases[0].piers[0].local > 0);
});

test("bridge op: a low deck goes to pressure flow and fails the freeboard", async () => {
  const d = tmp();
  const out = await run("bridge", writeCase(d, caseOf({ ...valley(101.6), Q: { design: 180, verification: 240 } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.flags.some((f) => f.code === "pressure_flow"));
  assert.equal(out.result.compliant, false);
  assert.ok(out.result.cases[0].freeboard < 1);
});

test("bridge op: n by subsection (overbanks rougher than the channel) raises the water and splits Q", async () => {
  const d = tmp();
  const base = { ...valley(104.5), Q: { design: 180, verification: 240 } };
  const banks = (s) => ({ ...s, banks: [30 - 0, 60] });
  const comp = { ...base, n: { left: 0.06, channel: 0.035, right: 0.06 }, sections: base.sections.map(banks) };
  const a = await run("bridge", writeCase(d, caseOf(base), "u.hidro.json"));
  const b = await run("bridge", writeCase(d, caseOf(comp), "c.hidro.json"));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.ok(!b.result.flags.some((f) => f.code === "single_n") && a.result.flags.some((f) => f.code === "single_n"));
  const c = b.result.cases[0];
  assert.ok(c.wse > a.result.cases[0].wse, "rougher overbanks → higher water at the bridge");
  assert.ok(c.alpha > 1 && Math.abs(c.split.reduce((s, x) => s + x.Q, 0) - 180) < 1e-6);
  assert.ok(c.split.find((x) => x.zone === "channel").V > c.split.find((x) => x.zone === "left").V);
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, n: comp.n }), "bad.hidro.json"));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error), /banks/);
});

test("strips: with n by station each strip carries its conveyance; uniform n is ec. 3.707.405(2).6", () => {
  const pts = [{ s: 0, z: 5 }, { s: 10, z: 0 }, { s: 40, z: 0 }, { s: 50, z: 5 }];
  const u = strips(pts, 3, 300, 10), v = strips(pts, 3, 300, 10, () => 0.04);
  u.forEach((x, i) => assert.ok(near(x.q, v[i].q, 1e-9)));
  const w = strips(pts, 3, 300, 10, (s) => (s < 10 || s > 40 ? 0.08 : 0.03));
  assert.ok(near(w.reduce((a, x) => a + x.q * x.B, 0), 300, 1e-9));
  assert.ok(w[0].q < u[0].q && w[5].q > u[5].q, "rough banks carry less, the channel more");
});
