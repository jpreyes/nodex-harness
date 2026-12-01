// The case file (*.hidro.json) — HIDRO-CONTRACT §2. Read it, hash it, validate it.
// The engine never writes the case: it is the engineer's source of truth.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { CASE_TAG } from "./version.js";

export const STRUCTURE_TYPES = ["culvert", "bridge", "bank_protection", "road_drainage", "channel"];
export const ROAD_CATEGORIES = ["primary", "collector"];

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * Read a case file. Parse errors are reported as validation errors, not thrown.
 * @param {string} path
 * @returns {{ path: string, bytes: Buffer, sha256: string, data: any, parseError: string|null }}
 */
export function readCase(path) {
  const abs = resolve(path);
  const bytes = readFileSync(abs);
  let data = null, parseError = null;
  try {
    data = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch (e) {
    parseError = e.message;
  }
  return { path: abs, bytes, sha256: sha256(bytes), data, parseError };
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Validate a parsed case against HIDRO-CONTRACT §2.
 * @param {any} data
 * @returns {{ ok: boolean, errors: {path:string,message:string}[], warnings: {path:string,message:string}[] }}
 */
export function validateCase(data) {
  const errors = [], warnings = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isObj(data)) {
    err("", "the case must be a JSON object");
    return { ok: false, errors, warnings };
  }

  const [ourMajor, ourMinor] = CASE_TAG.slice("hidro/".length).split(".").map(Number);
  const m = typeof data.contract === "string" ? /^hidro\/(\d+)\.(\d+)$/.exec(data.contract) : null;
  if (!m) err("contract", `must be "${CASE_TAG}"`);
  else if (Number(m[1]) !== ourMajor || Number(m[2]) > ourMinor) {
    err("contract", `"${data.contract}" is not supported by this engine (accepts ${CASE_TAG} and earlier minors)`);
  }

  if (typeof data.name !== "string" || !data.name.trim()) err("name", "required: the structure's name");

  if (!isObj(data.structure)) err("structure", "required: { type, roadCategory? }");
  else {
    if (!STRUCTURE_TYPES.includes(data.structure.type)) {
      err("structure.type", `must be one of ${STRUCTURE_TYPES.join(", ")}`);
    }
    if (data.structure.roadCategory != null && !ROAD_CATEGORIES.includes(data.structure.roadCategory)) {
      err("structure.roadCategory", `must be one of ${ROAD_CATEGORIES.join(", ")}`);
    }
  }

  if (data.site != null) {
    if (!isObj(data.site)) err("site", "must be { lon, lat, label? }");
    else {
      const { lon, lat } = data.site;
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) err("site.lon", "must be a longitude in degrees (WGS84)");
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) err("site.lat", "must be a latitude in degrees (WGS84)");
    }
  }

  if (data.inputs != null && !isObj(data.inputs)) err("inputs", "must be an object keyed by op");

  if (data.adopted != null) {
    if (!isObj(data.adopted)) err("adopted", "must be an object");
    else {
      for (const [k, v] of Object.entries(data.adopted)) {
        if (!isObj(v) || typeof v.justification !== "string" || !v.justification.trim()) {
          err(`adopted.${k}`, "every adopted decision needs a written justification");
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
