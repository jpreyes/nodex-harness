// Reach, sections and structures laid out on the map (HIDRO-CONTRACT §4.11), on synthetic data only:
// UTM, reach → bridge conversion, survey cutting (CSV, XLSX, KML/KMZ, shapefile), HEC-RAS cut lines,
// the DEM sampler on the synthetic DEM and the viewer's API.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../engine/src/index.js";
import { toUtm, fromUtm, parseCrs, stationOfLine, perpendicularLine, axisLength, stationsEvery, frameOf } from "../engine/src/reach/geo.js";
import { bridgeFromReach, culvertFromReach, applyProfiles, mergeReach, checkReach } from "../engine/src/reach/reach.js";
import { readSurvey, cutSections, csvRows } from "../engine/src/reach/survey.js";
import { readGis, parseKml, crsOfPrj } from "../engine/src/import/gis.js";
import { parseGeometry, hecrasReachCase } from "../engine/src/import/hecras.js";
import { zip } from "../engine/src/report/zip-writer.js";
import { pythonPath, pythonStatus } from "../engine/src/python.js";
import { startMapServer } from "../cli/map/server.js";
import { tmp, writeCase } from "./helpers.js";

const Z19S = { zone: 19, south: true };
const E0 = 300000, N0 = 6350000; // synthetic site, UTM 19S
const ll = (x, y) => fromUtm(x, y, Z19S).map((v) => +v.toFixed(9));
/** Straight axis 400 m long, flowing east: the left bank (looking downstream) is north. */
const AXIS = [ll(E0, N0), ll(E0 + 200, N0), ll(E0 + 400, N0)];
/** Trapezoid across the section, s from the left bank: banks at 20 and 40 m, 4 m deep, bed falling 2 ‰ downstream. */
const ground = (station) => (s) => {
  const zb = 100 - 0.002 * station;
  return s <= 20 ? zb + 4 * (20 - s) / 20 : s <= 40 ? zb : zb + 4 * (s - 40) / 20;
};
const trap = (station) => [0, 10, 20, 30, 40, 50, 60].map((s) => ({ s, z: +ground(station)(s).toFixed(4) }));
const reachOf = (stations, withPts = true) => ({
  axis: AXIS,
  n: { left: 0.05, channel: 0.035, right: 0.05 },
  sections: stations.map((st, i) => ({ id: `S${i + 1}`, station: st, line: perpendicularLine(AXIS, st, 60),
    ...(withPts ? { pts: trap(st), banks: [20, 40], source: "manual" } : {}) })),
});
const BRIDGE = { lowChord_m: 103.6, deckTop_m: 104.6, deckLength_m: 60, piers: [{ s: 30, width_m: 1, shape: "circular" }], bed: { D50_mm: 20, D84_mm: 60 }, Q: { design: 40, verification: 55 } };

test("UTM: round trip to the millimetre, CRS parsing, stations and perpendicular sections", () => {
  for (const [lon, lat] of [[-71.07, -31.95], [-69.0, -18.4], [-73.5, -45.1], [-70.2, -33.45]]) {
    const z = { zone: Math.floor((lon + 180) / 6) + 1, south: true };
    const p = toUtm(lon, lat, z), q = fromUtm(p.x, p.y, z);
    assert.ok(Math.abs(q[0] - lon) < 1e-8 && Math.abs(q[1] - lat) < 1e-8, `${lon},${lat}`);
  }
  // the central meridian maps to E = 500 000 and the equator to N = 10 000 000 in the south
  assert.ok(Math.abs(toUtm(-69, -10, Z19S).x - 500000) < 1e-6);
  assert.ok(Math.abs(toUtm(-69, 0, Z19S).y - 10000000) < 1e-6);
  // a meridian arc of 1° around 32° S is M·π/180 = 110 886,6 m (M = a(1 − e²)/(1 − e² sin²φ)^1,5) times k0
  const a = toUtm(-69, -31.5, Z19S), b = toUtm(-69, -32.5, Z19S);
  assert.ok(Math.abs((a.y - b.y) / 0.9996 - 110886.6) < 1, `${(a.y - b.y) / 0.9996}`);
  assert.deepEqual(parseCrs("EPSG:32719"), { zone: 19, south: true, label: "EPSG:32719" });
  assert.equal(parseCrs("utm 18s").zone, 18);
  assert.equal(parseCrs("lonlat"), null);
  assert.throws(() => parseCrs("EPSG:24879"), /PSAD56/);
  assert.ok(Math.abs(axisLength(AXIS) - 400) < 0.01);
  const line = perpendicularLine(AXIS, 150, 60);
  const f = frameOf(AXIS), [p0, p1] = line.map(f.fwd);
  assert.ok(Math.abs(p0[0] - (E0 + 150)) < 0.01 && Math.abs(p0[1] - (N0 + 30)) < 0.01, "first point on the left bank (north, looking east)");
  assert.ok(Math.abs(p1[1] - (N0 - 30)) < 0.01);
  assert.ok(Math.abs(stationOfLine(AXIS, line).station - 150) < 0.01);
  assert.deepEqual(stationsEvery(AXIS, 100), [0, 100, 200, 300, 400]);
});

test("reach → bridge: fromReach runs the bridge exactly as the same sections written in inputs.bridge", async () => {
  const d = tmp();
  const reach = reachOf([0, 100, 200, 300]);
  const base = { contract: "hidro/0.1", name: "Tramo sintético", structure: { type: "bridge", roadCategory: "collector" } };
  const a = writeCase(d, { ...base, inputs: { reach, bridge: { ...BRIDGE, fromReach: { bridgeSection: "S3" } } } }, "a.hidro.json");
  const conv = bridgeFromReach(JSON.parse(readFileSync(a, "utf8")));
  assert.deepEqual(conv.errors, []);
  assert.equal(conv.w.sections.length, 4);
  assert.equal(conv.w.sections.find((s) => s.bridge).station, 200);
  assert.deepEqual(conv.w.n, reach.n);
  assert.deepEqual(conv.flags.map((f) => f.code), ["sections_manual"]);
  const b = writeCase(d, { ...base, inputs: { bridge: { ...BRIDGE, n: reach.n, sections: conv.w.sections } } }, "b.hidro.json");
  const ra = await run("bridge", a), rb = await run("bridge", b);
  assert.equal(ra.ok, true, JSON.stringify(ra.error));
  assert.equal(rb.ok, true, JSON.stringify(rb.error));
  for (const k of ["design", "verification"]) {
    const ca = ra.result.cases.find((c) => c.kind === k), cb = rb.result.cases.find((c) => c.kind === k);
    assert.equal(ca.wse, cb.wse);
    assert.deepEqual(ca.profile.map((p) => p.wse), cb.profile.map((p) => p.wse));
    assert.deepEqual(ca.profile.map((p) => p.bed), [100, 99.8, 99.6, 99.4]);
  }
  assert.equal(ra.result.bridge.fromReach.bridgeSection, "S3");
  assert.deepEqual(ra.result.bridge.fromReach.sections.map((s) => [s.id, s.source, s.points]), [["S1", "manual", 7], ["S2", "manual", 7], ["S3", "manual", 7], ["S4", "manual", 7]]);
  assert.ok(ra.result.flags.some((f) => f.code === "sections_manual"));

  // DEM sections are flagged as layout only; a missing geometry or bridge section is an input error
  const dem = structuredClone(reach);
  dem.sections[1] = { ...dem.sections[1], source: "dem", provenance: { runId: "x", dem: "Copernicus DEM GLO-30", cell_m: 30, layoutOnly: true } };
  const c2 = bridgeFromReach({ inputs: { reach: dem, bridge: { ...BRIDGE, fromReach: { bridgeSection: "S3" } } } });
  assert.ok(c2.flags.some((f) => f.code === "sections_surface_dem" && /S2/.test(f.message)));
  const noPts = reachOf([0, 100, 200], false);
  assert.match(bridgeFromReach({ inputs: { reach: noPts, bridge: { fromReach: { bridgeSection: "S2" } } } }).errors.join(), /no geometry yet/);
  assert.match(bridgeFromReach({ inputs: { reach, bridge: { fromReach: { bridgeSection: "S9" } } } }).errors.join(), /no reach section "S9"/);
  const bad = structuredClone(reach); bad.sections[2].station = 50;
  assert.match(checkReach(bad).join(), /increasing downstream/);

  // the culvert inlet invert is the thalweg of the reach at its station
  const cv = culvertFromReach({ inputs: { reach, culvert: { shape: "box", fromReach: { station: 150, tailwaterSection: "S4" } } } });
  assert.deepEqual(cv.errors, []);
  assert.ok(Math.abs(cv.reach.invert_m - 99.7) < 1e-9);
  assert.equal(cv.w.tailwater.channel.n, 0.035);
  assert.ok(Math.abs(cv.w.tailwater.channel.slope - 0.002) < 1e-12);
});

test("mergeReach keeps provenance honest: edited points become manual, a moved line marks cut geometry stale", () => {
  const prev = reachOf([0, 100]);
  prev.sections[0] = { ...prev.sections[0], source: "survey", provenance: { runId: "r1", file: "topo.csv" } };
  const next = structuredClone(prev);
  next.sections[0].provenance = { runId: "forged" }; // the page cannot rewrite provenance
  let m = mergeReach(prev, next);
  assert.deepEqual(m.sections[0].provenance, { runId: "r1", file: "topo.csv" });
  next.sections[0].line = perpendicularLine(AXIS, 10, 60);
  m = mergeReach(prev, next);
  assert.equal(m.sections[0].provenance.stale, true);
  next.sections[0].pts = next.sections[0].pts.map((p) => ({ ...p, z: p.z + 0.1 }));
  m = mergeReach(prev, next);
  assert.equal(m.sections[0].source, "manual");
  assert.equal(m.sections[0].provenance.editedFrom.source, "survey");
  assert.equal(m.sections[0].provenance.editedFrom.runId, "r1");
});

/** Survey points every 2 m along each section, 0,6 m off the line alternately, in UTM 19S. */
function surveyPoints(reach, gapIn = null) {
  const f = frameOf(reach.axis), pts = [];
  for (const s of reach.sections) {
    const [a, b] = s.line.map(f.fwd), L = Math.hypot(b[0] - a[0], b[1] - a[1]), u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
    for (let k = 1; k < 30; k++) {
      const t = 2 * k;
      if (gapIn && s.id === gapIn[0] && t > gapIn[1] && t < gapIn[2]) continue;
      const off = k % 2 ? 0.6 : -0.6;
      pts.push({ x: a[0] + u[0] * t - u[1] * off, y: a[1] + u[1] * t + u[0] * off, z: ground(s.station)(t) });
    }
  }
  return pts;
}

test("survey: a CSV with este;norte;cota and decimal comma is cut into each section, with gaps reported", async () => {
  const d = tmp();
  const reach = reachOf([0, 100, 200], false);
  const pts = surveyPoints(reach, ["S2", 28, 52]);
  writeFileSync(join(d, "topo.csv"), "este;norte;cota\n" + pts.map((p) => [p.x, p.y, p.z].map((v) => v.toFixed(3).replace(".", ",")).join(";")).join("\n") + "\n");
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Topo", structure: { type: "bridge" }, inputs: { reach, profiles: { source: "survey", survey: { file: "topo.csv", crs: "EPSG:32719", buffer_m: 1 } } } });
  const out = await run("profiles", casePath);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const r = out.result;
  assert.equal(r.survey.points, pts.length);
  assert.equal(r.survey.crs, "EPSG:32719");
  assert.match(r.survey.sha256, /^[0-9a-f]{64}$/);
  for (const s of r.sections) {
    const g = ground(reach.sections.find((x) => x.id === s.id).station);
    for (const p of s.pts) assert.ok(Math.abs(p.z - g(p.s)) < 2e-3 && Math.abs(p.s - Math.round(p.s / 2) * 2) < 0.01, `${s.id} ${p.s} ${p.z}`);
  }
  assert.equal(r.sections[0].n_points, 29);
  assert.equal(r.sections[0].max_gap_m, 2);
  assert.equal(r.sections[1].max_gap_m, 24);
  assert.ok(r.flags.some((f) => f.code === "survey_gap" && /S2/.test(f.message)));
  assert.ok(r.values.some((v) => v.id === "zmin_S1" && Math.abs(v.value - 100) < 1e-3));

  // written into the reach with the run as provenance
  const ap = applyProfiles(JSON.parse(readFileSync(casePath, "utf8")), { runId: out.runId, result: r });
  assert.deepEqual(ap.applied, ["S1", "S2", "S3"]);
  const s1 = ap.caseData.inputs.reach.sections[0];
  assert.equal(s1.source, "survey");
  assert.deepEqual({ runId: s1.provenance.runId, file: s1.provenance.file, crs: s1.provenance.crs, points: s1.provenance.points }, { runId: out.runId, file: "topo.csv", crs: "EPSG:32719", points: 29 });

  // the same points in lon/lat columns and in an .xlsx (first sheet) read the same
  const lonlat = csvRows("lon,lat,z\n" + pts.map((p) => [...fromUtm(p.x, p.y, Z19S), p.z].join(",")).join("\n"));
  assert.equal(lonlat.length, pts.length + 1);
  const shared = ["X", "Y", "COTA"];
  const sheet = `<worksheet><sheetData><row r="1">${shared.map((_, i) => `<c r="${"ABC"[i]}1" t="s"><v>${i}</v></c>`).join("")}</row>${pts.map((p, k) => `<row r="${k + 2}"><c r="A${k + 2}"><v>${p.x}</v></c><c r="B${k + 2}"><v>${p.y}</v></c><c r="C${k + 2}"><v>${p.z}</v></c></row>`).join("")}</sheetData></worksheet>`;
  writeFileSync(join(d, "topo.xlsx"), zip([
    { name: "xl/workbook.xml", data: '<workbook xmlns:r="r"><sheets><sheet name="Topo" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: "xl/_rels/workbook.xml.rels", data: '<Relationships><Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: "xl/sharedStrings.xml", data: `<sst>${shared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>` },
    { name: "xl/worksheets/sheet1.xml", data: sheet },
  ]));
  const xs = readSurvey(join(d, "topo.xlsx"), { crs: "UTM 19S" });
  assert.equal(xs.points.length, pts.length);
  const cut = cutSections(xs.points, reach.sections, { buffer_m: 1, zone: xs.zone });
  assert.deepEqual(cut.map((c) => c.n_points), r.sections.map((c) => c.n_points));
  assert.throws(() => readSurvey(join(d, "topo.csv"), {}), /sistema de coordenadas/);
});

// ------------------------------------------------------------------ synthetic GIS files

const KML = (pts, reach) => `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Levantamiento &amp; eje</name>
<Folder><name>Eje</name><Placemark><name>eje</name><LineString><coordinates>${reach.axis.map((p) => p.join(",")).join(" ")}</coordinates></LineString></Placemark></Folder>
<Folder><name>Secciones</name>${reach.sections.map((s) => `<Placemark><name>${s.id}</name><LineString><coordinates>${[...s.line].reverse().map((p) => p.join(",")).join(" ")}</coordinates></LineString></Placemark>`).join("")}</Folder>
<Folder><name>Topo</name>${pts.map((p, i) => { const [lon, lat] = fromUtm(p.x, p.y, Z19S); return `<Placemark><name>P${i}</name><ExtendedData><Data name="COTA"><value>${p.z.toFixed(3)}</value></Data></ExtendedData><Point><coordinates>${lon},${lat},${p.z.toFixed(3)}</coordinates></Point></Placemark>`; }).join("")}</Folder>
<Placemark><name>cuenca</name><Polygon><outerBoundaryIs><LinearRing><coordinates>${[[0, 0], [400, 0], [400, 300], [0, 300], [0, 0]].map(([x, y]) => ll(E0 + x, N0 + y).join(",")).join(" ")}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
</Document></kml>`;

/** A shapefile (.shp/.dbf/.prj) of PointZ (type 11) or PolyLine (type 3), coordinates in UTM 19S. */
function shapefile(kind, records, fields) {
  const recs = records.map((r) => {
    if (kind === "point") { const b = Buffer.alloc(4 + 32); b.writeInt32LE(11, 0); b.writeDoubleLE(r.x, 4); b.writeDoubleLE(r.y, 12); b.writeDoubleLE(r.z, 20); b.writeDoubleLE(0, 28); return b; }
    const n = r.pts.length, b = Buffer.alloc(44 + 4 + 16 * n);
    b.writeInt32LE(3, 0); b.writeInt32LE(1, 36); b.writeInt32LE(n, 40); b.writeInt32LE(0, 44);
    r.pts.forEach((p, k) => { b.writeDoubleLE(p[0], 48 + 16 * k); b.writeDoubleLE(p[1], 56 + 16 * k); });
    return b;
  });
  const body = Buffer.concat(recs.map((c, i) => { const h = Buffer.alloc(8); h.writeInt32BE(i + 1, 0); h.writeInt32BE(c.length / 2, 4); return Buffer.concat([h, c]); }));
  const head = Buffer.alloc(100); head.writeInt32BE(9994, 0); head.writeInt32BE((100 + body.length) / 2, 24); head.writeInt32LE(1000, 28); head.writeInt32LE(kind === "point" ? 11 : 3, 32);
  const shp = Buffer.concat([head, body]);
  const rlen = 1 + fields.reduce((a, f) => a + f.len, 0), hlen = 32 + 32 * fields.length + 1;
  const dbf = Buffer.alloc(hlen + rlen * records.length + 1, 0x20);
  dbf.fill(0, 0, hlen); dbf[0] = 3; dbf.writeUInt32LE(records.length, 4); dbf.writeUInt16LE(hlen, 8); dbf.writeUInt16LE(rlen, 10);
  fields.forEach((f, i) => { dbf.write(f.name, 32 + 32 * i, "latin1"); dbf[32 + 32 * i + 11] = f.type.charCodeAt(0); dbf[32 + 32 * i + 16] = f.len; });
  dbf[hlen - 1] = 0x0d;
  records.forEach((r, i) => { let o = hlen + i * rlen + 1; for (const f of fields) { dbf.write(String(r[f.name] ?? "").padStart(f.len).slice(0, f.len), o, "latin1"); o += f.len; } });
  dbf[dbf.length - 1] = 0x1a;
  const prj = 'PROJCS["WGS_1984_UTM_Zone_19S",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",10000000.0],PARAMETER["Central_Meridian",-69.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]';
  return { shp, dbf, prj };
}

test("GIS: KML folders, KMZ and shapefiles (loose and zipped) read as WGS84 layers; PSAD56 is refused", () => {
  const d = tmp();
  const reach = reachOf([0, 100, 200], false);
  const pts = surveyPoints(reach);
  writeFileSync(join(d, "campo.kml"), KML(pts, reach));
  writeFileSync(join(d, "campo.kmz"), zip([{ name: "doc.kml", data: KML(pts, reach) }, { name: "files/x.png", data: Buffer.from([1, 2]) }]));
  for (const f of ["campo.kml", "campo.kmz"]) {
    const g = readGis(join(d, f));
    assert.deepEqual(g.layers.map((l) => [l.name, l.features.length]), [["Eje", 1], ["Secciones", 3], ["Topo", pts.length], ["Levantamiento & eje", 1]]);
    assert.deepEqual(g.layers[0].features[0].coords, reach.axis);
    const p0 = g.layers[2].features[0];
    assert.equal(p0.type, "Point");
    assert.equal(p0.props.COTA, pts[0].z.toFixed(3));
    assert.equal(p0.coords[2], +pts[0].z.toFixed(3));
    assert.equal(g.layers[3].features[0].type, "Polygon");
  }
  assert.deepEqual(parseKml("<kml><Document></Document></kml>"), []);

  const sp = shapefile("point", pts.map((p, i) => ({ ...p, ID: i + 1, COTA: p.z.toFixed(3) })), [{ name: "ID", type: "N", len: 6 }, { name: "COTA", type: "N", len: 10 }]);
  writeFileSync(join(d, "topo.shp"), sp.shp); writeFileSync(join(d, "topo.dbf"), sp.dbf); writeFileSync(join(d, "topo.prj"), sp.prj);
  const sl = shapefile("line", reach.sections.map((s) => ({ pts: s.line.map(([lon, lat]) => { const u = toUtm(lon, lat, Z19S); return [u.x, u.y]; }), NAME: s.id })), [{ name: "NAME", type: "C", len: 10 }]);
  writeFileSync(join(d, "capas.zip"), zip([{ name: "lineas.shp", data: sl.shp }, { name: "lineas.dbf", data: sl.dbf }, { name: "lineas.prj", data: sl.prj },
    { name: "topo.shp", data: sp.shp }, { name: "topo.dbf", data: sp.dbf }, { name: "topo.prj", data: sp.prj }]));
  const g1 = readGis(join(d, "topo.shp"));
  assert.equal(g1.layers[0].crs, "UTM 19S (WGS84, del .prj)");
  const f0 = g1.layers[0].features[0];
  assert.deepEqual(f0.props, { ID: 1, COTA: +pts[0].z.toFixed(3) });
  const back = toUtm(f0.coords[0], f0.coords[1], Z19S);
  assert.ok(Math.abs(back.x - pts[0].x) < 1e-3 && Math.abs(back.y - pts[0].y) < 1e-3 && f0.coords[2] === pts[0].z);
  const g2 = readGis(join(d, "capas.zip"));
  assert.deepEqual(g2.layers.map((l) => [l.name, l.features.length, l.features[0].type]), [["lineas", 3, "LineString"], ["topo", pts.length, "Point"]]);
  assert.equal(g2.layers[0].features[1].name, "S2");
  // survey cut from the shapefile with the elevation from an attribute equals the one from z
  const a = readSurvey(join(d, "capas.zip"), { layer: "topo", zField: "COTA" }), b = readSurvey(join(d, "topo.shp"), {});
  const ca = cutSections(a.points, reach.sections, { buffer_m: 1 }), cb = cutSections(b.points, reach.sections, { buffer_m: 1 });
  assert.deepEqual(ca.map((c) => c.n_points), [29, 29, 29]);
  ca.forEach((c, i) => c.pts.forEach((p, k) => assert.ok(Math.abs(p.z - cb[i].pts[k].z) < 1e-3 && Math.abs(p.s - cb[i].pts[k].s) < 1e-3)));
  assert.throws(() => crsOfPrj('PROJCS["PSAD_1956_UTM_Zone_19S",GEOGCS["GCS_Provisional_S_American_1956"]]'), /PSAD56/);
  writeFileSync(join(d, "sinprj.shp"), sp.shp);
  assert.throws(() => readGis(join(d, "sinprj.shp")), /sin \.prj/);
  assert.equal(readGis(join(d, "sinprj.shp"), { crs: "EPSG:32719" }).layers[0].features.length, pts.length);
});

// ------------------------------------------------------------------ HEC-RAS with GIS cut lines

const fw16 = (vals) => { const out = []; for (let i = 0; i < vals.length; i += 4) out.push(vals.slice(i, i + 4).map((v) => v.toFixed(4).padStart(16)).join("")); return out.join("\n"); };
const fw8 = (vals, per = 10) => { const out = []; for (let i = 0; i < vals.length; i += per) out.push(vals.slice(i, i + per).map((v) => String(v).padStart(8)).join("")); return out.join("\n"); };
function rasGeom() {
  const xs = (rs, len, station) => {
    const g = trap(station);
    const cut = [[E0 + station, N0 + 30], [E0 + station, N0 - 30]];
    return `Type RM Length L Ch R = 1 ,${rs.padEnd(8)},${len},${len},${len}
#Sta/Elev= ${g.length}
${fw8(g.flatMap((p) => [p.s, p.z]))}
#Mann= 3 , 0 , 0
${fw8([0, 0.05, 0, 20, 0.035, 0, 40, 0.05, 0], 9)}
Bank Sta=20,40
XS GIS Cut Line=2
${fw16(cut.flat())}
Exp/Cntr=0.3,0.1
`;
  };
  return `Geom Title=Sintetico GIS
River Reach=Rio             ,Tramo
Reach XY= 2
${fw16([E0, N0, E0 + 400, N0])}
Rch Text X Y=0,0
${xs("400", 100, 0)}
${xs("300", 100, 100)}
Type RM Length L Ch R = 3 ,250     ,,,
Deck Dist Width WeirC Skew NumUp NumDn MinLoCord MaxHiCord MaxSubmerge Is_Ogee
45,10,1.4,0, 4, 4, , , 0.98, 0, 0,0,,
${fw8([0, 0, 60, 60])}
${fw8([104.6, 104.6, 104.6, 104.6])}
${fw8([104.6, 103.6, 103.6, 104.6])}
${fw8([0, 0, 60, 60])}
${fw8([104.6, 104.6, 104.6, 104.6])}
${fw8([104.6, 103.6, 103.6, 104.6])}
${xs("200", 100, 200)}
${xs("100", 0, 300)}
`;
}

test("HEC-RAS: cut lines and the reach line go on the map; without GIS the sections go on the drawn axis", async () => {
  const text = rasGeom();
  const g = parseGeometry(text);
  assert.equal(g.reaches[0].xy.length, 2);
  assert.deepEqual(g.reaches[0].nodes[0].cutLine, [[E0, N0 + 30], [E0, N0 - 30]]);
  const r = hecrasReachCase(text, null, { crs: "EPSG:32719", source: { geometry: "modelo.g01", sha256: "ab" } });
  const reach = r.caseData.inputs.reach;
  assert.equal(r.gis, true);
  assert.deepEqual(reach.sections.map((s) => [s.id, s.station, s.provenance.placed]), [["RS400", 0, "cut_line"], ["RS300", 100, "cut_line"], ["BR250", 150, "axis_station"], ["RS200", 200, "cut_line"], ["RS100", 300, "cut_line"]]);
  assert.deepEqual(checkReach(reach), []);
  for (const s of reach.sections.filter((x) => x.provenance.placed === "cut_line")) assert.ok(Math.abs(stationOfLine(reach.axis, s.line).station - s.station) < 0.01, s.id);
  const br = reach.sections[2];
  assert.ok(Math.abs(stationOfLine(reach.axis, br.line).station - 150) < 0.01);
  assert.deepEqual(r.caseData.inputs.bridge.fromReach, { bridgeSection: "BR250" });
  assert.equal(r.caseData.inputs.bridge.sections, undefined);
  assert.deepEqual(reach.sections[0].provenance, { file: "modelo.g01", sha256: "ab", crs: "EPSG:32719", rs: "400", placed: "cut_line" });
  assert.throws(() => hecrasReachCase(text, null, {}), /sistema de coordenadas/);
  // a model whose GIS pairs are (northing, easting) and whose reach line runs upstream: same placement, with notes
  const swapped = text.replace(/(Reach XY= \d+\n|XS GIS Cut Line=\d+\n)(.*)\n/g, (m, head, line) => {
    const v = line.match(/.{16}/g).map(Number), pairs = [];
    for (let i = 0; i < v.length; i += 2) pairs.push([v[i + 1], v[i]]);
    return `${head}${fw16((head.startsWith("Reach") ? pairs.reverse() : pairs).flat())}\n`;
  });
  const rs = hecrasReachCase(swapped, null, { crs: "EPSG:32719" });
  assert.ok(rs.notes.some((n) => /intercambiaron X e Y/.test(n)) && rs.notes.some((n) => /el eje se invirtió/.test(n)), JSON.stringify(rs.notes));
  const rsr = rs.caseData.inputs.reach;
  assert.ok(rsr.axis.every((p, i) => Math.abs(p[0] - reach.axis[i][0]) < 1e-9 && Math.abs(p[1] - reach.axis[i][1]) < 1e-9));
  assert.ok(rsr.sections.every((s, i) => s.line.every((p, k) => Math.abs(p[0] - reach.sections[i].line[k][0]) < 1e-9)));
  assert.equal(rsr.sections[0].provenance.xySwapped, true);
  // the imported reach runs through the bridge op
  const d = tmp();
  const c = { ...r.caseData, structure: { type: "bridge", roadCategory: "collector" } };
  c.inputs.bridge = { ...c.inputs.bridge, bed: { D50_mm: 20 }, Q: { design: 40 } };
  const out = await run("bridge", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.bridge.fromReach.bridgeSection, "BR250");
  // no GIS: on the drawn axis by station, the channel centre on the axis
  const plain = text.replace(/XS GIS Cut Line=2\n.*\n/g, "").replace(/Reach XY= 2\n.*\n/, "");
  assert.throws(() => hecrasReachCase(plain, null, {}), /dibuje primero el eje/);
  const r2 = hecrasReachCase(plain, null, { axis: AXIS });
  assert.equal(r2.gis, false);
  const s2 = r2.caseData.inputs.reach.sections[1];
  assert.equal(s2.provenance.placed, "axis_station");
  const f = frameOf(AXIS), [p0] = s2.line.map(f.fwd);
  assert.ok(Math.abs(p0[0] - (E0 + 100)) < 0.01 && Math.abs(p0[1] - (N0 + 30)) < 0.01, "banks' middle (s = 30) on the axis");
});

// ------------------------------------------------------------------ the viewer's API

const post = (base, path, obj) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) }).then(async (x) => ({ status: x.status, json: await x.json() }));

test("nxh map reach API: save the reach, import GIS layers, cut a survey, save and run the bridge and a culvert, adopt", async (t) => {
  const d = tmp();
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Puente <i>sintético</i>", structure: { type: "bridge", roadCategory: "collector" }, inputs: { rainfall: { idfStation: "Illapel" } } });
  const srv = await startMapServer({ casePath, port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  assert.equal((await fetch(`${base}/geo.js`)).status, 200);
  assert.equal((await fetch(`${base}/reach.js`)).status, 200);
  const st0 = await fetch(`${base}/api/reach`).then((x) => x.json());
  assert.equal(st0.ok, true);
  assert.equal(st0.reach, null);
  assert.ok(st0.options.pierShapes.includes("circular") && st0.options.inletCodes.length === 10);

  // a reach drawn on the page: provenance is set by the server, not by the page
  const reach = reachOf([0, 100, 200, 300]);
  reach.sections[0].source = "survey";
  let r = await post(base, "/api/reach", reach);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.ok(c.inputs.reach.sections.every((s) => s.source === "manual" && s.provenance.at));
  assert.deepEqual(c.inputs.rainfall, { idfStation: "Illapel" });
  const bytes = readFileSync(casePath);
  const bad = structuredClone(reach); bad.sections[1].line = [[0, 0]];
  assert.equal((await post(base, "/api/reach", bad)).status, 400);
  assert.equal((await post(base, "/api/reach", { axis: AXIS })).status, 400);
  assert.deepEqual(readFileSync(casePath), bytes);

  // the bridge: a non-existent section is refused; then saved, run and read back for the charts
  assert.equal((await post(base, "/api/structure", { kind: "bridge", data: { ...BRIDGE, bridgeSection: "S9" } })).status, 400);
  assert.equal((await post(base, "/api/structure", { kind: "bridge", data: { ...BRIDGE, bridgeSection: "S3", lowChord_m: "alto" } })).status, 400);
  r = await post(base, "/api/structure", { kind: "bridge", data: { ...BRIDGE, bridgeSection: "S3" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.pending, []);
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(c.inputs.bridge.fromReach, { bridgeSection: "S3" });
  r = await post(base, "/api/run", { op: "bridge" });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const runId = r.json.runId;
  const det = await fetch(`${base}/api/run?id=${runId}`).then((x) => x.json());
  assert.equal(det.op, "bridge");
  assert.deepEqual(det.result.cases[0].profile.map((p) => p.name), ["S1", "S2", "S3", "S4"]);
  assert.ok(det.result.cases[0].profile.every((p) => Number.isFinite(p.bed) && p.wse > p.bed));
  const st1 = await fetch(`${base}/api/reach`).then((x) => x.json());
  assert.equal(st1.runs.find((x) => x.runId === runId).op, "bridge");
  assert.equal(st1.case.name, "Puente <i>sintético</i>", "names go out as data; the page writes them as text");

  // adoption: a justification, a finished run of the case's structure type
  assert.equal((await post(base, "/api/adopt", { runId, justification: " " })).status, 400);
  r = await post(base, "/api/adopt", { runId, justification: "secciones de prueba; revancha revisada" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.op, "bridge");
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.deepEqual(c.adopted.bridge, { runId, justification: "secciones de prueba; revancha revisada" });

  // uploads stay in .nxh/inputs; a KMZ gives the axis and the section lines, a shapefile the survey points
  const pts = surveyPoints(reach);
  const up = await post(base, "/api/upload", { files: [{ name: "../../campo.kmz", base64: zip([{ name: "doc.kml", data: KML(pts, reach) }]).toString("base64") }] });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.match(up.json.file, /^\.nxh\/inputs\/[0-9a-f]{12}\/campo\.kmz$/);
  assert.equal(up.json.kind, "gis");
  assert.equal((await post(base, "/api/upload", { files: [{ name: "x.exe", base64: "AAAA" }] })).status, 400);
  assert.equal((await post(base, "/api/gis/apply", { file: "../caso.hidro.json", layer: "Eje", use: "axis" })).status, 400);
  r = await post(base, "/api/gis/apply", { file: up.json.file, layer: "Eje", use: "axis", features: [0] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.equal(c.inputs.reach.axisFrom.layer, "Eje");
  assert.equal(c.inputs.reach.axisFrom.file, up.json.file);
  await post(base, "/api/reach", { ...reach, sections: [] });
  r = await post(base, "/api/gis/apply", { file: up.json.file, layer: "Secciones", use: "sections" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.added.length, 4);
  c = JSON.parse(readFileSync(casePath, "utf8"));
  const imported = c.inputs.reach.sections.filter((s) => s.lineFrom);
  assert.equal(imported.length, 4);
  for (const s of imported) {
    const orig = reach.sections.find((x) => x.station === s.station);
    assert.ok(orig, `station ${s.station}`);
    assert.deepEqual(s.line, orig.line, "reversed lines come back left bank first");
  }
  // back to the drawn sections, then cut them from the shapefile survey (PointZ, zipped)
  assert.equal((await post(base, "/api/reach", reach)).status, 200);
  const sp = shapefile("point", pts.map((p, i) => ({ ...p, ID: i + 1 })), [{ name: "ID", type: "N", len: 6 }]);
  const up2 = await post(base, "/api/upload", { files: [{ name: "topo.shp", base64: sp.shp.toString("base64") }, { name: "topo.dbf", base64: sp.dbf.toString("base64") }, { name: "topo.prj", base64: Buffer.from(sp.prj).toString("base64") }] });
  assert.equal(up2.json.kind, "gis");
  const before = readFileSync(casePath);
  r = await post(base, "/api/profiles", { source: "survey", survey: { file: up2.json.file.replace("topo.shp", "topo.dbf") } });
  assert.equal(r.json.ok, false, "a .dbf alone is not a survey");
  assert.equal(r.json.restored, true);
  assert.deepEqual(readFileSync(casePath), before, "a failed profiles run leaves the case as it was");
  r = await post(base, "/api/profiles", { source: "survey", survey: { file: up2.json.file, buffer_m: 1 } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.deepEqual(r.json.applied, ["S1", "S2", "S3", "S4"]);
  c = JSON.parse(readFileSync(casePath, "utf8"));
  const s2 = c.inputs.reach.sections[1];
  assert.equal(s2.source, "survey");
  assert.equal(s2.provenance.runId, r.json.runId);
  assert.equal(s2.provenance.file, up2.json.file);
  assert.equal(c.inputs.profiles.source, "survey");
  for (const p of s2.pts) assert.ok(Math.abs(p.z - ground(100)(p.s)) < 2e-3);
  // the adopted bridge run is now older than the reach it used: the report would mark it stale
  const rep = await run("report", casePath);
  assert.equal(rep.ok, true, JSON.stringify(rep.error));
  assert.ok(rep.result.flags.some((f) => f.code === "stale_run"));

  // a culvert on the same reach: inlet invert from the thalweg, headwater as an elevation
  r = await post(base, "/api/structure", { kind: "culvert", data: { station: 150, shape: "box", code: 7, D_m: 2, B_m: 2.5, barrels: 1, length_m: 20, slope: 0.002, material: "concrete", entrance: "box_wings_30_75_square", sapAboveInvert_m: 4, culvertClass: "large", tailwaterSection: "S4", Q: { design: 8, verification: 11 } } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.structureChanged, "culvert");
  r = await post(base, "/api/run", { op: "culvert" });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const cd = await fetch(`${base}/api/run?id=${r.json.runId}`).then((x) => x.json());
  const dc = cd.result.cases.find((x) => x.kind === "design");
  assert.ok(Math.abs(dc.invertIn_m - 99.7) < 2e-3, String(dc.invertIn_m));
  assert.ok(Math.abs(dc.hwElev - (dc.invertIn_m + dc.He)) < 1e-9);
  assert.ok(cd.result.values.some((v) => v.id === "hw_elev_design"));
  assert.equal(cd.result.culvert.fromReach.tailwaterSection, "S4");
  assert.equal((await post(base, "/api/adopt", { runId, justification: "x" })).status, 400, "a bridge run is not adopted in a culvert case");

  // nothing written outside the case and its .nxh folder
  assert.deepEqual(readdirSync(d).sort(), [".nxh", "caso.hidro.json"]);
  assert.ok(existsSync(join(d, ".nxh", "inputs")));
});

// ------------------------------------------------------------------ DEM sampling (Python)

const GEN = fileURLToPath(new URL("./py/synthetic_dem.py", import.meta.url));
const py = pythonStatus();
const skip = py.present ? false : `Python environment unavailable: ${py.error}`;

test("profiles: sections cut from the synthetic V-valley DEM match its geometry; flagged as layout only; nxh reach apply", { skip }, async () => {
  const d = tmp();
  const gen = spawnSync(pythonPath(), [GEN, d], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  // synthetic_dem.py: EPSG:32719, X0 = 300 000, Y0 = 6 460 000, 10 m cells; z = 100 + 0,5·(299 − row) + 1,0·|col − 100|
  const X0 = 300000, Y0 = 6460000, cx = (c) => X0 + (c + 0.5) * 10, cy = (r) => Y0 - (r + 0.5) * 10;
  const axis = [ll(cx(100), cy(100)), ll(cx(100), cy(260))]; // the valley axis, draining south
  // looking south the left bank is east: lines go east → west, 1 000 m across the valley
  const line = (row) => [ll(cx(150), cy(row)), ll(cx(50), cy(row))];
  const reach = { axis, sections: [140, 200].map((row, i) => ({ id: `V${i + 1}`, station: (row - 100) * 10, line: line(row) })) };
  assert.deepEqual(checkReach(reach), []);
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Valle", structure: { type: "bridge" }, inputs: { watershed: { dem: { path: "dem.tif" } }, reach } });
  const out = await run("profiles", casePath);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const r = out.result;
  assert.equal(r.dem.source, "project");
  assert.equal(r.dem.cell_m, 10);
  assert.equal(r.dem.crs, "EPSG:32719");
  assert.match(r.dem.sha256, /^[0-9a-f]{64}$/);
  assert.match(r.dem.file_sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.layoutOnly, true, "10 m is coarser than 5 m: layout only");
  assert.ok(r.flags.some((f) => f.code === "surface_dem_layout_only"));
  for (const [k, row] of [[0, 140], [1, 200]]) {
    const s = r.sections[k];
    assert.ok(Math.abs(s.length_m - 1000) < 0.05, String(s.length_m));
    assert.equal(s.pts.length, 201);
    for (const p of s.pts) {
      const z = 100 + 0.5 * (299 - row) + Math.abs(50 - p.s / 10);
      assert.ok(Math.abs(p.z - z) < 0.02, `row ${row}, s ${p.s}: ${p.z} vs ${z}`);
    }
    assert.ok(Math.abs(Math.min(...s.pts.map((p) => p.z)) - (100 + 0.5 * (299 - row))) < 0.02);
  }
  const m = JSON.parse(readFileSync(out.manifestPath, "utf8"));
  assert.ok(m.externals.python?.packages?.rasterio);
  // CLI: the points into the case, with the run as provenance
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../cli/nxh.js", import.meta.url)), "reach", "apply", out.runId, "--case", casePath, "--json"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).applied, ["V1", "V2"]);
  const c = JSON.parse(readFileSync(casePath, "utf8"));
  const v1 = c.inputs.reach.sections[0];
  assert.equal(v1.source, "project_dem");
  assert.deepEqual({ runId: v1.provenance.runId, cell_m: v1.provenance.cell_m, layoutOnly: v1.provenance.layoutOnly, file: v1.provenance.file }, { runId: out.runId, cell_m: 10, layoutOnly: true, file: "dem.tif" });
  // the bridge on these sections carries the layout-only flag
  c.structure = { type: "bridge", roadCategory: "collector" };
  c.inputs.reach.n = 0.04;
  c.inputs.bridge = { fromReach: { bridgeSection: "V2" }, lowChord_m: 260, deckTop_m: 262, bed: { D50_mm: 20 }, Q: { design: 50 } };
  writeFileSync(casePath, JSON.stringify(c));
  const br = await run("bridge", casePath);
  assert.equal(br.ok, true, JSON.stringify(br.error));
  assert.ok(br.result.flags.some((f) => f.code === "sections_surface_dem"));
});

test("nxh map GIS import: a KML point pins the outlet on the nearest DEM stream, a KML polygon becomes the boundary", { skip }, async (t) => {
  const d = tmp();
  const gen = spawnSync(pythonPath(), [GEN, d], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  const g = JSON.parse(gen.stdout);
  const casePath = writeCase(d, { contract: "hidro/0.1", name: "Cuenca", structure: { type: "culvert" }, site: g.outlet, inputs: { watershed: { dem: { path: "dem.tif" } } } });
  const first = await run("watershed", casePath);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const srv = await startMapServer({ casePath, port: 0 });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  // a point 15 m east of the valley axis, 40 cells upstream of the outlet; another one 400 m away
  const X0 = 300000, Y0 = 6460000, cx = (c) => X0 + (c + 0.5) * 10, cy = (r) => Y0 - (r + 0.5) * 10;
  const near = ll(cx(100) + 15, cy(210)), far = ll(cx(100) + 400, cy(210));
  const boundary = JSON.parse(readFileSync(join(d, "boundary.geojson"), "utf8")).features[0].geometry.coordinates[0];
  const kml = `<kml><Document><Folder><name>Obra</name>
<Placemark><name>exutorio</name><Point><coordinates>${near.join(",")}</coordinates></Point></Placemark>
<Placemark><name>lejos</name><Point><coordinates>${far.join(",")}</coordinates></Point></Placemark>
<Placemark><name>cuenca</name><Polygon><outerBoundaryIs><LinearRing><coordinates>${boundary.map((p) => p.join(",")).join(" ")}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
</Folder></Document></kml>`;
  const up = await post(base, "/api/upload", { files: [{ name: "obra.kml", base64: Buffer.from(kml).toString("base64") }] });
  assert.equal(up.json.kind, "gis");
  const bytes = readFileSync(casePath);
  const off = await post(base, "/api/gis/apply", { file: up.json.file, layer: "Obra", use: "outlet", features: [1], run: first.runId });
  assert.equal(off.status, 400);
  assert.match(off.json.error, /no cae en un cauce/);
  assert.deepEqual(readFileSync(casePath), bytes);
  const pin = await post(base, "/api/gis/apply", { file: up.json.file, layer: "Obra", use: "outlet", features: [0], run: first.runId });
  assert.equal(pin.json.ok, true, JSON.stringify(pin.json));
  let c = JSON.parse(readFileSync(casePath, "utf8"));
  const o = c.inputs.watershed.outlet;
  assert.equal(o.from.layer, "Obra");
  assert.equal(o.from.feature, 0);
  assert.deepEqual(o.from.point, near);
  assert.ok(o.from.to_stream_m <= 15.01, String(o.from.to_stream_m));
  assert.ok(Math.abs(o.lon - ll(cx(100), cy(210))[0]) < 1e-6, "snapped onto the axis vertex");
  const bnd = await post(base, "/api/gis/apply", { file: up.json.file, layer: "Obra", use: "boundary", features: [2] });
  assert.equal(bnd.json.ok, true, JSON.stringify(bnd.json));
  c = JSON.parse(readFileSync(casePath, "utf8"));
  assert.match(c.inputs.watershed.boundary, /^\.nxh\/inputs\/[0-9a-f]{12}\/boundary-2\.geojson$/);
  assert.equal(c.inputs.watershed.boundaryFrom.name, "cuenca");
  const bs = JSON.parse(readFileSync(join(d, ".nxh", "runs", bnd.json.runId, "result.json"), "utf8"));
  assert.equal(bs.mode, "boundary");
  assert.deepEqual(readdirSync(d).sort(), [".nxh", "boundary.geojson", "caso.hidro.json", "dem.tif"]);
});
