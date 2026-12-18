// Engine identity stamped on every run manifest (HIDRO-CONTRACT §3).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CONTRACT = "hidro";
export const CONTRACT_VERSION = "0.19.0";
/** The case-file tag this engine writes and accepts (same major, minor ≤ ours). */
export const CASE_TAG = "hidro/0.1";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
export const ENGINE = Object.freeze({ name: "nxh", version: pkg.version });
