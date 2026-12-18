// nxh map — reach and structure modes (HIDRO-CONTRACT §4.11). The page edits a draft of inputs.reach
// (axis and sections) and saves it through the API; every number shown after a run comes from the run
// (GET /api/run). Text that comes from the case, a run or an imported file goes into the DOM as text
// nodes (el(), textContent), never as HTML.
/* global L */
import { frameOf, cumLength, project, pointAt, stationOfLine, axisLength, perpendicularLine, stationsEvery, lineLength } from "/geo.js";

const X = window.nxh;
const { map, el, nf, api, flash } = X;
const $ = (id) => document.getElementById(id);
const SVGNS = "http://www.w3.org/2000/svg";
const SRC_LABEL = { dem: "DEM (solo trazado)", project_dem: "DEM del proyecto", survey: "levantamiento", terrain: "superficie CAD", hecras: "HEC-RAS", manual: "manual" };
const COLORS = { dem: "#ff9f0a", project_dem: "#ffb340", survey: "#34c759", terrain: "#00c7be", hecras: "#bf5af2", manual: "#0a84ff", none: "#c7c7cc" };
const CASE_COLORS = { design: "#0a5cff", verification: "#8e24aa" };

let mode = "basin";
let R = null;          // GET /api/reach
let draft = null;      // { axis, sections, n }
let dirty = false;
let selId = null;
let tool = "none";     // "axis" | "addsec" | "culvert" | "none"
let bankPick = null;   // "left" | "right" while picking a bank on the chart
let editPts = false;
let runSel = null, runDetail = null;
let floodData = null;  // GET /api/flood of the selected run: { ok, cases, method, notes } or { ok: false, error }
let floodShow = "auto"; // "auto" (the design flow) | "none" | index of the flow case
let upload = null;     // last /api/upload response
let structKind = null;
let fitted = false;    // the map is fitted to the reach the first time a reach mode opens

const layers = { flood: L.layerGroup().addTo(map), gis: L.layerGroup().addTo(map), reach: L.layerGroup().addTo(map), secs: L.layerGroup().addTo(map), edit: L.layerGroup().addTo(map) };

// ------------------------------------------------------------------ helpers
const clone = (x) => JSON.parse(JSON.stringify(x));
const fmtSt = (s) => { if (typeof s !== "number" || !Number.isFinite(s)) return "—"; const k = Math.floor(s / 1000); return `${k}+${(s - 1000 * k).toFixed(1).padStart(5, "0")}`; };
const numIn = (v) => { const t = String(v ?? "").trim().replace(",", "."); if (t === "") return null; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
const input = (value, attrs = {}) => { const i = el("input", { type: "number", step: "any", ...attrs }); if (value != null) i.value = String(value); return i; };
const textIn = (value, attrs = {}) => { const i = el("input", { type: "text", ...attrs }); if (value != null) i.value = String(value); return i; };
const select = (opts, value, attrs = {}) => {
  const s = el("select", { class: "inl", ...attrs });
  for (const o of opts) { const [v, t] = Array.isArray(o) ? o : [o, o]; const op = el("option", { value: v }, t); if (String(v) === String(value ?? "")) op.selected = true; s.append(op); }
  return s;
};
const field = (label, node) => el("div", {}, el("label", {}, label), node);
const btn = (text, onclick, cls = "") => el("button", { class: cls, onclick }, text);
const sec = (id) => draft?.sections.find((s) => s.id === id) ?? null;
const zMin = (pts) => Math.min(...pts.map((p) => p.z));
function setDirty(v = true) { dirty = v; const b = $("saveReach"); if (b) { b.disabled = !dirty; b.textContent = dirty ? "Guardar tramo en el caso *" : "Tramo guardado"; } }
function busy(on, text) { X.busy(on, text, "la corrida queda registrada en el almacén del caso"); }

/** Base64 of a File (chunked, for large surveys). */
async function b64(file) {
  const u8 = new Uint8Array(await file.arrayBuffer());
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
const post = (path, obj) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });

// ------------------------------------------------------------------ modes
function setMode(m) {
  mode = m;
  window.nxhMode = m;
  for (const [k, id] of [["basin", "modeBasin"], ["reach", "modeReach"], ["terrain", "modeTerrain"], ["struct", "modeStruct"]]) $(id).classList.toggle("on", k === m);
  window.dispatchEvent(new CustomEvent("nxh:mode", { detail: m }));
  for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.mode === m);
  $("charts").classList.toggle("on", m !== "basin");
  if (m === "basin") tool = "none";
  setTimeout(() => map.invalidateSize(), 0);
  if (m !== "basin" && (!R || !fitted)) { fitted = true; loadReach({ fit: true }); } else renderAll();
}
for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => setMode(b.dataset.mode));

async function loadReach({ fit = false, keepDraft = false } = {}) {
  const j = await api("/api/reach");
  if (!j.ok) { flash("err", j.error ?? "no se pudo leer el tramo"); return; }
  R = j;
  if (!keepDraft || !draft) { draft = R.reach ? clone({ axis: R.reach.axis, sections: R.reach.sections, n: R.reach.n }) : null; setDirty(false); }
  if (!structKind) structKind = R.case.structure?.type === "culvert" ? "culvert" : "bridge";
  const okRuns = R.runs.filter((r) => r.status === "ok" && (r.op === structKind));
  // by default the newest run of the structure (the adopted one is marked in the list)
  if (!runSel || !R.runs.some((r) => r.runId === runSel && r.op === structKind)) runSel = okRuns[0]?.runId ?? null;
  await loadRun();
  renderAll();
  if (fit) fitReach();
}

async function loadRun() {
  runDetail = null;
  floodData = null;
  if (!runSel) return;
  const j = await api(`/api/run?id=${encodeURIComponent(runSel)}`);
  if (j.ok) runDetail = j;
  if (j.ok && j.op === "bridge" && j.status === "ok") floodData = await api(`/api/flood?id=${encodeURIComponent(runSel)}`);
}

function fitReach() {
  const b = L.latLngBounds([]);
  for (const p of draft?.axis ?? []) b.extend([p[1], p[0]]);
  for (const s of draft?.sections ?? []) for (const p of s.line) b.extend([p[1], p[0]]);
  if (b.isValid()) map.fitBounds(b.pad(0.3));
}

// ------------------------------------------------------------------ geometry edits
function restation() {
  if (!draft?.axis || draft.axis.length < 2) return;
  for (const s of draft.sections) if (s.source !== "hecras" || s._moved) s.station = +stationOfLine(draft.axis, s.line).station.toFixed(2);
  draft.sections.sort((a, b) => a.station - b.station);
}

/** Apply a function to a line in the metric frame of the axis. */
function editLine(s, fn) {
  const f = frameOf(draft.axis);
  const P = s.line.map(f.fwd);
  s.line = fn(P).map((p) => f.inv(p).map((v) => +v.toFixed(8)));
  s._moved = true;
  restation();
  setDirty();
}
const center = (P) => { const c = cumLength(P), m = pointAt(P, c[c.length - 1] / 2); return [m.x, m.y]; };

function nextId() { let k = draft.sections.length + 1; while (draft.sections.some((s) => s.id === `S${k}`)) k++; return `S${k}`; }

function addSectionAt(latlng) {
  const f = frameOf(draft.axis), A = draft.axis.map(f.fwd);
  const pr = project(A, f.fwd([latlng.lng, latlng.lat]));
  if (Math.abs(pr.offset) > 300) { flash("info", "Haga clic más cerca del eje (a menos de 300 m)."); return; }
  const W = numIn($("autoW")?.value) || 120;
  const s = { id: nextId(), station: +pr.t.toFixed(2), line: perpendicularLine(draft.axis, pr.t, W) };
  draft.sections.push(s);
  draft.sections.sort((a, b) => a.station - b.station);
  selId = s.id;
  setDirty();
  renderAll();
}

function autoPlace() {
  const N = numIn($("autoN").value), W = numIn($("autoW").value);
  if (!(N > 0) || !(W > 0)) { flash("err", "Indique el espaciamiento y el ancho de las secciones (m)."); return; }
  if (draft.sections.length && !confirm(`Se reemplazan las ${draft.sections.length} secciones actuales (y su geometría) por secciones cada ${N} m. ¿Seguir?`)) return;
  draft.sections = stationsEvery(draft.axis, N).map((st, i) => ({ id: `S${i + 1}`, station: st, line: perpendicularLine(draft.axis, st, W) }));
  selId = draft.sections[0]?.id ?? null;
  setDirty();
  renderAll();
}

function reverseAxis() {
  const withPts = draft.sections.filter((s) => s.pts);
  if (withPts.length && !confirm(`Al invertir el sentido, izquierda y derecha se intercambian: las ${withPts.length} secciones con geometría se reflejan y quedan como manuales. ¿Seguir?`)) return;
  draft.axis.reverse();
  for (const s of draft.sections) {
    s.line.reverse();
    if (s.pts) {
      const a = s.pts[0].s, b = s.pts[s.pts.length - 1].s;
      s.pts = s.pts.map((p) => ({ s: +(a + b - p.s).toFixed(3), z: p.z })).reverse();
      if (s.banks) s.banks = [+(a + b - s.banks[1]).toFixed(3), +(a + b - s.banks[0]).toFixed(3)];
      if (s.n && typeof s.n === "object" && !Array.isArray(s.n)) s.n = { left: s.n.right, channel: s.n.channel, right: s.n.left };
      if (s.ineffective) s.ineffective = { ...(s.ineffective.right ? { left: { s: +(a + b - s.ineffective.right.s).toFixed(3), elev: s.ineffective.right.elev } } : {}), ...(s.ineffective.left ? { right: { s: +(a + b - s.ineffective.left.s).toFixed(3), elev: s.ineffective.left.elev } } : {}) };
    }
    s._moved = true;
  }
  restation();
  setDirty();
  renderAll();
}

async function saveReach() {
  if (!draft?.axis || draft.axis.length < 2) { flash("err", "El eje necesita al menos 2 vértices."); return false; }
  const body = { axis: draft.axis, n: draft.n ?? null, sections: draft.sections.map(({ _moved, ...s }) => s) };
  const j = await post("/api/reach", body);
  if (!j.ok) { flash("err", `No se guardó el tramo: ${j.error}`); return false; }
  flash("ok", `Tramo guardado en el caso (${j.reach.sections.length} secciones).${j.warnings?.length ? " " + j.warnings.join(" ") : ""}`);
  await loadReach({ keepDraft: false });
  return true;
}

// ------------------------------------------------------------------ flood extent of the selected run
const V_CLASSES = [[1, "#ffe45c", "< 1"], [2, "#ffb000", "1 – 2"], [3, "#ff6a00", "2 – 3"], [4, "#e02020", "3 – 4"], [Infinity, "#8b0000", "> 4"]];
const vColor = (v) => (Number.isFinite(v) ? V_CLASSES.find((c) => v < c[0])[1] : "#9aa3ad");
/** The flow case on the map: the design one by default. */
function floodCase() {
  if (!floodData?.ok || floodShow === "none") return null;
  const cs = floodData.cases;
  return floodShow === "auto" ? cs.find((c) => c.kind === "design") ?? cs[0] : cs[Number(floodShow)] ?? null;
}
const kindLabel = (c) => `${c.kind === "design" ? "diseño" : "verificación"}${c.T != null ? ` T=${c.T}` : ""}`;

function drawFlood() {
  layers.flood.clearLayers();
  const c = mode === "struct" && structKind === "bridge" ? floodCase() : null;
  if (!c) return;
  if (c.polygon) {
    L.polygon(c.polygon.map(([lon, lat]) => [lat, lon]), { color: "#0a5cff", weight: 1.5, fillColor: "#2f8cff", fillOpacity: 0.38, interactive: false }).addTo(layers.flood);
  }
  for (const s of c.sections) {
    for (const w of s.wet) {
      const tip = `${s.name} · ${fmtSt(s.station)} · nivel ${nf(s.wse, 2)} m · profundidad ${nf(w.depth, 2)} m · ancho ${nf(w.width, 1)} m${s.V != null ? ` · V ${nf(s.V, 2)} m/s` : ""}${w.main ? "" : " · zona separada del cauce"}`;
      L.polyline(w.coords.map(([lon, lat]) => [lat, lon]), { color: vColor(s.V), weight: w.main ? 11 : 7, opacity: 0.95, dashArray: w.main ? null : "3 9" }).bindTooltip(tip, { sticky: true }).addTo(layers.flood);
    }
    // the water reaches the end of the surveyed ground: the real edge is further out
    const ends = s.wet.flatMap((w) => [w.coords[0], w.coords[w.coords.length - 1]]);
    for (const [on, ll] of [[s.open.left, ends[0]], [s.open.right, ends[ends.length - 1]]]) {
      if (on) L.circleMarker([ll[1], ll[0]], { radius: 7, color: "#ff3b30", weight: 3, fillColor: "#fff", fillOpacity: 1 }).bindTooltip(`${s.name}: el agua llega al extremo de la sección; el borde real queda más afuera`).addTo(layers.flood);
    }
  }
}

function floodBox() {
  const box = el("div", {});
  box.append(el("h2", {}, "Mancha de inundación"));
  if (!floodData) return box;
  if (!floodData.ok) { box.append(el("div", { class: "muted small" }, `Sin mancha para esta corrida: ${floodData.error}.`)); return box; }
  const cs = floodData.cases;
  const cur = floodCase();
  const s = select([["none", "no mostrar"], ...cs.map((c, i) => [String(i), `${kindLabel(c)} · Q ${nf(c.Q, 1)} m³/s`])], cur ? String(cs.indexOf(cur)) : "none");
  s.addEventListener("change", () => { floodShow = s.value; renderAll(); });
  box.append(s);
  if (cur) {
    const t = el("table", { class: "list" }, el("tr", {}, el("th", {}, "sección"), el("th", {}, "prof. (m)"), el("th", {}, "ancho (m)"), el("th", {}, "V (m/s)")));
    for (const x of cur.sections) t.append(el("tr", {}, el("td", {}, `${x.name}${x.open.left || x.open.right ? " ⚠" : ""}`), el("td", {}, nf(x.depth, 2)), el("td", {}, nf(x.topWidth, 1)), el("td", {}, x.V != null ? nf(x.V, 2) : "—")));
    box.append(t);
    if (cur.area_m2 != null) box.append(el("div", { class: "small" }, `Superficie del contorno: ${nf(cur.area_m2, 0)} m²`));
    box.append(el("div", { class: "small" }, "Velocidad media (m/s): ", ...V_CLASSES.flatMap(([, col, text]) => [el("i", { style: `display:inline-block;width:14px;height:6px;background:${col};margin:0 3px 1px 8px` }), text])));
  }
  box.append(el("div", { class: "small muted" }, `${floodData.method}. Corrida ${floodData.runId}.`));
  for (const n of floodData.notes) box.append(el("div", { class: "flag" }, el("b", {}, n.code), n.message));
  return box;
}

// ------------------------------------------------------------------ map
function drawReach() {
  for (const k of ["reach", "secs", "edit"]) layers[k].clearLayers();
  if (!draft?.axis) return;
  const axisLL = draft.axis.map(([lon, lat]) => [lat, lon]);
  const line = L.polyline(axisLL, { color: "#ffef5a", weight: 4, opacity: 0.95 }).addTo(layers.reach);
  line.bindTooltip(`Eje del tramo · ${nf(axisLength(draft.axis), 1)} m · aguas abajo →`, { sticky: true });
  line.on("click", (e) => {
    if (mode !== "reach" || tool !== "axis") return;
    L.DomEvent.stopPropagation(e);
    const f = frameOf(draft.axis), A = draft.axis.map(f.fwd), pr = project(A, f.fwd([e.latlng.lng, e.latlng.lat]));
    draft.axis.splice(pr.seg + 1, 0, [+e.latlng.lng.toFixed(8), +e.latlng.lat.toFixed(8)]);
    restation(); setDirty(); renderAll();
  });
  // direction arrows and stations
  if (draft.axis.length >= 2) {
    const f = frameOf(draft.axis), A = draft.axis.map(f.fwd), c = cumLength(A), Ltot = c[c.length - 1];
    const step = Ltot > 4000 ? 1000 : Ltot > 1500 ? 500 : Ltot > 400 ? 100 : 50;
    for (let t = 0; t <= Ltot + 1e-6; t += step) {
      const p = pointAt(A, t), ll = f.inv([p.x, p.y]);
      L.circleMarker([ll[1], ll[0]], { radius: 2, color: "#222", fillColor: "#ffef5a", fillOpacity: 1, weight: 1, interactive: false }).addTo(layers.reach)
        .bindTooltip(fmtSt(t), { permanent: true, direction: "right", className: "stlab", offset: [4, 0] });
    }
    for (let i = 1; i < A.length; i++) {
      const p = pointAt(A, (c[i - 1] + c[i]) / 2), ll = f.inv([p.x, p.y]);
      const ang = Math.atan2(p.dir[1], p.dir[0]) * 180 / Math.PI;
      L.marker([ll[1], ll[0]], { interactive: false, icon: L.divIcon({ className: "", html: `<div class="arrow" style="transform:rotate(${(-ang).toFixed(1)}deg)">➤</div>`, iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(layers.reach);
    }
  }
  if (mode === "reach" && tool === "axis") {
    draft.axis.forEach((p, i) => {
      const m = L.marker([p[1], p[0]], { draggable: true, icon: L.divIcon({ className: "", html: '<div class="vtx"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).addTo(layers.edit);
      m.bindTooltip(i === 0 ? "inicio (aguas arriba) · clic derecho: borrar" : i === draft.axis.length - 1 ? "fin (aguas abajo) · clic derecho: borrar" : "vértice · clic derecho: borrar");
      m.on("dragend", () => { const ll = m.getLatLng(); draft.axis[i] = [+ll.lng.toFixed(8), +ll.lat.toFixed(8)]; restation(); setDirty(); renderAll(); });
      m.on("contextmenu", () => { if (draft.axis.length <= 2) { flash("info", "El eje necesita al menos 2 vértices."); return; } draft.axis.splice(i, 1); restation(); setDirty(); renderAll(); });
    });
  }
  // sections
  const bridgeSec = R?.bridge?.fromReach?.bridgeSection;
  for (const s of draft.sections) {
    const src = s.pts ? s.source ?? "manual" : "none";
    const isSel = s.id === selId, isBr = s.id === bridgeSec && structKind === "bridge";
    const pl = L.polyline(s.line.map(([lon, lat]) => [lat, lon]), { color: isBr ? "#ff3b30" : COLORS[src], weight: isSel ? 6 : isBr ? 5 : 3, opacity: 0.95, dashArray: src === "dem" || src === "none" ? "6 5" : null }).addTo(layers.secs);
    pl.bindTooltip(`${s.id} · ${fmtSt(s.station)}${isBr ? " · PUENTE" : ""} · ${s.pts ? SRC_LABEL[s.source] ?? s.source : "sin geometría"}${s.provenance?.stale ? " · ¡línea movida!" : ""}`, { sticky: true });
    pl.on("click", (e) => { if (mode === "basin") return; L.DomEvent.stopPropagation(e); selId = s.id; editPts = false; renderAll(); });
  }
  // culvert on the axis
  const cv = R?.culvert?.fromReach;
  if (cv && structKind === "culvert" && draft.axis.length >= 2) {
    const f = frameOf(draft.axis), A = draft.axis.map(f.fwd);
    const t0 = cv.station, t1 = cv.station + (R.culvert.length_m ?? 10);
    const pts = []; for (let k = 0; k <= 10; k++) { const p = pointAt(A, t0 + (t1 - t0) * k / 10), ll = f.inv([p.x, p.y]); pts.push([ll[1], ll[0]]); }
    L.polyline(pts, { color: "#ff3b30", weight: 8, opacity: 0.85 }).addTo(layers.secs).bindTooltip(`Alcantarilla · entrada en ${fmtSt(t0)}, largo ${nf(R.culvert.length_m ?? 0, 1)} m`);
  }
  // the selected section: drag its ends or its centre
  const s = sec(selId);
  if (s && mode === "reach") {
    const mk = (ll, cls) => L.marker([ll[1], ll[0]], { draggable: true, icon: L.divIcon({ className: "", html: `<div class="${cls}"></div>`, iconSize: [14, 14], iconAnchor: [7, 7] }) }).addTo(layers.edit);
    const a = mk(s.line[0], "end"), b = mk(s.line[s.line.length - 1], "end");
    a.bindTooltip("extremo izquierdo (mirando aguas abajo)"); b.bindTooltip("extremo derecho");
    a.on("dragend", () => { const ll = a.getLatLng(); s.line[0] = [+ll.lng.toFixed(8), +ll.lat.toFixed(8)]; s._moved = true; restation(); setDirty(); renderAll(); });
    b.on("dragend", () => { const ll = b.getLatLng(); s.line[s.line.length - 1] = [+ll.lng.toFixed(8), +ll.lat.toFixed(8)]; s._moved = true; restation(); setDirty(); renderAll(); });
    const f = frameOf(draft.axis), c0 = center(s.line.map(f.fwd)), cll = f.inv(c0);
    const cm = mk(cll, "ctr");
    cm.bindTooltip("arrastre para mover la sección");
    cm.on("dragend", () => { const ll = cm.getLatLng(), p = f.fwd([ll.lng, ll.lat]); editLine(s, (P) => P.map((q) => [q[0] + p[0] - c0[0], q[1] + p[1] - c0[1]])); renderAll(); });
  }
}

map.on("click", (e) => {
  if (mode !== "reach" && !(mode === "struct" && tool === "culvert")) return;
  if (tool === "axis") {
    if (!draft) draft = { axis: [], sections: [] };
    if (!draft.axis) draft.axis = [];
    draft.axis.push([+e.latlng.lng.toFixed(8), +e.latlng.lat.toFixed(8)]);
    restation(); setDirty(); renderAll();
  } else if (tool === "addsec") {
    if (!draft?.axis || draft.axis.length < 2) { flash("info", "Primero dibuje el eje."); return; }
    addSectionAt(e.latlng);
  } else if (tool === "culvert") {
    if (!draft?.axis || draft.axis.length < 2) return;
    const f = frameOf(draft.axis), pr = project(draft.axis.map(f.fwd), f.fwd([e.latlng.lng, e.latlng.lat]));
    const i = document.querySelector("[data-k=station]");
    if (i) i.value = pr.t.toFixed(1);
    tool = "none";
    flash("info", `Entrada de la alcantarilla en la estación ${fmtSt(pr.t)}. Guarde la estructura para escribirla en el caso.`);
    renderAll();
  }
});

// ------------------------------------------------------------------ SVG charts
function svg(w, h) { const s = document.createElementNS(SVGNS, "svg"); s.setAttribute("viewBox", `0 0 ${w} ${h}`); s.setAttribute("width", w); s.setAttribute("height", h); return s; }
/** Chart size in CSS pixels: the width of its panel, so text is not stretched. */
const chartSize = (box) => [Math.max(300, Math.floor(box.clientWidth) - 4), 270];
function sv(tag, attrs, text) { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); if (text != null) e.textContent = text; return e; }
/** Axes for a chart: returns { g, x, y, inv } with x(), y() data → px. */
function frameChart(root, W, H, [x0, x1], [y0, y1], { xl, yl }) {
  const m = { l: 52, r: 10, t: 10, b: 30 };
  if (x1 - x0 < 1e-9) { x0 -= 1; x1 += 1; }
  if (y1 - y0 < 1e-9) { y0 -= 1; y1 += 1; }
  const x = (v) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r), y = (v) => H - m.b - ((v - y0) / (y1 - y0)) * (H - m.t - m.b);
  const nice = (a, b, n) => { const st = Math.pow(10, Math.floor(Math.log10((b - a) / n))); const k = [1, 2, 5, 10].find((q) => (b - a) / (q * st) <= n) * st; const out = []; for (let v = Math.ceil(a / k) * k; v <= b + 1e-9; v += k) out.push(+v.toFixed(6)); return out; };
  for (const v of nice(x0, x1, 8)) { root.append(sv("line", { x1: x(v), x2: x(v), y1: m.t, y2: H - m.b, stroke: "#e5e8ec" }), sv("text", { x: x(v), y: H - m.b + 14, "font-size": 10, "text-anchor": "middle", fill: "#5b6573" }, nf(v, 1))); }
  for (const v of nice(y0, y1, 6)) { root.append(sv("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), stroke: "#e5e8ec" }), sv("text", { x: m.l - 4, y: y(v) + 3, "font-size": 10, "text-anchor": "end", fill: "#5b6573" }, nf(v, 2))); }
  root.append(sv("text", { x: (W + m.l) / 2, y: H - 2, "font-size": 10, "text-anchor": "middle", fill: "#5b6573" }, xl), sv("text", { x: 10, y: (H - m.b) / 2, "font-size": 10, "text-anchor": "middle", fill: "#5b6573", transform: `rotate(-90 10 ${(H - m.b) / 2})` }, yl));
  return { x, y, inv: (px) => x0 + ((px - m.l) / (W - m.l - m.r)) * (x1 - x0), m };
}
const path = (pts, x, y) => pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");

function caseWse(st) {
  const res = runDetail?.result;
  if (!res || runDetail.op !== "bridge") return [];
  return (res.cases ?? []).map((c) => ({ kind: c.kind, T: c.T, wse: c.profile?.find((p) => Math.abs(p.station - st) < 0.01)?.wse ?? null })).filter((c) => c.wse != null);
}

function renderXS() {
  const box = $("xsChart");
  box.replaceChildren();
  const s = sec(selId);
  $("xsTitle").textContent = s ? `Sección ${s.id} · ${fmtSt(s.station)}${s.name && s.name !== s.id ? ` · ${s.name}` : ""}` : "Sección transversal";
  if (!s?.pts) { box.append(el("div", { class: "muted small" }, s ? "La sección no tiene geometría: córtela del DEM, de un levantamiento, impórtela de HEC-RAS o ingrese los puntos." : "Elija una sección en el mapa o en la lista.")); return; }
  const [W, H] = chartSize(box), root = svg(W, H);
  const pts = s.pts;
  const isBr = structKind === "bridge" && R?.bridge?.fromReach?.bridgeSection === s.id;
  const wses = caseWse(s.station);
  const tops = [...pts.map((p) => p.z), ...wses.map((c) => c.wse), ...(isBr && Number.isFinite(R.bridge.deckTop_m) ? [R.bridge.deckTop_m] : [])];
  const zlo = Math.min(...pts.map((p) => p.z)), zhi = Math.max(...tops);
  const f = frameChart(root, W, H, [pts[0].s, pts[pts.length - 1].s], [zlo - 0.05 * (zhi - zlo), zhi + 0.08 * (zhi - zlo)], { xl: "s (m), izquierda → derecha mirando aguas abajo", yl: "cota (m)" });
  // ineffective areas
  const ie = s.ineffective ?? {};
  if (ie.left) root.append(sv("rect", { x: f.x(pts[0].s), y: f.y(ie.left.elev), width: Math.max(0, f.x(ie.left.s) - f.x(pts[0].s)), height: Math.max(0, f.y(zlo) - f.y(ie.left.elev)), fill: "#9aa4b1", opacity: 0.18 }));
  if (ie.right) root.append(sv("rect", { x: f.x(ie.right.s), y: f.y(ie.right.elev), width: Math.max(0, f.x(pts[pts.length - 1].s) - f.x(ie.right.s)), height: Math.max(0, f.y(zlo) - f.y(ie.right.elev)), fill: "#9aa4b1", opacity: 0.18 }));
  // water surfaces of the selected run
  wses.forEach((c, k) => {
    // labels alternate sides so close levels do not overlap
    const lx = k % 2 ? f.x(pts[0].s) + 4 : f.x(pts[pts.length - 1].s) - 4;
    root.append(sv("line", { x1: f.x(pts[0].s), x2: f.x(pts[pts.length - 1].s), y1: f.y(c.wse), y2: f.y(c.wse), stroke: CASE_COLORS[c.kind], "stroke-width": 1.6, "stroke-dasharray": c.kind === "design" ? "" : "5 3" }));
    root.append(sv("text", { x: lx, y: f.y(c.wse) - 3, "font-size": 10, "text-anchor": k % 2 ? "start" : "end", fill: CASE_COLORS[c.kind] }, `${c.kind === "design" ? "diseño" : "verificación"} T=${c.T}: ${nf(c.wse, 2)} m`));
  });
  // bridge deck and piers
  if (isBr) {
    const lo = R.bridge.lowChord_m, hi = R.bridge.deckTop_m;
    if (Number.isFinite(lo) && Number.isFinite(hi)) root.append(sv("rect", { x: f.x(pts[0].s), y: f.y(hi), width: f.x(pts[pts.length - 1].s) - f.x(pts[0].s), height: Math.max(1, f.y(lo) - f.y(hi)), fill: "#6b7280", opacity: 0.35 }),
      sv("text", { x: f.x(pts[0].s) + 4, y: f.y(lo) + 11, "font-size": 10, fill: "#374151" }, `bajo viga ${nf(lo, 2)} · rasante ${nf(hi, 2)}`));
    for (const p of R.bridge.piers ?? []) if (Number.isFinite(lo)) root.append(sv("rect", { x: f.x(p.s - p.width_m / 2), y: f.y(lo), width: Math.max(1, f.x(p.s + p.width_m / 2) - f.x(p.s - p.width_m / 2)), height: Math.max(0, f.y(zlo) - f.y(lo)), fill: "#4b5563", opacity: 0.6 }));
  }
  // ground
  root.append(sv("path", { d: `${path(pts.map((p) => [p.s, p.z]), f.x, f.y)} L${f.x(pts[pts.length - 1].s)},${f.y(zlo - 1e3)} L${f.x(pts[0].s)},${f.y(zlo - 1e3)} Z`, fill: "#d9c7a7", opacity: 0.55, stroke: "none" }));
  root.append(sv("path", { d: path(pts.map((p) => [p.s, p.z]), f.x, f.y), fill: "none", stroke: "#6b4f2a", "stroke-width": 1.8 }));
  for (const p of pts) root.append(sv("circle", { cx: f.x(p.s), cy: f.y(p.z), r: 1.8, fill: "#6b4f2a" }));
  // banks and n
  if (s.banks) for (const [k, b] of [["izq", s.banks[0]], ["der", s.banks[1]]]) {
    root.append(sv("line", { x1: f.x(b), x2: f.x(b), y1: f.m.t, y2: H - f.m.b, stroke: "#d70015", "stroke-dasharray": "4 3" }), sv("text", { x: f.x(b) + 2, y: f.m.t + 10, "font-size": 10, fill: "#d70015" }, `banco ${k}`));
  }
  const n = s.n ?? draft.n;
  const nTxt = n == null ? "n: —" : typeof n === "number" ? `n = ${n}` : Array.isArray(n) ? `n por estaciones (${n.length})` : `n = ${n.left ?? n.channel} · ${n.channel} · ${n.right ?? n.channel}${s.n == null ? " (del tramo)" : ""}`;
  root.append(sv("text", { x: f.m.l + 4, y: H - f.m.b - 4, "font-size": 10, fill: "#374151" }, nTxt));
  if (s.source === "dem" || s.source === "project_dem") root.append(sv("text", { x: W - 14, y: f.m.t + 12, "font-size": 11, "text-anchor": "end", fill: "#a15c00", "font-weight": 600 }, "DEM de superficie: solo para trazado"));
  root.addEventListener("click", (ev) => {
    if (!bankPick) return;
    const r = root.getBoundingClientRect(), px = ((ev.clientX - r.left) / r.width) * W;
    const sv_ = +f.inv(px).toFixed(2);
    const b = s.banks ? [...s.banks] : [pts[0].s, pts[pts.length - 1].s];
    if (bankPick === "left") b[0] = sv_; else b[1] = sv_;
    if (!(b[0] < b[1])) { flash("err", "El banco izquierdo debe quedar a la izquierda del derecho."); return; }
    s.banks = b; bankPick = null; setDirty(); renderAll();
  });
  if (bankPick) root.style.cursor = "crosshair";
  box.append(root);
}

function renderLP() {
  const box = $("lpChart");
  box.replaceChildren();
  const withPts = (draft?.sections ?? []).filter((s) => s.pts);
  const res = runDetail?.result;
  if (!withPts.length && !res) { box.append(el("div", { class: "muted small" }, "El perfil longitudinal aparece cuando las secciones tienen geometría.")); return; }
  const [W, H] = chartSize(box), root = svg(W, H);
  const bed = withPts.map((s) => [s.station, zMin(s.pts)]);
  const series = [];
  if (res && runDetail.op === "bridge") for (const c of res.cases ?? []) {
    series.push({ kind: c.kind, T: c.T, wse: c.profile.map((p) => [p.station, p.wse]), energy: c.profile.map((p) => [p.station, p.energy]), bed: c.profile.map((p) => [p.station, p.bed]).filter((p) => Number.isFinite(p[1])) });
  }
  const runBed = series[0]?.bed?.length ? series[0].bed : bed;
  const ys = [...runBed.map((p) => p[1]), ...series.flatMap((x) => [...x.wse, ...x.energy].map((p) => p[1]))];
  const xs = [...runBed.map((p) => p[0]), ...series.flatMap((x) => x.wse.map((p) => p[0]))];
  let struct = null;
  if (res && runDetail.op === "bridge") {
    const b = res.bridge ?? {};
    struct = { kind: "bridge", st: b.bridgeStation, lo: b.lowChord_m, hi: b.deckTop_m };
    ys.push(b.lowChord_m, b.deckTop_m);
  } else if (res && runDetail.op === "culvert" && res.culvert?.fromReach) {
    const cv = res.culvert, fr = cv.fromReach;
    struct = { kind: "culvert", st: fr.station, L: cv.length_m, inv: fr.invert_m, slope: cv.slope, D: cv.D_m, cases: res.cases ?? [], sap: R?.culvert?.sapAboveInvert_m };
    ys.push(fr.invert_m + cv.D_m, ...(res.cases ?? []).flatMap((c) => [c.hwElev, c.twElev]).filter(Number.isFinite));
    xs.push(fr.station, fr.station + cv.length_m);
    if (Number.isFinite(struct.sap)) ys.push(fr.invert_m + struct.sap);
  } else if (structKind === "bridge" && R?.bridge?.fromReach) {
    const bs = sec(R.bridge.fromReach.bridgeSection);
    if (bs) { struct = { kind: "bridge", st: bs.station, lo: R.bridge.lowChord_m, hi: R.bridge.deckTop_m }; if (Number.isFinite(struct.lo)) ys.push(struct.lo, struct.hi); }
  }
  if (!xs.length) return;
  const ylo = Math.min(...ys.filter(Number.isFinite)), yhi = Math.max(...ys.filter(Number.isFinite));
  const f = frameChart(root, W, H, [Math.min(...xs), Math.max(...xs)], [ylo - 0.05 * (yhi - ylo + 1), yhi + 0.08 * (yhi - ylo + 1)], { xl: "estación (m), aguas abajo →", yl: "cota (m)" });
  root.append(sv("path", { d: `${path(runBed, f.x, f.y)} L${f.x(runBed[runBed.length - 1][0])},${f.y(ylo - 1e3)} L${f.x(runBed[0][0])},${f.y(ylo - 1e3)} Z`, fill: "#d9c7a7", opacity: 0.55 }));
  root.append(sv("path", { d: path(runBed, f.x, f.y), fill: "none", stroke: "#6b4f2a", "stroke-width": 1.8 }));
  for (const p of runBed) root.append(sv("line", { x1: f.x(p[0]), x2: f.x(p[0]), y1: f.y(p[1]), y2: f.y(p[1]) + 5, stroke: "#6b4f2a" }));
  for (const x of series) {
    root.append(sv("path", { d: path(x.energy, f.x, f.y), fill: "none", stroke: CASE_COLORS[x.kind], "stroke-width": 1, "stroke-dasharray": "2 3", opacity: 0.8 }));
    root.append(sv("path", { d: path(x.wse, f.x, f.y), fill: "none", stroke: CASE_COLORS[x.kind], "stroke-width": 2, "stroke-dasharray": x.kind === "design" ? "" : "6 3" }));
  }
  if (struct?.kind === "bridge" && Number.isFinite(struct.st)) {
    const half = Math.max(3, 0.01 * (Math.max(...xs) - Math.min(...xs)));
    if (Number.isFinite(struct.lo) && Number.isFinite(struct.hi)) root.append(sv("rect", { x: f.x(struct.st - half), y: f.y(struct.hi), width: Math.max(2, f.x(struct.st + half) - f.x(struct.st - half)), height: Math.max(1, f.y(struct.lo) - f.y(struct.hi)), fill: "#4b5563", opacity: 0.75 }));
    root.append(sv("text", { x: f.x(struct.st), y: f.y(Number.isFinite(struct.hi) ? struct.hi : ylo) - 4, "font-size": 10, "text-anchor": "middle", fill: "#374151" }, "puente"));
  }
  if (struct?.kind === "culvert") {
    const a = struct.st, b = struct.st + struct.L, ia = struct.inv, ib = struct.inv - struct.slope * struct.L;
    root.append(sv("path", { d: `M${f.x(a)},${f.y(ia)} L${f.x(b)},${f.y(ib)} L${f.x(b)},${f.y(ib + struct.D)} L${f.x(a)},${f.y(ia + struct.D)} Z`, fill: "#9ca3af", opacity: 0.45, stroke: "#374151" }));
    if (Number.isFinite(struct.sap)) root.append(sv("line", { x1: f.x(a), x2: f.x(b), y1: f.y(ia + struct.sap), y2: f.y(ia + struct.sap), stroke: "#111827", "stroke-width": 2 }), sv("text", { x: f.x(a), y: f.y(ia + struct.sap) - 3, "font-size": 10, fill: "#111827" }, "SAP"));
    for (const c of struct.cases) {
      if (Number.isFinite(c.hwElev)) root.append(sv("line", { x1: f.x(a) - 30, x2: f.x(a), y1: f.y(c.hwElev), y2: f.y(c.hwElev), stroke: CASE_COLORS[c.kind], "stroke-width": 2 }), sv("text", { x: f.x(a) - 32, y: f.y(c.hwElev) + 3, "font-size": 10, "text-anchor": "end", fill: CASE_COLORS[c.kind] }, `HW ${nf(c.hwElev, 2)}`));
      if (Number.isFinite(c.twElev)) root.append(sv("line", { x1: f.x(b), x2: f.x(b) + 30, y1: f.y(c.twElev), y2: f.y(c.twElev), stroke: CASE_COLORS[c.kind], "stroke-width": 2, "stroke-dasharray": "4 2" }));
    }
  }
  // legend
  let ly = H - f.m.b - 6 - 12 * series.length;
  for (const x of series) { root.append(sv("text", { x: f.m.l + 6, y: ly + 8, "font-size": 10, "text-anchor": "start", fill: CASE_COLORS[x.kind] }, `${x.kind === "design" ? "diseño" : "verificación"} T=${x.T} (— nivel, ··· energía)`)); ly += 12; }
  box.append(root);
  $("lpTitle").textContent = res ? `Perfil longitudinal · corrida ${runDetail.runId}` : "Perfil longitudinal (lecho)";
}

// ------------------------------------------------------------------ reach panel
function renderReachPanel() {
  const P = $("modeReach");
  P.replaceChildren();
  if (!R) { P.append(el("div", { class: "muted small" }, "Cargando el tramo…")); return; }
  const tb = (k, label) => btn(label, () => { tool = tool === k ? "none" : k; renderAll(); }, `small ${tool === k ? "on" : "secondary"}`);
  P.append(el("h2", {}, "Eje del tramo"),
    el("div", { class: "row" }, tb("axis", "Dibujar / editar eje"), tb("addsec", "Agregar sección"),
      btn("Invertir sentido", () => { if (draft?.axis?.length >= 2) reverseAxis(); }, "small secondary"),
      btn("Borrar eje", () => { if (!draft || !confirm("¿Borrar el eje y todas las secciones del borrador?")) return; draft = { axis: [], sections: [] }; selId = null; setDirty(); renderAll(); }, "small secondary")),
    el("div", { class: "small muted" }, tool === "axis" ? "Clic en el mapa: agrega un vértice al final (aguas abajo). Clic sobre el eje: inserta. Arrastre un vértice para moverlo; clic derecho para borrarlo."
      : tool === "addsec" ? "Clic cerca del eje: agrega una sección perpendicular en esa estación, con el ancho indicado abajo." : "El eje va de aguas arriba a aguas abajo; las estaciones crecen hacia aguas abajo."),
    el("div", { class: "small" }, draft?.axis?.length >= 2 ? `Largo ${nf(axisLength(draft.axis), 1)} m · ${draft.axis.length} vértices · ${draft.sections.length} secciones` : "Sin eje: active «Dibujar / editar eje» y haga clic en el mapa desde aguas arriba."));
  if (R.reach?.axisFrom) P.append(el("div", { class: "small muted" }, `Eje importado de ${R.reach.axisFrom.file} (capa ${R.reach.axisFrom.layer}, elemento ${R.reach.axisFrom.feature})`));

  const N = input(50, { id: "autoN", min: 1 }), Wd = input(120, { id: "autoW", min: 1 });
  P.append(el("h2", {}, "Secciones automáticas"), el("div", { class: "grid3" }, field("cada (m)", N), field("ancho (m)", Wd), el("div", {}, btn("Colocar", autoPlace, "small"))));

  // reach n
  const n = draft?.n;
  const nl = input(n && typeof n === "object" ? n.left : null), nc = input(typeof n === "number" ? n : n?.channel), nr = input(n && typeof n === "object" ? n.right : null);
  const setN = () => { const a = numIn(nl.value), c = numIn(nc.value), b = numIn(nr.value); if (!draft) return; draft.n = c == null ? undefined : a == null && b == null ? c : { left: a ?? c, channel: c, right: b ?? c }; setDirty(); };
  for (const i of [nl, nc, nr]) i.addEventListener("change", setN);
  P.append(el("h2", {}, "n de Manning del tramo"), el("div", { class: "grid3" }, field("planicie izq.", nl), field("cauce", nc), field("planicie der.", nr)),
    el("div", { class: "small muted" }, "Rige en las secciones que no tienen su propio n. Con n por subsección, cada sección necesita sus bancos."));

  // section list
  P.append(el("h2", {}, "Secciones"));
  const tbl = el("table", { class: "list" }, el("tr", {}, el("th", {}, "id"), el("th", {}, "estación"), el("th", {}, "geometría"), el("th", {}, "pts")));
  for (const s of draft?.sections ?? []) {
    const src = s.pts ? s.source ?? "manual" : "none";
    const tr = el("tr", { class: s.id === selId ? "sel" : "", onclick: () => { selId = s.id; editPts = false; renderAll(); } },
      el("td", {}, s.id), el("td", {}, fmtSt(s.station)), el("td", {}, el("span", { class: `src ${src}` }, s.pts ? SRC_LABEL[src] ?? src : "sin geometría"), s.provenance?.stale ? " ⚠" : ""), el("td", {}, s.pts ? String(s.pts.length) : "—"));
    tbl.append(tr);
  }
  P.append(tbl);

  // geometry from the DEM
  const ids = () => (selOnly.checked && selId ? [selId] : draft.sections.map((s) => s.id));
  const selOnly = el("input", { type: "checkbox" });
  const demName = R.watershedDem?.path ? `DEM del proyecto (${R.watershedDem.path})` : "Copernicus GLO-30 (30 m)";
  P.append(el("h2", {}, "Geometría de las secciones"),
    el("label", { class: "small" }, selOnly, " solo la sección elegida"),
    el("div", { class: "row" }, btn(`Cortar del DEM`, async () => {
      if (dirty && !(await saveReach())) return;
      await cutProfiles({ source: "dem", sections: ids() });
    }, "small")),
    el("div", { class: "small muted" }, "Con un plano CAD (DWG/DXF) de la batimetría: pestaña Terreno ▸ construir la superficie ▸ cortar las secciones. Después se editan aquí igual que las demás."),
    el("div", { class: "flag small" }, el("b", {}, "DEM de superficie"), `${demName}: no ve el cauce bajo el agua y, a 30 m, tampoco su forma. Las secciones cortadas del DEM quedan marcadas «solo trazado» y la corrida del puente o la alcantarilla lo advierte. Para la hidráulica, use un levantamiento (Importar ▸ levantamiento) o un modelo HEC-RAS.`));

  // the selected section
  const s = sec(selId);
  if (s) P.append(sectionEditor(s));
  P.append(el("div", { class: "row" }, el("button", { id: "saveReach", onclick: saveReach }, "Tramo guardado"), btn("Descartar cambios", () => { draft = R.reach ? clone(R.reach) : null; setDirty(false); renderAll(); }, "secondary small")));
  setDirty(dirty);
}

async function cutProfiles(body) {
  busy(true, body.source === "dem" ? "Cortando las secciones del DEM…" : "Cortando las secciones del levantamiento…");
  try {
    const j = await post("/api/profiles", body);
    if (!j.ok) { flash("err", `No se cortaron las secciones: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); return; }
    const sk = j.skipped?.length ? ` Sin cortar: ${j.skipped.map((x) => `${x.id} (${x.why})`).join("; ")}.` : "";
    flash(j.layoutOnly ? "info" : "ok", `Corrida ${j.runId}: ${j.applied.length} sección(es) con geometría.${j.layoutOnly ? " DEM de superficie: solo para trazado." : ""}${sk}${j.flags?.filter((f) => f.code !== "surface_dem_layout_only").map((f) => " " + f.message).join("") ?? ""}`);
    await loadReach();
  } finally { busy(false); }
}

function sectionEditor(s) {
  const box = el("div", { class: "box" });
  const name = textIn(s.name ?? "", { maxlength: 80 });
  name.addEventListener("change", () => { s.name = name.value.trim() || undefined; setDirty(); });
  const len = input(+lineLength(draft.axis, s.line).toFixed(2));
  len.addEventListener("change", () => {
    const Lnew = numIn(len.value); if (!(Lnew > 0)) return;
    editLine(s, (P) => { const c = center(P), Lold = cumLength(P).at(-1); return P.map((q) => [c[0] + (q[0] - c[0]) * Lnew / Lold, c[1] + (q[1] - c[1]) * Lnew / Lold]); });
    if (s.pts) flash("info", "La línea cambió: la geometría cortada ya no corresponde; vuelva a cortarla.");
    renderAll();
  });
  const rot = input(5);
  const rotate = (sign) => { const a = sign * (numIn(rot.value) || 0) * Math.PI / 180; editLine(s, (P) => { const c = center(P); return P.map((q) => [c[0] + (q[0] - c[0]) * Math.cos(a) - (q[1] - c[1]) * Math.sin(a), c[1] + (q[0] - c[0]) * Math.sin(a) + (q[1] - c[1]) * Math.cos(a)]); }); renderAll(); };
  box.append(el("b", {}, `Sección ${s.id}`), el("span", { class: "muted small" }, ` · estación ${fmtSt(s.station)}`),
    el("div", { class: "grid2" }, field("nombre", name), field("largo de la línea (m)", len)),
    el("div", { class: "row small" }, "girar ", el("span", { style: "width:60px;display:inline-block" }, rot), "°", btn("↺", () => rotate(1), "small secondary"), btn("↻", () => rotate(-1), "small secondary"),
      btn("Eliminar sección", () => { if (!confirm(`¿Eliminar la sección ${s.id}?`)) return; draft.sections = draft.sections.filter((x) => x !== s); selId = null; setDirty(); renderAll(); }, "small secondary")));
  // provenance
  const pv = s.provenance ?? {};
  const prov = !s.pts ? "sin geometría" : s.source === "dem" || s.source === "project_dem" ? `${pv.dem ?? "DEM"}, celda ${pv.cell_m ?? "?"} m, corrida ${pv.runId ?? "?"}${pv.layoutOnly ? " · solo trazado" : ""}`
    : s.source === "survey" ? `${pv.file ?? "?"} (${pv.crs ?? "?"}), ${pv.points ?? "?"} puntos a ≤ ${pv.buffer_m ?? "?"} m, hueco máx. ${pv.max_gap_m ?? "?"} m, corrida ${pv.runId ?? "?"}`
      : s.source === "terrain" ? `${pv.cad ?? "plano"} (capas ${(pv.layers ?? []).join(", ")}, ${pv.method === "tin" ? "TIN" : "curvas"}, ${pv.crs ?? "?"}, dx ${pv.offset?.dx ?? 0} dy ${pv.offset?.dy ?? 0} dz ${pv.offset?.dz ?? 0} m), base ${pv.base ?? "—"}, ${Math.round((pv.cad_share ?? 0) * 100)} % del plano, superficie ${pv.terrainRunId ?? "?"}, corrida ${pv.runId ?? "?"}`
      : s.source === "hecras" ? `${pv.file ?? "modelo"} RS ${pv.rs ?? "?"} (${pv.placed === "cut_line" ? "línea de corte GIS" : "ubicada por estación"})`
        : `manual${pv.editedFrom ? `, editada desde ${SRC_LABEL[pv.editedFrom.source] ?? pv.editedFrom.source}${pv.editedFrom.runId ? ` (${pv.editedFrom.runId})` : ""}` : ""}`;
  box.append(el("div", { class: "small" }, el("span", { class: `src ${s.pts ? s.source : "none"}` }, s.pts ? SRC_LABEL[s.source] ?? s.source : "sin geometría"), " ", prov));
  if (pv.stale) box.append(el("div", { class: "flag" }, el("b", {}, "línea movida"), "La línea se movió después de cortar la geometría: vuelva a cortarla."));
  if (s.lineFrom) box.append(el("div", { class: "small muted" }, `Línea importada de ${s.lineFrom.file} (capa ${s.lineFrom.layer}, elemento ${s.lineFrom.feature})`));
  if (s.pts) {
    const bl = input(s.banks?.[0]), br = input(s.banks?.[1]);
    const setB = () => { const a = numIn(bl.value), b = numIn(br.value); if (a == null && b == null) delete s.banks; else if (a != null && b != null && a < b) s.banks = [a, b]; else { flash("err", "Bancos: izquierdo < derecho."); return; } setDirty(); renderAll(); };
    bl.addEventListener("change", setB); br.addEventListener("change", setB);
    box.append(el("div", { class: "grid2" }, field("banco izq. s (m)", bl), field("banco der. s (m)", br)),
      el("div", { class: "row" }, btn("Fijar banco izq. en el gráfico", () => { bankPick = "left"; renderXS(); }, `small ${bankPick === "left" ? "on" : "secondary"}`), btn("Fijar banco der.", () => { bankPick = "right"; renderXS(); }, `small ${bankPick === "right" ? "on" : "secondary"}`)));
    const n = s.n;
    const nl = input(n && typeof n === "object" && !Array.isArray(n) ? n.left : null), nc = input(typeof n === "number" ? n : n?.channel), nr = input(n && typeof n === "object" && !Array.isArray(n) ? n.right : null);
    const setN = () => { const a = numIn(nl.value), c = numIn(nc.value), b = numIn(nr.value); if (c == null) delete s.n; else s.n = a == null && b == null ? c : { left: a ?? c, channel: c, right: b ?? c }; setDirty(); renderXS(); };
    for (const i of [nl, nc, nr]) i.addEventListener("change", setN);
    box.append(el("div", { class: "small muted" }, "n de la sección (vacío: el del tramo)"), el("div", { class: "grid3" }, field("izq.", nl), field("cauce", nc), field("der.", nr)));
    const ie = s.ineffective ?? {};
    const ils = input(ie.left?.s), ile = input(ie.left?.elev), irs = input(ie.right?.s), ire = input(ie.right?.elev);
    const setI = () => {
      const o = {};
      if (numIn(ils.value) != null && numIn(ile.value) != null) o.left = { s: numIn(ils.value), elev: numIn(ile.value) };
      if (numIn(irs.value) != null && numIn(ire.value) != null) o.right = { s: numIn(irs.value), elev: numIn(ire.value) };
      if (o.left || o.right) s.ineffective = o; else delete s.ineffective;
      setDirty(); renderXS();
    };
    for (const i of [ils, ile, irs, ire]) i.addEventListener("change", setI);
    box.append(el("div", { class: "small muted" }, "Áreas inefectivas: a la izquierda de s / a la derecha de s, bajo la cota"), el("div", { class: "grid2" }, field("izq. hasta s", ils), field("izq. cota", ile), field("der. desde s", irs), field("der. cota", ire)));
  }
  box.append(el("div", { class: "row" }, btn(editPts ? "Cerrar tabla de puntos" : s.pts ? "Editar puntos" : "Ingresar puntos a mano", () => { editPts = !editPts; renderAll(); }, "small secondary")));
  if (editPts) box.append(pointsTable(s));
  return box;
}

function pointsTable(s) {
  const rows = clone(s.pts ?? [{ s: 0, z: 0 }, { s: 10, z: -1 }, { s: 20, z: 0 }]);
  const wrap = el("div", {});
  const draw = () => {
    const t = el("table", { class: "list pts" }, el("tr", {}, el("th", {}, "s (m)"), el("th", {}, "z (m)"), el("th", {}, "")));
    rows.forEach((r, i) => {
      const a = input(r.s), b = input(r.z);
      a.addEventListener("change", () => { r.s = numIn(a.value); }); b.addEventListener("change", () => { r.z = numIn(b.value); });
      t.append(el("tr", {}, el("td", {}, a), el("td", {}, b), el("td", {}, btn("×", () => { rows.splice(i, 1); draw(); }, "small secondary"))));
    });
    wrap.replaceChildren(t, el("div", { class: "row" }, btn("+ punto", () => { const l = rows[rows.length - 1]; rows.push({ s: (l?.s ?? 0) + 5, z: l?.z ?? 0 }); draw(); }, "small secondary"),
      btn("Aplicar puntos", () => {
        const ok = rows.every((r) => Number.isFinite(r.s) && Number.isFinite(r.z));
        if (!ok || rows.length < 3) { flash("err", "Al menos 3 puntos con s y z numéricos."); return; }
        const sorted = [...rows].sort((p, q) => p.s - q.s);
        s.pts = sorted.map((p) => ({ s: +p.s, z: +p.z }));
        s.source = "manual";
        editPts = false; setDirty(); renderAll();
        flash("info", "Puntos aplicados al borrador como geometría manual; guarde el tramo para escribirlos en el caso.");
      }, "small")));
  };
  draw();
  return wrap;
}

// ------------------------------------------------------------------ structure panel
function renderStructPanel() {
  const P = $("modeStruct");
  P.replaceChildren();
  if (!R) { P.append(el("div", { class: "muted small" }, "Cargando…")); return; }
  const kb = (k, t) => btn(t, () => { structKind = k; runSel = null; loadReach({ keepDraft: true }); }, `small ${structKind === k ? "on" : "secondary"}`);
  P.append(el("div", { class: "row" }, kb("bridge", "Puente"), kb("culvert", "Alcantarilla")));
  if (R.case.structure?.type && R.case.structure.type !== structKind) P.append(el("div", { class: "flag" }, el("b", {}, "tipo de obra"), `El caso es de tipo «${R.case.structure.type}». Guardar esta estructura lo cambia a «${structKind}».`));
  if (!R.reach?.sections?.length) P.append(el("div", { class: "msg info" }, "Primero arme el tramo (modo Tramo): eje, secciones y su geometría."));
  // flows
  const fl = R.flows;
  const fbox = el("div", { class: "box small" }, el("b", {}, "Caudales"));
  if (fl.T?.error) fbox.append(el("div", { class: "muted" }, fl.T.error));
  else if (fl.T) fbox.append(el("div", {}, `T de diseño ${fl.T.T_design} años${fl.T.T_verification ? ` · verificación ${fl.T.T_verification} años` : ""} (Tabla 3.702.2.B)`));
  if (fl.adopted?.runId && !fl.adopted.error) fbox.append(el("div", {}, `Del caudal adoptado (corrida ${fl.adopted.runId}): Q diseño ${nf(fl.adopted.design, 2)} m³/s${fl.adopted.verification != null ? ` · Q verificación ${nf(fl.adopted.verification, 2)} m³/s` : ""}. Los Q manuales se ignoran.`));
  else fbox.append(el("div", { class: "muted" }, fl.adopted?.error ? `Caudal adoptado no legible: ${fl.adopted.error}` : "Sin caudal adoptado (adopted.design_flow): use Q manual (queda la alerta flows_manual)."));
  P.append(fbox);
  P.append(structKind === "bridge" ? bridgeForm() : culvertForm());
  P.append(runsBox());
}

const kv = (k) => document.querySelector(`#modeStruct [data-k="${k}"]`);
const kvNum = (k) => { const e = kv(k); return e ? numIn(e.value) : null; };
const kvStr = (k) => { const e = kv(k); return e ? e.value : null; };

function bridgeForm() {
  const b = R.bridge ?? {};
  const secOpts = (draft?.sections ?? []).map((s) => [s.id, `${s.id} · ${fmtSt(s.station)}${s.pts ? "" : " (sin geometría)"}`]);
  const box = el("div", {});
  const ii = (k, v) => input(v, { "data-k": k });
  box.append(el("h2", {}, "Puente"),
    field("sección del puente", select([["", "—"], ...secOpts], b.fromReach?.bridgeSection, { "data-k": "bridgeSection" })),
    el("div", { class: "grid3" }, field("bajo viga (m)", ii("lowChord_m", b.lowChord_m)), field("rasante (m)", ii("deckTop_m", b.deckTop_m)), field("largo tablero (m)", ii("deckLength_m", b.deckLength_m))));
  if (Array.isArray(b.deck)) box.append(el("div", { class: "small muted" }, `El caso trae un perfil de tablero (deck, ${b.deck.length} puntos, de HEC-RAS); si escribe bajo viga o rasante, lo reemplazan.`));
  // piers
  const piers = clone(b.piers ?? []);
  const pw = el("div", {});
  const shapes = R.options.pierShapes;
  const drawP = () => {
    const t = el("table", { class: "list pts" }, el("tr", {}, el("th", {}, "s (m)"), el("th", {}, "ancho"), el("th", {}, "largo"), el("th", {}, "forma"), el("th", {}, "")));
    piers.forEach((p, i) => {
      const a = input(p.s), w = input(p.width_m), l = input(p.length_m), sh = select(shapes, p.shape ?? "circular");
      a.addEventListener("change", () => { p.s = numIn(a.value); }); w.addEventListener("change", () => { p.width_m = numIn(w.value); });
      l.addEventListener("change", () => { p.length_m = numIn(l.value) ?? undefined; }); sh.addEventListener("change", () => { p.shape = sh.value; });
      t.append(el("tr", {}, el("td", {}, a), el("td", {}, w), el("td", {}, l), el("td", {}, sh), el("td", {}, btn("×", () => { piers.splice(i, 1); drawP(); }, "small secondary"))));
    });
    pw.replaceChildren(t, btn("+ pila", () => { piers.push({ s: 0, width_m: 1, shape: "circular" }); drawP(); }, "small secondary"));
  };
  drawP();
  box.append(el("h2", {}, "Pilas"), pw);
  const ab = (side) => (b.abutments ?? []).find((a) => a.side === side) ?? {};
  const types = [["", "sin estribo"], ...R.options.abutmentTypes.map((t) => [t, t])];
  box.append(el("h2", {}, "Estribos"), el("div", { class: "grid2" },
    field("izquierdo: tipo", select(types, ab("left").type ?? (ab("left").length_m ? "pared_vertical" : ""), { "data-k": "abL_type" })), field("izq.: largo (m)", ii("abL_len", ab("left").length_m)),
    field("derecho: tipo", select(types, ab("right").type ?? (ab("right").length_m ? "pared_vertical" : ""), { "data-k": "abR_type" })), field("der.: largo (m)", ii("abR_len", ab("right").length_m))));
  box.append(el("h2", {}, "Lecho y borde aguas abajo"), el("div", { class: "grid2" }, field("D50 (mm)", ii("D50_mm", b.bed?.D50_mm)), field("D84 (mm)", ii("D84_mm", b.bed?.D84_mm))),
    el("div", { class: "grid2" }, field("borde aguas abajo", select([["auto", "altura normal, pendiente del lecho"], ["slope", "altura normal con pendiente"], ["wse", "cota del agua dada"]], b.downstream?.wse_m != null ? "wse" : b.downstream?.slope != null ? "slope" : "auto", { "data-k": "dsKind" })),
      field("pendiente (m/m) o cota (m)", ii("dsVal", b.downstream?.wse_m ?? b.downstream?.slope))),
    el("div", { class: "grid2" }, field("Q diseño manual (m³/s)", ii("Qd", b.Q?.design)), field("Q verificación manual", ii("Qv", b.Q?.verification))));
  box.append(el("div", { class: "row" }, btn("Guardar puente en el caso", async () => {
    const abuts = [["left", "abL"], ["right", "abR"]].map(([side, k]) => ({ side, type: kvStr(`${k}_type`), length_m: kvNum(`${k}_len`) })).filter((a) => a.type && a.length_m > 0);
    const ds = kvStr("dsKind"), dv = kvNum("dsVal");
    const Qd = kvNum("Qd"), Qv = kvNum("Qv");
    const data = {
      bridgeSection: kvStr("bridgeSection"), lowChord_m: kvNum("lowChord_m"), deckTop_m: kvNum("deckTop_m"), deckLength_m: kvNum("deckLength_m"),
      piers: piers.length ? piers.map((p) => ({ s: p.s, width_m: p.width_m, ...(p.length_m ? { length_m: p.length_m } : {}), shape: p.shape ?? "circular" })) : null,
      abutments: abuts.length ? abuts : null,
      bed: kvNum("D50_mm") != null ? { D50_mm: kvNum("D50_mm"), ...(kvNum("D84_mm") != null ? { D84_mm: kvNum("D84_mm") } : {}) } : null,
      downstream: ds === "wse" && dv != null ? { wse_m: dv } : ds === "slope" && dv != null ? { slope: dv } : null,
      Q: Qd != null ? { design: Qd, ...(Qv != null ? { verification: Qv } : {}) } : null,
    };
    await saveStructure("bridge", data);
  }), btn("Correr eje (bridge)", () => runOp("bridge"), "secondary")));
  return box;
}

function culvertForm() {
  const c = R.culvert ?? {};
  const ii = (k, v) => input(v, { "data-k": k });
  const secOpts = [["", "salida libre / dada"], ...(draft?.sections ?? []).map((s) => [s.id, `${s.id} · ${fmtSt(s.station)}`])];
  const box = el("div", {});
  box.append(el("h2", {}, "Alcantarilla"),
    el("div", { class: "grid2" }, field("estación de la entrada (m)", ii("station", c.fromReach?.station)), el("div", {}, btn("Tomar del mapa", () => { tool = "culvert"; flash("info", "Haga clic sobre el eje en la entrada de la alcantarilla."); }, "small secondary"))),
    el("div", { class: "grid3" }, field("forma", select([["box", "cajón"], ["circular", "circular"]], c.shape ?? "box", { "data-k": "shape" })),
      field("código de entrada", select(R.options.inletCodes.map((x) => [x.code, `${x.code} · ${x.label}`]), c.code ?? 7, { "data-k": "code" })),
      field("conductos", ii("barrels", c.barrels ?? 1))),
    el("div", { class: "grid3" }, field("D o alto (m)", ii("D_m", c.D_m)), field("ancho B (m)", ii("B_m", c.B_m)), field("largo (m)", ii("length_m", c.length_m))),
    el("div", { class: "grid3" }, field("pendiente (m/m)", ii("slope", c.slope)), field("material", select(R.options.materials, c.material ?? "concrete", { "data-k": "material" })),
      field("entrada (Ke)", select(R.options.entrances, c.entrance ?? "box_wings_30_75_square", { "data-k": "entrance" }))),
    el("div", { class: "grid3" }, field("SAP sobre radier (m)", ii("sapAboveInvert_m", c.sapAboveInvert_m)), field("terraplén (m)", ii("embankment_m", c.embankment_m)),
      field("clase", select([["small", "menor (≤ 1,75 m²)"], ["large", "mayor"]], R.culvertClass ?? "small", { "data-k": "culvertClass" }))),
    el("div", { class: "grid2" }, field("terreno a la salida", select([["", "—"], ...R.options.soils], c.soil ?? "", { "data-k": "soil" })), field("cauce", select([["natural", "natural"], ["canal", "canal"]], c.stream ?? "natural", { "data-k": "stream" }))),
    el("div", { class: "grid2" }, field("sección de salida (nivel normal)", select(secOpts, c.fromReach?.tailwaterSection ?? "", { "data-k": "tailwaterSection" })), field("pendiente de salida (vacío: la del lecho)", ii("tailwaterSlope", c.fromReach?.tailwaterSlope))),
    el("div", { class: "grid2" }, field("Q diseño manual (m³/s)", ii("Qd", c.Q?.design)), field("Q verificación manual", ii("Qv", c.Q?.verification))),
    el("div", { class: "row" }, btn("Guardar alcantarilla en el caso", async () => {
      const shape = kvStr("shape"), Qd = kvNum("Qd"), Qv = kvNum("Qv");
      const data = {
        station: kvNum("station"), shape, code: Number(kvStr("code")), barrels: kvNum("barrels") ?? 1, D_m: kvNum("D_m"), B_m: shape === "box" ? kvNum("B_m") : null,
        length_m: kvNum("length_m"), slope: kvNum("slope"), material: kvStr("material"), entrance: kvStr("entrance"), sapAboveInvert_m: kvNum("sapAboveInvert_m"),
        embankment_m: kvNum("embankment_m"), soil: kvStr("soil") || null, stream: kvStr("stream"), culvertClass: kvStr("culvertClass"),
        tailwaterSection: kvStr("tailwaterSection") || null, tailwaterSlope: kvNum("tailwaterSlope"),
        Q: Qd != null ? { design: Qd, ...(Qv != null ? { verification: Qv } : {}) } : null,
      };
      await saveStructure("culvert", data);
    }), btn("Correr (culvert)", () => runOp("culvert"), "secondary")));
  return box;
}

async function saveStructure(kind, data) {
  if (dirty && !(await saveReach())) return;
  const j = await post("/api/structure", { kind, data });
  if (!j.ok) { flash("err", `No se guardó: ${j.error}`); return; }
  flash(j.pending?.length ? "info" : "ok", `${kind === "bridge" ? "Puente" : "Alcantarilla"} guardado en el caso.${j.structureChanged ? ` El tipo de obra quedó «${j.structureChanged}».` : ""}${j.pending?.length ? ` Falta para correr: ${j.pending.join("; ")}` : ""}`);
  await loadReach({ keepDraft: true });
}

async function runOp(op) {
  if (dirty && !(await saveReach())) return;
  busy(true, op === "bridge" ? "Calculando el eje hidráulico del puente…" : "Calculando la alcantarilla…");
  try {
    const j = await post("/api/run", { op });
    if (!j.ok) { flash("err", `La corrida falló${j.runId ? ` (${j.runId}, registrada)` : ""}: ${j.error}`); await loadReach({ keepDraft: true }); return; }
    flash(j.compliant ? "ok" : "info", `Corrida ${j.runId}: ${j.compliant ? "cumple" : "NO cumple"} las verificaciones. Revise las alertas antes de adoptarla.`);
    runSel = j.runId;
    await loadReach({ keepDraft: true });
  } finally { busy(false); }
}

function runsBox() {
  const box = el("div", {});
  const runs = R.runs.filter((r) => r.op === structKind);
  box.append(el("h2", {}, "Corridas"));
  if (!runs.length) { box.append(el("div", { class: "muted small" }, "Sin corridas todavía.")); return box; }
  const s = select(runs.map((r) => [r.runId, `${r.startedAt?.replace("T", " ").slice(0, 19)} · ${r.status === "ok" ? (r.compliant ? "cumple" : "no cumple") : "falló"}${r.adopted ? " · ADOPTADA" : ""}`]), runSel);
  s.addEventListener("change", async () => { runSel = s.value; await loadRun(); renderAll(); });
  box.append(s);
  const d = runDetail;
  if (!d) return box;
  if (d.status !== "ok") { box.append(el("div", { class: "msg err" }, d.error ?? "falló")); return box; }
  const res = d.result;
  box.append(el("div", { class: "small" }, el("span", { class: `badge ${res.compliant ? "ok" : "failed"}` }, res.compliant ? "cumple" : "no cumple"), " ", el("span", { class: "muted" }, `${d.runId}${d.intact ? "" : " · ¡hashes no coinciden!"}`)));
  const t = el("table", {});
  for (const c of res.checks ?? []) t.append(el("tr", {}, el("td", {}, `${c.ok ? "✓" : "✗"} ${c.label}`), el("td", { class: "v" }, `${nf(c.value, 2)} ${c.unit} ${({ "<=": "≤", ">=": "≥", ">": ">" })[c.cmp] ?? "≤"} ${nf(c.limit, 2)}`)));
  box.append(t);
  if (structKind === "bridge") {
    const cs = res.cases ?? [];
    const pt = el("table", { class: "list" }, el("tr", {}, el("th", {}, "sección"), el("th", {}, "estación"), el("th", {}, "lecho"), ...cs.map((c) => el("th", {}, `WSE ${c.kind === "design" ? "dis." : "ver."} T=${c.T}`))));
    (cs[0]?.profile ?? []).forEach((p, i) => pt.append(el("tr", {}, el("td", {}, p.name ?? ""), el("td", {}, fmtSt(p.station)), el("td", {}, nf(p.bed, 2)), ...cs.map((c) => el("td", {}, nf(c.profile[i]?.wse, 2))))));
    box.append(el("div", { class: "small muted" }, "Nivel por sección (m)"), pt, floodBox());
  } else {
    const t2 = el("table", {});
    for (const c of res.cases ?? []) t2.append(el("tr", {}, el("td", {}, `${c.kind === "design" ? "Diseño" : "Verificación"} T=${c.T}: Q ${nf(c.Q, 2)} m³/s`), el("td", { class: "v" }, `He ${nf(c.He, 2)} m (${c.control === "inlet" ? "entrada" : "salida"})${Number.isFinite(c.hwElev) ? ` · HW ${nf(c.hwElev, 2)} m` : ""}`)));
    box.append(t2);
  }
  for (const f of res.flags ?? []) box.append(el("div", { class: "flag" }, el("b", {}, f.code), f.message));
  const ad = R.adopted?.[structKind];
  box.append(el("div", { class: "small" }, ad ? `Adoptada en el caso: ${ad.runId}` : "Sin corrida adoptada."));
  const just = el("textarea", { placeholder: "Justificación (obligatoria): p. ej. secciones de levantamiento; revancha cumple; alertas revisadas" });
  box.append(just, btn("Adoptar esta corrida", async () => {
    const j = await post("/api/adopt", { runId: d.runId, justification: just.value });
    if (!j.ok) { flash("err", `No se adoptó: ${j.error}`); return; }
    flash("ok", `Corrida ${j.adopted.runId} adoptada en adopted.${j.op}.`);
    await loadReach({ keepDraft: true });
  }));
  return box;
}

// ------------------------------------------------------------------ import (KMZ/KML/shape, survey, HEC-RAS)
function renderImport() {
  const B = $("importBody");
  B.replaceChildren();
  const files = el("input", { type: "file", multiple: "", accept: ".kml,.kmz,.zip,.shp,.dbf,.prj,.shx,.cpg,.csv,.txt,.xlsx,.g01,.g02,.g03,.g04,.g05,.g06,.g07,.g08,.g09,.f01,.f02,.f03,.f04,.f05,.f06,.f07,.f08,.f09" });
  const crs = textIn("", { placeholder: "EPSG:32719, UTM 19S o lonlat (si el archivo no lo trae)" });
  B.append(el("div", { class: "small muted" }, "KML/KMZ, shapefile (.shp + .dbf + .prj, o un .zip), tabla de puntos (CSV/XLSX: x, y, z o lon, lat, z) o geometría HEC-RAS (.gNN, con su .fNN). El archivo queda en .nxh/inputs del caso, con su huella."),
    files, field("sistema de coordenadas", crs),
    btn("Subir y ver", async () => {
      if (!files.files.length) return;
      busy(true, "Leyendo el archivo…");
      try {
        const list = [];
        for (const f of files.files) list.push({ name: f.name, base64: await b64(f) });
        const j = await post("/api/upload", { files: list, ...(crs.value.trim() ? { crs: crs.value.trim() } : {}) });
        if (!j.ok) { flash("err", `No se subió: ${j.error}`); return; }
        upload = { ...j, crs: crs.value.trim() || null };
        if (j.error) flash("err", `${j.file}: ${j.error}`);
        await loadReach({ keepDraft: true });
        drawGis();
      } finally { busy(false); }
    }, "small"));
  if (upload) B.append(importChoices());
}

function drawGis() {
  layers.gis.clearLayers();
  const b = L.latLngBounds([]);
  for (const l of upload?.gis?.layers ?? []) for (const f of l.features) {
    const tip = `${l.name} · ${f.type} ${f.index}${f.name ? ` · ${f.name}` : ""}`;
    if (f.type === "Point") { L.circleMarker([f.coords[1], f.coords[0]], { radius: 3, color: "#ff2d55", weight: 1, fillOpacity: 0.9, renderer: X.canvas }).bindTooltip(tip).addTo(layers.gis); b.extend([f.coords[1], f.coords[0]]); }
    else { const ll = f.coords.map((c) => [c[1], c[0]]); (f.type === "Polygon" ? L.polygon(ll, { color: "#ff2d55", weight: 2, fillOpacity: 0.05 }) : L.polyline(ll, { color: "#ff2d55", weight: 3, dashArray: "8 4" })).bindTooltip(tip).addTo(layers.gis); ll.forEach((p) => b.extend(p)); }
  }
  for (const p of upload?.table?.sample ?? []) { L.circleMarker([p[1], p[0]], { radius: 2, color: "#34c759", weight: 1, fillOpacity: 0.9, renderer: X.canvas }).bindTooltip(`z ${nf(p[2], 2)}`).addTo(layers.gis); b.extend([p[1], p[0]]); }
  if (b.isValid()) map.fitBounds(b.pad(0.2));
}

function importChoices() {
  const u = upload;
  const box = el("div", { class: "box" }, el("div", { class: "small" }, el("b", {}, u.file), ` · sha256 ${u.sha256.slice(0, 12)}…`));
  const ids = () => (draft?.sections ?? []).map((s) => s.id);
  const surveyCut = (extra) => {
    const buf = input(5);
    return el("div", {}, el("div", { class: "grid2" }, field("buffer (m)", buf), el("div", {}, btn("Cortar las secciones con estos puntos", async () => {
      if (!draft?.sections?.length) { flash("err", "Primero coloque las secciones del tramo."); return; }
      if (dirty && !(await saveReach())) return;
      await cutProfiles({ source: "survey", sections: ids(), survey: { file: u.file, buffer_m: numIn(buf.value) ?? 5, ...(u.crs ? { crs: u.crs } : {}), ...extra() } });
    }, "small"))));
  };
  if (u.kind === "table") {
    const t = u.table ?? {};
    if (t.error) box.append(el("div", { class: "msg err" }, t.error));
    else { box.append(el("div", { class: "small" }, `${t.points} puntos (${t.crs}) · ${t.read?.format}${t.skipped ? ` · ${t.skipped} filas sin x, y, z` : ""}`)); for (const w of t.warnings ?? []) box.append(el("div", { class: "flag" }, w)); box.append(surveyCut(() => ({}))); }
  } else if (u.kind === "hecras") {
    const flows = (R?.uploads ?? []).filter((x) => /\.f\d\d$/i.test(x.name));
    const fsel = select([["", "sin flujo"], ...flows.map((x) => [x.file, x.file])], flows.find((x) => x.dir === u.file.split("/")[2])?.file ?? "");
    const rs = textIn("", { placeholder: "RS del puente (vacío: el primero)" });
    box.append(el("div", { class: "small muted" }, "Si el modelo trae líneas de corte GIS se ubican con el sistema de coordenadas indicado arriba; si no, sobre el eje dibujado por su estación."),
      field("flujo permanente", fsel), field("puente", rs),
      btn("Importar el modelo al tramo", async () => {
        const j = await post("/api/hecras", { file: u.file, ...(fsel.value ? { flow: fsel.value } : {}), ...(u.crs ? { crs: u.crs } : {}), ...(rs.value.trim() ? { bridge: rs.value.trim() } : {}) });
        if (!j.ok) { flash("err", j.error); return; }
        flash("ok", `Modelo importado: sección del puente ${j.bridgeSection}.${j.notes?.length ? " Notas: " + j.notes.join("; ") : ""}${j.todo?.length ? " Falta: " + j.todo.join("; ") : ""}`);
        await loadReach({ fit: true });
      }, "small"));
  } else if (u.kind === "gis") {
    for (const w of u.gis.warnings ?? []) box.append(el("div", { class: "flag" }, w));
    for (const l of u.gis.layers) {
      const pts = l.features.filter((f) => f.type === "Point"), lines = l.features.filter((f) => f.type === "LineString"), polys = l.features.filter((f) => f.type === "Polygon");
      const lb = el("div", { class: "box small" }, el("b", {}, l.name), ` · ${l.crs} · ${pts.length} puntos, ${lines.length} líneas, ${polys.length} polígonos`);
      const featOpts = (fs) => fs.map((f) => [f.index, `${f.index}${f.name ? ` · ${f.name}` : ""}`]);
      const apply = (use, extra = {}) => post("/api/gis/apply", { file: u.file, layer: l.name, use, ...(u.crs ? { crs: u.crs } : {}), ...extra });
      if (lines.length) {
        const fsel = select(featOpts(lines)), rev = el("input", { type: "checkbox" });
        lb.append(el("div", { class: "row" }, "Eje:", el("span", { style: "width:120px" }, fsel), el("label", {}, rev, " invertir"), btn("Usar como eje", async () => {
          const j = await apply("axis", { features: [Number(fsel.value)], reverse: rev.checked });
          if (!j.ok) { flash("err", j.error); return; } flash("ok", "Eje del tramo importado al caso."); await loadReach({ fit: true });
        }, "small secondary")),
        el("div", { class: "row" }, btn(`Usar las ${lines.length} líneas como secciones`, async () => {
          const j = await apply("sections", { features: lines.map((f) => f.index) });
          if (!j.ok) { flash("err", j.error); return; } flash("ok", `Secciones importadas: ${j.added.join(", ")}.`); await loadReach();
        }, "small secondary")));
      }
      if (pts.length) {
        const keys = [...new Set(pts.flatMap((f) => Object.keys(f.props ?? {})))];
        const hasZ = pts.some((f) => f.coords.length > 2);
        const zsel = select([...(hasZ ? [["", "z de la coordenada"]] : []), ...keys.map((k) => [k, `campo ${k}`])], hasZ ? "" : keys.find((k) => /cota|elev|^z$|alt/i.test(k)) ?? "");
        lb.append(el("div", { class: "row" }, "Cota:", el("span", { style: "width:150px" }, zsel)), surveyCut(() => ({ layer: l.name, ...(zsel.value ? { zField: zsel.value } : {}) })));
        const psel = select(featOpts(pts));
        lb.append(el("div", { class: "row" }, "Exutorio:", el("span", { style: "width:120px" }, psel), btn("Fijar exutorio (a ≤ 60 m de un cauce del DEM)", async () => {
          const st = X.state();
          if (!st?.selected) { flash("err", "No hay corrida de cuenca con red del DEM para fijar el exutorio."); return; }
          busy(true, "Fijando el exutorio y recalculando la cuenca…");
          try {
            const j = await apply("outlet", { features: [Number(psel.value)], run: st.selected });
            if (!j.ok) { flash("err", `No se fijó: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); return; }
            flash("ok", `Cuenca recalculada con el exutorio importado (${j.runId}).`); X.reloadBasin();
          } finally { busy(false); }
        }, "small secondary")));
      }
      if (polys.length) {
        const gsel = select(featOpts(polys));
        lb.append(el("div", { class: "row" }, "Cuenca:", el("span", { style: "width:120px" }, gsel), btn("Usar como cuenca (boundary) y recalcular", async () => {
          busy(true, "Calculando la cuenca con el polígono importado…");
          try {
            const j = await apply("boundary", { features: [Number(gsel.value)] });
            if (!j.ok) { flash("err", `No se usó: ${j.error}${j.restored ? " (el caso quedó como estaba)" : ""}`); return; }
            flash("ok", `Cuenca con el polígono importado (${j.runId}).`); X.reloadBasin();
          } finally { busy(false); }
        }, "small secondary")));
      }
      box.append(lb);
    }
  }
  return box;
}

// ------------------------------------------------------------------ render
function renderAll() {
  if (mode === "reach") renderReachPanel();
  if (mode === "struct") renderStructPanel();
  renderImport();
  drawReach();
  drawFlood();
  if (mode !== "basin") { renderXS(); renderLP(); }
  window.dispatchEvent(new CustomEvent("nxh:reach"));
}

renderImport();
loadReach().catch(() => {});
// shared with the terrain mode (terrain.js)
window.nxhReach = { selected: () => selId, mode: () => mode, sections: () => draft?.sections ?? [], reload: (o) => loadReach(o ?? {}), saveIfDirty: async () => !dirty || saveReach(), fit: () => fitReach() };
map.on("zoomend", () => { if (draft?.axis) drawReach(); });
let resizeT = null;
window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (mode !== "basin") { renderXS(); renderLP(); } }, 150); });
