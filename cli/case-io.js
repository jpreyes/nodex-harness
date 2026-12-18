// `nxh import hecras` and `nxh reach apply` — the two CLI orders that fill the case from a model or a run.
// Shared by the CLI (cli/nxh.js) and the MCP server (mcp/server.js). Neither is a run: nothing is recorded,
// and errors come back with exitCode 2, like an invalid case.

import { resolve, basename } from "node:path";
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { validate, show, run, defaultStore, CASE_TAG } from "../engine/src/index.js";
import { join } from "node:path";
import { hecrasCase, hecrasReachCase } from "../engine/src/import/hecras.js";
import { applyProfiles } from "../engine/src/reach/reach.js";

/**
 * `nxh import hecras`: a bridge case from a HEC-RAS text model (geometry and, optionally, steady
 * flow). Not a run: nothing is recorded. Errors exit with 2, like an invalid case.
 */
export function importHecras(geomPath, flags) {
  const read = (p, what) => {
    try { return readFileSync(resolve(p), "latin1"); } // HEC-RAS writes ANSI text
    catch (e) { throw new Error(`${what} ${p}: ${e.code === "ENOENT" ? "no existe" : e.message}`); }
  };
  try {
    const geom = read(geomPath, "geometría");
    const flow = flags.flow ? read(flags.flow, "flujo") : null;
    const outPath = flags.out ? resolve(flags.out) : null;
    const base = outPath && existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
    const make = flags["to-reach"] ? hecrasReachCase : hecrasCase;
    const r = make(geom, flow, { crs: flags.crs ?? null, axis: base?.inputs?.reach?.axis ?? null, bridge: flags.bridge, profile: flags.profile, river: flags.river, reach: flags.reach, base, caseTag: CASE_TAG,
      results: flags.results ? read(flags.results, "resultados") : null, resultsFile: flags.results ? basename(flags.results) : null,
      source: { geometry: basename(geomPath), sha256: createHash("sha256").update(readFileSync(resolve(geomPath))).digest("hex"), flow: flags.flow ? basename(flags.flow) : null } });
    if (!outPath) return { ok: true, case: null, ...r };
    writeFileSync(outPath, JSON.stringify(r.caseData, null, 2) + "\n");
    const v = validate(outPath);
    return { ok: v.ok, ...(v.ok ? {} : { exitCode: 2, errors: v.errors }), case: outPath, updated: !!base, ...r };
  } catch (e) {
    return { ok: false, exitCode: 2, errors: [{ path: "import", message: e.message }] };
  }
}

/** `nxh reach apply`: the points of a profiles run into the case's reach (not a run: nothing is recorded). */
export function reachApply(runId, casePath) {
  try {
    const cp = resolve(casePath);
    const s = show(defaultStore(cp), runId);
    if (!s.ok) return { ok: false, exitCode: 2, errors: [{ path: "runId", message: s.error.message }] };
    if (s.manifest.op !== "profiles" || s.manifest.status !== "ok" || !s.intact) return { ok: false, exitCode: 2, errors: [{ path: "runId", message: `${runId} is not an intact, successful profiles run` }] };
    const text = readFileSync(cp, "utf8");
    const r = applyProfiles(JSON.parse(text.replace(/^﻿/, "")), { runId, result: s.result });
    const out = JSON.stringify(r.caseData, null, 2) + "\n";
    writeFileSync(cp, text.includes("\r\n") ? out.replace(/\n/g, "\r\n") : out);
    return { ok: true, case: cp, runId, applied: r.applied, skipped: r.skipped };
  } catch (e) {
    return { ok: false, exitCode: 2, errors: [{ path: "reach", message: e.message }] };
  }
}

/**
 * `nxh export hecras`: the bridge case as a HEC-RAS project (op `export_hecras`, a recorded run whose
 * files are the project). With `out`, the four files are also copied to that folder, where HEC-RAS can
 * open them and write its own output next to them.
 * @param {string} casePath @param {{ out?: string, store?: string }} [flags]
 */
export async function exportHecras(casePath, flags = {}) {
  const store = flags.store ? resolve(flags.store) : defaultStore(resolve(casePath));
  const out = await run("export_hecras", casePath, { store });
  if (!out.ok) return out;
  const dir = join(store, out.runId), names = out.result.hecras.files;
  let folder = dir;
  if (flags.out) {
    folder = resolve(flags.out);
    mkdirSync(folder, { recursive: true });
    for (const f of names) copyFileSync(join(dir, f), join(folder, f));
  }
  return { ...out, folder, project: join(folder, out.result.hecras.project), files: names.map((f) => join(folder, f)) };
}
