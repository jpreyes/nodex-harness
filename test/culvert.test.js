// culvert: MC-V3 3.703.3 hydraulics and checks. Independent references: the polynomial evaluated by
// hand, the HDS-5 nomogram (form) equations as a second FHWA formulation of inlet control, closed
// forms for outlet control and critical depth, and the MC tables for the limits.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { run } from "../engine/src/index.js";
import { writeRun } from "../engine/src/run-store.js";
import { inletControl, outletControl, criticalDepth, section, culvertFlow, heMax } from "../engine/src/hydraulics/culvert.js";
import { importKoi } from "../engine/src/koi.js";
import { tmp, writeCase } from "./helpers.js";

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.abs(b);

test("inlet control: Tabla 3.703.303.A polynomial by hand, and agreement with the HDS-5 form equations", async () => {
  // box 2 x 1,5 m, code 7, Q = 6 m³/s, i = 0,02
  const zF = 1.81130889 * 6 / (2 * 1.5 ** 1.5);
  const c = [0.072493, 0.507087, -0.11747, 0.02217, -0.00149, 0.000038];
  const HeD = c.reduce((s, k, j) => s + k * zF ** j, 0) - 0.5 * 0.02;
  assert.ok(near(inletControl(7, 6, { D: 1.5, B: 2 }, 0.02).He, HeD * 1.5, 1e-12));
  // second FHWA formulation (HDS-5 Appendix A form equations, as implemented in koi-flow): within 2 %
  const koi = await importKoi("js/koi/hidraulica/alcantarilla.js");
  for (const [code, tipo, g] of [[1, "horm-recto", { D: 1.2 }], [2, "horm-acampan", { D: 1.2 }], [4, "cmp-muro", { D: 1.2 }], [8, "cajon-90", { D: 1.5, B: 2 }]]) {
    for (const target of [0.7, 1.2, 2.0, 2.8]) {
      let lo = 1e-4, hi = 200;
      for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (inletControl(code, m, { D: g.D, B: g.B ?? g.D }, 0.01).HeD < target) lo = m; else hi = m; }
      const k = koi.disenarAlcantarilla({ tipo, D: g.D, B: g.B, Q: (lo + hi) / 2, L: 20, S: 0.01 });
      assert.ok(near(k.HWi / g.D, target, 0.02), `code ${code} at He/D ${target}: HDS-5 form ${(k.HWi / g.D).toFixed(3)}`);
    }
  }
});

test("outlet control and critical depth in closed form", () => {
  // circular D = 1,2 m, full flow: H = (1 + Ke + 19,6 n² L / R^1,33) V²/19,6
  const D = 1.2, Q = 3, A = Math.PI * D * D / 4, R = D / 4, V = Q / A;
  const H = (1 + 0.5 + 19.6 * 0.012 ** 2 * 30 / R ** 1.33) * V * V / 19.6;
  const oc = outletControl("circular", Q, { D, B: D }, { n: 0.012, L: 30, S: 0.01, Ke: 0.5, TW: 0.4, hc: 0.9 });
  assert.ok(near(oc.H, H, 1e-12));
  assert.ok(near(oc.H1, (0.9 + 1.2) / 2, 1e-12), "TW below (hc + D)/2");
  assert.ok(near(oc.He, (0.9 + 1.2) / 2 + H - 0.3, 1e-12));
  assert.equal(outletControl("circular", Q, { D, B: D }, { n: 0.012, L: 30, S: 0.01, Ke: 0.5, TW: 1.5, hc: 0.9 }).H1, 1.5, "submerged outlet: H1 = TW");
  assert.ok(near(criticalDepth("box", 8, { D: 3, B: 2 }), 0.467 * 4 ** (2 / 3), 1e-12), "ec. 3.703.304(2).2");
  const yc = criticalDepth("circular", 2, { D: 1.5, B: 1.5 }), s = section("circular", yc, { D: 1.5 });
  assert.ok(near(s.A ** 3 / s.T, 4 / 9.81, 1e-6), "A³/T = Q²/g");
});

test("He limits of Tabla 3.703.301.A, capped at the SAP edge − 0,30 m", () => {
  assert.equal(heMax({ shape: "circular", D: 1, stream: "natural", check: "design" }).value, 1.3);
  assert.equal(heMax({ shape: "circular", D: 1, stream: "natural", check: "verification" }).value, 1.6);
  assert.equal(heMax({ shape: "box", D: 1.5, stream: "canal", check: "design" }).value, 1.5);
  const capped = heMax({ shape: "circular", D: 1, stream: "natural", check: "verification", sapAboveInvert: 1.7 });
  assert.ok(near(capped.value, 1.4, 1e-12)); assert.equal(capped.governedBy, "SAP − 0,30 m");
});

const caseOf = (culvert, extra = {}) => ({
  contract: "hidro/0.1", name: "Alcantarilla", structure: { type: "culvert", roadCategory: "collector" },
  inputs: { return_period: { culvertClass: "large" }, culvert, ...extra.inputs }, ...(extra.adopted ? { adopted: extra.adopted } : {}),
});
const box = { shape: "box", code: 7, D_m: 1.5, B_m: 2, length_m: 18, slope: 0.02, material: "concrete", entrance: "box_wings_30_75_square", sapAboveInvert_m: 2.6, soil: "grava" };

test("culvert op: flows read from an adopted design_flow run (T of Tabla 3.702.2.B) and the MC checks", async () => {
  const d = tmp();
  const p = join(d, "caso.hidro.json");
  const { manifest } = writeRun({
    store: join(d, ".nxh", "runs"), op: "design_flow", caseInfo: { path: p, bytes: Buffer.from("{}") },
    result: { op: "design_flow", values: [{ id: "q_design_T50", value: 6 }, { id: "q_design_T100", value: 8.5 }] },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  });
  const out = await run("culvert", writeCase(d, caseOf(box, { adopted: { design_flow: { runId: manifest.runId, justification: "HU Linsley, contrastado con DGA-AC" } } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const c = out.result.cases;
  assert.deepEqual(c.map((x) => [x.kind, x.T, x.Q]), [["design", 50, 6], ["verification", 100, 8.5]], "collector, large culvert: 50 / 100 years");
  assert.equal(c[0].control, "inlet");
  const byId = Object.fromEntries(out.result.checks.map((x) => [x.id, x]));
  assert.equal(byId.he_design.ok, true);
  assert.equal(byId.he_verification.ok, true);
  assert.equal(byId.v_out.ok, false, "5,8 m/s on gravel needs outlet protection");
  assert.equal(out.result.compliant, false);
  assert.ok(out.result.tables.performance.rows.every((r, i, a) => i === 0 || r.He >= a[i - 1].He), "He grows with Q");
  assert.ok(!out.result.flags.some((f) => f.code === "flows_manual"));
});

test("culvert op: minimum diameter, culvert class and the 6 m span are checked; bad inputs are refused", async () => {
  const d = tmp();
  const pipe = { shape: "circular", code: 2, D_m: 0.8, length_m: 14, slope: 0.01, material: "concrete", entrance: "concrete_headwall_groove", Q: { design: 0.6, verification: 0.9 } };
  const a = await run("culvert", writeCase(d, caseOf(pipe)));
  const ids = Object.fromEntries(a.result.checks.map((x) => [x.id, x.ok]));
  assert.equal(ids.min_size, false, "0,8 m is below the 1 m minimum");
  assert.equal(ids.culvert_class, false, "0,5 m² section declared as large");
  const wide = await run("culvert", writeCase(d, caseOf({ ...box, B_m: 6.5, Q: { design: 20 } }), "w.hidro.json"));
  assert.ok(wide.result.flags.some((f) => f.code === "span_over_6m"));
  const bad = await run("culvert", writeCase(d, caseOf({ ...box, code: 2 }), "b.hidro.json"));
  assert.equal(bad.exitCode, 1);
  assert.match(bad.error.message, /code 2 is for a circular/);
});

test("tailwater from the normal depth of the outlet channel (koi-flow Manning)", async () => {
  const d = tmp();
  const channel = { section: [{ s: 0, z: 2 }, { s: 0, z: 0 }, { s: 3, z: 0 }, { s: 3, z: 2 }], n: 0.035, slope: 0.005 };
  const out = await run("culvert", writeCase(d, caseOf({ ...box, Q: { design: 6 }, tailwater: { channel } })));
  const tw = out.result.cases[0].tailwater;
  // rectangular channel 3 m: Manning by hand at that depth gives back Q
  const y = tw.TW, A = 3 * y, P = 3 + 2 * y;
  assert.ok(near((1 / 0.035) * A * (A / P) ** (2 / 3) * Math.sqrt(0.005), 6, 1e-3));
  assert.match(tw.method, /altura normal/);
  assert.ok(near(culvertFlow({ shape: "box", code: 7, D: 1.5, B: 2, L: 18, S: 0.02, n: 0.012, Ke: 0.4, TW: y }, 6).He, out.result.cases[0].He, 1e-12));
});
