// Flood extent of a bridge run on the map (engine/src/reach/flood.js, HIDRO-CONTRACT §4.13): the wet
// edges are checked against the closed form of the synthetic trapezoid, level by level from the run.
import test from "node:test";
import assert from "node:assert/strict";
import { run, flood, floodGeoJson, defaultStore } from "../engine/src/index.js";
import { wetIntervals } from "../engine/src/reach/flood.js";
import { fromUtm, toUtm, perpendicularLine } from "../engine/src/reach/geo.js";
import { tmp, writeCase } from "./helpers.js";

const Z19S = { zone: 19, south: true };
const E0 = 300000, N0 = 6350000;
const ll = (x, y) => fromUtm(x, y, Z19S).map((v) => +v.toFixed(9));
/** Straight axis flowing east: the left bank is north, so a section's s runs from N0 + 30 southwards. */
const AXIS = [ll(E0, N0), ll(E0 + 200, N0), ll(E0 + 400, N0)];
/** Trapezoid: 1:5 banks down to a 20 m bed between s = 20 and s = 40, bed falling 2 ‰. */
const zb = (st) => 100 - 0.002 * st;
const trap = (st) => [0, 10, 20, 30, 40, 50, 60].map((s) => ({ s, z: +(s <= 20 ? zb(st) + 4 * (20 - s) / 20 : s <= 40 ? zb(st) : zb(st) + 4 * (s - 40) / 20).toFixed(4) }));
const STATIONS = [0, 100, 200, 300];
const reach = () => ({ axis: AXIS, n: { left: 0.05, channel: 0.035, right: 0.05 },
  sections: STATIONS.map((st, i) => ({ id: `S${i + 1}`, station: st, line: perpendicularLine(AXIS, st, 60), pts: trap(st), banks: [20, 40], source: "manual" })) });
const BRIDGE = { lowChord_m: 103.6, deckTop_m: 104.6, deckLength_m: 60, piers: [{ s: 30, width_m: 1, shape: "circular" }], bed: { D50_mm: 20, D84_mm: 60 }, Q: { design: 40, verification: 55 } };
const BASE = { contract: "hidro/0.1", name: "Tramo sintético", structure: { type: "bridge", roadCategory: "collector" } };

test("wetIntervals: crossings by interpolation, a pool behind a levee, an open end, a vertical wall", () => {
  const v = [{ s: 0, z: 4 }, { s: 20, z: 0 }, { s: 40, z: 0 }, { s: 60, z: 4 }];
  assert.deepEqual(wetIntervals(v, 2), { intervals: [{ s0: 10, zmin: 0, s1: 50 }], open: { left: false, right: false } });
  const levee = [{ s: 0, z: 5 }, { s: 10, z: 1 }, { s: 20, z: 3 }, { s: 30, z: 0 }, { s: 40, z: 5 }];
  const w = wetIntervals(levee, 2);
  assert.deepEqual(w.intervals.map((x) => [+x.s0.toFixed(2), +x.s1.toFixed(2), x.zmin]), [[7.5, 15, 1], [23.33, 34, 0]]);
  assert.deepEqual(wetIntervals(v, 5).open, { left: true, right: true });
  assert.deepEqual(wetIntervals(v, 5).intervals.map((x) => [x.s0, x.s1]), [[0, 60]]);
  const wall = [{ s: 0, z: 5 }, { s: 0, z: 0 }, { s: 10, z: 0 }, { s: 10, z: 5 }];
  assert.deepEqual(wetIntervals(wall, 2).intervals.map((x) => [x.s0, x.s1]), [[0, 10]]);
  assert.deepEqual(wetIntervals(v, -1).intervals, []);
});

test("flood extent of a bridge run: wet edges on the map match the trapezoid at each section's level", async () => {
  const d = tmp();
  const p = writeCase(d, { ...BASE, inputs: { reach: reach(), bridge: { ...BRIDGE, fromReach: { bridgeSection: "S3" } } } });
  const out = await run("bridge", p);
  assert.equal(out.ok, true, JSON.stringify(out.error ?? out.errors));
  const store = defaultStore(p);
  const fl = flood(store, out.runId);
  assert.equal(fl.ok, true, fl.error?.message);
  assert.deepEqual(fl.cases.map((c) => c.kind), out.result.cases.map((c) => c.kind));
  for (const [k, c] of fl.cases.entries()) {
    const prof = out.result.cases[k].profile;
    assert.equal(c.sections.length, 4);
    for (const [i, s] of c.sections.entries()) {
      const h = prof[i].wse - zb(s.station); // depth over the flat bed
      assert.ok(h > 0 && h < 4, `depth ${h}`);
      assert.equal(s.wse, prof[i].wse, "the level is the run's, untouched");
      assert.ok(Math.abs(s.depth - h) < 1e-3);
      assert.ok(Math.abs(s.topWidth - (20 + 10 * h)) < 0.02, `top width ${s.topWidth} vs ${20 + 10 * h}`);
      assert.equal(s.mapping, "line");
      assert.deepEqual(s.open, { left: false, right: false });
      assert.equal(s.wet.length, 1);
      // on the map: the left edge is 10 + 5h m north of the axis, the right edge as far south
      const [a, b] = [s.wet[0].coords[0], s.wet[0].coords.at(-1)].map(([lon, lat]) => toUtm(lon, lat, Z19S));
      assert.ok(Math.abs(a.x - (E0 + s.station)) < 0.02 && Math.abs(a.y - (N0 + 10 + 5 * h)) < 0.02, `left edge ${a.x}, ${a.y}`);
      assert.ok(Math.abs(b.y - (N0 - 10 - 5 * h)) < 0.02, `right edge ${b.y}`);
    }
    // the outline: 4 left edges downstream and 4 right edges back; its area is the trapezoid rule on the widths
    assert.equal(c.polygon.length, 8);
    const widths = c.sections.map((s) => s.topWidth);
    const expected = 100 * (widths[0] / 2 + widths[1] + widths[2] + widths[3] / 2);
    assert.ok(Math.abs(c.area_m2 - expected) < 2, `area ${c.area_m2} vs ${expected}`);
  }
  assert.deepEqual(fl.notes, []);
  assert.match(fl.method, /interpolación, no un modelo 2D/);

  const light = flood(store, out.runId, { coords: false });
  assert.equal(light.cases[0].polygon, undefined);
  assert.equal(light.cases[0].sections[0].wet[0].coords, undefined);
  assert.equal(light.cases[0].area_m2, fl.cases[0].area_m2);

  const gj = floodGeoJson(fl, { runId: out.runId });
  assert.equal(gj.features.filter((f) => f.properties.role === "extent").length, fl.cases.length);
  const ring = gj.features[0].geometry.coordinates[0];
  assert.deepEqual(ring[0], ring.at(-1), "a closed ring");
});

test("flood extent says what it cannot draw: short sections, stretched stations, sections off the map, other ops", async () => {
  const d = tmp();
  // S1 is cut short on the right (the water reaches the end of the ground); S2 has HEC-RAS-like stations
  const r = reach();
  r.sections[0].pts = r.sections[0].pts.filter((q) => q.s <= 45);
  r.sections[1].pts = r.sections[1].pts.map((q) => ({ s: 1000 + 2 * q.s, z: q.z }));
  r.sections[1].banks = [1040, 1080];
  r.sections[1].source = "hecras";
  const p = writeCase(d, { ...BASE, inputs: { reach: r, bridge: { ...BRIDGE, fromReach: { bridgeSection: "S3" } } } });
  const out = await run("bridge", p);
  assert.equal(out.ok, true, JSON.stringify(out.error ?? out.errors));
  const fl = flood(defaultStore(p), out.runId);
  assert.equal(fl.ok, true);
  const [s1, s2] = fl.cases[0].sections;
  assert.deepEqual(s1.open, { left: false, right: true });
  assert.equal(s2.mapping, "scaled");
  // stretched over the 60 m line: the wet stretch is centred on the axis like the others
  const [a, b] = [s2.wet[0].coords[0], s2.wet[0].coords.at(-1)].map(([lon, lat]) => toUtm(lon, lat, Z19S));
  assert.ok(Math.abs((a.y - N0) + (b.y - N0)) < 0.05, `centred: ${a.y - N0}, ${b.y - N0}`);
  assert.deepEqual(fl.notes.map((n) => n.code).sort(), ["mapping_scaled", "open_section"]);

  // the same sections written in inputs.bridge have no map line: no extent, and why
  const hand = writeCase(d, { ...BASE, inputs: { bridge: { ...BRIDGE, n: 0.035, sections: STATIONS.map((st, i) => ({ station: st, pts: trap(st), ...(i === 2 ? { bridge: true } : {}) })) } } }, "mano.hidro.json");
  const oh = await run("bridge", hand);
  assert.equal(oh.ok, true, JSON.stringify(oh.error ?? oh.errors));
  const fh = flood(defaultStore(hand), oh.runId);
  assert.equal(fh.ok, false);
  assert.match(fh.error.message, /no están en el mapa/);
  assert.equal(flood(defaultStore(hand), "20260101T000000-abcdef").ok, false);
});
