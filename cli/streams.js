#!/usr/bin/env node
// `nxh streams <case.hidro.json> [--run <runId> | --all] [--force] [--json]` — the D8 network of watershed
// runs that have none (made before streams.geojson existed, HIDRO-CONTRACT §4.1). The run is not touched:
// the network is computed again for its DEM window (checked by sha256) and kept as a derived file in
// <case folder>/.nxh/derived/streams/<runId>.geojson, which nxh map shows so the outlet can be pinned on it
// (pinning makes a new run). Default run: the adopted one, else the newest successful one.
// Standalone: node cli/streams.js …; from nxh.js: streamsCommand(rest, flags).

import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultStore } from "../engine/src/index.js";
import { listCaseRuns, RUN_ID_RE } from "../engine/src/run-store.js";
import { streamsForRun } from "../engine/src/ops/watershed.js";

export const STREAMS_USAGE = `nxh streams <case.hidro.json> [--run <runId> | --all] [--force] [--store <dir>] [--json]
    D8 network of watershed runs that have none (older runs): computed for the run's own DEM window and
    kept in .nxh/derived/streams/<runId>.geojson, outside the run and its hashes; nxh map shows it and
    lets you pin the outlet on it (a new run). Default: the adopted run, else the newest successful one`;

/**
 * @param {string[]} pos positional arguments after "streams" @param {Record<string, any>} flags
 * @returns {Promise<{ ok: boolean, exitCode?: number, results?: any[], errors?: any[] }>}
 */
export async function streams(pos, flags) {
  const casePath = pos[0] ? resolve(pos[0]) : null;
  if (!casePath) return { ok: false, exitCode: 2, errors: [{ path: "case", message: STREAMS_USAGE }] };
  let data;
  try { data = JSON.parse(readFileSync(casePath, "utf8").replace(/^﻿/, "")); } catch (e) { return { ok: false, exitCode: 2, errors: [{ path: "case", message: e.message }] }; }
  const store = flags.store ? resolve(flags.store) : defaultStore(casePath);
  const ws = listCaseRuns(store, casePath).filter((m) => m.op === "watershed" && m.status === "ok");
  let ids;
  if (flags.all) ids = ws.filter((m) => !m.outputs.some((o) => o.role === "streams")).map((m) => m.runId);
  else if (flags.run) {
    if (!RUN_ID_RE.test(flags.run)) return { ok: false, exitCode: 2, errors: [{ path: "run", message: `not a runId: ${flags.run}` }] };
    ids = [flags.run];
  } else {
    const id = data.adopted?.watershed?.runId ?? ws[0]?.runId;
    if (!id) return { ok: false, exitCode: 2, errors: [{ path: "run", message: `no successful watershed run in ${store}` }] };
    ids = [id];
  }
  const results = [];
  for (const runId of ids) {
    const r = await streamsForRun({ casePath, store, runId, force: !!flags.force });
    results.push(r.ok ? { ok: true, runId, inRun: r.inRun, cached: !!r.cached, file: r.file, segments: r.streams.features.length, network: r.streams.network, derived: r.streams.derived ?? null }
      : { ok: false, runId, error: r.error });
  }
  const ok = results.every((r) => r.ok);
  return { ok, ...(ok ? {} : { exitCode: 1 }), store, results };
}

/** Human output. */
export function printStreams(out) {
  if (out.errors) for (const e of out.errors) console.error(`✗ ${e.message}`);
  for (const r of out.results ?? []) {
    if (!r.ok) { console.error(`✗ ${r.runId}: ${r.error}`); continue; }
    if (r.inRun) { console.log(`${r.runId}: la corrida ya trae su red (streams.geojson)`); continue; }
    const d = r.derived, n = r.network;
    console.log(`${r.runId}: ${r.segments} tramos, umbral ${n.threshold_km2} km² · ${r.cached ? "ya calculada" : "calculada ahora"} → ${r.file}`);
    console.log(`  DEM ${d.dem.source} · ventana ${d.dem.window.join(", ")} · ${d.dem.same_as_run === true ? "mismo DEM que la corrida (sha256)" : d.dem.same_as_run === false ? "¡el DEM no coincide con el de la corrida!" : "la corrida no registra el sha256 del DEM"}`);
    console.log(`  área en el exutorio de la corrida: ${d.outlet_area_km2.toFixed(3)} km² (corrida: ${d.run_area_km2 != null ? d.run_area_km2.toFixed(3) : "—"} km², modo ${d.mode})`);
    console.log(d.pinnable ? `  se puede fijar el exutorio: ventana ${n.window_km} km centrada en (${n.window_center.lon.toFixed(6)}, ${n.window_center.lat.toFixed(6)})` : `  ⚠ ${d.pin_note}`);
  }
}

function parse(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--json", "--all", "--force", "-h", "--help"].includes(a)) flags[a.replace(/^-+/, "")] = true;
    else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
    else pos.push(a);
  }
  return { pos, flags };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { pos, flags } = parse(process.argv.slice(2));
  if (flags.help || flags.h || !pos.length) { console.log(STREAMS_USAGE); process.exitCode = pos.length ? 0 : 2; }
  else {
    streams(pos, flags).then((out) => {
      if (flags.json) { const { exitCode, ...b } = out; process.stdout.write(JSON.stringify(b, null, 2) + "\n"); } else printStreams(out);
      process.exitCode = out.exitCode ?? (out.ok ? 0 : 1);
    }, (e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
  }
}
