// MC-V3 (2019) tables used by the engine, extracted from the PDF by
// scripts/extract-mc-tables.py into engine/data/mc-v3-2019.json. Read-only.

import { readFileSync } from "node:fs";

export const MC = JSON.parse(readFileSync(new URL("../../data/mc-v3-2019.json", import.meta.url), "utf8"));
export const MC_EDITION = "MC-V3 2019";

const fold = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const NAMES = Object.keys(MC.idf_pluviographic.stations);

/** The 36 pluviographic stations of Tabla 3.702.402.A, in table order. */
export const IDF_STATIONS = NAMES;

/**
 * Canonical station name, accent- and punctuation-insensitive ("santiago quinta normal",
 * "Quinta Normal" and "Santiago-Q. Normal" all resolve). Throws listing the valid names.
 * @param {string} name
 */
export function stationName(name) {
  const f = fold(String(name ?? ""));
  const exact = NAMES.find((n) => fold(n) === f);
  if (exact) return exact;
  const part = NAMES.filter((n) => f && fold(n).includes(f));
  if (part.length === 1) return part[0];
  throw new Error(`idfStation: "${name}" no es una estación de la Tabla 3.702.402.A — use una de: ${NAMES.join(", ")}`);
}
