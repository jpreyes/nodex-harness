// =============================================================================
// The nxh engine surface — the only entry points clients use (CLI, MCP, and
// later opennodex's packages/hydro bridge). Each function returns the JSON
// envelope of HIDRO-CONTRACT §5–6, never throws for expected failures.
// =============================================================================

import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { floodExtent } from "./reach/flood.js";
import { readCase, validateCase } from "./case.js";
import { beginOp, endOp } from "./progress.js";
import { writeRun, listRuns, readRun, defaultStore, caseOfRun, runOfCase } from "./run-store.js";
import { koiStatus } from "./koi.js";
import { pythonStatus } from "./python.js";
import { CONTRACT, CONTRACT_VERSION, CASE_TAG, ENGINE } from "./version.js";
import normalDepth from "./ops/normal-depth.js";
import watershed from "./ops/watershed.js";
import returnPeriod from "./ops/return-period.js";
import rainfall from "./ops/rainfall.js";
import stations from "./ops/stations.js";
import streamflow from "./ops/streamflow.js";
import designFlow from "./ops/design-flow.js";
import culvert from "./ops/culvert.js";
import bridge from "./ops/bridge.js";
import report from "./ops/report.js";
import exportKoi from "./ops/export-koi.js";
import exportHecras from "./ops/export-hecras.js";
import profiles from "./ops/profiles.js";
import terrain from "./ops/terrain.js";

/** koi-flow provenance for a manifest — machine-independent (no local paths). */
function koiProvenance() {
  const { commit, pinned, matchesPin } = koiStatus();
  return { commit, pinned, matchesPin };
}

/** @type {Map<string, { name: string, summary: string, needsCase: boolean, run: Function }>} */
export const OPS = new Map([normalDepth, watershed, returnPeriod, rainfall, stations, streamflow, designFlow, culvert, bridge, terrain, profiles, report, exportKoi, exportHecras].map((op) => [op.name, op]));

export function capabilities() {
  return {
    ok: true,
    contract: CONTRACT,
    contractVersion: CONTRACT_VERSION,
    caseTag: CASE_TAG,
    engine: { ...ENGINE },
    ops: [...OPS.values()].map(({ name, summary }) => ({ name, summary })),
    externals: { koiFlow: koiStatus(), python: pythonStatus() },
  };
}

/** Load + validate a case; `errors` carries parse, IO and contract problems. @param {string} casePath */
function loadCase(casePath) {
  if (!casePath) return { errors: [{ path: "", message: "a case file is required" }] };
  if (!existsSync(resolve(casePath))) return { errors: [{ path: "", message: `case not found: ${resolve(casePath)}` }] };
  const info = readCase(casePath);
  if (info.parseError) return { info, errors: [{ path: "", message: `not valid JSON: ${info.parseError}` }] };
  const v = validateCase(info.data);
  return { info, errors: v.errors, warnings: v.warnings };
}

/** @param {string} casePath */
export function validate(casePath) {
  const { info, errors, warnings = [] } = loadCase(casePath);
  return { ok: errors.length === 0, case: info?.path ?? casePath, sha256: info?.sha256 ?? null, errors, warnings };
}

/**
 * Run one op on a case and record it. exitCode follows HIDRO-CONTRACT §1.
 * @param {string} opName @param {string} casePath @param {{ store?: string }} [opts]
 */
export async function run(opName, casePath, opts = {}) {
  const op = OPS.get(opName);
  if (!op) {
    return { ok: false, exitCode: 2, errors: [{ path: "op", message: `unknown op "${opName}" — available: ${[...OPS.keys()].join(", ")}` }] };
  }
  const { info, errors } = loadCase(casePath);
  if (errors.length) return { ok: false, exitCode: 2, errors };

  const store = opts.store ?? defaultStore(info.path);
  const startedAt = new Date();
  let result = null, status = "ok", error = null, artifacts = [], opExternals = {};
  beginOp(opName);
  try {
    // an op may return result files (artifacts) and externals for the manifest; both leave result.json
    ({ artifacts = [], externals: opExternals = {}, ...result } = await op.run({ caseData: info.data, casePath: info.path }));
    if (artifacts.length) result.files = artifacts.map(({ role, file }) => ({ role, file }));
  } catch (e) {
    status = "failed";
    error = { message: e?.message ?? String(e), ...(e?.inputErrors ? { inputErrors: e.inputErrors } : {}) };
  }
  endOp(status === "ok");
  const { manifest, manifestPath } = writeRun({
    store, op: opName, caseInfo: info, result, status, error, artifacts,
    startedAt, finishedAt: new Date(), externals: { koiFlow: koiProvenance(), ...opExternals },
  });
  return status === "ok"
    ? { ok: true, exitCode: 0, runId: manifest.runId, status, manifestPath, result }
    : { ok: false, exitCode: 1, runId: manifest.runId, status, manifestPath, error };
}

/**
 * Runs of a store, newest first, each with the case file it was made from. With `casePath`, only the
 * runs of that case (cases of one folder share a store); `otherCases` counts the ones left out.
 * @param {string} store @param {{ casePath?: string }} [opts]
 */
export function runs(store, { casePath } = {}) {
  const all = listRuns(store);
  const mine = casePath ? all.filter((m) => runOfCase(m, casePath)) : all;
  return {
    ok: true, store: resolve(store),
    runs: mine.map((m) => ({ runId: m.runId, op: m.op, status: m.status, startedAt: m.startedAt, case: caseOfRun(m) })),
    ...(casePath ? { case: resolve(casePath), otherCases: all.length - mine.length } : {}),
  };
}

/** @param {string} store @param {string} runId */
export function show(store, runId) {
  try {
    const { manifest, result, intact, files } = readRun(store, runId);
    return { ok: true, intact, manifest, result, files };
  } catch (e) {
    return { ok: false, error: { message: e.message } };
  }
}

/**
 * Flood extent of a stored bridge run on the map (HIDRO-CONTRACT §4.13): each section's level against
 * its own ground, on the reach of the run's case snapshot. Reads only; computes no hydraulics.
 * @param {string} store @param {string} runId @param {{ coords?: boolean }} [opts] coords: false drops the coordinates
 */
export function flood(store, runId, { coords = true } = {}) {
  const s = show(store, runId);
  if (!s.ok) return s;
  const m = s.manifest;
  const no = (message) => ({ ok: false, runId, error: { message } });
  if (m.op !== "bridge") return no(`la corrida ${runId} es de ${m.op}: la mancha se dibuja con el eje hidráulico de una corrida de puente`);
  if (m.status !== "ok") return no(`run ${runId} failed: ${m.error?.message}`);
  if (!s.intact) return no(`${runId} is not intact: its files no longer match the hashes of its manifest`);
  let snapshot;
  try { snapshot = JSON.parse(readFileSync(join(resolve(store), runId, "case.snapshot.json"), "utf8").replace(/^\uFEFF/, "")); } catch (e) { return no(`case snapshot: ${e.message}`); }
  const ext = floodExtent({ snapshot, result: s.result });
  if (!ext.ok) return no(ext.reason);
  if (!coords) for (const c of ext.cases) { delete c.polygon; for (const x of c.sections) for (const w of x.wet) delete w.coords; }
  return { ok: true, runId, op: m.op, startedAt: m.startedAt, ...ext };
}

/**
 * Read one cited value from a stored run without re-running (HIDRO-CONTRACT §1).
 * @param {string} store @param {string} runId @param {string} valueId
 */
export function query(store, runId, valueId) {
  const s = show(store, runId);
  if (!s.ok) return s;
  if (s.manifest.status !== "ok") return { ok: false, error: { message: `run ${runId} failed: ${s.manifest.error?.message}` } };
  const value = s.result?.values?.find((v) => v.id === valueId);
  if (!value) {
    const ids = (s.result?.values ?? []).map((v) => v.id).join(", ");
    return { ok: false, error: { message: `no value "${valueId}" in run ${runId} — available: ${ids}` } };
  }
  return { ok: true, runId, op: s.manifest.op, intact: s.intact, value };
}
