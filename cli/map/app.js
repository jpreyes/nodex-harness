// nxh map — client. Every string that comes from the case or a run goes into the DOM as text
// (textContent) or through esc() for Leaflet tooltips; never as raw HTML.
/* global L */
"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/** Build an element; children are nodes or text (never parsed as HTML). */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
const nf = (v, d = 3) => (typeof v === "number" && Number.isFinite(v)
  ? v.toLocaleString("es-CL", { maximumFractionDigits: Math.abs(v) >= 100 ? 1 : d, minimumFractionDigits: 0 }) : "—");
const km2 = (a) => (a >= 1 ? `${nf(a, 2)} km²` : `${nf(a * 100, 2)} ha`);

let state = null;      // GET /api/state
let picked = null;     // { lon, lat, area } chosen on the network
let vertices = [];     // [{ lat, lon, area }] of the drawn network

// ------------------------------------------------------------------ map
// Controls stay readable in narrow panes (the desktop app's side browser, phones): the attribution has no
// prefix and is cut with an ellipsis (full text on hover), the legend folds into a button and moves under
// the layer control, the DEM label shortens, and the side panel can be hidden (layoutControls below).
const map = L.map("map", { preferCanvas: true, zoomControl: true, attributionControl: false });
L.control.attribution({ prefix: false, position: "bottomright" }).addTo(map);
const canvas = L.canvas({ tolerance: 6 });
const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  { maxZoom: 21, maxNativeZoom: 17, attribution: "Esri World Imagery" });
const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  { maxZoom: 21, maxNativeZoom: 19, attribution: "© OpenStreetMap" });
sat.addTo(map);
map.setView([-33.45, -70.66], 8);
const layers = {
  streams: L.layerGroup().addTo(map),
  basin: L.layerGroup().addTo(map),
  channel: L.layerGroup().addTo(map),
  burn: L.layerGroup().addTo(map),
  points: L.layerGroup().addTo(map),
  cond: L.layerGroup().addTo(map),
  pick: L.layerGroup().addTo(map),
};
const sideToggle = L.control({ position: "topleft" });
sideToggle.onAdd = () => {
  const b = el("button", { class: "maptool", type: "button", title: "Ocultar el panel", "aria-label": "Ocultar el panel" }, "⇤");
  L.DomEvent.disableClickPropagation(b);
  b.addEventListener("click", () => {
    const off = document.body.classList.toggle("side-off");
    b.textContent = off ? "☰" : "⇤";
    b.title = off ? "Mostrar el panel" : "Ocultar el panel";
    b.setAttribute("aria-label", b.title);
    setTimeout(() => map.invalidateSize(), 50);
  });
  return b;
};
sideToggle.addTo(map);
L.control.layers({ "Satélite (Esri)": sat, "OpenStreetMap": osm }, {
  "Red D8 del DEM": layers.streams, "Cuenca": layers.basin, "Cauce principal": layers.channel,
  "Quemado y roturas del DEM": layers.burn, "Punto, exutorio y candidatos": layers.points,
}, { collapsed: true }).addTo(map);
L.control.scale({ imperial: false }).addTo(map);
const legendEl = el("details", { class: "legend legend-fold", open: "" }, el("summary", {}, "Leyenda"),
  el("div", {}, el("i", { style: "height:2px;background:#8fe3ff" }), "cauce DEM pequeño"),
  el("div", {}, el("i", { style: "height:6px;background:#1d4ed8" }), "cauce DEM grande"),
  el("div", {}, el("i", { style: "height:3px;background:#ff3b30" }), "cauce principal"),
  el("div", {}, el("i", { style: "height:10px;border:2px solid #ffd400" }), "cuenca"),
  el("div", {}, el("i", { style: "height:0;border-top:3px dashed #ff2bd6" }), "línea quemada / rotura"));
L.DomEvent.disableClickPropagation(legendEl);
const legend = L.control({ position: "bottomright" });
legend.onAdd = () => legendEl;
legend.addTo(map);

/** Which DEM the run routed on — shown next to the run and on the map, so a project or test DEM
 * drawn over the imagery is never mistaken for GLO-30. */
function demLabel(d) {
  if (!d) return "DEM: —";
  const res = `celda ${nf(d.resolution_m, 1)} m · ${d.crs}`;
  return d.source === "glo30" ? `DEM: Copernicus GLO-30 · ${res}` : `DEM del proyecto: ${d.file ?? "archivo del caso"} · ${res} (no es GLO-30)`;
}
const demShort = (d) => (!d ? "DEM: —" : d.source === "glo30" ? `GLO-30 · ${nf(d.resolution_m, 0)} m` : `DEM proyecto · ${nf(d.resolution_m, 1)} m`);
const GLO30_NOTE = "Copernicus DEM GLO-30 © DLR e.V. 2010-2014 y © Airbus Defence and Space GmbH 2014-2018, provisto bajo COPERNICUS por la Unión Europea y la ESA";
const demBox = L.control({ position: "bottomleft" });
demBox.onAdd = () => el("div", { class: "legend", id: "demBox" }, "DEM: —");
demBox.addTo(map);
let demNow = null, narrowNow = null;
function renderDemBox() {
  const db = $("demBox");
  if (!db) return;
  const d = demNow;
  db.textContent = narrowNow ? demShort(d) : demLabel(d);
  db.title = d ? `${demLabel(d)}${d.source === "glo30" ? `\n${GLO30_NOTE}` : ""}` : "";
  db.style.background = d && d.source !== "glo30" ? "rgba(255,236,179,.95)" : "";
  db.style.fontWeight = "600";
}
/** Narrow map (< 640 px) or tiny (< 420 px): legend folded under the layer control, short DEM label. */
function layoutControls() {
  const box = $("map");
  const w = box.clientWidth;
  const narrow = w < 640;
  box.classList.toggle("narrow", narrow);
  box.classList.toggle("tiny", w < 420);
  box.style.setProperty("--mapw", `${w}px`);
  if (narrow !== narrowNow) {
    narrowNow = narrow;
    legend.setPosition(narrow ? "topright" : "bottomright");
    legendEl.open = !narrow;
    renderDemBox();
  }
}
layoutControls();
if (typeof ResizeObserver === "function") new ResizeObserver(() => { layoutControls(); map.invalidateSize(); }).observe($("map"));
else window.addEventListener("resize", () => { layoutControls(); map.invalidateSize(); });

/** Colour and width by log(area) between the network threshold and the largest stream. */
function streamStyle(area, t, amax) {
  const f = Math.max(0, Math.min(1, Math.log(area / t) / Math.log(Math.max(amax / t, 1.0001))));
  const mix = (a, b) => Math.round(a + (b - a) * f);
  return { color: `rgb(${mix(143, 29)},${mix(227, 78)},${mix(255, 216)})`, weight: 1.2 + 5 * f, opacity: 0.95 };
}

function nearestInLine(coords, latlng) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const dy = coords[i][1] - latlng.lat, dx = (coords[i][0] - latlng.lng) * Math.cos(latlng.lat * Math.PI / 180);
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

function drawRun(run) {
  for (const [k, g] of Object.entries(layers)) if (k !== "cond") g.clearLayers();
  demNow = run?.result?.dem ?? null;
  renderDemBox();
  vertices = [];
  const bounds = L.latLngBounds([]);
  const net = run?.result?.network;
  const sg = run?.streams;
  if (sg?.features?.length) {
    const t = net?.threshold_km2 ?? 0.02;
    const amax = Math.max(...sg.features.map((f) => f.properties.area_km2 ?? t));
    // smaller first, so the large streams are drawn on top
    const feats = [...sg.features].sort((a, b) => (a.properties.area_km2 ?? 0) - (b.properties.area_km2 ?? 0));
    for (const f of feats) {
      const c = f.geometry.coordinates, areas = f.properties.areas ?? [];
      c.forEach(([lon, lat], i) => vertices.push({ lon, lat, area: areas[i] }));
      const line = L.polyline(c.map(([lon, lat]) => [lat, lon]), { ...streamStyle(f.properties.area_km2 ?? t, t, amax), renderer: canvas });
      line.bindTooltip("", { sticky: true, direction: "top", offset: [0, -6] });
      line.on("mousemove", (e) => {
        const i = nearestInLine(c, e.latlng);
        line.setTooltipContent(`Cauce DEM · ${esc(km2(areas[i]))}`);
      });
      line.addTo(layers.streams);
    }
  }
  const gj = run?.basin;
  for (const f of gj?.features ?? []) {
    const role = f.properties?.role;
    if (role === "basin") {
      const lay = L.geoJSON(f, { style: { color: "#ffd400", weight: 2.5, fillColor: "#ffd400", fillOpacity: 0.08 }, interactive: false });
      lay.addTo(layers.basin);
      bounds.extend(lay.getBounds());
    } else if (role === "main_channel") {
      L.geoJSON(f, { style: { color: "#ff3b30", weight: 3, opacity: 0.9 }, interactive: false }).addTo(layers.channel);
    } else if (role === "click" || role === "outlet" || role === "candidate") {
      const [lon, lat] = f.geometry.coordinates;
      const p = f.properties;
      const style = role === "outlet" ? { radius: 7, color: "#000", weight: 2, fillColor: "#fff", fillOpacity: 1 }
        : role === "click" ? { radius: 5, color: "#fff", weight: 2, fillColor: "#ff8c00", fillOpacity: 1 }
          : { radius: 5, color: "#fff", weight: 1.5, fillColor: p.selected ? "#00c853" : "#d500f9", fillOpacity: 0.95 };
      const tip = role === "outlet" ? (run.result?.outlet?.pinned ? "Exutorio fijado sobre la red del DEM" : "Exutorio (snap)")
        : role === "click" ? (run.result?.outlet?.pinned ? "Punto fijado" : "Punto pedido (sitio)")
          : `Candidato [${esc(p.index)}] · ${esc(km2(p.area_km2))} a ${esc(nf(p.distance_m, 0))} m${p.selected ? " · elegido" : ""}`;
      L.circleMarker([lat, lon], { ...style, renderer: canvas }).bindTooltip(tip).addTo(layers.points);
      bounds.extend([lat, lon]);
    }
  }
  // what the run burned and breached (burn.geojson): the conditioning it routed on
  for (const f of run?.burn?.features ?? []) {
    const p = f.properties ?? {};
    if (f.geometry.type === "LineString") {
      const ll = f.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
      const tip = p.role === "burn" ? `Línea quemada · ${esc(nf(p.depth_m, 1))} m · ${esc(p.width_cells)} celda(s)` : `Rotura en línea · ${esc(p.cells)} celdas · rebaja máx. ${esc(nf(p.max_lowering_m, 1))} m`;
      L.polyline(ll, { color: p.role === "burn" ? "#ff2bd6" : "#ff9500", weight: 3, dashArray: "6 5", interactive: true }).bindTooltip(tip, { sticky: true }).addTo(layers.burn);
    } else if (f.geometry.type === "Point") {
      const [lon, lat] = f.geometry.coordinates;
      L.circle([lat, lon], { radius: p.radius_m ?? 60, color: "#ff9500", weight: 2, fillOpacity: 0.15, dashArray: "4 3" })
        .bindTooltip(`Rotura · radio ${esc(nf(p.radius_m, 0))} m · ${esc(p.cells)} celdas a ${esc(nf(p.z_m, 1))} m`).addTo(layers.burn);
    }
  }
  if (bounds.isValid()) map.fitBounds(bounds.pad(0.15));
  else if (state?.case?.site) map.setView([state.case.site.lat, state.case.site.lon], 13);
  if (picked) drawPick();
}

function drawPick() {
  layers.pick.clearLayers();
  if (!picked) return;
  L.circleMarker([picked.lat, picked.lon], { radius: 9, color: "#00e5ff", weight: 3, fillColor: "#003b46", fillOpacity: 0.6, renderer: canvas })
    .bindTooltip(`Exutorio propuesto · ${esc(km2(picked.area))}`, { permanent: true, direction: "right", offset: [10, 0] })
    .addTo(layers.pick);
}

map.on("click", (e) => {
  if (window.nxhMode && window.nxhMode !== "basin") return; // the reach and structure modes own the clicks
  if (drawing) { addDrawPoint(e.latlng); return; }
  if (!vertices.length) { flash("info", "Esta corrida no tiene red del DEM: calcúlela con el botón «Calcular la red D8 de esta corrida» (no modifica la corrida)."); return; }
  const p0 = map.latLngToContainerPoint(e.latlng);
  let best = null, bd = Infinity;
  for (const v of vertices) {
    const p = map.latLngToContainerPoint([v.lat, v.lon]);
    const d = (p.x - p0.x) ** 2 + (p.y - p0.y) ** 2;
    if (d < bd) { bd = d; best = v; }
  }
  if (!best || bd > 30 * 30) { flash("info", "Haga clic más cerca de una línea de flujo del DEM."); return; }
  picked = best;
  drawPick();
  renderPick();
});

// ------------------------------------------------------------------ panel
function flash(kind, text) {
  const box = $("msg");
  box.replaceChildren(el("div", { class: `msg ${kind}` }, text));
}

function renderPick() {
  const box = $("pickBox");
  const net = state?.run?.result?.network;
  if (!picked) {
    box.className = "small muted";
    box.replaceChildren("Haga clic sobre una línea de flujo del DEM (azul) para elegir el exutorio. Las líneas son la red D8 de la ventana de ruteo de esta corrida.");
    return;
  }
  box.className = "small pick";
  const btn = el("button", { onclick: pinOutlet }, "Fijar como exutorio y recalcular");
  if (!net?.window_km || state.job) btn.disabled = true;
  box.replaceChildren(
    el("div", {}, el("b", {}, "Punto elegido sobre la red: "), `${km2(picked.area)} de área aportante`),
    el("div", { class: "muted" }, `lon ${picked.lon.toFixed(6)} · lat ${picked.lat.toFixed(6)} · ventana ${nf(net?.window_km, 3)} km`),
    btn,
    el("button", { class: "secondary", onclick: () => { picked = null; drawPick(); renderPick(); } }, "Descartar"),
  );
}

function renderState() {
  const s = state;
  $("title").textContent = s.case.name ?? s.case.file;
  const site = s.case.site;
  $("sub").textContent = `${s.case.file}${site ? ` · sitio ${site.label ? `${site.label} ` : ""}(${nf(site.lon, 5)}, ${nf(site.lat, 5)})` : ""} · contrato ${s.contractVersion}`;

  const sel = $("runSel");
  sel.replaceChildren(...s.runs.map((r) => {
    const t = r.startedAt?.replace("T", " ").slice(0, 19) ?? r.runId;
    const lab = r.status === "ok"
      ? `${t} · ${km2(r.area_km2)} · ${r.quality === "verify" ? "por verificar" : "ok"}${r.pinned ? " · fijado" : ""}${r.burned ? " · DEM quemado" : ""}${r.adopted ? " · ADOPTADA" : ""}${r.streams ? "" : r.derived ? " · red calculada después" : " · sin red"}`
      : `${t} · falló`;
    const o = el("option", { value: r.runId }, lab);
    if (r.runId === s.selected) o.selected = true;
    return o;
  }));
  if (!s.runs.length) sel.replaceChildren(el("option", {}, "sin corridas de cuenca: corra nxh run watershed"));

  const run = s.run;
  const info = $("runInfo");
  info.replaceChildren();
  if (run) {
    const q = run.status !== "ok" ? "failed" : run.result.quality;
    info.append(el("span", { class: `badge ${q}` }, q === "ok" ? "ok" : q === "verify" ? "por verificar" : "falló"), " ",
      el("span", { class: "muted" }, `${run.runId}${run.intact ? "" : " · ¡hashes no coinciden!"}`));
    if (run.error) info.append(el("div", { class: "msg err" }, run.error));
    const r = run.result;
    if (r) {
      const o = r.outlet ?? {};
      info.append(el("div", { class: "muted" }, r.mode === "boundary" ? "Cuenca importada (boundary); la red es la de la cuenca del DEM." :
        o.pinned ? "Exutorio fijado por el ingeniero sobre la red del DEM (sin snap)." :
          `Snap: radio ${nf(o.radius_m, 0)} m, pick ${typeof o.pick === "string" ? o.pick : `[${o.pick}]`}, ${o.candidates?.length ?? 0} candidato(s).`));
      if (r.dem) info.append(el("div", { class: `dem ${r.dem.source === "glo30" ? "glo" : "proj"}` }, demLabel(r.dem)));
    }
  }

  const tbl = $("values");
  tbl.replaceChildren();
  const want = ["area", "perimeter", "channel_length", "channel_slope", "channel_slope_ts", "z_outlet", "z_max", "slope_mean", "snap_distance", "outlet_lon", "outlet_lat"];
  for (const id of want) {
    const v = run?.result?.values?.find((x) => x.id === id);
    if (!v) continue;
    const d = id.startsWith("outlet_") ? 6 : id.includes("slope") ? 4 : 3;
    tbl.append(el("tr", {}, el("td", {}, v.label), el("td", { class: "v" }, `${nf(v.value, d)} ${v.unit}`)));
  }

  const fl = $("flags");
  fl.replaceChildren();
  const flags = run?.result?.flags ?? [];
  if (!run?.result) fl.append(el("span", { class: "muted" }, "—"));
  else if (!flags.length) fl.append(el("span", { class: "muted" }, "Sin alertas."));
  for (const f of flags) fl.append(el("div", { class: "flag" }, el("b", {}, f.code), f.message));

  const n = run?.result?.network;
  const netBox = $("net");
  netBox.replaceChildren(n
    ? el("div", {}, `Umbral ${km2(n.threshold_km2)} · ${nf(n.cells, 0)} celdas de cauce en ${nf(n.segments, 0)} tramos · celda ${nf(n.cell_m, 1)} m · ` +
      (n.window_km ? `ventana ${nf(n.window_km, 3)} km (${n.window_from === "boundary" ? "del polígono" : "centrada en " + nf(n.window_center?.lon, 5) + ", " + nf(n.window_center?.lat, 5)}).` : "ventana de la corrida."))
    : el("span", { class: "muted" }, run?.status === "ok" ? "Esta corrida no tiene red del DEM (es anterior a la versión 0.12.0 del contrato)." : "Sin red del DEM."));
  const dv = run?.derived;
  if (dv) {
    netBox.append(el("div", { class: "flag" }, el("b", {}, "red calculada después"),
      `Calculada el ${dv.computed_at.replace("T", " ").slice(0, 16)} para la ventana del DEM de esta corrida; no es parte de la corrida ni de sus hashes (.nxh/derived/streams). ` +
      (dv.dem.same_as_run === true ? "Mismo DEM que la corrida (sha256). " : dv.dem.same_as_run === false ? "¡El DEM de hoy no coincide con el de la corrida (sha256)! " : "") +
      `Área en el exutorio de la corrida: ${km2(dv.outlet_area_km2)}${dv.run_area_km2 != null ? ` (corrida: ${km2(dv.run_area_km2)}${dv.mode === "boundary" ? ", polígono importado" : ""})` : ""}. ` +
      (dv.pinnable ? "Fijar el exutorio sobre ella crea una corrida nueva." : dv.pin_note)));
  } else if (run?.status === "ok" && !run.streams) {
    netBox.append(el("div", { class: "muted" }, "Se puede calcular para la misma ventana del DEM, sin tocar la corrida (se guarda aparte, en .nxh/derived/streams):"),
      el("button", { class: "small", onclick: () => deriveStreams(run.runId), ...(s.job ? { disabled: "" } : {}) }, "Calcular la red D8 de esta corrida"));
  }
  renderCond();

  const ad = $("adopted");
  ad.replaceChildren(s.adopted
    ? el("div", {}, el("b", {}, "Adoptada: "), s.adopted.runId ?? "—", el("div", { class: "muted" }, s.adopted.justification ?? ""))
    : el("div", { class: "muted" }, "No hay cuenca adoptada en el caso."));
  $("adoptBtn").disabled = !(run && run.status === "ok");
  renderPick();
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  let j;
  try { j = await r.json(); } catch { j = { ok: false, error: `respuesta ${r.status} no válida` }; }
  if (!r.ok && j.ok !== false) j = { ok: false, error: `HTTP ${r.status}` };
  return j;
}

async function load(runId, { keepView = false } = {}) {
  const j = await api(`/api/state${runId ? `?run=${encodeURIComponent(runId)}` : ""}`);
  if (!j.ok) { flash("err", j.error ?? "no se pudo leer el estado"); return; }
  state = j;
  renderState();
  if (!keepView) drawRun(j.run);
}

$("runSel").addEventListener("change", (e) => { picked = null; $("msg").replaceChildren(); load(e.target.value); });

let timer = null;
function busy(on, text, hint = "ruteo D8 en la misma ventana; con GLO-30 puede tardar decenas de segundos") {
  $("busy").style.display = on ? "flex" : "none";
  clearInterval(timer);
  if (on) {
    $("busyText").textContent = text;
    const t0 = Date.now();
    const tick = () => { $("busyTime").textContent = `${Math.round((Date.now() - t0) / 1000)} s · ${hint}`; };
    tick();
    timer = setInterval(tick, 1000);
  }
}

async function pinOutlet() {
  const net = state?.run?.result?.network;
  if (!picked || !net) return;
  busy(true, `Fijando el exutorio (${km2(picked.area)}) y recalculando la cuenca…`);
  try {
    const j = await api("/api/outlet", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lon: picked.lon, lat: picked.lat, window_km: net.window_km, window_center: net.window_center }),
    });
    if (!j.ok) {
      flash("err", `No se pudo fijar el exutorio: ${j.error}${j.restored ? " (el caso conserva el exutorio anterior)" : ""}`);
      if (j.runId) await load(state.selected, { keepView: true });
      return;
    }
    picked = null;
    flash("ok", `Cuenca recalculada (${j.runId}). Revise el área y las alertas antes de adoptarla.`);
    await load(j.runId);
  } finally {
    busy(false);
  }
}

$("adoptBtn").addEventListener("click", async () => {
  const run = state?.run;
  const just = $("just").value.trim();
  if (!run) return;
  if (!just) { flash("err", "Escriba la justificación de la adopción."); return; }
  const j = await api("/api/adopt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId: run.runId, justification: just }) });
  if (!j.ok) { flash("err", `No se adoptó: ${j.error}`); return; }
  $("just").value = "";
  flash("ok", `Cuenca ${j.adopted.runId} adoptada en el caso.`);
  await load(run.runId, { keepView: true });
});

/** The D8 network of a run that has none, computed for its DEM window and kept outside the run. */
async function deriveStreams(runId) {
  busy(true, "Calculando la red D8 de la corrida (no la modifica)…", "mismo DEM y misma ventana de la corrida; con GLO-30 en caché tarda unos segundos");
  try {
    const j = await api("/api/streams", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId }) });
    if (!j.ok) { flash("err", `No se calculó la red: ${j.error}`); return; }
    flash(j.derived?.dem?.same_as_run === false ? "err" : "ok", j.inRun ? "La corrida ya trae su red." :
      `Red D8 calculada para la ventana de la corrida${j.derived?.dem?.same_as_run === false ? ", pero el DEM de hoy no coincide con el de la corrida" : ""}. Haga clic sobre un cauce para fijar el exutorio (crea una corrida nueva).`);
    await load(runId);
  } finally { busy(false); }
}

// ------------------------------------------------------------------ DEM conditioning (burn, breach)
// A draft the engineer draws or imports; "Recalcular" writes inputs.watershed.burn / breach and re-runs.
let drawing = null;   // { kind: "burn" | "breachLine" | "breachPoint", pts: [[lon, lat]] }
let cond = null;      // { lines: [[[lon, lat]]], path: { file, lines } | null, fromReach, depth, width, breach: [...] }
const r7 = (v) => Math.round(v * 1e7) / 1e7;

/** LineStrings of a GeoJSON object as [[lon, lat], ...]. */
function linesOf(g) {
  if (!g || typeof g !== "object") return [];
  if (g.type === "FeatureCollection") return (g.features ?? []).flatMap(linesOf);
  if (g.type === "Feature") return linesOf(g.geometry);
  if (g.type === "GeometryCollection") return (g.geometries ?? []).flatMap(linesOf);
  if (g.type === "LineString") return [g.coordinates];
  if (g.type === "MultiLineString") return g.coordinates ?? [];
  return [];
}

function condFromCase() {
  const w = state?.watershed ?? {};
  const b = w.burn ?? {};
  return { lines: linesOf(b.lines), path: b.path ? { file: b.path, layer: b.layer ?? null, lines: null } : null, fromReach: b.from === "reach",
    depth: b.depth_m ?? 5, width: b.width_cells ?? 1, breach: Array.isArray(w.breach) ? structuredClone(w.breach) : [] };
}

function drawCond() {
  layers.cond.clearLayers();
  if (!cond) return;
  const st = { color: "#ff2bd6", weight: 3, opacity: 0.9 };
  for (const l of cond.lines) L.polyline(l.map(([lon, lat]) => [lat, lon]), st).bindTooltip("Línea a quemar (borrador)").addTo(layers.cond);
  for (const l of cond.path?.coords ?? []) L.polyline(l.map(([lon, lat]) => [lat, lon]), { ...st, dashArray: "2 6" }).bindTooltip(`Línea importada · ${esc(cond.path.file)}`).addTo(layers.cond);
  for (const x of cond.breach) {
    if (x.line) L.polyline(x.line.map(([lon, lat]) => [lat, lon]), { color: "#ff9500", weight: 4 }).bindTooltip("Rotura en línea (borrador)").addTo(layers.cond);
    else L.circle([x.lat, x.lon], { radius: x.radius_m ?? 60, color: "#ff9500", weight: 2, fillOpacity: 0.2 }).bindTooltip(`Rotura (borrador) · radio ${esc(x.radius_m ?? 60)} m`).addTo(layers.cond);
  }
  if (drawing?.pts.length) {
    const ll = drawing.pts.map(([lon, lat]) => [lat, lon]);
    L.polyline(ll, { color: "#fff", weight: 2, dashArray: "4 4" }).addTo(layers.cond);
    for (const p of ll) L.circleMarker(p, { radius: 4, color: "#000", weight: 1, fillColor: "#fff", fillOpacity: 1 }).addTo(layers.cond);
  }
}

function addDrawPoint(latlng) {
  const p = [r7(latlng.lng), r7(latlng.lat)];
  if (drawing.kind === "breachPoint") {
    cond.breach.push({ lon: p[0], lat: p[1], radius_m: Number($("brRad")?.value) || 60 });
    drawing = null;
  } else drawing.pts.push(p);
  drawCond();
  renderCond();
}

function finishDrawing() {
  if (drawing && drawing.pts.length >= 2) {
    if (drawing.kind === "burn") cond.lines.push(drawing.pts);
    else cond.breach.push({ line: drawing.pts });
  }
  drawing = null;
  drawCond();
  renderCond();
}

async function importBurn(input) {
  const f = input.files?.[0];
  if (!f) return;
  const ext = f.name.toLowerCase().split(".").pop();
  if (ext === "geojson" || ext === "json") {
    try {
      const before = cond.lines.length;
      const got = linesOf(JSON.parse(await f.text()));
      cond.lines.push(...got.filter((l) => Array.isArray(l) && l.length >= 2));
      flash(cond.lines.length > before ? "ok" : "err", cond.lines.length > before ? `${cond.lines.length - before} línea(s) de ${f.name} en el borrador.` : `${f.name} no tiene líneas.`);
    } catch (e) { flash("err", `${f.name}: ${e.message}`); }
    drawCond(); renderCond();
    return;
  }
  busy(true, "Leyendo el archivo…", "queda en .nxh/inputs del caso, con su huella");
  try {
    const files = [];
    for (const x of input.files) {
      const buf = new Uint8Array(await x.arrayBuffer());
      let s = "";
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      files.push({ name: x.name, base64: btoa(s) });
    }
    const j = await api("/api/upload", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ files }) });
    if (!j.ok || j.kind !== "gis") { flash("err", `No se leyó: ${j.error ?? "no es un KML/KMZ/shapefile"}`); return; }
    const coords = j.gis.layers.flatMap((l) => l.features.filter((x) => x.type === "LineString").map((x) => x.coords.map((c) => [c[0], c[1]])));
    if (!coords.length) { flash("err", `${j.file} no tiene líneas.`); return; }
    cond.path = { file: j.file, layer: null, lines: coords.length, coords };
    flash("ok", `${coords.length} línea(s) de ${j.file}: se quemarán todas (el archivo queda en el caso, con su huella).`);
    drawCond(); renderCond();
  } finally { busy(false); }
}

function condBody() {
  const burn = (cond.lines.length || cond.path || cond.fromReach) ? {
    ...(cond.lines.length ? { lines: { type: "MultiLineString", coordinates: cond.lines } } : {}),
    ...(cond.fromReach ? { from: "reach" } : {}),
    ...(cond.path ? { path: cond.path.file, ...(cond.path.layer ? { layer: cond.path.layer } : {}) } : {}),
    depth_m: cond.depth, width_cells: cond.width,
  } : null;
  return { burn, breach: cond.breach.length ? cond.breach : null };
}

async function applyCond(body) {
  busy(true, body.burn || body.breach ? "Recalculando la cuenca sobre el DEM condicionado…" : "Recalculando la cuenca sin condicionar el DEM…");
  try {
    const j = await api("/api/burn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!j.ok) { flash("err", `No se recalculó: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); if (j.runId) await load(state.selected, { keepView: true }); return; }
    cond = null;
    drawing = null;
    layers.cond.clearLayers();
    flash("ok", `Cuenca recalculada (${j.runId})${body.burn || body.breach ? " sobre el DEM quemado/roto: revise la red, el área y la alerta dem_burned antes de adoptarla" : ""}.`);
    await load(j.runId);
  } finally { busy(false); }
}

function renderCond() {
  const box = $("condBox");
  if (!box || !state) return;
  if (!cond) cond = condFromCase();
  const w = state.watershed ?? {};
  const has = w.burn != null || w.breach != null;
  const btn = (label, fn, cls = "small secondary", dis = false) => el("button", { class: cls, onclick: fn, ...(dis ? { disabled: "" } : {}) }, label);
  const depth = el("input", { type: "number", min: "0.5", max: "50", step: "0.5", value: String(cond.depth) });
  depth.addEventListener("change", () => { cond.depth = Number(depth.value) || 5; });
  const width = el("select", { class: "inl" }, ...[1, 3, 5, 7].map((k) => { const o = el("option", { value: String(k) }, `${k} celda${k > 1 ? "s" : ""}`); if (k === cond.width) o.selected = true; return o; }));
  width.addEventListener("change", () => { cond.width = Number(width.value); });
  const rad = el("input", { type: "number", id: "brRad", min: "10", max: "500", step: "10", value: "60" });
  const file = el("input", { type: "file", accept: ".kml,.kmz,.zip,.shp,.dbf,.prj,.shx,.cpg,.geojson,.json", multiple: "" });
  file.addEventListener("change", () => importBurn(file));
  const reach = el("input", { type: "checkbox", ...(cond.fromReach ? { checked: "" } : {}), ...(state.case.reachAxis ? {} : { disabled: "" }) });
  reach.addEventListener("change", () => { cond.fromReach = reach.checked; });
  const nBreach = cond.breach.length;
  const cur = has
    ? `En el caso: ${w.burn ? `quemado ${w.burn.depth_m ?? 5} m en ${w.burn.width_cells ?? 1} celda(s) (${[w.burn.lines ? "líneas dibujadas" : null, w.burn.from === "reach" ? "eje del tramo" : null, w.burn.path ?? null].filter(Boolean).join(", ")})` : "sin quemado"}; ${w.breach?.length ?? 0} rotura(s).`
    : "El caso no condiciona el DEM (por defecto: sin quemado ni roturas).";
  box.replaceChildren(
    el("div", { class: "muted" }, "Si la red del DEM no sigue el río (valle plano, terraplén de camino), queme la línea del río o rompa el terraplén donde está la alcantarilla o el puente. " +
      "Cambia solo el ruteo (red, cuenca, cauce); las cotas son las del DEM original. La corrida lo registra (alerta dem_burned, burn.geojson)."),
    el("div", {}, el("b", {}, cur)),
    drawing
      ? el("div", { class: "pick" }, drawing.kind === "breachPoint" ? "Haga clic en el mapa donde está la obra (alcantarilla o puente)."
        : `Haga clic en el mapa para agregar vértices (${drawing.pts.length})${drawing.kind === "breachLine" ? ", de un pie del terraplén al otro" : ", siguiendo el río"}.`,
      el("div", { class: "row" }, drawing.kind !== "breachPoint" ? btn("Terminar línea", finishDrawing, "small", drawing.pts.length < 2) : null, btn("Cancelar", () => { drawing = null; drawCond(); renderCond(); })))
      : el("div", { class: "row" },
        btn("Dibujar línea a quemar", () => { drawing = { kind: "burn", pts: [] }; picked = null; drawPick(); renderCond(); }),
        btn("Rotura en un punto", () => { drawing = { kind: "breachPoint", pts: [] }; renderCond(); }),
        btn("Rotura en línea", () => { drawing = { kind: "breachLine", pts: [] }; renderCond(); })),
    el("div", { class: "grid2" }, el("label", {}, "profundidad (m)", depth), el("label", {}, "ancho", width)),
    el("div", { class: "grid2" }, el("label", {}, "radio de rotura (m)", rad), el("label", {}, "importar líneas (KML/KMZ/shape/GeoJSON)", file)),
    el("label", { class: "small" }, reach, " quemar el eje del tramo", state.case.reachAxis ? "" : " (el caso no tiene eje)"),
    el("div", { class: "small" }, `Borrador: ${cond.lines.length} línea(s) dibujada(s)${cond.path ? `, ${cond.path.lines ?? "las"} línea(s) de ${cond.path.file}` : ""}${cond.fromReach ? ", eje del tramo" : ""}; ${nBreach} rotura(s).`),
    el("div", { class: "row" },
      btn("Recalcular con este condicionamiento", () => { const b = condBody(); if (!b.burn && !b.breach) { flash("err", "El borrador está vacío: dibuje o importe una línea, o marque una rotura."); return; } applyCond(b); }, "small", !!state.job || !!drawing),
      btn("Vaciar borrador", () => { cond = { lines: [], path: null, fromReach: false, depth: cond.depth, width: cond.width, breach: [] }; drawCond(); renderCond(); }),
      has ? btn("Quitar el condicionamiento y recalcular", () => applyCond({ burn: null, breach: null }), "small secondary", !!state.job) : null),
    w.outlet?.window_km != null ? el("div", { class: "muted" }, "El exutorio está fijado: debe seguir sobre un cauce del DEM condicionado; si no, la corrida falla, el caso queda como estaba y hay que fijarlo de nuevo sobre la red nueva.") : null,
  );
  drawCond();
}

load().catch((e) => flash("err", String(e?.message ?? e)));

// shared with the reach and structure modes (reach.js)
window.nxh = { map, canvas, el, esc, nf, api, flash, busy, reloadBasin: () => load(state?.selected, { keepView: true }), state: () => state };
