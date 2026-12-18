#!/usr/bin/env node
// nxh — command runner for the hydraulic engine (HIDRO-CONTRACT §1).
// With --json the only stdout is one JSON object; diagnostics go to stderr.

import { resolve, join, dirname } from "node:path";
import { capabilities, validate, run, runs, show, query, flood, floodGeoJson, defaultStore } from "../engine/src/index.js";
import { startMapServer, openBrowser } from "./map/server.js";
import { adoptRun, newCase, caseStatus, setCaseField } from "./case.js";
import { readFileSync, writeFileSync } from "node:fs";
import { setProgressSink } from "../engine/src/progress.js";
import { importHecras, exportHecras, reachApply } from "./case-io.js";
import { streams as streamsCmd, printStreams } from "./streams.js";

const USAGE = `usage: nxh <command> [--json]

commands:
  capabilities                       ops, contract version and the pinned externals
  validate <case.hidro.json>         check a case against the contract; runs nothing
  run <op> <case.hidro.json> [--store <dir>] [--progress]
                                     run one op and record it (manifest + hashes);
                                     default store: <case folder>/.nxh/runs. --progress writes
                                     one JSON line per step on stderr ({"progress": {op, stage,
                                     message, t_s}}): DEM download, window, routing, CAD…
  runs list [--store <dir> | --case <case> [--all]]   with --case: that case's runs only
  runs show <runId> [--store <dir> | --case <case>]
  query <runId> <valueId> [--store <dir> | --case <case>]
                                     read one cited value from a stored run, no re-run
  flood <runId> [--store <dir> | --case <case>] [--out <file.geojson>]
                                     flood extent of a bridge run on the map: each section's level
                                     against its ground, joined between sections (1D interpolation,
                                     not a 2D model). --out writes it as GeoJSON (WGS84)
  import hecras <geometry.gNN> [--flow <f.fNN>] [--bridge <river station>] [--profile <name>] [--results <model.RASexport.sdf>]
                [--river <name>] [--reach <name>] [--out <case.hidro.json>]
                                     inputs.bridge from a HEC-RAS text model; with --out writes the
                                     case (an existing one keeps everything but inputs.bridge),
                                     without it prints the case. With --to-reach [--crs <EPSG>] the
                                     sections go to inputs.reach (on the model's GIS cut lines, or on
                                     the case's drawn axis by station) and the bridge reads them
                                     (inputs.bridge.fromReach)
  export hecras <case.hidro.json> [--out <folder>]
                                     the bridge and its reach as a HEC-RAS steady-flow project in text
                                     (.prj, .g01, .f01, .p01) with every flow profile; a recorded run.
                                     --out copies the project to a folder to open it in HEC-RAS
  reach apply <profilesRunId> --case <case.hidro.json>
                                     write the ground points of a profiles run (DEM or survey) into
                                     inputs.reach.sections, with the run as their provenance
  adopt <op> <runId> --case <case.hidro.json> --justification "<text>" [--dry-run]
                                     adopted.<op> = { runId, justification } (watershed, streamflow,
                                     design_flow, culvert, bridge, terrain); the run must be intact and
                                     ok. --dry-run writes nothing and returns the proposed case text
  case new <case.hidro.json> --name <name> --type <culvert|bridge|…> [--road primary|collector]
           [--lon <deg> --lat <deg> [--label <text>]]
                                     a minimal valid case; never overwrites
  case set <case.hidro.json> <field.path> (--value '<json>' | --file <json> | --unset) [--dry-run]
                                     set or remove one field (name, structure.*, site, inputs.<op>…),
                                     validated; --dry-run writes nothing and returns the case text
  case status <case.hidro.json>      the adopted chain: each stage's run, state (ok, verify, stale,
                                     broken…), key values, chain issues and the latest memoria
  streams <case.hidro.json> [--run <runId> | --all] [--force]
                                     D8 network of older watershed runs that have none, for the run's
                                     own DEM window, kept in .nxh/derived/streams (outside the run and
                                     its hashes); nxh map shows it and pins the outlet on it
  map <case.hidro.json> [--port <n>] [--no-open]
                                     local viewer (127.0.0.1) of the case's watershed runs: the DEM's
                                     D8 streams, basin and outlet over satellite imagery; pin the outlet
                                     on a DEM stream (re-runs watershed) and adopt a run with a
                                     justification; lay out a reach (axis, sections from the DEM, a
                                     survey, KML/KMZ/shapefile, HEC-RAS or a CAD plan's surface), a
                                     bridge or a culvert, run it and adopt it; build the channel surface
                                     from a DWG/DXF plan (Terreno). Writes only the case and its .nxh folder`;

/** @param {string[]} argv */
function parse(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "-h" || a === "--help" || a === "--no-open" || a === "--to-reach" || a === "--dry-run" || a === "--all" || a === "--force" || a === "--unset" || a === "--progress") flags[a.replace(/^-+/, "")] = true;
    else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
    else pos.push(a);
  }
  return { pos, flags };
}

const fmt = (x) => (typeof x === "number" ? (Math.abs(x) >= 1000 || (x !== 0 && Math.abs(x) < 1e-3) ? x.toExponential(3) : x.toFixed(3)) : String(x));

function human(cmd, out) {
  if (!out.ok) {
    if (out.errors) for (const e of out.errors) console.error(`✗ ${e.path ? e.path + ": " : ""}${e.message}`);
    if (out.error) console.error(`✗ ${out.error.message}`);
    if (out.runId) console.error(`run ${out.runId} (failed) — ${out.manifestPath}`);
    return;
  }
  switch (cmd) {
    case "capabilities": {
      const k = out.externals.koiFlow;
      console.log(`nxh ${out.engine.version} · contract ${out.contract} ${out.contractVersion} · case ${out.caseTag}`);
      for (const op of out.ops) console.log(`  ${op.name.padEnd(16)} ${op.summary}`);
      console.log(`koi-flow: ${k.present ? (k.commit ?? "?").slice(0, 7) : "missing"}${k.matchesPin ? " (pinned)" : ` — pinned ${k.pinned.slice(0, 7)}`}`);
      const py = out.externals.python;
      console.log(py.present
        ? `python: ${py.version} · ${Object.entries(py.packages).map(([n, v]) => `${n} ${v ?? "missing"}`).join(" · ")}`
        : `python: unavailable — ${py.error}\n  ${py.hint}`);
      break;
    }
    case "validate":
      for (const w of out.warnings) console.log(`⚠ ${w.path}: ${w.message}`);
      console.log(`✓ ${out.case} — valid`);
      break;
    case "run":
      for (const v of out.result.values) console.log(`  ${v.label.padEnd(36)} ${fmt(v.value).padStart(10)} ${v.unit}`);
      if (out.result.outlet?.candidates?.length > 1) {
        console.log("cauces candidatos del snap:");
        for (const c of out.result.outlet.candidates) console.log(`  ${c.selected ? "→" : " "} [${c.index}] ${fmt(c.area_km2)} km2 a ${c.distance_m} m`);
      }
      if (out.result.tables?.idf) {
        const t = out.result.tables.idf;
        console.log(`IDF ${t.station} (${t.unit}):  ${"t".padStart(7)} ${t.T.map((T) => `T=${T}`.padStart(9)).join("")}`);
        for (const r of t.rows) console.log(`${" ".repeat(24)}${(r.t_min < 60 ? `${r.t_min} min` : `${r.t_min / 60} h`).padStart(7)} ${t.T.map((T) => r.i[T].toFixed(2).padStart(9)).join("")}`);
      }
      if (out.result.checks?.length) {
        console.log("verificaciones:");
        for (const c of out.result.checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.label.padEnd(52)} ${fmt(c.value).padStart(8)} ${{ "<=": "≤", ">=": "≥", ">": ">", "<": "<" }[c.cmp ?? "<="]} ${c.limit} ${c.unit}${c.ok ? "" : "  NO CUMPLE"}   [${c.source}]`);
      }
      for (const w of out.result.warnings ?? []) console.log(`⚠ ${w}`);
      if (out.result.compliant != null) console.log(`cumple: ${out.result.compliant ? "sí" : "no"}`);
      if (out.result.quality) console.log(`calidad: ${out.result.quality}`);
      for (const f of out.result.files ?? []) console.log(`archivo: ${out.manifestPath ? join(dirname(out.manifestPath), f.file) : f.file} (${f.role})`);
      console.log(`run ${out.runId} — ${out.manifestPath}`);
      break;
    case "runs list":
      if (!out.runs.length) console.log(`no runs in ${out.store}`);
      for (const r of out.runs) console.log(`${r.runId}  ${r.op.padEnd(16)} ${r.status.padEnd(7)} ${r.case ?? ""}`);
      if (out.otherCases) console.log(`(${out.otherCases} corridas de otros casos de la carpeta: --all las lista)`);
      break;
    case "runs show":
      console.log(JSON.stringify(out, null, 2));
      break;
    case "import hecras": {
      if (!out.case) { console.log(JSON.stringify(out.caseData, null, 2)); break; }
      const b = out.caseData.inputs.bridge, m = out.model, rs = out.map.find((x) => x.kind === "bridge")?.rs;
      const others = m.bridges.filter((x) => x !== rs);
      console.log(`${out.updated ? "actualizado" : "escrito"}: ${out.case}`);
      console.log(`  modelo ${m.title ?? "?"} · ${m.river}/${m.reach} · ${(b.sections ?? out.caseData.inputs.reach?.sections ?? []).length} secciones${b.fromReach ? ` en inputs.reach (puente: ${b.fromReach.bridgeSection})` : ""} · puente RS ${rs}${others.length ? ` (otros puentes: ${others.join(", ")})` : ""}`);
      if (out.profile) console.log(`  perfil ${out.profile}: Q = ${b.Q?.design ?? "?"} m3/s${b.downstream ? ` · borde aguas abajo ${JSON.stringify(b.downstream)}` : ""}`);
      for (const n of out.notes) console.log(`⚠ ${n}`);
      for (const t of out.todo) console.log(`· falta ${t}`);
      break;
    }
    case "export hecras": {
      const h = out.result.hecras;
      console.log(`${out.runId} · proyecto HEC-RAS: ${out.project}`);
      console.log(`  ${h.river}/${h.reach} · ${h.nodes.filter((n) => n.kind === "xs").length} secciones, ${h.nodes.filter((n) => n.kind !== "xs").length} puente(s)${h.crs ? ` · ${h.crs}` : ""}`);
      for (const p of h.profiles) console.log(`  perfil ${p.name.padEnd(16)} Q ${fmt(p.Q)} m³/s`);
      for (const f of out.result.flags) console.log(`⚠ ${f.message}`);
      break;
    }
    case "reach apply":
      console.log(`${out.case}: ${out.applied.length} sección(es) con los puntos de ${out.runId} (${out.applied.join(", ")})`);
      for (const x of out.skipped) console.log(`⚠ ${x.id}: ${x.why}`);
      break;
    case "adopt":
      console.log(`${out.dryRun ? "(sin escribir) " : ""}adopted.${out.op} = ${out.adopted.runId}${out.previous ? ` (antes ${out.previous.runId})` : ""} — ${out.case}`);
      for (const w of out.warnings ?? []) console.log(`⚠ ${w}`);
      break;
    case "case new":
      console.log(`escrito: ${out.case}`);
      break;
    case "case set":
      console.log(`${out.dryRun ? "(sin escribir) " : ""}${out.path}${out.unset ? " eliminado" : ` = ${JSON.stringify(out.value)}`}${out.changed ? "" : " (sin cambios)"} — ${out.case}`);
      break;
    case "case status":
      console.log(`${out.name ?? "?"} · ${out.structure?.type ?? "?"} · contrato ${out.contractVersion}`);
      for (const s of [...out.stages, ...out.aux.filter((a) => a.adopted || a.latest)]) {
        console.log(`  ${s.label.padEnd(26)} ${s.state.padEnd(9)} ${s.adopted?.runId ?? (s.latest ? `(última ${s.latest.runId})` : "—")}`);
        for (const v of s.values) console.log(`      ${v.label.padEnd(34)} ${fmt(v.value).padStart(10)} ${v.unit}`);
        for (const i of s.issues) console.log(`      ⚠ ${i}`);
      }
      if (out.report) console.log(`  memoria: ${out.report.runId}${out.report.draft ? " (BORRADOR)" : ""} ${out.report.file ?? ""}`);
      break;
    case "flood":
      console.log(`${out.runId} · ${out.method}`);
      for (const c of out.cases) {
        console.log(`  ${c.kind === "extra" ? c.name : `${c.kind === "design" ? "diseño" : "verificación"} T=${c.T ?? "?"}`} · Q ${fmt(c.Q)} m³/s · superficie ${c.area_m2 != null ? `${c.area_m2} m²` : "—"}`);
        for (const s of c.sections) console.log(`      ${String(s.name).padEnd(12)} est. ${fmt(s.station).padStart(8)}  nivel ${fmt(s.wse).padStart(8)} m  prof. ${fmt(s.depth).padStart(6)} m  ancho ${fmt(s.topWidth).padStart(7)} m  V ${s.V != null ? fmt(s.V) : "—"} m/s${s.open.left || s.open.right ? "  ⚠ sección corta" : ""}`);
      }
      for (const n of out.notes) console.log(`⚠ ${n.message}`);
      if (out.file) console.log(`archivo: ${out.file}`);
      break;
    case "query": {
      const v = out.value;
      console.log(`${out.runId} · ${v.label}: ${fmt(v.value)} ${v.unit}  [${v.method} — ${v.source}]${out.intact ? "" : "  ⚠ hash mismatch"}`);
      break;
    }
  }
}

async function main() {
  const { pos, flags } = parse(process.argv.slice(2));
  const [cmd, ...rest] = pos;
  if (!cmd || flags.help || flags.h) { console.log(USAGE); return 0; }
  if (flags.progress) setProgressSink((ev) => process.stderr.write(JSON.stringify({ progress: ev }) + "\n"));
  const storeOf = () => (flags.store ? resolve(flags.store) : flags.case ? defaultStore(flags.case) : resolve(".nxh", "runs"));

  let key = cmd, out;
  switch (cmd) {
    case "capabilities": out = capabilities(); break;
    case "validate": out = validate(rest[0]); break;
    case "run":
      if (rest.length < 2) { console.error(USAGE); return 2; }
      out = await run(rest[0], rest[1], { store: flags.store ? resolve(flags.store) : undefined });
      break;
    case "runs":
      key = `runs ${rest[0]}`;
      if (rest[0] === "list") out = runs(storeOf(), { casePath: flags.case && !flags.all ? resolve(flags.case) : undefined });
      else if (rest[0] === "show" && rest[1]) out = show(storeOf(), rest[1]);
      else { console.error(USAGE); return 2; }
      break;
    case "query":
      if (rest.length < 2) { console.error(USAGE); return 2; }
      out = query(storeOf(), rest[0], rest[1]);
      break;
    case "flood":
      if (!rest[0]) { console.error(USAGE); return 2; }
      out = flood(storeOf(), rest[0]);
      if (out.ok && flags.out) {
        const file = resolve(flags.out);
        writeFileSync(file, JSON.stringify(floodGeoJson(out, { runId: out.runId })) + "\n");
        out.file = file;
      }
      break;
    case "map": {
      if (!rest[0]) { console.error(USAGE); return 2; }
      const port = flags.port != null ? Number(flags.port) : 8765;
      if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("--port: an integer 0 to 65535"); return 2; }
      const casePath = resolve(rest[0]);
      const v = validate(casePath);
      if (!v.ok) { human("validate", v); return 2; }
      const srv = await startMapServer({ casePath, port, log: (m) => console.error(m) });
      console.log(`nxh map: ${srv.url}  (caso ${casePath}; Ctrl+C para cerrar)`);
      if (!flags["no-open"]) openBrowser(srv.url);
      return new Promise((done) => {
        const stop = () => srv.close().then(() => done(0));
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    }
    case "reach": {
      if (rest[0] !== "apply" || !rest[1] || !flags.case) { console.error(USAGE); return 2; }
      key = "reach apply";
      out = reachApply(rest[1], flags.case);
      break;
    }
    case "adopt":
      if (rest.length < 2) { console.error(USAGE); return 2; }
      out = adoptRun({ casePath: flags.case, op: rest[0], runId: rest[1], justification: flags.justification, dryRun: !!flags["dry-run"] });
      break;
    case "case":
      key = `case ${rest[0]}`;
      if (rest[0] === "status" && rest[1]) out = caseStatus(rest[1]);
      else if (rest[0] === "set" && rest[1] && rest[2]) {
        let value;
        try {
          if (flags.file != null) value = JSON.parse(readFileSync(resolve(flags.file), "utf8").replace(/^\uFEFF/, ""));
          else if (flags.value != null) value = JSON.parse(flags.value);
        } catch (e) { out = { ok: false, exitCode: 2, errors: [{ path: "value", message: `not JSON: ${e.message}` }] }; break; }
        out = setCaseField({ casePath: rest[1], path: rest[2], value, unset: !!flags.unset, dryRun: !!flags["dry-run"] });
      } else if (rest[0] === "new" && rest[1]) {
        const num = (x) => (x == null ? undefined : Number(x));
        out = newCase({ casePath: rest[1], name: flags.name, type: flags.type, roadCategory: flags.road, lon: num(flags.lon), lat: num(flags.lat), label: flags.label });
      } else { console.error(USAGE); return 2; }
      break;
    case "streams": {
      if (!rest[0]) { console.error(USAGE); return 2; }
      const o = await streamsCmd(rest, flags);
      if (flags.json) { const { exitCode, ...b } = o; process.stdout.write(JSON.stringify(b, null, 2) + "\n"); } else printStreams(o);
      return o.exitCode ?? (o.ok ? 0 : 1);
    }
    case "export":
      if (rest[0] !== "hecras" || !rest[1]) { console.error(USAGE); return 2; }
      key = "export hecras";
      out = await exportHecras(rest[1], flags);
      break;
    case "import":
      if (rest[0] !== "hecras" || !rest[1]) { console.error(USAGE); return 2; }
      key = "import hecras";
      out = importHecras(rest[1], flags);
      break;
    default:
      console.error(`unknown command: ${cmd}\n\n${USAGE}`);
      return 2;
  }

  const code = out.exitCode ?? (out.ok ? 0 : cmd === "validate" ? 2 : 1);
  if (flags.json) {
    const { exitCode, ...body } = out;
    process.stdout.write(JSON.stringify(body, null, 2) + "\n");
  } else human(key, out);
  return code;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
