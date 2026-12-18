// A bridge case as a HEC-RAS steady-flow project in text (HIDRO-CONTRACT §4.14): project (.prj),
// geometry (.g01), steady flow (.f01) and plan (.p01), the same files HEC-RAS 6 writes and
// `import/hecras.js` reads. It carries the geometry and the flows, never results: HEC-RAS computes
// its own, which makes the export an independent contrast of our profile.
//
// River stations fall downstream (HEC-RAS), ours grow downstream: RS = reach length − station, or
// the model's own RS when every section came from a HEC-RAS model.

import { toUtm, utmZoneOf } from "../reach/geo.js";

const num = (v) => typeof v === "number" && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** A number in a fixed-width field, with as many decimals as fit (HEC-RAS tables: 8 characters, GIS: 16). */
function fixed(v, width, maxDec) {
  for (let d = maxDec; d >= 0; d--) {
    const s = String(+(+v).toFixed(d));
    if (s.length <= width - (width > 8 ? 1 : 0)) return s.padStart(width);
  }
  return (+v).toPrecision(width - 3).padStart(width);
}
const f8 = (v) => fixed(v, 8, 4);
const f16 = (v) => fixed(v, 16, 6);
const rows = (vals, perLine, f = f8) => { const out = []; for (let i = 0; i < vals.length; i += perLine) out.push(vals.slice(i, i + perLine).map(f).join("")); return out; };
const ascii = (s) => String(s ?? "").replace(/[\u2012-\u2015]/g, "-").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "?");
const clean = (s, n) => ascii(s).replace(/[,=]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const samePts = (a, b) => a.length === b.length && a.every((p, i) => p.s === b[i].s && p.z === b[i].z);
const zMin = (pts) => Math.min(...pts.map((p) => p.z));

/** Manning's n of a section as HEC-RAS breakpoints [{ s, n }], and whether it is the plain left/channel/right. */
function mannOf(n, banks, pts) {
  const s0 = pts[0].s;
  if (Array.isArray(n)) return { rows: n.map((x) => ({ s: x.s, n: x.n })), horizontal: true };
  const o = isObj(n) ? n : { left: n, channel: n, right: n };
  return { rows: [{ s: s0, n: o.left ?? o.channel }, { s: banks[0], n: o.channel }, { s: banks[1], n: o.right ?? o.channel }], horizontal: false };
}

/**
 * @param {{ name: string, w: any, reach?: any, flows: { name: string, Q: number }[], downstream: { slope?: number, wse_m?: number },
 *   regime?: string, frictionSlope?: string }} spec
 *   w: the bridge inputs with their sections (as the bridge op reads them); reach: `inputs.reach` (axis and section lines) or null.
 * @returns {{ files: Record<string, string>, base: string, river: string, reach: string, nodes: any[], profiles: any[], crs: string|null, notes: { code: string, message: string }[] }}
 */
export function hecrasProject(spec) {
  const { w } = spec;
  const notes = [];
  const note = (code, message) => { if (!notes.some((x) => x.code === code)) notes.push({ code, message }); };
  const secs = [...w.sections].sort((a, b) => a.station - b.station);
  const river = clean(w.hecrasModel?.river || "Cauce", 16) || "Cauce", reachName = clean(w.hecrasModel?.reach || "Tramo", 16) || "Tramo";
  const base = (clean(spec.name, 24).replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "nxh").slice(0, 24);

  // map lines: the reach sections in the same order (bridgeFromReach keeps it)
  const rs = spec.reach?.sections ? [...spec.reach.sections].sort((a, b) => a.station - b.station) : null;
  const gis = !!(rs && rs.length === secs.length && Array.isArray(spec.reach.axis) && spec.reach.axis.length >= 2);
  const zone = gis ? utmZoneOf(spec.reach.axis[0][0], spec.reach.axis[0][1]) : null;
  const xy = (p) => { const u = toUtm(p[0], p[1], zone); return [u.x, u.y]; };
  if (!gis) note("no_gis", "el caso no tiene el tramo dibujado en el mapa: el modelo sale sin líneas de corte ni eje georreferenciados");

  // nodes: cross sections, and each bridge between its two bounding cross sections
  const nodes = [];
  const xsNode = (s, i, extra = {}) => ({ kind: "xs", station: s.station, name: s.name ?? `S${i + 1}`, pts: s.pts, banks: s.banks ?? null, n: s.n ?? w.n, ineffective: s.ineffective ?? null,
    Cc: s.Cc ?? w.Cc ?? 0.1, Ce: s.Ce ?? w.Ce ?? 0.3, src: i, line: gis ? rs[i].line : null, modelRs: rs?.[i]?.provenance?.rs ?? (/^RS (\S+)$/.exec(s.name ?? "")?.[1] ?? null), ...extra });
  secs.forEach((s, i) => {
    const isBridge = !!s.bridge, ob = s.otherBridge;
    if (!isBridge && !ob) { nodes.push(xsNode(s, i)); return; }
    const sp = isBridge ? w : ob;
    const prev = secs[i - 1], next = secs[i + 1];
    const pierLen = Math.max(0, ...(sp.piers ?? []).map((p) => p.length_m ?? 0));
    let width = num(sp.deckWidth_m) ? sp.deckWidth_m : pierLen > 0 ? pierLen : 10;
    if (!num(sp.deckWidth_m) && !(pierLen > 0)) note("deck_width_assumed", `${s.name ?? "puente"}: sin ancho de tablero (deckWidth_m) ni largo de pilas; se exporta con 10 m en el sentido del flujo`);
    const sMin = s.pts[0].s, sMax = s.pts[s.pts.length - 1].s;
    const deck = sp.deck?.length ? sp.deck.map((d) => ({ s: d.s, high: d.high, low: d.low }))
      : [{ s: sMin, high: sp.deckTop_m, low: sp.lowChord_m }, { s: sMax, high: sp.deckTop_m, low: sp.lowChord_m }];
    const top = Math.max(...deck.map((d) => d.high)), bed = zMin(s.pts);
    const piers = (sp.piers ?? []).map((p) => ({ s: p.s, width: p.width_m, z0: bed - 1, z1: top }));
    const modelRs = rs?.[i]?.provenance?.rs ?? (/^RS (\S+)/.exec(s.name ?? "")?.[1] ?? null);
    let dist;
    if (prev && next && samePts(prev.pts, s.pts) && !prev.bridge && !prev.otherBridge) {
      // a bridge section that copies the section upstream (a HEC-RAS import): its neighbours are the bounding sections
      const gap = next.station - prev.station;
      if (width > gap - 0.2) { width = gap - 0.2; note("deck_width_reduced", `${s.name ?? "puente"}: el tablero no cabe entre las secciones vecinas; se redujo a ${width.toFixed(2)} m`); }
      dist = Math.min(Math.max(0.1, s.station - prev.station - width / 2), gap - width - 0.1);
    } else {
      // our bridge section carries its own ground: HEC-RAS needs it just upstream and just downstream of the deck
      const gU = prev ? s.station - prev.station : Infinity, gD = next ? next.station - s.station : Infinity;
      const hU = Math.min(width / 2 + 1, 0.45 * gU), hD = Math.min(width / 2 + 1, 0.45 * gD);
      dist = Math.min(1, 0.25 * Math.min(hU, hD));
      if (hU + hD - 2 * dist < width - 1e-9) note("deck_width_reduced", `${s.name ?? "puente"}: el tablero no cabe entre las secciones vecinas; se redujo a ${(hU + hD - 2 * dist).toFixed(2)} m`);
      width = hU + hD - 2 * dist;
      note("bridge_faces_copied", `${s.name ?? "puente"}: la sección del puente se escribió dos veces, justo aguas arriba y justo aguas abajo del tablero, como pide HEC-RAS`);
      nodes.push(xsNode(s, i, { station: s.station - hU, name: `${s.name ?? "puente"} (aguas arriba)`, line: null, modelRs: null, face: "up" }));
      nodes.push({ kind: "bridge", station: s.station, name: s.name ?? "puente", main: isBridge, deck, piers, dist, width, modelRs, src: i });
      nodes.push(xsNode(s, i, { station: s.station + hD, name: `${s.name ?? "puente"} (aguas abajo)`, line: null, modelRs: null, face: "down" }));
      return;
    }
    nodes.push({ kind: "bridge", station: s.station, name: s.name ?? "puente", main: isBridge, deck, piers, dist, width, modelRs, src: i });
  });
  const xs = nodes.filter((n) => n.kind === "xs");
  if (xs.length < 2) throw new Error("export hecras: the reach needs at least 2 cross sections");

  // river stations: the model's own when they are all there and fall downstream; else reach length − station
  const total = xs[xs.length - 1].station;
  const own = nodes.map((n) => (n.modelRs != null && Number.isFinite(Number(n.modelRs)) ? Number(n.modelRs) : null));
  const keep = own.every((v) => v != null) && own.every((v, i) => i === 0 || v < own[i - 1]);
  nodes.forEach((n, i) => { n.rs = keep ? String(nodes[i].modelRs) : String(+(total - n.station).toFixed(2)); });
  if (new Set(nodes.map((n) => n.rs)).size !== nodes.length) throw new Error("export hecras: two nodes get the same river station (sections closer than 1 cm)");
  if (nodes.some((n) => n.rs.length > 8)) throw new Error("export hecras: a river station needs more than 8 characters");

  // reach lengths to the next cross section downstream
  xs.forEach((n, k) => {
    const nx = xs[k + 1];
    if (!nx) { n.len = { left: 0, channel: 0, right: 0 }; return; }
    const d = +(nx.station - n.station).toFixed(4);
    const L = !n.face && !nx.face && nx.src === n.src + 1 ? secs[n.src].lengths : null;
    n.len = { left: L?.left ?? L?.channel ?? d, channel: L?.channel ?? d, right: L?.right ?? L?.channel ?? d };
    if (secs[n.src].lengths && !L) note("lengths_at_bridge", `${n.name}: sus distancias de planicie no se exportan porque el puente parte ese tramo; va la distancia del cauce`);
  });

  // ---------------------------------------------------------------- geometry
  const G = [`Geom Title=${clean(spec.name, 60) || "nxh"}`, "Program Version=6.60", "Viewing Rectangle= 0 , 1 , 1 , 0 ", ""];
  G.push(`River Reach=${river.padEnd(16)},${reachName.padEnd(16)}`);
  const axis = gis ? spec.reach.axis.map(xy) : [[0, total || 1], [0, 0]];
  G.push(`Reach XY= ${axis.length} `, ...rows(axis.flat(), 4, f16), `Rch Text X Y=${axis[0][0]},${axis[0][1]}`, "Reverse River Text= 0 ", "");
  for (const n of nodes) {
    if (n.kind === "xs") {
      const sMin = n.pts[0].s, sMax = n.pts[n.pts.length - 1].s;
      const banks = n.banks ?? [sMin, sMax];
      const mann = mannOf(n.n, banks, n.pts);
      G.push(`Type RM Length L Ch R = 1 ,${n.rs.padEnd(8)},${n.len.left},${n.len.channel},${n.len.right}`);
      if (n.line) { const c = n.line.map(xy); G.push(`XS GIS Cut Line=${c.length}`, ...rows(c.flat(), 4, f16)); }
      G.push(`#Sta/Elev= ${n.pts.length} `, ...rows(n.pts.flatMap((p) => [p.s, p.z]), 10));
      G.push(`#Mann= ${mann.rows.length} ,${mann.horizontal ? "-1" : " 0"} , 0 `, ...rows(mann.rows.flatMap((x) => [x.s, x.n, 0]), 9));
      const ie = n.ineffective, areas = [];
      if (ie?.left) areas.push([sMin, ie.left.s, ie.left.elev]);
      if (ie?.right) areas.push([ie.right.s, sMax, ie.right.elev]);
      if (areas.length) G.push(`#XS Ineff= ${areas.length} ,-1 `, ...rows(areas.flat(), 9), "Permanent Ineff=", areas.map(() => "F".padStart(8)).join(""));
      G.push(`Bank Sta=${banks[0]},${banks[1]}`, "XS Rating Curve= 0 ,0", `Exp/Cntr=${n.Ce},${n.Cc}`, "");
    } else {
      const d = n.deck;
      G.push(`Type RM Length L Ch R = 3 ,${n.rs.padEnd(8)},,,`, "Bridge Culvert--1,0,-1,-1, 0 ",
        "Deck Dist Width WeirC Skew NumUp NumDn MinLoCord MaxHiCord MaxSubmerge Is_Ogee",
        `${+n.dist.toFixed(3)},${+n.width.toFixed(3)},1.4,0, ${d.length}, ${d.length}, , , 0.98, 0, 0,0,,`);
      for (let face = 0; face < 2; face++) G.push(...rows(d.map((x) => x.s), 10), ...rows(d.map((x) => x.high), 10), ...rows(d.map((x) => x.low), 10));
      for (const p of n.piers) G.push(`Pier Skew, UpSta & Num, DnSta & Num=  ,${p.s}, 2 ,${p.s}, 2 , 0 , 0 , 0 ,,`,
        ...rows([p.width, p.width], 10), ...rows([p.z0, p.z1], 10), ...rows([p.width, p.width], 10), ...rows([p.z0, p.z1], 10));
      G.push("BR Coef=-1 , 0 , 0 ,, 0 ,,,0.8,-1,,0,", "WSPro=,,,, 1 ,,,, 0 ,,,, 0 ,,,,-1 ,-1 ,-1 , 0 , 0 , 0 , 0 , 0 ",
        "BC Design=,, 0 ,, 0 ,,,,,,", "BC Use User HTab Curves=0", "BC User HTab FreeFlow(D)= 0 ", "");
    }
  }
  G.push("Chan Stop Cuts=-1", "", "Use User Specified Reach Order=0", "GIS Ratio Cuts To Invert=-1", "GIS Limit At Bridges=0", "Composite Channel Slope=5", "");

  // ---------------------------------------------------------------- steady flow
  const seen = new Set();
  const profiles = spec.flows.map((f, i) => {
    let name = clean(f.name, 16) || `Q${i + 1}`;
    for (let k = 2; seen.has(name); k++) name = `${name.slice(0, 13)} ${k}`;
    seen.add(name);
    return { name, Q: f.Q };
  });
  const sup = spec.regime === "super";
  if (spec.regime == null || spec.regime === "auto") note("regime_subcritical", "régimen automático en el caso: el plan sale subcrítico; cámbielo en HEC-RAS si el tramo es de pendiente fuerte");
  const ds = spec.downstream;
  const F = ["Flow Title=nxh", "Program Version=6.60", `Number of Profiles= ${profiles.length} `, `Profile Names=${profiles.map((p) => p.name).join(",")}`,
    `River Rch & RM=${river},${reachName},${xs[0].rs.padEnd(8)}`, ...rows(profiles.map((p) => p.Q), 10)];
  profiles.forEach((_, i) => {
    F.push(`Boundary for River Rch & Prof#=${river},${reachName}, ${i + 1} `);
    if (sup) F.push("Up Type= 3 ", `Up Slope=${ds.slope}`, "Dn Type= 0 ");
    else if (num(ds.wse_m)) F.push("Up Type= 0 ", "Dn Type= 1 ", `Dn Known WS=${ds.wse_m}`);
    else F.push("Up Type= 0 ", "Dn Type= 3 ", `Dn Slope=${ds.slope}`);
  });
  if (sup && num(ds.wse_m)) note("supercritical_boundary", "régimen supercrítico: la condición de borde va aguas arriba como altura normal; la cota conocida de aguas abajo no se usa");
  F.push("DSS Import StartDate=", "DSS Import StartTime=", "DSS Import EndDate=", "DSS Import EndTime=", "DSS Import GetInterval= 0 ", "DSS Import Interval=", "DSS Import GetPeak= 0 ", "DSS Import FillOption= 0 ", "");

  // ---------------------------------------------------------------- plan and project
  const FS = { conveyance: 1, arithmetic: 2, geometric: 3, harmonic: 4 };
  const P = ["Plan Title=nxh", "Program Version=6.60", "Short Identifier=nxh", "Simulation Date=,,,", "Geom File=g01", "Flow File=f01",
    sup ? "Supercritical Flow" : "Subcritical Flow", "K Sum by GR= 0 ", "Std Step Tol= 0.003 ", "Critical Tol= 0.003 ", "Num of Std Step Trials= 20 ", "Max Error Tol= 0.1 ",
    "Flow Tol Ratio= 0.001 ", "Split Flow NTrial= 30 ", "Split Flow Tol= 0.006 ", "Split Flow Ratio= 0.02 ", "Log Output Level= 0 ",
    `Friction Slope Method= ${FS[spec.frictionSlope ?? "conveyance"] ?? 1} `, "Parabolic Critical Depth", "Global Vel Dist= 0 , 0 , 0 ", "Global Log Level= 0 ", "CheckData=True",
    "Encroach Param=-1 ,0,0, 0 ", "Run HTab= 1 ", "Run UNet= 0 ", "Run Sediment= 0 ", "Run PostProcess= 0 ", "Run WQNet= 0 ", "Run RASMapper= 0 ",
    "Echo Input=False", "Echo Parameters=False", "Echo Output=False", "Write Detailed= 0 ", ""];
  const PR = [`Proj Title=${clean(spec.name, 60) || "nxh"}`, "Current Plan=p01", `Default Exp/Contr=${w.Ce ?? 0.3},${w.Cc ?? 0.1}`, "SI Units", "Geom File=g01", "Flow File=f01", "Plan File=p01",
    "Y Axis Title=Elevation", "X Axis Title(PF)=Main Channel Distance", "X Axis Title(XS)=Station", "BEGIN DESCRIPTION:",
    "Exportado por nxh (nodex-harness). Geometria y caudales del caso; los resultados son los que calcule HEC-RAS.", "END DESCRIPTION:", "DSS File=dss", ""];

  if ((w.abutments ?? []).length) note("abutments_not_exported", "los estribos del caso (lado, largo, tipo) son datos de socavación: no van al modelo HEC-RAS; el vano es el del tablero");
  if ((w.piers ?? []).length) note("pier_shape_not_exported", "las pilas van con su estación y ancho; la forma y los datos de socavación no se exportan");
  const crs = gis ? `EPSG:${(zone.south ? 32700 : 32600) + zone.zone}` : null;
  if (gis) note("gis_crs", `coordenadas del modelo en UTM ${zone.zone}${zone.south ? "S" : "N"} WGS84 (${crs}); fije esa proyección en RAS Mapper`);
  const eol = (L) => L.join("\r\n");
  return {
    files: { [`${base}.prj`]: eol(PR), [`${base}.g01`]: eol(G), [`${base}.f01`]: eol(F), [`${base}.p01`]: eol(P) },
    base, river, reach: reachName, crs, profiles, notes,
    nodes: nodes.map((n) => ({ rs: n.rs, kind: n.kind === "xs" ? "xs" : n.main ? "bridge" : "otherBridge", station: +n.station.toFixed(4), name: n.name, ...(n.face ? { face: n.face } : {}), ...(n.kind === "xs" ? { points: n.pts.length } : {}) })),
  };
}
