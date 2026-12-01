import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tmp = () => mkdtempSync(join(tmpdir(), "nxh-test-"));

/** Rectangular channel: width b, walls h, as an irregular section. */
export const rect = (b, h = 5) => [{ s: 0, z: h }, { s: 0, z: 0 }, { s: b, z: 0 }, { s: b, z: h }];

/** Write a case into dir and return its path. @param {string} dir @param {any} data */
export function writeCase(dir, data, name = "caso.hidro.json") {
  const p = join(dir, name);
  writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  return p;
}

export const baseCase = (inputs = {}) => ({
  contract: "hidro/0.1",
  name: "Prueba",
  structure: { type: "channel" },
  inputs,
});

/** Independent closed-form check: Manning discharge of a rectangular channel at depth y. */
export const manningRect = (b, y, n, S) => {
  const A = b * y, P = b + 2 * y;
  return (1 / n) * A * Math.pow(A / P, 2 / 3) * Math.sqrt(S);
};
