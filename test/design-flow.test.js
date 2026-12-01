// design_flow: Tc of Tabla 3.702.501.A, the Linsley synthetic UH against the DGA (1995) worked
// examples and the S17 report, the rational method in closed form, the selector by area, the
// basin taken from an adopted watershed run, and the DGA contrast methods (Manflas, DGA Tabla 3.32).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { run } from "../engine/src/index.js";
import { writeRun } from "../engine/src/run-store.js";
import { tcAll } from "../engine/src/mc/tc.js";
import { huPeak, cnDga, scsPe, tpFormula, tBAt, qpAt } from "../engine/src/hydro/linsley.js";
import { makeIdf } from "../engine/src/mc/idf.js";
import { tmp, writeCase } from "./helpers.js";

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.abs(b);

test("Tc: the four formulas of Tabla 3.702.501.A, SCS checked against the original SCS lag formula", () => {
  const b = { L: 10, S: 0.05, A: 40, H: 500, Hm: 250, CN: 75 };
  const t = tcAll(b);
  assert.ok(near(t.spanish.raw, 0.3 * (10 / 0.05 ** 0.25) ** 0.76 * 60, 1e-9));
  assert.ok(near(t.california.raw, 0.95 * (10 ** 3 / 500) ** 0.385 * 60, 1e-9));
  assert.ok(near(t.giandotti.raw, ((4 * Math.sqrt(40) + 1.5 * 10) / (0.8 * Math.sqrt(250))) * 60, 1e-9));
  // SCS (1975): lag (h) = l^0,8 (1000/CN − 9)^0,7 / (1900 Y^0,5), l in ft, Y in %; Tc = lag / 0,6
  const lag = (10 * 3280.84) ** 0.8 * (1000 / 75 - 9) ** 0.7 / (1900 * Math.sqrt(5));
  assert.ok(near(t.scs.raw, (lag / 0.6) * 60, 1e-4), `${t.scs.raw} vs ${(lag / 0.6) * 60}`);
  assert.equal(tcAll({ L: 0.2, S: 0.2, A: 0.05, H: 80, Hm: 40, CN: 90 }).california.min, 10, "Tc ≥ 10 min");
});

test("Linsley UH: CN, Pe and peaks of the DGA (1995) examples; tp, tB and qp of the S17 report", () => {
  assert.ok(near(cnDga(28 + 4 / 60), 66, 0.01));      // Manflas, §3.2.5
  assert.ok(near(cnDga(32 + 54 / 60), 96, 0.01));     // Pocuro
  assert.equal(cnDga(36 + 47 / 60), 98);              // Chillán, capped
  assert.equal(cnDga(19), null, "north of 25° S the regional CN does not apply");
  assert.ok(near(scsPe(27.7, 96).Pe, 18.1, 0.01));
  assert.ok(near(scsPe(76.5, 98).Pe, 70.6, 0.01));
  // Peaks of Tablas 3.47, 3.49 and 3.45 (tp as in each example). Manflas carries only 0,3 mm of effective
  // rain and its table evaluates the hydrograph only at the Tabla 3.43 points: wider tolerance.
  assert.ok(near(huPeak({ zone: "I", A: 134, tc_h: 1.55, P: 27.7, CN: 96, tp: 3.6 }).Qp, 134.1, 0.05));
  assert.ok(near(huPeak({ zone: "III", A: 224, tc_h: 3.55, P: 76.5, CN: 98, tp: 7.4 }).Qp, 422.0, 0.05));
  assert.ok(near(huPeak({ zone: "I", A: 221, tc_h: 5.3, P: 32.7, CN: 66, tp: 6.7 }).Qp, 1.67, 0.15));
  const tp = tpFormula("I", { L: 108.86, Lg: 46.38, S: 0.03 });
  assert.ok(near(tp, 24.83, 0.01) && near(tBAt("I", tp), 71.36, 0.01) && near(qpAt("I", tp), 11.18, 0.01), "S17: tp 24,83 h, tB 71,36 h, qp 11,18");
});

const caseOf = (inputs, adopted, structure = { type: "bridge", roadCategory: "collector" }) =>
  ({ contract: "hidro/0.1", name: "Obra", structure, site: { lon: -71.07, lat: -31.95 }, inputs, ...(adopted ? { adopted } : {}) });
const val = (out, id) => out.result.values.find((v) => v.id === id)?.value;

test("rational for A < 25 km²: Q = C(T)·i(Tc,T)·A/3,6 with the MC amplification of C", async () => {
  const d = tmp();
  const out = await run("design_flow", writeCase(d, caseOf({
    rainfall: { idfStation: "Quillota", T: [10, 100] },
    design_flow: { basin: { A_km2: 6, L_km: 4, Lg_km: 2, S: 0.08, H_m: 400, Hm_m: 180, lat: -32.9 }, C10: 0.3, tc: { method: "california" } },
  })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.governs.method, "rational");
  const tc = val(out, "tc"), idf = makeIdf({ station: "Quillota" });
  assert.ok(near(val(out, "q_design_T10"), (0.3 * idf.rain(tc, 10).mmh * 6) / 3.6, 1e-9));
  assert.ok(near(val(out, "q_design_T100"), (0.3 * 1.25 * idf.rain(tc, 100).mmh * 6) / 3.6, 1e-9));
  assert.ok(out.result.flags.some((f) => f.code === "basin_manual"));
  assert.ok(!out.result.flags.some((f) => f.code === "tc_suggested"), "Tc adopted in the case");
  const noC = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10] }, design_flow: { basin: { A_km2: 6, L_km: 4, S: 0.08 } } }), "noC.hidro.json"));
  assert.match(noC.error.message, /C10/);
});

test("Linsley UH governs for 25–4.500 km², with the basin read from an adopted watershed run", async () => {
  const d = tmp();
  const p = join(d, "caso.hidro.json");
  // a recorded watershed run, as the watershed op would leave it
  const wsValues = { area: 129.07, channel_length: 17.05, centroid_channel_length: 7.56, channel_slope: 0.103, z_max: 2398, z_min: 604, z_mean: 1300, z_outlet: 604.5, centroid_lat: -31.98, slope_mean: 0.42 };
  const { manifest } = writeRun({
    store: join(d, ".nxh", "runs"), op: "watershed", caseInfo: { path: p, bytes: Buffer.from("{}") },
    result: { op: "watershed", quality: "ok", values: Object.entries(wsValues).map(([id, value]) => ({ id, value })) },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  });
  const out = await run("design_flow", writeCase(d, caseOf(
    { rainfall: { idfStation: "Illapel", p10d_mm: 90 }, design_flow: { hydroZone: "I", tc: { method: "spanish" } } },
    { watershed: { runId: manifest.runId, justification: "GLO-30, área 0,1 % sobre la oficial" } },
  )));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.governs.method, "hu_linsley");
  assert.equal(out.result.basin.A, 129.07);
  assert.ok(near(val(out, "CN"), cnDga(31.98), 1e-9), "DGA envelope by default");
  const m = out.result.methods.find((x) => x.id === "hu_linsley").values[100];
  // DGA §2.3: the synthetic UH storm lasts the California Tc
  assert.equal(out.result.tc.hu.min, out.result.tc.formulas.california.min);
  const ref = huPeak({ zone: "I", A: 129.07, tc_h: out.result.tc.hu.min / 60, P: m.P_tc, CN: val(out, "CN"), basin: { L: 17.05, Lg: 7.56, S: 0.42 } }); // DGA §2.1: mean slope of the basin
  assert.ok(near(val(out, "q_design_T100"), ref.Qp, 1e-12));
  // the snow line of Tabla 2.1 at 31,98° S (≈ 2.140 m) is under z_max = 2.398 m and this run has no hypsometry:
  // the pluvial area cannot be cut and the total area is used (flagged)
  assert.deepEqual(out.result.flags.map((f) => f.code), ["pluvial_area_unknown", "hu_beyond_dga_T"], "only the total-area note and that T = 150 exceeds the DGA validation");
  assert.equal(out.result.pluvial.A_km2, 129.07);
  const big = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Illapel", T: [100] }, design_flow: { basin: { A_km2: 6000, L_km: 150, Lg_km: 70, S: 0.02, H_m: 3000, Hm_m: 1500, lat: -31 }, tc: { min: 900 } } }), "big.hidro.json"));
  assert.equal(big.ok, true, JSON.stringify(big.error));
  assert.equal(big.result.governs, null);
  assert.ok(big.result.flags.some((f) => f.code === "basin_too_large"));
});

test("DGA contrast methods reproduce Manflas en Vertedero (DGA 1995, Tabla 3.32) and never govern", async () => {
  const d = tmp();
  const out = await run("design_flow", writeCase(d, caseOf({
    rainfall: { idfStation: "Rivadavia", p10d_mm: 45, T: [10, 50] },
    design_flow: { basin: { A_km2: 221, L_km: 45, Lg_km: 15, S: 0.0233, H_m: 1050, Hm_m: 500, lat: -28.07 }, tc: { min: 318 }, dga: { region: "III", zone: "Ip" } },
  })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(near(val(out, "q_dga_ac_T10"), 2.2, 0.05), `DGA-AC Q10 ${val(out, "q_dga_ac_T10")}`);
  assert.ok(near(val(out, "q_verni_king_T10"), 2.2, 0.05), `VK Q10 ${val(out, "q_verni_king_T10")}`);
  for (const id of ["verni_king", "dga_ac"]) assert.equal(out.result.methods.find((m) => m.id === id).role, "contrast");
});

// ------------------------------------------------------------------ stream gauge (3.702.3)

const S17_QC = { 2: 16.5, 5: 40.0, 10: 63.5, 25: 103.8, 50: 142.7, 100: 189.9, 200: 246.7 }; // Log-Normal, Camarones en Conanoxa
const S17_GOLDEN = { 2: 8.5464, 5: 20.7184, 10: 32.8905, 25: 53.7644, 50: 73.9130, 100: 98.3608, 200: 127.7810 }; // koi-flow golden_s17
const s17Case = (gauge) => ({
  contract: "hidro/0.1", name: "S17 Quebrada Retamilla", structure: { type: "bridge", roadCategory: "primary" },
  inputs: {
    rainfall: { idfStation: "Putre", T: [2, 5, 10, 25, 50, 100, 200] },
    design_flow: { basin: { A_km2: 951.3, L_km: 108.86, Lg_km: 46.38, S: 0.03, H_m: 3207, Hm_m: 1600, lat: -19 }, tc: { method: "california" }, gauge },
  },
});

test("gauge: transposition of the S17 control station reproduces the S17 golden (koi-flow) and governs", async () => {
  const d = tmp();
  const out = await run("design_flow", writeCase(d, s17Case({ area_km2: 2009, quantiles: S17_QC, name: "Río Camarones en Conanoxa", source: "informe S17, Tabla 3-41 (Log-Normal)" })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.governs.method, "gauge");
  for (const [T, q] of Object.entries(S17_GOLDEN)) {
    const v = out.result.values.find((x) => x.id === `q_design_T${T}`).value;
    assert.ok(near(v, q, 1e-3), `T = ${T}: ${v.toFixed(4)} vs golden ${q}`);
  }
  assert.ok(out.result.flags.some((f) => f.code === "gauge_area_ratio"), "951/2009 = 0,47: outside 0,5–2");
  assert.ok(out.result.methods.filter((m) => m.id !== "gauge").every((m) => m.role === "contrast"));
});

test("gauge: an adopted streamflow run (mean daily) at the site × instantaneous factor; short record flagged", async () => {
  const d = tmp();
  const c = s17Case({ atSite: true, instantaneousFactor: 1.6 });
  const Ts = c.inputs.rainfall.T;
  const sf = writeRun({
    store: join(d, ".nxh", "runs"), op: "streamflow", caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from("{}") },
    result: { op: "streamflow", values: [{ id: "n_years", value: 15 }, ...Ts.map((T) => ({ id: `qmd_T${T}`, value: 10 * Math.log(T) + 5 }))], station: { code: "01502002", name: "Camarones en Conanoxa" }, flags: [] },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  }).manifest.runId;
  c.adopted = { streamflow: { runId: sf, justification: "estación en el sitio" } };
  const out = await run("design_flow", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const q100 = out.result.values.find((x) => x.id === "q_design_T100").value;
  assert.ok(near(q100, 1.6 * (10 * Math.log(100) + 5), 1e-12));
  assert.ok(out.result.flags.some((f) => f.code === "gauge_short_record"));
  assert.equal(out.result.methods.find((m) => m.id === "gauge").station.runId, sf);
});

test("gauge: mean daily flows without an instantaneous factor are not used (flagged); bad gauge inputs are errors", async () => {
  const d = tmp();
  const a = await run("design_flow", writeCase(d, s17Case({ atSite: true, quantiles: S17_QC, daily: true, source: "serie" })));
  assert.equal(a.ok, true, JSON.stringify(a.error));
  assert.ok(a.result.flags.some((f) => f.code === "gauge_no_factor"));
  assert.ok(!a.result.methods.some((m) => m.id === "gauge"));
  const b = await run("design_flow", writeCase(d, s17Case({ quantiles: { 100: 10 } }), "b.hidro.json"));
  assert.equal(b.ok, false);
  assert.match(JSON.stringify(b.error), /gauge\.area_km2/);
  assert.match(JSON.stringify(b.error), /gauge\.source/);
});

test("Tc beyond the 24 h of the IDF: the storm methods fall out of scope and a gauge at the site still governs", async () => {
  // a long, flat lowland basin (Tc of every formula > 24 h) with a gauge at the site: the op used to fail
  const basin = { A_km2: 1800, L_km: 240, Lg_km: 110, S: 0.0008, H_m: 280, Hm_m: 60, lat: -40.2, slope_mean: 0.03 };
  const c = { contract: "hidro/0.1", name: "Río de llanura", structure: { type: "bridge", roadCategory: "primary" },
    inputs: { rainfall: { idfStation: "Osorno", T: [100, 200] }, design_flow: { basin, CN: 75, hydroZone: "III", dga: { zone: "Xp" },
      gauge: { atSite: true, quantiles: { 100: 900, 200: 1000 }, name: "Estación en el sitio", source: "cuantiles instantáneos publicados" } } } };
  const d = tmp();
  const out = await run("design_flow", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.tc.adopted > 1440, `Tc ${out.result.tc.adopted}`);
  assert.ok(out.result.flags.some((f) => f.code === "tc_beyond_idf"));
  assert.equal(out.result.governs.method, "gauge");
  assert.equal(out.result.values.find((v) => v.id === "q_design_T100").value, 900);
  const hu = out.result.scope.methods.find((m) => m.id === "hu_linsley");
  assert.equal(hu.applies, false);
  assert.match(hu.reasons.join(" "), /24 h de la curva IDF/);
  // dga.zone only there for the α of the zone (DGA-AC is out of its regions at 40,2° S): no daily-rain note
  assert.ok(!out.result.methods.some((m) => m.id === "dga_ac"));
  assert.ok(!out.result.flags.some((f) => f.code === "daily_from_p24"), "no daily-rain method was computed");
  // without the gauge nothing governs, and the run is still recorded as ok
  delete c.inputs.design_flow.gauge;
  const bare = await run("design_flow", writeCase(d, c, "b.hidro.json"));
  assert.equal(bare.ok, true, JSON.stringify(bare.error));
  assert.equal(bare.result.governs, null);
  assert.ok(bare.result.flags.some((f) => f.code === "no_governing_method"));
});

// ------------------------------------------------------------------ scope of methods and Tc formulas (MC-V3, DGA 1995)

import { tcScope, methodScope } from "../engine/src/mc/scope.js";

test("scope of the Tc formulas of Tabla 3.702.501.A", () => {
  assert.equal(tcScope("california", { A: 129, slopeMean: 0.42 }).applies, true, "mountain basin");
  assert.equal(tcScope("california", { A: 129, slopeMean: 0.04 }).applies, false, "flat: not a mountain basin");
  assert.equal(tcScope("california", { A: 129 }).applies, null, "no mean slope: unchecked");
  assert.equal(tcScope("giandotti", { A: 129, slopeMean: 0.42 }).applies, false, "not a small basin");
  assert.equal(tcScope("giandotti", { A: 8, slopeMean: 0.2 }).applies, true);
  assert.equal(tcScope("giandotti", { A: 8, slopeMean: 0.02 }).applies, false, "small but flat");
  assert.equal(tcScope("scs", { A: 8 }, { landUse: "urban" }).applies, false);
  assert.equal(tcScope("spanish", { A: 3000 }).applies, true);
});

test("scope of the flood methods: area, region, T ≤ 100 for the DGA methods, regulation for the synthetic UH", () => {
  const Ts = [100, 150];
  assert.equal(methodScope("rational", { A: 24.9, Ts }).applies, true);
  assert.equal(methodScope("rational", { A: 25, Ts }).applies, false);
  const vk = methodScope("verni_king", { A: 129, lat: -32, Ts });
  assert.equal(vk.applies, true); assert.ok(vk.outT[150] && !vk.outT[100], "T = 100 accepted, 150 outside");
  assert.equal(methodScope("dga_ac", { A: 129, lat: -32, Ts: [200, 300] }).applies, false, "all T above 100");
  assert.equal(methodScope("dga_ac", { A: 129, lat: -42, Ts }).applies, false, "south of region IX");
  assert.equal(methodScope("dga_ac", { A: 15, lat: -32, Ts }).applies, false, "under 20 km²");
  assert.equal(methodScope("hu_linsley", { A: 129, lat: -32, Ts }).applies, true);
  assert.equal(methodScope("hu_linsley", { A: 129, lat: -20, Ts }).applies, false, "north of region III");
  assert.equal(methodScope("hu_linsley", { A: 129, lat: -32, Ts, regulated: { flagged: true, cleared: false } }).applies, false);
  assert.equal(methodScope("hu_linsley", { A: 129, lat: -32, Ts, regulated: { flagged: true, cleared: true, note: "x" } }).applies, true);
});

test("design_flow applies the scope: rational out above 25 km², DGA methods only for T ≤ 100, UH out with a reservoir", async () => {
  const d = tmp();
  const ws = (flags) => writeRun({
    store: join(d, ".nxh", "runs"), op: "watershed", caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from("{}") },
    result: { op: "watershed", quality: flags.length ? "verify" : "ok", flags,
      values: Object.entries({ area: 129.07, channel_length: 17.05, centroid_channel_length: 7.56, channel_slope: 0.103, z_max: 2398, z_min: 604, z_mean: 1300, z_outlet: 604.5, centroid_lat: -31.98, slope_mean: 0.42 }).map(([id, value]) => ({ id, value })) },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  }).manifest.runId;
  const inputs = (extra = {}) => ({ rainfall: { idfStation: "Illapel", p10d_mm: 90 }, design_flow: { hydroZone: "I", C10: 0.3, dga: { region: "IV-Choapa", zone: "Kp" }, ...extra } });
  const a = await run("design_flow", writeCase(d, caseOf(inputs(), { watershed: { runId: ws([]), justification: "x" } }), "a.hidro.json"));
  assert.equal(a.ok, true, JSON.stringify(a.error));
  const sc = Object.fromEntries(a.result.scope.methods.map((m) => [m.id, m]));
  assert.equal(sc.rational.applies, false, "C10 given but 129 km² ≥ 25");
  assert.ok(!a.result.methods.some((m) => m.id === "rational"));
  for (const id of ["verni_king", "dga_ac"]) {
    const m = a.result.methods.find((x) => x.id === id);
    assert.ok(m.values[100].Q > 0 && m.values[150].Q === null && /100 años/.test(m.values[150].outOfScope));
  }
  assert.ok(!a.result.values.some((v) => v.id === "q_dga_ac_T150"));
  assert.equal(a.result.scope.tc.giandotti.applies, false);
  assert.ok(!/Giandotti/.test(a.result.tc.method), "the suggested Tc leaves Giandotti out");
  const flat = "el cauce principal cruza 3,7 km a cota constante";
  const b = await run("design_flow", writeCase(d, caseOf(inputs(), { watershed: { runId: ws([{ code: "channel_flat_reach", message: flat }]), justification: "x" } }), "b.hidro.json"));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.ok(!b.result.methods.some((m) => m.id === "hu_linsley") && b.result.flags.some((f) => f.code === "hu_regulated"));
  assert.equal(b.result.governs, null);
  const c = await run("design_flow", writeCase(d, caseOf(inputs({ regulation: { significant: false, justification: "tranque de relaves fuera del cauce activo" } }),
    { watershed: { runId: ws([{ code: "channel_flat_reach", message: flat }]), justification: "x" } }), "c.hidro.json"));
  assert.equal(c.result.governs.method, "hu_linsley");
});
