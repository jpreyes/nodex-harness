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
import { tmp, writeCase, manningRect } from "./helpers.js";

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
  // each profile row is a section output table: area, top width, friction slope, critical level and the split by zone
  for (const p of c.profile) {
    assert.ok(p.A > 0 && p.W > 0 && p.R > 0 && p.Sf > 0 && p.alpha >= 1, JSON.stringify(p));
    assert.ok(p.crit > p.bed && p.crit < p.energy, "critical level between the bed and the energy line");
    const z = [p.zones.left, p.zones.channel, p.zones.right].filter(Boolean);
    assert.ok(Math.abs(z.reduce((s, x) => s + x.Q, 0) - 180) < 0.05, "the zones carry the whole flow");
    assert.ok(Math.abs(z.reduce((s, x) => s + x.A, 0) - p.A) < 0.05 * p.A, "and add up to the flow area");
    assert.ok(Math.abs(p.zones.channel.V - p.zones.channel.Q / p.zones.channel.A) < 0.01);
  }
  // subcritical here: the water is above the critical level
  assert.ok(c.profile.every((p) => p.Fr >= 1 || p.wse > p.crit));
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, n: comp.n }), "bad.hidro.json"));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error), /banks/);
});

test("bridge op: downstream.slope sets normal depth at the last section with that slope", async () => {
  const d = tmp(), b = 20, n = 0.03, Q = 80, S = 0.004;
  // prismatic rectangular channel on a 0.001 bed; the boundary slope differs from the bed's on purpose
  const sec = (x) => ({ station: x, pts: [{ s: 0, z: 110 - 0.001 * x }, { s: 0, z: 100 - 0.001 * x }, { s: b, z: 100 - 0.001 * x }, { s: b, z: 110 - 0.001 * x }] });
  const S5 = [0, 100, 200, 300, 400].map(sec); S5[2].bridge = true;
  const w = { sections: S5, n, lowChord_m: 109, deckTop_m: 109.5, bed: { D50_mm: 20 }, Q: { design: Q }, downstream: { slope: S } };
  const out = await run("bridge", writeCase(d, caseOf(w)));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  let lo = 0.01, hi = 10;
  for (let i = 0; i < 100; i++) { const m = (lo + hi) / 2; if (manningRect(b, m, n, S) < Q) lo = m; else hi = m; }
  const yn = (lo + hi) / 2, c = out.result.cases[0];
  assert.ok(near(c.tailwater - (100 - 0.4), yn, 1e-3), `tailwater depth ${(c.tailwater - 99.6).toFixed(4)} vs normal depth ${yn.toFixed(4)}`);
  assert.ok(!out.result.flags.some((f) => f.code === "downstream_normal_depth"));
  assert.deepEqual(out.result.bridge.downstream, { slope: S });
  // without a boundary on an adverse bed the op says the normal depth rests on a floor slope
  const adverse = S5.map((s) => ({ ...s, pts: s.pts.map((p) => ({ ...p, z: p.z + 0.002 * s.station })) }));
  const flat = await run("bridge", writeCase(d, caseOf({ ...w, sections: adverse, downstream: undefined }), "a.hidro.json"));
  assert.ok(flat.result.flags.some((f) => f.code === "downstream_flat_bed"));
});

test("bridge op: a deck profile closes the section where the low chord meets the ground", async () => {
  const d = tmp();
  const base = { ...valley(104.5, []), Q: { design: 240 } };
  // deck over the whole section: low chord 104.5 over 25–65, 99 at the sides (below the ground: embankment)
  const deck = [{ s: 0, low: 99, high: 105.6 }, { s: 25, low: 99, high: 105.6 }, { s: 25, low: 104.5, high: 105.6 }, { s: 65, low: 104.5, high: 105.6 }, { s: 65, low: 99, high: 105.6 }, { s: 90, low: 99, high: 105.6 }];
  const withDeck = { ...base, deck, lowChord_m: undefined, deckTop_m: undefined };
  const a = await run("bridge", writeCase(d, caseOf(withDeck), "deck.hidro.json"));
  assert.equal(a.ok, true, JSON.stringify(a.error));
  assert.deepEqual([a.result.bridge.lowChord_m, a.result.bridge.deckTop_m], [104.5, 105.6]);
  assert.equal(a.result.bridge.opening.length, 1);
  assert.ok(near(a.result.bridge.opening[0][0], 25, 1e-6) && near(a.result.bridge.opening[0][1], 65, 1e-6));
  // the same opening built by hand: walls at 25 and 65 on the bridge section, scalar low chord
  const zb = 100 - 0.002 * 200, wall = (s) => [{ s, z: 130 }];
  const hand = base.sections.map((s) => (s.bridge ? { ...s, pts: [...wall(25 - 1e-6), { s: 25, z: zb + 1.5 * (1 - (25 - 20) / 10) }, { s: 30, z: zb }, { s: 60, z: zb }, { s: 65, z: zb + 0.75 }, ...wall(65 + 1e-6)] } : s));
  const b = await run("bridge", writeCase(d, caseOf({ ...base, sections: hand }), "hand.hidro.json"));
  const open = await run("bridge", writeCase(d, caseOf(base), "open.hidro.json"));
  assert.ok(near(a.result.cases[0].wse, b.result.cases[0].wse, 2e-3), `deck ${a.result.cases[0].wse} vs walls by hand ${b.result.cases[0].wse}`);
  const up = (r) => r.result.cases[0].profile[1].wse;
  assert.ok(near(up(a), up(b), 2e-3) && up(a) > up(open) + 0.01, "the embankment constricts the flow and backs the water up upstream");
});

test("bridge op: another bridge in the reach enters the profile and is reported, not checked", async () => {
  const d = tmp();
  const base = { ...valley(104.5), Q: { design: 180 } };
  const twin = { ...base, sections: base.sections.map((s, i) => (i === 3 ? { ...s, otherBridge: { lowChord_m: 104.3, deckTop_m: 105.4, piers: [{ s: 45, width_m: 1.2 }, { s: 38, width_m: 1.2 }] } } : s)) };
  const a = await run("bridge", writeCase(d, caseOf(base), "one.hidro.json"));
  const b = await run("bridge", writeCase(d, caseOf(twin), "two.hidro.json"));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.ok(b.result.flags.some((f) => f.code === "other_bridges"));
  const ob = b.result.cases[0].otherBridges;
  assert.equal(ob.length, 1);
  assert.ok(near(ob[0].freeboard, 104.3 - ob[0].wse, 1e-12));
  assert.ok(b.result.cases[0].wse > a.result.cases[0].wse, "the twin's piers back the water up at the bridge");
  assert.equal(b.result.checks.length, a.result.checks.length, "only the bridge is checked");
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, sections: base.sections.map((s, i) => (i === 3 ? { ...s, otherBridge: { piers: [] } } : s)) }), "bad.hidro.json"));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error), /otherBridge/);
});

test("bridge op: n by station and one n with banks subdivide the conveyance like HEC-RAS", async () => {
  const d = tmp();
  const base = { ...valley(104.5), Q: { design: 180 } };
  const banks = base.sections.map((s) => ({ ...s, banks: [30, 60] }));
  const lcr = await run("bridge", writeCase(d, caseOf({ ...base, sections: banks, n: { left: 0.06, channel: 0.035, right: 0.06 } }), "lcr.hidro.json"));
  const brk = await run("bridge", writeCase(d, caseOf({ ...base, sections: base.sections.map((s) => ({ ...s, n: [{ s: 0, n: 0.06 }, { s: 30, n: 0.035 }, { s: 60, n: 0.06 }] })) }), "brk.hidro.json"));
  assert.equal(brk.ok, true, JSON.stringify(brk.error));
  assert.ok(near(brk.result.cases[0].wse, lcr.result.cases[0].wse, 1e-9), "breakpoints at the banks = { left, channel, right }");
  // one n everywhere: with banks the overbanks and the channel carry separately (α > 1), without them it is one lump
  const lump = await run("bridge", writeCase(d, caseOf(base), "lump.hidro.json"));
  const sub = await run("bridge", writeCase(d, caseOf({ ...base, sections: banks }), "sub.hidro.json"));
  assert.equal(lump.result.cases[0].alpha, 1);
  assert.ok(sub.result.cases[0].alpha > 1 && sub.result.cases[0].split.length === 3);
  assert.notEqual(sub.result.cases[0].wse, lump.result.cases[0].wse);
});

test("bridge op: ineffective flow areas take conveyance out below their elevation", async () => {
  const d = tmp();
  const base = { ...valley(104.5, []), Q: { design: 180 } };
  const ie = (elev) => ({ ...base, sections: base.sections.map((s, i) => (i === 1 ? { ...s, ineffective: { left: { s: 25, elev }, right: { s: 65, elev } } } : s)) });
  const none = await run("bridge", writeCase(d, caseOf(base), "n.hidro.json"));
  const high = await run("bridge", writeCase(d, caseOf(ie(110)), "h.hidro.json"));
  const low = await run("bridge", writeCase(d, caseOf(ie(100.5)), "l.hidro.json"));
  assert.equal(high.ok, true, JSON.stringify(high.error));
  const at = (r) => r.result.cases[0].profile[0].wse;
  assert.ok(at(high) > at(none) + 0.005, "below the trigger only 25–65 conveys");
  assert.ok(near(at(low), at(none), 1e-9), "above the trigger everything conveys");
  const two = { ...base, sections: base.sections.map((s, i) => (i === 1 ? { ...s, ineffective: { left: { s: 25, elev: 110 }, right: { s: 65, elev: 109 } } } : s)) };
  const t = await run("bridge", writeCase(d, caseOf(two), "t.hidro.json"));
  assert.ok(t.result.flags.some((f) => f.code === "ineffective_one_trigger"));
});

test("strips: with n by station each strip carries its conveyance; uniform n is ec. 3.707.405(2).6", () => {
  const pts = [{ s: 0, z: 5 }, { s: 10, z: 0 }, { s: 40, z: 0 }, { s: 50, z: 5 }];
  const u = strips(pts, 3, 300, 10), v = strips(pts, 3, 300, 10, () => 0.04);
  u.forEach((x, i) => assert.ok(near(x.q, v[i].q, 1e-9)));
  const w = strips(pts, 3, 300, 10, (s) => (s < 10 || s > 40 ? 0.08 : 0.03));
  assert.ok(near(w.reduce((a, x) => a + x.q * x.B, 0), 300, 1e-9));
  assert.ok(w[0].q < u[0].q && w[5].q > u[5].q, "rough banks carry less, the channel more");
});

test("bridge op: friction slope between sections — average conveyance by default (HEC-RAS), arithmetic on request", async () => {
  const d = tmp();
  const base = { ...valley(104.5), Q: { design: 180 }, downstream: { wse_m: 102.6 } }; // tailwater above normal depth: M1 curve
  const conv = await run("bridge", writeCase(d, caseOf(base), "k.hidro.json"));
  const arit = await run("bridge", writeCase(d, caseOf({ ...base, frictionSlope: "arithmetic" }), "a.hidro.json"));
  assert.equal(conv.ok, true, JSON.stringify(conv.error));
  assert.equal(conv.result.bridge.frictionSlope, "conveyance");
  assert.equal(arit.result.bridge.frictionSlope, "arithmetic");
  assert.ok(conv.result.values[0].assumptions.some((a) => /conducción media/.test(a)));
  // arithmetic mean of (Q/K)² ≥ (2Q/(K1+K2))²: more friction loss, higher water upstream
  assert.ok(arit.result.cases[0].profile[0].wse > conv.result.cases[0].profile[0].wse);
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, frictionSlope: "media" }), "b.hidro.json"));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error), /frictionSlope/);
});

test("bridge op: hecrasCheck contrasts the levels with HEC-RAS; without it the flag says what is missing", async () => {
  const d = tmp();
  const base = { ...valley(104.5), Q: { design: 180, verification: 240 } };
  const a = await run("bridge", writeCase(d, caseOf(base), "a.hidro.json"));
  assert.ok(a.result.flags.some((f) => f.code === "no_hecras_check" && /no está contrastado/.test(f.message)));
  const [wd, wv] = a.result.cases.map((c) => c.wse);
  const up = a.result.cases[0].profile[1].wse;
  base.sections[1].name = "RS 300";
  // within tolerance at the bridge and at a named section, both cases (by kind and by T)
  const ok = await run("bridge", writeCase(d, caseOf({ ...base, hecrasCheck: { source: "modelo sintético, plan 01", wse_m: { design: wd + 0.04, 150: wv - 0.02 }, sections: [{ name: "RS 300", wse_m: { design: up - 0.03 } }], Q_m3s: { design: 180 } } }), "ok.hidro.json"));
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
  const codes = ok.result.flags.map((f) => f.code);
  assert.ok(!codes.includes("no_hecras_check") && !codes.includes("hecras_mismatch") && !codes.includes("hecras_flow_differs"), codes.join());
  const v = Object.fromEntries(ok.result.values.map((x) => [x.id, x]));
  assert.ok(near(v.wse_hecras_diff_design.value, -0.04, 1e-9) && near(v.wse_hecras_diff_verification.value, 0.02, 1e-9));
  assert.ok(near(v.wse_hecras_maxdiff_design.value, 0.04, 1e-9) && v.wse_hecras_design.value === wd + 0.04);
  assert.match(v.wse_hecras_diff_design.source, /modelo sintético, plan 01/);
  assert.equal(ok.result.cases[0].hecras.points.length, 2);
  assert.equal(ok.result.compliant, a.result.compliant, "the contrast is not a normative check");
  // beyond tolerance, another flow, an unknown section, a case without HEC-RAS level
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, hecrasCheck: { source: "x", wse_m: wd - 0.15, sections: [{ name: "RS 999", wse_m: 100 }], Q_m3s: 175 } }), "bad.hidro.json"));
  const bc = bad.result.flags.map((f) => f.code);
  for (const c of ["hecras_mismatch", "hecras_flow_differs", "hecras_sections_unmatched", "hecras_check_partial"]) assert.ok(bc.includes(c), `${c} in ${bc}`);
  assert.ok(!bc.includes("no_hecras_check"));
  // geometry imported from HEC-RAS but not contrasted: the flag says so
  const imp = await run("bridge", writeCase(d, caseOf({ ...base, hecrasModel: { geometry: "modelo.g01", rs: "190" } }), "imp.hidro.json"));
  assert.ok(imp.result.flags.some((f) => f.code === "no_hecras_check" && /geometría viene del modelo HEC-RAS \(modelo\.g01, RS 190\)/.test(f.message)));
  const inv = await run("bridge", writeCase(d, caseOf({ ...base, hecrasCheck: { wse_m: "x" } }), "inv.hidro.json"));
  assert.equal(inv.ok, false);
  assert.match(JSON.stringify(inv.error), /hecrasCheck\.source/);
});

test("bridge op: HEC-18 contrast from the same hydraulics — approach strip at the pier, contraction by zone, MC values untouched", async () => {
  const { pierScourHec18, contractionScour } = await import("../engine/src/hydraulics/hec18.js");
  const d = tmp();
  const banks = (s) => ({ ...s, banks: [30, 60] });
  const base = { ...valley(104.5), n: { left: 0.06, channel: 0.035, right: 0.06 }, Q: { design: 180 } };
  base.sections = base.sections.map(banks);
  base.abutments = [{ side: "left", length_m: 8, type: "talud_1.5_1" }, { side: "right", length_m: 15, type: "pared_vertical" }];
  const out = await run("bridge", writeCase(d, caseOf(base)));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const c = out.result.cases[0], h = c.hec18;
  assert.deepEqual(h.approach, { name: null, station: 100, given: false });
  // the pier's y1, V1 are those of the approach section strip at its station; eq. 7.1 by hand on them
  const p = h.piers[0], r = pierScourHec18({ a: 1.2, L: 6, y1: p.y1, V1: p.V1, shape: "rectangular_redondeado", D50_mm: 25, D84_mm: 80 });
  assert.ok(near(p.local, r.ys, 1e-12) && p.zone === "channel");
  assert.ok(near(p.local, 2 * 1 * 1 * 1.1 * (1.2 / p.y1) ** 0.65 * (p.V1 / Math.sqrt(9.81 * p.y1)) ** 0.43 * p.y1, 1e-9) || /7\.34|limitada/.test(p.method));
  assert.equal(p.mcLocal, c.piers[0].local, "the MC value is reported beside it");
  // channel contraction with the approach channel and the bridge channel of the profile
  const k = h.contraction.channel, again = contractionScour({ y1: k.y1, V1: k.V1, Q1: k.Q1, W1: k.W1, Q2: k.Q2, W2: k.W2, y0: k.y0, S1: k.S1, D50_mm: 25 });
  assert.ok(near(k.value, again.value, 1e-12) && near(k.W2, 30 - 1.2, 0.05), "W2 = channel top width less the pier");
  assert.ok(h.contraction.left && h.contraction.right, "overbanks with flow at the bridge get their own contraction scour");
  const a = Object.fromEntries(h.abutments.map((x) => [x.side, x]));
  assert.equal(a.left.local.method, "Froehlich");
  assert.equal(a.left.K1, 0.55);
  assert.equal(a.right.nchrpType, "wingwall");
  assert.ok(a.left.nchrp && ["a", "b"].includes(a.left.nchrp.condition));
  const v = Object.fromEntries(out.result.values.map((x) => [x.id, x]));
  for (const id of ["scour_hec18_contraction_design", "scour_hec18_pier1_design", "scour_hec18_abutment_left_design", "scour_hec18_abutment_right_nchrp_design"]) {
    assert.ok(v[id], id);
    assert.match(v[id].method, /contraste, no valor de diseño \(rige MC-V3 3\.707\.4\)/);
    assert.match(v[id].source, /HEC-18/);
  }
  assert.equal(v.scour_pier1_local_design.value, c.piers[0].local, "MC values unchanged");
  // approachSection: the HEC-RAS approach section (section 4) for the contraction and the abutments; the piers keep the section just upstream
  const far = await run("bridge", writeCase(d, caseOf({ ...base, approachSection: 0 }), "far.hidro.json"));
  assert.deepEqual(far.result.cases[0].hec18.approach, { name: null, station: 0, given: true });
  assert.ok(near(far.result.cases[0].hec18.piers[0].y1, p.y1, 1e-12), "pier depth from the section just upstream either way");
  const down = await run("bridge", writeCase(d, caseOf({ ...base, approachSection: 300 }), "down.hidro.json"));
  assert.equal(down.ok, false);
  assert.match(JSON.stringify(down.error), /approachSection/);
  const coh = await run("bridge", writeCase(d, caseOf({ ...base, bed: { cohesive: true, gammaS: 1.6 } }), "coh.hidro.json"));
  assert.ok(coh.result.flags.some((f) => f.code === "hec18_not_cohesive") && !coh.result.cases[0].hec18);
});

test("bridge op: reach lengths and coefficients by section — the pair-by-pair march equals the whole-reach step, and weights lengths by flow", async () => {
  const d = tmp();
  const banks = (s) => ({ ...s, banks: [30, 60] });
  const base = { ...valley(104.5), Q: { design: 180 }, n: { left: 0.06, channel: 0.035, right: 0.06 }, downstream: { wse_m: 102.6 } };
  base.sections = base.sections.map(banks);
  const go = async (b, name) => { const r = await run("bridge", writeCase(d, caseOf(b), name)); assert.equal(r.ok, true, JSON.stringify(r.error)); return r.result; };
  const lv = (r) => r.cases[0].profile.map((p) => p.wse);
  const same = (a, b, tol = 2e-3) => a.every((x, i) => Math.abs(x - b[i]) <= tol);
  const ref = await go(base, "ref.hidro.json");
  assert.equal(ref.cases[0].profile[0].reach.length, 100);
  assert.equal(ref.cases[0].profile.at(-1).reach, null);
  // the same lengths and coefficients written section by section: the same profile
  const own = await go({ ...base, sections: base.sections.map((s) => ({ ...s, lengths: { left: 100, channel: 100, right: 100 }, Cc: 0.1, Ce: 0.3 })) }, "own.hidro.json");
  assert.ok(same(lv(own), lv(ref)), `${lv(own)} vs ${lv(ref)}`);
  assert.ok(own.bridge.sections === 5 && own.values[0].assumptions.some((a) => /ponderadas por el caudal/.test(a)));
  // a channel length of 200 m at every section is the reach with the stations 200 m apart
  const far = await go({ ...base, sections: base.sections.map((s) => ({ ...s, station: 2 * s.station })) }, "far.hidro.json");
  const len = await go({ ...base, sections: base.sections.map((s) => ({ ...s, lengths: { channel: 200 } })) }, "len.hidro.json");
  assert.ok(same(lv(len), lv(far)), `${lv(len)} vs ${lv(far)}`);
  assert.ok(lv(far)[0] > lv(ref)[0], "a longer reach loses more head");
  // longer overbanks: the weighted length sits between the channel's and the overbanks', nearer the channel's (it carries more flow)
  const ob = await go({ ...base, sections: base.sections.map((s) => ({ ...s, lengths: { left: 160, channel: 100, right: 160 } })) }, "ob.hidro.json");
  const L = ob.cases[0].profile[0].reach;
  assert.ok(L.length > 100 && L.length < 130 && L.left === 160 && L.channel === 100, JSON.stringify(L));
  assert.ok(lv(ob)[0] > lv(ref)[0] && lv(ob)[0] < lv(far)[0]);
  // coefficients by section equal to the same coefficients for the reach; larger ones raise the water upstream of the bridge
  const g = await go({ ...base, Cc: 0.3, Ce: 0.5 }, "g.hidro.json");
  const s = await go({ ...base, sections: base.sections.map((x) => ({ ...x, Cc: 0.3, Ce: 0.5 })) }, "s.hidro.json");
  assert.ok(same(lv(s), lv(g)));
  assert.ok(lv(g)[0] >= lv(ref)[0]);
  const bad = await run("bridge", writeCase(d, caseOf({ ...base, sections: base.sections.map((x) => ({ ...x, lengths: { channel: -5 }, Ce: 3 })) }), "bad.hidro.json"));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error), /lengths/);
});

test("bridge op: more flow profiles — same hydraulics, informative, design and verification untouched", async () => {
  const d = tmp();
  const { manifest } = writeRun({
    store: join(d, ".nxh", "runs"), op: "design_flow", caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from("{}") },
    result: { op: "design_flow", values: [{ id: "q_design_T100", value: 180 }, { id: "q_design_T150", value: 240 }, { id: "q_design_T10", value: 90 }] },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  });
  const ad = { design_flow: { runId: manifest.runId, justification: "HU sintético" } };
  const plain = await run("bridge", writeCase(d, caseOf(valley(104.5), ad), "c.hidro.json"));
  const b = { ...valley(104.5), profiles: [{ T: 10 }, { name: "igual al de diseño", Q: 180 }, { name: "crecida 2023", Q: 300 }] };
  const out = await run("bridge", writeCase(d, caseOf(b, ad), "c.hidro.json"));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const r = out.result;
  assert.deepEqual(r.cases.map((c) => [c.kind, c.wse]), plain.result.cases.map((c) => [c.kind, c.wse]));
  assert.deepEqual(r.checks, plain.result.checks);
  assert.deepEqual(r.profiles.map((p) => [p.name, p.T ?? null, p.Q]), [["T=10", 10, 90], ["igual al de diseño", null, 180], ["crecida 2023", null, 300]]);
  assert.ok(Math.abs(r.profiles[1].wse - r.cases[0].wse) < 1e-9);
  assert.ok(r.profiles[0].wse < r.profiles[1].wse && r.profiles[1].wse < r.profiles[2].wse);
  assert.equal(r.profiles[0].profile.length, 5);
  assert.ok(r.values.some((v) => v.id === "wse_profile_3" && v.value === r.profiles[2].wse));
  const miss = await run("bridge", writeCase(d, caseOf({ ...valley(104.5), profiles: [{ T: 25 }] }, ad), "c.hidro.json"));
  assert.equal(miss.ok, false);
  assert.match(JSON.stringify(miss.error), /q_design_T25/);
  const dup = await run("bridge", writeCase(d, caseOf({ ...valley(104.5), Q: { design: 100 }, profiles: [{ Q: 50 }, { Q: 50 }] }), "x.hidro.json"));
  assert.equal(dup.ok, false);
});
