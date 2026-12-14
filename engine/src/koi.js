// =============================================================================
// koi-flow as a pinned external (HIDRO-CONTRACT §7). We import its pure engine
// modules by file; we never edit them. The commit in use is recorded on every
// run so a number can be traced to the exact koi-flow code that produced it.
//
// Note: koi-flow's tools/koi-node.mjs shim replaces globalThis.fetch to serve
// its data/ files. It is NOT loaded here: ops that need koi data will get a
// scoped loader instead, so network fetches keep working.
// =============================================================================

import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./version.js";

export const KOI_PINNED_COMMIT = "cebda185623cce4fa1017e96905e3c6a7383fd5e";

export function koiDir() {
  return resolve(process.env.NXH_KOI_DIR ?? join(REPO_ROOT, "vendor", "koi-flow"));
}

let cachedCommit;
/** The koi-flow commit: git when the external is a checkout, else KOI_COMMIT, the stamp a packaged copy
 *  carries (pypi/build_wheel.py writes it from the checkout it staged). */
function headCommit(dir) {
  if (cachedCommit !== undefined) return cachedCommit;
  cachedCommit = null;
  if (existsSync(join(dir, ".git"))) {
    try {
      cachedCommit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      }).trim();
    } catch { /* git missing: try the stamp */ }
  }
  if (!cachedCommit && existsSync(join(dir, "KOI_COMMIT"))) {
    const stamp = readFileSync(join(dir, "KOI_COMMIT"), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(stamp)) cachedCommit = stamp;
  }
  return cachedCommit;
}

/** State of the koi-flow external, as recorded in run manifests. */
export function koiStatus() {
  const dir = koiDir();
  const present = existsSync(join(dir, "js", "koi"));
  const commit = present ? headCommit(dir) : null;
  return { dir, present, commit, pinned: KOI_PINNED_COMMIT, matchesPin: commit === KOI_PINNED_COMMIT };
}

/**
 * Import one koi-flow engine module, e.g. importKoi("js/koi/hidraulica/manning.js").
 * @param {string} relPath path relative to the koi-flow repo root
 */
export async function importKoi(relPath) {
  const { dir, present } = koiStatus();
  if (!present) {
    throw new Error(`koi-flow not found at ${dir} — run \`git submodule update --init\` or set NXH_KOI_DIR`);
  }
  return import(pathToFileURL(join(dir, relPath)).href);
}
