// `nxh adopt`, `nxh case new` and `nxh case status` (cli/case.js) — as a child process, on a synthetic
// culvert case (no watershed, flows given in the case: runs offline in well under a second).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmp, writeCase, baseCase, rect } from "./helpers.js";

const NXH = fileURLToPath(new URL("../cli/nxh.js", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../examples/alcantarilla-cajon.hidro.json", import.meta.url));
const nxh = (...args) => spawnSync(process.execPath, [NXH, ...args], { encoding: "utf8" });
const json = (r) => JSON.parse(r.stdout);

test("adopt: dry-run proposes the case text, a real adopt writes it; bad adoptions exit 2 and write nothing", () => {
  const d = tmp();
  const p = join(d, "alc.hidro.json");
  copyFileSync(EXAMPLE, p);
  const before = readFileSync(p, "utf8");
  const run = json(nxh("run", "culvert", p, "--json"));
  assert.equal(run.ok, true);

  const dry = nxh("adopt", "culvert", run.runId, "--case", p, "--justification", "control de entrada, cumple He", "--dry-run", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  const d1 = json(dry);
  assert.equal(d1.dryRun, true);
  assert.equal(readFileSync(p, "utf8"), before, "a dry run writes nothing");
  assert.deepEqual(JSON.parse(d1.text).adopted.culvert, { runId: run.runId, justification: "control de entrada, cumple He" });

  for (const [args, path] of [
    [["adopt", "culvert", run.runId, "--case", p, "--json"], "justification"],
    [["adopt", "bridge", run.runId, "--case", p, "--justification", "x", "--json"], "runId"],
    [["adopt", "report", run.runId, "--case", p, "--justification", "x", "--json"], "op"],
    [["adopt", "culvert", "20260101T000000-abcdef", "--case", p, "--justification", "x", "--json"], "runId"],
  ]) {
    const r = nxh(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(json(r).errors[0].path, path, args.join(" "));
  }
  assert.equal(readFileSync(p, "utf8"), before, "failed adoptions write nothing");

  const real = nxh("adopt", "culvert", run.runId, "--case", p, "--justification", "cumple", "--json");
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).adopted.culvert.runId, run.runId);
  assert.equal(json(nxh("validate", p, "--json")).ok, true, "the adopted case is still valid");
});

test("case status: the adopted culvert with its key values, then stale when its inputs change", () => {
  const d = tmp();
  const p = join(d, "alc.hidro.json");
  copyFileSync(EXAMPLE, p);
  let s = json(nxh("case", "status", p, "--json"));
  assert.equal(s.ok, true);
  assert.deepEqual(s.stages.map((x) => x.key), ["watershed", "streamflow", "design_flow", "culvert"]);
  assert.equal(s.stages[3].state, "pending");

  const run = json(nxh("run", "culvert", p, "--json"));
  s = json(nxh("case", "status", p, "--json"));
  assert.equal(s.stages[3].state, "available", "a run exists but nothing is adopted");
  assert.equal(s.stages[3].latest.runId, run.runId);

  nxh("adopt", "culvert", run.runId, "--case", p, "--justification", "cumple", "--json");
  s = json(nxh("case", "status", p, "--json"));
  const c = s.stages[3];
  assert.ok(["ok", "verify"].includes(c.state), c.state);
  assert.equal(c.run.runId, run.runId);
  assert.ok(c.values.some((v) => v.id === "he_design"), "key values come from the run");
  const he = run.result.values.find((v) => v.id === "he_design").value;
  assert.equal(c.values.find((v) => v.id === "he_design").value, he);

  const data = JSON.parse(readFileSync(p, "utf8"));
  data.inputs.culvert.length_m = 22;
  writeFileSync(p, JSON.stringify(data, null, 2));
  s = json(nxh("case", "status", p, "--json"));
  assert.equal(s.stages[3].state, "stale");
});

test("case new: a minimal valid case, never overwritten", () => {
  const d = tmp();
  const p = join(d, "nuevo.hidro.json");
  const r = nxh("case", "new", p, "--name", "Paso de prueba", "--type", "culvert", "--road", "collector", "--lon", "-71", "--lat", "-32", "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(nxh("validate", p, "--json")).ok, true);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).site.lat, -32);
  assert.equal(nxh("case", "new", p, "--name", "x", "--type", "culvert", "--json").status, 2, "never overwrites");
  assert.equal(nxh("case", "new", join(d, "x.hidro.json"), "--name", "x", "--type", "dam", "--json").status, 2);
  // a channel case with a normal_depth run is not part of the chain: status still answers
  const q = writeCase(d, baseCase({ normal_depth: { section: rect(4), Q: 10, n: 0.015, slope: 0.001 } }), "canal.hidro.json");
  assert.equal(json(nxh("case", "status", q, "--json")).stages.length, 3);
});
