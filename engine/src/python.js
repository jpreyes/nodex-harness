// Python workers (HIDRO-CONTRACT §7). The watershed op and the DEM profiles use them: pysheds and
// rasterio have no Node equivalent. Protocol: one JSON request on stdin, one JSON
// response on stdout. The interpreter is NXH_PYTHON, else the repo's .venv, else
// `python` on PATH. The nodex-hydro wheel sets NXH_PYTHON to the interpreter it is installed in.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./version.js";
import { progress } from "./progress.js";

export const PY_DIR = join(REPO_ROOT, "engine", "py");

export function pythonPath() {
  if (process.env.NXH_PYTHON) return process.env.NXH_PYTHON;
  for (const p of [join(REPO_ROOT, ".venv", "Scripts", "python.exe"), join(REPO_ROOT, ".venv", "bin", "python")]) {
    if (existsSync(p)) return p;
  }
  return "python";
}

let cached = null;
/** Interpreter and package versions, or why they are unavailable. Cached per process. */
export function pythonStatus() {
  if (cached) return cached;
  const exe = pythonPath();
  const r = spawnSync(exe, ["-I", join(PY_DIR, "watershed.py"), "--env"], { encoding: "utf8", timeout: 120_000 });
  if (r.status === 0) {
    try {
      cached = { present: true, ...JSON.parse(r.stdout) };
      return cached;
    } catch { /* fall through */ }
  }
  const why = r.error?.message ?? (r.stderr || "").trim().split(/\r?\n/).pop() ?? `exit ${r.status}`;
  const hint = process.env.NXH_PACKAGED
    ? `pip install --force-reinstall nodex-hydro (in the environment of ${exe})`
    : "python -m venv .venv && .venv/Scripts/python -m pip install -r engine/py/requirements.txt";
  cached = { present: false, error: why, hint };
  return cached;
}

/**
 * Run a worker script with a JSON request. Resolves with its JSON response; rejects
 * only when the process itself fails (missing interpreter, crash, timeout, bad JSON).
 * @param {string} script file name inside engine/py @param {any} request @param {{ timeoutMs?: number }} [opts]
 */
export function runWorker(script, request, { timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), ["-I", join(PY_DIR, script)], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${script}: timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
    child.stdout.on("data", (c) => { out += c; });
    let line = "";
    child.stderr.on("data", (c) => {
      err += c;
      // "NXH_PROGRESS {json}" lines are progress (engine/src/progress.js), not diagnostics
      line += c;
      let i;
      while ((i = line.indexOf("\n")) >= 0) {
        const l = line.slice(0, i).trim();
        line = line.slice(i + 1);
        if (l.startsWith("NXH_PROGRESS ")) {
          try { const ev = JSON.parse(l.slice(13)); progress(String(ev.stage ?? "worker"), String(ev.message ?? ""), ev); } catch { /* not ours */ }
        }
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`cannot start Python (${pythonPath()}): ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out));
      } catch {
        const tail = err.trim().split(/\r?\n/).filter((l) => !l.startsWith("NXH_PROGRESS ")).slice(-3).join(" | ");
        reject(new Error(`${script} exited with code ${code} and no JSON response${tail ? `: ${tail}` : ""}`));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}
