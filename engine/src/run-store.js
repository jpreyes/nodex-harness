// =============================================================================
// Run store — HIDRO-CONTRACT §3. One folder per run:
//   <store>/<runId>/run_manifest.json · case.snapshot.json · result.json
//   plus any result files an op produces (e.g. basin.geojson), each hashed.
// Fields mirror what opennodex already stores (runId, contractVersion, hashes),
// so its bridge can ingest a manifest verbatim.
// =============================================================================

import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { sha256 } from "./case.js";
import { CONTRACT, CONTRACT_VERSION, ENGINE } from "./version.js";

export const RUN_ID_RE = /^\d{8}T\d{6}-[0-9a-f]{6}$/;

/** runId = UTC YYYYMMDDTHHMMSS + 6 hex, the opennodex format. @param {Date} [d] */
export function newRunId(d = new Date()) {
  const stamp = d.toISOString().replace(/[-:]/g, "").slice(0, 15); // 20261201T153000
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/** Default store for a case: <case folder>/.nxh/runs. @param {string} casePath */
export const defaultStore = (casePath) => join(dirname(resolve(casePath)), ".nxh", "runs");

/**
 * Persist one run and return its manifest.
 * @param {{ store: string, op: string, caseInfo: { path: string, bytes: Buffer },
 *           result: any, status: "ok"|"failed", error?: { message: string }|null,
 *           startedAt: Date, finishedAt: Date, externals: Record<string, any>,
 *           artifacts?: { role: string, file: string, content: string|Buffer }[] }} r
 */
export function writeRun(r) {
  const runId = newRunId(r.startedAt);
  const dir = join(resolve(r.store), runId);
  mkdirSync(dir, { recursive: true });

  writeFileSync(join(dir, "case.snapshot.json"), r.caseInfo.bytes);
  const resultBytes = Buffer.from(JSON.stringify(r.result ?? null, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "result.json"), resultBytes);
  const extra = (r.artifacts ?? []).map(({ role, file, content }) => {
    if (!/^[\w.-]+$/.test(file) || ["result.json", "case.snapshot.json", "run_manifest.json"].includes(file)) {
      throw new Error(`bad artifact file name: ${file}`);
    }
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    writeFileSync(join(dir, file), bytes);
    return { role, file, sha256: sha256(bytes) };
  });

  const manifest = {
    runId,
    contract: CONTRACT,
    contractVersion: CONTRACT_VERSION,
    engine: { ...ENGINE },
    op: r.op,
    status: r.status,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt.toISOString(),
    inputs: [{ role: "case", file: "case.snapshot.json", sha256: sha256(r.caseInfo.bytes), source: r.caseInfo.path }],
    outputs: [{ role: "result", file: "result.json", sha256: sha256(resultBytes) }, ...extra],
    externals: r.externals,
    error: r.error ?? null,
  };
  writeFileSync(join(dir, "run_manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { manifest, manifestPath: join(dir, "run_manifest.json") };
}

/** All runs in a store, newest first. @param {string} store */
export function listRuns(store) {
  const root = resolve(store);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => RUN_ID_RE.test(d) && existsSync(join(root, d, "run_manifest.json")))
    .sort()
    .reverse()
    .map((d) => JSON.parse(readFileSync(join(root, d, "run_manifest.json"), "utf8")));
}

/** File name of the case a run was made from (the `source` of its case input); null when the manifest has none. */
export function caseOfRun(manifest) {
  const src = manifest?.inputs?.find((i) => i.role === "case")?.source;
  return typeof src === "string" && src ? src.split(/[\\/]/).pop() : null;
}

/**
 * Whether a run belongs to a case. Cases of one folder share a store, so the run's case file name decides.
 * A run whose case file is no longer in the folder (renamed or removed) belongs to every case of it,
 * and so does a manifest that names no case.
 * @param {any} manifest @param {string} casePath
 */
export function runOfCase(manifest, casePath) {
  const name = caseOfRun(manifest);
  if (!name) return true;
  const cp = resolve(casePath);
  if (name.toLowerCase() === basename(cp).toLowerCase()) return true;
  return !existsSync(join(dirname(cp), name));
}

/** The runs of one case in a store, newest first. @param {string} store @param {string} casePath */
export const listCaseRuns = (store, casePath) => listRuns(store).filter((m) => runOfCase(m, casePath));

/**
 * One stored run, with its hashes re-checked against the files on disk.
 * @param {string} store @param {string} runId
 */
export function readRun(store, runId) {
  if (!RUN_ID_RE.test(runId)) throw new Error(`not a runId: ${runId}`);
  const dir = join(resolve(store), runId);
  if (!existsSync(join(dir, "run_manifest.json"))) throw new Error(`run ${runId} not found in ${resolve(store)}`);
  const manifest = JSON.parse(readFileSync(join(dir, "run_manifest.json"), "utf8"));
  const resultBytes = readFileSync(join(dir, "result.json"));
  const matches = (e) => existsSync(join(dir, e.file)) && sha256(readFileSync(join(dir, e.file))) === e.sha256;
  const intact = manifest.outputs.every(matches) && manifest.inputs.filter((i) => i.file).every(matches);
  const files = manifest.outputs.filter((o) => o.role !== "result").map((o) => ({ role: o.role, path: join(dir, o.file) }));
  return { manifest, result: JSON.parse(resultBytes.toString("utf8")), intact, dir, files };
}
