// Op `bridge` (HIDRO-CONTRACT §4.8): hydraulics of a bridge crossing for the design and
// verification flows (MC-V3 Tabla 3.702.2.B): water surface by a 1D standard-step profile
// (koi-flow remanso.js, with pressure/weir flow when the low chord is reached), freeboard
// (notes 3 and 4: 1,0 m design, 0,30 m verification) and scour with the same T (note 1):
// general (Lischtvan-Lebediev, Neill), piers and abutments (MC-V3 3.707.4).

import { readRun, defaultStore } from "../run-store.js";
import { returnPeriods } from "../mc/return-period.js";
import { MC, MC_EDITION } from "../mc/tables.js";
import { importKoi } from "../koi.js";
import { bridgeFromReach, lengthsError, coefError } from "../reach/reach.js";
import { strips, generalScour, pierScourCircular, pierK, abutmentScour, criticalVelocity } from "../hydraulics/scour.js";
import { contractionScour, pierScourHec18, abutmentFroehlich, abutmentHIRE, abutmentNCHRP, ABUTMENT_HEC18 } from "../hydraulics/hec18.js";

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
/** Friction slope between sections (HEC-RAS "Friction Slope Method" 1–4) → koi-flow name. */
export const FRICTION_SLOPE = { conveyance: "conduccion", arithmetic: "aritmetica", geometric: "geometrica", harmonic: "armonica" };
/** A HEC-RAS level: one number (the design case) or per case { design?, verification?, "<T>"? }. */
const okLevel = (v) => num(v) || (isObj(v) && Object.keys(v).length > 0 && Object.values(v).every(num));
/** Level for one case: by kind, then by its return period ("100", "T100", "T=100"); a bare number is the design case. */
const levelFor = (v, kind, T) => (v == null ? null : num(v) ? (kind === "design" ? v : null) : v[kind] ?? v[String(T)] ?? v[`T${T}`] ?? v[`T=${T}`] ?? null);
export const HECRAS_TOLERANCE_M = 0.10;

function checkHecras(h, e) {
  if (!isObj(h)) { e.push("hecrasCheck: { source, wse_m?, sections?, Q_m3s?, tolerance_m? } — levels of a HEC-RAS model of the same reach for the same flows"); return; }
  if (typeof h.source !== "string" || !h.source.trim()) e.push("hecrasCheck.source: where the HEC-RAS levels come from (model, plan, profile, file)");
  if (h.wse_m == null && h.sections == null) e.push("hecrasCheck: wse_m (level at the bridge) or sections ([{ name | station, wse_m }]), or both");
  if (h.wse_m != null && !okLevel(h.wse_m)) e.push('hecrasCheck.wse_m: m, one number (design case) or { design?, verification?, "<T>"? }');
  if (h.Q_m3s != null && !okLevel(h.Q_m3s)) e.push('hecrasCheck.Q_m3s: m³/s, one number (design case) or { design?, verification?, "<T>"? }');
  if (h.tolerance_m != null && !(num(h.tolerance_m) && h.tolerance_m > 0)) e.push("hecrasCheck.tolerance_m: m, > 0 (default 0.10)");
  if (h.sections != null && !(Array.isArray(h.sections) && h.sections.length && h.sections.every((x) => isObj(x) && (typeof x.name === "string" || num(x.station)) && okLevel(x.wse_m))))
    e.push("hecrasCheck.sections: [{ name (as in sections[].name) or station, wse_m }]");
}

const FRICTION_LABEL = { conveyance: "conducción media, Sf = ((Q1+Q2)/(K1+K2))² (por defecto en HEC-RAS)", arithmetic: "media aritmética de Sf", geometric: "media geométrica de Sf", harmonic: "media armónica de Sf" };

export const MAX_PROFILES = 20;
/** Name of an additional flow profile: its own, else its return period, else its flow. */
export const profileName = (p) => (typeof p.name === "string" && p.name.trim() ? p.name.trim() : num(p.T) ? `T=${p.T}` : `Q=${p.Q}`);
/**
 * The water surface profile. With the same reach length for channel and overbanks and one pair of
 * coefficients, it is koi-flow's standard step over the whole reach. When a section carries its own
 * reach lengths or coefficients, the same standard step marches pair by pair from the boundary, so each
 * pair uses its coefficients and, like HEC-RAS, its discharge-weighted reach length
 * L = (L_lob·Q̄_lob + L_ch·Q̄_ch + L_rob·Q̄_rob) / (Q̄_lob + Q̄_ch + Q̄_rob), with Q̄ the mean of both sections.
 * Returns the solver's result with `perfil[i].tramo` = { length, left, channel, right, Cc, Ce } of the reach downstream of i.
 */
export function solveProfile(ejeRemanso, kSections, secs, opts, Q) {
  const full = ejeRemanso(kSections, opts);
  const N = secs.length;
  const Cc0 = opts.Cc ?? 0.1, Ce0 = opts.Ce ?? 0.3;
  const reachOf = (i) => {
    const d = secs[i + 1].station - secs[i].station, L = secs[i].lengths ?? {};
    return { left: L.left ?? L.channel ?? d, channel: L.channel ?? d, right: L.right ?? L.channel ?? d, Cc: secs[i].Cc ?? Cc0, Ce: secs[i].Ce ?? Ce0 };
  };
  const custom = secs.slice(0, -1).some((s) => s.lengths || num(s.Cc) || num(s.Ce));
  if (!custom) {
    full.perfil.forEach((p, i) => { p.tramo = i < N - 1 ? { length: secs[i + 1].station - secs[i].station, ...reachOf(i) } : null; });
    return { ...full, custom: false };
  }
  const level = (p) => p.puente?.WSE ?? p.WSE;
  const rows = new Array(N);
  const sub = full.subcritico;
  const weighted = (r, a, b, ia, ib) => {
    if (r.left === r.channel && r.right === r.channel) return r.channel;
    const za = zonesOf(a, secs[ia].banks, Q), zb = zonesOf(b, secs[ib].banks, Q);
    const q = { left: (za.left.Q + zb.left.Q) / 2, channel: (za.channel.Q + zb.channel.Q) / 2, right: (za.right.Q + zb.right.Q) / 2 };
    const sum = q.left + q.channel + q.right;
    return sum > 0 ? (r.left * q.left + r.channel * q.channel + r.right * q.right) / sum : r.channel;
  };
  // one pair: `known` is the solved row at index ik, the unknown is at iu; the reach is the one downstream of min(ik, iu)
  const step = (iu, ik) => {
    const up = Math.min(iu, ik), r = reachOf(up);
    let L = r.channel, row = null;
    for (let it = 0; it < 12; it++) {
      const pair = ejeRemanso([{ ...kSections[up], station: 0 }, { ...kSections[up + 1], station: L }],
        { ...opts, Cc: r.Cc, Ce: r.Ce, regimen: sub ? "sub" : "super", ...(sub ? { wseAguasAbajo: level(rows[ik]) } : { wseAguasArriba: level(rows[ik]) }) });
      row = pair.perfil[sub ? 0 : 1];
      const Ln = weighted(r, row, rows[ik], iu, ik);
      if (Math.abs(Ln - L) < 0.005) { L = Ln; break; }
      L = Ln;
    }
    row.station = secs[iu].station;
    return { row, reach: { length: L, ...r } };
  };
  if (sub) {
    rows[N - 1] = { ...full.perfil[N - 1] };
    for (let i = N - 2; i >= 0; i--) { const s = step(i, i + 1); rows[i] = s.row; rows[i].tramo = s.reach; }
    rows[N - 1].tramo = null;
  } else {
    rows[0] = { ...full.perfil[0] };
    for (let i = 1; i < N; i++) { const s = step(i, i - 1); rows[i] = s.row; rows[i - 1].tramo = s.reach; }
    rows[N - 1].tramo = null;
  }
  return { ...full, perfil: rows, puente: rows.find((p) => p.puente)?.puente ?? null, custom: true };
}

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
      const le = lengthsError(s.lengths) ?? coefError(s);
      if (le) e.push(`sections[${i}].${le}`);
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
  if (isObj(w.bed) && w.bed.K3 != null && !(num(w.bed.K3) && w.bed.K3 >= 1.1 && w.bed.K3 <= 1.3)) e.push("bed.K3: HEC-18 bed condition factor, 1.1 (clear water, plane bed, small dunes) to 1.3 (large dunes), Table 7.3");
  if (w.downstream != null && !(isObj(w.downstream) && (num(w.downstream.wse_m) || (num(w.downstream.slope) && w.downstream.slope > 0)))) e.push("downstream: { wse_m } or { slope } (energy slope for normal depth at the last section, > 0)");
  if (w.Q != null && !(isObj(w.Q) && num(w.Q.design))) e.push("Q: { design, verification? } m³/s");
  if (w.deckWidth_m != null && !(num(w.deckWidth_m) && w.deckWidth_m > 0)) e.push("deckWidth_m: width of the deck along the flow, m (> 0); used by the HEC-RAS export");
  for (const k of ["Cc", "Ce"]) if (w[k] != null && !(num(w[k]) && w[k] >= 0 && w[k] <= 1)) e.push(`${k}: ${k === "Cc" ? "contraction" : "expansion"} coefficient, 0 to 1`);
  if (w.profiles != null) {
    if (!Array.isArray(w.profiles) || w.profiles.length > MAX_PROFILES) e.push(`profiles: up to ${MAX_PROFILES} more flow profiles [{ name?, T?, Q? }]`);
    else {
      const seen = new Set();
      w.profiles.forEach((p, i) => {
        if (!isObj(p) || !((num(p.Q) && p.Q > 0) || (num(p.T) && p.T > 1))) { e.push(`profiles[${i}]: { name?, Q } (m³/s, > 0) or { name?, T } (years; the flow comes from the adopted design_flow run)`); return; }
        if (p.Q != null && !(num(p.Q) && p.Q > 0)) e.push(`profiles[${i}].Q: m³/s, > 0`);
        if (p.T != null && !(num(p.T) && p.T > 1)) e.push(`profiles[${i}].T: return period, years`);
        if (p.name != null && (typeof p.name !== "string" || !p.name.trim() || p.name.length > 40)) e.push(`profiles[${i}].name: text, 1 to 40 characters`);
        const nm = profileName(p);
        if (seen.has(nm)) e.push(`profiles[${i}]: the name "${nm}" is repeated`);
        seen.add(nm);
      });
    }
  }
  if (w.hecrasCheck != null) checkHecras(w.hecrasCheck, e);
  if (w.approachSection != null && Array.isArray(w.sections)) {
    const bs = w.sections.find((s) => s.bridge)?.station;
    const ap = w.sections.find((s) => (typeof w.approachSection === "string" ? s.name === w.approachSection : s.station === w.approachSection));
    if (!ap || !(ap.station < bs)) e.push("approachSection: name (sections[].name) or station of a section upstream of the bridge — the HEC-18 approach section (HEC-RAS section 4)");
  }
  if (w.frictionSlope != null && !(w.frictionSlope in FRICTION_SLOPE)) e.push(`frictionSlope: ${Object.keys(FRICTION_SLOPE).join(" | ")} (friction slope between sections, default conveyance as in HEC-RAS)`);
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

export function flowsOf(caseData, casePath, w, flag) {
  const rp = returnPeriods({ type: "bridge", roadCategory: caseData.structure.roadCategory });
  const ad = caseData.adopted?.design_flow;
  if (ad?.runId) {
    let run;
    try { run = readRun(defaultStore(casePath), ad.runId); } catch (e) { reject([`adopted.design_flow.runId: ${e.message}`]); }
    if (run.manifest.op !== "design_flow" || run.manifest.status !== "ok" || !run.intact) reject([`adopted.design_flow.runId ${ad.runId}: not an intact, successful design_flow run`]);
    const q = (T) => run.result.values.find((v) => v.id === `q_design_T${T}`)?.value;
    if (q(rp.T_design) == null) reject([`run ${ad.runId} has no q_design_T${rp.T_design}`]);
    if (q(rp.T_verification) == null) flag("no_verification_flow", `la corrida ${ad.runId} no tiene q_design_T${rp.T_verification}`);
    return { design: q(rp.T_design), verification: q(rp.T_verification) ?? null, T: rp, source: { runId: ad.runId, justification: ad.justification }, at: q };
  }
  if (!w.Q) reject(["flows: adopt a design_flow run in adopted.design_flow { runId, justification } or give inputs.bridge.Q { design, verification }"]);
  flag("flows_manual", "caudales ingresados a mano, sin corrida de design_flow que los respalde");
  return { design: w.Q.design, verification: w.Q.verification ?? null, T: rp, source: { manual: true } };
}

export const HEC18_SRC = "FHWA HEC-18, Evaluating Scour at Bridges, 5.ª ed. (2012), FHWA-HIF-12-003, caps. 6–8";
const HEC18_ASSUMPTIONS = [
  "contraste con FHWA HEC-18 (5.ª ed.) con la misma hidráulica; en Chile la socavación de diseño la rige el MC-V3 3.707.4",
  "sección de aproximación (contracción y estribos): approachSection o, si no se da, la inmediatamente aguas arriba del puente; pilas con la franja de la sección inmediatamente aguas arriba; contracción por zona (cauce y planicies) con el reparto de caudal por conducción, como HEC-RAS",
  "lecho no cohesivo, Sg = 2,65; velocidad de caída de Ferguson y Church (2004) en lugar de la Figura 6.8",
];

/**
 * The rest of a section's row for the output tables (HEC-RAS "Profile Output Table" and "Cross Section
 * Output"): critical level, friction slope, flow area, top width, hydraulic radius, alpha, and area, top
 * width, flow and velocity by zone. All from the profile row the solver returned; nothing is recomputed
 * but the critical level, which the solver gives as a function of the section and the flow.
 */
function sectionTable(row, sec, ksec, Q, nivelCritico) {
  const r = (v, d = 4) => (num(v) ? +v.toFixed(d) : null);
  let crit = null;
  try { const zc = nivelCritico(ksec?.pts ?? sec.pts, Q, ksec?.inef); crit = num(zc) ? r(zc, 3) : null; } catch { /* a section the solver cannot bracket: no critical level */ }
  const z = zonesOf(row, sec.banks, Q);
  const zone = (x) => (x.A > 0 ? { A: r(x.A, 3), W: r(x.W, 3), Q: r(x.Q, 3), V: r(x.Q / x.A, 3) } : null);
  const t = row.tramo;
  return { crit, Sf: r(row.Sf, 6), A: r(row.A, 3), W: r(row.B, 3), R: r(row.R, 3), alpha: r(row.alfa ?? 1, 3),
    reach: t ? { length: r(t.length, 3), left: r(t.left, 3), channel: r(t.channel, 3), right: r(t.right, 3), Cc: t.Cc, Ce: t.Ce } : null,
    zones: { left: zone(z.left), channel: zone(z.channel), right: zone(z.right) } };
}

/** Areas, top widths and flows of a profile row by zone (left overbank, channel, right overbank); without banks it is all channel. */
function zonesOf(row, banks, Q) {
  const z = { left: { A: 0, W: 0, Q: 0 }, channel: { A: 0, W: 0, Q: 0 }, right: { A: 0, W: 0, Q: 0 } };
  if (!row.reparto?.length || !okBanks(banks)) { z.channel = { A: row.A, W: row.B, Q }; return z; }
  for (const x of row.reparto) {
    const s = num(x.desde) && num(x.hasta) ? (x.desde + x.hasta) / 2 : num(x.desde) ? x.desde + 1e-6 : num(x.hasta) ? x.hasta - 1e-6 : (banks[0] + banks[1]) / 2;
    const k = s < banks[0] ? "left" : s > banks[1] ? "right" : "channel";
    z[k].A += x.A; z[k].W += x.B; z[k].Q += x.Q;
  }
  return z;
}

/**
 * Conveyance tubes of a section at a level: thin vertical slices with K = h^(5/3)/n per unit width (the
 * "conveyance versus distance" of HEC-18 §8.2.2). `over(a, b)` gives the area and flow between two stations,
 * `at(s)` the depth and unit flow at a station; `sL`, `sR` the wet edges.
 */
function tubes(pts, wse, Q, nAt, m = 400) {
  const zAt = zAtOf(pts), s0 = pts[0].s, s1 = pts[pts.length - 1].s, ds = (s1 - s0) / m, sl = [];
  let K = 0;
  for (let i = 0; i < m; i++) { const a = s0 + i * ds, h = Math.max(0, wse - zAt(a + ds / 2)), k = h > 0 ? (Math.pow(h, 5 / 3) / nAt(a + ds / 2)) * ds : 0; sl.push({ a, b: a + ds, h, k }); K += k; }
  const wet = sl.filter((x) => x.h > 0);
  return {
    sL: wet[0]?.a ?? s0, sR: wet[wet.length - 1]?.b ?? s1,
    over(a, b) { let A = 0, q = 0; for (const x of sl) { const o = Math.min(b, x.b) - Math.max(a, x.a); if (o > 0) { A += x.h * o; q += (Q * x.k * (o / ds)) / K; } } return { A, Q: q }; },
    at(s) { const x = sl.find((y) => s >= y.a && s <= y.b) ?? sl[sl.length - 1]; return { h: x.h, q: x.h > 0 ? (Q * x.k) / (K * ds) : 0 }; },
  };
}

/**
 * FHWA HEC-18 (5th ed., 2012) scour with the hydraulics of the profile, as a contrast to MC-V3 3.707.4:
 * contraction scour (channel and each overbank with flow at the bridge, from the approach section), pier scour
 * with the depth and velocity of the strip of the section just upstream at the pier, and abutment scour (Froehlich,
 * or HIRE for L/ya > 25, with the flow the embankment obstructs in the approach section; and NCHRP 24-20, which
 * already includes the contraction scour).
 */
function hec18Contrast({ w, secs, bi, prof, Q, gen, piers, abut, nStrips }) {
  const bed = w.bed, D50_mm = bed.D50_mm;
  // approach section (HEC-RAS section 4): the given one, else the one just upstream of the bridge
  const given = w.approachSection == null ? -1 : secs.findIndex((s) => (typeof w.approachSection === "string" ? s.name === w.approachSection : s.station === w.approachSection));
  const ai = given >= 0 ? given : bi > 0 ? bi - 1 : null, ap = prof.perfil[ai ?? bi], apSec = secs[ai ?? bi], br = prof.perfil[bi], bsec = secs[bi];
  // the piers see the section just upstream of the bridge (HEC-RAS: the cross section just upstream, section 3)
  const ui = bi > 0 ? bi - 1 : bi, upSec = secs[ui], upRow = prof.perfil[ui];
  const z1 = zonesOf(ap, apSec.banks, Q), z2 = zonesOf(br, bsec.banks, Q);
  const contraction = {};
  for (const k of ["channel", "left", "right"]) {
    const a = z1[k], b = z2[k];
    if (!(a.A > 0 && a.W > 0 && a.Q > 0 && b.A > 0 && b.W > 0 && b.Q > 0)) continue;
    const inp = { y1: a.A / a.W, V1: a.Q / a.A, Q1: a.Q, W1: a.W, Q2: b.Q, W2: b.W, y0: b.A / b.W, S1: ap.Sf, D50_mm };
    contraction[k] = { ...inp, ...contractionScour(inp) };
  }
  const zoneAt = (s) => (okBanks(bsec.banks) ? (s < bsec.banks[0] ? "left" : s > bsec.banks[1] ? "right" : "channel") : "channel");
  const contrAt = (k) => contraction[k]?.value ?? contraction.channel?.value ?? 0;
  const apSt = strips(apSec.pts, ap.WSE, Q, nStrips, nAtOf(apSec.n ?? w.n, apSec.banks));
  const upSt = ui === (ai ?? bi) ? apSt : strips(upSec.pts, upRow.WSE, Q, nStrips, nAtOf(upSec.n ?? w.n, upSec.banks));
  const atStrip = (st, s) => st.find((x) => s >= x.s0 && s <= x.s1 && x.h > 0);
  const hp = (w.piers ?? []).map((p, i) => {
    const st = atStrip(upSt, p.s) ?? atStrip(gen, p.s) ?? gen.reduce((a, x) => (Math.abs(x.sMid - p.s) < Math.abs(a.sMid - p.s) ? x : a));
    const y1 = Math.max(st.h, 0.01), V1 = st.q / y1;
    const r = pierScourHec18({ a: p.width_m, L: p.length_m, y1, V1, shape: p.shape, skew_deg: p.skew_deg, K3: bed.K3, D50_mm, D84_mm: bed.D84_mm });
    const zone = zoneAt(p.s), contr = contrAt(zone);
    return { pier: i + 1, s: p.s, y1, V1, ...r, local: r.ys, zone, contraction: contr, total: contr + r.ys, mcLocal: piers[i]?.local ?? null, mcTotal: piers[i]?.totalLL ?? null };
  });
  const tb = tubes(apSec.pts, ap.WSE, Q, nAtOf(apSec.n ?? w.n, apSec.banks)), sL = tb.sL, sR = tb.sR;
  const ha = (w.abutments ?? []).map((a, j) => {
    const info = ABUTMENT_HEC18[a.type ?? "pared_vertical"] ?? { K1: 1, nchrp: "wingwall" };
    const left = a.side === "left", L = Math.min(a.length_m, sR - sL);
    const [z0, z1e] = left ? [sL, sL + L] : [sR - L, sR];
    // flow obstructed by the embankment: the approach section from its wet edge over the abutment length
    const ob = tb.over(z0, z1e);
    const ya = ob.A / L, Ve = ob.A > 0 ? ob.Q / ob.A : 0;
    let local = null;
    if (ya > 0) {
      if (a.length_m / ya > 25) {
        const t = tb.at(left ? z1e - 1e-6 : z0 + 1e-6);
        const r = abutmentHIRE({ y1: t.h, V1: t.h > 0 ? t.q / t.h : 0, K1: info.K1, skew_deg: a.skew_deg });
        local = { method: "HIRE", ys: r.ys, y1: t.h, Fr: r.Fr, K2: r.K2 };
      } else {
        const r = abutmentFroehlich({ L: a.length_m, ya, Ve, K1: info.K1, skew_deg: a.skew_deg });
        local = { method: "Froehlich", ys: r.ys, ya, Ve, Qe: ob.Q, Fr: r.Fr, K2: r.K2 };
      }
    }
    // NCHRP 24-20: condition (a) when the embankment covers ≥ 75 % of the floodplain (or there is none), else (b)
    const Bf = okBanks(apSec.banks) ? (left ? apSec.banks[0] - sL : sR - apSec.banks[1]) : 0;
    const side = left ? "left" : "right", ch1 = z1.channel, ch2 = z2.channel;
    const yCh2 = ch2.W > 0 ? ch2.A / ch2.W : br.A / br.B;
    let nchrp = null;
    const fp = z1[side];
    if (Bf > 0 && a.length_m / Bf < 0.75 && fp.W > 0 && fp.Q > 0) {
      const e = left ? gen[0] : gen[gen.length - 1], yf = e.h;
      const setback = okBanks(bsec.banks) ? Math.max(0, left ? bsec.banks[0] - e.s0 : e.s1 - bsec.banks[1]) : 0;
      const SBR = setback / yCh2, s2 = z2[side];
      const V = SBR < 5 || !(s2.A > 0) ? Q / br.A : s2.Q / s2.A;
      if (yf > 0) nchrp = { ...abutmentNCHRP({ condition: "b", type: info.nchrp, q1: fp.Q / fp.W, q2: V * yf, y0: yf, D50_mm }), Bf, SBR, q1: fp.Q / fp.W, q2: V * yf };
    } else if (ch1.W > 0 && ch1.Q > 0) {
      const q1 = ch1.Q / ch1.W, q2 = Q / br.B;
      nchrp = { ...abutmentNCHRP({ condition: "a", type: info.nchrp, q1, q2, y1: ch1.A / ch1.W, y0: yCh2 }), Bf, q1, q2 };
    }
    const contr = contrAt(side);
    return { side: a.side, length_m: a.length_m, K1: info.K1, nchrpType: info.nchrp, local, contraction: contr, total: local ? contr + local.ys : null, nchrp,
      mcLocal: abut[j]?.value ?? null, mcTotal: abut[j]?.total ?? null };
  });
  return { approach: ai != null ? { name: apSec.name ?? null, station: apSec.station, given: given >= 0 } : null, upstream: { name: upSec.name ?? null, station: upSec.station }, contraction, piers: hp, abutments: ha };
}

/** Where the bridge geometry came from when it is a HEC-RAS model (imported case or reach sections); null otherwise. */
function hecrasGeometry(w, reach) {
  const m = w.hecrasModel;
  if (isObj(m)) return [m.geometry, m.rs != null ? `RS ${m.rs}` : null].filter(Boolean).join(", ") || "importado";
  const hs = (reach?.sections ?? []).filter((s) => s.source === "hecras");
  if (hs.length) return [...new Set(hs.map((s) => s.provenance?.file).filter(Boolean))].join(", ") || "importado";
  return null;
}

/**
 * Our levels against HEC-RAS's for one case: at the bridge (wse_m) and at the reach sections given by
 * name or station. The reference difference is the bridge's or, without it, the nearest given section upstream.
 */
function compareHecras(h, { kind, T, Q, wse, secs, bi, prof }) {
  const tolerance = h.tolerance_m ?? HECRAS_TOLERANCE_M;
  const points = [], unmatched = [];
  const hb = levelFor(h.wse_m, kind, T);
  const bridge = num(hb) ? { ours: wse, hecras: hb, diff: wse - hb } : null;
  if (bridge) points.push({ where: "en el puente", name: secs[bi].name ?? null, station: secs[bi].station, ...bridge });
  for (const x of h.sections ?? []) {
    const lv = levelFor(x.wse_m, kind, T);
    if (!num(lv)) continue;
    const i = typeof x.name === "string" ? secs.findIndex((s) => s.name === x.name) : secs.findIndex((s) => Math.abs(s.station - x.station) < 0.01);
    if (i < 0) { unmatched.push(x.name ?? `estación ${x.station}`); continue; }
    const p = prof.perfil[i], ours = p.puente?.WSE ?? p.WSE;
    points.push({ where: `en ${secs[i].name ?? `la estación ${secs[i].station}`}`, name: secs[i].name ?? null, station: secs[i].station, ours, hecras: lv, diff: ours - lv });
  }
  if (!points.length) return { points, unmatched, tolerance };
  const sb = secs[bi].station;
  const up = points.filter((p) => p.station <= sb).sort((a, b) => b.station - a.station)[0];
  const ref = bridge ? points[0] : up ?? [...points].sort((a, b) => Math.abs(a.station - sb) - Math.abs(b.station - sb))[0];
  const worst = points.reduce((a, p) => (Math.abs(p.diff) > Math.abs(a.diff) ? p : a));
  const hq = levelFor(h.Q_m3s, kind, T);
  return { source: h.source, tolerance, bridge, points, ref, worst, maxAbs: Math.abs(worst.diff), ok: Math.abs(worst.diff) <= tolerance + 1e-9, unmatched,
    ...(num(hq) ? { hecrasQ: hq, flowDiff: (Q - hq) / hq } : {}) };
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
    /** Same as flag, but a second message for the same code is appended (one alert per code, every case in it). */
    const flagMore = (code, message) => { const f = flags.find((x) => x.code === code); if (f) f.message += `; ${message}`; else flags.push({ code, message }); };
    const flows = flowsOf(caseData, casePath, w, flag);
    const { ejeRemanso, nivelCritico } = await importKoi("js/koi/hidraulica/remanso.js");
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
    const frictionSlope = w.frictionSlope ?? "conveyance";

    const solve = (Q, tw) => solveProfile(ejeRemanso, kSections, secs, {
      Q, n: 0.035, Cc: w.Cc ?? 0.1, Ce: w.Ce ?? 0.3, regimen: w.regime ?? "auto", pendienteFriccion: FRICTION_SLOPE[frictionSlope],
      ...(num(tw) ? { wseAguasAbajo: tw } : {}),
    }, Q);
    const rowsOf = (prof, Q) => prof.perfil.map((p, i) => ({ station: p.station, name: p.nombre, bed: zMin(secs[i].pts), wse: p.puente?.WSE ?? p.WSE, energy: p.E, V: p.V, Fr: p.Fr,
      ...sectionTable(p, secs[i], kSections[i], Q, nivelCritico) }));
    const ownLengths = secs.slice(0, -1).some((s) => s.lengths), ownCoefs = secs.slice(0, -1).some((s) => num(s.Cc) || num(s.Ce));

    const bed = w.bed;
    const cases = [], checks = [];
    for (const [kind, Q, T] of [["design", flows.design, flows.T.T_design], ["verification", flows.verification, flows.T.T_verification]]) {
      if (!num(Q)) continue;
      const tw = tailwater(Q);
      const prof = solve(Q, tw);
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
      if (bed.cohesive) flag("hec18_not_cohesive", "lecho cohesivo: no se calcula el contraste con HEC-18 (sus ecuaciones son para lechos granulares)");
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
      const hecras = w.hecrasCheck ? compareHecras(w.hecrasCheck, { kind, T, Q, wse, secs, bi, prof }) : null;
      // FHWA HEC-18 with the same hydraulics: a contrast to the MC values above, never the design value
      const hec18 = bed.cohesive ? null : hec18Contrast({ w, secs, bi, prof, Q, gen, piers, abut, nStrips: w.strips ?? 12 });
      if (hec18 && hec18.approach == null) flag("hec18_no_approach", "HEC-18: el puente es la primera sección del tramo; la sección de aproximación es la del puente");
      cases.push({ kind, T, Q, wse, energy: at.E, velocity: at.V, froude: at.Fr, alpha: at.alfa, split, depth: wse - zInv, regime: pr.regimen, pressure: pr.regimen !== "libre" ? pr : null,
        freeboard, tailwater: prof.perfil[prof.perfil.length - 1].WSE, ...(others.length ? { otherBridges } : {}),
        profile: rowsOf(prof, Q),
        strips: gen.map((g) => ({ s0: +g.s0.toFixed(2), s1: +g.s1.toFixed(2), h: g.h, q: g.q, zBed: g.zBed, sLL: g.sLL, sNeill: g.sNeill })),
        generalMaxLL: Math.max(...gen.map((g) => g.sLL)), generalMaxNeill: bed.cohesive ? null : Math.max(...gen.map((g) => g.sNeill)), piers, abutments: abut,
        ...(hecras ? { hecras } : {}), ...(hec18 ? { hec18 } : {}) });
    }

    // more flow profiles: the same hydraulics for other flows, informative (no freeboard check, no scour)
    const profiles = [];
    for (const p of w.profiles ?? []) {
      const name = profileName(p);
      let Q = p.Q, source = "manual";
      if (!num(Q)) {
        Q = flows.at?.(p.T);
        if (!num(Q)) reject([`profiles "${name}": no flow for T = ${p.T} (${flows.source.runId ? `run ${flows.source.runId} has no q_design_T${p.T}` : "there is no adopted design_flow run"}); give its Q`]);
        source = `design_flow ${flows.source.runId}`;
      }
      const prof = solve(Q, tailwater(Q));
      const at = prof.perfil[bi], pr = at.puente ?? { regimen: "libre" }, wse = pr.WSE ?? at.WSE;
      profiles.push({ kind: "extra", name, ...(num(p.T) ? { T: p.T } : {}), Q, source, wse, energy: at.E, velocity: at.V, froude: at.Fr, alpha: at.alfa, depth: wse - zInv, regime: pr.regimen,
        freeboard: lowChord - wse, tailwater: prof.perfil[prof.perfil.length - 1].WSE, profile: rowsOf(prof, Q) });
    }

    const used = { sections: secs.length, bridgeStation: bsec.station, n: w.n, frictionSlope, ...(w.approachSection != null ? { approachSection: w.approachSection } : {}), ...(bsec.n != null ? { nBridge: bsec.n } : {}), lowChord_m: lowChord, deckTop_m: deckTop,
      ...(geo.opening ? { opening: geo.opening.map(([a, b]) => [+a.toFixed(3), +b.toFixed(3)]) } : {}), piers: (w.piers ?? []).length,
      ...(others.length ? { otherBridges: others.map((o) => ({ name: o.name, station: o.station, lowChord_m: o.lowChord_m, deckTop_m: o.deckTop_m })) } : {}),
      downstream: num(w.downstream?.wse_m) ? { wse_m: w.downstream.wse_m } : { slope: num(w.downstream?.slope) ? w.downstream.slope : Math.max(1e-4, bedSlope) }, bed, flows: flows.source,
      ...(fr.reach ? { fromReach: fr.reach } : {}), ...(isObj(w.hecrasModel) ? { hecrasModel: w.hecrasModel } : {}),
      ...(w.hecrasCheck ? { hecrasCheck: { source: w.hecrasCheck.source, tolerance_m: w.hecrasCheck.tolerance_m ?? HECRAS_TOLERANCE_M } } : {}) };
    const banksAll = secs.every((s) => okBanks(s.banks));
    const assumptions = ["flujo permanente 1D, paso estándar con pérdidas por contracción y expansión (koi-flow remanso.js)",
      `pendiente de fricción entre secciones: ${FRICTION_LABEL[frictionSlope]}`,
      ...(ownLengths ? ["distancias entre secciones por planicie izquierda, cauce y planicie derecha, ponderadas por el caudal de cada zona (promedio de ambas secciones), como HEC-RAS"] : []),
      ...(ownCoefs ? ["coeficientes de contracción y expansión propios de cada sección (rigen hasta la sección siguiente aguas abajo)"] : []),
      composite || banksAll ? "conducción subdividida en los bordes del cauce de cada sección y en cada cambio de n, con coeficiente α, como el 1D de HEC-RAS" : "un solo n por sección",
      "pilas como obstrucción sólida en la sección del puente (método de energía)", ...(w.deck ? ["tablero: donde el bajo viga toca el terreno la sección se cierra (terraplén y estribos); el resto es el vano"] : []),
      "socavación en aguas claras con transporte incipiente: condición más desfavorable (3.707.401)"];
    const src = `${MC_EDITION}, Tabla 3.702.2.B y 3.707.4; koi-flow remanso.js / puente_presion.js`;
    const v = (id, label, value, unit, method) => ({ id, label, value, unit, method, source: src, inputs: used, assumptions });
    const values = [];
    profiles.forEach((p, k) => values.push(
      v(`q_profile_${k + 1}`, `Caudal del perfil «${p.name}»`, p.Q, "m3/s", p.source === "manual" ? "dado en inputs.bridge.profiles" : `corrida ${p.source}`),
      v(`wse_profile_${k + 1}`, `Nivel de agua en el puente, perfil «${p.name}»`, p.wse, "m", p.regime === "libre" ? "eje hidráulico 1D (energía)" : `presión/vertedero (${p.regime})`),
      v(`freeboard_profile_${k + 1}`, `Revancha bajo viga, perfil «${p.name}» (informativa)`, p.freeboard, "m", "cota de bajo viga − nivel de agua")));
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
      // FHWA HEC-18 contrast: same hydraulics, other equations; it never replaces the MC values
      const h = c.hec18;
      if (h) {
        const hv = (id, label, value, method, extra = []) => ({ id, label: `${label} — contraste HEC-18`, value, unit: "m", method: `${method}; contraste, no valor de diseño (rige MC-V3 3.707.4)`,
          source: HEC18_SRC, inputs: used, assumptions: [...HEC18_ASSUMPTIONS, ...extra] });
        const ZN = { channel: "cauce", left: "planicie izquierda", right: "planicie derecha" };
        for (const [k, z] of Object.entries(h.contraction))
          values.push(hv(`scour_hec18_contraction${k === "channel" ? "" : `_${k}`}_${c.kind}`, `Socavación por contracción, ${ZN[k]}, ${s}`, z.value,
            z.regime === "live" ? `Laursen lecho vivo, ecs. 6.2–6.3 (k1 = ${z.liveBed.k1}), acotada por agua clara ec. 6.4 (§6.3 nota 8)` : "Laursen agua clara, ecs. 6.4–6.5",
            [`V aproximación ${z.V1.toFixed(2)} m/s ${z.regime === "live" ? ">" : "≤"} Vc ${z.Vc.toFixed(2)} m/s (ec. 6.1): ${z.regime === "live" ? "lecho vivo" : "agua clara"}`]));
        for (const p of h.piers)
          values.push(hv(`scour_hec18_pier${p.pier}_${c.kind}`, `Socavación local en la pila ${p.pier}, ${s}`, p.local,
            `${p.method}, K1 = ${p.K1}, K2 = ${p.K2.toFixed(2)}, K3 = ${p.K3}${p.wide ? `, Kw = ${p.Kw.toFixed(2)} (ec. 7.20–7.21)` : ""}`,
            [`y1 = ${p.y1.toFixed(2)} m y V1 = ${p.V1.toFixed(2)} m/s de la franja de la sección inmediatamente aguas arriba, en la estación de la pila`]));
        for (const a of h.abutments) {
          const sd = a.side === "left" ? "izquierdo" : "derecho";
          if (a.local) values.push(hv(`scour_hec18_abutment_${a.side}_${c.kind}`, `Socavación local en el estribo ${sd}, ${s}`, a.local.ys,
            a.local.method === "HIRE" ? "HIRE, ec. 8.2 (L/ya > 25)" : `Froehlich, ec. 8.1, K1 = ${a.K1}, Fr = ${a.local.Fr.toFixed(2)}`,
            ["largo del estribo L = length_m (proyectado normal al flujo); Froehlich pide el largo que bloquea flujo activo (L'), que es menor o igual: conservador"]));
          if (a.nchrp) values.push(hv(`scour_hec18_abutment_${a.side}_nchrp_${c.kind}`, `Socavación total en el estribo ${sd} (NCHRP 24-20), ${s}`, a.nchrp.ys,
            `NCHRP 24-20, condición (${a.nchrp.condition}), α${a.nchrp.condition === "a" ? "A" : "B"} = ${a.nchrp.alpha.toFixed(2)} con q2/q1 = ${a.nchrp.ratio.toFixed(2)} (Figura 8.${a.nchrp.condition === "a" ? (a.nchrpType === "spill" ? 9 : 10) : (a.nchrpType === "spill" ? 11 : 12)})`,
            ["incluye la socavación por contracción (no se suma); α leído de las curvas de diseño de HEC-18 digitalizadas (±0,02)",
              ...(a.nchrp.ratio < 1 ? ["q2/q1 < 1: el puente no concentra el caudal en el estribo; α en q2/q1 = 1"] : [])]));
        }
      }
    }
    // contrast with HEC-RAS: levels given for the same flows, or an accurate note of what is missing
    const hc = w.hecrasCheck, hcCases = cases.filter((c) => c.hecras?.points.length);
    const fromHecras = hecrasGeometry(w, fr.reach);
    for (const c of hcCases) {
      const s = c.kind === "design" ? "diseño" : "verificación", h = c.hecras;
      const hv = (id, label, value, method) => ({ id, label, value, unit: "m", method, source: `HEC-RAS: ${hc.source}`, inputs: { hecrasCheck: hc },
        assumptions: [`tolerancia ${h.tolerance} m`, ...(h.hecrasQ != null ? [`caudal de HEC-RAS ${h.hecrasQ} m³/s`] : [])] });
      if (h.bridge) values.push(hv(`wse_hecras_${c.kind}`, `Nivel de HEC-RAS en el puente, ${s}`, h.bridge.hecras, "dado en inputs.bridge.hecrasCheck.wse_m"));
      values.push(
        hv(`wse_hecras_diff_${c.kind}`, `Diferencia de nivel con HEC-RAS ${h.ref.where}, ${s}`, h.ref.diff, `nivel de este eje hidráulico − nivel de HEC-RAS ${h.ref.where}`),
        hv(`wse_hecras_maxdiff_${c.kind}`, `Máxima diferencia de nivel con HEC-RAS (${h.points.length} punto${h.points.length === 1 ? "" : "s"}), ${s}`, h.maxAbs, "máx |nivel de este eje − nivel de HEC-RAS| en el puente y las secciones dadas"));
      if (!h.ok) flagMore("hecras_mismatch", `${s}: el nivel difiere de HEC-RAS en ${h.worst.diff >= 0 ? "+" : ""}${h.worst.diff.toFixed(3)} m ${h.worst.where} (tolerancia ${h.tolerance} m): revise geometría, n, borde aguas abajo y caudal antes de adoptar`);
      if (h.hecrasQ != null && Math.abs(h.flowDiff) > 0.005) flagMore("hecras_flow_differs", `${s}: el caudal de HEC-RAS (${h.hecrasQ} m³/s) no es el de este caso (${+c.Q.toFixed(3)} m³/s); los niveles no son comparables`);
      if (h.unmatched.length) flag("hecras_sections_unmatched", `hecrasCheck.sections sin sección del tramo con ese nombre o estación: ${h.unmatched.join(", ")}`);
    }
    const missing = cases.filter((c) => !c.hecras?.points.length).map((c) => (c.kind === "design" ? "diseño" : "verificación"));
    if (!hcCases.length) flag("no_hecras_check", fromHecras
      ? `la geometría viene del modelo HEC-RAS (${fromHecras}), pero los niveles no se contrastaron con sus resultados: dé inputs.bridge.hecrasCheck con el nivel de HEC-RAS para el mismo caudal`
      : "el eje hidráulico no está contrastado con un modelo HEC-RAS del mismo tramo (inputs.bridge.hecrasCheck)");
    else if (missing.length) flag("hecras_check_partial", `sin nivel de HEC-RAS para el caso de ${missing.join(" y ")}: ese caso no está contrastado`);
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
      ...(profiles.length ? { profiles } : {}),
    };
  },
};
