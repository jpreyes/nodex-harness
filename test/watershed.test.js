// Op `watershed` on a synthetic DEM with a known catchment — no network.
// Skipped when the Python environment is missing (see engine/py/requirements.txt).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { run, show, query } from "../engine/src/index.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { tmp, writeCase } from "./helpers.js";

const GEN = fileURLToPath(new URL("./py/synthetic_dem.py", import.meta.url));
const py = pythonStatus();
const skip = py.present ? false : `Python environment unavailable: ${py.error}`;
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** Synthetic valley in a fresh folder; returns the folder and the generator's description. */
function valley(...flags) {
  const d = tmp();
  const r = spawnSync(pythonPath(), [GEN, d, ...flags], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { d, g: JSON.parse(r.stdout) };
}

const wsCase = (g, watershed = {}) => ({
  contract: "hidro/0.1", name: "Alcantarilla sintética", structure: { type: "culvert" },
  site: { ...g.outlet, label: "eje del valle" },
  inputs: { watershed: { dem: { path: "dem.tif" }, ...watershed } },
});
const val = (out, id) => out.result.values.find((v) => v.id === id).value;
const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.abs(b);

test("watershed delineates the analytic catchment and records basin.geojson with its hash", { skip }, async () => {
  const { d, g } = valley();
  const p = writeCase(d, wsCase(g));
  const out = await run("watershed", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.mode, "delineated");
  assert.ok(near(val(out, "area"), g.expected.area_km2, 0.02), `area ${val(out, "area")} vs ${g.expected.area_km2}`);
  assert.ok(near(val(out, "channel_length"), g.expected.channel_length_km, 0.03), `L ${val(out, "channel_length")}`);
  assert.ok(Math.abs(val(out, "channel_drop") - g.expected.channel_drop_m) <= 2);
  assert.ok(val(out, "snap_distance") < 1, "the click is on the axis: no snap");
  assert.equal(out.result.outlet.candidates.length, 1);
  assert.equal(out.result.quality, "ok", JSON.stringify(out.result.flags));
  for (const v of out.result.values) assert.ok(v.method && v.source && v.unit && v.inputs && v.assumptions, `${v.id} provenance`);

  const store = join(d, ".nxh", "runs");
  const s = show(store, out.runId);
  assert.equal(s.intact, true);
  const basin = s.manifest.outputs.find((o) => o.role === "basin");
  assert.equal(basin.sha256, sha(join(store, out.runId, "basin.geojson")));
  assert.deepEqual(out.result.files, [{ role: "basin", file: "basin.geojson" }]);
  assert.equal(s.manifest.externals.python.packages.pysheds, "0.5");
  const gj = JSON.parse(readFileSync(s.files[0].path, "utf8"));
  assert.deepEqual([...new Set(gj.features.map((f) => f.properties.role))], ["basin", "basin_raster", "main_channel", "click", "outlet", "candidate"]);
  assert.equal(query(store, out.runId, "area").value.value, val(out, "area"));
});

test("watershed grows the window until the basin no longer touches its edge", { skip }, async () => {
  const { d, g } = valley();
  const out = await run("watershed", writeCase(d, wsCase(g, { window: { initial_km: 1, max_km: 8 } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.dem.expansions >= 1);
  assert.ok(near(val(out, "area"), g.expected.area_km2, 0.02));
});

test("several streams within the snap radius flag the basin for verification; a pinned pick clears it", { skip }, async () => {
  const { d, g } = valley();
  const off = { lon: g.outlet.lon + 0.00025, lat: g.outlet.lat }; // ~24 m east of the axis
  const amb = await run("watershed", writeCase(d, wsCase(g, { outlet: off, snap: { radius_m: 60, minArea_km2: 0.001 } })));
  assert.equal(amb.ok, true, JSON.stringify(amb.error));
  assert.ok(amb.result.outlet.candidates.length > 1);
  assert.equal(amb.result.quality, "verify");
  assert.ok(amb.result.flags.some((f) => f.code === "snap_ambiguous"));
  assert.ok(near(val(amb, "area"), g.expected.area_km2, 0.03), "largest = the valley axis");

  const pinned = await run("watershed", writeCase(d, wsCase(g, { outlet: off, snap: { radius_m: 60, minArea_km2: 0.001, pick: 0 } }), "fijo.hidro.json"));
  assert.ok(!pinned.result.flags.some((f) => f.code === "snap_ambiguous"));
});

test("an imported boundary is measured as drawn and contrasted with the DEM catchment", { skip }, async () => {
  const { d, g } = valley();
  const out = await run("watershed", writeCase(d, wsCase(g, { boundary: "boundary.geojson" })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.mode, "boundary");
  assert.ok(near(val(out, "area"), g.expected.area_km2, 0.01), `area ${val(out, "area")}`);
  assert.ok(out.result.comparison.iou > 0.95, `IoU ${out.result.comparison.iou}`);
  assert.ok(!out.result.flags.some((f) => f.code === "boundary_mismatch"));
});

test("a basin cut by the edge of the project DEM fails (run recorded), and bad inputs are reported", { skip }, async () => {
  const { d, g } = valley("--no-north-ridge");
  const out = await run("watershed", writeCase(d, wsCase(g)));
  assert.equal(out.ok, false);
  assert.equal(out.exitCode, 1);
  assert.match(out.error.message, /borde del DEM del proyecto/);
  assert.equal(show(join(d, ".nxh", "runs"), out.runId).manifest.status, "failed");

  const bad = await run("watershed", writeCase(d, { ...wsCase(g, { snap: { pick: "biggest" } }), site: undefined }, "malo.hidro.json"));
  assert.equal(bad.exitCode, 1);
  assert.deepEqual(bad.error.inputErrors.map((e) => e.split(":")[0]), ["outlet", "snap.pick"]);
});

test("channel slope: Taylor–Schwarz leaves out reaches at one constant elevation (DEM-flattened reservoirs)", { skip }, () => {
  const code = `
import sys, json; sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL("../engine/py", import.meta.url)))})
from watershed import flat_runs, without_flats, taylor_schwarz
cum = [30.0 * k for k in range(334)]                      # 10 km, 30 m cells, upstream → outlet
uni = [500 - 0.05 * c for c in cum]
z = []
for c in cum:                                             # 0,05; a 3 km pond at 350 m; a 300 m dam face; 0,05
    z.append(500 - 0.05 * c if c <= 3000 else 350.0 if c <= 6000 else max(200.0, 350 - 0.5 * (c - 6000)) if c <= 6300 else 200 - 0.05 * (c - 6300))
runs = flat_runs(cum, z)
cf, zf = without_flats(cum, z, runs)
print(json.dumps({"uni_runs": flat_runs(cum, uni), "uni_ts": taylor_schwarz(cum, uni), "runs": [[cum[i], cum[j]] for i, j in runs],
                  "len": cf[-1], "drop": zf[0] - zf[-1], "ts": taylor_schwarz(cf, zf), "ts_all": taylor_schwarz(cum, z)}))`;
  const r = spawnSync(pythonPath(), ["-I", "-c", code], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(o.uni_runs, []);
  assert.ok(Math.abs(o.uni_ts - 0.05) < 1e-9, "uniform slope: Taylor–Schwarz is the slope");
  assert.equal(o.runs.length, 1);
  assert.ok(Math.abs(o.runs[0][0] - 3000) <= 30 && Math.abs(o.runs[0][1] - 6000) <= 30, JSON.stringify(o.runs));
  assert.ok(Math.abs(o.drop - 484.5) < 1e-6 && Math.abs(o.len - 6990) < 1e-6, `flowing profile: ${o.len} m, drop ${o.drop} m`);
  assert.ok(o.ts > 0.04 && o.ts <= o.drop / o.len, `TS without the pond ${o.ts}`);
  assert.ok(o.ts_all < 0.005, `TS with the pond collapses: ${o.ts_all}`);
});

test("the Python worker answers in UTF-8 (accents and symbols reach the run intact)", { skip }, async () => {
  const { d, g } = valley("--no-north-ridge");
  const out = await run("watershed", writeCase(d, wsCase(g)));
  assert.equal(out.ok, false);
  assert.match(out.error.message, /está truncada/, "the message comes from watershed.py");
});
