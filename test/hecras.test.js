// HEC-RAS text import: a small synthetic model written here (fixed-width fields of 8 characters,
// including values that run into each other), parsed and turned into an `inputs.bridge` case.
import test from "node:test";
import assert from "node:assert/strict";
import { parseGeometry, parseFlow, toBridgeCase, hecrasCase, parseSdf, hecrasCheckFromSdf } from "../engine/src/import/hecras.js";
import { run } from "../engine/src/index.js";
import { tmp, writeCase } from "./helpers.js";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fw = (vals, perLine = 10) => {
  const out = [];
  for (let i = 0; i < vals.length; i += perLine) out.push(vals.slice(i, i + perLine).map((v) => String(v).padStart(8)).join(""));
  return out.join("\n");
};
/** Trapezoidal valley with the bed at zb: bed 120–180, banks at 100.0001 and 200.0001. */
const ground = (zb) => [[0, zb + 10], [80, zb + 4], [120, zb], [180, zb], [220, zb + 4], [300, zb + 10]];
const xs = (rs, lengths, zb, extra = "") => `Type RM Length L Ch R = 1 ,${rs.padEnd(8)},${lengths}
Node Last Edited Time=ene/01/2020 00:00:00
#Sta/Elev= 6
${fw(ground(zb).flat())}
#Mann= 3 , 0 , 0
${"       0     .05       0100.0001    .035       0200.0001     .05       0"}
Bank Sta=100.0001,200.0001
${extra}XS Rating Curve= 0 ,0
Exp/Cntr=0.3,0.1
`;
const bridge = (rs, dist, width, low, piers = []) => `Type RM Length L Ch R = 3 ,${rs.padEnd(8)},,,
Bridge Culvert--1,0,-1,-1, 0
Deck Dist Width WeirC Skew NumUp NumDn MinLoCord MaxHiCord MaxSubmerge Is_Ogee
${dist},${width},1.4,0, 6, 6, , , 0.98, 0, 0,0,,
${fw([0, 90, 90, 210, 210, 300])}
${fw(Array(6).fill(low + 2))}
${fw([90, 90, low, low, 90, 90])}
${fw([0, 90, 90, 210, 210, 300])}
${fw(Array(6).fill(low + 2))}
${fw([90, 90, low, low, 90, 90])}
${piers.map((s) => `Pier Skew, UpSta & Num, DnSta & Num=  ,${s}, 2 ,${s}, 2 , 0 , 0 , 0 ,,
${fw([1.5, 1.5])}
${fw([90, low])}
${fw([1.5, 1.5])}
${fw([90, low])}
`).join("")}BR Coef=-1 , 0 , 0 ,, 0 ,,,0.8,-1,,0,

`;
const GEOM = `Geom Title=Sintetico
Program Version=5.03

River Reach=Rio             ,Tramo
Reach XY= 2
       0       0     100     100

${xs("300", "100,100,100", 100.4)}
${xs("200", "20,20,20", 100.2, `#XS Ineff= 2 , 0 \n${fw([0, 20, 103.5, 280, 300, 103], 9)}\nPermanent Ineff=\n       F       T\n`)}
${bridge("190", 2, 10, 106, [150])}
${xs("180", "70,80,90", 100.16, `#Block Obstruct= 1 , 0 \n${fw([240, 260, 108], 9)}\n`)}
${bridge("140", 3, 8, 105.5)}
${xs("100", ",,", 100.0)}
Chan Stop Cuts=-1
`;
const FLOW = `Flow Title=Sintetico
Program Version=5.03
Number of Profiles= 2
Profile Names=T=100,T=200
River Rch & RM=Rio,Tramo           ,300
     250     320
Boundary for River Rch & Prof#=Rio,Tramo           , 1
Up Type= 3
Up Slope=0.002
Dn Type= 3
Dn Slope=0.002
Boundary for River Rch & Prof#=Rio,Tramo           , 2
Up Type= 3
Up Slope=0.002
Dn Type= 1
Dn Known WS=104.2
`;

test("parseGeometry reads fixed-width tables, banks, ineffective and blocked areas, deck and piers", () => {
  const g = parseGeometry(GEOM);
  assert.equal(g.title, "Sintetico");
  assert.equal(g.reaches.length, 1);
  const r = g.reaches[0];
  assert.deepEqual([r.river, r.reach], ["Rio", "Tramo"]);
  assert.deepEqual(r.nodes.map((n) => [n.type, n.rs]), [["xs", "300"], ["xs", "200"], ["bridge", "190"], ["xs", "180"], ["bridge", "140"], ["xs", "100"]]);
  const a = r.nodes[0];
  assert.deepEqual(a.pts, ground(100.4).map(([s, z]) => ({ s, z })));
  assert.deepEqual(a.mann, [{ s: 0, n: 0.05 }, { s: 100.0001, n: 0.035 }, { s: 200.0001, n: 0.05 }], "fields that run into each other");
  assert.deepEqual(a.banks, [100.0001, 200.0001]);
  assert.deepEqual(a.lengths, { lob: 100, ch: 100, rob: 100 });
  assert.deepEqual(a.expCntr, { exp: 0.3, cntr: 0.1 });
  assert.deepEqual(r.nodes[1].ineffective, [{ s0: 0, s1: 20, elev: 103.5, permanent: false }, { s0: 280, s1: 300, elev: 103, permanent: true }]);
  assert.deepEqual(r.nodes[3].blocked, [{ s0: 240, s1: 260, elev: 108 }]);
  assert.deepEqual(r.nodes[5].lengths, { lob: null, ch: null, rob: null });
  const b = r.nodes[2];
  assert.equal(b.deck.dist, 2); assert.equal(b.deck.width, 10);
  assert.deepEqual(b.deck.up.map((p) => [p.s, p.low, p.high]), [[0, 90, 108], [90, 90, 108], [90, 106, 108], [210, 106, 108], [210, 90, 108], [300, 90, 108]]);
  assert.deepEqual(b.piers, [{ skew: 0, up: { s: 150, widths: [1.5, 1.5], elevs: [90, 106] }, dn: { s: 150, widths: [1.5, 1.5], elevs: [90, 106] } }]);
});

test("parseFlow reads profiles, flows and per-profile boundaries", () => {
  const f = parseFlow(FLOW);
  assert.deepEqual(f.profiles, ["T=100", "T=200"]);
  assert.deepEqual(f.flows, [{ river: "Rio", reach: "Tramo", rs: "300", q: [250, 320] }]);
  assert.deepEqual(f.boundaries.map((b) => [b.profile, b.dn]), [[1, { type: "normal_depth", slope: 0.002 }], [2, { type: "known_ws", wse: 104.2 }]]);
});

test("toBridgeCase: stations from channel lengths, the chosen bridge checked and the other one modelled", () => {
  const g = parseGeometry(GEOM), f = parseFlow(FLOW);
  const { bridge: w, notes, map, profile } = toBridgeCase(g, f);
  // RS 300 → 0, RS 200 → 100, bridge 190 at 100 + 2 + 10/2, RS 180 → 120, bridge 140 at 120 + 3 + 8/2, RS 100 → 200 (channel length 80)
  assert.deepEqual(map.map((m) => [m.rs, m.station, m.kind]), [["300", 0, "xs"], ["200", 100, "xs"], ["190", 107, "bridge"], ["180", 120, "xs"], ["140", 127, "otherBridge"], ["100", 200, "xs"]]);
  assert.equal(profile, "T=100");
  const s = w.sections;
  assert.deepEqual(s[0].n, { left: 0.05, channel: 0.035, right: 0.05 });
  assert.deepEqual(s[1].ineffective, { left: { s: 20, elev: 103.5 }, right: { s: 280, elev: 103 } });
  assert.ok(s[2].bridge && s[2].pts === g.reaches[0].nodes[1].pts, "the bridge section takes the ground of the section upstream");
  assert.ok(s[3].pts.some((p) => p.s > 240 && p.s < 260 && p.z === 108), "blocked obstruction raised into the ground");
  assert.equal(s[4].otherBridge.deck.length, 6);
  assert.deepEqual(w.piers, [{ s: 150, width_m: 1.5, length_m: 10 }]);
  assert.equal(w.deck[2].low, 106);
  assert.deepEqual([w.Q, w.downstream, w.Cc, w.Ce], [{ design: 250 }, { slope: 0.002 }, 0.1, 0.3]);
  assert.equal(w.approachSection, "RS 300", "HEC-RAS section 4: the cross section before the bounding one (RS 200)");
  assert.ok(notes.some((x) => /RS 180: overbank reach lengths/.test(x)));
  assert.ok(notes.some((x) => /permanent ineffective/.test(x)));
  const t200 = toBridgeCase(g, f, { profile: "T=200", bridge: 140 });
  assert.deepEqual([t200.bridge.Q, t200.bridge.downstream], [{ design: 320 }, { wse_m: 104.2 }]);
  assert.ok(t200.bridge.sections.find((x) => x.name === "RS 140 (puente)").bridge);
  assert.ok(t200.bridge.sections.find((x) => x.name === "RS 190 (puente)").otherBridge);
  assert.throws(() => toBridgeCase(g, f, { bridge: 155 }), /no bridge at RS 155/);
});

test("toBridgeCase: more than three n values become n by station, subdivided at every change", () => {
  // RS 100 with four n values, one change inside the channel (banks at 100.0001 and 200.0001)
  const four = GEOM.replace(/(Type RM Length L Ch R = 1 ,100[^]*?)#Mann= 3 , 0 , 0\n[^\n]*\n/,
    `$1#Mann= 4 , 0 , 0\n${fw([0, 0.05, 0, 100.0001, 0.035, 0, 150, 0.03, 0], 9)}\n${fw([200.0001, 0.05, 0], 9)}\n`);
  const { bridge: w, notes } = toBridgeCase(parseGeometry(four), parseFlow(FLOW));
  assert.deepEqual(w.sections.at(-1).n, [{ s: 0, n: 0.05 }, { s: 100.0001, n: 0.035 }, { s: 150, n: 0.03 }, { s: 200.0001, n: 0.05 }]);
  assert.ok(notes.some((x) => /RS 100: n changes inside the main channel/.test(x)));
});

test("an imported model runs through the bridge op", async () => {
  const { bridge: w } = toBridgeCase(parseGeometry(GEOM), parseFlow(FLOW));
  const d = tmp();
  const c = { contract: "hidro/0.1", name: "Sintético", structure: { type: "bridge", roadCategory: "collector" }, inputs: { bridge: { ...w, bed: { D50_mm: 20 } } } };
  const out = await run("bridge", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error ?? out.errors));
  const r = out.result;
  assert.deepEqual([r.bridge.lowChord_m, r.bridge.deckTop_m], [106, 108]);
  assert.ok(Math.abs(r.bridge.opening[0][0] - 90) < 1e-6 && Math.abs(r.bridge.opening[0][1] - 210) < 1e-6, JSON.stringify(r.bridge.opening));
  assert.equal(r.cases[0].otherBridges.length, 1);
  assert.ok(r.flags.some((f) => f.code === "other_bridges") && !r.flags.some((f) => f.code === "downstream_normal_depth"));
});

// ------------------------------------------------------------------ CLI: nxh import hecras

const NXH = fileURLToPath(new URL("../cli/nxh.js", import.meta.url));
const nxh = (...args) => spawnSync(process.execPath, [NXH, ...args], { encoding: "utf8" });

test("CLI import hecras: prints a bridge case, writes it with --out, and a re-import keeps the engineer's data", () => {
  const d = tmp();
  const g = join(d, "sint.g01"), f = join(d, "sint.f01"), out = join(d, "puente.hidro.json");
  writeFileSync(g, GEOM, "latin1");
  writeFileSync(f, FLOW, "latin1");

  const p = nxh("import", "hecras", g, "--flow", f, "--json");
  assert.equal(p.status, 0, p.stderr);
  const o = JSON.parse(p.stdout);
  assert.equal(o.ok, true);
  assert.equal(o.case, null, "without --out nothing is written");
  assert.equal(o.caseData.structure.type, "bridge");
  assert.equal(o.caseData.inputs.bridge.sections.length, 6);
  assert.deepEqual([o.profile, o.caseData.inputs.bridge.Q], ["T=100", { design: 250 }]);
  assert.deepEqual(o.model.bridges, ["190", "140"]);
  assert.ok(o.todo.some((t) => /roadCategory/.test(t)) && o.todo.some((t) => /bed/.test(t)));
  assert.equal(existsSync(out), false);

  const w = nxh("import", "hecras", g, "--flow", f, "--out", out);
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /escrito: .*puente\.hidro\.json/);
  assert.equal(nxh("validate", out).status, 0);

  // the engineer completes the case; a re-import of another bridge and profile replaces only inputs.bridge
  const c = JSON.parse(readFileSync(out, "utf8"));
  c.structure.roadCategory = "collector";
  c.inputs.bridge.bed = { D50_mm: 20, D84_mm: 60 };
  c.inputs.bridge.piers[0].shape = "circular";
  c.inputs.rainfall = { idfStation: "Temuco" };
  writeFileSync(out, JSON.stringify(c));
  const r = nxh("import", "hecras", g, "--flow", f, "--bridge", "140", "--profile", "T=200", "--out", out, "--json");
  assert.equal(r.status, 0, r.stderr);
  const u = JSON.parse(r.stdout);
  assert.equal(u.updated, true);
  const c2 = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(c2.structure.roadCategory, "collector");
  assert.deepEqual(c2.inputs.rainfall, { idfStation: "Temuco" });
  assert.deepEqual(c2.inputs.bridge.bed, { D50_mm: 20, D84_mm: 60 });
  assert.deepEqual([c2.inputs.bridge.Q, c2.inputs.bridge.downstream], [{ design: 320 }, { wse_m: 104.2 }]);
  assert.ok(c2.inputs.bridge.sections.find((s) => s.name === "RS 140 (puente)").bridge);
  assert.equal(c2.inputs.bridge.piers, undefined, "the bridge at RS 140 has no piers");
});

test("CLI import hecras: a missing file or a bridge that is not in the model exits with 2 and writes nothing", () => {
  const d = tmp();
  const g = join(d, "sint.g01"), out = join(d, "x.hidro.json");
  writeFileSync(g, GEOM, "latin1");
  const a = nxh("import", "hecras", join(d, "no.g01"), "--json");
  assert.equal(a.status, 2);
  assert.match(JSON.parse(a.stdout).errors[0].message, /no existe/);
  const b = nxh("import", "hecras", g, "--bridge", "155", "--out", out, "--json");
  assert.equal(b.status, 2);
  assert.match(JSON.parse(b.stdout).errors[0].message, /no bridge at RS 155/);
  assert.equal(existsSync(out), false);
  assert.equal(nxh("import", "hecras").status, 2, "usage");
});

// ------------------------------------------------------------------ HEC-RAS results: RAS GIS export (*.RASexport.sdf)

/** A RAS GIS export of the synthetic model, as HEC-RAS 5 writes it (cross sections only, one level per profile). */
const sdfXs = (rs, levels) => `
  CROSS-SECTION:
    STREAM ID:Rio
    REACH ID:Tramo
    STATION:${rs}
    NODE NAME:
    CUT LINE:
      0.0 , 0.0
      10.0 , 10.0
    WATER ELEVATION:${levels.join(",")}
    WATER SURFACE EXTENTS:
      1.0,   2.0,   3.0,   4.0
  END:
`;
const SDF = `# RAS export file created on lu. 01ene2024 10:00
# by HEC-RAS Version 5.0.3

BEGIN HEADER:
  UNITS: METRIC
  NUMBER OF PROFILES:  2
  PROFILE NAMES:
    T=100
    T=200
  NUMBER OF REACHES:  1
  NUMBER OF CROSS-SECTIONS:  4
END HEADER:

BEGIN CROSS-SECTIONS:
${sdfXs("300", [104.1, 104.6])}${sdfXs("200", [103.9, 104.4])}${sdfXs("180", [103.7, 104.2])}${sdfXs("100", [103.3, 103.8])}
END CROSS-SECTIONS:
`;

test("parseSdf / hecrasCheckFromSdf: HEC-RAS levels by section and profile, mapped to the cases", () => {
  const s = parseSdf(SDF);
  assert.equal(s.version, "5.0.3");
  assert.deepEqual(s.profiles, ["T=100", "T=200"]);
  assert.deepEqual(s.sections.map((x) => [x.river, x.reach, x.rs, x.wse]), [["Rio", "Tramo", "300", [104.1, 104.6]], ["Rio", "Tramo", "200", [103.9, 104.4]], ["Rio", "Tramo", "180", [103.7, 104.2]], ["Rio", "Tramo", "100", [103.3, 103.8]]]);
  const h = hecrasCheckFromSdf(SDF, { profiles: { design: "T=100", verification: "T=200" }, file: "sint.RASexport.sdf" });
  assert.deepEqual(h.check.sections[0], { name: "RS 300", wse_m: { design: 104.1, verification: 104.6 } });
  assert.match(h.check.source, /sint\.RASexport\.sdf \(HEC-RAS 5\.0\.3\), perfiles diseño T=100, verificación T=200, 4 secciones/);
  const miss = hecrasCheckFromSdf(SDF, { profiles: { design: "T=500" } });
  assert.equal(miss.check, null);
  assert.ok(miss.notes.some((n) => /T=500/.test(n)));
});

test("hecrasCase with results: hecrasModel and hecrasCheck filled; the bridge op contrasts every section", async () => {
  const r = hecrasCase(GEOM, FLOW, { results: SDF, resultsFile: "sint.RASexport.sdf", source: { geometry: "sint.g01", flow: "sint.f01" } });
  const w = r.caseData.inputs.bridge;
  assert.deepEqual(w.hecrasModel, { geometry: "sint.g01", flow: "sint.f01", profile: "T=100", river: "Rio", reach: "Tramo", rs: "190" });
  assert.deepEqual(w.hecrasCheck.sections.map((x) => [x.name, x.wse_m.design]), [["RS 300", 104.1], ["RS 200", 103.9], ["RS 180", 103.7], ["RS 100", 103.3]]);
  const d = tmp();
  const c = { ...r.caseData, structure: { type: "bridge", roadCategory: "collector" } };
  c.inputs.bridge.bed = { D50_mm: 20 };
  const out = await run("bridge", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const h = out.result.cases[0].hecras;
  assert.equal(h.points.length, 4);
  assert.equal(h.ref.name, "RS 200", "without a level at the bridge the reference is the nearest section upstream");
  assert.ok(!out.result.flags.some((f) => f.code === "no_hecras_check"));
  // the same import without results: the flag says the geometry is HEC-RAS's but the levels were not contrasted
  const bare = hecrasCase(GEOM, FLOW, { source: { geometry: "sint.g01" } }).caseData;
  bare.structure.roadCategory = "collector";
  bare.inputs.bridge.bed = { D50_mm: 20 };
  const o2 = await run("bridge", writeCase(d, bare, "b.hidro.json"));
  assert.ok(o2.result.flags.some((f) => f.code === "no_hecras_check" && /sint\.g01, RS 190/.test(f.message)), JSON.stringify(o2.result.flags));
});

// ------------------------------------------------------------------ export to HEC-RAS (§4.14)
const exValley = () => {
  const sec = (st) => ({ station: st, banks: [30, 60], pts: [{ s: 0, z: 106 - 0.002 * st }, { s: 20, z: 101.5 - 0.002 * st }, { s: 30, z: 100 - 0.002 * st }, { s: 60, z: 100 - 0.002 * st }, { s: 70, z: 101.5 - 0.002 * st }, { s: 90, z: 106 - 0.002 * st }] });
  const S = [0, 100, 200, 300, 400].map(sec); S[2].bridge = true;
  S[0].lengths = { left: 140, channel: 100, right: 120 }; S[0].Cc = 0.2; S[0].Ce = 0.4;
  S[3].ineffective = { left: { s: 20, elev: 101.2 } };
  return { contract: "hidro/0.1", name: "Puente de exportación — prueba", structure: { type: "bridge", roadCategory: "collector" },
    inputs: { bridge: { sections: S, n: { left: 0.06, channel: 0.035, right: 0.06 }, lowChord_m: 104.5, deckTop_m: 105.6, deckWidth_m: 8,
      piers: [{ s: 45, width_m: 1.2, length_m: 8, shape: "circular" }], bed: { D50_mm: 25 }, Q: { design: 180, verification: 240 }, downstream: { slope: 0.002 },
      profiles: [{ name: "Crecida 2023", Q: 120 }, { name: "Q, medio = anual", Q: 30 }] } } };
};

test("export_hecras: the case as a HEC-RAS project that reads back and gives the same water levels", async () => {
  const d = tmp();
  const p = writeCase(d, exValley(), "ex.hidro.json");
  const out = await run("export_hecras", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const h = out.result.hecras;
  assert.deepEqual(h.files.map((f) => f.split(".").pop()), ["prj", "g01", "f01", "p01"]);
  // our bridge section has its own ground: it is written at both faces of the deck, the bridge between them
  assert.deepEqual(h.nodes.map((n) => `${n.rs}:${n.kind}${n.face ? `/${n.face}` : ""}`), ["400:xs", "300:xs", "205:xs/up", "200:bridge", "195:xs/down", "100:xs", "0:xs"]);
  assert.deepEqual(h.profiles, [{ name: "Diseno T 100", Q: 180 }, { name: "Verif T 150", Q: 240 }, { name: "Crecida 2023", Q: 120 }, { name: "Q medio anual", Q: 30 }]);
  for (const code of ["bridge_faces_copied", "pier_shape_not_exported", "no_gis", "regime_subcritical"]) assert.ok(out.result.flags.some((f) => f.code === code), code);
  const dir = join(d, ".nxh", "runs", out.runId);
  const g = readFileSync(join(dir, h.files[1]), "latin1"), f = readFileSync(join(dir, h.files[2]), "latin1");
  assert.ok(!/[^\x00-\x7f]/.test(g) && g.includes("\r\n"), "plain ASCII with CRLF, as HEC-RAS writes it");
  assert.match(g, /Type RM Length L Ch R = 1 ,400 {5},140,100,120/);
  assert.match(g, /Exp\/Cntr=0\.4,0\.2/);
  assert.match(g, /Type RM Length L Ch R = 3 ,200 {5},,,/);
  assert.match(g, /#XS Ineff= 1 ,-1 /);
  assert.match(readFileSync(join(dir, h.files[3]), "latin1"), /Subcritical Flow/);
  assert.match(f, /Dn Slope=0\.002/);
  const geom = parseGeometry(g);
  const br = geom.reaches[0].nodes.find((n) => n.type === "bridge");
  assert.equal(br.deck.width, 8);
  assert.deepEqual(br.piers.map((x) => [x.up.s, x.up.widths[0]]), [[45, 1.2]]);
  assert.deepEqual(parseFlow(f).flows[0].q, [180, 240, 120, 30]);

  // back through the importer: the lengths, the coefficients and the other profiles come along, and the levels agree
  const back = hecrasCase(g, f, { caseTag: "hidro/0.1" });
  const b = back.caseData.inputs.bridge;
  assert.deepEqual(b.sections[0].lengths, { left: 140, channel: 100, right: 120 });
  assert.deepEqual([b.sections[0].Cc, b.sections[0].Ce, b.Cc, b.Ce], [0.2, 0.4, 0.1, 0.3]);
  assert.deepEqual(b.profiles, [{ name: "Verif T 150", Q: 240 }, { name: "Crecida 2023", Q: 120 }, { name: "Q medio anual", Q: 30 }]);
  assert.equal(b.deckWidth_m, 8);
  const c2 = { ...back.caseData, structure: { type: "bridge", roadCategory: "collector" } };
  c2.inputs.bridge = { ...b, bed: { D50_mm: 25 } };
  const a1 = await run("bridge", p), a2 = await run("bridge", writeCase(d, c2, "back.hidro.json"));
  assert.equal(a2.ok, true, JSON.stringify(a2.error));
  const up = (r) => r.result.cases[0].profile[0].wse, dn = (r) => r.result.cases[0].profile.at(-1).wse;
  assert.ok(Math.abs(up(a1) - up(a2)) < 0.03 && Math.abs(dn(a1) - dn(a2)) < 0.005, `${up(a1)} vs ${up(a2)}; ${dn(a1)} vs ${dn(a2)}`);
  assert.ok(Math.abs(a1.result.profiles[0].wse - a2.result.profiles[1].wse) < 0.03);
});

test("export_hecras: a model imported from HEC-RAS goes back with its own river stations; only bridges are exported; CLI --out", async () => {
  const d = tmp();
  const src = exValley();
  const first = await run("export_hecras", writeCase(d, src, "a.hidro.json"));
  const dir = join(d, ".nxh", "runs", first.runId), fl = first.result.hecras.files;
  const back = hecrasCase(readFileSync(join(dir, fl[1]), "latin1"), readFileSync(join(dir, fl[2]), "latin1"), { caseTag: "hidro/0.1" });
  const c = { ...back.caseData, structure: { type: "bridge", roadCategory: "collector" } };
  c.inputs.bridge = { ...c.inputs.bridge, bed: { D50_mm: 25 } };
  const p2 = writeCase(d, c, "b.hidro.json");
  const again = await run("export_hecras", p2);
  assert.equal(again.ok, true, JSON.stringify(again.error));
  // the bridge section copies the one upstream: no faces are added, and the river stations are the model's
  assert.deepEqual(again.result.hecras.nodes.map((n) => `${n.rs}:${n.kind}`), ["400:xs", "300:xs", "205:xs", "200:bridge", "195:xs", "100:xs", "0:xs"]);
  assert.ok(!again.result.flags.some((f) => f.code === "bridge_faces_copied"));
  const outDir = join(d, "ras");
  const r = nxh("export", "hecras", p2, "--out", outDir, "--json");
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.project.endsWith(".prj") && j.files.length === 4 && j.files.every((x) => existsSync(x)) && j.folder === outDir);
  const cul = await run("export_hecras", writeCase(d, { contract: "hidro/0.1", name: "A", structure: { type: "culvert", roadCategory: "collector" }, inputs: {} }, "c.hidro.json"));
  assert.equal(cul.ok, false);
  assert.match(JSON.stringify(cul.error), /bridge cases/);
});
