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
  assert.deepEqual(out.result.files, [{ role: "basin", file: "basin.geojson" }, { role: "streams", file: "streams.geojson" }]);
  assert.equal(s.manifest.externals.python.packages.pysheds, "0.5");
  const gj = JSON.parse(readFileSync(s.files[0].path, "utf8"));
  assert.deepEqual([...new Set(gj.features.map((f) => f.properties.role))], ["basin", "basin_raster", "main_channel", "click", "outlet", "candidate"]);
  assert.equal(query(store, out.runId, "area").value.value, val(out, "area"));
});

test("hypsometric curve: area below each elevation matches the analytic valley; the top level is the whole basin", { skip }, async () => {
  const { d, g } = valley();
  const out = await run("watershed", writeCase(d, wsCase(g)));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const h = out.result.hypsometry;
  assert.equal(h.levels, 51);
  assert.equal(h.z_m.length, 51);
  for (let k = 1; k < 51; k++) {
    assert.ok(h.z_m[k] > h.z_m[k - 1] && h.area_below_km2[k] >= h.area_below_km2[k - 1], `monotonic at ${k}`);
    assert.ok(h.channel_length_km[k] >= h.channel_length_km[k - 1] - 1e-9, `the longest path below a higher level is not shorter (${k})`);
  }
  assert.ok(Math.abs(h.z_m[0] - val(out, "z_min")) < 0.01 && Math.abs(h.z_m[50] - val(out, "z_max")) < 0.01);
  assert.ok(near(h.area_below_km2[50], val(out, "area"), 1e-4));
  assert.ok(near(h.channel_length_km[50], val(out, "channel_length"), 1e-4) && near(h.centroid_channel_length_km[50], val(out, "centroid_channel_length"), 1e-3));
  assert.ok(Math.abs(h.z_mean_m[50] - val(out, "z_mean")) < 0.01);
  // synthetic_dem.py: z = 0,5·(299 − i) + |j − 100| + 100 on the cells i 40..250, |j − 100| ≤ 50, i + |j − 100| ≤ 250 (10 m cells)
  const below = (zk) => { let n = 0; for (let i = 40; i <= 250; i++) for (let dj = -50; dj <= 50; dj++) if (i + Math.abs(dj) <= 250 && 0.5 * (299 - i) + Math.abs(dj) + 100 <= zk) n++; return n * 1e-4; };
  for (const k of [10, 25, 40]) assert.ok(near(h.area_below_km2[k], below(h.z_m[k]), 0.03), `level ${k}: ${h.area_below_km2[k]} vs ${below(h.z_m[k])}`);
  const hi = val(out, "hypsometric_integral");
  assert.ok(Math.abs(hi - (val(out, "z_mean") - val(out, "z_min")) / (val(out, "z_max") - val(out, "z_min"))) < 1e-9);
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

test("a basin that shrinks when the window grows is flagged: the routing changed and the river no longer reaches the click", { skip }, async () => {
  // surface DEMs dam valleys (road embankments, forest): with more terrain, depression filling can send the
  // river to another spill point, and the delineation used to stop there with a small basin and no warning
  const { d, g } = valley("--dammed");
  const c = { ...wsCase(g, { window: { initial_km: 1, max_km: 8 } }), site: { ...g.outlet_dammed, label: "sobre la garganta" } };
  const out = await run("watershed", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.dem.expansions >= 1);
  const f = out.result.flags.find((x) => x.code === "window_unstable");
  assert.ok(f, JSON.stringify(out.result.flags.map((x) => x.code)));
  assert.match(f.message, /se achicó al ampliar la ventana/);
  assert.equal(out.result.quality, "verify");
  // the plain valley grows its window without the flag
  const { d: d2, g: g2 } = valley();
  const ok = await run("watershed", writeCase(d2, wsCase(g2, { window: { initial_km: 1, max_km: 8 } })));
  assert.ok(!ok.result.flags.some((x) => x.code === "window_unstable"));
});

/** streams.geojson of a run, and the vertex of the network nearest a point. */
const streamsOf = (d, out) => JSON.parse(readFileSync(join(d, ".nxh", "runs", out.runId, "streams.geojson"), "utf8"));
function nearestVertex(sg, p) {
  let best = null;
  for (const f of sg.features) {
    f.geometry.coordinates.forEach(([lon, lat], i) => {
      const dd = (lon - p.lon) ** 2 + (lat - p.lat) ** 2;
      if (!best || dd < best.dd) best = { dd, f, i, lon, lat, area: f.properties.areas[i] };
    });
  }
  return best;
}
const pinCase = (g, net, p) => wsCase(g, { outlet: { lon: p.lon, lat: p.lat, window_km: net.window_km, window_center: net.window_center } });

test("streams.geojson: the D8 network of the final window, with the valley axis carrying the basin area at the outlet", { skip }, async () => {
  const { d, g } = valley();
  const out = await run("watershed", writeCase(d, wsCase(g)));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const net = out.result.network;
  assert.equal(net.threshold_km2, 0.02, "a small network keeps the starting threshold");
  assert.ok(net.cells > 200 && net.cells <= net.max_vertices && net.vertices >= net.cells);
  assert.equal(net.cell_m, 10);
  assert.equal(net.window_from, "outlet");
  assert.deepEqual(net.window_center, { lon: g.outlet.lon, lat: g.outlet.lat });
  assert.deepEqual(out.result.files.map((f) => f.role), ["basin", "streams"]);
  const s = show(join(d, ".nxh", "runs"), out.runId);
  assert.equal(s.intact, true);
  assert.equal(s.manifest.outputs.find((o) => o.role === "streams").sha256, sha(join(d, ".nxh", "runs", out.runId, "streams.geojson")));

  const sg = streamsOf(d, out);
  assert.equal(sg.network.threshold_km2, net.threshold_km2);
  for (const f of sg.features) {
    assert.equal(f.geometry.type, "LineString");
    assert.equal(f.properties.areas.length, f.geometry.coordinates.length);
    assert.ok(f.properties.areas.every((a) => a >= net.threshold_km2 - 1e-9));
    for (let i = 1; i < f.properties.areas.length; i++) assert.ok(f.properties.areas[i] >= f.properties.areas[i - 1], "area grows downstream");
  }
  // the vertex at the outlet is the outlet cell: its upstream area is the basin's, exactly
  const v = nearestVertex(sg, g.outlet);
  assert.ok(Math.abs(v.lon - g.outlet.lon) < 1e-6 && Math.abs(v.lat - g.outlet.lat) < 1e-6, "the network passes through the outlet cell centre");
  assert.ok(Math.abs(v.area - val(out, "area")) < 1e-4, `${v.area} vs ${val(out, "area")}`);
  assert.ok(near(v.area, g.expected.area_km2, 0.02));
  // the axis is one line from its head down past the outlet: no hillslope reaches the threshold (≤ 50 cells)
  const axis = v.f.geometry.coordinates;
  assert.ok(axis.length > 150, `axis vertices ${axis.length}`);
  // straight down column 100: every step is one cell south (a diagonal step would move ~1e-4° east or west)
  for (let i = 1; i < axis.length; i++) assert.ok(Math.abs(axis[i][0] - axis[i - 1][0]) < 1e-5 && axis[i][1] < axis[i - 1][1], `axis step ${i}`);

  // boundary mode keeps drawing the DEM network
  const b = await run("watershed", writeCase(d, wsCase(g, { boundary: "boundary.geojson" }), "b.hidro.json"));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.equal(b.result.network.window_from, "boundary");
  assert.ok(streamsOf(d, b).features.length > 0);
});

test("stream network threshold doubles until the network fits the vertex budget", { skip }, () => {
  const { d } = valley();
  const code = `
import sys, json; sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL("../engine/py", import.meta.url)))})
from pathlib import Path
import numpy as np, rasterio
from pyproj import Transformer
from watershed import Routed, stream_network
d = Path(sys.argv[1])
with rasterio.open(d / "dem.tif") as ds:
    arr, tr, crs = ds.read(1), ds.transform, ds.crs
rt = Routed(arr, tr, crs, d / "route.tif")
to_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform
full = (0, rt.shape[0], 0, rt.shape[1])
out = {}
for mx in (20000, 300, 100):
    feats, meta = stream_network(rt, full, to_ll, max_vertices=mx)
    t = meta["threshold_km2"]
    out[mx] = {**meta, "above_half": int(np.count_nonzero(rt.acc_km2 >= t / 2)), "drawn": sum(len(f["geometry"]["coordinates"]) for f in feats)}
print(json.dumps(out))`;
  const r = spawnSync(pythonPath(), ["-I", "-c", code, d], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o[20000].threshold_km2, 0.02);
  for (const mx of [300, 100]) {
    const m = o[mx];
    assert.ok(m.threshold_km2 > 0.02, `${mx}: threshold ${m.threshold_km2}`);
    assert.ok(m.cells <= mx, `${mx}: ${m.cells} cells`);
    assert.ok(m.above_half > mx, `${mx}: half the threshold would not fit (${m.above_half})`);
    assert.ok(Math.abs(Math.log2(m.threshold_km2 / 0.02) - Math.round(Math.log2(m.threshold_km2 / 0.02))) < 1e-9, "a power-of-two multiple of the start");
    assert.equal(m.drawn, m.vertices);
  }
  assert.ok(o[100].threshold_km2 >= o[300].threshold_km2);
});

test("a pinned outlet on a DEM stream routes with the same window: the basin is the network's vertex area, with no snap flag", { skip }, async () => {
  const { d, g } = valley();
  // a window that grows (1 → 8 km): the pin must reuse the final one, not start over
  const first = await run("watershed", writeCase(d, wsCase(g, { window: { initial_km: 1, max_km: 8 } })));
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.ok(first.result.dem.expansions >= 1);
  const net = first.result.network;
  const sg = streamsOf(d, first);
  const at = nearestVertex(sg, g.outlet);
  const up = { lon: at.f.geometry.coordinates[at.i - 60][0], lat: at.f.geometry.coordinates[at.i - 60][1], area: at.f.properties.areas[at.i - 60] };

  const pin = await run("watershed", writeCase(d, pinCase(g, net, up), "pin.hidro.json"));
  assert.equal(pin.ok, true, JSON.stringify(pin.error));
  assert.equal(pin.result.outlet.pinned, true);
  assert.equal(pin.result.outlet.radius_m, 0);
  assert.equal(pin.result.dem.expansions, 0, "no window search");
  assert.equal(pin.result.dem.sha256, first.result.dem.sha256, "the same DEM window");
  assert.deepEqual(pin.result.dem.window, first.result.dem.window);
  assert.ok(Math.abs(val(pin, "area") - up.area) < 1e-4, `${val(pin, "area")} vs the vertex's ${up.area}`);
  assert.ok(val(pin, "snap_distance") < 0.05, "the point is the cell centre");
  assert.equal(pin.result.quality, "ok", JSON.stringify(pin.result.flags));
  assert.deepEqual(pin.result.network.window_center, net.window_center);
  assert.equal(pin.result.network.window_km, net.window_km);
  assert.equal(pin.result.network.window_from, "pin");
  // the network drawn by the pinned run is the same one: the vertex is still there with its area
  const again = nearestVertex(streamsOf(d, pin), up);
  assert.ok(again.dd < 1e-14 && again.area === up.area);
  assert.deepEqual(pin.result.values[0].inputs.outlet, { lon: up.lon, lat: up.lat, window_km: net.window_km, window_center: net.window_center });

  // a pin next to the axis, on the hillslope (≤ 50 cells, 0,005 km²), is not on a stream
  const off = await run("watershed", writeCase(d, pinCase(g, net, { lon: up.lon + 0.0003, lat: up.lat }), "fuera.hidro.json"));
  assert.equal(off.ok, false);
  assert.equal(off.exitCode, 1);
  assert.match(off.error.inputErrors[0], /no está sobre un cauce del DEM/);

  const bad = await run("watershed", writeCase(d, wsCase(g, { outlet: { lon: up.lon, lat: up.lat, window_km: -1 } }), "malo.hidro.json"));
  assert.deepEqual(bad.error.inputErrors.map((e) => e.split(":")[0]), ["outlet.window_km"]);
});
