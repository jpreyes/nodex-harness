// Op `normal_depth` (HIDRO-CONTRACT §4): uniform-flow normal depth in one
// irregular section, through koi-flow's Manning solver. Nothing is recomputed
// here — the harness validates inputs, calls the engine and labels each number.

import { importKoi } from "../koi.js";

const SRC = "koi-flow js/koi/hidraulica/manning.js · nivelNormal";

/** @param {any} inp @returns {string[]} */
function checkInputs(inp) {
  const errs = [];
  if (!inp || typeof inp !== "object") return ["inputs.normal_depth is required: { section, Q, n, slope }"];
  const sec = inp.section;
  if (!Array.isArray(sec) || sec.length < 3) errs.push("section: at least 3 points [{ s, z }]");
  else {
    sec.forEach((p, i) => {
      if (!Number.isFinite(p?.s) || !Number.isFinite(p?.z)) errs.push(`section[${i}]: needs numeric s and z (m)`);
    });
    for (let i = 1; i < sec.length; i++) {
      if (sec[i].s < sec[i - 1].s) { errs.push("section: points must be ordered by s"); break; }
    }
  }
  if (!(Number.isFinite(inp.Q) && inp.Q > 0)) errs.push("Q: discharge in m3/s, > 0");
  if (!(Number.isFinite(inp.n) && inp.n > 0 && inp.n < 1)) errs.push("n: Manning coefficient, 0 < n < 1");
  if (!(Number.isFinite(inp.slope) && inp.slope > 0 && inp.slope < 1)) errs.push("slope: energy slope in m/m, 0 < slope < 1");
  return errs;
}

export default {
  name: "normal_depth",
  summary: "Profundidad normal (Manning, flujo uniforme) en una sección irregular.",
  needsCase: true,

  /** @param {{ caseData: any }} ctx */
  async run({ caseData }) {
    const inp = caseData.inputs?.normal_depth;
    const errs = checkInputs(inp);
    if (errs.length) throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs });

    const { nivelNormal } = await importKoi("js/koi/hidraulica/manning.js");
    const r = nivelNormal(inp.section, { Q: inp.Q, n: inp.n, J: inp.slope });

    const zMin = Math.min(...inp.section.map((p) => p.z));
    const zMax = Math.max(...inp.section.map((p) => p.z));
    const used = { Q: inp.Q, n: inp.n, slope: inp.slope, section: `${inp.section.length} puntos` };
    const assumptions = ["flujo uniforme", "sección única, sin subdividir cauce y planicies", "n constante en la sección"];
    const v = (id, label, value, unit, method = "Manning, flujo uniforme") =>
      ({ id, label, value, unit, method, source: SRC, inputs: used, assumptions });

    const values = [
      v("wse", "Nivel de agua (profundidad normal)", r.WSE, "m"),
      v("depth_max", "Profundidad máxima", r.profMax, "m"),
      v("area", "Área mojada", r.A, "m2"),
      v("wetted_perimeter", "Perímetro mojado", r.P, "m"),
      v("top_width", "Ancho superficial", r.B, "m"),
      v("hydraulic_radius", "Radio hidráulico", r.R, "m"),
      v("velocity", "Velocidad media", r.V, "m/s", "Continuidad V = Q/A"),
      v("froude", "Número de Froude", r.Fr, "-", "Fr = V / √(g·A/B)"),
      v("regime", "Régimen", r.regimen, "-", "Fr ≥ 1 supercrítico"),
    ];

    const warnings = [];
    if (r.WSE > zMax) warnings.push(`el nivel (${r.WSE.toFixed(3)} m) supera el punto más alto de la sección (${zMax} m): la sección desborda y el resultado extrapola paredes verticales`);
    if (Math.abs(r.Fr - 1) < 0.1) warnings.push("Froude cercano a 1: flujo crítico, inestable para diseño");
    if (r.WSE - zMin < 0.01) warnings.push("profundidad menor a 1 cm");

    return { op: "normal_depth", values, warnings };
  },
};
