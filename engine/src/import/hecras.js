// HEC-RAS plain-text model import: geometry (*.g##) and steady flow (*.f##) files into the
// `inputs.bridge` shape of the `bridge` op (HIDRO-CONTRACT §4.8).
//
// HEC-RAS stores numeric tables in fixed-width fields of 8 characters (values may run into each
// other, e.g. "       0100.0001" is 0 and 100.0001), so tables are read by column, never by splitting on spaces.
// River stations decrease downstream; our stations increase downstream and are rebuilt from the
// main-channel reach lengths. What our model cannot represent is listed in `notes`.

import { parseCrs, fromUtm, axisLength, perpendicularLine, stationOfLine } from "../reach/geo.js";

const FW = 8;

/** Read `count` fixed-width numbers starting at line i. Returns { values, next }. */
function readFixed(lines, i, count, perLine = 10) {
  const values = [];
  while (values.length < count && i < lines.length) {
    const ln = lines[i++];
    for (let k = 0; k < perLine && values.length < count; k++) {
      const f = ln.slice(k * FW, (k + 1) * FW);
      if (!f.length) break;
      const t = f.trim();
      values.push(t === "" ? null : Number(t));
    }
  }
  return { values, next: i };
}

/**
 * GIS coordinate pairs (Reach XY, XS GIS Cut Line): fields of 16 characters, 4 per line; lines whose
 * fields do not parse are read by spaces. Never reads past a "key=" line.
 */
function readXY(lines, i, n) {
  const pts = [], want = 2 * n, vals = [];
  while (vals.length < want && i < lines.length && !lines[i].includes("=")) {
    const ln = lines[i++];
    const fixed = [];
    for (let k = 0; k < 4; k++) { const f = ln.slice(16 * k, 16 * (k + 1)).trim(); if (f) fixed.push(Number(f)); }
    vals.push(...(fixed.length && fixed.every(Number.isFinite) ? fixed : ln.trim().split(/s+/).filter(Boolean).map(Number)));
  }
  for (let k = 0; k + 1 < Math.min(vals.length, want); k += 2) if (Number.isFinite(vals[k]) && Number.isFinite(vals[k + 1])) pts.push([vals[k], vals[k + 1]]);
  return { pts, next: i };
}

const csv = (s) => s.split(",").map((x) => x.trim());
const numOr = (s, d = null) => (s == null || s.trim() === "" || !Number.isFinite(Number(s)) ? d : Number(s));
const rsKey = (rs) => String(rs).trim().replace(/\*$/, "");

/**
 * Parse a HEC-RAS geometry file.
 * @param {string} text
 * @returns {{ title: string|null, reaches: { river: string, reach: string, nodes: any[] }[] }}
 */
export function parseGeometry(text) {
  const lines = text.split(/\r?\n/);
  const out = { title: null, reaches: [] };
  let reach = null, node = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const kv = ln.match(/^([^=]+)=(.*)$/);
    const key = kv ? kv[1].trim() : ln.trim(), val = kv ? kv[2] : "";
    if (key === "Geom Title") out.title = val.trim();
    else if (key === "River Reach") {
      const [river, rch] = csv(val);
      reach = { river, reach: rch, nodes: [] };
      out.reaches.push(reach);
      node = null;
    } else if (key === "Type RM Length L Ch R") {
      const [type, rs, l, ch, r] = csv(val);
      const t = Number(type);
      node = { type: t === 1 ? "xs" : t === 3 ? "bridge" : t === 2 ? "culvert" : t === 4 ? "multiple_opening" : t === 5 ? "inline_structure" : t === 6 ? "lateral_structure" : `type_${t}`,
        rs: rsKey(rs), lengths: { lob: numOr(l), ch: numOr(ch), rob: numOr(r) } };
      if (!reach) { reach = { river: "", reach: "", nodes: [] }; out.reaches.push(reach); }
      reach.nodes.push(node);
    } else if (key === "Reach XY" && reach) {
      // GIS reach line, upstream to downstream: pairs x, y in fields of 16 characters, 4 per line
      const { pts, next } = readXY(lines, i + 1, parseInt(val, 10));
      reach.xy = pts;
      i = next - 1;
    } else if (!node) continue;
    else if (key === "XS GIS Cut Line") {
      const { pts, next } = readXY(lines, i + 1, parseInt(val, 10));
      node.cutLine = pts;
      i = next - 1;
    }
    else if (key === "#Sta/Elev") {
      const n = parseInt(val, 10);
      const { values, next } = readFixed(lines, i + 1, 2 * n);
      node.pts = [];
      for (let k = 0; k < n; k++) node.pts.push({ s: values[2 * k], z: values[2 * k + 1] });
      i = next - 1;
    } else if (key === "#Mann") {
      const n = parseInt(csv(val)[0], 10);
      const { values, next } = readFixed(lines, i + 1, 3 * n, 9);
      node.mann = [];
      for (let k = 0; k < n; k++) node.mann.push({ s: values[3 * k], n: values[3 * k + 1] });
      i = next - 1;
    } else if (key === "Bank Sta") node.banks = csv(val).map(Number);
    else if (key === "Exp/Cntr") { const [e, c] = csv(val).map(Number); node.expCntr = { exp: e, cntr: c }; }
    else if (key === "#XS Ineff") {
      const n = parseInt(csv(val)[0], 10);
      const { values, next } = readFixed(lines, i + 1, 3 * n, 9);
      node.ineffective = [];
      for (let k = 0; k < n; k++) node.ineffective.push({ s0: values[3 * k], s1: values[3 * k + 1], elev: values[3 * k + 2] });
      i = next - 1;
      if ((lines[i + 1] ?? "").startsWith("Permanent Ineff=")) {
        const flags = (lines[i + 2] ?? "").trim().split(/\s+/);
        node.ineffective.forEach((a, k) => (a.permanent = flags[k] === "T"));
        i += 2;
      }
    } else if (key === "#Block Obstruct") {
      const n = parseInt(csv(val)[0], 10);
      const { values, next } = readFixed(lines, i + 1, 3 * n, 9);
      node.blocked = [];
      for (let k = 0; k < n; k++) node.blocked.push({ s0: values[3 * k], s1: values[3 * k + 1], elev: values[3 * k + 2] });
      i = next - 1;
    } else if (key === "Levee") node.levee = val.trim();
    else if (key.startsWith("Deck Dist Width WeirC")) {
      const p = csv(lines[i + 1]);
      const nUp = parseInt(p[4], 10), nDn = parseInt(p[5], 10);
      let j = i + 2;
      const rd = (n) => { const r = readFixed(lines, j, n); j = r.next; return r.values; };
      const upS = rd(nUp), upHi = rd(nUp), upLo = rd(nUp), dnS = rd(nDn), dnHi = rd(nDn), dnLo = rd(nDn);
      const prof = (s, hi, lo) => s.map((x, k) => ({ s: x, high: hi[k], low: lo[k] }));
      node.deck = { dist: numOr(p[0], 0), width: numOr(p[1], 0), weirC: numOr(p[2]), skew: numOr(p[3], 0),
        up: prof(upS, upHi, upLo), dn: nDn ? prof(dnS, dnHi, dnLo) : prof(upS, upHi, upLo) };
      i = j - 1;
    } else if (key === "Pier Skew, UpSta & Num, DnSta & Num") {
      const p = csv(val);
      const nUp = parseInt(p[2], 10), nDn = parseInt(p[4], 10);
      let j = i + 1;
      const rd = (n) => { const r = readFixed(lines, j, n); j = r.next; return r.values; };
      const upW = rd(nUp), upZ = rd(nUp), dnW = rd(nDn), dnZ = rd(nDn);
      (node.piers ??= []).push({ skew: numOr(p[0], 0), up: { s: numOr(p[1]), widths: upW, elevs: upZ }, dn: { s: numOr(p[3]), widths: dnW, elevs: dnZ } });
      i = j - 1;
    } else if (key === "BR Coef") node.brCoef = csv(val);
  }
  return out;
}

/**
 * Parse a HEC-RAS steady flow file.
 * @param {string} text
 */
export function parseFlow(text) {
  const lines = text.split(/\r?\n/);
  const out = { title: null, profiles: [], flows: [], boundaries: [] };
  let nProf = 0, bc = null;
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([^=]+)=(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim(), val = kv[2];
    if (key === "Flow Title") out.title = val.trim();
    else if (key === "Number of Profiles") nProf = parseInt(val, 10);
    else if (key === "Profile Names") out.profiles = csv(val);
    else if (key === "River Rch & RM") {
      const [river, reach, rs] = csv(val);
      const { values, next } = readFixed(lines, i + 1, nProf || out.profiles.length);
      out.flows.push({ river, reach, rs: rsKey(rs), q: values });
      i = next - 1;
    } else if (key === "Boundary for River Rch & Prof#") {
      const [river, reach, prof] = csv(val);
      bc = { river, reach, profile: parseInt(prof, 10), up: {}, dn: {} };
      out.boundaries.push(bc);
    } else if (bc && /^(Up|Dn) /.test(key)) {
      const side = key.startsWith("Up") ? "up" : "dn", what = key.slice(3).trim();
      const v = numOr(val);
      if (what === "Type") bc[side].type = { 1: "known_ws", 2: "critical", 3: "normal_depth", 4: "rating_curve" }[v] ?? `type_${v}`;
      else if (what === "Slope") bc[side].slope = v;
      else if (what === "Known WS") bc[side].wse = v;
    }
  }
  return out;
}

/** n by station breakpoints (HEC-RAS #Mann) in our terms: { left, channel, right } when it lines up with the banks. */
function nOf(mann, banks, pts) {
  const m = (mann ?? []).filter((x) => x.n != null && x.n > 0);
  if (!m.length) return null;
  const s0 = Math.min(...pts.map((p) => p.s));
  if (m.length === 1) return m[0].n;
  if (banks && m.length === 3 && Math.abs(m[0].s - s0) < 1e-6 && Math.abs(m[1].s - banks[0]) < 1e-6 && Math.abs(m[2].s - banks[1]) < 1e-6)
    return { left: m[0].n, channel: m[1].n, right: m[2].n };
  return m.map((x) => ({ s: x.s, n: x.n }));
}

/** Ground raised over blocked obstructions (they take area and conveyance out up to their elevation). */
function applyBlocked(pts, blocked) {
  let out = pts.map((p) => ({ ...p }));
  for (const b of blocked ?? []) {
    const zAt = (s) => { for (let i = 1; i < out.length; i++) if (s <= out[i].s) { const u = out[i - 1], v = out[i]; return u.z + ((s - u.s) / ((v.s - u.s) || 1)) * (v.z - u.z); } return out[out.length - 1].z; };
    const inside = out.filter((q) => q.s > b.s0 && q.s < b.s1).map((q) => ({ s: q.s, z: Math.max(q.z, b.elev) }));
    out = [...out.filter((q) => q.s < b.s0), { s: b.s0, z: zAt(b.s0) }, { s: b.s0 + 1e-6, z: Math.max(zAt(b.s0), b.elev) }, ...inside,
      { s: b.s1 - 1e-6, z: Math.max(zAt(b.s1), b.elev) }, { s: b.s1, z: zAt(b.s1) }, ...out.filter((q) => q.s > b.s1)];
  }
  return out;
}

/** Ineffective flow areas in our terms: the left one touches the left end, the right one the right end. */
function ineffOf(areas, pts, notes, name) {
  if (!areas?.length) return null;
  const sMin = Math.min(...pts.map((p) => p.s)), sMax = Math.max(...pts.map((p) => p.s));
  const out = {};
  for (const a of areas) {
    if (a.s0 <= sMin + 1e-6) out.left = { s: a.s1, elev: a.elev };
    else if (a.s1 >= sMax - 1e-6) out.right = { s: a.s0, elev: a.elev };
    else notes.push(`${name}: ineffective area ${a.s0}–${a.s1} in the middle of the section is not imported`);
  }
  if (areas.some((a) => a.permanent)) notes.push(`${name}: permanent ineffective areas imported as normal ones (they turn effective above their elevation)`);
  return out.left || out.right ? out : null;
}

/** Pier width at the deck's upstream face: the widest entry (HEC-RAS lets the width vary with elevation). */
const pierOf = (p, length) => ({ s: p.up.s, width_m: Math.max(...p.up.widths.filter((w) => w != null)), ...(length ? { length_m: length } : {}), ...(p.skew ? { skew_deg: p.skew } : {}) });

/**
 * Build `inputs.bridge` from a parsed HEC-RAS geometry and steady flow.
 * @param {ReturnType<typeof parseGeometry>} geom
 * @param {ReturnType<typeof parseFlow>} [flow]
 * @param {{ river?: string, reach?: string, profile?: string|number, bridge?: string|number }} [opts]
 *   bridge: river station of the bridge to check (default the first one); the others in the reach go in as `otherBridge`.
 * @returns {{ bridge: any, notes: string[], map: { rs: string, station: number, kind: string }[], profile: string|null }}
 */
export function toBridgeCase(geom, flow, opts = {}) {
  const notes = [];
  const reach = geom.reaches.find((r) => (opts.river == null || r.river === opts.river) && (opts.reach == null || r.reach === opts.reach));
  if (!reach) throw new Error("hecras: reach not found in the geometry");
  if (geom.reaches.length > 1) notes.push(`geometry has ${geom.reaches.length} reaches; only ${reach.river}/${reach.reach} is imported`);
  const nodes = reach.nodes;
  const bridges = nodes.filter((n) => n.type === "bridge");
  if (!bridges.length) throw new Error("hecras: the reach has no bridge");
  const main = opts.bridge != null ? bridges.find((b) => b.rs === rsKey(opts.bridge)) : bridges[0];
  if (!main) throw new Error(`hecras: no bridge at RS ${opts.bridge} (bridges: ${bridges.map((b) => b.rs).join(", ")})`);
  for (const n of nodes) if (n.type !== "xs" && n.type !== "bridge") notes.push(`RS ${n.rs}: ${n.type} is not imported`);

  // stations from the main-channel lengths (HEC-RAS: length from each section to the next one downstream)
  const sections = [], map = [];
  let st = 0, lastXs = null, mainDeck = [], mainPiers = [], approach = null, mainWidth = 0;
  const exp = new Map(), cntr = new Map(), coef = new Map();
  for (const n of nodes) {
    if (n.type === "xs") {
      if (lastXs) st += lastXs.lengths.ch ?? 0;
      const { lob, ch, rob } = n.lengths;
      const name = `RS ${n.rs}`;
      const pts = n.blocked ? applyBlocked(n.pts, n.blocked) : n.pts;
      const sec = { station: +st.toFixed(4), name, pts };
      // overbank reach lengths that differ from the channel's go with the section (the op weights them by flow, like HEC-RAS)
      if (ch > 0 && ((lob > 0 && Math.abs(lob - ch) > 0.005) || (rob > 0 && Math.abs(rob - ch) > 0.005)))
        sec.lengths = { left: lob > 0 ? lob : ch, channel: ch, right: rob > 0 ? rob : ch };
      if (n.expCntr && Number.isFinite(n.expCntr.exp) && Number.isFinite(n.expCntr.cntr)) coef.set(sec, n.expCntr);
      if (n.banks) sec.banks = n.banks;
      const nn = nOf(n.mann, n.banks, n.pts);
      if (nn != null) sec.n = nn;
      if (Array.isArray(nn) && n.banks && nn.some((x) => x.s > n.banks[0] + 1e-6 && x.s < n.banks[1] - 1e-6))
        notes.push(`${name}: n changes inside the main channel; the conveyance is subdivided at each change (HEC-RAS may lump the channel into a composite n)`);
      const ie = ineffOf(n.ineffective, n.pts, notes, name);
      if (ie) sec.ineffective = ie;
      if (n.levee) notes.push(`${name}: levees are not imported`);
      if (n.expCntr) { exp.set(n.expCntr.exp, (exp.get(n.expCntr.exp) ?? 0) + 1); cntr.set(n.expCntr.cntr, (cntr.get(n.expCntr.cntr) ?? 0) + 1); }
      sections.push(sec);
      map.push({ rs: n.rs, station: sec.station, kind: "xs" });
      lastXs = n;
    } else if (n.type === "bridge") {
      if (!lastXs) throw new Error(`hecras: bridge RS ${n.rs} has no cross section upstream`);
      const up = sections[sections.length - 1];
      const L = lastXs.lengths.ch ?? 0, d = n.deck ?? { dist: 0, width: 0, up: [] };
      // the bridge section sits at mid-deck, with the ground of the section upstream (HEC-RAS copies it to the upstream face)
      let at = up.station + (d.dist ?? 0) + (d.width ?? 0) / 2;
      if (!(at > up.station && at < up.station + L)) at = up.station + L / 2;
      const sec = { station: +at.toFixed(4), name: `RS ${n.rs} (puente)`, pts: up.pts };
      // the reach of the section upstream is cut in two by the bridge section: both halves keep its coefficients,
      // and its overbank lengths cannot be split between them
      if (coef.has(up)) coef.set(sec, coef.get(up));
      if (up.lengths) { notes.push(`${up.name}: overbank reach lengths (${up.lengths.left}/${up.lengths.channel}/${up.lengths.right}) across the bridge are not imported; the channel length is used there`); delete up.lengths; }
      if (up.banks) sec.banks = up.banks;
      if (up.n != null) sec.n = up.n;
      const deck = d.up.filter((p) => p.s != null).map((p) => ({ s: p.s, low: p.low, high: p.high }));
      const piers = (n.piers ?? []).map((p) => pierOf(p, d.width));
      if (n === main) {
        sec.bridge = true; mainDeck = deck; mainPiers = piers; mainWidth = d.width ?? 0;
        // HEC-RAS bridge layout: the cross section just upstream is the bounding one (section 3); the one before it is the approach (section 4)
        const ups = map.filter((m) => m.kind === "xs");
        if (ups.length >= 2) approach = `RS ${ups[ups.length - 2].rs}`;
      }
      else sec.otherBridge = { deck, ...(piers.length ? { piers } : {}), deckLength_m: deckLength(deck, up.pts), ...(d.width > 0 ? { deckWidth_m: d.width } : {}) };
      if ((n.deck?.dn ?? []).some((p, k) => d.up[k] && (p.s !== d.up[k].s || p.low !== d.up[k].low))) notes.push(`RS ${n.rs}: the downstream deck face differs from the upstream one; the upstream face is used`);
      if ((n.piers ?? []).some((p) => p.up.s !== p.dn.s)) notes.push(`RS ${n.rs}: piers are skewed between faces; the upstream station is used`);
      sections.push(sec);
      map.push({ rs: n.rs, station: sec.station, kind: n === main ? "bridge" : "otherBridge" });
    }
  }
  const mode = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  // the most common pair is the reach's; a section with another pair carries its own
  if (exp.size > 1 || cntr.size > 1) {
    const e0 = mode(exp), c0 = mode(cntr);
    for (const [sec, x] of coef) if (x.exp !== e0 || x.cntr !== c0) { sec.Ce = x.exp; sec.Cc = x.cntr; }
  }

  const b = sections.find((s) => s.bridge), deck = mainDeck, piers = mainPiers;
  const nMain = sections[0].n;
  const w = {
    sections,
    n: typeof nMain === "number" ? nMain : nMain?.channel ?? (Array.isArray(nMain) ? nMain[0].n : 0.035),
    deck,
    deckLength_m: deckLength(deck, b.pts),
    ...(mainWidth > 0 ? { deckWidth_m: mainWidth } : {}),
    ...(piers.length ? { piers } : {}),
    ...(exp.size ? { Ce: mode(exp), Cc: mode(cntr) } : {}),
    ...(approach ? { approachSection: approach } : {}),
  };

  let profile = null;
  if (flow) {
    const pi = opts.profile == null ? 0 : typeof opts.profile === "number" ? opts.profile : flow.profiles.indexOf(String(opts.profile));
    if (pi < 0 || pi >= Math.max(flow.profiles.length, 1)) throw new Error(`hecras: profile ${opts.profile} not in the flow file (${flow.profiles.join(", ")})`);
    const fl = flow.flows.filter((f) => f.river === reach.river && f.reach === reach.reach);
    if (fl.length) {
      w.Q = { design: fl[0].q[pi] };
      if (fl.some((f) => f.q[pi] !== fl[0].q[pi])) notes.push("the flow changes along the reach; the upstream flow is used for the whole reach");
    }
    const bc = flow.boundaries.find((x) => x.river === reach.river && x.reach === reach.reach && x.profile === pi + 1) ?? flow.boundaries[0];
    if (bc?.dn?.type === "normal_depth" && Number.isFinite(bc.dn.slope)) w.downstream = { slope: bc.dn.slope };
    else if (bc?.dn?.type === "known_ws" && Number.isFinite(bc.dn.wse)) w.downstream = { wse_m: bc.dn.wse };
    else if (bc?.dn?.type) notes.push(`downstream boundary "${bc.dn.type}" is not imported; the op uses normal depth`);
    profile = flow.profiles[pi] ?? null;
    // the other profiles of the flow file come along as informative flow profiles
    const more = fl.length ? flow.profiles.map((name, k) => ({ name: String(name).slice(0, 40), Q: fl[0].q[k] })).filter((x, k) => k !== pi && x.name && Number.isFinite(x.Q) && x.Q > 0) : [];
    if (more.length > 20) notes.push(`the flow file has ${more.length + 1} profiles; the first 20 besides "${profile}" are imported`);
    const seen = new Set();
    const uniq = more.filter((x) => (seen.has(x.name) ? false : (seen.add(x.name), true))).slice(0, 20);
    if (uniq.length) w.profiles = uniq;
  }
  return { bridge: w, notes, map, profile };
}

/**
 * Parse the water surface elevations of a RAS GIS export (`*.RASexport.sdf`, "File > Export GIS Data"):
 * header profile names and, per cross section, STREAM ID, REACH ID, STATION (the RS) and WATER ELEVATION
 * (one value per profile, comma separated). Bridges are not in the export, only cross sections.
 * @param {string} text
 * @returns {{ version: string|null, profiles: string[], sections: { river: string, reach: string, rs: string, wse: (number|null)[] }[] }}
 */
export function parseSdf(text) {
  const lines = text.split(/\r?\n/);
  const out = { version: null, profiles: [], sections: [] };
  let cur = null, inXs = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const ver = t.match(/^#.*HEC-RAS Version\s+(\S+)/i);
    if (ver) out.version = ver[1];
    if (/^PROFILE NAMES:/i.test(t)) {
      const rest = t.slice(t.indexOf(":") + 1).trim();
      if (rest) out.profiles.push(...csv(rest).filter(Boolean));
      else for (let j = i + 1; j < lines.length && !/:/.test(lines[j]); j++) if (lines[j].trim()) out.profiles.push(lines[j].trim());
    } else if (/^BEGIN CROSS-SECTIONS:/i.test(t)) inXs = true;
    else if (/^END CROSS-SECTIONS:/i.test(t)) inXs = false;
    else if (inXs && /^CROSS-SECTION:$/i.test(t)) cur = { river: "", reach: "", rs: "", wse: [] };
    else if (cur && /^STREAM ID:/i.test(t)) cur.river = t.slice(t.indexOf(":") + 1).trim();
    else if (cur && /^REACH ID:/i.test(t)) cur.reach = t.slice(t.indexOf(":") + 1).trim();
    else if (cur && /^STATION:/i.test(t)) cur.rs = rsKey(t.slice(t.indexOf(":") + 1));
    else if (cur && /^WATER ELEVATION:/i.test(t)) cur.wse = csv(t.slice(t.indexOf(":") + 1)).map((x) => numOr(x));
    else if (cur && /^END:$/i.test(t)) { out.sections.push(cur); cur = null; }
  }
  return out;
}

/**
 * `inputs.bridge.hecrasCheck` from a RAS GIS export: the HEC-RAS level at every cross section of the
 * reach, by section name ("RS <station>", as the import names them), for the profiles mapped to the
 * cases (`profiles: { design: "T=100", verification: "T=150" }`; default the first profile as design).
 * The export has no bridge rows: the level at the bridge itself (HEC-RAS "BR U") is given by hand.
 * @param {string} text @param {{ profiles?: Record<string, string>, river?: string, reach?: string, file?: string }} [opts]
 */
export function hecrasCheckFromSdf(text, opts = {}) {
  const sdf = parseSdf(text), notes = [];
  const want = opts.profiles ?? (sdf.profiles[0] ? { design: sdf.profiles[0] } : {});
  const idx = Object.fromEntries(Object.entries(want).map(([k, p]) => [k, sdf.profiles.indexOf(String(p))]));
  for (const [k, i] of Object.entries(idx)) if (i < 0) notes.push(`resultados HEC-RAS: el perfil "${want[k]}" (${k}) no está en el archivo (${sdf.profiles.join(", ")})`);
  const same = (a, b) => a == null || a === "" || b == null || a.trim() === String(b).trim();
  const secs = sdf.sections.filter((s) => same(opts.river, s.river) && same(opts.reach, s.reach));
  const sections = secs.map((s) => {
    const lv = Object.fromEntries(Object.entries(idx).filter(([, i]) => i >= 0 && Number.isFinite(s.wse[i])).map(([k, i]) => [k, s.wse[i]]));
    return Object.keys(lv).length ? { name: `RS ${s.rs}`, wse_m: lv } : null;
  }).filter(Boolean);
  if (!sections.length) { notes.push("resultados HEC-RAS: el archivo no trae niveles para el tramo y los perfiles pedidos"); return { check: null, notes, sdf }; }
  const prof = Object.entries(want).filter(([k]) => idx[k] >= 0).map(([k, p]) => `${k === "design" ? "diseño" : k === "verification" ? "verificación" : k} ${p}`).join(", ");
  return {
    check: { source: `${opts.file ?? "exportación GIS de HEC-RAS"}${sdf.version ? ` (HEC-RAS ${sdf.version})` : ""}, perfiles ${prof}, ${sections.length} secciones`, sections },
    notes, sdf,
  };
}

/**
 * A bridge case from a HEC-RAS model (what `nxh import hecras` writes): `inputs.bridge` from the
 * geometry and, if given, the steady flow. With `base` (an existing case), only `inputs.bridge` is
 * replaced and everything else is kept. What the import cannot fill (pier shape, abutments, bed
 * material, road category) is listed in `todo`; what the model has and we cannot represent, in `notes`.
 * @param {string} geomText @param {string|null} flowText
 * `inputs.bridge.hecrasModel` records the model the geometry came from. With `results` (the text of a RAS
 * GIS export of the same model), `inputs.bridge.hecrasCheck` gets HEC-RAS's levels at the reach sections
 * (`resultsProfiles` maps cases to profiles; default the imported profile as the design case).
 * @param {{ river?: string, reach?: string, profile?: string|number, bridge?: string|number, base?: any, caseTag?: string, source?: { geometry: string, flow?: string|null },
 *   results?: string, resultsFile?: string, resultsProfiles?: Record<string, string> }} [opts]
 */
export function hecrasCase(geomText, flowText, opts = {}) {
  const geom = parseGeometry(geomText);
  const flow = flowText ? parseFlow(flowText) : null;
  const { bridge, notes, map, profile } = toBridgeCase(geom, flow, opts);
  const reach = geom.reaches.find((r) => (opts.river == null || r.river === opts.river) && (opts.reach == null || r.reach === opts.reach));
  const base = opts.base ? structuredClone(opts.base) : null;
  const prev = base?.inputs?.bridge ?? {};
  // engineer's data the model does not carry survive a re-import
  for (const k of ["bed", "abutments", "skew_deg"]) if (prev[k] != null && bridge[k] == null) bridge[k] = prev[k];
  if (Array.isArray(prev.piers) && Array.isArray(bridge.piers) && prev.piers.length === bridge.piers.length)
    bridge.piers = bridge.piers.map((p, i) => ({ ...p, ...(prev.piers[i].shape ? { shape: prev.piers[i].shape } : {}), ...(prev.piers[i].Ks != null ? { Ks: prev.piers[i].Ks } : {}) }));
  const c = base ?? {
    contract: opts.caseTag ?? "hidro/0.1",
    name: geom.title ? `Puente ${geom.title}` : "Puente (modelo HEC-RAS)",
    structure: { type: "bridge" },
    inputs: {},
  };
  // provenance of the geometry: the bridge op says "geometry from HEC-RAS" when its levels are not contrasted
  const rs = map.find((m) => m.kind === "bridge")?.rs ?? null;
  bridge.hecrasModel = { ...(opts.source?.geometry ? { geometry: opts.source.geometry } : {}), ...(opts.source?.flow ? { flow: opts.source.flow } : {}),
    ...(profile ? { profile } : {}), river: reach?.river ?? null, reach: reach?.reach ?? null, rs };
  // HEC-RAS levels of the same model (RAS GIS export, *.RASexport.sdf) → hecrasCheck at the reach sections
  if (opts.results) {
    const hc = hecrasCheckFromSdf(opts.results, { profiles: opts.resultsProfiles ?? (profile ? { design: profile } : undefined), river: reach?.river, reach: reach?.reach, file: opts.resultsFile });
    if (hc.check) bridge.hecrasCheck = hc.check;
    notes.push(...hc.notes);
  }
  c.inputs = { ...(c.inputs ?? {}), bridge };
  const todo = [];
  if (!c.structure?.roadCategory) todo.push("structure.roadCategory (primary/collector): fija el T de diseño y verificación del puente (Tabla 3.702.2.B)");
  if (!bridge.bed) todo.push("inputs.bridge.bed { D50_mm, D84_mm }: lecho para la socavación");
  if (bridge.piers?.some((p) => !p.shape)) todo.push("inputs.bridge.piers[].shape: forma de las pilas (Tabla 3.707.402.A); el modelo HEC-RAS no la trae");
  if (!bridge.abutments) todo.push("inputs.bridge.abutments: estribos (lado, largo, tipo) para su socavación");
  if (!c.adopted?.design_flow && !bridge.Q) todo.push("caudales: adopte una corrida design_flow o dé inputs.bridge.Q");
  return {
    caseData: c, notes, map, profile, todo,
    model: { title: geom.title, river: reach?.river ?? null, reach: reach?.reach ?? null, flowTitle: flow?.title ?? null, profiles: flow?.profiles ?? [],
      bridges: (reach?.nodes ?? []).filter((n) => n.type === "bridge").map((n) => n.rs), ...(opts.source ? { source: opts.source } : {}) },
  };
}

/** Length of the deck across the section (weir length when the road is overtopped). */
function deckLength(deck, pts) {
  if (!deck?.length) return undefined;
  const s0 = Math.max(deck[0].s, Math.min(...pts.map((p) => p.s))), s1 = Math.min(deck[deck.length - 1].s, Math.max(...pts.map((p) => p.s)));
  return +(s1 - s0).toFixed(3);
}

/**
 * A reach for the map (`inputs.reach`, HIDRO-CONTRACT §4.11) from a HEC-RAS text model, with the bridge
 * as `inputs.bridge.fromReach`. Stations are the model's (channel reach lengths), so the hydraulics are
 * the model's. Placement on the map:
 *  - with GIS data (XS GIS Cut Line, Reach XY) and the model's `crs` (UTM: "EPSG:32719", "UTM 19S"):
 *    each section on its cut line, the axis on the reach line (or through the cut lines' midpoints);
 *  - without it: each section perpendicular to the drawn `axis` at its station, as wide as its points,
 *    with the middle of its banks (or its lowest point) on the axis.
 * The bridge nodes (no cut line in the model) go perpendicular to the axis at their station.
 * @param {string} geomText @param {string|null} flowText
 * @param {{ crs?: string|null, axis?: number[][]|null, bridge?: string|number, profile?: string|number, river?: string, reach?: string,
 *   base?: any, caseTag?: string, source?: { geometry: string, sha256?: string, flow?: string|null } }} opts
 */
export function hecrasReachCase(geomText, flowText, opts = {}) {
  const r = hecrasCase(geomText, flowText, opts);
  const geom = parseGeometry(geomText);
  const rch = geom.reaches.find((x) => (opts.river == null || x.river === opts.river) && (opts.reach == null || x.reach === opts.reach));
  const nodes = new Map(rch.nodes.map((n) => [n.rs, n]));
  const crs = opts.crs ? parseCrs(opts.crs) : null;
  const hasGis = rch.nodes.some((n) => n.type === "xs" && n.cutLine?.length >= 2);
  const notes = [...r.notes];
  // some models carry the GIS pairs as (northing, easting): every X beyond 1 000 km and every Y under it
  const gisPts = [...(rch.xy ?? []), ...rch.nodes.flatMap((n) => n.cutLine ?? [])];
  const swapped = !!crs && gisPts.length > 0 && gisPts.every((p) => p[0] > 1e6 && p[1] > 1e5 && p[1] < 1e6);
  if (swapped) notes.push("las coordenadas GIS del modelo (Reach XY, líneas de corte) vienen como (norte, este): se intercambiaron X e Y");
  const toLL = (p) => (swapped ? fromUtm(p[1], p[0], crs) : fromUtm(p[0], p[1], crs));
  if (hasGis && !crs) throw new Error("el modelo trae líneas de corte GIS: indique su sistema de coordenadas (crs, p. ej. EPSG:32719)");
  let axis = null;
  if (hasGis) {
    axis = rch.xy?.length >= 2 ? rch.xy.map(toLL)
      : rch.nodes.filter((n) => n.cutLine?.length >= 2).map((n) => { const a = n.cutLine[0], b = n.cutLine[n.cutLine.length - 1]; return toLL([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); });
    if (!(rch.xy?.length >= 2)) notes.push("el modelo no trae la línea del río (Reach XY): el eje pasa por el centro de las líneas de corte");
    // the axis runs downstream: the cut lines' stations on it must grow with the model's stations (RS fall downstream)
    const xs = r.caseData.inputs.bridge.sections.map((sec, k) => ({ sec, node: nodes.get(r.map[k].rs), kind: r.map[k].kind })).filter((x) => x.kind === "xs" && x.node?.cutLine?.length >= 2);
    if (xs.length >= 2) {
      const a = xs[0], b = xs[xs.length - 1];
      const ta = stationOfLine(axis, a.node.cutLine.map(toLL)).station, tb = stationOfLine(axis, b.node.cutLine.map(toLL)).station;
      if ((tb - ta) * (b.sec.station - a.sec.station) < 0) { axis = [...axis].reverse(); notes.push("la línea del río del modelo (Reach XY) va de aguas abajo a aguas arriba respecto de las estaciones: el eje se invirtió"); }
    }
  } else {
    if (!Array.isArray(opts.axis) || opts.axis.length < 2) throw new Error("el modelo no trae líneas de corte GIS: dibuje primero el eje del tramo en el mapa (las secciones se ubican sobre él por su estación)");
    axis = opts.axis;
    notes.push("el modelo no trae líneas de corte GIS: las secciones se ubicaron perpendiculares al eje dibujado, por su estación");
  }
  const L = axisLength(axis);
  const ids = new Set();
  const idOf = (rs, kind) => { let id = `${kind === "xs" ? "RS" : "BR"}${String(rs).replace(/[^A-Za-z0-9_.+-]/g, "")}`.slice(0, 32); while (ids.has(id)) id = `${id.slice(0, 30)}_${ids.size}`; ids.add(id); return id; };
  const src = { file: opts.source?.geometry ?? null, ...(opts.source?.sha256 ? { sha256: opts.source.sha256 } : {}), ...(crs ? { crs: crs.label } : {}), ...(swapped ? { xySwapped: true } : {}) };
  let bridgeSection = null, offAxis = 0;
  // with cut lines, a node without one (a bridge) goes where its model station falls between its neighbours' cut lines
  const ref = hasGis ? r.caseData.inputs.bridge.sections.map((sec, k) => ({ sec, node: nodes.get(r.map[k].rs), kind: r.map[k].kind }))
    .filter((x) => x.kind === "xs" && x.node?.cutLine?.length >= 2).map((x) => [x.sec.station, stationOfLine(axis, x.node.cutLine.map(toLL)).station]) : [];
  const onAxis = (st) => {
    if (ref.length < 2) return st;
    let i = ref.findIndex((q) => q[0] >= st);
    if (i < 0) return st + ref[ref.length - 1][1] - ref[ref.length - 1][0];
    if (i === 0) return st + ref[0][1] - ref[0][0];
    const [a, ta] = ref[i - 1], [b, tb] = ref[i];
    return ta + ((st - a) / (b - a || 1)) * (tb - ta);
  };
  const sections = r.caseData.inputs.bridge.sections.map((sec, k) => {
    const m = r.map[k];
    const node = nodes.get(m.rs);
    const id = idOf(m.rs, m.kind);
    if (m.kind === "bridge") bridgeSection = id;
    const sMin = sec.pts[0].s, sMax = sec.pts[sec.pts.length - 1].s;
    let line, placed;
    if (m.kind === "xs" && node?.cutLine?.length >= 2) { line = node.cutLine.map(toLL); placed = "cut_line"; }
    else {
      const sc = sec.banks ? (sec.banks[0] + sec.banks[1]) / 2 : sec.pts.reduce((a, p) => (p.z < a.z ? p : a)).s;
      const at = onAxis(sec.station);
      if (at > L) offAxis++;
      line = perpendicularLine(axis, Math.min(Math.max(at, 0), L), sMax - sMin, { shift: sc - (sMin + sMax) / 2 });
      placed = "axis_station";
    }
    const { bridge: _b, ...rest } = sec;
    return { id, name: sec.name, ...rest, line, source: "hecras", provenance: { ...src, rs: m.rs, placed } };
  });
  if (offAxis) notes.push(`${offAxis} sección(es) con estación mayor que el largo del eje dibujado (${L.toFixed(0)} m) quedaron en su extremo aguas abajo: alargue el eje`);
  const { sections: _s, ...bridgeRest } = r.caseData.inputs.bridge;
  const c = r.caseData;
  c.inputs = { ...c.inputs, reach: { axis, ...(bridgeRest.n != null ? { n: bridgeRest.n } : {}), sections, source: { hecras: { ...src, gis: hasGis } } },
    bridge: { ...bridgeRest, fromReach: { bridgeSection } } };
  return { ...r, notes, caseData: c, gis: hasGis };
}
