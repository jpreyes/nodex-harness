// return_period and rainfall: MC-V3 2019 tables, IDF, Bell and daily series by hydrological year.
// Every check compares against an independent value: the number printed in the Manual (page cited),
// a closed form, or the other MC table.
import test from "node:test";
import assert from "node:assert/strict";
import { run } from "../engine/src/index.js";
import { MC, IDF_STATIONS, stationName } from "../engine/src/mc/tables.js";
import { makeIdf, IDF_MINUTES } from "../engine/src/mc/idf.js";
import { parseDaily, hydroYearMaxima } from "../engine/src/hydro/series.js";
import { tmp, writeCase } from "./helpers.js";

const caseOf = (structure, inputs = {}) => ({ contract: "hidro/0.1", name: "Obra de prueba", structure, inputs });
const val = (out, id) => out.result.values.find((v) => v.id === id)?.value;
const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

test("MC tables: 36 stations, values as printed, and CD (403.A) consistent with 402.A at T = 10", () => {
  assert.equal(IDF_STATIONS.length, 36);
  const I = MC.idf_pluviographic.stations, CD = MC.duration_coefficients.stations, H = MC.idf_pluviographic.durations_h;
  assert.deepEqual(I.Putre["10"], [12.19, 8.66, 5.14, 3.62, 2.85, 2.30, 1.94, 1.66, 1.37, 1.17]); // p. 686
  assert.deepEqual(I.Quilaco["25"], [23.95, 18.26, 12.99, 10.56, 9.45, 8.65, 7.96, 7.50, 7.01, 6.01]); // p. 688, rows interleaved in the text
  assert.deepEqual(MC.frequency_coefficients.stations.Quilaco, [0.66, 0.86, 1.00, 1.13, 1.17, 1.30, 1.43, 1.56]); // p. 690
  assert.equal(stationName("quinta normal"), "Santiago-Quinta Normal");
  assert.throws(() => stationName("Atlantis"), /Tabla 3.702.402.A/);
  // CD(t) = P(t)/P(24 h) at T = 10: the two tables were extracted independently
  for (const n of IDF_STATIONS) {
    const p = I[n]["10"].map((i, k) => i * H[k]);
    p.forEach((x, k) => assert.ok(Math.abs(x / p[9] - CD[n][k]) <= 0.025, `${n} ${H[k]} h: ${(x / p[9]).toFixed(3)} vs ${CD[n][k]}`));
  }
});

test("IDF: Bell is 1 at 60 min and T = 10, the pluviometric equation is reproduced, and rainfall grows with T", () => {
  const putre = makeIdf({ station: "Putre" });
  assert.ok(close(putre.rain(60, 10).mm, 12.19, 1e-9));
  const bell60 = (0.54 * 60 ** 0.25 - 0.5) * (0.21 * Math.log(10) + 0.52);
  assert.ok(close(bell60, 1, 0.01), `Bell factor at 60 min, T = 10: ${bell60}`);
  assert.ok(close(putre.rain(30, 10).mm, (0.54 * 30 ** 0.25 - 0.5) * (0.21 * Math.log(10) + 0.52) * 12.19));
  const q = makeIdf({ station: "Quilaco", p10d: 100 });
  assert.ok(close(q.rain(60, 10).mm, 1.1 * 0.17 * 1.00 * 100)); // ec. 3.702.404.1
  assert.ok(close(q.rain(1440, 100).mm, 1.1 * 1.00 * 1.43 * 100));
  for (const n of IDF_STATIONS) {
    for (const p10d of [undefined, 80]) {
      const idf = makeIdf({ station: n, p10d });
      for (const t of IDF_MINUTES) {
        let prev = 0;
        for (const T of [2, 5, 10, 20, 25, 50, 75, 100, 150, 200, 300]) {
          const mm = idf.rain(t, T).mm;
          assert.ok(mm >= prev - 1e-9, `${n} ${p10d ?? "graf"} t=${t} T=${T}: ${mm} < ${prev}`);
          prev = mm;
        }
      }
    }
  }
});

test("daily series: maxima by hydrological year (April–March) and incomplete years discarded", () => {
  const { rows } = parseDaily("fecha;pp\n15/03/2001;12,5\n01/04/2001;3\n2001-04-02;40\n2001-04-03;NA\n");
  assert.deepEqual(rows.map((r) => r.v), [12.5, 3, 40, null]);
  const hy = hydroYearMaxima(rows, { minCompleteness: 0.8 });
  assert.deepEqual(hy.years.map((y) => [y.label, y.max]), [["2000/01", 12.5], ["2001/02", 40]]);
  assert.equal(hy.valid.length, 0, "a few days are not a complete year");
});

test("return_period: Tabla 3.702.2.B by type of work and road category, with freeboard and missing-class errors", async () => {
  const d = tmp();
  const b = await run("return_period", writeCase(d, caseOf({ type: "bridge", roadCategory: "primary" })));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.deepEqual([val(b, "T_design"), val(b, "T_verification"), val(b, "freeboard_design"), val(b, "freeboard_verification")], [200, 300, 1.0, 0.3]);
  const c = await run("return_period", writeCase(d, caseOf({ type: "culvert", roadCategory: "collector" }, { return_period: { culvertClass: "small" } }), "c.hidro.json"));
  assert.deepEqual([val(c, "T_design"), val(c, "T_verification"), val(c, "life_years"), val(c, "risk_design")], [25, 50, 30, 71]);
  const dp = await run("return_period", writeCase(d, caseOf({ type: "bank_protection", roadCategory: "collector" }), "dp.hidro.json"));
  assert.equal(val(dp, "T_design"), 100);
  assert.equal(val(dp, "T_verification"), undefined, "defensas: sin T de verificación");
  const miss = await run("return_period", writeCase(d, caseOf({ type: "culvert", roadCategory: "primary" }), "m.hidro.json"));
  assert.equal(miss.exitCode, 1);
  assert.match(miss.error.message, /culvertClass/);
  const ch = await run("return_period", writeCase(d, caseOf({ type: "channel", roadCategory: "primary" }), "ch.hidro.json"));
  assert.match(ch.error.message, /no cubre/);
});

test("rainfall, pluviographic: Tabla 3.702.402.A values, T from the structure, IDF table and flags", async () => {
  const d = tmp();
  const out = await run("rainfall", writeCase(d, caseOf({ type: "bridge", roadCategory: "collector" }, { rainfall: { idfStation: "Putre" } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.deepEqual(out.result.T.values, [100, 150]);
  assert.ok(close(val(out, "p1h_T100"), 20.09));          // p. 686
  assert.ok(close(val(out, "p24_T100"), 1.69 * 24, 1e-9));
  assert.ok(val(out, "p24_T150") > val(out, "p24_T100"));
  assert.equal(out.result.tables.idf.rows.length, IDF_MINUTES.length);
  for (const v of out.result.values) assert.ok(v.method && v.source && v.unit && v.inputs && v.assumptions, `${v.id} provenance`);

  const far = await run("rainfall", writeCase(d, caseOf({ type: "bridge" }, { rainfall: { idfStation: "Putre", T: [300] } }), "far.hidro.json"));
  assert.deepEqual(far.result.flags.map((f) => f.code).sort(), ["T_outside_table", "bell_outside_range"].sort());
  const qn = await run("rainfall", writeCase(d, caseOf({ type: "bridge" }, { rainfall: { idfStation: "Quinta Normal", T: [100] } }), "qn.hidro.json"));
  assert.ok(qn.result.flags.some((f) => f.code === "bell_table_mismatch"));
  const noT = await run("rainfall", writeCase(d, caseOf({ type: "channel" }, { rainfall: { idfStation: "Putre" } }), "noT.hidro.json"));
  assert.equal(noT.exitCode, 1);
});

test("rainfall from a daily series: P10D by frequency analysis of hydrological-year maxima", async () => {
  const d = tmp();
  // 24 hydrological years 1990/91…2013/14, complete; the yearly peak falls in March of the next calendar year,
  // so a calendar-year grouping would shift every maximum by one year. Plus an incomplete 2014/15.
  const peaks = [62, 81, 55, 97, 70, 66, 88, 74, 59, 103, 77, 68, 92, 61, 84, 72, 95, 58, 79, 86, 65, 99, 71, 80];
  const lines = ["fecha,pp_mm"];
  for (let k = 0; k < peaks.length; k++) {
    const y = 1990 + k;
    for (let t = Date.UTC(y, 3, 1); t < Date.UTC(y + 1, 3, 1); t += 86_400_000) {
      const iso = new Date(t).toISOString().slice(0, 10);
      lines.push(`${iso},${iso === `${y + 1}-03-10` ? peaks[k] : 1}`);
    }
  }
  for (let t = Date.UTC(2014, 3, 1); t < Date.UTC(2014, 6, 1); t += 86_400_000) lines.push(`${new Date(t).toISOString().slice(0, 10)},150`);
  writeCase(d, lines.join("\n"), "pp.csv");
  const p = writeCase(d, caseOf({ type: "culvert", roadCategory: "collector" }, {
    return_period: { culvertClass: "large" },
    rainfall: { idfStation: "Chillán", daily: "pp.csv", distribution: "normal" },
  }));
  const out = await run("rainfall", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const f = out.result.frequency;
  assert.equal(f.n, 24);
  assert.deepEqual(f.discarded, ["2014/15"], "the 150 mm of the incomplete year must not enter");
  const mean = peaks.reduce((a, b) => a + b, 0) / peaks.length;
  const sd = Math.sqrt(peaks.reduce((a, b) => a + (b - mean) ** 2, 0) / (peaks.length - 1));
  assert.ok(close(val(out, "p10d"), mean + 1.2815516 * sd, 1e-3), "normal quantile, T = 10");
  assert.ok(close(val(out, "p24_T50"), 1.1 * 1.0 * 1.30 * val(out, "p10d"), 1e-9), "ec. 3.702.404.1 with Chillán CF(50) = 1,30");
  assert.equal(out.result.mode, "pluviometric");
  assert.ok(!out.result.flags.some((x) => x.code === "short_record"));

  const am = await run("rainfall", writeCase(d, caseOf({ type: "culvert" }, { rainfall: { idfStation: "Chillán", T: [25], annualMax: Object.fromEntries(peaks.slice(0, 12).map((x, i) => [1990 + i, x])) } }), "am.hidro.json"));
  assert.deepEqual(am.result.flags.map((x) => x.code).sort(), ["completeness_unknown", "distribution_suggested", "short_record"]);
});
