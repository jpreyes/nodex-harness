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
const map = L.map("map", { preferCanvas: true, zoomControl: true });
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
  points: L.layerGroup().addTo(map),
  pick: L.layerGroup().addTo(map),
};
L.control.layers({ "Satélite (Esri)": sat, "OpenStreetMap": osm }, {
  "Red D8 del DEM": layers.streams, "Cuenca": layers.basin, "Cauce principal": layers.channel,
  "Punto, exutorio y candidatos": layers.points,
}).addTo(map);
L.control.scale({ imperial: false }).addTo(map);
const legend = L.control({ position: "bottomright" });
legend.onAdd = () => {
  const d = el("div", { class: "legend" });
  d.append(el("div", {}, el("i", { style: "height:2px;background:#8fe3ff" }), "cauce DEM pequeño"),
    el("div", {}, el("i", { style: "height:6px;background:#1d4ed8" }), "cauce DEM grande"),
    el("div", {}, el("i", { style: "height:3px;background:#ff3b30" }), "cauce principal"),
    el("div", {}, el("i", { style: "height:10px;border:2px solid #ffd400" }), "cuenca"));
  return d;
};
legend.addTo(map);

/** Which DEM the run routed on — shown next to the run and on the map, so a project or test DEM
 * drawn over the imagery is never mistaken for GLO-30. */
function demLabel(d) {
  if (!d) return "DEM: —";
  const res = `celda ${nf(d.resolution_m, 1)} m · ${d.crs}`;
  return d.source === "glo30" ? `DEM: Copernicus GLO-30 · ${res}` : `DEM del proyecto: ${d.file ?? "archivo del caso"} · ${res} (no es GLO-30)`;
}
const demBox = L.control({ position: "bottomleft" });
demBox.onAdd = () => el("div", { class: "legend", id: "demBox" }, "DEM: —");
demBox.addTo(map);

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
  for (const g of Object.values(layers)) g.clearLayers();
  const db = $("demBox");
  if (db) {
    const d = run?.result?.dem;
    db.textContent = d ? demLabel(d) : "DEM: —";
    db.style.background = d && d.source !== "glo30" ? "rgba(255,236,179,.95)" : "";
    db.style.fontWeight = "600";
  }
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
  if (!vertices.length) { flash("info", "Esta corrida no tiene red del DEM; recalcule la cuenca para verla."); return; }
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
  if (!net || state.job) btn.disabled = true;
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
      ? `${t} · ${km2(r.area_km2)} · ${r.quality === "verify" ? "por verificar" : "ok"}${r.pinned ? " · fijado" : ""}${r.adopted ? " · ADOPTADA" : ""}${r.streams ? "" : " · sin red"}`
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
  $("net").replaceChildren(n
    ? el("div", {}, `Umbral ${km2(n.threshold_km2)} · ${nf(n.cells, 0)} celdas de cauce en ${nf(n.segments, 0)} tramos · celda ${nf(n.cell_m, 1)} m · ventana ${nf(n.window_km, 3)} km (${n.window_from === "boundary" ? "del polígono" : "centrada en " + nf(n.window_center?.lon, 5) + ", " + nf(n.window_center?.lat, 5)}).`)
    : el("span", { class: "muted" }, "Esta corrida no tiene red del DEM (es anterior a la versión 0.12.0 del contrato o falló). Recalcule la cuenca para verla."));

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

load().catch((e) => flash("err", String(e?.message ?? e)));

// shared with the reach and structure modes (reach.js)
window.nxh = { map, canvas, el, esc, nf, api, flash, busy, reloadBasin: () => load(state?.selected, { keepView: true }), state: () => state };
