// `nxh map`: the local viewer's API on a synthetic project DEM (no network). Skipped without Python.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../engine/src/index.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { startMapServer } from "../cli/map/server.js";
import { tmp, writeCase } from "./helpers.js";

const GEN = fileURLToPath(new URL("./py/synthetic_dem.py", import.meta.url));
const EMB = fileURLToPath(new URL("./py/synthetic_embankment.py", import.meta.url));
const py = pythonStatus();
const skip = py.present ? false : `Python environment unavailable: ${py.error}`;

/** Raw request, so the Host header can be forged. */
function raw(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let s = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { s += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: s, json: (() => { try { return JSON.parse(s); } catch { return null; } })() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("nxh map: state with the D8 network, adoption with a justification, outlet pinned on a DEM stream", { skip }, async (t) => {
  const d = tmp();
  const r = spawnSync(pythonPath(), [GEN, d], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const g = JSON.parse(r.stdout);
  const casePath = writeCase(d, {
    contract: "hidro/0.1", name: "Alcantarilla <b>sintética</b>", structure: { type: "culvert" },
    site: { ...g.outlet, label: "eje" }, inputs: { watershed: { dem: { path: "dem.tif" } }, rainfall: { idfStation: "Illapel" } },
  });
  const first = await run("watershed", casePath);
  assert.equal(first.ok, true, JSON.stringify(first.error));

  const srv = await startMapServer({ casePath, port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const post = (path, obj) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) }).then(async (x) => ({ status: x.status, json: await x.json() }));

  // the page and its script, with a content security policy
  const page = await raw(srv.port, { headers: { Host: `127.0.0.1:${srv.port}` } });
  assert.equal(page.status, 200);
  assert.match(page.text, /leaflet@1\.9\.4/);
  assert.match(page.headers["content-security-policy"], /default-src 'self'/);
  assert.equal((await raw(srv.port, { path: "/app.js", headers: { Host: `localhost:${srv.port}` } })).status, 200);
  assert.equal((await raw(srv.port, { path: "/../package.json", headers: { Host: `localhost:${srv.port}` } })).status, 404);

  // DNS rebinding and cross-site posts are refused
  assert.equal((await raw(srv.port, { path: "/api/state", headers: { Host: "evil.example:80" } })).status, 403);
  const cross = await raw(srv.port, { method: "POST", path: "/api/adopt", headers: { Host: `127.0.0.1:${srv.port}`, Origin: "http://evil.example", "Content-Type": "application/json" }, body: "{}" });
  assert.equal(cross.status, 403);
  const form = await raw(srv.port, { method: "POST", path: "/api/adopt", headers: { Host: `127.0.0.1:${srv.port}`, "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);

  const st = await fetch(`${base}/api/state`).then((x) => x.json());
  assert.equal(st.ok, true);
  assert.equal(st.case.name, "Alcantarilla <b>sintética</b>", "strings go out as data; the page escapes them");
  assert.equal(st.selected, first.runId);
  assert.equal(st.runs.length, 1);
  assert.equal(st.runs[0].streams, true);
  assert.equal(st.run.intact, true);
  assert.equal(st.run.result.dem.source, "project");
  assert.ok(st.run.streams.features.length > 0 && st.run.basin.features.some((f) => f.properties.role === "basin"));
  const net = st.run.result.network;
  assert.ok(net.window_km > 0 && net.window_center);

  // adoption needs a justification and a successful watershed run of this store
  assert.equal((await post("/api/adopt", { runId: first.runId, justification: "   " })).status, 400);
  assert.equal((await post("/api/adopt", { runId: "20990101T000000-abcdef", justification: "x" })).status, 404);
  assert.equal((await post("/api/adopt", { runId: "../../x", justification: "x" })).status, 400);
  const before = JSON.parse(readFileSync(casePath, "utf8"));
  const ad = await post("/api/adopt", { runId: first.runId, justification: "  cuenca revisada sobre la imagen  " });
  assert.equal(ad.status, 200, JSON.stringify(ad.json));
  const after = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(after.adopted.watershed, { runId: first.runId, justification: "cuenca revisada sobre la imagen" });
  assert.deepEqual({ ...after, adopted: undefined }, { ...before, adopted: undefined }, "the rest of the case is kept");

  // pin the outlet 60 cells up the valley axis, on the network the page draws
  const axis = st.run.streams.features.reduce((a, f) => (f.properties.area_km2 > a.properties.area_km2 ? f : a));
  let k = 0, bd = Infinity;
  axis.geometry.coordinates.forEach(([lon, lat], i) => { const dd = (lon - g.outlet.lon) ** 2 + (lat - g.outlet.lat) ** 2; if (dd < bd) { bd = dd; k = i; } });
  const [lon, lat] = axis.geometry.coordinates[k - 60];
  assert.equal((await post("/api/outlet", { lon, lat })).status, 400, "the window is required");
  const pin = await post("/api/outlet", { lon, lat, window_km: net.window_km, window_center: net.window_center });
  assert.equal(pin.status, 200);
  assert.equal(pin.json.ok, true, JSON.stringify(pin.json));
  const pinned = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(pinned.inputs.watershed.outlet, { lon, lat, window_km: net.window_km, window_center: net.window_center });
  assert.deepEqual(pinned.inputs.watershed.dem, { path: "dem.tif" });
  assert.deepEqual(pinned.inputs.rainfall, { idfStation: "Illapel" });
  assert.deepEqual(pinned.adopted, after.adopted);
  const st2 = await fetch(`${base}/api/state?run=${pin.json.runId}`).then((x) => x.json());
  assert.equal(st2.runs.length, 2);
  assert.equal(st2.run.result.outlet.pinned, true);
  assert.equal(st2.run.result.quality, "ok");
  const area = st2.run.result.values.find((v) => v.id === "area").value;
  assert.ok(Math.abs(area - axis.properties.areas[k - 60]) < 1e-4, `${area} vs ${axis.properties.areas[k - 60]}`);
  assert.equal(st2.selected, pin.json.runId);
  const adoptedSel = await fetch(`${base}/api/state`).then((x) => x.json());
  assert.equal(adoptedSel.selected, first.runId, "by default the page opens the adopted run");

  // a pin off the streams fails, the run is recorded, and the case keeps the previous outlet
  const bytes = readFileSync(casePath);
  const off = await post("/api/outlet", { lon: lon + 0.0003, lat, window_km: net.window_km, window_center: net.window_center });
  assert.equal(off.json.ok, false);
  assert.equal(off.json.restored, true);
  assert.match(off.json.error, /no está sobre un cauce del DEM/);
  assert.deepEqual(readFileSync(casePath), bytes);
  assert.equal(readdirSync(join(d, ".nxh", "runs")).length, 3);
  const st3 = await fetch(`${base}/api/state?run=${off.json.runId}`).then((x) => x.json());
  assert.equal(st3.run.status, "failed");

  // nothing written outside the case and its .nxh folder
  assert.deepEqual(readdirSync(d).sort(), [".nxh", "boundary.geojson", "caso.hidro.json", "dem.tif"]);
});

test("nxh map: an older run without a network gets one on demand (outside the run); the DEM is burned and breached from the page", { skip }, async (t) => {
  const d = tmp();
  const r = spawnSync(pythonPath(), [EMB, d], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const g = JSON.parse(r.stdout);
  const casePath = writeCase(d, {
    contract: "hidro/0.1", name: "Terraplén sintético", structure: { type: "culvert" },
    site: { ...g.outlet, label: "o" }, inputs: { watershed: { dem: { path: "dem.tif" } } },
  });
  const first = await run("watershed", casePath);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  // make it an older run: no streams.geojson, no result.network (hashes recomputed, as an older engine wrote them)
  const store = join(d, ".nxh", "runs"), dir = join(store, first.runId);
  const res = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  delete res.network;
  res.files = res.files.filter((f) => f.role !== "streams");
  const text = JSON.stringify(res, null, 2) + "\n";
  writeFileSync(join(dir, "result.json"), text);
  rmSync(join(dir, "streams.geojson"));
  const man = JSON.parse(readFileSync(join(dir, "run_manifest.json"), "utf8"));
  man.outputs = man.outputs.filter((o) => o.role !== "streams").map((o) => (o.role === "result" ? { ...o, sha256: createHash("sha256").update(text).digest("hex") } : o));
  writeFileSync(join(dir, "run_manifest.json"), JSON.stringify(man, null, 2));
  const adopted = { ...JSON.parse(readFileSync(casePath, "utf8")), adopted: { watershed: { runId: first.runId, justification: "cuenca revisada" } } };
  writeFileSync(casePath, JSON.stringify(adopted, null, 2));
  const runBytes = () => readdirSync(dir).map((f) => [f, createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")]);
  const before = runBytes();

  const srv = await startMapServer({ casePath, port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const post = (path, obj) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) }).then(async (x) => ({ status: x.status, json: await x.json() }));
  const state = (q = "") => fetch(`${base}/api/state${q}`).then((x) => x.json());

  let st = await state();
  assert.equal(st.selected, first.runId);
  assert.equal(st.runs[0].streams, false);
  assert.equal(st.runs[0].derived, false);
  assert.equal(st.run.streams, null);
  assert.equal(st.run.result.network, null);

  const dv = await post("/api/streams", { runId: first.runId });
  assert.equal(dv.status, 200);
  assert.equal(dv.json.ok, true, JSON.stringify(dv.json));
  assert.equal(dv.json.derived.dem.same_as_run, true);
  assert.equal((await post("/api/streams", { runId: "x" })).status, 400);
  st = await state();
  assert.equal(st.runs[0].derived, true);
  assert.ok(st.run.streams.features.length > 0);
  assert.equal(st.run.derived.from_run, first.runId);
  assert.equal(st.run.derived.pinnable, true);
  assert.ok(st.run.result.network.window_km > 0);
  assert.deepEqual(runBytes(), before, "the adopted run is not touched");
  assert.equal(st.run.intact, true);
  assert.ok(existsSync(join(d, ".nxh", "derived", "streams", `${first.runId}.geojson`)));

  // pin on the derived network: a new run, the adoption stays
  const axis = st.run.streams.features.reduce((a, f) => (f.properties.area_km2 > a.properties.area_km2 ? f : a));
  const [lon, lat] = axis.geometry.coordinates[Math.floor(axis.geometry.coordinates.length / 2)];
  const pin = await post("/api/outlet", { lon, lat, window_km: st.run.result.network.window_km, window_center: st.run.result.network.window_center });
  assert.equal(pin.json.ok, true, JSON.stringify(pin.json));
  assert.notEqual(pin.json.runId, first.runId);
  assert.deepEqual(JSON.parse(readFileSync(casePath, "utf8")).adopted.watershed.runId, first.runId);

  // burn the river from the page: inputs.watershed.burn written, a new run on the burned DEM
  assert.equal((await post("/api/burn", { burn: { depth_m: 3 } })).status, 400, "a burn needs lines, from or path");
  assert.equal((await post("/api/burn", { burn: { path: "../fuera.kml" } })).status, 400);
  const c0 = JSON.parse(readFileSync(casePath, "utf8"));
  delete c0.inputs.watershed.outlet; // route from the site again, so the burned valley reaches it
  writeFileSync(casePath, JSON.stringify(c0, null, 2));
  const burn = await post("/api/burn", { burn: { lines: { type: "MultiLineString", coordinates: [g.river] }, depth_m: 5, width_cells: 1 } });
  assert.equal(burn.json.ok, true, JSON.stringify(burn.json));
  const c1 = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(c1.inputs.watershed.burn, { lines: { type: "MultiLineString", coordinates: [g.river] }, depth_m: 5, width_cells: 1 });
  st = await state(`?run=${burn.json.runId}`);
  assert.ok(st.runs.find((x) => x.runId === burn.json.runId).burned);
  assert.equal(st.run.burn.features[0].properties.role, "burn");
  assert.ok(st.run.result.flags.some((f) => f.code === "dem_burned"));
  assert.ok(st.run.result.conditioning.burn.cells > 0);
  const area = st.run.result.values.find((v) => v.id === "area").value;
  assert.ok(Math.abs(area - g.expected.full_km2) < 0.04 * g.expected.full_km2, `burned area ${area}`);
  // remove it again
  const un = await post("/api/burn", { burn: null, breach: null });
  assert.equal(un.json.ok, true);
  assert.equal(JSON.parse(readFileSync(casePath, "utf8")).inputs.watershed.burn, undefined);
});

test("nxh map page: responsive layout hooks (narrow map, foldable legend, hideable panel, conditioning panel)", async () => {
  const html = readFileSync(fileURLToPath(new URL("../cli/map/page.html", import.meta.url)), "utf8");
  const js = readFileSync(fileURLToPath(new URL("../cli/map/app.js", import.meta.url)), "utf8");
  assert.match(html, /body\.side-off #side \{ display: none; \}/);
  assert.match(html, /\.leaflet-control-attribution \{ max-width: calc\(var\(--mapw/);
  assert.match(html, /#demBox \{ max-width: calc\(var\(--mapw/);
  assert.match(html, /id="condBox"/);
  // the hydraulic views, in the order of HEC-RAS: geometric data, steady flow, plan, results
  for (const v of ["basin", "terrain", "geom", "flow", "plan", "results"]) assert.match(html, new RegExp(`data-view="${v}"`));
  for (const id of ["dockTabs", "tblSummary", "tblDetail", "tblNotes", "statusbar"]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /src="\/shell\.js"/);
  assert.match(js, /attributionControl: false/);
  assert.match(js, /legend\.setPosition\(narrow \? "topright" : "bottomright"\)/);
  assert.match(js, /new ResizeObserver/);
});
