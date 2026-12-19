// The figures of the hydraulic memoria. Each one DRAWS what an adopted run stored — the same numbers the
// tables transcribe — and returns the picture with the words its caption needs (the raster has no text
// beyond the tick numbers). A run without the data for a figure gives null: the tables carry the result.

import { chart } from "./chart-png.js";

const WATER = [46, 134, 193], WATER2 = [125, 185, 222], WATER_FILL = [214, 232, 245], GROUND = [110, 92, 74], GROUND_FILL = [228, 217, 202];
const DECK = [128, 134, 140], PIER = [90, 96, 102], SCOUR = [192, 57, 43], ENERGY = [39, 153, 98];
const PALETTE = [["azul", WATER], ["naranja", [214, 126, 44]], ["verde", ENERGY], ["morado", [136, 84, 170]], ["café", GROUND], ["gris", DECK], ["rojo", SCOUR]];
const num = (v) => Number.isFinite(v);
const caseWord = (k) => (k.kind === "design" ? "diseño" : "verificación");
const listEs = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} y ${xs[xs.length - 1]}`);

/** Longitudinal profile of the reach: bed, water surface of every case, energy line of the first, the bridges. */
export function bridgeProfileFigure(res) {
  const ks = (res.cases ?? []).filter((k) => k.profile?.length > 1);
  if (!ks.length) return null;
  const prof = ks[0].profile.filter((p) => num(p.station) && num(p.bed));
  if (prof.length < 2) return null;
  const b = res.bridge ?? {}, sMin = prof[0].station, sMax = prof[prof.length - 1].station;
  const floor = Math.min(...prof.map((p) => p.bed)) - 0.08 * (Math.max(...ks.flatMap((k) => k.profile.map((p) => p.wse)).filter(num)) - Math.min(...prof.map((p) => p.bed)) || 1);
  const half = Math.max((b.deckWidth_m ?? 0) / 2, (sMax - sMin) * 0.006);
  const bridges = [{ station: b.bridgeStation, low: b.lowChord_m, high: b.deckTop_m }, ...(b.otherBridges ?? []).map((o) => ({ station: o.station, low: o.lowChord_m, high: o.deckTop_m }))]
    .filter((x) => num(x.station) && num(x.low) && num(x.high));
  const img = chart({
    fills: [{ pts: [...prof.map((p) => [p.station, p.bed]), [sMax, floor], [sMin, floor]], color: GROUND_FILL }],
    rects: bridges.map((x) => ({ x0: x.station - half, x1: x.station + half, y0: x.low, y1: x.high, color: DECK })),
    lines: [
      { pts: prof.map((p) => [p.station, p.bed]), color: GROUND, width: 5 },
      ...(ks[0].profile.every((p) => num(p.energy)) ? [{ pts: ks[0].profile.map((p) => [p.station, p.energy]), color: ENERGY, width: 3, dash: 14 }] : []),
      ...ks.map((k, i) => ({ pts: k.profile.filter((p) => num(p.wse)).map((p) => [p.station, p.wse]), color: i ? WATER2 : WATER, width: 5, ...(i ? { dash: 22 } : {}) })),
    ],
    marks: ks.flatMap((k, i) => k.profile.filter((p) => num(p.wse)).map((p) => ({ x: p.station, y: p.wse, color: i ? WATER2 : WATER, r: 6 }))),
  });
  if (!img) return null;
  return { ...img, caption: `Eje hidráulico del tramo. Lecho (café), nivel de agua de ${listEs(ks.map((k, i) => `${caseWord(k)} T = ${k.T} (azul${i ? " claro, a trazos" : ""})`))}` +
    `${ks[0].profile.every((p) => num(p.energy)) ? `, línea de energía de ${caseWord(ks[0])} (verde, a trazos)` : ""}${bridges.length ? ` y ${bridges.length === 1 ? "el tablero del puente" : "los tableros de los puentes"} entre bajo viga y rasante (gris)` : ""}. ` +
    `Eje horizontal: estación en m, creciente hacia aguas abajo; eje vertical: cota en m. Los puntos son las secciones calculadas.` };
}

/** The bridge cross-section: ground, deck and piers, the water level of each case, and the scoured bed. */
export function bridgeSectionFigure(res, inputs) {
  const b = res.bridge ?? {}, w = inputs?.bridge ?? {}, ks = res.cases ?? [];
  const sec = b.fromReach?.bridgeSection ? (inputs?.reach?.sections ?? []).find((s) => s.id === b.fromReach.bridgeSection) : (w.sections ?? []).find((s) => s.bridge);
  const pts = (sec?.pts ?? []).filter((p) => num(p.s) && num(p.z)).map((p) => [p.s, p.z]);
  if (pts.length < 3 || !ks.length) return null;
  const sMin = pts[0][0], sMax = pts[pts.length - 1][0], zMin = Math.min(...pts.map((p) => p[1]));
  const ground = (s) => { for (let i = 1; i < pts.length; i++) if (s <= pts[i][0]) { const [a, c] = [pts[i - 1], pts[i]]; return c[0] === a[0] ? c[1] : a[1] + ((s - a[0]) / (c[0] - a[0])) * (c[1] - a[1]); } return pts[pts.length - 1][1]; };
  const low = w.lowChord_m ?? b.lowChord_m, top = w.deckTop_m ?? b.deckTop_m;
  // deck: the declared polyline (s, low, high), or the opening under one low chord
  const deck = Array.isArray(w.deck) && w.deck.length > 1 ? w.deck.filter((p) => num(p.s) && num(p.low) && num(p.high))
    : num(low) && num(top) ? [{ s: sMin, low, high: top }, { s: sMax, low, high: top }] : [];
  const worst = [...ks].sort((a, c) => (c.wse ?? -Infinity) - (a.wse ?? -Infinity))[0];
  const scoured = [], pierScour = [];
  for (const k of ks.slice(0, 1)) {
    for (const st of k.strips ?? []) if (num(st.zBed) && num(st.sLL) && st.sLL > 0) scoured.push([(st.s0 + st.s1) / 2, st.zBed - st.sLL]);
    for (const p of k.piers ?? []) if (num(p.s) && num(p.bedAfterLL)) pierScour.push({ s: p.s, z: p.bedAfterLL, width: p.width_m });
  }
  const floor = Math.min(zMin, ...scoured.map((p) => p[1]), ...pierScour.map((p) => p.z)) - 0.06 * ((num(top) ? top : worst.wse) - zMin || 1);
  const img = chart({
    fills: [
      ...(num(worst.wse) ? [{ pts: [...pts.map((p) => [p[0], Math.min(p[1], worst.wse)]), [sMax, worst.wse], [sMin, worst.wse]], color: WATER_FILL }] : []),
      { pts: [...pts, [sMax, floor], [sMin, floor]], color: GROUND_FILL },
      ...(deck.length ? [{ pts: [...deck.map((p) => [p.s, Math.max(p.low, floor)]), ...[...deck].reverse().map((p) => [p.s, p.high])], color: DECK }] : []),
    ],
    rects: (w.piers ?? []).filter((p) => num(p.s) && num(p.width_m) && num(low)).map((p) => ({ x0: p.s - p.width_m / 2, x1: p.s + p.width_m / 2, y0: ground(p.s), y1: low, color: PIER })),
    lines: [
      { pts, color: GROUND, width: 5 },
      ...ks.filter((k) => num(k.wse)).map((k, i) => ({ pts: [[sMin, k.wse], [sMax, k.wse]], color: i ? WATER2 : WATER, width: 4, ...(i ? { dash: 22 } : {}) })),
      ...(scoured.length > 1 ? [{ pts: scoured, color: SCOUR, width: 4, dash: 12 }] : []),
      ...pierScour.map((p) => ({ pts: [[p.s, ground(p.s)], [p.s, p.z]], color: SCOUR, width: 5 })),
    ],
    marks: pierScour.map((p) => ({ x: p.s, y: p.z, color: SCOUR })),
  });
  if (!img) return null;
  return { ...img, caption: `Sección del puente${sec.name ? ` (${sec.name})` : ""}, mirando hacia aguas abajo. Terreno (café), tablero y terraplenes de acceso (gris)${(w.piers ?? []).length ? ", pilas (gris oscuro)" : ""}` +
    `, nivel de agua de ${listEs(ks.filter((k) => num(k.wse)).map((k, i) => `${caseWord(k)} T = ${k.T} (azul${i ? " claro, a trazos" : ""})`))}` +
    `${scoured.length > 1 ? `, lecho con la socavación general de Lischtvan-Lebediev de ${caseWord(ks[0])} (rojo, a trazos)` : ""}` +
    `${pierScour.length ? ` y cota del lecho socavado en ${pierScour.length === 1 ? "la pila" : "cada pila"}, local más general, de ${caseWord(ks[0])} (punto rojo)` : ""}. ` +
    `Eje horizontal: distancia en la sección en m; eje vertical: cota en m. Las escalas horizontal y vertical son distintas.` };
}

/** Peak flow against return period, one line per method; the governing one in black. */
export function designFlowFigure(res) {
  const Ts = (res.T?.values ?? []).filter((T) => T > 0);
  const methods = (res.methods ?? []).map((m) => ({ m, pts: Ts.map((T) => [T, m.values?.[T]?.Q]).filter((p) => num(p[1])) })).filter((x) => x.pts.length);
  if (!methods.length || Ts.length < 2) return null;
  let k = 0;
  const drawn = methods.map((x) => (x.m.role === "governs" ? { ...x, name: "negro, línea gruesa", color: [30, 30, 30], width: 7 } : { ...x, name: PALETTE[k % PALETTE.length][0], color: PALETTE[k++ % PALETTE.length][1], width: 4 }));
  const img = chart({ logX: true, xTicks: Ts,
    lines: drawn.filter((x) => x.pts.length > 1).map((x) => ({ pts: x.pts, color: x.color, width: x.width })),
    marks: drawn.flatMap((x) => x.pts.map((p) => ({ x: p[0], y: p[1], color: x.color, r: x.m.role === "governs" ? 11 : 8 }))) });
  if (!img) return null;
  return { ...img, caption: `Caudal peak por método y período de retorno. ${drawn.map((x) => `${x.m.name}${x.m.role === "governs" ? " — gobierna" : ""} (${x.name})`).join("; ")}. ` +
    `Eje horizontal: período de retorno en años, en escala logarítmica; eje vertical: caudal en m³/s.` };
}

/** Annual maxima quantiles at the gauge against return period. */
export function streamflowFigure(res) {
  const pts = (res.values ?? []).filter((v) => /^qmd_T\d/.test(v.id) && num(v.value)).map((v) => [Number(v.id.replace("qmd_T", "")), v.value]).filter((p) => p[0] > 0).sort((a, c) => a[0] - c[0]);
  if (pts.length < 2) return null;
  const img = chart({ logX: true, xTicks: pts.map((p) => p[0]), lines: [{ pts, color: WATER, width: 5 }], marks: pts.map((p) => ({ x: p[0], y: p[1], color: WATER })) });
  if (!img) return null;
  return { ...img, caption: `Caudal medio diario máximo en la estación según el período de retorno (distribución ${res.frequency?.distribution ?? "—"}). ` +
    `Eje horizontal: período de retorno en años, en escala logarítmica; eje vertical: caudal en m³/s.` };
}

/** The culvert's performance curve He(Q), with the design and check cases on it. */
export function culvertFigure(res) {
  const perf = (res.tables?.performance?.rows ?? []).filter((p) => num(p.Q) && num(p.He)).map((p) => [p.Q, p.He]);
  if (perf.length < 2) return null;
  const ks = (res.cases ?? []).filter((k) => num(k.Q) && num(Math.max(k.HeInlet ?? -Infinity, k.HeOutlet ?? -Infinity)));
  const limit = ks.map((k) => k.heMax?.value).find(num);
  const img = chart({
    lines: [{ pts: perf, color: WATER, width: 5 }, ...(num(limit) ? [{ pts: [[perf[0][0], limit], [perf[perf.length - 1][0], limit]], color: SCOUR, width: 3, dash: 16 }] : [])],
    marks: ks.map((k, i) => ({ x: k.Q, y: Math.max(k.HeInlet ?? -Infinity, k.HeOutlet ?? -Infinity), color: i ? PALETTE[1][1] : [30, 30, 30], r: 11 })) });
  if (!img) return null;
  return { ...img, caption: `Curva de desempeño de la alcantarilla: carga a la entrada He según el caudal (azul)${ks.length ? `, con ${listEs(ks.map((k, i) => `el caso de ${caseWord(k)} T = ${k.T} (punto ${i ? "naranja" : "negro"})`))}` : ""}` +
    `${num(limit) ? ` y la carga máxima admisible de ${caseWord(ks[0])} (rojo, a trazos)` : ""}. ${res.tables.performance.note ? `La curva es la ${res.tables.performance.note}; cada caso lleva su propia altura de salida. ` : ""}Eje horizontal: caudal en m³/s; eje vertical: carga en m.` };
}
