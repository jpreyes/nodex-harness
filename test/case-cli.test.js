// `nxh adopt`, `nxh case new` and `nxh case status` (cli/case.js) — as a child process, on a synthetic
// culvert case (no watershed, flows given in the case: runs offline in well under a second).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, copyFileSync, renameSync } from "node:fs";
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

test("case set: dotted field, dry-run, unset; contract and adopted refused; the result stays valid", () => {
  const d = tmp();
  const p = join(d, "obra.hidro.json");
  assert.equal(nxh("case", "new", p, "--name", "Obra", "--type", "culvert", "--json").status, 0);
  const before = readFileSync(p, "utf8");
  const dry = json(nxh("case", "set", p, "inputs.culvert.D_m", "--value", "1.5", "--dry-run", "--json"));
  assert.equal(dry.ok, true);
  assert.equal(JSON.parse(dry.text).inputs.culvert.D_m, 1.5);
  assert.equal(readFileSync(p, "utf8"), before, "dry-run writes nothing");
  for (const [args, path] of [
    [["adopted.culvert", "--value", "{}"], "path"],
    [["contract", "--value", "\"hidro/0.1\""], "path"],
    [["inputs", "--value", "{}"], "path"],
    [["site", "--value", "{\"lon\": 500, \"lat\": 0}"], "site.lon"],
    [["inputs.culvert", "--value", "{not json"], "value"],
    [["inputs..x", "--value", "1"], "path"],
  ]) {
    const r = nxh("case", "set", p, ...args, "--json");
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(JSON.parse(r.stdout).errors[0].path, path, args.join(" "));
  }
  assert.equal(readFileSync(p, "utf8"), before, "refused sets write nothing");
  const set = json(nxh("case", "set", p, "inputs.return_period", "--value", "{\"culvertClass\":\"large\"}", "--json"));
  assert.equal(set.previous, null);
  assert.equal(JSON.parse(readFileSync(p, "utf8")).inputs.return_period.culvertClass, "large");
  const un = json(nxh("case", "set", p, "inputs.return_period.culvertClass", "--unset", "--json"));
  assert.equal(un.previous, "large");
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).inputs.return_period, {});
  const st = json(nxh("case", "status", p, "--json"));
  assert.deepEqual(st.stages.find((x) => x.key === "culvert").inputs, ["inputs.return_period", "inputs.culvert"]);
});

test("run --progress: start and end lines on stderr as JSON, stdout unchanged", () => {
  const d = tmp();
  const p = join(d, "obra.hidro.json");
  nxh("case", "new", p, "--name", "Obra", "--type", "culvert", "--road", "collector", "--json");
  nxh("case", "set", p, "inputs.return_period", "--value", "{\"culvertClass\":\"small\"}", "--json");
  const r = nxh("run", "return_period", p, "--progress", "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  const ev = r.stderr.trim().split(/\r?\n/).map((l) => JSON.parse(l).progress);
  assert.deepEqual(ev.map((e) => e.stage), ["start", "end"]);
  assert.equal(ev[1].ok, true);
  assert.equal(ev[0].op, "return_period");
  assert.equal(nxh("run", "return_period", p, "--json").stderr, "", "no progress without the flag");
});

test("two cases in one folder: each sees its own runs; adopting the other's run is said; a renamed case keeps its runs", () => {
  const d = tmp();
  const a = join(d, "a.hidro.json"), b = join(d, "b.hidro.json");
  copyFileSync(EXAMPLE, a);
  copyFileSync(EXAMPLE, b);
  const ra = json(nxh("run", "culvert", a, "--json")), rb = json(nxh("run", "culvert", b, "--json"));
  assert.equal(ra.ok && rb.ok, true);

  const la = json(nxh("runs", "list", "--case", a, "--json"));
  assert.deepEqual(la.runs.map((r) => [r.runId, r.case]), [[ra.runId, "a.hidro.json"]]);
  assert.equal(la.otherCases, 1);
  assert.equal(json(nxh("runs", "list", "--case", a, "--all", "--json")).runs.length, 2);
  assert.equal(json(nxh("runs", "list", "--store", join(d, ".nxh", "runs"), "--json")).runs.length, 2);

  // the status of b offers b's run, not a's (which may be newer or older)
  const sb = json(nxh("case", "status", b, "--json"));
  const cb = sb.stages.find((s) => s.key === "culvert");
  assert.equal(cb.latest.runId, rb.runId);
  assert.equal(cb.runCount, 1);
  assert.equal(sb.runCount, 1);
  assert.equal(sb.otherCases, 1);
  assert.equal(json(nxh("case", "status", a, "--json")).stages.find((s) => s.key === "culvert").latest.runId, ra.runId);

  // adopting a's run in b is allowed, and both the adoption and the status say whose run it is
  const ad = json(nxh("adopt", "culvert", ra.runId, "--case", b, "--justification", "misma obra, otra alternativa", "--json"));
  assert.equal(ad.ok, true);
  assert.equal(ad.fromCase, "a.hidro.json");
  assert.match(ad.warnings[0], /a\.hidro\.json/);
  assert.match(json(nxh("case", "status", b, "--json")).stages.find((s) => s.key === "culvert").issues.join(" "), /se hizo con el caso a\.hidro\.json/);
  assert.equal(json(nxh("adopt", "culvert", rb.runId, "--case", b, "--justification", "la propia", "--json")).fromCase, undefined);

  // a renamed case: the runs of a file that is no longer in the folder belong to every case of it
  renameSync(a, join(d, "c.hidro.json"));
  const lc = json(nxh("runs", "list", "--case", join(d, "c.hidro.json"), "--json"));
  assert.deepEqual(lc.runs.map((r) => r.runId), [ra.runId]);
  assert.equal(lc.otherCases, 1);
});
