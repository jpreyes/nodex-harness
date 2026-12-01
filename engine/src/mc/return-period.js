// Return periods for design and verification — MC-V3 Tabla 3.702.2.B (p. 678) and its notes (p. 679).

import { MC } from "./tables.js";

const RP = MC.return_periods;

const reject = (msg) => { throw Object.assign(new Error(msg), { inputErrors: [msg] }); };

/**
 * Return periods an op works with: the ones the case gives, else design and verification of
 * Tabla 3.702.2.B for the case's structure. @param {any} caseData @param {number[]|undefined} given
 * @returns {{ Ts: number[], source: string }}
 */
export function periodsForCase(caseData, given) {
  if (given) return { Ts: [...new Set(given)].sort((a, b) => a - b), source: "dado en el caso" };
  try {
    const r = returnPeriods({ type: caseData.structure.type, roadCategory: caseData.structure.roadCategory, culvertClass: caseData.inputs?.return_period?.culvertClass });
    return { Ts: [r.T_design, r.T_verification].filter((t) => t != null), source: "Tabla 3.702.2.B (op return_period)" };
  } catch (e) {
    reject(`T: not given and not derivable from the structure — ${e.message}`);
  }
}

/**
 * @param {{ type: string, roadCategory?: string, culvertClass?: string }} q
 * @returns {{ row: any, route: "carreteras"|"caminos", T_design: number, T_verification: number|null,
 *             life_years: number, risk_design: number, risk_verification: number|null,
 *             freeboard_design: number|null, freeboard_verification: number|null }}
 */
export function returnPeriods({ type, roadCategory, culvertClass }) {
  let work;
  if (type === "bridge") work = "bridge";
  else if (type === "culvert") {
    if (culvertClass !== "large" && culvertClass !== "small") {
      reject('return_period.culvertClass: "large" (S > 1,75 m², terraplén ≥ 10 m o estructura enterrada) o "small" — la clase cambia T en la Tabla 3.702.2.B');
    }
    work = culvertClass === "large" ? "culvert_large" : "culvert_small";
  } else if (type === "road_drainage") work = "road_drainage";
  else if (type === "bank_protection") work = "bank_protection";
  else reject(`structure.type "${type}": la Tabla 3.702.2.B no cubre este tipo de obra; fije T en inputs.rainfall.T`);

  if (roadCategory !== "primary" && roadCategory !== "collector") {
    reject('structure.roadCategory: "primary" (autopistas, autorrutas y primarios) o "collector" (colectores, locales y de desarrollo) — define la columna de la Tabla 3.702.2.B');
  }
  const route = roadCategory === "primary" ? "carreteras" : "caminos";
  const row = RP.rows.find((r) => r.work === work);
  const [Td, Tv] = row[route];
  const life = row.life_years[route === "carreteras" ? 0 : 1];
  const [rd, rv] = row.risk_pct[route];
  const fb = RP.freeboard_m.applies_to.includes(work);
  return {
    row, route, T_design: Td, T_verification: Tv, life_years: life, risk_design: rd, risk_verification: rv,
    freeboard_design: fb ? RP.freeboard_m.design : null,
    freeboard_verification: work === "bridge" ? RP.freeboard_m.verification : null,
  };
}
