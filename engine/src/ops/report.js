// Op `report` (HIDRO-CONTRACT §4.9): the hydraulic report (memoria hidráulica) as a DOCX.
// It does NOT recalculate: it reads the runs the engineer adopted (adopted.watershed,
// adopted.design_flow, adopted.culvert | adopted.bridge), checks that each is intact and that
// they form one chain (the flows of the structure come from the adopted design_flow, whose basin
// is the adopted watershed), and transcribes their values with method, source, inputs,
// assumptions and runId. Only chapters with an adopted result are written.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readRun, defaultStore } from "../run-store.js";
import { CONTRACT_VERSION, ENGINE } from "../version.js";
import { MC_EDITION } from "../mc/tables.js";
import { KOI_PINNED_COMMIT } from "../koi.js";
import { Docx } from "../report/docx.js";
import { basinMap } from "../report/map-png.js";
import { bridgeProfileFigure, bridgeSectionFigure, designFlowFigure, streamflowFigure, culvertFigure } from "../report/figures.js";
import { hydraulicReach } from "../reach/reach.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const STAGES = [
  { key: "watershed", op: "watershed", title: "Cuenca aportante" },
  { key: "streamflow", op: "streamflow", title: "Estación fluviométrica" },
  { key: "design_flow", op: "design_flow", title: "Hidrología: caudal de diseño" },
  { key: "culvert", op: "culvert", title: "Alcantarilla" },
  { key: "bridge", op: "bridge", title: "Puente" },
];
// inputs of the case each stage depends on (to detect a run older than the case it is reported in)
// The inputs each stage depends on: a run older than the case it is reported in is stale (also used by
// `nxh case status`, cli/case.js).
export const DEPENDS = {
  watershed: (c) => ({ site: c.site, w: c.inputs?.watershed }),
  streamflow: (c) => ({ s: c.structure, w: c.inputs?.streamflow }),
  design_flow: (c) => ({ s: c.structure, d: c.inputs?.design_flow, r: c.inputs?.rainfall, rp: c.inputs?.return_period }),
  // with fromReach the sections live in inputs.reach: what the hydraulics read from it counts too (not the map lines)
  culvert: (c) => ({ s: c.structure, w: c.inputs?.culvert, rp: c.inputs?.return_period, ...(c.inputs?.culvert?.fromReach ? { reach: hydraulicReach(c.inputs?.reach) } : {}) }),
  bridge: (c) => ({ s: c.structure, w: c.inputs?.bridge, ...(c.inputs?.bridge?.fromReach ? { reach: hydraulicReach(c.inputs?.reach) } : {}) }),
  terrain: (c) => ({ t: c.inputs?.terrain }),
};

// ------------------------------------------------------------------ number formatting (es-CL)

export const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]` : isObj(v) ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
export const unitText = (u) => (u == null || u === "-" ? "—" : String(u).replace("m3/s", "m³/s").replace("km2", "km²").replace("m2", "m²").replace("m3", "m³"));
function decimals(v, unit) {
  const a = Math.abs(v);
  switch (unit) {
    case "°": return 5;
    case "m/m": return 4;
    case "km2": case "km": return 2;
    case "min": return a >= 100 ? 0 : 1;
    case "m3/s": return a < 1 ? 3 : 2;
    case "m": case "m/s": return 2;
    case "mm": case "mm/h": return 1;
    case "%": return 1;
    default: return Number.isInteger(v) ? 0 : a < 10 ? 3 : a < 1000 ? 1 : 0;
  }
}
/** es-CL number: decimal comma, minus sign. */
export function fmt(v, unit, d) {
  if (v == null) return "—";
  if (typeof v === "boolean") return v ? "sí" : "no";
  if (typeof v !== "number") return String(v);
  if (!Number.isFinite(v)) return "—";
  const s = v.toFixed(d ?? decimals(v, unit)).replace(".", ",");
  return s.startsWith("-") ? `−${s.slice(1)}` : s;
}
const fmtU = (v, unit, d) => `${fmt(v, unit, d)} ${unitText(unit)}`.replace(/ —$/, "");
/** "a, b y c" */
const listEs = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} y ${xs[xs.length - 1]}`);
const dateEs = (iso) => new Date(iso).toLocaleDateString("es-CL", { year: "numeric", month: "long", day: "numeric", timeZone: "America/Santiago" });

// ------------------------------------------------------------------ chain

function loadStages(caseData, casePath) {
  const store = defaultStore(casePath);
  const runs = {};
  const errs = [];
  for (const s of STAGES) {
    const ad = caseData.adopted?.[s.key];
    if (!ad?.runId) continue;
    let r;
    try { r = readRun(store, ad.runId); } catch (e) { errs.push(`adopted.${s.key}.runId: ${e.message}`); continue; }
    if (r.manifest.op !== s.op) errs.push(`adopted.${s.key}.runId ${ad.runId} is a "${r.manifest.op}" run, not ${s.op}`);
    else if (r.manifest.status !== "ok") errs.push(`adopted.${s.key}.runId ${ad.runId} did not finish ok`);
    else if (!r.intact) errs.push(`run ${ad.runId}: its files no longer match the hashes of its manifest`);
    let snapshot = null;
    const snapFile = r.manifest.inputs.find((i) => i.role === "case")?.file;
    if (snapFile && existsSync(join(r.dir, snapFile))) snapshot = JSON.parse(readFileSync(join(r.dir, snapFile), "utf8"));
    runs[s.key] = { ...r, adopted: ad, snapshot };
  }
  if (errs.length) reject(errs);
  if (!Object.keys(runs).length) reject(["nothing to report: adopt at least one run in adopted.watershed / streamflow / design_flow / culvert / bridge { runId, justification }"]);
  return runs;
}

function chainChecks(caseData, runs, flag) {
  const issues = [];
  const add = (code, msg) => { issues.push(msg); flag(code, msg); };
  const ws = runs.watershed, df = runs.design_flow, st = runs.culvert ?? runs.bridge;
  if (runs.culvert && runs.bridge) add("chain_mismatch", "hay una alcantarilla y un puente adoptados en el mismo caso: la memoria es de una obra");
  const type = caseData.structure?.type;
  if (runs.culvert && type !== "culvert") add("chain_mismatch", `structure.type es "${type}" pero se adoptó una corrida de alcantarilla`);
  if (runs.bridge && type !== "bridge") add("chain_mismatch", `structure.type es "${type}" pero se adoptó una corrida de puente`);
  if (df) {
    const b = df.result.basin?.source;
    if (ws && b?.runId !== ws.adopted.runId) add("chain_mismatch", `el caudal (${df.adopted.runId}) se calculó con la cuenca ${b?.runId ?? "dada a mano"}, no con la adoptada ${ws.adopted.runId}`);
    if (!ws && b?.runId) add("chain_incomplete", `el caudal usa la cuenca ${b.runId}, que no está adoptada en adopted.watershed`);
    if (!b?.runId) flag("basin_manual", "la cuenca del caudal de diseño se dio a mano en el caso (sin corrida watershed)");
    const gs = df.result.methods?.find((m) => m.id === "gauge")?.station;
    const sf = runs.streamflow;
    if (gs?.runId && sf && gs.runId !== sf.adopted.runId) add("chain_mismatch", `el caudal (${df.adopted.runId}) usó la estación de la corrida ${gs.runId}, no la adoptada ${sf.adopted.runId}`);
    if (gs?.runId && !sf) add("chain_incomplete", `el caudal usa la estación de la corrida ${gs.runId}, que no está adoptada en adopted.streamflow`);
    if (sf && !gs?.runId) flag("streamflow_unused", `la estación adoptada (${sf.adopted.runId}) no entra en el caudal de diseño: es solo antecedente`);
  }
  if (st) {
    const f = (st.result.culvert ?? st.result.bridge)?.flows;
    if (df && f?.runId !== df.adopted.runId) add("chain_mismatch", `la obra (${st.adopted.runId}) usó ${f?.runId ? `el caudal ${f.runId}` : "caudales dados a mano"}, no el caudal adoptado ${df.adopted.runId}`);
    if (!df && f?.runId) add("chain_incomplete", `la obra usa el caudal ${f.runId}, que no está adoptado en adopted.design_flow`);
    if (f?.manual) flag("flows_manual", "los caudales de la obra se dieron a mano en el caso (sin corrida design_flow)");
  }
  for (const [key, r] of Object.entries(runs)) {
    if (r.snapshot && canon(DEPENDS[key](r.snapshot)) !== canon(DEPENDS[key](caseData)))
      add("stale_run", `los insumos de ${key} cambiaron en el caso después de la corrida ${r.adopted.runId}: vuelva a correrla y adóptela`);
    if (r.manifest.contractVersion !== CONTRACT_VERSION) flag("run_contract_version", `la corrida ${r.adopted.runId} es del contrato ${r.manifest.contractVersion} (el actual es ${CONTRACT_VERSION})`);
    const koi = r.manifest.externals?.koiFlow?.commit;
    if (koi && koi !== KOI_PINNED_COMMIT) flag("run_koi_commit", `la corrida ${r.adopted.runId} usó koi-flow ${koi.slice(0, 7)} (fijado hoy: ${KOI_PINNED_COMMIT.slice(0, 7)})`);
  }
  return issues;
}

// ------------------------------------------------------------------ chapters

const valueRows = (values, skip = () => false) => values.filter((v) => !skip(v)).map((v) => [v.label, { t: fmt(v.value, v.unit) }, unitText(v.unit), v.method ?? ""]);
const VALUE_COLS = [{ head: "Parámetro", w: 5 }, { head: "Valor", w: 1.6, align: "right" }, { head: "Unidad", w: 1.2 }, { head: "Método", w: 6.5 }];
const runNote = (r, extra = "") => `Fuente: ${[...new Set(r.result.values.map((v) => v.source).filter(Boolean))].join("; ")}. Corrida ${r.adopted.runId}${extra}.`;
const flagsOf = (r) => (r.result.flags ?? []).map((f) => f.message);

/** A figure drawn from the run's own stored numbers. It is a convenience: if it cannot be drawn, the tables carry the result. */
function figure(d, r, make, widthCm) {
  try { const f = make(); if (f) d.image(f.png, f.width, f.height, `${f.caption} Corrida ${r.adopted.runId}.`, widthCm); } catch { /* no figure */ }
}

function toVerify(d, r) {
  const items = flagsOf(r);
  if (!items.length) return;
  d.h(2, "Puntos a verificar");
  d.p(`La corrida ${r.adopted.runId} dejó ${items.length === 1 ? "esta alerta" : "estas alertas"}${r.result.quality === "verify" ? " (calidad «verificar»)" : ""}:`);
  d.bullets(items);
}

function chapterWatershed(d, r, caseData) {
  const res = r.result, v = Object.fromEntries(res.values.map((x) => [x.id, x]));
  d.h(1, "Cuenca aportante", { pageBreak: true });
  d.h(2, "Delimitación");
  const dem = `el modelo de elevación ${res.dem?.name ?? "—"}, con celdas de ${res.dem?.resolution_m ?? "—"} m en ${res.dem?.crs ?? "—"}`;
  const outletText = `El exutorio adoptado está en ${fmt(v.outlet_lat?.value, "°")}° de latitud y ${fmt(v.outlet_lon?.value, "°")}° de longitud, ` +
    `a ${fmt(v.snap_distance?.value, "m", 0)} m del punto pedido.${caseData.site?.label ? ` Sitio: ${caseData.site.label}.` : ""}`;
  const cmp = res.comparison;
  if (cmp) { // boundary mode: the basin is the imported polygon, not the DEM's
    const imported = r.snapshot?.inputs?.watershed?.boundary;
    d.p(`La cuenca es el polígono importado${imported ? ` «${imported}»` : ""}: el área y el perímetro son los del polígono, y ${dem} da dentro de él las cotas, ` +
      `las pendientes y el cauce principal (direcciones de flujo D8 tras rellenar pozos y depresiones). ${outletText}`);
    d.p(`Como contraste, la cuenca que el DEM delinea en el mismo exutorio tiene ${fmt(cmp.dem_area_km2, "km2")} km² (${cmp.area_diff != null ? `${fmt(100 * cmp.area_diff, "%", 0)} % respecto del polígono, ` : ""}` +
      `IoU ${fmt(cmp.iou, "-", 2)} entre ambas).`);
  } else d.p(`La cuenca se delimitó sobre ${dem}, por direcciones de flujo D8 tras rellenar pozos y depresiones. ${outletText}`);
  d.p(`El ingeniero adoptó esta cuenca con la justificación: «${r.adopted.justification}».`);
  const geo = r.files.find((f) => f.role === "basin" || /basin\.geojson$/.test(f.path));
  if (geo) {
    try {
      const map = basinMap(JSON.parse(readFileSync(geo.path, "utf8")));
      if (map) d.image(map.png, map.width, map.height, `Cuenca aportante (relleno), cauce principal (azul) y exutorio (rojo). Norte hacia arriba; barra de escala de ${fmt(map.scaleBar_m / 1000, "km", map.scaleBar_m < 1000 ? 1 : 0)} km; cuadrícula de ${fmt(map.grid_m / 1000, "km", map.grid_m < 1000 ? 1 : 0)} km. Corrida ${r.adopted.runId}.`, 14);
    } catch { /* the map is a convenience: the values carry the result */ }
  }
  d.h(2, "Parámetros morfométricos");
  d.table(VALUE_COLS, valueRows(res.values, (x) => /^(outlet_|centroid_l|snap_)/.test(x.id)), { caption: "Parámetros de la cuenca", source: runNote(r) });
  if (res.dem?.attribution) d.note(res.dem.attribution);
  toVerify(d, r);
}

const HU_KEYS = { tp_over_gamma_min: ["tp/γ (Gray)", "min"], gamma: ["γ (Gray)", "—"], Q_gauge: ["Cuantil en la estación", "m³/s"], f_inst: ["Factor a caudal instantáneo", "—"], f_area: ["Factor de transposición por área", "—"], f_rain: ["Factor por lluvia", "—"], P_tc: ["Lluvia en Tc", "mm"], Pe: ["Precipitación efectiva", "mm"], tp_h: ["Retardo tp", "h"], tB_h: ["Tiempo base tB", "h"], tPeak_h: ["Tiempo al peak", "h"], tR_h: ["Duración unitaria tR", "h"], qp: ["Caudal unitario peak qp", "m³/s/mm"], N: ["Bloques de lluvia", "—"], C: ["Coeficiente de escorrentía C", "—"], i: ["Intensidad en Tc", "mm/h"], P_daily: ["Lluvia diaria", "mm"], Q10_md: ["Q10 medio diario", "m³/s"], alfa: ["Coeficiente α", "—"] };

function chapterStreamflow(d, r) {
  const res = r.result, st = res.station ?? {};
  const val = (id) => res.values.find((x) => x.id === id);
  d.h(1, "Estación fluviométrica", { pageBreak: true });
  d.h(2, "Registro");
  const prov = res.frequency?.source ?? {};
  d.p(`Estación ${st.name ?? ""} (código BNA ${st.code ?? "—"})${st.lat != null ? `, en ${fmt(st.lat, "°", 4)}° de latitud y ${fmt(st.lon, "°", 4)}° de longitud` : ""}${st.basin ? `, cuenca ${st.basin}` : ""}. ` +
    `Se analizan los máximos anuales del caudal medio diario por año hidrológico (${prov.hydrologicalYear ?? "abril–marzo"}), descartando los años con completitud menor que ${fmt((prov.minCompleteness ?? 0.8) * 100, "%", 0)} %: quedan ${fmt(val("n_years")?.value, "-", 0)} años.`);
  d.p(`El ingeniero adoptó esta estación con la justificación: «${r.adopted.justification}».`);
  const rows = res.values.filter((v) => /^qmd_T/.test(v.id)).map((v) => [`T = ${v.id.replace("qmd_T", "")} años`, fmt(v.value, "m3/s")]);
  d.h(2, "Análisis de frecuencia");
  d.p(`Distribución ${res.frequency?.distribution ?? "—"} (koi-flow frecuencia.js), según 3.702.302: el modelo lo elige el proyectista.`);
  if (rows.length) d.table([{ head: "Período de retorno", w: 3 }, { head: "Q medio diario máximo (m³/s)", w: 3, align: "right" }], rows,
    { caption: "Caudales medios diarios máximos en la estación", source: `${MC_EDITION}, 3.702.3 y 3.702.302; datos DGA vía CR2. Corrida ${r.adopted.runId}.` });
  figure(d, r, () => streamflowFigure(res));
  d.note("Son caudales medios diarios: el caudal de diseño es el máximo instantáneo, que se obtiene con el factor de conversión en el capítulo de hidrología.");
  toVerify(d, r);
}

function chapterDesignFlow(d, r) {
  const res = r.result, gov = res.methods?.find((m) => m.role === "governs");
  const Ts = res.T?.values ?? [];
  const val = (id) => res.values.find((x) => x.id === id);
  d.h(1, "Hidrología: caudal de diseño", { pageBreak: true });
  d.h(2, "Método");
  const b = res.basin ?? {};
  d.p(`Cuenca de ${fmt(b.A, "km2")} km², cauce principal de ${fmt(b.L, "km")} km con pendiente media ${fmt(b.S, "m/m")} m/m` +
    `${b.lat != null ? `, centroide en ${fmt(b.lat, "°", 2)}° de latitud` : ""}. Períodos de retorno: ${listEs(Ts)} años; fuente: ${res.T?.source ?? "Tabla 3.702.2.B"}.`);
  const pl = res.pluvial;
  if (pl) {
    const sl = typeof pl.snowLine === "object" && pl.snowLine ? pl.snowLine : { m: pl.snowLine };
    d.p(Number.isFinite(sl.m)
      ? `Línea de nieves a ${fmt(sl.m, "m", 0)} m (${sl.method ?? sl.source ?? "DGA 1995, Tabla 2.1"}); ${pl.how ? `${pl.how}: ` : ""}área pluvial ${fmt(pl.A_km2, "km2")} km² de ${fmt(pl.A_total_km2, "km2")} km² (${fmt((pl.fraction ?? 1) * 100, "%", 0)} %). Los métodos de la DGA usan el área pluvial (§2.1–2.2); la Racional del MC usa el área aportante total (3.702.5).`
      : `Sin línea de nieves para la latitud de la cuenca: los métodos usan el área total (${pl.how ?? "DGA 1995 §2.2"}).`);
    const am = Object.entries(pl.areaByMethod ?? {}).filter(([, x]) => x?.A_km2 != null);
    if (am.length) {
      const names = Object.fromEntries((res.methods ?? []).map((m) => [m.id, m.name]));
      d.table([{ head: "Método", w: 6 }, { head: "Área que usa", w: 2.4 }, { head: "km²", w: 1.6, align: "right" }],
        am.map(([id, x]) => [names[id] ?? id, x.area === "pluvial" ? "pluvial" : "total", fmt(x.A_km2, "km2")]),
        { caption: "Área de la cuenca que usa cada método", source: `DGA (1995) §2.1–2.2 y Tabla 2.1; ${MC_EDITION}, 3.702.5. Corrida ${r.adopted.runId}.`, small: true });
    }
  }
  if (gov) d.p([`Gobierna el método `, { t: gov.name, b: true }, ` (${res.governs?.reason ?? gov.range}; ${gov.source})${gov.zone ? `, zona ${gov.zone} ${gov.zoneNote ? `(${gov.zoneNote})` : ""}` : ""}.`]);
  if (gov?.id === "gauge") {
    const g = gov.station ?? {};
    d.p(`Caudal = cuantil de la estación${g.daily ? ` (máximo medio diario) × factor a caudal instantáneo (${g.factorNote})` : " (crecidas instantáneas)"}` +
      `${g.atSite ? "; la estación está en el sitio, no se transpone" : ` × (A/Ac)^0,88, con A = ${fmt(b.A, "km2")} km² y Ac = ${fmt(g.area_km2, "km2")} km²`}.` +
      `${g.runId ? ` Estación de la corrida ${g.runId}.` : g.reference ? ` Cuantiles tomados de: ${g.reference}.` : ""}`);
  }
  const contrasts = (res.methods ?? []).filter((m) => m.role !== "governs");
  if (contrasts.length) d.p(`Como contraste se calcularon: ${contrasts.map((m) => `${m.name} (${m.source})`).join("; ")}.`);
  const scope = res.scope?.methods ?? [];
  if (scope.length) {
    d.h(2, "Alcance de los métodos");
    d.p("El MC-V3 y la DGA (1995) dicen para qué cuencas vale cada método. Los que quedan fuera de su alcance no se calculan; los que valen solo para algunos períodos de retorno se calculan solo para esos.");
    d.table([{ head: "Método", w: 3.6 }, { head: "Aplica", w: 1.2 }, { head: "Alcance en esta cuenca", w: 7.2 }],
      scope.map((m) => [m.name, m.applies ? (Object.keys(m.outT ?? {}).length ? "en parte" : "sí") : { t: "no", b: true },
        [...(m.reasons ?? []), ...Object.values(m.outT ?? {}), ...(m.notes ?? [])].join(". ") || "dentro del alcance"]),
      { caption: "Alcance de cada método para la cuenca", source: `${MC_EDITION}, 3.702.3, 3.702.5, 3.702.6, 3.702.7 y 3.702.8; DGA (1995) §1, §3.1.1, §3.1.2, §3.1.3, §3.2.1, §3.2.2 y §3.2.4. Corrida ${r.adopted.runId}.`, small: true });
  }

  d.h(2, "Tiempo de concentración");
  const f = Object.values(res.tc?.formulas ?? {});
  const sc = (x) => x.scope ?? res.scope?.tc?.[x.id];
  if (f.length) d.table([{ head: "Fórmula", w: 3 }, { head: "Expresión", w: 4.6 }, { head: "Tc (min)", w: 1.2, align: "right" }, { head: "Aplica", w: 1 }, { head: "Alcance (observación de la tabla)", w: 4.6 }],
    f.map((x) => [x.label, x.expr, fmt(x.min ?? x.raw, "min"), sc(x) ? (sc(x).applies === false ? { t: "no", b: true } : sc(x).applies ? "sí" : "sin comprobar") : "—", sc(x)?.reason ?? ""]),
    { caption: "Tiempo de concentración por fórmula y su alcance (Tabla 3.702.501.A)", source: `${MC_EDITION}, Tabla 3.702.501.A y relieve de la Tabla 3.702.503.B. Corrida ${r.adopted.runId}.`, small: true });
  if (res.tc) d.p(`Tc adoptado: ${fmt(res.tc.adopted, "min")} min — ${res.tc.method}.`);
  if (res.tc?.hu) d.p(`El hidrograma sintético usa Tc = ${fmt(res.tc.hu.min, "min")} min: ${res.tc.hu.note}.`);
  const cn = val("CN");
  if (cn) d.p(`Curva número: CN = ${fmt(cn.value, "-", 1)} — ${cn.method} (${cn.source}).`);

  if (gov) {
    d.h(2, `Cálculo con ${gov.name}`);
    const keys = [...new Set(Ts.flatMap((T) => Object.keys(gov.values?.[T] ?? {})))].filter((k) => k !== "Q");
    const rows = keys.map((k) => [HU_KEYS[k]?.[0] ?? k, HU_KEYS[k]?.[1] ?? "—", ...Ts.map((T) => fmt(gov.values[T]?.[k], HU_KEYS[k]?.[1] === "mm" ? "mm" : undefined))]);
    rows.push([{ t: "Caudal peak", b: true }, "m³/s", ...Ts.map((T) => ({ t: fmt(gov.values[T]?.Q, "m3/s"), b: true }))]);
    d.table([{ head: "Magnitud", w: 4.5 }, { head: "Unidad", w: 1.6 }, ...Ts.map((T) => ({ head: `T = ${T} años`, w: 2, align: "right" }))], rows,
      { caption: `${gov.name}: valores por período de retorno`, source: `${gov.source}. Corrida ${r.adopted.runId}.` });
  }

  const reg = (res.methods ?? []).find((m) => m.id === "regional");
  if (reg?.stations?.length) {
    d.h(2, "Transposición regional");
    d.p(`${reg.name}: ${reg.source}. ${reg.homogeneity ? `Homogeneidad declarada por el ingeniero: ${reg.homogeneity}.` : "La homogeneidad de la región (3.702.8) no está declarada: es decisión del ingeniero."}`);
    d.table([{ head: "Estación", w: 4 }, { head: "Área km²", w: 1.4, align: "right" }, { head: "Años", w: 1, align: "right" }, { head: "Factor inst.", w: 1.3, align: "right" }, { head: "Factor área", w: 1.3, align: "right" }, { head: "Peso", w: 1.1, align: "right" }, ...Ts.map((T) => ({ head: `Q T=${T}`, w: 1.4, align: "right" }))],
      reg.stations.map((st) => [st.name ?? st.code ?? "—", fmt(st.area_km2, "km2"), st.years != null ? String(st.years) : "—", fmt(st.f_inst, "-", 2), fmt(st.f_area, "-", 3), fmt(st.weight, "-", 3), ...Ts.map((T) => fmt(st.Q?.[T], "m3/s"))]),
      { caption: "Estaciones de la transposición regional", source: `Corrida ${r.adopted.runId}.`, small: true });
  }

  d.h(2, "Caudales de diseño");
  const methods = res.methods ?? [];
  d.table([{ head: "Método", w: 5 }, { head: "Rol", w: 1.8 }, ...Ts.map((T) => ({ head: `Q (T = ${T}) m³/s`, w: 2, align: "right" }))],
    methods.map((m) => [m.role === "governs" ? { t: m.name, b: true } : m.name, m.role === "governs" ? "gobierna" : "contraste",
      ...Ts.map((T) => (m.values?.[T]?.Q == null ? { t: "fuera de alcance", i: true } : m.role === "governs" ? { t: fmt(m.values[T].Q, "m3/s"), b: true } : fmt(m.values[T].Q, "m3/s")))]),
    { caption: "Caudales por método", source: `Corrida ${r.adopted.runId}.` });
  figure(d, r, () => designFlowFigure(res));
  const qd = Ts.map((T) => val(`q_design_T${T}`)).filter(Boolean);
  if (qd.length) d.p([`Caudales que pasan a la obra: `, ...qd.flatMap((q, k) => [k ? "; " : "", { t: `${q.label.replace(/^Caudal de diseño, /, "")}: ${fmtU(q.value, q.unit)}`, b: true }]), "."]);
  d.p(`El ingeniero adoptó este caudal con la justificación: «${r.adopted.justification}».`);
  toVerify(d, r);
}

function chapterCulvert(d, r) {
  const res = r.result, c = res.culvert ?? {};
  d.h(1, "Alcantarilla", { pageBreak: true });
  d.h(2, "Geometría");
  const rows = [
    ["Forma y entrada", c.code_label ?? c.shape], ["Código de entrada (HDS-5)", fmt(c.code, "-", 0)],
    c.shape === "box" ? ["Cajón (B × D)", `${fmt(c.B_m, "m")} × ${fmt(c.D_m, "m")} m`] : ["Diámetro", fmtU(c.D_m, "m")],
    ["Conductos", fmt(c.barrels ?? 1, "-", 0)], ["Largo", fmtU(c.length_m, "m")], ["Pendiente", fmtU(c.slope, "m/m")],
    ["n de Manning", fmt(c.n, "-", 3)], ["Ke (pérdida de entrada)", fmt(c.Ke, "-", 2)], ["Cauce", c.stream ?? "—"],
    ["Área útil por conducto", fmtU(c.area_barrel_m2, "m2")],
  ];
  d.table([{ head: "Dato", w: 5 }, { head: "Valor", w: 5 }], rows, { caption: "Geometría de la alcantarilla", source: `Insumos de la corrida ${r.adopted.runId} (Anexo B).` });
  d.h(2, "Funcionamiento hidráulico");
  d.p("La carga a la entrada (He) es la mayor entre el control de entrada (ec. 3.703.303(1).1, polinomios FHWA HDS-5) y el de salida (ecs. 3.703.304(1).1 y (2).1), según el MC-V3 3.703.3.");
  const ks = res.cases ?? [];
  d.table([{ head: "Caso", w: 2 }, { head: "T", w: 0.8, align: "right" }, { head: "Q m³/s", w: 1.3, align: "right" }, { head: "He entrada", w: 1.4, align: "right" }, { head: "He salida", w: 1.4, align: "right" }, { head: "Gobierna", w: 1.4 }, { head: "He máx.", w: 1.3, align: "right" }, { head: "TW m", w: 1.2, align: "right" }, { head: "V salida m/s", w: 1.5, align: "right" }],
    ks.map((k) => [k.kind === "design" ? "Diseño" : "Verificación", String(k.T), fmt(k.Q, "m3/s"), fmt(k.HeInlet, "m"), fmt(k.HeOutlet, "m"), k.control === "inlet" ? "entrada" : "salida", fmt(k.heMax?.value, "m"), fmt(k.TW, "m"), fmt(k.Vout, "m/s")]),
    { caption: "Carga a la entrada y velocidad de salida (m)", source: `Corrida ${r.adopted.runId}.`, small: true });
  const perf = res.tables?.performance?.rows ?? [];
  if (perf.length) {
    const half = Math.ceil(perf.length / 2);
    const rows2 = Array.from({ length: half }, (_, i) => [perf[i], perf[i + half]].flatMap((p) => (p ? [fmt(p.Q, "m3/s"), fmt(p.He, "m"), p.control === "inlet" ? "entrada" : "salida"] : ["", "", ""])));
    const cols = [{ head: "Q m³/s", w: 1, align: "right" }, { head: "He m", w: 1, align: "right" }, { head: "Control", w: 1.2 }];
    d.table([...cols, ...cols], rows2, { caption: "Curva de desempeño He(Q)", source: `Corrida ${r.adopted.runId}.`, small: true });
  }
  figure(d, r, () => culvertFigure(res));
  toVerify(d, r);
}

function chapterBridge(d, r) {
  const res = r.result, b = res.bridge ?? {}, w = r.snapshot?.inputs?.bridge ?? {};
  d.h(1, "Puente", { pageBreak: true });
  d.h(2, "Geometría del cruce");
  const nText = isObj(w.n) ? `planicie izquierda ${fmt(w.n.left ?? w.n.channel, "-", 3)}, cauce ${fmt(w.n.channel, "-", 3)}, planicie derecha ${fmt(w.n.right ?? w.n.channel, "-", 3)}` : fmt(w.n ?? b.n, "-", 3);
  d.table([{ head: "Dato", w: 5 }, { head: "Valor", w: 5 }], [
    ["Cota de bajo viga", fmtU(w.lowChord_m ?? b.lowChord_m, "m")], ["Cota de rasante", fmtU(w.deckTop_m ?? b.deckTop_m, "m")],
    ["Largo del tablero", w.deckLength_m != null ? fmtU(w.deckLength_m, "m") : "—"], ["n de Manning", nText],
    ["Pilas", String((w.piers ?? []).length)], ["Estribos", (w.abutments ?? []).map((a) => (a.side === "left" ? "izquierdo" : "derecho")).join(" y ") || "—"],
    ["Lecho", w.bed?.cohesive ? `cohesivo, γs = ${fmt(w.bed.gammaS, "-", 2)} t/m³` : `D50 = ${fmt(w.bed?.D50_mm, "mm")} mm${w.bed?.D84_mm ? `, D84 = ${fmt(w.bed.D84_mm, "mm")} mm` : ""}`],
    ["Borde aguas abajo", w.downstream?.wse_m != null ? `nivel ${fmtU(w.downstream.wse_m, "m")}` : w.downstream?.slope != null ? `altura normal con pendiente ${fmt(w.downstream.slope, "m/m")} m/m` : "altura normal con la pendiente media del lecho"],
  ], { caption: "Datos del puente", source: `Insumos de la corrida ${r.adopted.runId} (Anexo B).` });
  const fromReach = b.fromReach?.sections;
  if (Array.isArray(fromReach)) {
    const SRC = { dem: "DEM (solo trazado)", project_dem: "DEM del proyecto", survey: "levantamiento", terrain: "superficie del plano CAD (fusionada)", hecras: "modelo HEC-RAS", manual: "ingresada a mano" };
    d.table([{ head: "Estación m", w: 1.3, align: "right" }, { head: "Sección", w: 1.8 }, { head: "Cota mínima m", w: 1.5, align: "right" }, { head: "Puntos", w: 0.9, align: "right" }, { head: "Bordes del cauce m", w: 1.9 }, { head: "Geometría", w: 2.4 }],
      fromReach.map((s) => [fmt(s.station, "m", 1), s.id === b.fromReach.bridgeSection ? `${s.id} (puente)` : s.name ?? s.id, fmt(s.zmin, "m"), String(s.points), s.banks ? `${fmt(s.banks[0], "m", 1)} – ${fmt(s.banks[1], "m", 1)}` : "—",
        `${SRC[s.source] ?? s.source ?? "—"}${s.provenance?.runId ? `, corrida ${s.provenance.runId}` : s.provenance?.file ? `, ${s.provenance.file}` : ""}`]),
      { caption: "Secciones del tramo dibujado en el mapa (inputs.reach), con la procedencia de su geometría", source: `Corrida ${r.adopted.runId}.`, small: true });
  } else if (Array.isArray(w.sections)) {
    d.table([{ head: "Estación m", w: 1.4, align: "right" }, { head: "Nombre", w: 2.2 }, { head: "Cota mínima m", w: 1.6, align: "right" }, { head: "Puntos", w: 1, align: "right" }, { head: "Bordes del cauce m", w: 2.2 }],
      [...w.sections].sort((a, c) => a.station - c.station).map((s, i) => [fmt(s.station, "m", 1), s.bridge ? "puente" : s.name ?? `sección ${i + 1}`, fmt(Math.min(...s.pts.map((p) => p.z)), "m"), String(s.pts.length), s.banks ? `${fmt(s.banks[0], "m", 1)} – ${fmt(s.banks[1], "m", 1)}` : "—"]),
      { caption: "Secciones transversales del tramo (estación creciente hacia aguas abajo)", source: `Corrida ${r.adopted.runId}.`, small: true });
  }
  d.h(2, "Eje hidráulico y revancha");
  const SF = { conveyance: "conducción media, Sf = ((Q1+Q2)/(K1+K2))², como HEC-RAS por defecto", arithmetic: "media aritmética de Sf", geometric: "media geométrica de Sf", harmonic: "media armónica de Sf" };
  // runs from before the frictionSlope input averaged Sf arithmetically
  d.p(`Eje hidráulico 1D en flujo permanente por paso estándar, con pérdidas por fricción (pendiente de fricción entre secciones por ${SF[b.frictionSlope ?? "arithmetic"] ?? b.frictionSlope}), contracción y expansión (koi-flow remanso.js); ` +
    "las pilas se descuentan del área de la sección del puente. Si el agua alcanza el bajo viga, el nivel aguas arriba sale de la rutina de presión y vertedero (puente_presion.js). Revancha exigida: 1,0 m con el caudal de diseño y 0,30 m con el de verificación (Tabla 3.702.2.B, notas 3 y 4).");
  const ks = res.cases ?? [];
  d.table([{ head: "Caso", w: 1.8 }, { head: "T", w: 0.7, align: "right" }, { head: "Q m³/s", w: 1.2, align: "right" }, { head: "Nivel m", w: 1.3, align: "right" }, { head: "Revancha m", w: 1.3, align: "right" }, { head: "V m/s", w: 1, align: "right" }, { head: "Froude", w: 1, align: "right" }, { head: "α", w: 0.8, align: "right" }, { head: "Régimen", w: 2 }],
    ks.map((k) => [k.kind === "design" ? "Diseño" : "Verificación", String(k.T), fmt(k.Q, "m3/s"), fmt(k.wse, "m"), fmt(k.freeboard, "m"), fmt(k.velocity, "m/s"), fmt(k.froude, "-", 2), fmt(k.alpha ?? 1, "-", 2), k.regime === "libre" ? "superficie libre" : k.regime]),
    { caption: "Nivel de agua y revancha en el puente", source: `Corrida ${r.adopted.runId}.`, small: true });
  if (res.profiles?.length)
    d.table([{ head: "Perfil", w: 2.6 }, { head: "T", w: 0.7, align: "right" }, { head: "Q m³/s", w: 1.2, align: "right" }, { head: "Nivel m", w: 1.3, align: "right" }, { head: "Revancha m", w: 1.3, align: "right" }, { head: "V m/s", w: 1, align: "right" }, { head: "Froude", w: 1, align: "right" }, { head: "Régimen", w: 2 }],
      res.profiles.map((k) => [k.name, k.T != null ? String(k.T) : "—", fmt(k.Q, "m3/s"), fmt(k.wse, "m"), fmt(k.freeboard, "m"), fmt(k.velocity, "m/s"), fmt(k.froude, "-", 2), k.regime === "libre" ? "superficie libre" : k.regime]),
      { caption: "Otros perfiles de caudal (informativos: sin verificación de revancha ni socavación)", source: `Corrida ${r.adopted.runId}.`, small: true });
  for (const k of ks.filter((x) => x.split?.length > 1)) {
    const zone = { left: "Planicie izquierda", channel: "Cauce", right: "Planicie derecha" };
    d.table([{ head: "Subsección", w: 3 }, { head: "n", w: 1, align: "right" }, { head: "Área m²", w: 1.4, align: "right" }, { head: "Q m³/s", w: 1.4, align: "right" }, { head: "V m/s", w: 1.2, align: "right" }],
      k.split.map((x) => [zone[x.zone] ?? x.zone, fmt(x.n, "-", 3), fmt(x.A, "-", 1), fmt(x.Q, "m3/s"), fmt(x.V, "m/s")]),
      { caption: `Reparto del caudal en la sección del puente, ${k.kind === "design" ? "diseño" : "verificación"} (T = ${k.T})`, source: `Conducción subdividida por n. Corrida ${r.adopted.runId}.`, small: true });
  }
  if (ks[0]?.profile?.length) {
    const prof = ks[0].profile;
    d.table([{ head: "Estación m", w: 1.4, align: "right" }, { head: "Sección", w: 2 }, ...ks.flatMap((k) => [{ head: `Nivel ${k.kind === "design" ? "diseño" : "verif."} m`, w: 1.6, align: "right" }, { head: "V m/s", w: 1, align: "right" }])],
      prof.map((p, i) => [fmt(p.station, "m", 1), p.name ?? "", ...ks.flatMap((k) => [fmt(k.profile[i]?.wse, "m"), fmt(k.profile[i]?.V, "m/s")])]),
      { caption: "Eje hidráulico en el tramo", source: `Corrida ${r.adopted.runId}.`, small: true });
  }
  figure(d, r, () => bridgeProfileFigure(res));
  bridgeHecras(d, r, ks);

  d.h(2, "Socavación");
  d.p("Socavación con el mismo período de retorno que el diseño y la verificación (Tabla 3.702.2.B, nota 1), en aguas claras con transporte incipiente (3.707.401). La general se calcula por franjas de la sección del puente con Lischtvan-Lebediev y con Neill (3.707.405); el MC advierte que Neill da valores mayores y que pueden usarse valores intermedios. La local en pilas sigue 3.707.402 y en estribos 3.707.403.");
  d.table([{ head: "Caso", w: 1.8 }, { head: "General LL m", w: 1.5, align: "right" }, { head: "General Neill m", w: 1.6, align: "right" }],
    ks.map((k) => [k.kind === "design" ? "Diseño" : "Verificación", fmt(k.generalMaxLL, "m"), k.generalMaxNeill != null ? fmt(k.generalMaxNeill, "m") : "no aplica"]),
    { caption: "Socavación general máxima en la sección del puente", source: `${MC_EDITION}, ecs. 3.707.405(2).4–8. Corrida ${r.adopted.runId}.`, small: true });
  const pierRows = ks.flatMap((k) => (k.piers ?? []).map((p) => [k.kind === "design" ? "Diseño" : "Verificación", String(p.pier), fmt(p.h, "m"), fmt(p.V, "m/s"), fmt(p.F, "-", 2), p.Sc?.chosen ?? "—", fmt(p.K, "-", 2), fmt(p.local, "m"), fmt(p.generalLL, "m"), fmt(p.totalLL, "m"), fmt(p.bedAfterLL, "m")]));
  if (pierRows.length) d.table([{ head: "Caso", w: 1.6 }, { head: "Pila", w: 0.7, align: "right" }, { head: "h m", w: 0.9, align: "right" }, { head: "V m/s", w: 0.9, align: "right" }, { head: "F", w: 0.8, align: "right" }, { head: "Fórmula", w: 1, align: "right" }, { head: "K", w: 0.8, align: "right" }, { head: "Local m", w: 1, align: "right" }, { head: "General LL m", w: 1.2, align: "right" }, { head: "Total m", w: 1, align: "right" }, { head: "Cota lecho m", w: 1.3, align: "right" }],
    pierRows, { caption: "Socavación en pilas (local + general de su franja)", source: `${MC_EDITION}, ecs. 3.707.402(1).1–3 y 3.707.402(2).1–2. Corrida ${r.adopted.runId}.`, small: true });
  const abRows = ks.flatMap((k) => (k.abutments ?? []).map((a) => [k.kind === "design" ? "Diseño" : "Verificación", a.side === "left" ? "izquierdo" : "derecho", fmt(a.length_m, "m", 1), fmt(a.h, "m"), fmt(a.melville, "m"), fmt(a.luch, "m"), a.chosen === "Melville" ? "Melville" : "mayor", fmt(a.value, "m")]));
  if (abRows.length) d.table([{ head: "Caso", w: 1.6 }, { head: "Estribo", w: 1.2 }, { head: "L m", w: 0.9, align: "right" }, { head: "h m", w: 0.9, align: "right" }, { head: "Melville m", w: 1.2, align: "right" }, { head: "Liu m", w: 1, align: "right" }, { head: "Se toma", w: 1.1 }, { head: "Local m", w: 1, align: "right" }],
    abRows, { caption: "Socavación local en estribos", source: `${MC_EDITION}, ecs. 3.707.403(1).1 y 3.707.403(2).3. Corrida ${r.adopted.runId}.`, small: true });
  figure(d, r, () => bridgeSectionFigure(res, r.snapshot?.inputs));
  bridgeHec18(d, r, ks);
  d.p("La cota de socavación de diseño, y con ella la de fundación, la adopta el ingeniero a partir de los valores del MC-V3.");
  toVerify(d, r);
}

const caseName = (k) => (k.kind === "design" ? "Diseño" : "Verificación");

/** Bridge chapter: our levels against the HEC-RAS levels given for the same flows (inputs.bridge.hecrasCheck). */
function bridgeHecras(d, r, ks) {
  const hc = ks.filter((k) => k.hecras?.points?.length);
  if (!hc.length) {
    const f = (r.result.flags ?? []).find((x) => x.code === "no_hecras_check");
    if (f) d.p(`Contraste con HEC-RAS: no hay. ${f.message.charAt(0).toUpperCase()}${f.message.slice(1)}.`);
    return;
  }
  const h0 = hc[0].hecras;
  d.p(`Contraste con HEC-RAS: los niveles de este eje se comparan con los de un modelo HEC-RAS del mismo tramo para los mismos caudales (${h0.source}). ` +
    `Diferencia = nivel de este eje − nivel de HEC-RAS; tolerancia ${fmt(h0.tolerance, "m", 2)} m. ${hc.every((k) => k.hecras.ok) ? "Todos los puntos quedan dentro de la tolerancia." : "Hay puntos fuera de la tolerancia (ver «Puntos a verificar»)."}`);
  const rows = hc.flatMap((k) => {
    const pts = k.hecras.points.length > 12 ? [...new Set([k.hecras.ref, k.hecras.worst])] : k.hecras.points;
    return pts.map((p) => [caseName(k), p.where.replace(/^en /, ""), fmt(p.ours, "m"), fmt(p.hecras, "m"), fmt(p.diff, "m"), Math.abs(p.diff) <= k.hecras.tolerance + 1e-9 ? "sí" : "no"]);
  });
  d.table([{ head: "Caso", w: 1.4 }, { head: "Punto", w: 2.6 }, { head: "Este eje m", w: 1.3, align: "right" }, { head: "HEC-RAS m", w: 1.3, align: "right" }, { head: "Diferencia m", w: 1.3, align: "right" }, { head: "Dentro de tolerancia", w: 1.4 }],
    rows, { caption: "Niveles de agua contra HEC-RAS", source: `${h0.source}. Corrida ${r.adopted.runId}.`, small: true });
  for (const k of hc.filter((x) => x.hecras.points.length > 12))
    d.p(`${caseName(k)}: ${k.hecras.points.length} puntos comparados; máxima diferencia absoluta ${fmt(k.hecras.maxAbs, "m")} m (${k.hecras.worst.where}). La tabla muestra el punto de referencia y el de mayor diferencia; el detalle está en la corrida.`);
}

/** Bridge chapter: FHWA HEC-18 scour with the same hydraulics, as a contrast to the MC-V3 values (which govern). */
function bridgeHec18(d, r, ks) {
  const hk = ks.filter((k) => k.hec18);
  if (!hk.length) return;
  d.h(3, "Contraste con HEC-18 (FHWA)");
  d.p("Como contraste, y no como valor de diseño (en Chile rige el MC-V3 3.707.4), la socavación se calcula también con FHWA HEC-18, 5.ª ed. (2012), con la misma hidráulica: " +
    "contracción de Laursen en lecho vivo o agua clara según la velocidad crítica del D50 en la sección de aproximación (ecs. 6.1–6.5), pilas con la ecuación HEC-18/CSU (ec. 7.1, con K1, K2, K3 y el factor de pila ancha cuando aplica; en agua clara con lecho grueso, la ec. 7.34) " +
    "y estribos con Froehlich (ec. 8.1) o HIRE (ec. 8.2, L/ya > 25), más el método NCHRP 24-20 (ecs. 8.3–8.6), que ya incluye la contracción. La sección de aproximación es la inmediatamente aguas arriba del puente.");
  const ZN = { channel: "cauce", left: "planicie izquierda", right: "planicie derecha" };
  const cRows = hk.flatMap((k) => Object.entries(k.hec18.contraction).map(([z, c]) => [caseName(k), ZN[z], c.regime === "live" ? "lecho vivo" : "agua clara", fmt(c.V1, "m/s"), fmt(c.Vc, "m/s"), fmt(c.value, "m"),
    z === "channel" ? `${fmt(k.generalMaxLL, "m")} / ${k.generalMaxNeill != null ? fmt(k.generalMaxNeill, "m") : "—"}` : "—"]));
  if (cRows.length) d.table([{ head: "Caso", w: 1.4 }, { head: "Zona", w: 1.6 }, { head: "Régimen", w: 1.2 }, { head: "V m/s", w: 0.9, align: "right" }, { head: "Vc m/s", w: 0.9, align: "right" }, { head: "HEC-18 contracción m", w: 1.5, align: "right" }, { head: "MC general LL / Neill m", w: 1.8, align: "right" }],
    cRows, { caption: "Socavación por contracción (HEC-18) y general (MC-V3)", source: `FHWA HEC-18 (2012), ecs. 6.1–6.5; ${MC_EDITION}, 3.707.405. Corrida ${r.adopted.runId}.`, small: true });
  const pRows = hk.flatMap((k) => k.hec18.piers.map((p) => [caseName(k), String(p.pier), fmt(p.y1, "m"), fmt(p.V1, "m/s"), p.method, fmt(p.mcLocal, "m"), fmt(p.local, "m"), fmt(p.mcTotal, "m"), fmt(p.total, "m")]));
  if (pRows.length) d.table([{ head: "Caso", w: 1.3 }, { head: "Pila", w: 0.6, align: "right" }, { head: "y1 m", w: 0.8, align: "right" }, { head: "V1 m/s", w: 0.9, align: "right" }, { head: "HEC-18", w: 1.9 }, { head: "MC local m", w: 1, align: "right" }, { head: "HEC-18 local m", w: 1.1, align: "right" }, { head: "MC total m", w: 1, align: "right" }, { head: "HEC-18 total m", w: 1.1, align: "right" }],
    pRows, { caption: "Pilas: MC-V3 contra HEC-18 (total MC = general LL + local; total HEC-18 = contracción + local)", source: `FHWA HEC-18 (2012), ecs. 7.1–7.4, 7.20–7.21 y 7.34; ${MC_EDITION}, 3.707.402. Corrida ${r.adopted.runId}.`, small: true });
  const aRows = hk.flatMap((k) => k.hec18.abutments.map((a) => [caseName(k), a.side === "left" ? "izquierdo" : "derecho", fmt(a.mcLocal, "m"), a.local ? `${fmt(a.local.ys, "m")} (${a.local.method})` : "—", fmt(a.total, "m"),
    a.nchrp ? `${fmt(a.nchrp.ys, "m")} (${a.nchrp.condition}, α ${fmt(a.nchrp.alpha, "-", 2)})` : "—"]));
  if (aRows.length) d.table([{ head: "Caso", w: 1.3 }, { head: "Estribo", w: 1.1 }, { head: "MC local m", w: 1.1, align: "right" }, { head: "HEC-18 local m", w: 1.8, align: "right" }, { head: "HEC-18 contracción + local m", w: 1.6, align: "right" }, { head: "NCHRP 24-20 total m", w: 1.8, align: "right" }],
    aRows, { caption: "Estribos: MC-V3 contra HEC-18", source: `FHWA HEC-18 (2012), ecs. 8.1–8.6 y Figuras 8.9–8.12; ${MC_EDITION}, 3.707.403. Corrida ${r.adopted.runId}.`, small: true });
}

function chapterChecks(d, runs) {
  const st = runs.culvert ?? runs.bridge;
  const checks = st?.result.checks ?? [];
  if (!checks.length) return;
  d.h(1, "Verificaciones normativas", { pageBreak: true });
  const sign = { "<=": "≤", ">=": "≥", ">": ">", "<": "<" };
  d.table([{ head: "Verificación", w: 5 }, { head: "Valor", w: 1.4, align: "right" }, { head: "Condición", w: 1.8 }, { head: "Cumple", w: 1.3 }, { head: "Fuente", w: 3.1 }],
    checks.map((c) => [c.label, fmt(c.value, c.unit), `${sign[c.cmp] ?? c.cmp} ${fmt(c.limit, c.unit)} ${unitText(c.unit)}`, c.ok ? "sí" : { t: "NO", b: true, color: "B03A2E" }, c.source ?? ""]),
    { caption: "Verificaciones del MC-V3", source: `Corrida ${st.adopted.runId}.` });
  const fails = checks.filter((c) => !c.ok);
  if (!fails.length) d.p("La obra cumple todas las verificaciones de la tabla.");
  else {
    d.warn([{ t: "No cumple: ", b: true }, fails.map((c) => c.label).join("; ") + "."]);
    for (const c of fails) if (c.note) d.p(`${c.label}: ${c.note}.`);
  }
}

function chapterAssumptions(d, runs) {
  d.h(1, "Supuestos y alertas");
  d.p("Los supuestos de cada etapa vienen de la corrida que produjo sus valores. Las alertas son las que la corrida dejó para que el ingeniero las revise.");
  for (const s of STAGES) {
    const r = runs[s.key];
    if (!r) continue;
    const ass = [...new Set(r.result.values.flatMap((v) => v.assumptions ?? []))];
    const warns = [...new Set(r.result.warnings ?? [])];
    if (!ass.length && !warns.length) continue;
    d.h(2, `${s.title} (${r.adopted.runId})`);
    if (ass.length) { d.p({ t: "Supuestos", b: true }); d.bullets(ass); }
    if (warns.length) { d.p({ t: "Alertas", b: true }); d.bullets(warns); }
  }
}

const raw = (v) => (typeof v === "number" ? String(v).replace(".", ",").replace(/^-/, "−") : fmt(v));
/** Flatten the case inputs of a stage into key → value rows (long point lists are summarized). */
function flatten(obj, prefix = "", out = []) {
  if (Array.isArray(obj)) {
    if (obj.every((x) => !isObj(x) && !Array.isArray(x))) out.push([prefix, obj.map(raw).join("; ")]);
    else if (obj.length > 6 || obj.some((x) => isObj(x) && Array.isArray(x.pts))) obj.forEach((x, i) => (isObj(x) && Array.isArray(x.pts) ? flatten({ ...x, pts: `${x.pts.length} puntos (s, z)` }, `${prefix}[${i}]`, out) : flatten(x, `${prefix}[${i}]`, out)));
    else obj.forEach((x, i) => flatten(x, `${prefix}[${i}]`, out));
  } else if (isObj(obj)) for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  else out.push([prefix, raw(obj)]);
  return out;
}
const INPUT_KEYS = { watershed: ["site", "inputs.watershed"], streamflow: ["inputs.streamflow"], design_flow: ["inputs.design_flow", "inputs.rainfall", "inputs.return_period"], culvert: ["inputs.culvert", "inputs.return_period", "inputs.reach"], bridge: ["inputs.bridge", "inputs.reach"] };

function annexes(d, runs) {
  d.hPlain(1, "Anexo A. Valores con su trazabilidad", { pageBreak: true });
  d.p("Cada valor de las corridas adoptadas con su método y su fuente (tabla, cláusula o ecuación).");
  for (const s of STAGES) {
    const r = runs[s.key];
    if (!r) continue;
    d.table([{ head: "Valor", w: 4.2 }, { head: "Cifra", w: 1.4, align: "right" }, { head: "Unidad", w: 1 }, { head: "Método", w: 4 }, { head: "Fuente", w: 3.6 }],
      r.result.values.map((v) => [v.label, fmt(v.value, v.unit), unitText(v.unit), v.method ?? "", v.source ?? ""]),
      { caption: `${s.title}: valores de la corrida ${r.adopted.runId}`, small: true });
  }
  d.hPlain(1, "Anexo B. Insumos de cada corrida", { pageBreak: true });
  d.p("Insumos tal como estaban en el caso al correr cada etapa (copia guardada con la corrida).");
  for (const s of STAGES) {
    const r = runs[s.key];
    if (!r?.snapshot) continue;
    const rows = [];
    rows.push(["structure", `${r.snapshot.structure?.type ?? "—"}${r.snapshot.structure?.roadCategory ? ` · ${r.snapshot.structure.roadCategory}` : ""}`]);
    const ups = { design_flow: ["watershed", "streamflow"], culvert: ["design_flow"], bridge: ["design_flow"] }[s.key] ?? [];
    for (const up of ups) if (r.snapshot.adopted?.[up]?.runId) rows.push([`adopted.${up}.runId`, r.snapshot.adopted[up].runId]);
    for (const path of INPUT_KEYS[s.key]) {
      if (path === "inputs.reach" && !r.snapshot?.inputs?.[s.key]?.fromReach) continue;
      let v = path.split(".").reduce((o, k) => o?.[k], r.snapshot);
      // the map lines of the reach are summarized: the hydraulics read the stations and the points
      if (path === "inputs.reach" && v) v = { ...v, axis: `${v.axis?.length ?? 0} vértices (WGS84)`, sections: (v.sections ?? []).map(({ line, ...x }) => x) };
      if (v != null) flatten(v, path, rows);
    }
    d.table([{ head: "Insumo", w: 5 }, { head: "Valor", w: 7 }], rows, { caption: `${s.title}: insumos de la corrida ${r.adopted.runId}`, small: true });
  }
  d.hPlain(1, "Anexo C. Integridad de las corridas", { pageBreak: true });
  d.p("Cada corrida guarda una copia del caso y su resultado con su huella SHA-256. Al generar esta memoria se recalcularon las huellas y coinciden con las del manifiesto.");
  d.table([{ head: "Etapa", w: 2 }, { head: "runId", w: 3 }, { head: "Contrato", w: 1.2 }, { head: "koi-flow", w: 1.3 }, { head: "SHA-256 caso", w: 2.4 }, { head: "SHA-256 resultado", w: 2.4 }, { head: "Íntegra", w: 1 }],
    STAGES.filter((s) => runs[s.key]).map((s) => {
      const m = runs[s.key].manifest, h = (role) => (m.inputs.concat(m.outputs).find((x) => x.role === role)?.sha256 ?? "").slice(0, 16);
      return [s.title, m.runId, m.contractVersion, (m.externals?.koiFlow?.commit ?? "").slice(0, 7), h("case"), h("result"), runs[s.key].intact ? "sí" : "NO"];
    }), { caption: "Corridas que respaldan esta memoria", small: true });
}

// ------------------------------------------------------------------ op

export default {
  name: "report",
  summary: "Memoria hidráulica DOCX: transcribe las corridas adoptadas (cuenca, caudal, obra) con método, cláusula, insumos, supuestos y runId; no recalcula.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    const o = caseData.inputs?.report ?? {};
    if (o != null && !isObj(o)) reject(["inputs.report: { project?, client?, author?, reviewer?, date? }"]);
    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code && f.message === message)) flags.push({ code, message }); };
    const runs = loadStages(caseData, casePath);
    const issues = chainChecks(caseData, runs, flag);
    const draft = issues.length > 0;
    const type = caseData.structure?.type;
    const obra = type === "culvert" ? "alcantarilla" : type === "bridge" ? "puente" : "obra";
    const delaObra = type === "bridge" ? "del puente" : `de la ${obra}`;
    const via = { primary: "autopistas, autorrutas y caminos primarios (carreteras)", collector: "colectores, locales y de desarrollo (caminos)" }[caseData.structure?.roadCategory];

    const d = new Docx({
      title: `Memoria hidráulica — ${caseData.name}`, header: `Memoria hidráulica · ${caseData.name}`,
      footer: `nxh ${ENGINE.version} · contrato HIDRO ${CONTRACT_VERSION}`, draft, author: o.author,
    });
    // cover
    d.title("Memoria hidráulica");
    d.subtitle(caseData.name);
    d.subtitle(`${obra[0].toUpperCase()}${obra.slice(1)}${via ? ` · vía: ${via}` : ""}`);
    const meta = [["Proyecto", o.project], ["Mandante", o.client], ["Elaboró", o.author], ["Revisó", o.reviewer], ["Fecha", o.date ?? dateEs(new Date().toISOString())]].filter(([, v]) => v);
    d.p(meta.flatMap(([k, v], i) => [{ t: `${i ? "\n" : ""}${k}: `, b: true }, String(v)]), { spacingAfter: 480 });
    d.note(`Documento generado por nxh ${ENGINE.version} (contrato HIDRO ${CONTRACT_VERSION}). Transcribe las corridas que el ingeniero adoptó en el caso, sin recalcular: cada valor cita su método, su fuente y la corrida (runId) que lo produjo, y el Anexo C deja la huella de cada corrida.`);
    if (draft) { d.warn([{ t: "BORRADOR. ", b: true }, "La cadena de corridas adoptadas no es consistente:"]); d.bullets(issues); }
    d.pageBreak();
    d.toc();

    // 1. Antecedentes
    d.part("body");
    d.h(1, "Antecedentes", { pageBreak: true });
    d.h(2, "Objeto");
    const chapters = STAGES.filter((s) => runs[s.key]).map((s) => s.title.toLowerCase());
    d.p(`Esta memoria documenta el diseño hidráulico ${delaObra} «${caseData.name}»${caseData.site?.label ? `, en ${caseData.site.label}` : ""}. Contiene: ${chapters.join("; ")}${(runs.culvert ?? runs.bridge)?.result.checks?.length ? "; y las verificaciones normativas" : ""}.`);
    d.h(2, "Normativa y referencias");
    d.bullets([
      `Manual de Carreteras, Volumen 3 (${MC_EDITION}): 3.702 hidrología${runs.culvert ? ", 3.703 alcantarillas" : ""}${runs.bridge ? ", 3.707 puentes y socavación" : ""}.`,
      ...(runs.design_flow ? ["DGA (1995), Manual de cálculo de crecidas y caudales mínimos en cuencas sin información fluviométrica."] : []),
      ...(runs.streamflow ? ["Registros fluviométricos de la DGA, compilados por el CR2 (Centro de Ciencia del Clima y la Resiliencia)."] : []),
      ...(runs.culvert ? ["FHWA HDS-5, Hydraulic Design of Highway Culverts (polinomios de control de entrada)."] : []),
      ...(runs.watershed ? [`${runs.watershed.result.dem?.name ?? "Modelo de elevación"} para la delimitación de la cuenca.`] : []),
      `Motor de cálculo: nxh ${ENGINE.version}, contrato HIDRO ${CONTRACT_VERSION}; koi-flow ${KOI_PINNED_COMMIT.slice(0, 7)} (hidráulica 1D, frecuencia, métodos DGA).`,
    ]);
    const st = runs.culvert ?? runs.bridge;
    const Tcases = st?.result.cases?.map((k) => [k.kind === "design" ? "Diseño" : "Verificación", String(k.T), fmt(k.Q, "m3/s")]) ?? [];
    if (Tcases.length) {
      d.h(2, "Períodos de retorno");
      d.table([{ head: "Caso", w: 3 }, { head: "T (años)", w: 2, align: "right" }, { head: "Q (m³/s)", w: 2, align: "right" }], Tcases,
        { caption: "Períodos de retorno y caudales de la obra", source: `${MC_EDITION}, Tabla 3.702.2.B. Corrida ${st.adopted.runId}.` });
    }
    d.h(2, "Corridas adoptadas");
    d.table([{ head: "Etapa", w: 3 }, { head: "runId", w: 3 }, { head: "Fecha", w: 2.2 }, { head: "Calidad", w: 1.2 }, { head: "Justificación del ingeniero", w: 6 }],
      STAGES.filter((s) => runs[s.key]).map((s) => { const r = runs[s.key]; return [s.title, r.adopted.runId, dateEs(r.manifest.finishedAt ?? r.manifest.startedAt), r.result.quality === "verify" ? "verificar" : r.result.quality ?? "—", r.adopted.justification]; }),
      { caption: "Decisiones adoptadas en el caso", small: true });

    if (runs.watershed) chapterWatershed(d, runs.watershed, caseData);
    if (runs.streamflow) chapterStreamflow(d, runs.streamflow);
    if (runs.design_flow) chapterDesignFlow(d, runs.design_flow);
    if (runs.culvert) chapterCulvert(d, runs.culvert);
    if (runs.bridge) chapterBridge(d, runs.bridge);
    chapterChecks(d, runs);
    chapterAssumptions(d, runs);
    d.part("annex");
    annexes(d, runs);

    const docx = d.build();
    const included = STAGES.filter((s) => runs[s.key]).map((s) => ({ stage: s.key, runId: runs[s.key].adopted.runId, quality: runs[s.key].result.quality ?? null }));
    const verify = draft || included.some((x) => x.quality === "verify");
    return {
      op: "report",
      quality: verify ? "verify" : "ok",
      draft,
      flags,
      values: [],
      warnings: [...(draft ? ["BORRADOR: la cadena de corridas adoptadas no es consistente"] : []), ...flags.map((f) => f.message),
        ...(included.some((x) => x.quality === "verify") ? ["hay corridas con calidad «verificar»: sus alertas quedan en la memoria"] : [])],
      report: { runs: included, chapters: included.map((x) => x.stage), compliant: st?.result.compliant ?? null, bytes: docx.length, blocks: "memoria.blocks.json", figures: d.media.length },
      artifacts: [
        { role: "report", file: "memoria.docx", content: docx },
        // the same content as neutral blocks, for the memoria of the whole obra (§4.9)
        { role: "report_blocks", file: "memoria.blocks.json", content: Buffer.from(JSON.stringify({
          schema: "hidro-report-blocks/1", name: caseData.name, structure: type ?? null, draft, issues, compliant: st?.result.compliant ?? null,
          engine: `nxh ${ENGINE.version}`, contract: CONTRACT_VERSION, runs: included, blocks: d.blocks,
        })) },
        ...d.media.map((m, k) => ({ role: "report_figure", file: `figura-${k + 1}.png`, content: m.data })),
      ],
    };
  },
};
