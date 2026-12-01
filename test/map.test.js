// `nxh map`: the local viewer's API on a synthetic project DEM (no network). Skipped without Python.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../engine/src/index.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { startMapServer } from "../cli/map/server.js";
import { tmp, writeCase } from "./helpers.js";

const GEN = fileURLToPath(new URL("./py/synthetic_dem.py", import.meta.url));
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
