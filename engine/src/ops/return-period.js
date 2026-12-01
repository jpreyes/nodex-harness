// Op `return_period` (HIDRO-CONTRACT §4.2): design and verification return periods
// from MC-V3 Tabla 3.702.2.B, by type of work and road category.

import { returnPeriods } from "../mc/return-period.js";
import { MC_EDITION } from "../mc/tables.js";

const SRC = `${MC_EDITION}, Tabla 3.702.2.B (p. 678) y notas (3) y (4) (p. 679)`;

export default {
  name: "return_period",
  summary: "Períodos de retorno de diseño y verificación según la Tabla 3.702.2.B (tipo de obra × categoría de ruta).",
  needsCase: true,

  /** @param {{ caseData: any }} ctx */
  async run({ caseData }) {
    const s = caseData.structure;
    const q = { type: s.type, roadCategory: s.roadCategory, culvertClass: caseData.inputs?.return_period?.culvertClass };
    const r = returnPeriods(q);
    const used = { "structure.type": s.type, "structure.roadCategory": s.roadCategory, ...(s.type === "culvert" ? { culvertClass: q.culvertClass } : {}) };
    const row = `${r.row.label} — ${r.route === "carreteras" ? "Carreteras" : "Caminos"}`;
    const assumptions = ["mínimos de la Tabla 3.702.2.B; obras de gran tamaño cuya falla comprometa la vía se diseñan al menos con el T de verificación (3.702.2)"];
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: SRC, inputs: used, assumptions });
    const values = [
      v("T_design", "Período de retorno de diseño", r.T_design, "años", row),
      ...(r.T_verification != null ? [v("T_verification", "Período de retorno de verificación", r.T_verification, "años", row)] : []),
      v("life_years", "Vida útil supuesta", r.life_years, "años", row),
      v("risk_design", "Riesgo de falla en la vida útil (diseño)", r.risk_design, "%", `${row}; r = 1 − (1 − 1/T)^n (ec. 3.702.2.1)`),
      ...(r.risk_verification != null ? [v("risk_verification", "Riesgo de falla en la vida útil (verificación)", r.risk_verification, "%", `${row}; ec. 3.702.2.1`)] : []),
      ...(r.freeboard_design != null ? [v("freeboard_design", "Revancha mínima con el T de diseño", r.freeboard_design, "m", "nota (3) de la Tabla 3.702.2.B")] : []),
      ...(r.freeboard_verification != null ? [v("freeboard_verification", "Revancha mínima con el T de verificación", r.freeboard_verification, "m", "nota (4) de la Tabla 3.702.2.B")] : []),
    ];
    const warnings = [];
    if (s.type === "culvert") warnings.push("la verificación de alcantarillas sigue 3.703.301(2)");
    if (s.type === "bridge") warnings.push("iguales T se emplean para la socavación (nota (1) de la Tabla 3.702.2.B)");
    return { op: "return_period", values, warnings };
  },
};
