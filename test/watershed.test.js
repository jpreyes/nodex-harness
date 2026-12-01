// Op `watershed` on a synthetic DEM with a known catchment — no network.
// Skipped when the Python environment is missing (see engine/py/requirements.txt).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { run, show, query } from "../engine/src/index.js";
import { streamsForRun, derivedStreamsPath } from "../engine/src/ops/watershed.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { tmp, writeCase } from "./helpers.js";

const GEN = fileURLToPath(new URL("./py/synthetic_dem.py", import.meta.url));
const EMB = fileURLToPath(new URL("./py/synthetic_embankment.py", import.meta.url));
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

// ------------------------------------------------------------------ DEM conditioning: burn and breach

/** Flat valley dammed by a road embankment (test/py/synthetic_embankment.py). */
function embankment() {
  const d = tmp();
  const r = spawnSync(pythonPath(), [EMB, d], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { d, g: JSON.parse(r.stdout) };
}
const embCase = (g, watershed = {}, extra = {}) => ({
  contract: "hidro/0.1", name: "Alcantarilla bajo terraplén (sintética)", structure: { type: "culvert" },
  site: { ...g.outlet, label: "aguas abajo del terraplén" },
  inputs: { watershed: { dem: { path: "dem.tif" }, ...watershed } }, ...extra,
});

test("burning the river line through a road embankment restores the route the DEM lost; default unchanged", { skip }, async () => {
  const { d, g } = embankment();
  const plain = await run("watershed", writeCase(d, embCase(g), "plain.hidro.json"));
  assert.equal(plain.ok, true, JSON.stringify(plain.error));
  // the dammed valley spills east over the trench: the outlet keeps only the reach below the fill
  assert.ok(near(val(plain, "area"), g.expected.below_km2, 0.06), `plain ${val(plain, "area")} vs ${g.expected.below_km2}`);
  assert.ok(!plain.result.flags.some((f) => f.code === "dem_burned"));
  assert.equal(plain.result.conditioning, undefined);
  assert.deepEqual(plain.result.files.map((f) => f.role), ["basin", "streams"]);

  const river = { type: "LineString", coordinates: g.river };
  const out = await run("watershed", writeCase(d, embCase(g, { burn: { lines: river } }), "burn.hidro.json"));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(near(val(out, "area"), g.expected.full_km2, 0.04), `burned ${val(out, "area")} vs ${g.expected.full_km2}`);
  assert.ok(val(out, "area") > 2.5 * val(plain, "area"));
  const f = out.result.flags.find((x) => x.code === "dem_burned");
  assert.ok(f, "flag dem_burned");
  assert.match(f.message, /1 línea\(s\) quemada\(s\) 5,0 m/);
  assert.equal(out.result.quality, "verify");
  const c = out.result.conditioning;
  assert.equal(c.burn.depth_m, 5);
  assert.equal(c.burn.width_cells, 1);
  assert.equal(c.burn.lines, 1);
  assert.ok(c.burn.cells >= 170 && c.burn.cells === c.cells_changed, JSON.stringify(c));
  assert.deepEqual(c.burn.sources, [{ from: "lines", lines: 1 }]);
  assert.match(c.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(c.sha256, out.result.dem.sha256);
  assert.equal(out.result.dem.sha256, plain.result.dem.sha256, "dem.sha256 stays the original DEM's");
  assert.ok(out.result.values[0].assumptions.some((a) => /DEM quemado a lo largo de 1 línea/.test(a)));
  assert.deepEqual(out.result.values[0].inputs.burn, { depth_m: 5, width_cells: 1, sources: [{ from: "lines", lines: 1 }] });
  // elevations stay the DEM's: the drop is the valley's (head − outlet), not deepened by the burn
  assert.ok(Math.abs(val(out, "channel_drop") - 42) < 1.5, `drop ${val(out, "channel_drop")}`);
  assert.equal(val(out, "z_outlet"), val(plain, "z_outlet"));
  // burn.geojson: exactly what was burned, recorded with its hash
  assert.deepEqual(out.result.files.map((x) => x.role), ["basin", "streams", "burn"]);
  const s = show(join(d, ".nxh", "runs"), out.runId);
  assert.equal(s.intact, true);
  const bf = s.files.find((x) => x.role === "burn");
  assert.equal(s.manifest.outputs.find((o) => o.role === "burn").sha256, sha(bf.path));
  const bj = JSON.parse(readFileSync(bf.path, "utf8"));
  assert.equal(bj.features.length, 1);
  assert.equal(bj.features[0].properties.role, "burn");
  assert.deepEqual(bj.features[0].geometry.coordinates, g.river.map((p) => p.map((v) => Math.round(v * 1e7) / 1e7)));
});

test("breaching the embankment at the culvert (a point or a line across the fill) restores the route too", { skip }, async () => {
  const { d, g } = embankment();
  const pt = await run("watershed", writeCase(d, embCase(g, { breach: [{ ...g.culvert, radius_m: 40 }] }), "pt.hidro.json"));
  assert.equal(pt.ok, true, JSON.stringify(pt.error));
  assert.ok(near(val(pt, "area"), g.expected.full_km2, 0.04), `point breach ${val(pt, "area")}`);
  const b0 = pt.result.conditioning.breach[0];
  assert.equal(b0.kind, "point");
  assert.ok(b0.cells > 20 && b0.max_lowering_m > 5.5 && b0.z_m < g.expected.crest_m - 6, JSON.stringify(b0));
  assert.equal(pt.result.conditioning.burn, null);
  assert.ok(pt.result.flags.some((x) => x.code === "dem_burned" && /rotura en/.test(x.message)));

  const ln = await run("watershed", writeCase(d, embCase(g, { breach: [{ line: g.breach_line }] }), "ln.hidro.json"));
  assert.equal(ln.ok, true, JSON.stringify(ln.error));
  assert.ok(near(val(ln, "area"), g.expected.full_km2, 0.04), `line breach ${val(ln, "area")}`);
  const b1 = ln.result.conditioning.breach[0];
  assert.equal(b1.kind, "line");
  assert.ok(b1.z_from_m > b1.z_to_m && b1.max_lowering_m > 5, JSON.stringify(b1));

  // a breach too small to reach the toes of the fill does not restore it (recorded, not hidden)
  const small = await run("watershed", writeCase(d, embCase(g, { breach: [{ ...g.culvert, radius_m: 5 }] }), "small.hidro.json"));
  assert.ok(near(val(small, "area"), g.expected.below_km2, 0.06), `small breach ${val(small, "area")}`);
  assert.ok(small.result.conditioning.breach[0].cells <= 2);
});

test("burn lines from the reach axis or from a KML file; bad conditioning inputs are reported", { skip }, async () => {
  const { d, g } = embankment();
  const rc = embCase(g, { burn: { from: "reach", depth_m: 4 } });
  rc.inputs.reach = { axis: g.river, sections: [] };
  const reach = await run("watershed", writeCase(d, rc, "reach.hidro.json"));
  assert.equal(reach.ok, true, JSON.stringify(reach.error));
  assert.ok(near(val(reach, "area"), g.expected.full_km2, 0.04));
  assert.deepEqual(reach.result.conditioning.burn.sources, [{ from: "reach", vertices: g.river.length }]);
  assert.equal(reach.result.conditioning.burn.depth_m, 4);

  const kml = `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>rio</name><LineString><coordinates>${g.river.map((p) => p.join(",")).join(" ")}</coordinates></LineString></Placemark></Document></kml>`;
  writeFileSync(join(d, "rio.kml"), kml);
  const k = await run("watershed", writeCase(d, embCase(g, { burn: { path: "rio.kml", width_cells: 3 } }), "kml.hidro.json"));
  assert.equal(k.ok, true, JSON.stringify(k.error));
  assert.ok(near(val(k, "area"), g.expected.full_km2, 0.04));
  const src = k.result.conditioning.burn.sources[0];
  assert.equal(src.from, "path");
  assert.equal(src.file, "rio.kml");
  assert.equal(src.sha256, sha(join(d, "rio.kml")));
  assert.ok(k.result.conditioning.burn.cells > 2.5 * 170, "3 cells wide");

  const bad = await run("watershed", writeCase(d, embCase(g, { burn: { depth_m: -1, width_cells: 2 }, breach: [{ lon: 1 }] }), "bad.hidro.json"));
  assert.equal(bad.exitCode, 1);
  assert.deepEqual(bad.error.inputErrors.map((e) => e.split(":")[0]), ["burn", "burn.depth_m", "burn.width_cells", "breach[0]"]);
  const noAxis = await run("watershed", writeCase(d, embCase(g, { burn: { from: "reach" } }), "noaxis.hidro.json"));
  assert.equal(noAxis.ok, false);
  assert.match(noAxis.error.message, /inputs\.reach\.axis/);
  const noFile = await run("watershed", writeCase(d, embCase(g, { burn: { path: "nada.kml" } }), "nofile.hidro.json"));
  assert.match(noFile.error.message, /no existe el archivo nada\.kml/);
});

test("a pinned outlet on the network of a burned run routes on the same burned DEM", { skip }, async () => {
  const { d, g } = embankment();
  const ws = { burn: { lines: { type: "LineString", coordinates: g.river } } };
  const first = await run("watershed", writeCase(d, embCase(g, ws)));
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const sg = streamsOf(d, first);
  const at = nearestVertex(sg, g.outlet);
  const up = { lon: at.f.geometry.coordinates[at.i - 20][0], lat: at.f.geometry.coordinates[at.i - 20][1], area: at.f.properties.areas[at.i - 20] };
  const net = first.result.network;
  const pin = await run("watershed", writeCase(d, embCase(g, { ...ws, outlet: { lon: up.lon, lat: up.lat, window_km: net.window_km, window_center: net.window_center } }), "pin.hidro.json"));
  assert.equal(pin.ok, true, JSON.stringify(pin.error));
  assert.ok(Math.abs(val(pin, "area") - up.area) < 1e-4, `${val(pin, "area")} vs ${up.area}`);
  assert.equal(pin.result.conditioning.sha256, first.result.conditioning.sha256);
});

// ------------------------------------------------------------------ network of an older run (no streams.geojson)

/** A copy of a run as an older engine wrote it: no streams.geojson, no result.network, hashes recomputed. */
function legacyCopy(store, runId, newId) {
  const src = join(store, runId), dst = join(store, newId);
  mkdirSync(dst);
  const m = JSON.parse(readFileSync(join(src, "run_manifest.json"), "utf8"));
  const r = JSON.parse(readFileSync(join(src, "result.json"), "utf8"));
  delete r.network;
  r.files = r.files.filter((f) => f.role !== "streams");
  const resultText = JSON.stringify(r, null, 2) + "\n";
  writeFileSync(join(dst, "result.json"), resultText);
  for (const f of ["basin.geojson", "case.snapshot.json"]) writeFileSync(join(dst, f), readFileSync(join(src, f)));
  m.runId = newId;
  m.outputs = m.outputs.filter((o) => o.role !== "streams").map((o) => (o.role === "result" ? { ...o, sha256: createHash("sha256").update(resultText).digest("hex") } : o));
  writeFileSync(join(dst, "run_manifest.json"), JSON.stringify(m, null, 2));
  return newId;
}
const dirBytes = (dir) => Object.fromEntries(readdirSync(dir).map((f) => [f, sha(join(dir, f))]));

test("an older run without streams.geojson gets its network computed afterwards, outside the run, and the outlet can be pinned on it", { skip }, async () => {
  const { d, g } = valley();
  const casePath = writeCase(d, wsCase(g, { window: { initial_km: 1, max_km: 8 } }));
  const first = await run("watershed", casePath);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.ok(first.result.dem.expansions >= 1);
  const store = join(d, ".nxh", "runs");
  const old = legacyCopy(store, first.runId, "20000101T000000-0a0b0c");
  assert.equal(show(store, old).intact, true);
  const before = dirBytes(join(store, old));

  const out = await streamsForRun({ casePath, store, runId: old });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.inRun, false);
  assert.equal(out.file, derivedStreamsPath(store, old));
  assert.ok(out.file.startsWith(join(d, ".nxh", "derived", "streams")));
  const gj = out.streams;
  assert.equal(gj.derived.from_run, old);
  assert.match(gj.derived.note, /no es parte de la corrida/);
  assert.equal(gj.derived.dem.same_as_run, true, "the same DEM window (sha256)");
  assert.equal(gj.derived.pinnable, true);
  assert.ok(Math.abs(gj.derived.outlet_area_km2 - val(first, "area")) < 1e-9);
  // the very network the run would have drawn: same features, same window
  const orig = streamsOf(d, first);
  assert.deepEqual(gj.features, orig.features);
  assert.equal(gj.network.window_km, first.result.network.window_km);
  assert.deepEqual(gj.network.window_center, first.result.network.window_center);
  assert.equal(gj.network.window_from, "outlet");
  assert.equal(gj.network.derived, true);
  // the run is untouched: same bytes, still intact, still without streams
  assert.deepEqual(dirBytes(join(store, old)), before);
  assert.equal(show(store, old).intact, true);
  assert.ok(!show(store, old).files.some((f) => f.role === "streams"));
  // cached the second time; recomputed with force
  assert.equal((await streamsForRun({ casePath, store, runId: old })).cached, true);
  assert.equal((await streamsForRun({ casePath, store, runId: old, force: true })).cached, false);
  // a run that has its own network answers with it
  assert.equal((await streamsForRun({ casePath, store, runId: first.runId })).inRun, true);
  assert.ok(!existsSync(derivedStreamsPath(store, first.runId)));

  // pinning on the derived network makes a new run on the same window
  const at = nearestVertex(gj, g.outlet);
  const up = { lon: at.f.geometry.coordinates[at.i - 40][0], lat: at.f.geometry.coordinates[at.i - 40][1], area: at.f.properties.areas[at.i - 40] };
  const pin = await run("watershed", writeCase(d, pinCase(g, gj.network, up), "pin.hidro.json"));
  assert.equal(pin.ok, true, JSON.stringify(pin.error));
  assert.ok(Math.abs(val(pin, "area") - up.area) < 1e-4);
  assert.deepEqual(pin.result.dem.window, first.result.dem.window);

  // boundary mode: the window comes from the polygon; a centre and side that reproduce it are found
  const b = await run("watershed", writeCase(d, wsCase(g, { boundary: "boundary.geojson" }), "b.hidro.json"));
  const oldB = legacyCopy(store, b.runId, "20000101T000001-0a0b0d");
  const ob = await streamsForRun({ casePath: join(d, "b.hidro.json"), store, runId: oldB });
  assert.equal(ob.ok, true, ob.error);
  assert.equal(ob.streams.derived.pinnable, true);
  assert.equal(ob.streams.network.window_from, "boundary");
  assert.deepEqual(ob.streams.features, streamsOf(d, b).features);
  const atB = nearestVertex(ob.streams, g.outlet);
  const pB = { lon: atB.f.geometry.coordinates[atB.i - 30][0], lat: atB.f.geometry.coordinates[atB.i - 30][1], area: atB.f.properties.areas[atB.i - 30] };
  const pinB = await run("watershed", writeCase(d, pinCase(g, ob.streams.network, pB), "pinb.hidro.json"));
  assert.equal(pinB.ok, true, JSON.stringify(pinB.error));
  assert.deepEqual(pinB.result.dem.window, b.result.dem.window, "the pin reproduces the boundary run's window");
  assert.ok(Math.abs(val(pinB, "area") - pB.area) < 1e-4);

  assert.equal((await streamsForRun({ casePath, store, runId: "20990101T000000-abcdef" })).ok, false);
});
