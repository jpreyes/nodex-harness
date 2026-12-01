// Op `bridge` (HIDRO-CONTRACT §4.8): hydraulics of a bridge crossing for the design and
// verification flows (MC-V3 Tabla 3.702.2.B): water surface by a 1D standard-step profile
// (koi-flow remanso.js, with pressure/weir flow when the low chord is reached), freeboard
// (notes 3 and 4: 1,0 m design, 0,30 m verification) and scour with the same T (note 1):
// general (Lischtvan-Lebediev, Neill), piers and abutments (MC-V3 3.707.4).

import { readRun, defaultStore } from "../run-store.js";
import { returnPeriods } from "../mc/return-period.js";
import { MC, MC_EDITION } from "../mc/tables.js";
import { importKoi } from "../koi.js";
import { strips, generalScour, pierScourCircular, pierK, abutmentScour, criticalVelocity } from "../hydraulics/scour.js";

const RP = MC.return_periods;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const zMin = (pts) => Math.min(...pts.map((p) => p.z));
const okN = (v) => num(v) && v > 0 && v < 0.3;
const isComposite = (n) => isObj(n);
const okComposite = (n) => isObj(n) && okN(n.channel) && (n.left == null || okN(n.left)) && (n.right == null || okN(n.right));

/** Roughness of a section in koi-flow terms: a number, or left/channel/right split at the bank stations. */
function koiRug(n, banks) {
  if (!isComposite(n)) return n;
  return { izq: n.left ?? n.channel, cauce: n.channel, der: n.right ?? n.channel, sIzq: banks[0], sDer: banks[1] };
}
/** n at station s of a section (for the scour strips). */
const nAtOf = (n, banks) => (s) => (!isComposite(n) ? n : s < banks[0] ? n.left ?? n.channel : s > banks[1] ? n.right ?? n.channel : n.channel);

function checkInputs(w) {
  const e = [];
  if (!isObj(w)) return ["inputs.bridge is required: { sections, lowChord_m, deckTop_m, bed, ... }"];
  if (!Array.isArray(w.sections) || w.sections.length < 2) e.push("sections: at least 2 cross sections [{ station, pts: [{s,z}], bridge? }], stations increasing downstream");
  else {
    w.sections.forEach((s, i) => {
      if (!num(s.station)) e.push(`sections[${i}].station: m, increasing downstream`);
      if (!Array.isArray(s.pts) || s.pts.length < 3 || !s.pts.every((p) => num(p.s) && num(p.z))) e.push(`sections[${i}].pts: ≥ 3 points { s, z }`);
      const n = s.n ?? w.n;
      if (s.n != null && !(okN(s.n) || okComposite(s.n))) e.push(`sections[${i}].n: number or { left, channel, right }`);
      if (isComposite(n) && !(Array.isArray(s.banks) && s.banks.length === 2 && num(s.banks[0]) && num(s.banks[1]) && s.banks[0] < s.banks[1]))
        e.push(`sections[${i}].banks: [left bank station, right bank station] (m), needed with n by subsection`);
    });
    if (w.sections.filter((s) => s.bridge).length !== 1) e.push("sections: exactly one section must have bridge: true");
  }
  if (!(okN(w.n) || okComposite(w.n))) e.push("n: Manning coefficient of the reach — one value, or { left, channel, right } with sections[].banks (Tabla 3.707.104 / 3.705.1.A)");
  if (!num(w.lowChord_m)) e.push("lowChord_m: elevation of the underside of the deck (cota de bajo viga), m");
  if (!num(w.deckTop_m)) e.push("deckTop_m: elevation of the road crest over the bridge, m");
  if (w.piers != null && !(Array.isArray(w.piers) && w.piers.every((p) => num(p.s) && num(p.width_m) && p.width_m > 0))) e.push("piers: [{ s, width_m, length_m?, shape?, skew_deg? }]");
  if (w.abutments != null && !(Array.isArray(w.abutments) && w.abutments.every((a) => ["left", "right"].includes(a.side) && num(a.length_m) && a.length_m > 0))) e.push('abutments: [{ side: "left"|"right", length_m, type?, skew_deg? }]');
  if (!isObj(w.bed)) e.push("bed: { D50_mm, D84_mm?, cohesive?, gammaS? } — bed material for scour");
  else if (w.bed.cohesive ? !num(w.bed.gammaS) : !(num(w.bed.D50_mm) && w.bed.D50_mm > 0)) e.push(w.bed.cohesive ? "bed.gammaS: dry unit weight, t/m³" : "bed.D50_mm: median size, mm");
  if (w.downstream != null && !(isObj(w.downstream) && (num(w.downstream.wse_m) || num(w.downstream.slope)))) e.push("downstream: { wse_m } or { slope }");
  if (w.Q != null && !(isObj(w.Q) && num(w.Q.design))) e.push("Q: { design, verification? } m³/s");
  return e;
}

/** Bridge section with the piers as solid blocks (energy method: pier area and perimeter removed). */
function withPiers(pts, piers, top) {
  let out = pts.map((p) => ({ ...p }));
  for (const p of piers ?? []) {
    const a = p.s - p.width_m / 2, b = p.s + p.width_m / 2;
    const zAt = (s) => { for (let i = 1; i < out.length; i++) if (s <= out[i].s) { const u = out[i - 1], v = out[i]; return u.z + ((s - u.s) / ((v.s - u.s) || 1)) * (v.z - u.z); } return out[out.length - 1].z; };
    const left = out.filter((q) => q.s < a), right = out.filter((q) => q.s > b);
    out = [...left, { s: a, z: zAt(a) }, { s: a + 1e-6, z: top }, { s: b - 1e-6, z: top }, { s: b, z: zAt(b) }, ...right];
  }
  return out;
}

function flowsOf(caseData, casePath, w, flag) {
  const rp = returnPeriods({ type: "bridge", roadCategory: caseData.structure.roadCategory });
  const ad = caseData.adopted?.design_flow;
  if (ad?.runId) {
    let run;
    try { run = readRun(defaultStore(casePath), ad.runId); } catch (e) { reject([`adopted.design_flow.runId: ${e.message}`]); }
    if (run.manifest.op !== "design_flow" || run.manifest.status !== "ok" || !run.intact) reject([`adopted.design_flow.runId ${ad.runId}: not an intact, successful design_flow run`]);
    const q = (T) => run.result.values.find((v) => v.id === `q_design_T${T}`)?.value;
    if (q(rp.T_design) == null) reject([`run ${ad.runId} has no q_design_T${rp.T_design}`]);
    if (q(rp.T_verification) == null) flag("no_verification_flow", `la corrida ${ad.runId} no tiene q_design_T${rp.T_verification}`);
    return { design: q(rp.T_design), verification: q(rp.T_verification) ?? null, T: rp, source: { runId: ad.runId, justification: ad.justification } };
  }
  if (!w.Q) reject(["flows: adopt a design_flow run in adopted.design_flow { runId, justification } or give inputs.bridge.Q { design, verification }"]);
  flag("flows_manual", "caudales ingresados a mano, sin corrida de design_flow que los respalde");
  return { design: w.Q.design, verification: w.Q.verification ?? null, T: rp, source: { manual: true } };
}

export default {
  name: "bridge",
  summary: "Puente (MC-V3): eje hidráulico 1D con presión/vertedero, revancha 1,0/0,30 m y socavación general, en pilas y en estribos con el mismo T.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    if (caseData.structure.type !== "bridge") reject([`structure.type is "${caseData.structure.type}"; the bridge op checks bridges`]);
    const w = caseData.inputs?.bridge;
    const errs = checkInputs(w);
    if (errs.length) reject(errs);
    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const flows = flowsOf(caseData, casePath, w, flag);
    const { ejeRemanso } = await importKoi("js/koi/hidraulica/remanso.js");

    const secs = [...w.sections].sort((a, b) => a.station - b.station);
    const bi = secs.findIndex((s) => s.bridge);
    const bsec = secs[bi];
    const top = Math.max(w.deckTop_m, ...bsec.pts.map((p) => p.z)) + 50;
    const bridgePts = withPiers(bsec.pts, w.piers, top);
    const zInv = zMin(bsec.pts);
    // opening under the low chord, minus piers (for the pressure/weir routine)
    const openPts = bsec.pts.filter((p) => p.z < w.lowChord_m);
    const Bopen = openPts.length ? Math.max(...openPts.map((p) => p.s)) - Math.min(...openPts.map((p) => p.s)) : 0;
    const pierWidth = (w.piers ?? []).reduce((a, p) => a + p.width_m, 0);
    const kSections = secs.map((s, i) => ({
      station: s.station, nombre: s.name ?? (i === bi ? "puente" : `sección ${i + 1}`),
      pts: i === bi ? bridgePts : s.pts,
      n: koiRug(s.n ?? w.n, s.banks),
      ...(i === bi ? { puente: { Zlow: w.lowChord_m, Zcrest: w.deckTop_m, Bopen, pilas: pierWidth, Lw: w.deckLength_m ?? Bopen } } : {}),
    }));
    if (!w.downstream) flag("downstream_normal_depth", "condición de borde aguas abajo: altura normal con la pendiente media del lecho del tramo");
    const composite = secs.some((s) => isComposite(s.n ?? w.n));
    if (!composite) flag("single_n", "un solo n de Manning por sección (cauce y planicies con igual rugosidad)");
    const nBridge = bsec.n ?? w.n;

    const bed = w.bed;
    const cases = [], checks = [];
    for (const [kind, Q, T] of [["design", flows.design, flows.T.T_design], ["verification", flows.verification, flows.T.T_verification]]) {
      if (!num(Q)) continue;
      const prof = ejeRemanso(kSections, {
        Q, n: 0.035, Cc: w.Cc ?? 0.1, Ce: w.Ce ?? 0.3, regimen: w.regime ?? "auto",
        ...(num(w.downstream?.wse_m) ? { wseAguasAbajo: w.downstream.wse_m } : {}),
      });
      const at = prof.perfil[bi];
      const pr = at.puente ?? { regimen: "libre" };
      const wse = pr.WSE ?? at.WSE;
      const freeboard = w.lowChord_m - wse;
      if (pr.regimen !== "libre") flag("pressure_flow", `${kind}: el agua toca el bajo viga (${pr.regimen}); WSE por la rutina de presión/vertedero`);
      if (wse > w.deckTop_m) flag("overtopping", `${kind}: el agua supera la rasante del puente (${(wse - w.deckTop_m).toFixed(2)} m)`);
      const need = kind === "design" ? RP.freeboard_m.design : RP.freeboard_m.verification;
      checks.push({ id: `freeboard_${kind}`, label: `Revancha bajo viga con el caudal de ${kind === "design" ? "diseño" : "verificación"} (T = ${T})`,
        ok: freeboard >= need - 1e-9, value: freeboard, cmp: ">=", limit: need, unit: "m", source: `${MC_EDITION}, Tabla 3.702.2.B, nota ${kind === "design" ? "(3)" : "(4)"}` });

      // scour at the bridge section with the same T (note (1) of Tabla 3.702.2.B), free-surface geometry
      const st = strips(bsec.pts, Math.min(wse, w.lowChord_m), Q, w.strips ?? 12, nAtOf(nBridge, bsec.banks));
      const gen = st.map((s) => ({ ...s, ...generalScour(s, { T, D50_mm: bed.D50_mm, ks_mm: bed.D65_mm, D_neill_mm: bed.D_neill_mm, cohesive: bed.cohesive, gammaS: bed.gammaS, gammaMix: bed.gammaMix }) }));
      if (bed.cohesive) flag("neill_not_cohesive", "lecho cohesivo: el método de Neill no aplica (3.707.405(3))");
      const stripAt = (s) => gen.find((x) => s >= x.s0 && s <= x.s1) ?? gen.reduce((a, x) => (Math.abs(x.sMid - s) < Math.abs(a.sMid - s) ? x : a));
      const piers = (w.piers ?? []).map((p, i) => {
        const g = stripAt(p.s), V = g.h > 0 ? g.q / g.h : 0, F = V / Math.sqrt(9.81 * Math.max(g.h, 1e-6));
        const base = pierScourCircular(p.width_m, g.h, F);
        if (base.between) flag("pier_froude_between", `pila ${i + 1}, ${kind}: Froude ${F.toFixed(2)} entre 0,5 y 0,7; se toma la mayor entre BNSh y EDE`);
        const k = bed.cohesive ? { K: 1, factors: {}, noScour: false } : pierK({ ...p, D50_mm: bed.D50_mm, D84_mm: bed.D84_mm, spacing_m: p.spacing_m });
        if (k.noScour) flag("pier_no_scour", `pila ${i + 1}: b/D50 < 8, socavación local no observable según la Tabla 3.707.402.D`);
        const local = k.noScour ? 0 : k.K * base.value;
        return { pier: i + 1, s: p.s, width_m: p.width_m, h: g.h, V, F, Sc: base, K: k.K, factors: k.factors, local,
          generalLL: g.sLL, generalNeill: g.sNeill, totalLL: g.sLL + local, totalNeill: g.sNeill != null ? g.sNeill + local : null,
          bedAfterLL: g.zBed - g.sLL - local, bedAfterNeill: g.sNeill != null ? g.zBed - g.sNeill - local : null };
      });
      const abut = (w.abutments ?? []).map((a) => {
        const g = a.side === "left" ? gen[0] : gen[gen.length - 1];
        const V = g.h > 0 ? g.q / g.h : 0;
        const Vc = bed.cohesive ? null : criticalVelocity(Math.max(g.h, 0.05), bed.D50_mm, { ks_mm: bed.D65_mm });
        const r = abutmentScour({ L: a.length_m, h: Math.max(g.h, 0.05), V, Vc, type: a.type, skew_deg: a.skew_deg });
        return { side: a.side, length_m: a.length_m, h: g.h, V, Vc, ...r, general: g.sLL, total: r.value + g.sLL };
      });
      const split = at.reparto ? at.reparto.filter((x) => x.A > 0).map((x) => ({ zone: !num(x.desde) ? "left" : !num(x.hasta) ? "right" : "channel", n: x.n, A: x.A, Q: x.Q, V: x.V })) : null;
      cases.push({ kind, T, Q, wse, energy: at.E, velocity: at.V, froude: at.Fr, alpha: at.alfa, split, depth: wse - zInv, regime: pr.regimen, pressure: pr.regimen !== "libre" ? pr : null,
        freeboard, profile: prof.perfil.map((p) => ({ station: p.station, name: p.nombre, wse: p.WSE, energy: p.E, V: p.V, Fr: p.Fr })),
        strips: gen.map((g) => ({ s0: +g.s0.toFixed(2), s1: +g.s1.toFixed(2), h: g.h, q: g.q, zBed: g.zBed, sLL: g.sLL, sNeill: g.sNeill })),
        generalMaxLL: Math.max(...gen.map((g) => g.sLL)), generalMaxNeill: bed.cohesive ? null : Math.max(...gen.map((g) => g.sNeill)), piers, abutments: abut });
    }

    const used = { sections: secs.length, bridgeStation: bsec.station, n: w.n, ...(bsec.n != null ? { nBridge: bsec.n } : {}), lowChord_m: w.lowChord_m, deckTop_m: w.deckTop_m, piers: (w.piers ?? []).length, bed, flows: flows.source };
    const assumptions = ["flujo permanente 1D, paso estándar con pérdidas por contracción y expansión (koi-flow remanso.js)",
      composite ? "rugosidad por subsección (planicie izquierda, cauce, planicie derecha) con los bordes del cauce de cada sección: conducción subdividida y coeficiente α, como el 1D de HEC-RAS" : "un solo n por sección", "pilas como obstrucción sólida en la sección del puente (método de energía)", "socavación en aguas claras con transporte incipiente: condición más desfavorable (3.707.401)"];
    const src = `${MC_EDITION}, Tabla 3.702.2.B y 3.707.4; koi-flow remanso.js / puente_presion.js`;
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: src, inputs: used, assumptions });
    const values = [];
    for (const c of cases) {
      const s = c.kind === "design" ? "diseño" : "verificación";
      values.push(
        v(`q_${c.kind}`, `Caudal de ${s} (T = ${c.T})`, c.Q, "m3/s", flows.source.runId ? `corrida design_flow ${flows.source.runId}` : "dado en el caso"),
        v(`wse_${c.kind}`, `Nivel de agua en el puente, ${s}`, c.wse, "m", c.regime === "libre" ? "eje hidráulico 1D (energía)" : `presión/vertedero (${c.regime})`),
        v(`freeboard_${c.kind}`, `Revancha bajo viga, ${s}`, c.freeboard, "m", "cota de bajo viga − nivel de agua"),
        v(`velocity_${c.kind}`, `Velocidad media en el puente, ${s}`, c.velocity, "m/s", "Q / área en la sección del puente"),
        v(`scour_general_ll_${c.kind}`, `Socavación general máxima (Lischtvan-Lebediev), ${s}`, c.generalMaxLL, "m", `ec. 3.707.405(2).${bed.cohesive ? 8 : 7}, por franjas`),
        ...(c.generalMaxNeill != null ? [v(`scour_general_neill_${c.kind}`, `Socavación general máxima (Neill), ${s}`, c.generalMaxNeill, "m", "ecs. 3.707.405(2).4–5, por franjas")] : []),
        ...c.piers.flatMap((p) => [
          v(`scour_pier${p.pier}_local_${c.kind}`, `Socavación local en la pila ${p.pier}, ${s}`, p.local, "m", `${p.Sc.chosen} × K (K = ${p.K.toFixed(2)}), ec. 3.707.402(2).1`),
          v(`scour_pier${p.pier}_total_${c.kind}`, `Socavación total en la pila ${p.pier} (general LL + local), ${s}`, p.totalLL, "m", "Lischtvan-Lebediev en la franja de la pila + local"),
        ]),
        ...c.abutments.map((a) => v(`scour_abutment_${a.side}_${c.kind}`, `Socavación local en el estribo ${a.side === "left" ? "izquierdo" : "derecho"}, ${s}`, a.value, "m",
          a.chosen === "Melville" ? "Melville, ec. 3.707.403(1).1" : "mayor entre Melville y Liu (U. de Chile), ec. 3.707.403(2).3")),
      );
    }
    flag("no_hecras_check", "el eje hidráulico no está contrastado con un modelo HEC-RAS del mismo tramo");
    const fails = checks.filter((x) => !x.ok);
    return {
      op: "bridge",
      compliant: fails.length === 0,
      quality: "verify",
      flags,
      checks,
      values,
      warnings: [...fails.map((x) => `NO CUMPLE — ${x.label}: ${x.value.toFixed(3)} m, se exige ≥ ${x.limit} m`), ...flags.map((f) => f.message),
        "la socavación de diseño (cota de fundación) la adopta el ingeniero: el MC sugiere valores intermedios entre Neill y Lischtvan-Lebediev (3.707.405(3))"],
      bridge: used,
      cases,
    };
  },
};
