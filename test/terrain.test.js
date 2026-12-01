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
import { readCad, inventory, findAccoreconsole, runConsole, convertDwg, checkDxf, parseElevation, withExtras } from "../engine/src/terrain/cad.js";
import { resolveCrs, cadMap, checkCrs, detectSwap } from "../engine/src/terrain/crs.js";
import { suggestLayers, layerCounts, robustStats, buildCadSurface } from "../engine/src/terrain/surface.js";
import { readLandXml } from "../engine/src/terrain/landxml.js";
import { spliceSection, withSpliceProvenance } from "../engine/src/ops/profiles.js";
import { readGeoTiff, writeGeoTiff, sampleGrid, distanceTo, outlineRings } from "../engine/src/terrain/grid.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { startMapServer } from "../cli/map/server.js";
import { synthDxf, extrasDxf, mapDxfXY, zAt, XC, X0, X1, Y0, Y1 } from "./cad-synth.js";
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
  // the bias is proposed (with its spread), not applied
  const pr = res.fuse.base_dz_proposed;
  assert.ok(Math.abs(pr.value - res.fuse.edge.median) < 1e-3 && pr.n > 100 && pr.applied === false && res.fuse.base_dz === 0);
  assert.ok(pr.sigma > 0.5 && pr.spread_ok === false, "a V channel against a flat base: the difference varies along the edge");
  assert.ok(res.flags.some((f) => f.code === "base_dz_proposed"));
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
  assert.equal(r2.result.fuse.base_dz_proposed.applied, true);
  // one shift cannot fix a difference that varies along the edge: still flagged, for its spread
  assert.ok(r2.result.flags.some((f) => f.code === "vertical_mismatch" && /varía demasiado/.test(f.message)));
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
  assert.deepEqual([epsg, bands, res], [32719, 3, 1], "z, the plan's weight and the plan's own z");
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
  assert.deepEqual(t3.result.flags.map((f) => f.code).sort(), ["cad_xy_swapped_auto", "no_terrain_layers"], "a plan written as (northing, easting) far from the site: swapped because only that order is a UTM");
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
  assert.equal((await post(base, "/api/terrain/inspect", { file, crs: { epsg: 2154 } })).status, 400, "an EPSG the op does not read");
  assert.equal(ins.swap.applied, false);
  assert.equal((await post(base, "/api/terrain/inspect", { file, swapXY: "sí" })).status, 400);
  // the plan uploaded as (northing, easting): detected and swapped, or kept as is when the engineer says so
  r = await post(base, "/api/upload", { files: [{ name: "girado.dxf", base64: Buffer.from(mapDxfXY(synthDxf({ which: ["tin"] }), (x, y) => [y, x])).toString("base64") }] });
  const sw = await post(base, "/api/terrain/inspect", { file: r.json.file, layers: ["MALLA-TIN"] });
  assert.equal(sw.json.swap.applied, true);
  assert.equal(sw.json.swap.from, "auto");
  assert.ok(Math.abs(toUtm(...sw.json.preview.center, Z19S).x - XC) < 50 && Math.abs(toUtm(...sw.json.preview.center, Z19S).y - (Y0 + Y1) / 2) < 50);
  const kept = await post(base, "/api/terrain/inspect", { file: r.json.file, layers: ["MALLA-TIN"], swapXY: false });
  assert.equal(kept.json.swap.applied, false);
  assert.equal(kept.json.swap.detected, true);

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
  // splice: the plan into the existing sections (here the plan covers the whole line: nothing kept outside)
  assert.equal((await post(base, "/api/terrain/cut", { runId: tId, mode: "todo" })).status, 400);
  r = await post(base, "/api/terrain/cut", { runId: tId, mode: "splice", junction_m: 2, sections: ["S1"] });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.mode, "splice");
  c = JSON.parse(readFileSync(casePath, "utf8"));
  const s1 = c.inputs.reach.sections[0];
  assert.equal(s1.source, "terrain");
  assert.equal(s1.provenance.mode, "splice");
  assert.equal(s1.provenance.splice.kept.source, "manual");
  assert.equal(s1.provenance.splice.junction_m, 2);
  // a base surface upload (LandXML, points or GeoTIFF) into .nxh/inputs
  assert.equal((await post(base, "/api/terrain/base", { name: "base.exe", base64: "eA==" })).status, 400);
  r = await post(base, "/api/terrain/base", { name: "base.xyz", base64: Buffer.from("1 2 3\n").toString("base64") });
  assert.equal(r.json.ok, true);
  assert.equal(r.json.kind, "survey");
  assert.match(r.json.file, /^\.nxh\/inputs\/[0-9a-f]{12}\/base\.xyz$/);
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


// ------------------------------------------------------------------ CAD reader gaps, X/Y order, CRS, splice, bias, bases

function extrasCase(terrain, extra = {}, dxf = extrasDxf()) {
  const d = tmp();
  writeFileSync(join(d, "plano.dxf"), dxf);
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Plano sintético", structure: { type: "bridge" }, site: SITE, inputs: { terrain, ...extra } });
  return { d, casePath };
}

test("CAD plans: LINEs with z as breaklines, blocks with an elevation (attribute or insertion z), polyface meshes, labelled elevation texts", async () => {
  for (const [t, v] of [["24.35", 24.35], ["24,35", 24.35], ["+24.35 m", 24.35], ["Cota 24.35", 24.35], ["NT=24,35", 24.35], ["z: 24.35", 24.35], ["{\\fArial;101.5}", 101.5]]) assert.equal(parseElevation(t), v, t);
  for (const t of ["PTO 17", "Puente", "24.35.1", ""]) assert.ok(Number.isNaN(parseElevation(t)), t);
  const d = tmp();
  writeFileSync(join(d, "x.dxf"), extrasDxf());
  const cad = await readCad(join(d, "x.dxf"), { cacheDir: join(d, "cad"), label: "x.dxf" });
  const by = Object.fromEntries(inventory(cad.parsed).map((l) => [l.name, l]));
  assert.equal(by.LINEAS.types.line, 1201);
  assert.deepEqual([by.PTOS.blocks.count, by.PTOS.blocks.withZ, by.PTOS.blocks.from.attribute], [221, 221, 221]);
  assert.deepEqual(by.PTOS.blocks.tags.sort(), ["COTA", "NUM"]);
  assert.deepEqual([by.PTZ.blocks.withZ, by.PTZ.blocks.from.insertion], [63, 63]);
  assert.deepEqual([by.ROTULOS.blocks.withZ, by.ROTULOS.types.block], [0, 2]);
  assert.deepEqual([by["MALLA-PF"].types["3dface"], by["MALLA-PF"].polyfaceFaces], [96, 96]);
  assert.equal(by["MALLA-PF"].types.polyline, undefined, "the polyface is no longer read as a polyline through its face records");
  assert.deepEqual(cad.parsed.entidades.filter((e) => e.capa === "COTAS").map((e) => e.valor), [100.3, 102.8]);
  const { sugerirCapas } = await importKoi("js/koi/bati/dxf.js");
  const sug = suggestLayers(cad.parsed, sugerirCapas).layers;
  for (const l of ["LINEAS", "PTOS", "PTZ", "MALLA-PF"]) assert.ok(sug.includes(l), l);
  assert.ok(!sug.includes("ROTULOS"));
  const cnt = layerCounts(cad.parsed, ["LINEAS", "PTOS", "PTZ", "ROTULOS"], false);
  assert.deepEqual([cnt.lines, cnt.lines_used, cnt.blocks], [1201, 1200, 284]);

  // each source alone rebuilds the V channel (away from the kink)
  // (isolated points are only checked as the hard nodes they become: koi-flow's Laplace between points 25–50 m
  // apart is not linear, it leaves bumps of tens of centimetres to a metre between them)
  for (const L of ["PTOS", "PTZ"]) {
    const sv = await buildCadSurface(cad.parsed, [L], { method: "contours", cell_m: 1 });
    const m = sv.demM;
    for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 50, Y0 + 200], [XC + 150, Y0 + 50]]) {
      const i = Math.round((y - m.y0) / m.dy) * m.nx + Math.round((x - m.x0) / m.dx);
      assert.equal(m.mask[i], 2, `${L}: a hard node at (${x}, ${y})`);
      assert.ok(Math.abs(m.data[i] - zAt(x, y)) < 1e-3, `${L}: ${m.data[i]} vs ${zAt(x, y)}`);
    }
  }
  for (const [layers, method, tol] of [[["LINEAS"], "contours", 0.06], [["MALLA-PF"], "tin", 0.002], [["PTOS"], "contours", 0.3]]) {
    const { d: dd, casePath } = extrasCase({ cad: { file: "plano.dxf", layers, method, crs: { epsg: 32719 } } });
    const r = await run("terrain", casePath);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.result.cad.method, method === "tin" ? "tin" : "contours");
    const g = surfaceOf(dd, r.runId);
    for (const [x, y] of [[XC - 60, Y0 + 100], [XC + 75, Y0 + 225], [XC + 130, Y0 + 60]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < tol, `${layers}: (${x}, ${y}) ${sampleGrid(g, x, y, 0)} vs ${zAt(x, y)}`);
    if (layers[0] === "LINEAS") assert.ok(r.result.flags.some((f) => f.code === "cad_lines_ignored" && /^1 línea/.test(f.message)), "the 2D LINE is left out and said");
    if (layers[0] === "PTOS") assert.ok(r.result.flags.some((f) => f.code === "cad_blocks_used"));
  }
  // blocks without a recognised elevation are reported with their attributes; block_z_tag reads another attribute
  const { casePath: c2 } = extrasCase({ cad: { file: "plano.dxf", layers: ["PTOS", "ROTULOS"], crs: { epsg: 32719 } } });
  const r2 = await run("terrain", c2);
  assert.ok(r2.result.flags.some((f) => f.code === "cad_blocks_without_z" && /ROTULOS \(2 de 2; atributos: NUM\)/.test(f.message)), JSON.stringify(r2.result.flags));
  const tagged = withExtras(cad.raw, cad.extras, { blockZTag: "NUM" });
  assert.deepEqual([layerCounts(tagged, ["ROTULOS"], false).blocks, layerCounts(tagged, ["PTZ"], false).blocks], [2, 0], "with a named attribute only that attribute gives the elevation");
  // two isolated points do not make a surface: a clear refusal
  const { casePath: c3 } = extrasCase({ cad: { file: "plano.dxf", layers: ["ROTULOS"], crs: { epsg: 32719 }, block_z_tag: "NUM", method: "contours" } });
  const r3 = await run("terrain", c3);
  assert.equal(r3.ok, false);
  assert.match(JSON.stringify(r3.error), /coverage_m/);
  const bad = await run("terrain", writeCase(tmp(), { contract: "hidro/0.1", name: "x", structure: { type: "bridge" }, inputs: { terrain: { cad: { file: "p.dxf", block_z_tag: "<script>", swapXY: "yes" } } } }));
  assert.equal(bad.ok, false);
  assert.match(JSON.stringify(bad.error ?? bad.errors), /block_z_tag[\s\S]*swapXY|swapXY[\s\S]*block_z_tag/);
});

test("X/Y order: a plan written as (northing, easting) is swapped automatically near the site and flagged; the case can force either order", async () => {
  // detection without a site: only the swapped order is a UTM easting, northing
  assert.equal(detectSwap([{ x: 6350000, y: 300000 }], null).swap, true);
  assert.equal(detectSwap([{ x: 300000, y: 6350000 }], null).swap, false);
  // lat, lon: both orders are valid degrees; the site decides
  assert.equal(detectSwap([{ x: -33.1, y: -71.6 }], [-71.6, -33.1]).swap, true);
  assert.equal(detectSwap([{ x: -33.1, y: -71.6 }], null).swap, false);
  const swapped = mapDxfXY(synthDxf({ which: ["tin"] }), (x, y) => [y, x]);
  const { d, casePath } = extrasCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } } }, {}, swapped);
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.result.cad.swap.applied, true);
  assert.equal(r.result.cad.swap.from, "auto");
  assert.ok(r.result.flags.some((f) => f.code === "cad_xy_swapped_auto"));
  assert.equal(r.result.quality, "verify");
  const g = surfaceOf(d, r.runId);
  for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 73, Y0 + 222]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < 0.002);
  // forced: as is (the suspicion stays as a flag), or swapped by the case (no flag)
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  c.inputs.terrain.cad.swapXY = false; writeFileSync(casePath, JSON.stringify(c));
  const r2 = await run("terrain", casePath);
  assert.equal(r2.result.cad.swap.applied, false);
  assert.ok(r2.result.flags.some((f) => f.code === "cad_xy_swapped") && !r2.result.flags.some((f) => f.code === "cad_xy_swapped_auto"));
  c.inputs.terrain.cad.swapXY = true; writeFileSync(casePath, JSON.stringify(c));
  const r3 = await run("terrain", casePath);
  assert.equal(r3.result.cad.swap.from, "case");
  assert.ok(!r3.result.flags.some((f) => /^cad_xy_swapped/.test(f.code)));
  assert.equal(r3.result.surface.z_sha256, r.result.surface.z_sha256, "the same surface as the automatic swap");
});

test("CRS: any UTM zone and hemisphere, SIRGAS/PSAD56/SAD69 EPSG codes, and lon/lat plans (detected or given) projected to UTM", async () => {
  for (const ok of [{ epsg: 31979 }, { epsg: "EPSG:24817" }, { epsg: 29195 }, { epsg: 4674 }, { epsg: 5360 }, { epsg: 32617 }, { geographic: true, datum: "PSAD56" }, { zone: 17, hemisphere: "N", datum: "SAD69" }]) assert.deepEqual(checkCrs(ok), [], JSON.stringify(ok));
  for (const no of [{ epsg: 2154 }, { geographic: "si" }, { zone: 61 }]) assert.ok(checkCrs(no).length, JSON.stringify(no));
  const pts = [{ x: XC, y: Y0 }, { x: XC + 100, y: Y0 + 100 }];
  // the zone and hemisphere that put the plan at the site, also outside 18–19 S
  const near17 = fromUtm(XC, Y0, { zone: 17, south: true });
  const c17 = await resolveCrs(null, pts, near17);
  assert.deepEqual([c17.zone, c17.south, c17.epsg], [17, true, 32717]);
  const nearN = fromUtm(XC, Y0, { zone: 33, south: false });
  const cN = await resolveCrs(null, pts, nearN);
  assert.deepEqual([cN.zone, cN.south, cN.epsg], [33, false, 32633]);
  const s18 = await resolveCrs({ epsg: 31978 }, pts, null);
  assert.deepEqual([s18.zone, s18.south, s18.datum], [18, true, "SIRGAS"]);
  // a lon/lat plan: detected, projected to its UTM zone; the surface matches the channel there
  const geo = mapDxfXY(synthDxf({ which: ["tin"] }), (x, y) => fromUtm(x, y, Z19S));
  const { d, casePath } = extrasCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"] } }, {}, geo);
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.result.cad.crs.geographic, true);
  assert.equal(r.result.cad.crs.epsg, 32719);
  assert.ok(r.result.flags.some((f) => f.code === "crs_detected"));
  const g = surfaceOf(d, r.runId);
  for (const [x, y] of [[XC - 50, Y0 + 100], [XC + 73, Y0 + 222]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - zAt(x, y)) < 0.01, `(${x}, ${y}) ${sampleGrid(g, x, y, 0)} vs ${zAt(x, y)}`);
  assert.ok(Math.abs(r.result.cad.area_m2 - (X1 - X0) * (Y1 - Y0)) / ((X1 - X0) * (Y1 - Y0)) < 0.03);
  // given as EPSG:4326, the same; as PSAD56 lon/lat, shifted by koi-flow's Helmert (hundreds of metres) and flagged
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  c.inputs.terrain.cad.crs = { epsg: 4326 }; writeFileSync(casePath, JSON.stringify(c));
  const r2 = await run("terrain", casePath);
  assert.equal(r2.result.surface.z_sha256, r.result.surface.z_sha256);
  c.inputs.terrain.cad.crs = { geographic: true, datum: "PSAD56" }; writeFileSync(casePath, JSON.stringify(c));
  const r3 = await run("terrain", casePath);
  assert.equal(r3.result.cad.crs.datum, "PSAD56_CL_S");
  assert.ok(r3.result.flags.some((f) => f.code === "datum_shift_approx"));
  assert.ok(Math.abs(r3.result.surface.bounds[1] - r.result.surface.bounds[1]) > 100);
});

test("splice: the plan's channel replaces the existing section only inside its footprint; the floodplains stay; steps reported; a transition blends", async () => {
  // unit: a 20 m plan stretch in a 100 m section
  const sec = { id: "A", source: "survey", provenance: { file: "lev.csv", sha256: "ab" }, pts: Array.from({ length: 11 }, (_, i) => ({ s: i * 10, z: 10 })) };
  const samples = Array.from({ length: 101 }, (_, k) => ({ s: k, zc: k >= 40 && k <= 60 ? 5 : null }));
  const sp = spliceSection(sec, samples, { junction: 0, step: 1 });
  assert.deepEqual(sp.info.cad, [[40, 60]]);
  assert.deepEqual(sp.info.steps.map((q) => [q.side, q.s, q.dz]), [["left", 40, -5], ["right", 60, -5]]);
  assert.deepEqual(sp.pts.filter((q) => q.s < 40 || q.s > 60), sec.pts.filter((q) => q.s < 40 || q.s > 60));
  assert.ok(sp.pts.filter((q) => q.s >= 40 && q.s <= 60).every((q) => q.z === 5) && sp.pts.filter((q) => q.s >= 40 && q.s <= 60).length === 21);
  assert.deepEqual(sp.info.kept, { source: "survey", file: "lev.csv", sha256: "ab" });
  const sj = spliceSection(sec, samples, { junction: 10, step: 1 });
  assert.equal(sj.pts.find((q) => q.s === 45).z, 7.5);
  assert.equal(sj.pts.find((q) => q.s === 40).z, 10, "at the edge: the existing section");
  assert.equal(sj.pts.find((q) => q.s === 50).z, 5);
  assert.equal(spliceSection({ ...sec, pts: undefined }, samples, { junction: 0, step: 1 }).fallback, "no_existing");
  assert.equal(spliceSection({ ...sec, provenance: { stale: true } }, samples, { junction: 0, step: 1 }).fallback, "stale_existing");

  // the op: 500 m sections over a 400 m plan; existing floodplains z = 90 + 0.01 s; a flat base 95 with a 20 m feather
  const rows = ["x;y;z"];
  for (let x = X0 - 300; x <= X1 + 300; x += 20) for (let y = Y0 - 200; y <= Y1 + 200; y += 20) rows.push(`${x};${y};95`);
  const exist = (s) => +(90 + 0.01 * s).toFixed(3);
  const reach = structuredClone(WIDE);
  for (const s of reach.sections) { s.pts = Array.from({ length: 51 }, (_, i) => ({ s: i * 10, z: exist(i * 10) })); s.source = "survey"; s.provenance = { file: "lev.csv", sha256: "cd" }; s.banks = [40, 460]; }
  delete reach.sections[2].pts; delete reach.sections[2].source; delete reach.sections[2].provenance; delete reach.sections[2].banks;
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "base.csv", crs: "EPSG:32719" }, feather_m: 20 } }, { reach });
  writeFileSync(join(d, "base.csv"), rows.join("\n"));
  const t = await run("terrain", casePath);
  assert.equal(t.ok, true, JSON.stringify(t.error));
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  const cut = async (terrain) => { c.inputs.profiles = { source: "terrain", terrain: { runId: t.runId, ...terrain } }; writeFileSync(casePath, JSON.stringify(c)); const p = await run("profiles", casePath); assert.equal(p.ok, true, JSON.stringify(p.error)); return p; };
  const surfaceMode = await cut({});
  const p = await cut({ mode: "splice" });
  assert.equal(p.result.terrain.mode, "splice");
  const yOf = { S1: Y1 - 50, S2: Y1 - 150, S3: Y0 + 50 };
  const zIn = (id, s) => zAt(XC + 250 - s, yOf[id]); // s from the east end (x = XC + 250)
  for (const id of ["S1", "S2"]) {
    const x = p.result.sections.find((q) => q.id === id), xs = surfaceMode.result.sections.find((q) => q.id === id);
    assert.ok(Math.abs(x.splice.cad[0][0] - 50) < 2 && Math.abs(x.splice.cad[0][1] - 450) < 2, JSON.stringify(x.splice.cad));
    // outside the plan: the existing points, untouched
    for (const q of x.pts.filter((q) => q.s < 45 || q.s > 455)) assert.equal(q.z, exist(q.s), `${id} s=${q.s}`);
    // inside, even in the 20 m feather band: the plan itself (the surface mode blends there with the base)
    const at = (pts, s) => pts.reduce((b, q) => (Math.abs(q.s - s) < Math.abs(b.s - s) ? q : b));
    for (const s of [56, 150, 300, 444]) assert.ok(Math.abs(at(x.pts, s).z - zIn(id, at(x.pts, s).s)) < 0.01, `${id} s=${s}`);
    assert.ok(Math.abs(at(xs.pts, 56).z - zIn(id, at(xs.pts, 56).s)) > 1, "surface mode: blended with the base in the feather band");
    // the junction steps: plan − existing at both edges (≈ +20 m here)
    assert.equal(x.splice.steps.length, 2);
    for (const q of x.splice.steps) assert.ok(Math.abs(q.dz - (zIn(id, q.s) - exist(q.s))) < 0.05, JSON.stringify(q));
    assert.ok(x.cad_share > 0.7 && x.cad_share < 1);
  }
  assert.ok(p.result.flags.some((f) => f.code === "splice_step"));
  assert.ok(p.result.flags.some((f) => f.code === "splice_no_existing" && /S3/.test(f.message)), "S3 has no points: cut whole from the surface");
  assert.ok(p.result.sections.find((q) => q.id === "S3").pts.length > 100);
  // a transition: at the plan's edge the existing section, 10 m in the plan
  const pj = await cut({ mode: "splice", junction_m: 10 });
  const xj = pj.result.sections.find((q) => q.id === "S2");
  const e0 = xj.splice.cad[0][0];
  const edge = xj.pts.find((q) => Math.abs(q.s - e0) < 1e-6);
  assert.ok(Math.abs(edge.z - exist(e0)) < 0.05, JSON.stringify(edge));
  const deep = xj.pts.find((q) => q.s > e0 + 12);
  assert.ok(Math.abs(deep.z - zIn("S2", deep.s)) < 0.01);
  // applied: provenance says splice and what was kept; banks and n stay; a hand edit keeps it under editedFrom
  const ap = applyProfiles(c, { runId: p.runId, result: p.result });
  withSpliceProvenance(ap.caseData, p.result);
  const s2 = ap.caseData.inputs.reach.sections[1];
  assert.equal(s2.source, "terrain");
  assert.equal(s2.provenance.mode, "splice");
  assert.deepEqual(s2.provenance.splice.kept, { source: "survey", file: "lev.csv", sha256: "cd" });
  assert.equal(s2.provenance.base, "sección existente (survey)");
  assert.deepEqual(s2.banks, [40, 460]);
  const edited = structuredClone(ap.caseData.inputs.reach);
  edited.sections[1].pts[0].z += 0.5;
  const merged = mergeReach(ap.caseData.inputs.reach, edited);
  assert.equal(merged.sections[1].source, "manual");
  assert.equal(merged.sections[1].provenance.editedFrom.mode, "splice");
  // bad inputs
  c.inputs.profiles = { source: "terrain", terrain: { runId: t.runId, mode: "mezcla", junction_m: -1 } }; writeFileSync(casePath, JSON.stringify(c));
  const pb = await run("profiles", casePath);
  assert.equal(pb.ok, false);
});

test("vertical bias: the median plan − base in the overlap ring is proposed with its spread, applied only when the case says so", async () => {
  assert.deepEqual([robustStats([1, 2, 3, 4, 100]).median, robustStats([1, 2, 3, 4, 100]).mad], [3, 1]);
  assert.equal(robustStats([]).median, null);
  // a base 2 m below the channel everywhere, as an XYZ file without header (x y z, spaces)
  const rows = [];
  for (let x = X0 - 300; x <= X1 + 300; x += 10) for (let y = Y0 - 200; y <= Y1 + 200; y += 10) rows.push(`${x} ${y} ${(zAt(x, y) - 2).toFixed(4)}`);
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "base.xyz", crs: "EPSG:32719" }, feather_m: 10 } });
  writeFileSync(join(d, "base.xyz"), rows.join("\n"));
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const pr = r.result.fuse.base_dz_proposed;
  assert.ok(Math.abs(pr.value - 2) < 0.05 && pr.sigma < 0.1 && pr.spread_ok && !pr.applied, JSON.stringify(r.result.fuse));
  assert.equal(r.result.fuse.base_dz, 0);
  assert.ok(r.result.flags.some((f) => f.code === "base_dz_proposed") && r.result.flags.some((f) => f.code === "vertical_mismatch"));
  assert.ok(r.result.values.some((v) => v.id === "edge_dz_sigma"));
  // the engineer takes the proposal: the base meets the plan, no mismatch
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  c.inputs.terrain.fuse.base_dz = pr.value; writeFileSync(casePath, JSON.stringify(c));
  const r2 = await run("terrain", casePath);
  assert.equal(r2.result.fuse.base_dz_mode, "manual");
  assert.equal(r2.result.fuse.base_dz_proposed.applied, true);
  assert.ok(!r2.result.flags.some((f) => f.code === "vertical_mismatch" || f.code === "base_dz_proposed"));
  const y = Y0 + 150;
  const zOut = sampleGrid(surfaceOf(d, r2.runId), X1 + 20, y, 0);
  assert.ok(Math.abs(zOut - zAt(X1 + 20, y)) < 0.06, `${zOut} vs ${zAt(X1 + 20, y)}, base_dz ${r2.result.fuse.base_dz}`);
});

/** A LandXML TIN of the plane z = 95 + 0.01 (x − X0) on 100 m squares, in UTM 19S. */
function landXml({ feet = false, extra = false } = {}) {
  const k = feet ? 0.3048 : 1;
  const P = [], F = [];
  const xs = [], ys = [];
  for (let x = X0 - 300; x <= X1 + 300; x += 100) xs.push(x);
  for (let y = Y0 - 200; y <= Y1 + 200; y += 100) ys.push(y);
  for (let j = 0; j < ys.length; j++) for (let i = 0; i < xs.length; i++) P.push(`<P id="${j * xs.length + i + 1}">${(ys[j] / k).toFixed(4)} ${(xs[i] / k).toFixed(4)} ${((95 + 0.01 * (xs[i] - X0)) / k).toFixed(4)}</P>`);
  for (let j = 0; j < ys.length - 1; j++) for (let i = 0; i < xs.length - 1; i++) { const a = j * xs.length + i + 1, b = a + 1, c = a + xs.length + 1, dd = a + xs.length; F.push(`<F>${a} ${b} ${c}</F>`, `<F>${a} ${c} ${dd}</F>`); }
  F.push(`<F i="1">1 2 3</F>`);
  const small = extra ? `<Surface name="borde"><Definition surfType="TIN"><Pnts><P id="1">${Y0} ${X0} 1</P><P id="2">${Y0} ${X0 + 1} 1</P><P id="3">${Y0 + 1} ${X0} 1</P></Pnts><Faces><F>1 2 3</F></Faces></Definition></Surface>` : "";
  return `<?xml version="1.0"?>\n<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" version="1.2"><Units>${feet ? '<Imperial linearUnit="foot"/>' : '<Metric linearUnit="meter"/>'}</Units><CoordinateSystem epsgCode="32719"/><Surfaces>${small}<Surface name="terreno"><Definition surfType="TIN"><Pnts>${P.join("")}</Pnts><Faces>${F.join("")}</Faces></Definition></Surface></Surfaces></LandXML>`;
}

test("bases: a LandXML TIN (its triangles, its CRS, feet converted) and the project's points as the floodplains", async () => {
  const lx = readLandXml(landXml({ feet: true, extra: true }));
  assert.equal(lx.name, "terreno", "the surface with most triangles");
  assert.equal(lx.surfaces.length, 2);
  assert.equal(lx.epsg, 32719);
  assert.equal(lx.invisible, 1);
  assert.ok(Math.abs(lx.vertices[0].x - (X0 - 300)) < 1e-3 && Math.abs(lx.vertices[0].y - (Y0 - 200)) < 1e-3 && Math.abs(lx.vertices[0].z - 92) < 1e-3, "northing, easting, elevation; feet to metres");
  assert.throws(() => readLandXml("<xml/>"), /LandXML/);
  assert.throws(() => readLandXml(landXml(), { surface: "nada" }), /no tiene la superficie/);
  const { d, casePath } = planCase({ cad: { file: "plano.dxf", layers: ["MALLA-TIN"], crs: { epsg: 32719 } }, fuse: { base: "survey", survey: { file: "base.xml" }, feather_m: 10 } }, { reach: WIDE });
  writeFileSync(join(d, "base.xml"), landXml({ extra: true }));
  const r = await run("terrain", casePath);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const sv = r.result.fuse.survey;
  assert.deepEqual([sv.format, sv.surface, sv.method, sv.crs], ["LandXML", "terreno", "tin", "EPSG:32719"]);
  assert.ok(r.result.flags.some((f) => f.code === "survey_surface_chosen"));
  const g = surfaceOf(d, r.runId);
  for (const [x, y] of [[X1 + 40, Y0 + 150], [X0 - 45, Y0 + 20]]) assert.ok(Math.abs(sampleGrid(g, x, y, 0) - (95 + 0.01 * (x - X0))) < 2e-3, `(${x}, ${y}) ${sampleGrid(g, x, y, 0)}`);
  assert.ok(Math.abs(sampleGrid(g, XC + 100, Y0 + 150, 0) - zAt(XC + 100, Y0 + 150)) < 0.002, "inside: the plan");
  // without a CRS in the file nor in the case: refused
  writeFileSync(join(d, "base.xml"), landXml().replace('<CoordinateSystem epsgCode="32719"/>', ""));
  const r2 = await run("terrain", casePath);
  assert.equal(r2.ok, false);
  assert.match(JSON.stringify(r2.error), /CoordinateSystem/);
});
