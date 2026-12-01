// design_flow, DGA (1995) additions: pluvial area under the snow line (§2.1–2.2, Tabla 2.1), the
// Gray-type synthetic UH (§3.2.2) against Tabla 3.44 and the worked examples of §3.2.5, the DGA
// rational formula (§3.1.3) against Tablas 3.31, 3.36 and 3.41, and the regional estimate from
// several gauges (koi-flow transponerRegional; MC-V3 3.702.8).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { run } from "../engine/src/index.js";
import { writeRun } from "../engine/src/run-store.js";
import { snowLineDga, pluvialFromHypsometry, PENA_VIDAL, ESCOBAR_VIDAL } from "../engine/src/hydro/snowline.js";
import { grayParams, grayOrdinate, grayPeak } from "../engine/src/hydro/gray.js";
import { dgaRational, freqFactor, FREQ_FACTOR } from "../engine/src/hydro/dga-rational.js";
import { huPeak, cnDga } from "../engine/src/hydro/linsley.js";
import { tcAll } from "../engine/src/mc/tc.js";
import { makeIdf } from "../engine/src/mc/idf.js";
import { tmp, writeCase } from "./helpers.js";

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.abs(b);
const val = (out, id) => out.result.values.find((v) => v.id === id)?.value;
const codes = (out) => out.result.flags.map((f) => f.code);
const caseOf = (inputs, adopted) => ({ contract: "hidro/0.1", name: "Obra", structure: { type: "bridge", roadCategory: "collector" }, site: { lon: -71.07, lat: -32.9 }, inputs, ...(adopted ? { adopted } : {}) });

// ------------------------------------------------------------------ snow line and pluvial area

test("snow line of Tabla 2.1: Peña y Vidal to 34,5° S, Escobar y Vidal (the higher, pluvial) from 35° S", async () => {
  // DGA worked examples (they take the nearest row, rounded): Manflas 28°04' 2.600 m, Pocuro 32°54' 1.940 m, Chillán 36°47' 1.500 m
  const manflas = await snowLineDga(-(28 + 4 / 60)), pocuro = await snowLineDga(-(32 + 54 / 60)), chillan = await snowLineDga(-(36 + 47 / 60));
  assert.ok(Math.abs(manflas.m - 2611) < 1 && Math.abs(manflas.m - 2600) < 15, `Manflas ${manflas.m}`);
  assert.ok(Math.abs(pocuro.m - 1954) < 1 && Math.abs(pocuro.m - 1940) < 15, `Pocuro ${pocuro.m}`);
  assert.ok(Math.abs(chillan.m - 1459) < 1 && Math.abs(chillan.m - 1500) < 45, `Chillán ${chillan.m}`);
  assert.match(chillan.method, /Escobar y Vidal/);
  assert.equal((await snowLineDga(-34.7)).m, 1980, "VI/VII gap: the higher line");
  assert.equal((await snowLineDga(-19)).m, null, "north of the table");
  assert.equal((await snowLineDga(-41)).m, null, "south of the table");
  assert.equal(Object.keys(PENA_VIDAL).length, 24); assert.equal(Object.keys(ESCOBAR_VIDAL).length, 9);
});

/** A uniform basin from z0 to z1: area, flow path, drop and mean elevation linear in the level. */
const uniformHypso = (A, z0, z1, L, Lg, slope = 0.3) => {
  const z = Array.from({ length: 51 }, (_, k) => z0 + ((z1 - z0) * k) / 50);
  const f = (k) => k / 50;
  return { levels: 51, z_m: z, area_below_km2: z.map((_, k) => A * f(k)), channel_length_km: z.map((_, k) => L * f(k)), centroid_channel_length_km: z.map((_, k) => Lg * f(k)),
    channel_drop_m: z.map((x) => x - z0), slope_mean: z.map(() => slope), z_mean_m: z.map((x) => (z0 + x) / 2) };
};

test("pluvial basin from the hypsometry: area below the line (koi-flow areasAportantes) and its morphometry", async () => {
  const h = uniformHypso(200, 600, 2400, 30, 12);
  const p = await pluvialFromHypsometry(h, 1954);
  const frac = (1954 - 600) / 1800;
  assert.ok(near(p.A, 200 * frac, 1e-9) && near(p.L, 30 * frac, 1e-9) && near(p.drop, 1354, 1e-9) && near(p.zMean, (600 + 1954) / 2, 1e-9));
  assert.equal((await pluvialFromHypsometry(h, 3000)).below, "all");
  assert.equal((await pluvialFromHypsometry(h, 500)).below, "none");
});

const wsRun = (d, values, hypsometry) => writeRun({
  store: join(d, ".nxh", "runs"), op: "watershed", caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from("{}") },
  result: { op: "watershed", quality: "ok", flags: [], values: Object.entries(values).map(([id, value]) => ({ id, value })), ...(hypsometry ? { hypsometry } : {}) },
  status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
}).manifest.runId;

test("design_flow cuts the basin at the snow line: DGA methods and the synthetic UHs on the pluvial basin, the MC rational on the whole", async () => {
  const d = tmp();
  const ws = { area: 200, channel_length: 30, centroid_channel_length: 12, channel_slope: 0.06, z_max: 2400, z_min: 600, z_mean: 1500, z_outlet: 600, centroid_lat: -32.9, slope_mean: 0.3, outlet_lon: -71.07, outlet_lat: -32.9 };
  const runId = wsRun(d, ws, uniformHypso(200, 600, 2400, 30, 12));
  const out = await run("design_flow", writeCase(d, caseOf(
    { rainfall: { idfStation: "Quillota", T: [10, 100] }, design_flow: { hydroZone: "I", tc: { method: "california" }, dga: { region: "V", zone: "Lp" } } },
    { watershed: { runId, justification: "x" } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const zs = 2010 + (1940 - 2010) * 0.8, frac = (zs - 600) / 1800, Ap = 200 * frac; // Peña y Vidal at 32,9° S
  assert.ok(near(val(out, "snow_line"), zs, 1e-9) && near(val(out, "area_pluvial"), Ap, 1e-9));
  assert.ok(codes(out).includes("pluvial_area"));
  const pl = out.result.pluvial;
  assert.equal(pl.reduced, true);
  // pluvial morphometry: L, Lg and drop scale with the level; H = snow line − z_min; S = drop / L
  const pb = { L: 30 * frac, Lg: 12 * frac, S: (zs - 600) / (30 * frac * 1000), H: zs - 600, Hm: (600 + zs) / 2 - 600 };
  assert.ok(near(pl.basin.L, pb.L, 1e-9) && near(pl.basin.S, pb.S, 1e-9) && near(pl.basin.H, pb.H, 1e-9));
  // the synthetic UH: pluvial area, pluvial morphometry and the California Tc of the pluvial basin (DGA §2.3)
  const tcP = tcAll({ ...pb, A: Ap }).california.min;
  assert.ok(near(val(out, "tc_dga"), tcP, 1e-12));
  const hu = out.result.methods.find((m) => m.id === "hu_linsley");
  assert.equal(hu.area, "pluvial"); assert.equal(hu.role, "governs");
  const ref = huPeak({ zone: "I", A: Ap, tc_h: tcP / 60, P: hu.values[100].P_tc, CN: cnDga(32.9), basin: { L: pb.L, Lg: pb.Lg, S: 0.3 } }); // DGA §2.1: mean slope of the (pluvial) basin
  assert.ok(near(val(out, "q_design_T100"), ref.Qp, 1e-12));
  const gray = out.result.methods.find((m) => m.id === "hu_gray");
  assert.equal(gray.role, "contrast");
  assert.ok(near(gray.values[100].Q, grayPeak({ A: Ap, tc_h: tcP / 60, P: gray.values[100].P_tc, CN: cnDga(32.9), L: pb.L, S: 0.3 }).Qp, 1e-12));
  for (const id of ["verni_king", "dga_ac", "dga_rational"]) assert.equal(out.result.pluvial.areaByMethod[id].A_km2, Ap, id);
  // the DGA rational: C(T=10) 0,080 (V Region) × Tabla 3.26, intensity at the Tc of the pluvial basin
  const idf = makeIdf({ station: "Quillota" });
  assert.ok(near(val(out, "q_dga_rational_T100"), (0.08 * 1.59 * idf.rain(tcP, 100).mmh * Ap) / 3.6, 1e-9));
  assert.ok(near(val(out, "q_dga_rational_T10"), (0.08 * idf.rain(tcP, 10).mmh * Ap) / 3.6, 1e-9));
});

test("manual basin: pluvialArea_km2 given (morphometry of the total flagged), or the total area flagged", async () => {
  const d = tmp();
  const basin = { A_km2: 300, L_km: 35, Lg_km: 15, S: 0.05, H_m: 2000, Hm_m: 900, lat: -33.2, slope_mean: 0.35 };
  const a = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10] }, design_flow: { basin: { ...basin, pluvialArea_km2: 180 }, hydroZone: "I", tc: { method: "california" } } }), "a.hidro.json"));
  assert.equal(a.ok, true, JSON.stringify(a.error));
  assert.equal(val(a, "area_pluvial"), 180);
  assert.ok(codes(a).includes("pluvial_area") && codes(a).includes("pluvial_morphometry_total"));
  assert.equal(a.result.methods.find((m) => m.id === "hu_linsley").A_km2, 180);
  const b = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10] }, design_flow: { basin, hydroZone: "I", tc: { method: "california" } } }), "b.hidro.json"));
  assert.ok(codes(b).includes("pluvial_area_unknown") && val(b, "area_pluvial") === 300);
  const c = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10] }, design_flow: { basin: { ...basin, pluvialArea_km2: 400 } } }), "c.hidro.json"));
  assert.match(JSON.stringify(c.error), /pluvialArea_km2/);
});

// ------------------------------------------------------------------ Gray synthetic UH (DGA §3.2.2)

test("Gray UH: eq. 3.19 reproduces Tabla 3.44, and ecs. 3.16–3.18 the parameters of the three DGA examples", () => {
  const T344 = { 2: { 0.125: 1.2, 0.375: 6.6, 0.625: 11.2, 0.875: 13.3, 1: 13.5, 1.375: 12.1, 1.875: 8.3, 2.875: 2.6 },
    5: { 0.375: 3.7, 0.875: 21.0, 1: 21.9, 1.625: 10.9, 2.375: 1.7 }, 7.6: { 0.375: 1.8, 0.625: 13.2, 0.875: 25.5, 1: 27.2, 1.125: 25.7, 1.375: 17.7, 1.625: 9.4, 1.875: 4.2, 2.125: 1.6 },
    10: { 0.375: 0.9, 0.875: 28.7, 1: 31.3, 1.125: 29.1, 1.625: 7.8 } }; // the γ = 7,6 column is Tabla 3.46 (Manflas)
  for (const [g, row] of Object.entries(T344)) for (const [x, q] of Object.entries(row)) assert.ok(Math.abs(grayOrdinate(+x, +g) - q) <= 0.11, `γ ${g}, t/tp ${x}: ${grayOrdinate(+x, +g).toFixed(2)} vs ${q}`);
  // §3.2.5 a2, b2, c2: tp/γ, tp (min) and γ
  const ex = [[{ L: 45, S: 0.49 }, 46.7, 355.6, 7.6], [{ L: 15, S: 0.41 }, 39.9, 238.1, 6.0], [{ L: 32, S: 0.10 }, 50.1, 440.8, 8.8]];
  for (const [b, tg, tp, g] of ex) {
    const p = grayParams(b);
    assert.ok(Math.abs(p.tpOverGamma - tg) < 0.06 && near(p.tpMin, tp, 0.01) && Math.abs(p.gamma - g) < 0.05, JSON.stringify(p));
  }
  assert.equal(grayParams({ L: 300, S: 0.05 }).defined, false, "0,34·(L/√S)^0,155 ≥ 1: no solution");
});

test("Gray UH: peaks of the DGA examples (Tablas 3.48, 3.50; Manflas 3.46 with 0,3 mm of effective rain)", () => {
  const pocuro = grayPeak({ A: 134, tc_h: 1.55, P: 27.7, CN: 96, L: 15, S: 0.41 });
  const chillan = grayPeak({ A: 224, tc_h: 3.55, P: 76.5, CN: 98, L: 32, S: 0.10 });
  const manflas = grayPeak({ A: 221, tc_h: 5.3, P: 32.7, CN: 66, L: 45, S: 0.49 });
  assert.equal(pocuro.N, 2); assert.equal(chillan.N, 3); assert.equal(manflas.N, 5); // blocks of the examples
  assert.ok(near(pocuro.Qp, 154.9, 0.03), `Pocuro ${pocuro.Qp}`);   // +2,1 %
  assert.ok(near(chillan.Qp, 624.5, 0.05), `Chillán ${chillan.Qp}`); // +4,4 %
  assert.ok(near(manflas.Qp, 3.20, 0.15), `Manflas ${manflas.Qp}`);  // −12 %: its table does not add up (see the HIDRO-CONTRACT)
});

// ------------------------------------------------------------------ DGA rational formula (§3.1.3)

test("DGA rational: Tablas 3.26/3.27 reproduce Manflas (3.31), Pocuro (3.36) and Chillán (3.41)", () => {
  // intensity = P24(T)·CD/tc of each table
  const q = (region, A, P24, CD, tc, T) => dgaRational({ A, region, i: (P24 * CD) / tc, T }).Q;
  assert.ok(near(q("III", 221, 45, 0.47, 5.3, 10), 2.2, 0.03) && near(q("III", 221, 80, 0.47, 5.3, 100), 5.2, 0.03) && near(q("III", 221, 69.6, 0.47, 5.3, 50), 4.2, 0.03));
  assert.ok(near(q("V", 134, 90, 0.216, 1.55, 10), 37.2, 0.01) && near(q("V", 134, 145.3, 0.216, 1.55, 100), 97.7, 0.03)); // the table rounds C to 0,13
  assert.ok(near(q("VIII", 224, 175, 0.338, 3.55, 10), 374.1, 0.01) && near(q("VIII", 224, 248, 0.338, 3.55, 100), 543.3, 0.01));
  assert.ok(near(q("VIII", 224, 151.2, 0.338, 3.55, 5), 322.6, 0.02)); // the table rounds C to 0,36
  for (const [r, col] of Object.entries(FREQ_FACTOR)) assert.equal(col[2], 1, `${r}: C(10)/C(10) = 1`);
  assert.ok(near(freqFactor("IV-Choapa", 100).f, 2.56, 1e-12) && freqFactor("III", 150).outside);
});

test("design_flow: Gray and the DGA rational are contrast with their scope; Verni-King uses the factor of its region", async () => {
  const d = tmp();
  const basin = { A_km2: 134, L_km: 15, Lg_km: 10, S: 0.063, H_m: 940, Hm_m: 500, lat: -(32 + 54 / 60), slope_mean: 0.41, pluvialArea_km2: 134 };
  const inputs = (extra = {}) => ({ rainfall: { idfStation: "Quillota", T: [10, 100, 150] }, design_flow: { basin, hydroZone: "I", tc: { method: "california" }, dga: { region: "IV-Choapa", zone: "Kp" }, ...extra } });
  const a = await run("design_flow", writeCase(d, caseOf(inputs()), "a.hidro.json"));
  assert.equal(a.ok, true, JSON.stringify(a.error));
  const m = Object.fromEntries(a.result.methods.map((x) => [x.id, x]));
  assert.equal(a.result.governs.method, "hu_linsley");
  for (const id of ["hu_gray", "dga_rational", "verni_king"]) assert.equal(m[id].role, "contrast", id);
  assert.ok(m.dga_rational.values[150].Q === null && /100 años/.test(m.dga_rational.values[150].outOfScope));
  // Verni-King with the IV-Choapa column of Tabla 3.26 (T = 100: 2,56), not the III column koi-flow carries (1,32)
  assert.ok(near(m.verni_king.values[100].C / m.verni_king.values[10].C, 2.56, 1e-9));
  const sc = Object.fromEntries(a.result.scope.methods.map((x) => [x.id, x]));
  assert.ok(sc.hu_gray.applies && sc.hu_gray.notes.some((n) => /§3.2.4/.test(n)));
  const u = await run("design_flow", writeCase(d, caseOf(inputs({ landUse: "urban" })), "u.hidro.json"));
  assert.equal(u.result.scope.methods.find((x) => x.id === "dga_rational").applies, false, "Tabla 3.27 only for natural basins");
  const far = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10] }, design_flow: { basin: { ...basin, lat: -42 }, hydroZone: "III", tc: { method: "california" }, dga: { region: "IX" } } }), "far.hidro.json"));
  const fsc = Object.fromEntries(far.result.scope.methods.map((x) => [x.id, x]));
  assert.equal(fsc.dga_rational.applies, false, "south of region IX");
  assert.equal(fsc.hu_gray.applies, true, "the synthetic UHs reach region X");
});

// ------------------------------------------------------------------ several gauges (MC 3.702.8; koi-flow transponerRegional)

const haversine = (a, b) => {
  const R = 6371, r = Math.PI / 180, dp = (b.lat - a.lat) * r, dl = (b.lon - a.lon) * r;
  return 2 * R * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dl / 2) ** 2));
};

test("regional: donors transposed by (A/Ac)^0,88 and weighted by 1/distance; contrast and homogeneity flagged by default", async () => {
  const d = tmp();
  const site = { lon: -71.07, lat: -32.9 };
  const donors = [
    { name: "Estación A", area_km2: 150, lon: -71.2, lat: -32.7, quantiles: { 10: 40, 100: 110 }, source: "estudio X" },
    { name: "Estación B", area_km2: 260, lon: -70.8, lat: -33.3, quantiles: { 10: 15, 100: 50 }, source: "estudio X", daily: true, instantaneousFactor: 1.8 },
  ];
  const basin = { A_km2: 200, L_km: 25, Lg_km: 10, S: 0.06, H_m: 1500, Hm_m: 700, lat: -32.9, slope_mean: 0.3, pluvialArea_km2: 200 };
  const inputs = (gauges, extra = {}) => ({ rainfall: { idfStation: "Quillota", T: [10, 100] }, design_flow: { basin, hydroZone: "I", tc: { method: "california" }, gauges, ...extra } });
  const out = await run("design_flow", writeCase(d, caseOf(inputs({ stations: donors })), "a.hidro.json"));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const rg = out.result.methods.find((m) => m.id === "regional");
  assert.equal(rg.role, "contrast"); assert.equal(out.result.governs.method, "hu_linsley");
  assert.ok(codes(out).includes("regional_homogeneity"));
  const w = donors.map((x) => 1 / Math.max(haversine(x, site), 1)), sw = w[0] + w[1];
  for (const T of [10, 100]) {
    const qa = 40 * (200 / 150) ** 0.88 * (T === 10 ? 1 : 110 / 40), qb = 1.8 * (T === 10 ? 15 : 50) * (200 / 260) ** 0.88;
    assert.ok(near(rg.values[T].Q, (w[0] * qa + w[1] * qb) / sw, 1e-9), `T = ${T}`);
  }
  assert.ok(near(rg.stations[0].weight + rg.stations[1].weight, 1, 1e-12));
  // governs when the engineer says so, with the homogeneity declared
  const gov = await run("design_flow", writeCase(d, caseOf(inputs({ stations: donors, role: "governs", homogeneity: "dócima de Langbein (3.702.801) aceptada para A y B" })), "b.hidro.json"));
  assert.equal(gov.result.governs.method, "regional");
  assert.ok(!codes(gov).includes("regional_homogeneity"));
  assert.equal(val(gov, "q_design_T100"), gov.result.methods.find((m) => m.id === "regional").values[100].Q);
  assert.ok(gov.result.methods.filter((m) => m.id !== "regional").every((m) => m.role === "contrast"));
  // equal weights; one donor is not a region; two governing gauged methods are an input error
  const eq = await run("design_flow", writeCase(d, caseOf(inputs({ stations: donors, weighting: "equal" })), "c.hidro.json"));
  assert.ok(near(eq.result.methods.find((m) => m.id === "regional").values[10].Q, (40 * (200 / 150) ** 0.88 + 1.8 * 15 * (200 / 260) ** 0.88) / 2, 1e-9));
  const one = await run("design_flow", writeCase(d, caseOf(inputs({ stations: [donors[0]] })), "d.hidro.json"));
  assert.match(JSON.stringify(one.error), /two or more gauges/);
  const both = await run("design_flow", writeCase(d, caseOf(inputs({ stations: donors, role: "governs" }, { gauge: { area_km2: 150, quantiles: { 10: 40, 100: 110 }, source: "x" } })), "e.hidro.json"));
  assert.match(JSON.stringify(both.error), /only one gauged method governs/);
});

test("regional: a donor from a streamflow run in the store (mean daily × factor), and a donor without factor left out", async () => {
  const d = tmp();
  const sf = writeRun({
    store: join(d, ".nxh", "runs"), op: "streamflow", caseInfo: { path: join(d, "s.hidro.json"), bytes: Buffer.from("{}") },
    result: { op: "streamflow", values: [{ id: "n_years", value: 12 }, { id: "qmd_T10", value: 20 }, { id: "qmd_T100", value: 60 }], station: { code: "05410002", name: "Río X en Y", lon: -71.3, lat: -32.6 }, flags: [] },
    status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
  }).manifest.runId;
  const basin = { A_km2: 200, L_km: 25, Lg_km: 10, S: 0.06, H_m: 1500, Hm_m: 700, lat: -32.9, pluvialArea_km2: 200 };
  const stations = [
    { runId: sf, area_km2: 180, instantaneousFactor: 1.5 },
    { name: "C", area_km2: 220, lon: -70.9, lat: -33.0, quantiles: { 10: 50, 100: 140 }, source: "estudio" },
    { name: "D", area_km2: 210, lon: -70.9, lat: -33.1, quantiles: { 10: 30, 100: 90 }, source: "estudio", daily: true },
  ];
  const out = await run("design_flow", writeCase(d, caseOf({ rainfall: { idfStation: "Quillota", T: [10, 100] }, design_flow: { basin, hydroZone: "I", tc: { method: "california" }, gauges: { stations } } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const rg = out.result.methods.find((m) => m.id === "regional");
  assert.equal(rg.stations.length, 2);
  assert.equal(rg.stations[0].runId, sf); assert.equal(rg.stations[0].lon, -71.3, "coordinates from the run's station");
  assert.ok(near(rg.stations[0].Q[100], 1.5 * 60 * (200 / 180) ** 0.88, 1e-12));
  assert.ok(codes(out).includes("regional_no_factor") && codes(out).includes("regional_short_record"));
});
