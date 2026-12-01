// Terrain from CAD plans (HIDRO-CONTRACT §4.12), on synthetic data only: a V-shaped channel written as a
// DXF (3DFACE TIN, 3D contours, points, plus non-terrain layers). koi-flow's CAD modules, the surface at
// known points (TIN and contours), CRS and manual offsets, the fusion with a base (inside = plan,
// outside = base, feathered border), sections cut from the surface, the viewer's API, and the DWG
// round trip through AutoCAD's console when it is installed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "../engine/src/index.js";
import { importKoi } from "../engine/src/koi.js";
import { fromUtm, toUtm } from "../engine/src/reach/geo.js";
import { applyProfiles, mergeReach, bridgeFromReach } from "../engine/src/reach/reach.js";
import { readCad, inventory, findAccoreconsole, runConsole, convertDwg, checkDxf } from "../engine/src/terrain/cad.js";
import { resolveCrs, cadMap } from "../engine/src/terrain/crs.js";
import { suggestLayers } from "../engine/src/terrain/surface.js";
import { readGeoTiff, writeGeoTiff, sampleGrid, distanceTo, outlineRings } from "../engine/src/terrain/grid.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { startMapServer } from "../cli/map/server.js";
import { synthDxf, zAt, XC, X0, X1, Y0, Y1 } from "./cad-synth.js";
import { tmp, writeCase } from "./helpers.js";

const Z19S = { zone: 19, south: true };
const ll = (x, y) => fromUtm(x, y, Z19S).map((v) => +v.toFixed(9));
const SITE = (() => { const [lon, lat] = ll(XC, Y0 + 150); return { lon, lat }; })();
const py = pythonStatus();
const noPy = py.present ? false : `Python environment unavailable: ${py.error}`;
const acc = findAccoreconsole();

/** Reach across the synthetic channel: the axis flows south (along −y), so the left bank (looking downstream) is east. */
const AXIS = [ll(XC, Y1 + 50), ll(XC, Y0 - 50)];
const secLine = (y, half = 150) => [ll(XC + half, y), ll(XC - half, y)];
const REACH = { axis: AXIS, n: { left: 0.05, channel: 0.035, right: 0.05 }, sections: [
  { id: "S1", station: 100, line: secLine(Y1 - 50) }, { id: "S2", station: 200, line: secLine(Y1 - 150) }, { id: "S3", station: 300, line: secLine(Y0 + 50) },
] };
/** The same sections 500 m wide: 50 m beyond the plan on each side. */
const WIDE = { ...REACH, sections: [["S1", 100, Y1 - 50], ["S2", 200, Y1 - 150], ["S3", 300, Y0 + 50]].map(([id, station, y]) => ({ id, station, line: secLine(y, 250) })) };

function planCase(terrain, extra = {}) {
  const d = tmp();
  writeFileSync(join(d, "plano.dxf"), synthDxf());
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Plano sintético", structure: { type: "bridge", roadCategory: "collector" }, site: SITE, inputs: { terrain, ...extra } });
  return { d, casePath };
}
const surfaceOf = (d, runId) => readGeoTiff(readFileSync(join(d, ".nxh", "runs", runId, "surface.tif")));

test("koi-flow's CAD modules load in Node: inventory by layer and the terrain layers suggested", async () => {
  for (const m of ["dxf.js", "interp.js", "proj.js", "place.js", "fusion.js"]) assert.ok(Object.keys(await importKoi(`js/koi/bati/${m}`)).length, m);
  const d = tmp();
  writeFileSync(join(d, "p.dxf"), synthDxf());
  const cad = await readCad(join(d, "p.dxf"), { cacheDir: join(d, "cad"), label: "p.dxf" });
  const inv = inventory(cad.parsed);
  const by = Object.fromEntries(inv.map((l) => [l.name, l]));
  assert.equal(by["MALLA-TIN"].types["3dface"], 600);
  assert.ok(by.CURVAS.types.polyline > 20 && by.CURVAS.zShare === 1);
  assert.equal(by.PUNTOS.types.point, 5);
  assert.equal(by.ROTULOS.types.text, 1);
  const { sugerirCapas } = await importKoi("js/koi/bati/dxf.js");
  const s = suggestLayers(cad.parsed, sugerirCapas);
  assert.deepEqual(s.layers.sort(), ["CURVAS", "MALLA-TIN", "PUNTOS"]);
  assert.ok(s.koi.includes("PUENTE") && s.koi.includes("PELO DE AGUA"), "koi-flow suggests every layer with z");
  assert.deepEqual(s.excluded.map((x) => x.name).sort(), ["PELO DE AGUA", "PUENTE"]);
  assert.throws(() => checkDxf(Buffer.from("AC1032 binary"), "x.dxf"), /DWG/);
});

test("raster helpers: GeoTIFF round trip, exact distance transform, outline of a mask", () => {
  const W = 7, H = 5, z = new Float32Array(W * H).map((_, i) => i * 0.5), w = new Float32Array(W * H).fill(1);
  z[3] = -9999;
  const g = readGeoTiff(writeGeoTiff({ width: W, height: H, bands: [z, w], epsg: 32719, x0: 1000, y1: 2000, cell: 2 }));
  assert.equal(g.epsg, 32719); assert.equal(g.cell, 2); assert.equal(g.x0, 1000); assert.equal(g.y1, 2000); assert.equal(g.nodata, -9999);
  assert.deepEqual([...g.bands[0]], [...z]);
  assert.ok(Math.abs(sampleGrid(g, 1000 + 2 * 2, 2000 - 2 * 2, 0) - (z[W + 1] + z[W + 2] + z[2 * W + 1] + z[2 * W + 2]) / 4) < 1e-6);
  assert.equal(sampleGrid(g, 1000 + 2 * 3, 2000 - 2 * 1, 0), null, "a nodata neighbour gives no value");
  const src = new Uint8Array(25); src[12] = 1;
  const dt = distanceTo(src, 5, 5, 1, 2);
  assert.ok(Math.abs(dt[0] - Math.hypot(2, 4)) < 1e-12 && dt[12] === 0 && Math.abs(dt[14] - 2) < 1e-12);
  const m = new Uint8Array(25); for (const i of [6, 7, 8, 11, 12, 13, 16, 17, 18]) m[i] = 1;
  const rings = outlineRings(m, 5, 5);
  assert.equal(rings.length, 1);
  assert.ok(rings[0].every(([c, r]) => c >= 0.5 && c <= 3.5 && r >= 0.5 && r <= 3.5));
});

test("terrain: a 3DFACE TIN rebuilds the V channel at known points; GeoTIFF, footprint and overlay in the run", async () => {
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } } });
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const res = r.result;
  assert.equal(res.cad.method, "tin");
  assert.equal(res.cad.layers_from, "case");
  assert.equal(res.cad.crs.label, "UTM 19S WGS84 (EPSG:32719)");
  assert.equal(res.surface.epsg, 32719);
  assert.equal(res.quality, "ok", JSON.stringify(res.flags));
  assert.equal(res.cad.sha256, res.cad.dxf_sha256, "a DXF is read as is");
  assert.equal(res.cad.counts.faces, 600);
  const g = surfaceOf(d, r.runId);
  // planar faces: exact away from the kink (bilinear between cell centres)
  for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 73, Y0 + 222], [XC + 180, Y0 + 20], [XC - 190, Y0 + 280], [XC - 0.5, Y0 + 150]]) {
    assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < 0.002, `(${x}, ${y}) ${sampleGrid(g, x, y, 0)} vs ${zAt(x, y)}`);
    assert.equal(sampleGrid(g, x, y, 1), 1);
  }
  assert.ok(Math.abs(res.cad.area_m2 - (X1 - X0) * (Y1 - Y0)) / ((X1 - X0) * (Y1 - Y0)) < 0.03, `area ${res.cad.area_m2}`);
  const m = JSON.parse(readFileSync(join(d, ".nxh", "runs", r.runId, "run_manifest.json"), "utf8"));
  assert.deepEqual(m.outputs.map((o) => o.role).sort(), ["footprint", "overlay", "result", "terrain"]);
  const fp = JSON.parse(readFileSync(join(d, ".nxh", "runs", r.runId, "footprint.geojson"), "utf8"));
  const ring = fp.features[0].geometry.coordinates[0][0];
  const us = ring.map(([lon, lat]) => toUtm(lon, lat, Z19S));
  assert.ok(us.every((u) => u.x > X0 - 3 && u.x < X1 + 3 && u.y > Y0 - 3 && u.y < Y1 + 3));
  assert.deepEqual([...readFileSync(join(d, ".nxh", "runs", r.runId, "overlay.png")).subarray(1, 4)].map((c) => String.fromCharCode(c)).join(""), "PNG");
  assert.ok(res.values.find((v) => v.id === "cad_area") && res.values.every((v) => v.method && v.source && v.inputs));
});

test("terrain: contours and points (Laplace) rebuild the channel; layers and CRS suggested and detected are flagged", async () => {
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", method: "contours" } });
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const res = r.result;
  assert.equal(res.cad.method, "contours");
  assert.deepEqual(res.cad.layers.sort(), ["CURVAS", "MALLA-TIN", "PUNTOS"]);
  assert.equal(res.cad.layers_from, "suggested");
  assert.equal(res.cad.crs.from, "detected");
  assert.equal(res.cad.crs.zone, 19, "the zone that puts the plan at the case site");
  assert.ok(res.flags.some((f) => f.code === "layers_suggested") && res.flags.some((f) => f.code === "crs_detected"));
  assert.equal(res.quality, "verify");
  const g = surfaceOf(d, r.runId);
  for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 73, Y0 + 222], [XC + 120, Y0 + 60]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < 0.05, `(${x}, ${y}) ${sampleGrid(g, x, y, 0)} vs ${zAt(x, y)}`);
  assert.ok(Math.abs(sampleGrid(g, XC, Y0 + 150, 0) - zAt(XC, Y0 + 150)) < 0.15, "the thalweg, between the two lowest contours and a point");
});

test("terrain: manual offsets move the plan exactly; PSAD56 goes through koi-flow's Helmert shift and is flagged", async () => {
  // the plan drawn 25 m east and 40 m south of where it belongs: dx −25, dy +40 puts it back
  const d = tmp();
  writeFileSync(join(d, "corrido.dxf"), synthDxf({ which: ["tin"], dx: 25, dy: -40 }));
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "x", structure: { type: "bridge" }, site: SITE, inputs: { terrain: { cad: { file: "corrido.dxf", layers: ["MALLA-TIN"], crs: { zone: 19, hemisphere: "S", datum: "WGS84" }, offset: { dx: -25, dy: 40, dz: 1.5 } } } } });
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const g = surfaceOf(d, r.runId);
  for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 120, Y0 + 222]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - (zAt(x, y) + 1.5)) < 0.002);
  assert.deepEqual(r.result.cad.offset, { dx: -25, dy: 40, dz: 1.5 });

  // PSAD56 UTM 19S: CAD → WGS84 by koi-flow's aWGS84, then UTM; the map and its inverse agree
  const { aWGS84 } = await importKoi("js/koi/bati/proj.js");
  const crs = await resolveCrs({ epsg: 24879 }, [{ x: XC, y: Y0 }, { x: XC + 10, y: Y0 + 10 }], null);
  assert.equal(crs.datum, "PSAD56_CL_S");
  const m = await cadMap(crs, { dx: 3, dy: -2 }, { minx: X0, maxx: X1, miny: Y0, maxy: Y1 });
  const p = aWGS84(XC + 3, Y0 - 2, { tipo: "utm", zona: 19, sur: true, datum: "PSAD56_CL_S" });
  const u = toUtm(p.lon, p.lat, Z19S);
  const f = m.fwd(XC, Y0);
  assert.ok(Math.hypot(f[0] - u.x, f[1] - u.y) < 1e-6);
  assert.ok(Math.hypot(f[0] - XC, f[1] - Y0) > 100, "PSAD56 → WGS84 is hundreds of metres");
  const back = m.inv(f[0], f[1]);
  assert.ok(Math.hypot(back[0] - XC, back[1] - Y0) < 1e-3);
  const { d: d2, casePath: c2 } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 24879 } } });
  const r2 = await run("terrain", c2);
  assert.equal(r2.ok, true, JSON.stringify(r2.error));
  assert.ok(r2.result.flags.some((x) => x.code === "datum_shift_approx"));
  const g2 = surfaceOf(d2, r2.runId);
  const at = (x, y) => { const w = aWGS84(x, y, { tipo: "utm", zona: 19, sur: true, datum: "PSAD56_CL_S" }); return toUtm(w.lon, w.lat, Z19S); };
  for (const [x, y] of [[XC - 60, Y0 + 100], [XC + 90, Y0 + 200]]) { const q = at(x, y); assert.ok(Math.abs(sampleGrid(g2, q.x, q.y, 0) - zAt(x, y)) < 0.01); }
});

test("terrain: fusion with a base — inside the plan the plan, outside the base, a linear blend in the feather band", async () => {
  // base: a survey CSV of z = 95 on a 10 m grid well beyond the plan (pure JS)
  const rows = ["x;y;z"];
  for (let x = X0 - 300; x <= X1 + 300; x += 10) for (let y = Y0 - 200; y <= Y1 + 200; y += 10) rows.push(`${x};${y};95`);
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "base.csv", crs: "EPSG:32719" }, feather_m: 20 } }, { reach: WIDE });
  writeFileSync(join(d, "base.csv"), rows.join("\n"));
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const res = r.result, g = surfaceOf(d, r.runId);
  const y = Y0 + 150;
  assert.ok(Math.abs(sampleGrid(g, XC + 100, y, 0) - zAt(XC + 100, y)) < 0.002, "inside: the plan");
  assert.equal(sampleGrid(g, XC + 100, y, 1), 1);
  assert.ok(Math.abs(sampleGrid(g, X1 + 40, y, 0) - 95) < 1e-4, "outside: the base");
  assert.equal(sampleGrid(g, X1 + 40, y, 1), 0);
  // the band: the weight grows linearly with the distance into the plan (20 m), z = w·plan + (1 − w)·base
  const prof = [3, 8, 13, 18].map((dd) => { const x = X1 - dd, w = sampleGrid(g, x, y, 1), z = sampleGrid(g, x, y, 0); return { dd, w, z, ok: Math.abs(z - (w * zAt(x, y) + (1 - w) * 95)) < 0.05 }; });
  assert.ok(prof.every((q) => q.ok), JSON.stringify(prof));
  assert.ok(prof.every((q, i) => i === 0 || q.w > prof[i - 1].w) && prof[0].w > 0 && prof[3].w < 1, JSON.stringify(prof));
  assert.ok(Math.abs(prof[1].w - prof[0].w - 0.25) < 0.08, "≈ 5 m / 20 m per step");
  // the edge statistics and the vertical mismatch (the plan is 5 to 15 m above this base)
  assert.ok(res.fuse.edge.median > 4);
  assert.ok(res.flags.some((f) => f.code === "vertical_mismatch"));
  // the reach sections are inside the fused surface (it grows to cover them); about 3/4 of each line on the plan
  assert.deepEqual(res.sections.map((s) => s.outside), [0, 0, 0]);
  assert.ok(res.sections.every((s) => s.cad_share > 0.6 && s.cad_share < 1));
  // base_dz "auto" shifts the base by the median difference at the edge
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  c.inputs.terrain.fuse.base_dz = "auto";
  writeFileSync(casePath, JSON.stringify(c));
  const r2 = await run("terrain", casePath);
  assert.ok(Math.abs(r2.result.fuse.base_dz - res.fuse.edge.median) < 1e-3 && r2.result.fuse.base_dz_mode === "auto");
  assert.ok(Math.abs(sampleGrid(surfaceOf(d, r2.runId), X1 + 40, y, 0) - (95 + r2.result.fuse.base_dz)) < 1e-3);
  assert.ok(!r2.result.flags.some((f) => f.code === "vertical_mismatch"));
});

test("terrain: fusion with a project GeoTIFF through the Python worker (rasterio reads the GeoTIFF the op writes)", { skip: noPy }, async () => {
  const W = 200, H = 200, x0 = X0 - 300, y1 = Y1 + 300, z = new Float32Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) z[r * W + c] = 95 + 0.005 * c;
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "project_dem", dem: { path: "base.tif" }, feather_m: 0 } }, { reach: REACH });
  writeFileSync(join(d, "base.tif"), writeGeoTiff({ width: W, height: H, bands: [z], epsg: 32719, x0, y1, cell: 5 }));
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.result.fuse.dem.source, "project");
  assert.ok(r.result.fuse.dem.file_sha256);
  const g = surfaceOf(d, r.runId);
  const X = X1 + 25, Y = Y0 + 150, zb = 95 + 0.005 * ((X - x0) / 5 - 0.5);
  assert.ok(Math.abs(sampleGrid(g, X, Y, 0) - zb) < 0.01);
  assert.ok(Math.abs(sampleGrid(g, XC + 100, Y, 0) - zAt(XC + 100, Y)) < 0.002, "feather 0: the plan right up to its edge");
  const pyr = spawnSync(pythonPath(), ["-I", "-c", "import sys, rasterio; ds = rasterio.open(sys.argv[1]); print(ds.crs.to_epsg(), ds.count, ds.res[0], float(next(ds.sample([(float(sys.argv[2]), float(sys.argv[3]))]))[0]))", join(d, ".nxh", "runs", r.runId, "surface.tif"), String(XC + 100.5), String(Y + 0.5)], { encoding: "utf8" });
  assert.equal(pyr.status, 0, pyr.stderr);
  const [epsg, bands, res, v] = pyr.stdout.trim().split(/\s+/).map(Number);
  assert.deepEqual([epsg, bands, res], [32719, 2, 1]);
  assert.ok(Math.abs(v - zAt(XC + 100.5, Y + 0.5)) < 0.002);
});

test("profiles from the terrain: the sections match the synthetic channel; provenance cites both runs; still editable by hand", async () => {
  const rows = ["x;y;z"];
  for (let x = X0 - 300; x <= X1 + 300; x += 10) for (let y = Y0 - 200; y <= Y1 + 200; y += 10) rows.push(`${x};${y};${zAt(x, y)}`);
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "base.csv", crs: "EPSG:32719" }, feather_m: 10 } }, { reach: REACH });
  writeFileSync(join(d, "base.csv"), rows.join("\n"));
  const t = await run("terrain", casePath);
  assert.equal(t.ok, true, JSON.stringify(t.error));
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  c.inputs.profiles = { source: "terrain", terrain: { runId: t.runId } };
  writeFileSync(casePath, JSON.stringify(c));
  const p = await run("profiles", casePath);
  assert.equal(p.ok, true, JSON.stringify(p.error));
  assert.equal(p.result.terrain.runId, t.runId);
  for (const s of p.result.sections) {
    const y = { S1: Y1 - 50, S2: Y1 - 150, S3: Y0 + 50 }[s.id];
    assert.equal(s.nodata, 0);
    // s from the left bank (east end, x = XC + 150) to the right bank
    for (const q of s.pts.filter((_, i) => i % 25 === 0)) assert.ok(Math.abs(q.z - zAt(XC + 150 - q.s, y)) < 0.03, `${s.id} s=${q.s} ${q.z} vs ${zAt(XC + 150 - q.s, y)}`);
    const zmin = Math.min(...s.pts.map((q) => q.z));
    assert.ok(Math.abs(zmin - zAt(XC, y)) < 0.03);
    assert.ok(Math.abs(p.result.values.find((v) => v.id === `zmin_${s.id}`).value - zmin) < 1e-9);
  }
  // the terrain surface's base is the same synthetic ground, so the whole line matches; the share on the plan is reported
  assert.ok(p.result.sections.every((s) => s.cad_share > 0.9 && s.cad_share <= 1));
  const ap = applyProfiles(c, { runId: p.runId, result: p.result });
  assert.deepEqual(ap.applied, ["S1", "S2", "S3"]);
  const s2 = ap.caseData.inputs.reach.sections[1];
  assert.equal(s2.source, "terrain");
  assert.equal(s2.provenance.runId, p.runId);
  assert.equal(s2.provenance.terrainRunId, t.runId);
  assert.deepEqual(s2.provenance.layers, ["MALLA-TIN"]);
  assert.equal(s2.provenance.method, "tin");
  assert.ok(s2.provenance.cad_sha256 && s2.provenance.surface_sha256);
  // edited by hand afterwards: manual, with the terrain provenance under editedFrom
  const edited = structuredClone(ap.caseData.inputs.reach);
  edited.sections[1].pts = edited.sections[1].pts.map((q) => ({ ...q, z: q.z - 0.1 }));
  const merged = mergeReach(ap.caseData.inputs.reach, edited);
  assert.equal(merged.sections[1].source, "manual");
  assert.equal(merged.sections[1].provenance.editedFrom.source, "terrain");
  assert.equal(merged.sections[1].provenance.editedFrom.terrainRunId, t.runId);
  assert.equal(merged.sections[0].source, "terrain");
  // the bridge reads them; a section partly off the plan is reported
  const cd = { ...ap.caseData, inputs: { ...ap.caseData.inputs, bridge: { fromReach: { bridgeSection: "S2" }, lowChord_m: 110, deckTop_m: 111, Q: { design: 20 } } } };
  const fr = bridgeFromReach(cd);
  assert.deepEqual(fr.errors, []);
  assert.equal(fr.reach.sections[1].source, "terrain");
  const partial = structuredClone(cd); partial.inputs.reach.sections[0].provenance.cad_share = 0.7;
  assert.ok(bridgeFromReach(partial).flags.some((f) => f.code === "sections_terrain_base" && /S1 \(70 %/.test(f.message)));

  // a terrain run without surface (no terrain layer) cannot be cut
  const d3 = tmp();
  writeFileSync(join(d3, "eje.dxf"), ["0", "SECTION", "2", "ENTITIES", "0", "LWPOLYLINE", "8", "EJE", "90", "2", "70", "0", "10", "5505418", "20", "660842", "10", "5505478", "20", "661258", "0", "ENDSEC", "0", "EOF", ""].join("\n"));
  const c3 = writeCase(d3, { contract: "hidro/0.1", name: "x", structure: { type: "bridge" }, site: SITE, inputs: { reach: REACH, terrain: { cad: { file: "eje.dxf" } } } });
  const t3 = await run("terrain", c3);
  assert.equal(t3.ok, true);
  assert.equal(t3.result.surface, null);
  assert.deepEqual(t3.result.flags.map((f) => f.code).sort(), ["cad_xy_swapped", "no_terrain_layers"]);
  const cc3 = JSON.parse(readFileSync(c3, "utf8")); cc3.inputs.profiles = { source: "terrain", terrain: { runId: t3.runId } }; writeFileSync(c3, JSON.stringify(cc3));
  const p3 = await run("profiles", c3);
  assert.equal(p3.ok, false);
  assert.match(p3.error.message, /no surface/);
});

async function post(base, path, obj, headers = {}) {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(obj) });
  return { status: r.status, json: await r.json() };
}

test("nxh map terrain API: upload, inventory and preview, build (a failure restores the case), overlay, cut, adopt", async (t) => {
  const d = tmp();
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Plano <b>sintético</b>", structure: { type: "bridge", roadCategory: "collector" }, site: SITE, inputs: { reach: REACH } });
  const srv = await startMapServer({ casePath, port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  assert.equal((await fetch(`${base}/terrain.js`)).status, 200);
  const st = await fetch(`${base}/api/terrain`).then((x) => x.json());
  assert.equal(st.ok, true);
  assert.equal(st.terrain, null);
  assert.equal(typeof st.converter.available, "boolean");
  // cross-site posts and forged hosts are refused here too
  const evil = await fetch(`${base}/api/terrain/build`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: "{}" });
  assert.equal(evil.status, 403);

  // upload the plan
  assert.equal((await post(base, "/api/upload", { files: [{ name: "plano.exe", base64: Buffer.from("x").toString("base64") }] })).status, 400);
  let r = await post(base, "/api/upload", { files: [{ name: "plano sintético.dxf", base64: Buffer.from(synthDxf()).toString("base64") }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.kind, "cad");
  const file = r.json.file;
  assert.match(file, /^\.nxh\/inputs\/[0-9a-f]{12}\/plano_sint/);

  // inventory, suggestion, detected CRS and the preview (footprint, contours, points in lon/lat)
  r = await post(base, "/api/terrain/inspect", { file });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const ins = r.json;
  assert.deepEqual(ins.layers.sort(), ["CURVAS", "MALLA-TIN", "PUNTOS"]);
  assert.ok(ins.inventory.some((l) => l.name === "ROTULOS"));
  assert.equal(ins.crs.zone, 19);
  assert.equal(ins.crs.from, "detected");
  assert.ok(ins.preview.footprint.length >= 1 && ins.preview.lines.length > 10 && ins.preview.points.length === 5);
  const fu = toUtm(...ins.preview.footprint[0][0], Z19S);
  assert.ok(fu.x > X0 - 10 && fu.x < X1 + 10);
  // an offset moves the preview by exactly that much
  const r2 = await post(base, "/api/terrain/inspect", { file, layers: ["PUNTOS"], crs: { epsg: 32719 }, offset: { dx: 10, dy: -5, dz: 0 } });
  const p0 = toUtm(...ins.preview.points[0].slice(0, 2), Z19S), p1 = toUtm(...r2.json.preview.points[0].slice(0, 2), Z19S);
  assert.ok(Math.abs(p1.x - p0.x - 10) < 0.01 && Math.abs(p1.y - p0.y + 5) < 0.01);
  assert.equal((await post(base, "/api/terrain/inspect", { file, layers: ["NO-EXISTE"] })).status, 400);
  assert.equal((await post(base, "/api/terrain/inspect", { file: "../fuera.dxf" })).status, 400);
  assert.equal((await post(base, "/api/terrain/inspect", { file, crs: { epsg: 4326 } })).status, 400);

  // a build whose run fails (the base survey has no z) leaves the case as it was
  writeFileSync(join(d, "malo.csv"), "x;y\n1;2\n");
  const before = readFileSync(casePath);
  r = await post(base, "/api/terrain/build", { cad: { file, layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "malo.csv", crs: "EPSG:32719" } } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.restored, true);
  assert.ok(r.json.runId, "the failed run is recorded");
  assert.deepEqual(readFileSync(casePath), before);
  assert.equal((await post(base, "/api/terrain/build", { cad: { file, method: "magia" } })).status, 400);

  // the build that works, with a base survey
  const rows = ["x;y;z"];
  for (let x = X0 - 300; x <= X1 + 300; x += 20) for (let y = Y0 - 200; y <= Y1 + 200; y += 20) rows.push(`${x};${y};${zAt(x, y)}`);
  writeFileSync(join(d, "base.csv"), rows.join("\n"));
  r = await post(base, "/api/terrain/build", { cad: { file, layers: ["MALLA-TIN"], crs: { epsg: 32719 }, offset: { dx: 0, dy: 0, dz: 0 } }, fuse: { base: "survey", survey: { file: "base.csv", crs: "EPSG:32719" }, feather_m: 10 } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const tId = r.json.runId;
  let c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(c.inputs.terrain.cad.layers, ["MALLA-TIN"]);
  assert.deepEqual(c.inputs.reach, REACH, "the build leaves the reach alone");
  const png = await fetch(`${base}/api/terrain/overlay?id=${tId}`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const det = await fetch(`${base}/api/terrain/run?id=${tId}`).then((x) => x.json());
  assert.equal(det.result.cad.file, file);
  assert.equal(det.footprint.type, "FeatureCollection");
  assert.equal((await fetch(`${base}/api/terrain/overlay?id=../../x`)).status, 400);

  // cut the sections from the surface, then adopt it (no structure-type check for a surface)
  r = await post(base, "/api/terrain/cut", { runId: tId });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.deepEqual(r.json.applied, ["S1", "S2", "S3"]);
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.ok(c.inputs.reach.sections.every((s) => s.source === "terrain" && s.provenance.terrainRunId === tId && s.pts.length > 100));
  r = await post(base, "/api/adopt", { runId: tId, justification: "plano sintético, capas MALLA-TIN" });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.equal(c.adopted.terrain.runId, tId);
  // a hand edit through the reach API keeps the terrain provenance under editedFrom
  const reach = structuredClone(c.inputs.reach);
  reach.sections[0].pts[5].z += 0.2;
  r = await post(base, "/api/reach", reach);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.equal(c.inputs.reach.sections[0].source, "manual");
  assert.equal(c.inputs.reach.sections[0].provenance.editedFrom.source, "terrain");
  assert.equal(c.inputs.reach.sections[1].source, "terrain");
});

test("DWG: converted through AutoCAD's console when installed (DXF → DWG → DXF round trip), else a clear message", { skip: acc ? false : "AutoCAD (accoreconsole.exe) not installed" }, async () => {
  const work = mkdtempSync(join(process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp", "nxh-dwg-test-"));
  try {
    writeFileSync(join(work, "in.dxf"), synthDxf({ which: ["tin", "points"] }));
    const out = join(work, "plano.dwg");
    await runConsole(acc.path, join(work, "in.dxf"), ["_.FILEDIA 0", `_.SAVEAS 2018 "${out}"`, "_.QUIT Y"], { cwd: work, timeoutMs: 120_000 });
    assert.ok(existsSync(out), "accoreconsole wrote the DWG");
    const d = tmp();
    writeFileSync(join(d, "plano.dwg"), readFileSync(out));
    const casePath = writeCase(d, { contract: "hidro/0.1", name: "x", structure: { type: "bridge" }, site: SITE, inputs: { terrain: { cad: { file: "plano.dwg", layers: ["MALLA-TIN"], crs: { epsg: 32719 } } } } });
    const r = await run("terrain", casePath);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const cv = r.result.cad.conversion;
    assert.equal(r.result.cad.format, "dwg");
    assert.equal(cv.source_sha256, r.result.cad.sha256);
    assert.equal(cv.dxf_sha256, r.result.cad.dxf_sha256);
    assert.notEqual(cv.dxf_sha256, r.result.cad.sha256);
    assert.equal(cv.converter.program, "accoreconsole");
    assert.ok(existsSync(join(d, cv.dxf)), "the converted DXF is kept in .nxh/cad");
    assert.ok(existsSync(join(d, ".nxh", "cad", `${cv.source_sha256.slice(0, 16)}.json`)));
    assert.equal(r.result.cad.counts.faces, 600);
    const g = surfaceOf(d, r.runId);
    for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 73, Y0 + 222]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < 0.002);
    // the second run reuses the conversion of the same DWG bytes
    const r2 = await run("terrain", casePath);
    assert.equal(r2.result.cad.conversion.reused, true);
    assert.equal(r2.result.cad.dxf_sha256, cv.dxf_sha256);
    // no converter: a clear message
    await assert.rejects(convertDwg(join(d, "plano.dwg"), { cacheDir: join(work, "c2"), console: null }), /exp[oó]rtelo a DXF/);
  } finally {
    rmSync(work, { recursive: true, force: true });
    const left = spawnSync("tasklist", ["/FI", "IMAGENAME eq accoreconsole.exe"], { encoding: "utf8" });
    assert.ok(!/accoreconsole\.exe/i.test(left.stdout ?? ""), "no accoreconsole left running");
  }
});

