import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { capabilities, validate, run, runs, show, query } from "../engine/src/index.js";
import { validateCase } from "../engine/src/case.js";
import { newRunId, RUN_ID_RE } from "../engine/src/run-store.js";
import { tmp, rect, writeCase, baseCase, manningRect } from "./helpers.js";

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

test("runId has the opennodex format (UTC stamp + 6 hex)", () => {
  const id = newRunId(new Date("2026-12-01T15:30:07Z"));
  assert.match(id, RUN_ID_RE);
  assert.ok(id.startsWith("20261201T153007-"));
});

test("capabilities lists the ops and the pinned koi-flow commit", () => {
  const c = capabilities();
  assert.equal(c.contractVersion, "0.20.0");
  assert.deepEqual(c.ops.map((o) => o.name), ["normal_depth", "watershed", "return_period", "rainfall", "stations", "streamflow", "design_flow", "culvert", "bridge", "terrain", "profiles", "report", "export_koi", "export_hecras"]);
  assert.equal(c.externals.koiFlow.present, true);
  assert.equal(c.externals.koiFlow.matchesPin, true);
});

test("case validation: contract tag, structure type, site, adopted needs justification", () => {
  assert.equal(validateCase(baseCase()).ok, true);
  const bad = validateCase({
    contract: "hidro/0.9", name: "", structure: { type: "dam", roadCategory: "x" },
    site: { lon: 200, lat: -38 }, adopted: { T: { value: 100 } },
  });
  const paths = bad.errors.map((e) => e.path).sort();
  assert.deepEqual(paths, ["adopted.T", "contract", "name", "site.lon", "structure.roadCategory", "structure.type"]);
  assert.equal(validateCase({ ...baseCase(), contract: "hidro/1.0" }).ok, false, "another major is refused");
  assert.equal(validateCase({ ...baseCase(), contract: "hidro/0.0" }).ok, true, "an earlier minor is accepted");
});

test("validate reports unreadable JSON instead of throwing", () => {
  const d = tmp();
  const v = validate(writeCase(d, "{ not json"));
  assert.equal(v.ok, false);
  assert.match(v.errors[0].message, /not valid JSON/);
});

test("normal_depth matches the closed-form Manning solution of a rectangular channel", async () => {
  const d = tmp();
  const [b, Q, n, S] = [4, 10, 0.015, 0.001];
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(b), Q, n, slope: S } }));
  const out = await run("normal_depth", p);
  assert.equal(out.ok, true);
  assert.equal(out.exitCode, 0);
  const val = (id) => out.result.values.find((v) => v.id === id).value;
  const y = val("depth_max");
  assert.ok(Math.abs(manningRect(b, y, n, S) - Q) / Q < 1e-4, `Q(y=${y}) should be ${Q}`);
  assert.ok(Math.abs(val("area") - b * y) < 1e-6);
  assert.ok(Math.abs(val("velocity") - Q / (b * y)) < 1e-6);
  assert.equal(val("regime"), "subcrítico");
  for (const v of out.result.values) {
    assert.ok(v.method && v.source && v.unit && v.inputs && v.assumptions, `${v.id} carries its provenance`);
  }
});

test("a run is stored with hashes that match the files on disk", async () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(3), Q: 5, n: 0.03, slope: 0.002 } }));
  const out = await run("normal_depth", p);
  const dir = join(d, ".nxh", "runs", out.runId);
  const m = JSON.parse(readFileSync(join(dir, "run_manifest.json"), "utf8"));
  assert.equal(m.runId, out.runId);
  assert.equal(m.contract, "hidro");
  assert.equal(m.inputs[0].sha256, sha(join(dir, "case.snapshot.json")));
  assert.equal(m.inputs[0].sha256, sha(p), "the snapshot is the exact case bytes");
  assert.equal(m.outputs[0].sha256, sha(join(dir, "result.json")));
  assert.equal(m.externals.koiFlow.matchesPin, true);
  assert.equal(m.externals.koiFlow.dir, undefined, "no machine paths in the externals record");
  assert.equal(show(join(d, ".nxh", "runs"), out.runId).intact, true);
});

test("query reads one value back without re-running; unknown ids list the available ones", async () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(4), Q: 10, n: 0.015, slope: 0.001 } }));
  const out = await run("normal_depth", p);
  const store = join(d, ".nxh", "runs");
  const q = query(store, out.runId, "wse");
  assert.equal(q.ok, true);
  assert.equal(q.value.value, out.result.values.find((v) => v.id === "wse").value);
  const miss = query(store, out.runId, "nope");
  assert.equal(miss.ok, false);
  assert.match(miss.error.message, /available: wse/);
  assert.equal(runs(store).runs.length, 1);
});

test("bad op inputs: the run is recorded as failed (exit 1); an invalid case records nothing (exit 2)", async () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(4), Q: -1, n: 0.015, slope: 0.001 } }));
  const out = await run("normal_depth", p);
  assert.equal(out.ok, false);
  assert.equal(out.exitCode, 1);
  assert.match(out.error.message, /Q: discharge/);
  const s = show(join(d, ".nxh", "runs"), out.runId);
  assert.equal(s.manifest.status, "failed");

  const d2 = tmp();
  const invalid = await run("normal_depth", writeCase(d2, { contract: "hidro/0.1" }));
  assert.equal(invalid.exitCode, 2);
  assert.equal(runs(join(d2, ".nxh", "runs")).runs.length, 0);
  assert.equal((await run("nope", p)).exitCode, 2);
});

test("an overflowing section is flagged, not silently reported", async () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(1, 0.2), Q: 20, n: 0.03, slope: 0.001 } }));
  const out = await run("normal_depth", p);
  assert.equal(out.ok, true);
  assert.ok(out.result.warnings.some((w) => /desborda/.test(w)));
});
