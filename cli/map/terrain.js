// nxh map — terrain mode (HIDRO-CONTRACT §4.12): a CAD plan (DWG or DXF) becomes the surface of the
// channel, fused with the DEM for the floodplains, and the reach sections are cut from it. Every
// automatic choice (layers, CRS and datum, method, cell, coverage, placement, base, feather, vertical
// shift) is shown and can be changed here before building; the sections stay editable in Tramo.
// Text from the plan, the case or a run goes into the DOM as text nodes (el(), textContent) or through
// esc() for Leaflet tooltips; never as HTML.
/* global L */
import { toUtm, fromUtm } from "/geo.js";

const X = window.nxh;
const { map, el, esc, nf, api, flash } = X;
const $ = (id) => document.getElementById(id);
const post = (path, obj) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
const busy = (on, text) => X.busy(on, text, "la corrida queda registrada en el almacén del caso");
const numIn = (v) => { const t = String(v ?? "").trim().replace(",", "."); if (t === "") return null; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
const input = (value, attrs = {}) => { const i = el("input", { type: "number", step: "any", ...attrs }); if (value != null) i.value = String(value); return i; };
const select = (opts, value, attrs = {}) => {
  const s = el("select", { class: "inl", ...attrs });
  for (const [v, t] of opts) { const o = el("option", { value: v }, t); if (String(v) === String(value ?? "")) o.selected = true; s.append(o); }
  return s;
};
const field = (label, node) => el("div", {}, el("label", {}, label), node);
const btn = (text, onclick, cls = "") => el("button", { class: cls, onclick }, text);
const EPSG = [[32718, "UTM 18S WGS84 (EPSG:32718)"], [32719, "UTM 19S WGS84 (EPSG:32719)"], [5362, "SIRGAS-Chile UTM 18S (5362)"], [5361, "SIRGAS-Chile UTM 19S (5361)"],
  [24878, "PSAD56 UTM 18S (24878)"], [24879, "PSAD56 UTM 19S (24879)"], [29188, "SAD69 UTM 18S (29188)"], [29189, "SAD69 UTM 19S (29189)"]];

let active = false;
let T = null;            // GET /api/terrain
let insp = null;         // last /api/terrain/inspect
let runSel = null, runDetail = null;
let showSurface = true;
/** the engineer's choices (sent to inspect and build) */
const o = { file: null, layers: null, crsMode: "auto", epsg: 32719, zone: 19, hemisphere: "S", datum: "WGS84", method: "auto", cell_m: null, coverage_m: null, use_text: false,
  dx: 0, dy: 0, dz: 0, base: "dem", feather_m: null, base_dz: "", margin_m: null, demPath: null };

const layers = { preview: L.layerGroup().addTo(map), surface: L.layerGroup().addTo(map), handle: L.layerGroup().addTo(map) };

// ------------------------------------------------------------------ data
function fromCase(t) {
  if (!t?.cad) return;
  const c = t.cad;
  o.file = c.file; o.layers = c.layers ?? null; o.method = c.method ?? "auto"; o.cell_m = c.cell_m ?? null; o.coverage_m = c.coverage_m ?? null; o.use_text = !!c.use_text;
  o.dx = c.offset?.dx ?? 0; o.dy = c.offset?.dy ?? 0; o.dz = c.offset?.dz ?? 0;
  if (c.crs?.epsg) { o.crsMode = "epsg"; o.epsg = c.crs.epsg; } else if (c.crs?.zone) { o.crsMode = "zone"; o.zone = c.crs.zone; o.hemisphere = c.crs.hemisphere ?? "S"; o.datum = c.crs.datum ?? "WGS84"; }
  const f = t.fuse ?? { base: "none" };
  o.base = f.base ?? "dem"; o.feather_m = f.feather_m ?? null; o.base_dz = f.base_dz ?? ""; o.margin_m = f.margin_m ?? null; o.demPath = f.dem?.path ?? null;
}

function cadBody() {
  return {
    file: o.file, ...(o.layers ? { layers: o.layers } : {}),
    ...(o.crsMode === "epsg" ? { crs: { epsg: Number(o.epsg) } } : o.crsMode === "zone" ? { crs: { zone: Number(o.zone), hemisphere: o.hemisphere, datum: o.datum } } : {}),
    method: o.method, ...(o.cell_m ? { cell_m: o.cell_m } : {}), ...(o.coverage_m != null ? { coverage_m: o.coverage_m } : {}),
    offset: { dx: o.dx, dy: o.dy, dz: o.dz }, ...(o.use_text ? { use_text: true } : {}),
  };
}

async function load() {
  const j = await api("/api/terrain");
  if (!j.ok) { flash("err", j.error ?? "no se pudo leer el terreno"); return; }
  T = j;
  if (!o.file && T.terrain) fromCase(T.terrain);
  const ok = T.runs.filter((r) => r.status === "ok");
  if (!runSel || !T.runs.some((r) => r.runId === runSel)) runSel = (T.adopted && ok.find((r) => r.runId === T.adopted.runId)?.runId) ?? ok[0]?.runId ?? T.runs[0]?.runId ?? null;
  await loadRun();
  if (o.file && !insp) await inspect();
  render();
}

async function loadRun() {
  runDetail = null;
  if (!runSel) return;
  const j = await api(`/api/terrain/run?id=${encodeURIComponent(runSel)}`);
  if (j.ok) runDetail = j;
}

let inspectSeq = 0;
async function inspect() {
  if (!o.file) return;
  const seq = ++inspectSeq;
  const j = await post("/api/terrain/inspect", cadBody());
  if (seq !== inspectSeq) return;
  if (!j.ok) { flash("err", `No se pudo leer el plano: ${j.error}`); insp = null; render(); return; }
  insp = j;
  render();
}
let inspT = null;
const reinspect = () => { clearTimeout(inspT); inspT = setTimeout(inspect, 350); };

// ------------------------------------------------------------------ map
/** Shift a [lon, lat] by (ex, ny) metres in the UTM zone of the plan. */
function shiftLL(p, ex, ny, z) { const u = toUtm(p[0], p[1], z); return fromUtm(u.x + ex, u.y + ny, z); }

function drawPreview() {
  layers.preview.clearLayers(); layers.handle.clearLayers();
  if (!active || !insp?.preview) return;
  const P = insp.preview, z = { zone: insp.crs.zone, south: insp.crs.south };
  const ex = o.dx - insp.offset.dx, ny = o.dy - insp.offset.dy;
  const mv = (p) => (ex || ny ? shiftLL(p, ex, ny, z) : p);
  for (const r of P.footprint) L.polygon(r.map((p) => { const q = mv(p); return [q[1], q[0]]; }), { color: "#ff9500", weight: 2, dashArray: "6 4", fillOpacity: 0.06, interactive: false }).addTo(layers.preview);
  for (const l of P.lines) L.polyline(l.c.map((p) => { const q = mv(p); return [q[1], q[0]]; }), { color: "#5ac8fa", weight: 1, opacity: 0.8, renderer: X.canvas }).bindTooltip(`${esc(l.layer)} · z ${esc(nf(l.z + (o.dz - insp.offset.dz), 2))} m`, { sticky: true }).addTo(layers.preview);
  for (const p of P.points) { const q = mv(p); L.circleMarker([q[1], q[0]], { radius: 2, color: "#5ac8fa", weight: 1, fillOpacity: 0.9, renderer: X.canvas }).bindTooltip(`z ${esc(nf(p[2] + (o.dz - insp.offset.dz), 2))} m`).addTo(layers.preview); }
  // drag handle: moves the plan by hand (dx, dy in metres)
  const c0 = P.center, c = mv(c0);
  const h = L.marker([c[1], c[0]], { draggable: true, icon: L.divIcon({ className: "", html: '<div class="ctr" style="background:#ff9500"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).addTo(layers.handle);
  h.bindTooltip("Arrastre para mover el plano (dx, dy)");
  const u0 = toUtm(c0[0], c0[1], z);
  const moveTo = (ll) => { const u = toUtm(ll.lng, ll.lat, z); o.dx = +(insp.offset.dx + u.x - u0.x).toFixed(2); o.dy = +(insp.offset.dy + u.y - u0.y).toFixed(2); };
  h.on("drag", (e) => { moveTo(e.target.getLatLng()); const dxI = $("tDx"), dyI = $("tDy"); if (dxI) dxI.value = o.dx; if (dyI) dyI.value = o.dy; clearTimeout(shiftT); shiftT = setTimeout(drawShiftedGeometry, 30); });
  h.on("dragend", (e) => { moveTo(e.target.getLatLng()); render(); });
}
let shiftT = null;
/** While the handle is dragged: only the geometry is redrawn (the handle stays under the cursor). */
function drawShiftedGeometry() {
  const P = insp?.preview; if (!P) return;
  layers.preview.clearLayers();
  const z = { zone: insp.crs.zone, south: insp.crs.south }, ex = o.dx - insp.offset.dx, ny = o.dy - insp.offset.dy;
  const mv = (p) => shiftLL(p, ex, ny, z);
  for (const r of P.footprint) L.polygon(r.map((p) => { const q = mv(p); return [q[1], q[0]]; }), { color: "#ff9500", weight: 2, dashArray: "6 4", fillOpacity: 0.06, interactive: false }).addTo(layers.preview);
  for (const l of P.lines) L.polyline(l.c.map((p) => { const q = mv(p); return [q[1], q[0]]; }), { color: "#5ac8fa", weight: 1, opacity: 0.8, renderer: X.canvas, interactive: false }).addTo(layers.preview);
}

function drawSurface() {
  layers.surface.clearLayers();
  if (!active || !showSurface || !runDetail?.result?.surface) return;
  const r = runDetail.result;
  L.imageOverlay(`/api/terrain/overlay?id=${encodeURIComponent(runDetail.runId)}`, r.overlay.bounds, { opacity: 0.85, interactive: false }).addTo(layers.surface);
  for (const f of runDetail.footprint?.features ?? []) L.geoJSON(f, { style: { color: "#00c7be", weight: 2, fill: false }, interactive: false }).addTo(layers.surface);
}

function fitTo() {
  const b = L.latLngBounds([]);
  for (const r of insp?.preview?.footprint ?? []) for (const p of r) b.extend([p[1], p[0]]);
  if (!b.isValid() && runDetail?.result?.overlay) b.extend(runDetail.result.overlay.bounds);
  if (b.isValid()) map.fitBounds(b.pad(0.2));
}

// ------------------------------------------------------------------ panel
function render() {
  const P = $("modeTerrain");
  if (!P) return;
  P.replaceChildren();
  drawPreview(); drawSurface();
  if (!active) return;
  if (!T) { P.append(el("div", { class: "muted small" }, "Cargando…")); return; }
  P.append(el("div", { class: "small muted" }, "La batimetría o topografía del cauce desde un plano CAD (DWG o DXF), como en koi-flow: superficie del plano, fusionada con el DEM en las planicies, y las secciones del tramo cortadas de ella. Cada paso automático se puede cambiar aquí."));

  // 1. the plan
  const files = el("input", { type: "file", accept: ".dwg,.dxf" });
  const conv = T.converter.available ? `AutoCAD ${T.converter.version ?? ""} detectado: un DWG se convierte a DXF (accoreconsole) y se guarda en .nxh/cad con su huella.` : "AutoCAD no está disponible: suba el plano como DXF (en el CAD: SAVEAS o DXFOUT, formato ASCII).";
  P.append(el("h2", {}, el("span", { class: "step" }, "1 "), "Plano CAD"), el("div", { class: "small muted" }, conv), files,
    btn("Subir y leer el plano", async () => {
      const f = files.files[0];
      if (!f) return;
      busy(true, /\.dwg$/i.test(f.name) ? "Subiendo el DWG y convirtiéndolo a DXF…" : "Subiendo y leyendo el DXF…");
      try {
        const u8 = new Uint8Array(await f.arrayBuffer());
        let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        const j = await post("/api/upload", { files: [{ name: f.name, base64: btoa(s) }] });
        if (!j.ok) { flash("err", `No se subió: ${j.error}`); return; }
        o.file = j.file; o.layers = null; o.crsMode = "auto"; o.dx = o.dy = o.dz = 0;
        insp = null;
        await inspect();
        fitTo();
        if (insp) flash("ok", `Plano leído: ${insp.inventory.length} capas${insp.conversion ? ` (DWG convertido a DXF, sha256 ${insp.conversion.dxf_sha256.slice(0, 12)}…)` : ""}. Revise las capas, el sistema de coordenadas y la ubicación.`);
      } finally { busy(false); }
    }, "small"));
  if (o.file) P.append(el("div", { class: "small" }, el("b", {}, o.file), insp ? ` · sha256 ${insp.source.sha256.slice(0, 12)}…${insp.conversion ? ` · DXF ${insp.conversion.dxf_sha256.slice(0, 12)}…` : ""}` : ""));
  if (!o.file) { P.append(runsBox()); return; }
  if (!insp) { P.append(el("div", { class: "muted small" }, "Leyendo el plano…")); return; }

  // 2. layers
  const chosen = new Set(o.layers ?? insp.layers);
  const tbl = el("table", { class: "layers" }, el("tr", {}, el("th", {}, ""), el("th", {}, "capa"), el("th", {}, "entidades"), el("th", {}, "con z"), el("th", {}, "cotas")));
  const exclReason = new Map(insp.suggested.excluded.map((x) => [x.name, x.why]));
  for (const l of insp.inventory) {
    const cb = el("input", { type: "checkbox" });
    cb.checked = chosen.has(l.name);
    cb.addEventListener("change", () => { const s = new Set(o.layers ?? insp.layers); if (cb.checked) s.add(l.name); else s.delete(l.name); o.layers = [...s]; reinspect(); });
    const types = Object.entries(l.types).map(([k, v]) => `${v} ${k}`).join(", ");
    const tr = el("tr", { class: cb.checked ? "" : "off" }, el("td", {}, cb), el("td", {}, l.name, exclReason.has(l.name) ? el("div", { class: "muted" }, `fuera de la sugerencia: ${exclReason.get(l.name)}`) : null),
      el("td", {}, types), el("td", {}, `${Math.round(l.zShare * 100)} %`), el("td", {}, l.zmin != null ? `${nf(l.zmin, 2)} – ${nf(l.zmax, 2)}` : "—"));
    tbl.append(tr);
  }
  const c = insp.counts;
  P.append(el("h2", {}, el("span", { class: "step" }, "2 "), "Capas de terreno"),
    el("div", { class: "small muted" }, o.layers ? "Capas elegidas a mano." : "Marcadas: la sugerencia (geometría con cota, sin capas de estructura, agua o texto). Cambie lo que haga falta."),
    tbl, el("div", { class: "small" }, `Elegidas: ${c.faces} caras 3D · ${c.polylines} polilíneas · ${c.points} puntos · ${c.lines} líneas (no se usan) · ${c.texts} textos`),
    el("div", { class: "row" }, btn("Volver a la sugerencia", () => { o.layers = null; reinspect(); }, "small secondary")));
  if (insp.warning) P.append(el("div", { class: "flag" }, el("b", {}, "plano"), insp.warning));

  // 3. CRS
  const crs = insp.crs;
  const mode = select([["auto", `automático: ${crs?.label ?? "—"}`], ["epsg", "EPSG"], ["zone", "huso, hemisferio y datum"]], o.crsMode);
  mode.addEventListener("change", () => { o.crsMode = mode.value; if (o.crsMode === "zone" && crs) { o.zone = crs.zone; o.hemisphere = crs.south ? "S" : "N"; } reinspect(); render(); });
  P.append(el("h2", {}, el("span", { class: "step" }, "3 "), "Sistema de coordenadas"), mode);
  if (o.crsMode === "epsg") { const s = select(EPSG, o.epsg); s.addEventListener("change", () => { o.epsg = Number(s.value); reinspect(); }); P.append(s); }
  if (o.crsMode === "zone") {
    const z = input(o.zone, { min: 1, max: 60, step: 1 }), h = select([["S", "sur"], ["N", "norte"]], o.hemisphere), d = select(T.datums.map((x) => [x, x]), o.datum);
    z.addEventListener("change", () => { o.zone = Number(z.value); reinspect(); }); h.addEventListener("change", () => { o.hemisphere = h.value; reinspect(); }); d.addEventListener("change", () => { o.datum = d.value; reinspect(); });
    P.append(el("div", { class: "grid3" }, field("huso", z), field("hemisferio", h), field("datum", d)));
  }
  if (crs) {
    P.append(el("div", { class: "small" }, `${crs.from === "detected" ? "Detectado" : "Indicado"}: ${crs.label}`),
      el("div", { class: "small muted" }, crs.detection?.motivo ?? ""), ...(crs.detection?.basis ? [el("div", { class: "small muted" }, crs.detection.basis)] : []),
      ...(crs.detection?.candidates ? [el("div", { class: "small muted" }, `Husos probados: ${crs.detection.candidates.map((x) => `${x.zone} (${x.distance_km ?? "?"} km del sitio)`).join(" · ")}`)] : []));
    if (!["WGS84", "SIRGAS"].includes(crs.datum)) P.append(el("div", { class: "flag" }, el("b", {}, "datum"), `${crs.label}: el paso a WGS84 es de 3 parámetros (error de algunos metros). Ajuste dx, dy contra la imagen o un punto conocido.`));
  }

  // 4. surface
  const meth = select([["auto", "automático (TIN si hay caras 3D)"], ["tin", "TIN (3DFACE)"], ["contours", "curvas y puntos (Laplace)"]], o.method);
  meth.addEventListener("change", () => { o.method = meth.value; reinspect(); });
  const cell = input(o.cell_m, { min: 0.1, placeholder: "auto" }), cov = input(o.coverage_m, { min: 0, placeholder: "auto" });
  cell.addEventListener("change", () => { const v = numIn(cell.value); o.cell_m = v > 0 ? v : null; });
  cov.addEventListener("change", () => { const v = numIn(cov.value); o.coverage_m = v >= 0 ? v : null; reinspect(); });
  const ut = el("input", { type: "checkbox" }); ut.checked = o.use_text; ut.addEventListener("change", () => { o.use_text = ut.checked; reinspect(); });
  P.append(el("h2", {}, el("span", { class: "step" }, "4 "), "Superficie del plano"), el("div", { class: "grid3" }, field("método", meth), field("celda (m)", cell), field("cobertura (m)", cov)),
    el("label", { class: "small" }, ut, " usar textos con cota como puntos"),
    el("div", { class: "small muted" }, insp.preview ? `Vista previa (celda gruesa ${nf(insp.preview.cell_m, 2)} m): ${insp.preview.method === "tin" ? "TIN" : "curvas"}, ${nf(insp.preview.area_m2 / 1e4, 2)} ha cubiertas, z ${nf(insp.preview.z?.[0], 2)} – ${nf(insp.preview.z?.[1], 2)} m. La cobertura (naranjo) es el cierre de los datos con radio «cobertura»; fuera de ella manda la base.` : ""));

  // 5. placement
  const dxI = input(o.dx, { id: "tDx" }), dyI = input(o.dy, { id: "tDy" }), dzI = input(o.dz);
  dxI.addEventListener("input", () => { o.dx = numIn(dxI.value) || 0; drawPreview(); });
  dyI.addEventListener("input", () => { o.dy = numIn(dyI.value) || 0; drawPreview(); });
  dzI.addEventListener("change", () => { o.dz = numIn(dzI.value) || 0; drawPreview(); });
  P.append(el("h2", {}, el("span", { class: "step" }, "5 "), "Ubicación (ajuste a mano)"),
    el("div", { class: "grid3" }, field("dx este (m)", dxI), field("dy norte (m)", dyI), field("dz cota (m)", dzI)),
    el("div", { class: "small muted" }, "Se suman a las coordenadas y cotas del plano antes de reproyectar. Arrastre el marcador naranjo del mapa para mover el plano; las curvas y la cobertura se mueven con él."),
    el("div", { class: "row" }, btn("Sin ajuste (0, 0, 0)", () => { o.dx = o.dy = o.dz = 0; render(); }, "small secondary"), btn("Encuadrar el plano", fitTo, "small secondary")));

  // 6. fusion
  const base = select([["dem", "Copernicus GLO-30 (30 m, superficie)"], ["project_dem", "DEM del proyecto (GeoTIFF)"], ["none", "sin base: solo el plano"]], o.base);
  base.addEventListener("change", () => { o.base = base.value; render(); });
  const fe = input(o.feather_m, { min: 0, placeholder: "auto" }), bdz = el("input", { type: "text", placeholder: "0, un número o auto" }), mg = input(o.margin_m, { min: 0, placeholder: "auto" });
  bdz.value = String(o.base_dz ?? "");
  fe.addEventListener("change", () => { const v = numIn(fe.value); o.feather_m = v >= 0 ? v : null; });
  bdz.addEventListener("change", () => { const t = bdz.value.trim(); o.base_dz = t === "" ? "" : t.toLowerCase() === "auto" ? "auto" : numIn(t); });
  mg.addEventListener("change", () => { const v = numIn(mg.value); o.margin_m = v >= 0 ? v : null; });
  P.append(el("h2", {}, el("span", { class: "step" }, "6 "), "Fusión con la base (planicies)"), field("base", base));
  if (o.base === "project_dem") {
    const dp = el("input", { type: "text", placeholder: "ruta del GeoTIFF, relativa al caso" }); dp.value = o.demPath ?? T.watershedDem?.path ?? "";
    dp.addEventListener("change", () => { o.demPath = dp.value.trim() || null; });
    P.append(field("DEM del proyecto", dp));
  }
  if (o.base !== "none") P.append(el("div", { class: "grid3" }, field("franja de mezcla (m)", fe), field("desplazar base (m)", bdz), field("margen (m)", mg)),
    el("div", { class: "small muted" }, "Dentro de la cobertura manda el plano; en la franja de mezcla, hacia adentro de su borde, pasa linealmente a la base. La base se puede subir o bajar (auto: la mediana de plano − base en el borde). La superficie abarca el plano, el margen y las secciones del tramo."));

  P.append(el("div", { class: "row" }, btn("Construir superficie", build)));
  P.append(runsBox());
}

async function build() {
  if (!o.file) return;
  const fuse = o.base === "none" ? { base: "none" } : {
    base: o.base, ...(o.feather_m != null ? { feather_m: o.feather_m } : {}), ...(o.margin_m != null ? { margin_m: o.margin_m } : {}),
    ...(o.base_dz === "auto" ? { base_dz: "auto" } : Number.isFinite(o.base_dz) && o.base_dz !== "" ? { base_dz: o.base_dz } : {}),
    ...(o.base === "project_dem" ? { dem: { path: o.demPath ?? T.watershedDem?.path } } : {}),
  };
  const cad = cadBody();
  if (!cad.layers && insp) cad.layers = insp.layers; // what the engineer saw ticked is what gets built
  busy(true, "Construyendo la superficie del plano y fusionándola con la base…");
  try {
    const j = await post("/api/terrain/build", { cad, fuse });
    if (!j.ok) { flash("err", `No se construyó la superficie${j.runId ? ` (corrida ${j.runId}, registrada)` : ""}: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); await load(); return; }
    runSel = j.runId;
    flash(j.surface ? (j.quality === "ok" ? "ok" : "info") : "err", `Corrida terrain ${j.runId}: ${j.surface ? "superficie construida" : "sin superficie"}.${j.flags?.length ? ` Alertas: ${j.flags.map((f) => f.code).join(", ")}.` : ""} Revísela en el mapa antes de cortar las secciones.`);
    showSurface = true;
    await load();
  } finally { busy(false); }
}

function runsBox() {
  const box = el("div", {});
  box.append(el("h2", {}, el("span", { class: "step" }, "7 "), "Superficies construidas"));
  if (!T.runs.length) { box.append(el("div", { class: "muted small" }, "Todavía no hay corridas terrain.")); return box; }
  const s = select(T.runs.map((r) => [r.runId, `${r.startedAt?.replace("T", " ").slice(0, 19)} · ${r.status === "ok" ? (r.surface ? (r.quality === "ok" ? "ok" : "por verificar") : "sin superficie") : "falló"}${r.layers ? ` · ${r.layers.join("+")}` : ""}${r.base ? ` · base ${r.base}` : ""}${r.adopted ? " · ADOPTADA" : ""}`]), runSel);
  s.addEventListener("change", async () => { runSel = s.value; await loadRun(); render(); });
  const sv = el("input", { type: "checkbox" }); sv.checked = showSurface; sv.addEventListener("change", () => { showSurface = sv.checked; drawSurface(); });
  box.append(s, el("label", { class: "small" }, sv, " ver la superficie en el mapa"));
  const d = runDetail;
  if (!d) return box;
  if (d.status !== "ok") { box.append(el("div", { class: "msg err" }, d.error ?? "falló")); return box; }
  const r = d.result;
  box.append(el("div", { class: "small" }, el("span", { class: `badge ${r.quality}` }, r.quality === "ok" ? "ok" : "por verificar"), " ", el("span", { class: "muted" }, `${d.runId}${d.intact ? "" : " · ¡hashes no coinciden!"}`)));
  const t = el("table", {});
  for (const v of r.values ?? []) t.append(el("tr", {}, el("td", {}, v.label), el("td", { class: "v" }, `${nf(v.value, 3)} ${v.unit}`)));
  box.append(t);
  if (r.cad) {
    const cv = r.cad.conversion;
    box.append(el("div", { class: "box small" }, el("b", {}, "Procedencia"),
      el("div", {}, `Plano ${r.cad.file} · sha256 ${r.cad.sha256.slice(0, 16)}…${cv ? ` · convertido a DXF por accoreconsole ${cv.converter?.version ?? ""} (DXF ${cv.dxf_sha256.slice(0, 16)}…)` : ""}`),
      el("div", {}, `Capas (${r.cad.layers_from === "case" ? "elegidas" : "sugeridas"}): ${r.cad.layers.join(", ")}`),
      ...(r.cad.method ? [el("div", {}, `${r.cad.method === "tin" ? "TIN" : "curvas y puntos"} · celda ${nf(r.surface?.cell_m, 2)} m · cobertura ${nf(r.cad.coverage_m, 1)} m · ${r.cad.crs?.label ?? ""} · dx ${r.cad.offset?.dx} dy ${r.cad.offset?.dy} dz ${r.cad.offset?.dz} m`)] : []),
      ...(r.fuse ? [el("div", {}, `Base: ${r.fuse.base === "dem" ? "GLO-30" : r.fuse.base === "project_dem" ? `DEM del proyecto ${r.fuse.dem?.file ?? ""}` : r.fuse.base}${r.fuse.dem?.sha256 ? ` (ventana ${r.fuse.dem.sha256.slice(0, 12)}…)` : ""} · franja ${nf(r.fuse.feather_m, 1)} m · base desplazada ${nf(r.fuse.base_dz, 2)} m${r.fuse.edge?.n ? ` · plano − base en el borde: mediana ${nf(r.fuse.edge.median, 2)} m (p10 ${nf(r.fuse.edge.p10, 2)}, p90 ${nf(r.fuse.edge.p90, 2)})` : ""}`)] : [])));
  }
  for (const f of r.flags ?? []) box.append(el("div", { class: "flag" }, el("b", {}, f.code), f.message));
  if (r.sections?.length) {
    const st = el("table", { class: "list" }, el("tr", {}, el("th", {}, "sección"), el("th", {}, "del plano"), el("th", {}, "fuera")));
    for (const x of r.sections) st.append(el("tr", {}, el("td", {}, x.id), el("td", {}, `${Math.round(x.cad_share * 100)} %`), el("td", {}, x.outside ? String(x.outside) : "—")));
    box.append(el("div", { class: "small muted" }, "Secciones del tramo sobre esta superficie"), st);
  }
  if (!r.surface) return box;
  // adopt
  const ad = T.adopted;
  const just = el("textarea", { placeholder: "Justificación (obligatoria): p. ej. capas MALLA-TIN, UTM 18S SIRGAS, calza con la imagen y con el levantamiento" });
  box.append(el("div", { class: "small" }, ad ? `Adoptada en el caso: ${ad.runId}` : "Sin superficie adoptada."), just, btn("Adoptar esta superficie", async () => {
    const j = await post("/api/adopt", { runId: d.runId, justification: just.value });
    if (!j.ok) { flash("err", `No se adoptó: ${j.error}`); return; }
    flash("ok", `Superficie ${j.adopted.runId} adoptada en adopted.terrain.`);
    await load();
  }, "secondary"));
  // cut sections
  const R = window.nxhReach;
  const secs = R?.sections() ?? [];
  const only = el("input", { type: "checkbox" });
  box.append(el("h2", {}, el("span", { class: "step" }, "8 "), "Secciones desde la superficie"));
  if (!secs.length) box.append(el("div", { class: "msg info" }, "El tramo no tiene secciones: trácelas en el modo Tramo (eje y secciones) y vuelva aquí."));
  else box.append(el("label", { class: "small" }, only, ` solo la sección elegida (${R.selected() ?? "ninguna"})`),
    btn("Cortar secciones desde la superficie", async () => {
      if (!(await R.saveIfDirty())) return;
      const ids = only.checked && R.selected() ? [R.selected()] : undefined;
      busy(true, "Cortando las secciones de la superficie…");
      try {
        const j = await post("/api/terrain/cut", { runId: d.runId, ...(ids ? { sections: ids } : {}) });
        if (!j.ok) { flash("err", `No se cortaron: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); return; }
        const sk = j.skipped?.length ? ` Sin cortar: ${j.skipped.map((x) => `${x.id} (${x.why})`).join("; ")}.` : "";
        flash("ok", `Corrida ${j.runId}: ${j.applied.length} sección(es) con geometría de la superficie.${sk}${(j.flags ?? []).map((f) => " " + f.message).join("")} En Tramo se pueden editar (bancos, n, puntos); un cambio a mano queda como «manual» con la procedencia anterior.`);
        await R.reload({ keepDraft: false });
      } finally { busy(false); }
    }), el("div", { class: "small muted" }, "Muestrea la superficie a lo largo de cada línea (media celda, bilineal). El gráfico de la sección elegida está abajo."));
  return box;
}

// ------------------------------------------------------------------ mode
window.addEventListener("nxh:mode", (e) => {
  active = e.detail === "terrain";
  if (active) { if (!T) load().then(() => fitTo()).catch((x) => flash("err", String(x?.message ?? x))); else render(); }
  else { layers.preview.clearLayers(); layers.handle.clearLayers(); layers.surface.clearLayers(); }
});
let reachT = null;
window.addEventListener("nxh:reach", () => { if (!active) return; clearTimeout(reachT); reachT = setTimeout(() => { const P = $("modeTerrain"); if (P && T) render(); }, 50); });
