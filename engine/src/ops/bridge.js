// Op `bridge` (HIDRO-CONTRACT §4.8): hydraulics of a bridge crossing for the design and
// verification flows (MC-V3 Tabla 3.702.2.B): water surface by a 1D standard-step profile
// (koi-flow remanso.js, with pressure/weir flow when the low chord is reached), freeboard
// (notes 3 and 4: 1,0 m design, 0,30 m verification) and scour with the same T (note 1):
// general (Lischtvan-Lebediev, Neill), piers and abutments (MC-V3 3.707.4).

import { readRun, defaultStore } from "../run-store.js";
import { returnPeriods } from "../mc/return-period.js";
import { MC, MC_EDITION } from "../mc/tables.js";
import { importKoi } from "../koi.js";
import { bridgeFromReach } from "../reach/reach.js";
import { strips, generalScour, pierScourCircular, pierK, abutmentScour, criticalVelocity } from "../hydraulics/scour.js";

const RP = MC.return_periods;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => Number.isFinite(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const zMin = (pts) => Math.min(...pts.map((p) => p.z));
const okN = (v) => num(v) && v > 0 && v < 0.3;
const isComposite = (n) => isObj(n) || Array.isArray(n);
const okComposite = (n) => isObj(n) && okN(n.channel) && (n.left == null || okN(n.left)) && (n.right == null || okN(n.right));
/** n by station (HEC-RAS #Mann): [{ s, n }] with s increasing; each n holds from its s to the next one. */
const okBreaks = (n) => Array.isArray(n) && n.length >= 1 && n.every((x, i) => isObj(x) && num(x.s) && okN(x.n) && (i === 0 || x.s > n[i - 1].s));
const okRug = (n) => okN(n) || okComposite(n) || okBreaks(n);
const okBanks = (b) => Array.isArray(b) && b.length === 2 && num(b[0]) && num(b[1]) && b[0] < b[1];
/** n at station s for breakpoints (the first n also holds left of the first breakpoint). */
const breakAt = (br, s) => { let v = br[0].n; for (const x of br) if (s >= x.s) v = x.n; return v; };

/**
 * Roughness of a section in koi-flow terms. As in HEC-RAS, the conveyance is always subdivided at the
 * bank stations when the section has them (even with one n), and at every change of n.
 */
function koiRug(n, banks) {
  const b = okBanks(banks) ? banks : null;
  if (typeof n === "number") return b ? { izq: n, cauce: n, der: n, sIzq: b[0], sDer: b[1] } : n;
  if (Array.isArray(n)) {
    const cuts = [...new Set([...n.slice(1).map((x) => x.s), ...(b ?? [])])].sort((x, y) => x - y);
    return { cortes: cuts, n: [n[0].n, ...cuts.map((c) => breakAt(n, c))] };
  }
  return { izq: n.left ?? n.channel, cauce: n.channel, der: n.right ?? n.channel, sIzq: banks[0], sDer: banks[1] };
}
/** n at station s of a section (for the scour strips). */
const nAtOf = (n, banks) => (s) => (typeof n === "number" ? n : Array.isArray(n) ? breakAt(n, s) : s < banks[0] ? n.left ?? n.channel : s > banks[1] ? n.right ?? n.channel : n.channel);
const zAtOf = (pts) => (s) => { for (let i = 1; i < pts.length; i++) if (s <= pts[i].s) { const a = pts[i - 1], b = pts[i]; return a.z + ((s - a.s) / ((b.s - a.s) || 1)) * (b.z - a.z); } return pts[pts.length - 1].z; };

const okDeck = (d) => Array.isArray(d) && d.length >= 2 && d.every((p, i) => isObj(p) && num(p.s) && num(p.low) && num(p.high) && p.low <= p.high && (i === 0 || p.s >= d[i - 1].s));
const okPiers = (p) => p == null || (Array.isArray(p) && p.every((x) => num(x.s) && num(x.width_m) && x.width_m > 0));
const okSide = (x) => x == null || (isObj(x) && num(x.s) && num(x.elev));

export function checkInputs(w) {
  const e = [];
  if (!isObj(w)) return ["inputs.bridge is required: { sections, lowChord_m, deckTop_m, bed, ... }"];
  if (!Array.isArray(w.sections) || w.sections.length < 2) e.push("sections: at least 2 cross sections [{ station, pts: [{s,z}], bridge? }], stations increasing downstream");
  else {
    w.sections.forEach((s, i) => {
      if (!num(s.station)) e.push(`sections[${i}].station: m, increasing downstream`);
      if (!Array.isArray(s.pts) || s.pts.length < 3 || !s.pts.every((p) => num(p.s) && num(p.z))) e.push(`sections[${i}].pts: ≥ 3 points { s, z }`);
      const n = s.n ?? w.n;
      if (s.n != null && !okRug(s.n)) e.push(`sections[${i}].n: number, { left, channel, right } or [{ s, n }] by station`);
      if (isObj(n) && !okBanks(s.banks))
        e.push(`sections[${i}].banks: [left bank station, right bank station] (m), needed with n by subsection`);
      else if (s.banks != null && !okBanks(s.banks)) e.push(`sections[${i}].banks: [left bank station, right bank station] (m)`);
      if (s.ineffective != null && !(isObj(s.ineffective) && okSide(s.ineffective.left) && okSide(s.ineffective.right) && (s.ineffective.left || s.ineffective.right)))
        e.push(`sections[${i}].ineffective: { left?: { s, elev }, right?: { s, elev } } — ineffective flow areas left of / right of s, below elev`);
      const ob = s.otherBridge;
      if (ob != null && !(isObj(ob) && (ob.deck != null ? okDeck(ob.deck) : num(ob.lowChord_m) && num(ob.deckTop_m)) && okPiers(ob.piers)))
        e.push(`sections[${i}].otherBridge: { deck: [{ s, low, high }] or lowChord_m and deckTop_m, piers? } — another bridge in the reach`);
      if (ob != null && s.bridge) e.push(`sections[${i}]: bridge and otherBridge in the same section`);
    });
    if (w.sections.filter((s) => s.bridge).length !== 1) e.push("sections: exactly one section must have bridge: true");
  }
  if (!okRug(w.n)) e.push("n: Manning coefficient of the reach — one value, { left, channel, right } with sections[].banks, or [{ s, n }] by station (Tabla 3.707.104 / 3.705.1.A)");
  if (w.deck != null && !okDeck(w.deck)) e.push("deck: [{ s, low, high }] — low chord and road crest across the bridge section, s non-decreasing (HEC-RAS deck/roadway)");
  if (!num(w.lowChord_m) && w.deck == null) e.push("lowChord_m: elevation of the underside of the deck (cota de bajo viga), m — or a deck profile");
  if (!num(w.deckTop_m) && w.deck == null) e.push("deckTop_m: elevation of the road crest over the bridge, m — or a deck profile");
  if (!okPiers(w.piers)) e.push("piers: [{ s, width_m, length_m?, shape?, skew_deg? }]");
  if (w.abutments != null && !(Array.isArray(w.abutments) && w.abutments.every((a) => ["left", "right"].includes(a.side) && num(a.length_m) && a.length_m > 0))) e.push('abutments: [{ side: "left"|"right", length_m, type?, skew_deg? }]');
  if (!isObj(w.bed)) e.push("bed: { D50_mm, D84_mm?, cohesive?, gammaS? } — bed material for scour");
  else if (w.bed.cohesive ? !num(w.bed.gammaS) : !(num(w.bed.D50_mm) && w.bed.D50_mm > 0)) e.push(w.bed.cohesive ? "bed.gammaS: dry unit weight, t/m³" : "bed.D50_mm: median size, mm");
  if (w.downstream != null && !(isObj(w.downstream) && (num(w.downstream.wse_m) || (num(w.downstream.slope) && w.downstream.slope > 0)))) e.push("downstream: { wse_m } or { slope } (energy slope for normal depth at the last section, > 0)");
  if (w.Q != null && !(isObj(w.Q) && num(w.Q.design))) e.push("Q: { design, verification? } m³/s");
  return e;
}

/** Section with a solid block over [a, b] up to `top` (its area and conveyance are taken out). */
function block(pts, a, b, top) {
  const zAt = zAtOf(pts);
  a = Math.max(a, pts[0].s); b = Math.min(b, pts[pts.length - 1].s);
  if (!(b > a)) return pts;
  const left = pts.filter((q) => q.s < a), right = pts.filter((q) => q.s > b);
  return [...left, { s: a, z: zAt(a) }, { s: a + 1e-6, z: top }, { s: b - 1e-6, z: top }, { s: b, z: zAt(b) }, ...right];
}

/** Bridge section with the piers as solid blocks (energy method: pier area and perimeter removed). */
function withPiers(pts, piers, top) {
  let out = pts.map((p) => ({ ...p }));
  for (const p of piers ?? []) out = block(out, p.s - p.width_m / 2, p.s + p.width_m / 2, top);
  return out;
}

/** Value of a deck profile (`low` or `high`) at s, null off the deck. Repeated stations are steps; at a step, the value right of it. */
function deckAt(deck, s, key) {
  if (s < deck[0].s || s > deck[deck.length - 1].s) return null;
  for (let i = 1; i < deck.length; i++) {
    const a = deck[i - 1], b = deck[i];
    if (s < b.s || i === deck.length - 1) return b.s === a.s ? b[key] : a[key] + ((s - a.s) / (b.s - a.s)) * (b[key] - a[key]);
  }
  return deck[deck.length - 1][key];
}

/**
 * Deck over the bridge section: wherever the low chord reaches the ground (road embankment, abutments,
 * a low deck at the sides) the section is closed up to the top; the opening is what is left. Returns the
 * closed section, the opening intervals, the opening's low chord (HEC-RAS "Min El Prs") and the road crest.
 */
function deckOpening(pts, deck, top) {
  const zAt = zAtOf(pts), sMin = pts[0].s, sMax = pts[pts.length - 1].s;
  const st = [...new Set([...pts.map((p) => p.s), ...deck.map((d) => d.s)].filter((s) => s >= sMin && s <= sMax))].sort((a, b) => a - b);
  // split each interval where the ground crosses the low chord
  const all = [];
  for (let i = 0; i < st.length - 1; i++) {
    const a = st[i], b = st[i + 1], ea = 1e-7 * (b - a);
    all.push(a);
    const la = deckAt(deck, a + ea, "low"), lb = deckAt(deck, b - ea, "low");
    if (la != null && lb != null) {
      const fa = la - zAt(a + ea), fb = lb - zAt(b - ea);
      if (fa * fb < 0) all.push(a + ea + (fa / (fa - fb)) * (b - a - 2 * ea));
    }
  }
  all.push(st[st.length - 1]);
  const runs = [];
  for (let i = 0; i < all.length - 1; i++) {
    const a = all[i], b = all[i + 1];
    if (b - a < 1e-9) continue;
    const m = (a + b) / 2, low = deckAt(deck, m, "low");
    const closed = low != null && low <= zAt(m) + 1e-6;
    const last = runs[runs.length - 1];
    if (last && last.closed === closed) last.b = b; else runs.push({ a, b, closed, lows: [] });
    if (!closed && low != null) runs[runs.length - 1].lows.push(low);
  }
  let out = pts;
  for (const r of runs.filter((x) => x.closed)) out = block(out, r.a, r.b, top);
  const open = runs.filter((x) => !x.closed);
  const lows = open.flatMap((x) => x.lows);
  return { pts: out, opening: open.map((x) => [x.a, x.b]), lowChord: lows.length ? Math.min(...lows) : Math.max(...deck.map((d) => d.low)),
    deckTop: Math.min(...deck.map((d) => d.high)), deckLength: Math.min(deck[deck.length - 1].s, sMax) - Math.max(deck[0].s, sMin) };
}

/**
 * Geometry of a bridge for the profile: section closed by the deck and the piers, and the koi-flow
 * pressure/weir spec. `spec` = { deck?, lowChord_m?, deckTop_m?, deckLength_m?, piers? }.
 */
function bridgeGeometry(pts, spec, top) {
  let g = { pts, opening: null, lowChord: spec.lowChord_m, deckTop: spec.deckTop_m, deckLength: spec.deckLength_m };
  if (spec.deck) {
    const d = deckOpening(pts, spec.deck, top);
    g = { pts: d.pts, opening: d.opening, lowChord: spec.lowChord_m ?? d.lowChord, deckTop: spec.deckTop_m ?? d.deckTop, deckLength: spec.deckLength_m ?? d.deckLength };
  }
  const closed = withPiers(g.pts, spec.piers, top);
  // opening under the low chord, minus piers (for the pressure/weir routine)
  const openPts = closed.filter((p) => p.z < g.lowChord);
  const Bopen = openPts.length ? Math.max(...openPts.map((p) => p.s)) - Math.min(...openPts.map((p) => p.s)) : 0;
  const pierWidth = (spec.piers ?? []).reduce((a, p) => a + p.width_m, 0);
  return { ...g, closed, Bopen, pierWidth, puente: { Zlow: g.lowChord, Zcrest: g.deckTop, Bopen, pilas: pierWidth, Lw: g.deckLength ?? Bopen } };
}

/** Ineffective flow areas in koi-flow terms: one trigger elevation for both sides (the higher one). */
function koiInef(ie, pts, flag, name) {
  if (!ie) return undefined;
  const elevs = [ie.left?.elev, ie.right?.elev].filter(num);
  if (elevs.length === 2 && elevs[0] !== elevs[1]) flag("ineffective_one_trigger", `${name}: áreas inefectivas con cotas distintas a cada lado; se usa la mayor para ambas`);
  return { sL: ie.left?.s ?? pts[0].s, sR: ie.right?.s ?? pts[pts.length - 1].s, elev: Math.max(...elevs) };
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
    // with fromReach the sections come from inputs.reach (§4.11), converted here so the case has one source
    const fr = bridgeFromReach(caseData);
    if (fr.errors.length) reject(fr.errors);
    const w = fr.w;
    const errs = checkInputs(w);
    if (errs.length) reject(errs);
    const flags = [...fr.flags];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const flows = flowsOf(caseData, casePath, w, flag);
    const { ejeRemanso } = await importKoi("js/koi/hidraulica/remanso.js");
    const { nivelNormal } = await importKoi("js/koi/hidraulica/manning.js");

    const secs = [...w.sections].sort((a, b) => a.station - b.station);
    const bi = secs.findIndex((s) => s.bridge);
    const bsec = secs[bi];
    const zTop = (s, spec) => Math.max(spec.deckTop_m ?? -Infinity, ...(spec.deck ?? []).map((d) => d.high), ...s.pts.map((p) => p.z)) + 50;
    const geo = bridgeGeometry(bsec.pts, w, zTop(bsec, w));
    const lowChord = geo.lowChord, deckTop = geo.deckTop;
    const bridgePts = geo.closed;
    const zInv = zMin(bsec.pts);
    const others = [];
    const kSections = secs.map((s, i) => {
      const name = s.name ?? (i === bi ? "puente" : `sección ${i + 1}`);
      const k = { station: s.station, nombre: name, pts: s.pts, n: koiRug(s.n ?? w.n, s.banks) };
      const inef = koiInef(s.ineffective, s.pts, flag, name);
      if (inef) k.inef = inef;
      if (i === bi) Object.assign(k, { pts: bridgePts, puente: geo.puente });
      else if (s.otherBridge) {
        const g = bridgeGeometry(s.pts, s.otherBridge, zTop(s, s.otherBridge));
        Object.assign(k, { pts: g.closed, puente: g.puente });
        others.push({ i, name, station: s.station, lowChord_m: g.lowChord, deckTop_m: g.deckTop, opening: g.opening });
      }
      return k;
    });
    if (others.length) flag("other_bridges", `otros puentes en el tramo (${others.map((o) => o.name).join(", ")}): entran al eje hidráulico, pero no se verifican aquí`);
    // downstream boundary: a given level, or normal depth with a given slope or with the reach's mean bed slope
    const last = secs[secs.length - 1], lastK = kSections[kSections.length - 1];
    const bedSlope = (zMin(secs[0].pts) - zMin(last.pts)) / ((last.station - secs[0].station) || 1);
    if (!w.downstream) {
      flag("downstream_normal_depth", "condición de borde aguas abajo: altura normal con la pendiente media del lecho del tramo");
      if (bedSlope < 1e-4) flag("downstream_flat_bed", `la pendiente media del lecho del tramo (${bedSlope.toExponential(2)}) es plana o adversa; la altura normal aguas abajo usa 1e-4: dé downstream.slope o downstream.wse_m`);
    }
    const tailwater = (Q) => (num(w.downstream?.wse_m) ? w.downstream.wse_m
      : num(w.downstream?.slope) ? nivelNormal(lastK.pts, { Q, n: lastK.n, J: w.downstream.slope }).WSE : undefined);
    const composite = secs.some((s) => isComposite(s.n ?? w.n));
    if (!composite) flag("single_n", "un solo n de Manning por sección (cauce y planicies con igual rugosidad)");
    const nBridge = bsec.n ?? w.n;

    const bed = w.bed;
    const cases = [], checks = [];
    for (const [kind, Q, T] of [["design", flows.design, flows.T.T_design], ["verification", flows.verification, flows.T.T_verification]]) {
      if (!num(Q)) continue;
      const tw = tailwater(Q);
      const prof = ejeRemanso(kSections, {
        Q, n: 0.035, Cc: w.Cc ?? 0.1, Ce: w.Ce ?? 0.3, regimen: w.regime ?? "auto",
        ...(num(tw) ? { wseAguasAbajo: tw } : {}),
      });
      const at = prof.perfil[bi];
      const pr = at.puente ?? { regimen: "libre" };
      const wse = pr.WSE ?? at.WSE;
      const freeboard = lowChord - wse;
      if (pr.regimen !== "libre") flag("pressure_flow", `${kind}: el agua toca el bajo viga (${pr.regimen}); WSE por la rutina de presión/vertedero`);
      if (wse > deckTop) flag("overtopping", `${kind}: el agua supera la rasante del puente (${(wse - deckTop).toFixed(2)} m)`);
      const otherBridges = others.map((o) => { const p = prof.perfil[o.i], r = p.puente ?? { regimen: "libre" }; return { name: o.name, station: o.station, wse: r.WSE ?? p.WSE, regime: r.regimen, lowChord_m: o.lowChord_m, freeboard: o.lowChord_m - (r.WSE ?? p.WSE) }; });
      const need = kind === "design" ? RP.freeboard_m.design : RP.freeboard_m.verification;
      checks.push({ id: `freeboard_${kind}`, label: `Revancha bajo viga con el caudal de ${kind === "design" ? "diseño" : "verificación"} (T = ${T})`,
        ok: freeboard >= need - 1e-9, value: freeboard, cmp: ">=", limit: need, unit: "m", source: `${MC_EDITION}, Tabla 3.702.2.B, nota ${kind === "design" ? "(3)" : "(4)"}` });

      // scour at the bridge section with the same T (note (1) of Tabla 3.702.2.B), free-surface geometry
      const st = strips(geo.pts, Math.min(wse, lowChord), Q, w.strips ?? 12, nAtOf(nBridge, bsec.banks));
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
      const zoneOf = (x) => {
        const s = num(x.desde) && num(x.hasta) ? (x.desde + x.hasta) / 2 : num(x.desde) ? x.desde + 1e-6 : x.hasta - 1e-6;
        if (okBanks(bsec.banks)) return s < bsec.banks[0] ? "left" : s > bsec.banks[1] ? "right" : "channel";
        return !num(x.desde) ? "left" : !num(x.hasta) ? "right" : "channel";
      };
      const split = at.reparto ? at.reparto.filter((x) => x.A > 0).map((x) => ({ zone: zoneOf(x), ...(num(x.desde) ? { from: x.desde } : {}), ...(num(x.hasta) ? { to: x.hasta } : {}), n: x.n, A: x.A, Q: x.Q, V: x.V })) : null;
      cases.push({ kind, T, Q, wse, energy: at.E, velocity: at.V, froude: at.Fr, alpha: at.alfa, split, depth: wse - zInv, regime: pr.regimen, pressure: pr.regimen !== "libre" ? pr : null,
        freeboard, tailwater: prof.perfil[prof.perfil.length - 1].WSE, ...(others.length ? { otherBridges } : {}),
        profile: prof.perfil.map((p, i) => ({ station: p.station, name: p.nombre, bed: zMin(secs[i].pts), wse: p.puente?.WSE ?? p.WSE, energy: p.E, V: p.V, Fr: p.Fr })),
        strips: gen.map((g) => ({ s0: +g.s0.toFixed(2), s1: +g.s1.toFixed(2), h: g.h, q: g.q, zBed: g.zBed, sLL: g.sLL, sNeill: g.sNeill })),
        generalMaxLL: Math.max(...gen.map((g) => g.sLL)), generalMaxNeill: bed.cohesive ? null : Math.max(...gen.map((g) => g.sNeill)), piers, abutments: abut });
    }

    const used = { sections: secs.length, bridgeStation: bsec.station, n: w.n, ...(bsec.n != null ? { nBridge: bsec.n } : {}), lowChord_m: lowChord, deckTop_m: deckTop,
      ...(geo.opening ? { opening: geo.opening.map(([a, b]) => [+a.toFixed(3), +b.toFixed(3)]) } : {}), piers: (w.piers ?? []).length,
      ...(others.length ? { otherBridges: others.map((o) => ({ name: o.name, station: o.station, lowChord_m: o.lowChord_m, deckTop_m: o.deckTop_m })) } : {}),
      downstream: num(w.downstream?.wse_m) ? { wse_m: w.downstream.wse_m } : { slope: num(w.downstream?.slope) ? w.downstream.slope : Math.max(1e-4, bedSlope) }, bed, flows: flows.source,
      ...(fr.reach ? { fromReach: fr.reach } : {}) };
    const banksAll = secs.every((s) => okBanks(s.banks));
    const assumptions = ["flujo permanente 1D, paso estándar con pérdidas por contracción y expansión (koi-flow remanso.js)",
      composite || banksAll ? "conducción subdividida en los bordes del cauce de cada sección y en cada cambio de n, con coeficiente α, como el 1D de HEC-RAS" : "un solo n por sección",
      "pilas como obstrucción sólida en la sección del puente (método de energía)", ...(w.deck ? ["tablero: donde el bajo viga toca el terreno la sección se cierra (terraplén y estribos); el resto es el vano"] : []),
      "socavación en aguas claras con transporte incipiente: condición más desfavorable (3.707.401)"];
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
