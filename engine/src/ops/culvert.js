// Op `culvert` (HIDRO-CONTRACT §4.7): hydraulic check of a culvert for the design and
// verification flows (MC-V3 3.703.3): headwater by inlet and outlet control, outlet velocity,
// and the MC limits — maximum He (Tabla 3.703.301.A, SAP − 0,30 m), velocity (Tabla
// 3.703.301.B), minimum diameter (3.703.204(1)), culvert class of Tabla 3.702.2.B, slabs over 6 m.

import { readRun, defaultStore } from "../run-store.js";
import { returnPeriods } from "../mc/return-period.js";
import { MC, MC_EDITION } from "../mc/tables.js";
import { culvertFlow, heMax, fullArea, INLET_CODES } from "../hydraulics/culvert.js";
import { importKoi } from "../koi.js";
import { culvertFromReach } from "../reach/reach.js";

const CT = MC.culverts;
const OUTLET_METHOD = {
  full: "ecs. 3.703.304(1).1 y 3.703.304(2).1 (conducto lleno a la salida)",
  approx: "ecs. 3.703.304(1).1 y 3.703.304(2).1, método aproximado (mayor que el perfil en el conducto y con He ≥ 0,75·D)",
  profile: "balance de energía con el perfil del agua en el conducto (HDS-5 §3.2; 3.703.304(2) bajo 0,75·D)",
  profile_critical_inlet: "balance de energía con el perfil del agua en el conducto: altura crítica a la entrada + Ke·V²/2g (HDS-5 §3.2, convención HY-8/HEC-RAS)",
};
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };

export function checkInputs(w) {
  const e = [];
  if (!isObj(w)) return ['inputs.culvert is required: { shape, code, D_m, length_m, slope, ... }'];
  if (!["circular", "box"].includes(w.shape)) e.push('shape: "circular" or "box"');
  const k = INLET_CODES[String(w.code)];
  if (!k) e.push(`code: inlet code of Lámina 3.703.303.A, 1–10 (${Object.entries(INLET_CODES).map(([c, x]) => `${c} ${x.label}`).join("; ")})`);
  else if (w.shape && k.shape !== w.shape) e.push(`code ${w.code} is for a ${k.shape === "box" ? "box" : "circular"} culvert`);
  if (!(num(w.D_m) && w.D_m > 0)) e.push("D_m: diameter (pipe) or inside height (box), m");
  if (w.shape === "box" && !(num(w.B_m) && w.B_m > 0)) e.push("B_m: inside width of the box, m");
  if (w.barrels != null && !(Number.isInteger(w.barrels) && w.barrels >= 1)) e.push("barrels: integer ≥ 1");
  if (!(num(w.length_m) && w.length_m > 0)) e.push("length_m: barrel length, m");
  if (!(num(w.slope) && w.slope >= 0 && w.slope < 0.5)) e.push("slope: barrel slope, m/m");
  if (w.n == null && !(w.material in CT.manning_n.rows)) e.push(`material (Tabla 3.703.304.B: ${Object.keys(CT.manning_n.rows).join(", ")}) or n`);
  if (w.Ke == null && !(w.entrance in CT.ke.rows)) e.push(`entrance (Tabla 3.703.304.A: ${Object.keys(CT.ke.rows).join(", ")}) or Ke`);
  if (w.stream != null && !["natural", "canal"].includes(w.stream)) e.push('stream: "natural" or "canal"');
  if (w.soil != null && !(w.soil in CT.v_max.rows)) e.push(`soil (Tabla 3.703.301.B: ${Object.keys(CT.v_max.rows).join(", ")})`);
  if (w.flowRegime != null && !["intermittent", "permanent"].includes(w.flowRegime)) e.push('flowRegime: "intermittent" or "permanent"');
  if (w.Q != null && !(isObj(w.Q) && num(w.Q.design) && w.Q.design > 0)) e.push("Q: { design, verification? } in m³/s");
  return e;
}

/** Design and verification flows: from an adopted design_flow run, or given in the case. */
function flowsOf(caseData, casePath, w, flag) {
  const rp = returnPeriods({ type: caseData.structure.type, roadCategory: caseData.structure.roadCategory, culvertClass: caseData.inputs?.return_period?.culvertClass });
  const ad = caseData.adopted?.design_flow;
  if (ad?.runId) {
    let run;
    try { run = readRun(defaultStore(casePath), ad.runId); } catch (e) { reject([`adopted.design_flow.runId: ${e.message}`]); }
    if (run.manifest.op !== "design_flow" || run.manifest.status !== "ok") reject([`adopted.design_flow.runId ${ad.runId} is not a successful design_flow run`]);
    if (!run.intact) reject([`run ${ad.runId}: its files no longer match the hashes of its manifest`]);
    const q = (T) => run.result.values.find((v) => v.id === `q_design_T${T}`)?.value;
    const design = q(rp.T_design), verification = rp.T_verification ? q(rp.T_verification) : null;
    if (design == null) reject([`run ${ad.runId} has no q_design_T${rp.T_design}: re-run design_flow with T = ${rp.T_design}${rp.T_verification ? ` and ${rp.T_verification}` : ""}`]);
    if (rp.T_verification && verification == null) flag("no_verification_flow", `la corrida ${ad.runId} no tiene q_design_T${rp.T_verification}: no se verifica`);
    return { design, verification, T: rp, source: { runId: ad.runId, justification: ad.justification } };
  }
  if (!w.Q) reject(["flows: adopt a design_flow run in adopted.design_flow { runId, justification } or give inputs.culvert.Q { design, verification }"]);
  flag("flows_manual", "caudales ingresados a mano, sin corrida de design_flow que los respalde");
  return { design: w.Q.design, verification: w.Q.verification ?? null, T: rp, source: { manual: true } };
}

/** Tailwater: given depth, normal depth in the outlet channel (koi-flow Manning), or free outfall. */
async function tailwater(w, Q, flag) {
  const t = w.tailwater;
  if (t == null) { flag("tailwater_free", "sin altura de agua a la salida: se supone salida libre (TW = 0)"); return { TW: 0, method: "salida libre" }; }
  if (num(t.depth_m)) return { TW: t.depth_m, method: "dada en el caso" };
  if (isObj(t.channel)) {
    const { nivelNormal } = await importKoi("js/koi/hidraulica/manning.js");
    const r = nivelNormal(t.channel.section, { Q, n: t.channel.n, J: t.channel.slope });
    const zMin = Math.min(...t.channel.section.map((p) => p.z));
    return { TW: r.WSE - zMin, method: "altura normal en el cauce de salida (Manning, koi-flow manning.js)" };
  }
  reject(['tailwater: { "depth_m": x } or { "channel": { section, n, slope } }']);
}

export default {
  name: "culvert",
  summary: "Alcantarilla (MC-V3 3.703): He por control de entrada y de salida, velocidad de salida y verificaciones del MC para los caudales de diseño y verificación.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    // with fromReach the inlet invert and the tailwater section come from inputs.reach (§4.11)
    const fr = culvertFromReach(caseData);
    if (fr.errors.length) reject(fr.errors);
    const w = fr.w;
    const errs = checkInputs(w);
    if (errs.length) reject(errs);
    if (caseData.structure.type !== "culvert") reject([`structure.type is "${caseData.structure.type}"; the culvert op checks culverts`]);
    const flags = [...fr.flags];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const flows = flowsOf(caseData, casePath, w, flag);

    const n = w.n ?? CT.manning_n.rows[w.material];
    const Ke = w.Ke ?? CT.ke.rows[w.entrance];
    const stream = w.stream ?? "natural";
    const c = { shape: w.shape, code: w.code, D: w.D_m, B: w.B_m, barrels: w.barrels ?? 1, L: w.length_m, S: w.slope, n, Ke };
    const g = { D: c.D, B: c.shape === "box" ? c.B : c.D };
    const areaBarrel = fullArea(c.shape, g);

    const checks = [];
    // cmp: how the value must relate to the limit for the check to pass
    const check = (id, label, ok, value, limit, unit, source, note, cmp = "<=") => checks.push({ id, label, ok, value, cmp, limit, unit, source, ...(note ? { note } : {}) });
    const cases = [];
    for (const [kind, Q] of [["design", flows.design], ["verification", flows.verification]]) {
      if (!num(Q)) continue;
      const tw = await tailwater(w, Q, flag);
      const r = culvertFlow({ ...c, TW: tw.TW }, Q);
      const lim = heMax({ shape: c.shape, D: c.D, stream, check: kind, sapAboveInvert: w.sapAboveInvert_m });
      if (!r.inletInRange) flag("inlet_poly_outside_range", `${kind}: He/D por control de entrada = ${r.HeD.toFixed(2)}, fuera de 0,5–3 donde valen los polinomios de la Tabla 3.703.303.A`);
      if (r.control === "outlet" && r.outletMethod === "profile_critical_inlet") flag("outlet_critical_inlet", `${kind}: conducto de pendiente fuerte con salida libre; el control de salida (altura crítica a la entrada + pérdida de entrada Ke·V²/2g, convención de HY-8 y HEC-RAS) supera al de entrada. HDS-5 lo clasifica como control de entrada: el He adoptado queda del lado seguro`);
      const inv = fr.reach?.invert_m;
      const elev = num(inv) ? { invertIn_m: inv, invertOut_m: inv - c.S * c.L, hwElev: inv + r.He, twElev: inv - c.S * c.L + tw.TW } : {};
      cases.push({ kind, T: kind === "design" ? flows.T.T_design : flows.T.T_verification, ...r, tailwater: tw, heMax: lim, ...elev });
      check(`he_${kind}`, `He con el caudal de ${kind === "design" ? "diseño" : "verificación"} (T = ${kind === "design" ? flows.T.T_design : flows.T.T_verification})`,
        r.He <= lim.value + 1e-9, r.He, lim.value, "m", `${MC_EDITION}, Tabla 3.703.301.A y 3.703.301(2)`, `${lim.rule}; gobierna ${lim.governedBy}`);
    }
    if (stream === "canal" && flows.verification != null) flag("canal_verification_limit", "la Tabla 3.703.301.A no da He de verificación para canales: se usa la dimensión de la alcantarilla");
    if (!num(w.sapAboveInvert_m)) flag("sap_unknown", "sin cota del borde exterior del SAP sobre el radier de entrada: no se verifica He ≤ SAP − 0,30 m");

    // outlet velocity, Tabla 3.703.301.B
    const dc = cases.find((x) => x.kind === "design");
    if (w.soil) {
      const vmax = CT.v_max.rows[w.soil][(w.flowRegime ?? "intermittent") === "permanent" ? 1 : 0];
      check("v_out", "Velocidad de salida con el caudal de diseño", dc.Vout <= vmax, dc.Vout, vmax, "m/s", `${MC_EDITION}, Tabla 3.703.301.B`,
        dc.Vout > vmax ? "sobre el límite: la salida requiere tratamiento especial para proteger el cauce y disipar energía (3.703.302)" : undefined);
    } else flag("soil_unknown", "sin tipo de terreno a la salida: no se verifica la velocidad máxima (Tabla 3.703.301.B)");

    // minimum diameter / size, 3.703.204(1)
    const local = w.localRoad === true;
    const dmin = local ? (c.L > 10 ? CT.min_diameter.local_development.m_if_longer_than_10m : CT.min_diameter.local_development.m) : CT.min_diameter.other;
    check("min_size", c.shape === "box" ? "Altura mínima del cajón" : "Diámetro mínimo", c.D >= dmin - 1e-9, c.D, dmin, "m", `${MC_EDITION}, 3.703.204(1)`,
      local ? "camino local o de desarrollo" : "colectores, primarios, autorrutas y autopistas (para caminos locales o de desarrollo indique localRoad: true)", ">=");

    // culvert class used for T must match the section (Tabla 3.702.2.B)
    const totalArea = areaBarrel * c.barrels;
    const large = areaBarrel > 1.75 || (num(w.embankment_m) && w.embankment_m >= 10);
    const declared = caseData.inputs?.return_period?.culvertClass;
    check("culvert_class", "Clase de alcantarilla usada para T (Tabla 3.702.2.B)", (declared === "large") === large, areaBarrel, 1.75, "m2",
      `${MC_EDITION}, Tabla 3.702.2.B`, `sección útil por conducto ${areaBarrel.toFixed(2)} m² (total ${totalArea.toFixed(2)} m²)${num(w.embankment_m) ? `, terraplén ${w.embankment_m} m` : ""}; declarada "${declared}"`, declared === "large" ? ">" : "<=");
    if (c.shape === "box" && c.B > CT.he_max.slab_max_span_m) flag("span_over_6m", `luz de ${c.B} m mayor que 6 m: la Tabla 3.703.301.A exige revancha como puentes (notas 3 y 4 de la Tabla 3.702.2.B)`);

    const used = { shape: c.shape, code: c.code, D_m: c.D, ...(c.shape === "box" ? { B_m: c.B } : {}), barrels: c.barrels, length_m: c.L, slope: c.S, n, Ke, stream, flows: flows.source };
    const assumptions = ["nivel de agua a la entrada = línea de energía (velocidad de llegada despreciada, 3.703.303)", "conductos idénticos en paralelo con igual carga", "sin obstrucción por sedimentos ni flotantes"];
    const src = `${MC_EDITION}, 3.703.303–3.703.304 (HDS-5)`;
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: src, inputs: used, assumptions });
    const values = [];
    for (const x of cases) {
      const s = x.kind === "design" ? "diseño" : "verificación";
      values.push(
        v(`q_${x.kind}`, `Caudal de ${s} (T = ${x.T})`, x.Q, "m3/s", flows.source.runId ? `corrida design_flow ${flows.source.runId}` : "dado en el caso"),
        v(`he_${x.kind}`, `Carga a la entrada (He), ${s}`, x.He, "m", `máximo entre control de entrada y de salida; gobierna ${x.control === "inlet" ? "entrada" : "salida"}`),
        v(`he_inlet_${x.kind}`, `He por control de entrada, ${s}`, x.HeInlet, "m", `ec. 3.703.303(1).1, código ${c.code}${String(c.code) === "5" ? " (término de pendiente +0,7·i, entrada biselada, HDS-5 App. A)" : ""}`),
        v(`he_outlet_${x.kind}`, `He por control de salida, ${s}`, x.HeOutlet, "m", OUTLET_METHOD[x.outletMethod]),
        v(`he_max_${x.kind}`, `He máximo admisible, ${s}`, x.heMax.value, "m", `${x.heMax.rule}; gobierna ${x.heMax.governedBy}`),
        v(`v_out_${x.kind}`, `Velocidad de salida, ${s}`, x.Vout, "m/s", x.control === "inlet" || (x.steep && x.TW < c.D) ? "Manning a altura normal en el conducto (ec. 3.703.301(4).1)" : "Q / área de escurrimiento a la salida (3.703.301(4))"),
        ...(num(x.hwElev) ? [v(`hw_elev_${x.kind}`, `Cota del agua a la entrada, ${s}`, x.hwElev, "m", `radier de entrada (${x.invertIn_m.toFixed(2)} m, fondo del tramo en la estación ${fr.reach.station} m) + He`)] : []),
        v(`hc_${x.kind}`, `Altura crítica en el conducto, ${s}`, x.hc, "m", c.shape === "box" ? "ec. 3.703.304(2).2" : "A³/T = Q²/g"),
      );
    }

    // performance curve: He vs Q up to 1,5 × the largest flow
    const qTop = 1.5 * Math.max(flows.design, flows.verification ?? 0);
    const tw0 = (await tailwater({ ...w, tailwater: w.tailwater?.depth_m != null ? w.tailwater : undefined }, qTop, () => {})).TW;
    const curve = Array.from({ length: 20 }, (_, i) => {
      const Q = (qTop * (i + 1)) / 20, r = culvertFlow({ ...c, TW: w.tailwater?.depth_m ?? tw0 }, Q);
      return { Q: +Q.toFixed(4), He: +r.He.toFixed(4), control: r.control };
    });

    const fails = checks.filter((x) => !x.ok);
    return {
      op: "culvert",
      compliant: fails.length === 0,
      quality: flags.length || fails.length ? "verify" : "ok",
      flags,
      checks,
      values,
      warnings: [...fails.map((x) => `NO CUMPLE — ${x.label}: ${x.value.toFixed(3)} ${x.unit}, se exige ${x.cmp} ${x.limit} ${x.unit}${x.note ? ` (${x.note})` : ""}`), ...flags.map((f) => f.message)],
      culvert: { ...used, ...(fr.reach ? { fromReach: fr.reach } : {}), code_label: INLET_CODES[String(c.code)].label, area_barrel_m2: areaBarrel, area_total_m2: totalArea },
      cases,
      tables: { performance: { unit: { Q: "m3/s", He: "m" }, rows: curve, note: "curva de descarga: He por el control que gobierna; con la altura de salida dada, o salida libre" } },
    };
  },
};
