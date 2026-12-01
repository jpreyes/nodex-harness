#!/usr/bin/env node
// Contrast of our culvert hydraulics (engine/src/hydraulics/culvert.js) with HEC-RAS 6.6 over a
// matrix of culverts: every inlet code (1–10), several flows from low to above design (so both
// controls appear), with a tailwater channel and with free outfall. Windows only: HEC-RAS is driven
// through its COM controller by scripts/hecras-run.ps1.
//
// usage: node scripts/hecras-culvert-compare.mjs <workDir> [--md <table.md>] [--json <rows.json>] [--only <id-substring>]
//
// Compared, per flow: headwater (energy) above the inlet invert by inlet control (HEC-RAS
// "E.G. IC"), by outlet control ("E.G. OC") and the governing one; the governing control; the
// outlet velocity ("Culv Vel DS"). Our engine gets HEC-RAS's tailwater (W.S. at the XS at the
// outlet, over the outlet invert; 0 when it is under the invert) so that only the culvert
// methods are contrasted; our own tailwater (normal depth, koi-flow Manning) is listed beside it.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeProject, HECRAS_CHART } from "./hecras-culvert.mjs";
import { culvertFlow } from "../engine/src/hydraulics/culvert.js";
import { importKoi } from "../engine/src/koi.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const mdOut = opt("--md"), jsonOut = opt("--json"), only = opt("--only");
const work = resolve(args[0] ?? "hecras-work");
mkdirSync(work, { recursive: true });

const rect = (b, h = 3) => [{ s: 0, z: h }, { s: 0, z: 0 }, { s: b, z: 0 }, { s: b, z: h }];
const twMild = { section: rect(3), n: 0.035, slope: 0.005 };       // the example's outlet channel
const twFlat = { section: rect(3), n: 0.035, slope: 0.001 };       // drowns the outlet at high flows
const qBox = (B, D, ks) => ks.map((k) => +(k * B * D ** 1.5).toFixed(3));   // F = Q/(B·D^1.5)
const qPipe = (D, ks) => ks.map((k) => +(k * D ** 2.5).toFixed(3));         // F = Q/D^2.5
const FB = [0.3, 0.6, 1.0, 1.5, 2.0, 2.6, 3.2], FP = [0.3, 0.6, 1.0, 1.5, 2.0, 2.6, 3.2];

const box = (code, Ke, extra = {}) => ({ shape: "box", code, D: 1.5, B: 2, L: 18, S: 0.02, n: 0.012, Ke, flows: qBox(2, 1.5, FB), ...extra });
const pipe = (code, n, Ke, extra = {}) => ({ shape: "circular", code, D: 1.2, L: 30, S: 0.01, n, Ke, flows: qPipe(1.2, FP), ...extra });
const MATRIX = [];
// Ke of HDS-5 Table C.2 (MC-V3 Tabla 3.703.304.A) for each entrance
for (const [code, Ke] of [[7, 0.4], [8, 0.5], [9, 0.7], [10, 0.2]]) {
  MATRIX.push({ id: `box-c${code}-tw`, ...box(code, Ke, { tailwater: twMild }) });
  MATRIX.push({ id: `box-c${code}-free`, ...box(code, Ke) });
}
for (const [code, n, Ke] of [[1, 0.012, 0.5], [2, 0.012, 0.2], [3, 0.012, 0.2], [4, 0.024, 0.5], [5, 0.024, 0.7], [6, 0.024, 0.9]]) {
  MATRIX.push({ id: `pipe-c${code}-tw`, ...pipe(code, n, Ke, { tailwater: twMild }) });
  MATRIX.push({ id: `pipe-c${code}-free`, ...pipe(code, n, Ke) });
}
// outlet control: long, flat, rough barrels with a high tailwater
MATRIX.push({ id: "box-c7-long-flat-tw", ...box(7, 0.4, { L: 60, S: 0.002, tailwater: twFlat }) });
MATRIX.push({ id: "pipe-c4-long-flat-tw", ...pipe(4, 0.024, 0.5, { L: 60, S: 0.002, tailwater: twFlat }) });
MATRIX.push({ id: "pipe-c1-long-flat-free", ...pipe(1, 0.012, 0.5, { L: 60, S: 0.002 }) });
// slope correction of the inlet-control equations: steep mitered and headwall CMP
MATRIX.push({ id: "pipe-c5-steep-free", ...pipe(5, 0.024, 0.7, { S: 0.05 }) });
MATRIX.push({ id: "pipe-c4-steep-free", ...pipe(4, 0.024, 0.5, { S: 0.05 }) });
// two barrels
MATRIX.push({ id: "box-c8-2barrels-tw", ...box(8, 0.5, { barrels: 2, flows: qBox(2, 1.5, FB).map((q) => 2 * q), tailwater: { ...twMild, section: rect(6) } }) });

const VARS = { 77: "egUS", 78: "egIC", 79: "egOC", 81: "vDS", 80: "ynCulv", 83: "hf", 84: "hEntr", 85: "hExit", 86: "fullLen", 87: "ycCulv", 93: "wsOut", 92: "wsIn", 94: "qWeir", 73: "qCulv" };

function runRas(dir, prj, layout) {
  const out = join(dir, "out.json");
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(HERE, "hecras-run.ps1"),
    "-Project", prj, "-Out", out, "-River", layout.river, "-Reach", layout.reach,
    "-Nodes", `${layout.rsInlet},${layout.rsCulvert},${layout.rsOutlet}`, "-Vars", [2, 3, 23, ...Object.keys(VARS)].join(","), "-UpDn", "0"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 300000 });
  return JSON.parse(readFileSync(out, "utf8"));
}

const BIG = 1e30, val = (x) => (x == null || Math.abs(x) > BIG ? null : x);
const { nivelNormal } = await importKoi("js/koi/hidraulica/manning.js");
const rows = [];
for (const spec of MATRIX) {
  if (only && !spec.id.includes(only)) continue;
  const dir = join(work, spec.id);
  const { prj, layout } = writeProject(dir, { ...spec, title: spec.id });
  const ras = runRas(dir, prj, layout);
  if (!ras.computed) throw new Error(`${spec.id}: HEC-RAS did not compute: ${ras.messages.join(" | ")}`);
  const cul = ras.nodes[layout.rsCulvert].updn0, xo = ras.nodes[layout.rsOutlet].updn0, xi = ras.nodes[layout.rsInlet].updn0;
  spec.flows.forEach((Q, p) => {
    const g = (k) => val(cul[k][p]);
    const twRas = val(xo["2"][p]) - layout.zOutlet;
    const TW = Math.max(0, twRas);
    const our = culvertFlow({ shape: spec.shape, code: spec.code, D: spec.D, B: spec.B, barrels: spec.barrels, L: spec.L, S: spec.S, n: spec.n, Ke: spec.Ke, TW }, Q);
    const twOur = spec.tailwater ? nivelNormal(spec.tailwater.section, { Q, n: spec.tailwater.n, J: spec.tailwater.slope }).profMax : 0;
    const icR = g(78) != null ? g(78) - layout.zInlet : null, ocR = g(79) != null ? g(79) - layout.zInlet : null;
    const heR = Math.max(icR ?? -Infinity, ocR ?? -Infinity);
    rows.push({
      id: spec.id, shape: spec.shape, code: spec.code, chart: `${layout.chart}/${layout.scale}`, D: spec.D, B: spec.B ?? null, barrels: spec.barrels ?? 1,
      L: spec.L, S: spec.S, n: spec.n, Ke: spec.Ke, Q, F: spec.shape === "box" ? Q / (spec.barrels ?? 1) / (spec.B * spec.D ** 1.5) : Q / (spec.barrels ?? 1) / spec.D ** 2.5,
      twRas, twOur, freeOutfall: layout.freeOutfall,
      ras: { ic: icR, oc: ocR, he: heR, control: icR >= (ocR ?? -Infinity) ? "inlet" : "outlet", v: g(81), egUS: g(77) - layout.zInlet, qWeir: g(94), fullLen: g(86), yc: g(87), yn: g(80), wsOut: g(93) != null ? g(93) - layout.zOutlet : null, hExit: g(85), hEntr: g(84), hf: g(83), egApproach: val(xi["3"][p]) - layout.zInlet },
      our: { ic: our.HeInlet, oc: our.HeOutlet, ocApprox: our.HeOutletApprox, ocMethod: our.outletMethod, he: our.He, control: our.control, v: our.Vout, yOut: our.yOut, hc: our.hc, hn: our.hn, inRange: our.inletInRange },
    });
  });
  process.stderr.write(`${spec.id}: ${spec.flows.length} flows\n`);
}

const pct = (a, b) => (a == null || b == null ? null : (100 * (a - b)) / b);
const f = (x, d = 3) => (x == null || !Number.isFinite(x) ? "—" : x.toFixed(d));
const fp = (x) => (x == null || !Number.isFinite(x) ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(1)}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));

// summary by configuration
const groups = new Map();
for (const r of rows) { if (!groups.has(r.id)) groups.set(r.id, []); groups.get(r.id).push(r); }
const L = [];
L.push(`| Caso | Código → carta/escala | Ke | n | Q (m³/s) | max \\|ΔHe\\| % | media \\|ΔHe\\| % | max \\|ΔHe_ic\\| % | control igual | max \\|ΔV\\| % |`, `|---|---|---|---|---|---|---|---|---|---|`);
for (const [id, rs] of groups) {
  const dh = rs.map((r) => Math.abs(pct(r.our.he, r.ras.he))), dic = rs.filter((r) => r.ras.ic != null).map((r) => Math.abs(pct(r.our.ic, r.ras.ic)));
  const dv = rs.filter((r) => r.ras.v != null).map((r) => Math.abs(pct(r.our.v, r.ras.v)));
  const agree = rs.filter((r) => r.our.control === r.ras.control).length;
  L.push(`| ${id} | ${rs[0].code} → ${rs[0].chart} | ${rs[0].Ke} | ${rs[0].n} | ${f(Math.min(...rs.map((r) => r.Q)), 2)}–${f(Math.max(...rs.map((r) => r.Q)), 2)} | ${f(Math.max(...dh), 1)} | ${f(dh.reduce((a, b) => a + b, 0) / dh.length, 1)} | ${f(Math.max(...dic), 1)} | ${agree}/${rs.length} | ${f(Math.max(...dv), 1)} |`);
}
L.push("", `| Caso | Q | F | TW RAS | TW nxh | He_ic RAS | He_ic nxh | Δ% | He_oc RAS | He_oc nxh (método) | Δ% | He_oc MC aprox. | He RAS | He nxh | Δ% | control RAS / nxh | V RAS | V nxh | Δ% |`, `|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`);
for (const r of rows) {
  L.push(`| ${r.id} | ${f(r.Q, 2)} | ${f(r.F, 2)} | ${f(r.twRas, 2)} | ${f(r.twOur, 2)} | ${f(r.ras.ic)} | ${f(r.our.ic)} | ${fp(pct(r.our.ic, r.ras.ic))} | ${f(r.ras.oc)} | ${f(r.our.oc)} (${r.our.ocMethod}) | ${fp(pct(r.our.oc, r.ras.oc))} | ${f(r.our.ocApprox)} | ${f(r.ras.he)} | ${f(r.our.he)} | ${fp(pct(r.our.he, r.ras.he))} | ${r.ras.control} / ${r.our.control}${r.ras.control === r.our.control ? "" : " **≠**"} | ${f(r.ras.v, 2)} | ${f(r.our.v, 2)} | ${fp(pct(r.our.v, r.ras.v))} |`);
}
const md = L.join("\n");
if (mdOut) writeFileSync(mdOut, md + "\n"); else console.log(md);
