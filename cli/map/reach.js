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
const EXTRA_COLORS = ["#00838f", "#ef6c00", "#2e7d32", "#ad1457", "#5d4037", "#455a64"];
/** Every flow profile of a bridge run: design, verification and the informative ones (result.profiles). */
const allCases = (res) => [...(res?.cases ?? []), ...(res?.profiles ?? [])];
const colorOf = (c, list) => CASE_COLORS[c.kind] ?? EXTRA_COLORS[Math.max(0, list.filter((x) => x.kind === "extra").indexOf(c)) % EXTRA_COLORS.length];
const dashOf = (c) => (c.kind === "design" ? "" : c.kind === "verification" ? "6 3" : "3 2");
const caseName = (c) => (c.kind === "extra" ? c.name : `${c.kind === "design" ? "diseño" : "verificación"}${c.T != null ? ` T=${c.T}` : ""}`);

let mode = "basin";
let R = null;          // GET /api/reach
let draft = null;      // { axis, sections, n }
let dirty = false;
let selId = null;
let tool = "none";     // "axis" | "addsec" | "culvert" | "none"
let bankPick = null;   // "left" | "right" while picking a bank on the chart
let runSel = null, runDetail = null;
let floodData = null;  // GET /api/flood of the selected run: { ok, cases, method, notes } or { ok: false, error }
let floodShow = "auto"; // "auto" (the design flow) | "none" | index of the flow case
let upload = null;     // last /api/upload response
let structKind = null;
let view = "basin";    // toolbar: basin | terrain | geom | flow | plan | results
let geomTab = "reach"; // inside Geometría: reach | xs | struct
let dockTab = "profile"; // output dock: profile | summary | detail | notes
let detCase = 0;       // flow case of the detail table and of the critical level on the section plot
let ptsDraft = null;   // { id, rows, touched }: the station–elevation grid being edited
const fd = {};         // unsaved fields of the structure forms, by data-k (kept across view changes)
let structDirty = false;
let lastExport = null;  // POST /api/export/hecras of this session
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
function setDirty(v = true) {
  dirty = v;
  const b = $("saveReach");
  if (b) { b.disabled = !dirty; b.textContent = dirty ? "Guardar geometría en el caso *" : "Geometría guardada"; }
  status();
}
function status() {
  $("stDirty").textContent = [dirty ? "geometría sin guardar" : "", structDirty ? "obra o caudales sin guardar" : ""].filter(Boolean).join(" · ");
  $("stRun").textContent = runDetail ? `corrida ${runDetail.runId} (${runDetail.op === "bridge" ? "puente" : runDetail.op === "culvert" ? "alcantarilla" : runDetail.op})` : "";
}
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
const VIEW = {
  basin: ["Cuenca", "Cuenca aportante"], terrain: ["Terreno", "Superficie del cauce"], geom: ["Geometría", "Datos geométricos"],
  flow: ["Caudales", "Caudales permanentes y condiciones de borde"], plan: ["Plan", "Plan de cálculo"], results: ["Resultados", "Resultados"],
};
const modeOf = (v) => (v === "basin" || v === "terrain" ? v : v === "geom" ? (geomTab === "struct" ? "struct" : "reach") : "struct");

function setMode(m) {
  mode = m;
  window.nxhMode = m;
  for (const [k, id] of [["basin", "modeBasin"], ["reach", "modeReach"], ["terrain", "modeTerrain"], ["struct", "modeStruct"]]) $(id).classList.toggle("on", k === m);
  window.dispatchEvent(new CustomEvent("nxh:mode", { detail: m }));
  $("charts").classList.toggle("on", m !== "basin");
  $("main").classList.toggle("docked", m !== "basin");
  if (m === "basin") tool = "none";
  setTimeout(() => map.invalidateSize(), 0);
  if (m !== "basin" && (!R || !fitted)) { fitted = true; loadReach({ fit: true }); } else renderAll();
}

/** A toolbar view: which panel shows and, in the structure panel, which groups of it. */
function setView(v) {
  view = v;
  document.body.dataset.view = v;
  for (const b of document.querySelectorAll("#toolbar button[data-view]")) b.classList.toggle("on", b.dataset.view === v);
  $("sideTitle").textContent = VIEW[v][1];
  $("stView").textContent = VIEW[v][0];
  if (v === "results" && dockTab === "profile") dockTab = "summary";
  if (v !== "geom" && tool !== "none") tool = "none";
  setMode(modeOf(v));
}
function setGeomTab(t) { geomTab = t; if (t !== "reach") tool = "none"; setMode(modeOf("geom")); }
for (const b of document.querySelectorAll("#toolbar button[data-view]")) b.addEventListener("click", () => setView(b.dataset.view));
document.body.dataset.view = "basin";
window.addEventListener("nxh:layout", () => { if (mode !== "basin") { renderXS(); renderDock(); } });

/** The three editors of the geometric data, as HEC-RAS orders them: reach, cross section, bridge/culvert. */
const geomTabs = () => el("div", { class: "seg" }, ...[["reach", "Eje y tramo"], ["xs", "Sección transversal"], ["struct", "Puente / alcantarilla"]]
  .map(([k, t]) => el("button", { class: geomTab === k ? "on" : "", onclick: () => setGeomTab(k) }, t)));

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
const kindLabel = (c) => caseName(c);

function drawFlood() {
  layers.flood.clearLayers();
  const c = (view === "results" || view === "plan") && structKind === "bridge" ? floodCase() : null;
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
    pl.on("click", (e) => { if (mode === "basin") return; L.DomEvent.stopPropagation(e); selId = s.id; renderAll(); });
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
const chartSize = (box) => [Math.max(300, Math.floor(box.clientWidth) - 14), Math.max(180, Math.floor(box.clientHeight) - 12)];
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
  return allCases(res).map((c, k, L) => ({ kind: c.kind, T: c.T, label: caseName(c), color: colorOf(c, L), dash: dashOf(c), wse: c.profile?.find((p) => Math.abs(p.station - st) < 0.01)?.wse ?? null })).filter((c) => c.wse != null);
}

/** The profile row of a section (by station) in a flow case of the selected bridge run. */
function rowOf(st, k) {
  const res = runDetail?.result;
  if (!res || runDetail.op !== "bridge" || !Number.isFinite(st)) return null;
  return allCases(res)[k]?.profile?.find((p) => Math.abs(p.station - st) < 0.01) ?? null;
}

function renderXS() {
  const box = $("xsChart");
  box.replaceChildren();
  const s = sec(selId);
  $("xsTitle").textContent = s ? `${s.name ?? s.id} · estación ${fmtSt(s.station)}` : "";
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
    root.append(sv("line", { x1: f.x(pts[0].s), x2: f.x(pts[pts.length - 1].s), y1: f.y(c.wse), y2: f.y(c.wse), stroke: c.color, "stroke-width": 1.6, "stroke-dasharray": c.dash }));
    root.append(sv("text", { x: lx, y: f.y(c.wse) - 3, "font-size": 10, "text-anchor": k % 2 ? "start" : "end", fill: c.color }, `${c.label}: ${nf(c.wse, 2)} m`));
  });
  // critical level of the case chosen in the dock (runs that record it)
  const cr = rowOf(s.station, detCase)?.crit;
  if (Number.isFinite(cr)) root.append(sv("line", { x1: f.x(pts[0].s), x2: f.x(pts[pts.length - 1].s), y1: f.y(cr), y2: f.y(cr), stroke: "#d70015", "stroke-width": 1, "stroke-dasharray": "2 3" }),
    sv("text", { x: (f.x(pts[0].s) + f.x(pts[pts.length - 1].s)) / 2, y: f.y(cr) - 3, "font-size": 10, "text-anchor": "middle", fill: "#d70015" }, `crítico ${nf(cr, 2)} m`));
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
  if (res && runDetail.op === "bridge") for (const c of allCases(res)) {
    series.push({ kind: c.kind, T: c.T, label: caseName(c), color: colorOf(c, allCases(res)), dash: dashOf(c), wse: c.profile.map((p) => [p.station, p.wse]), energy: c.profile.map((p) => [p.station, p.energy]), bed: c.profile.map((p) => [p.station, p.bed]).filter((p) => Number.isFinite(p[1])) });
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
    root.append(sv("path", { d: path(x.energy, f.x, f.y), fill: "none", stroke: x.color, "stroke-width": 1, "stroke-dasharray": "1 3", opacity: 0.8 }));
    root.append(sv("path", { d: path(x.wse, f.x, f.y), fill: "none", stroke: x.color, "stroke-width": 2, "stroke-dasharray": x.dash }));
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
  for (const x of series) { root.append(sv("text", { x: f.m.l + 6, y: ly + 8, "font-size": 10, "text-anchor": "start", fill: x.color }, `${x.label} (— nivel, ··· energía)`)); ly += 12; }
  box.append(root);
}

// ------------------------------------------------------------------ geometric data: reach and cross sections
const gb = (title, ...kids) => el("fieldset", { class: "gb" }, el("legend", {}, title), ...kids);

function renderReachPanel() {
  const P = $("modeReach");
  P.replaceChildren();
  if (!R) { P.append(el("div", { class: "muted small" }, "Cargando el tramo…")); return; }
  P.append(geomTabs());
  if (geomTab === "xs") P.append(sectionPanel()); else P.append(reachPanel());
  P.append(el("div", { class: "row" }, el("button", { id: "saveReach", onclick: saveReach }, "Geometría guardada"), btn("Descartar cambios", () => { draft = R.reach ? clone(R.reach) : null; ptsDraft = null; setDirty(false); renderAll(); }, "secondary small")));
  setDirty(dirty);
}

function reachPanel() {
  const P = el("div", {});
  const tb = (k, label) => btn(label, () => { tool = tool === k ? "none" : k; renderAll(); }, `small ${tool === k ? "on" : "secondary"}`);
  P.append(gb("Eje del tramo",
    el("div", { class: "row" }, tb("axis", "Dibujar / editar eje"), tb("addsec", "Agregar sección"),
      btn("Invertir sentido", () => { if (draft?.axis?.length >= 2) reverseAxis(); }, "small secondary"),
      btn("Borrar eje", () => { if (!draft || !confirm("¿Borrar el eje y todas las secciones del borrador?")) return; draft = { axis: [], sections: [] }; selId = null; setDirty(); renderAll(); }, "small secondary")),
    el("div", { class: "small muted" }, tool === "axis" ? "Clic en el mapa: agrega un vértice al final (aguas abajo). Clic sobre el eje: inserta. Arrastre un vértice para moverlo; clic derecho para borrarlo."
      : tool === "addsec" ? "Clic cerca del eje: agrega una sección perpendicular en esa estación, con el ancho indicado abajo." : "El eje va de aguas arriba a aguas abajo; las estaciones crecen hacia aguas abajo."),
    el("div", { class: "small" }, draft?.axis?.length >= 2 ? `Largo ${nf(axisLength(draft.axis), 1)} m · ${draft.axis.length} vértices · ${draft.sections.length} secciones` : "Sin eje: active «Dibujar / editar eje» y haga clic en el mapa desde aguas arriba."),
    R.reach?.axisFrom ? el("div", { class: "small muted" }, `Eje importado de ${R.reach.axisFrom.file} (capa ${R.reach.axisFrom.layer}, elemento ${R.reach.axisFrom.feature})`) : null));

  const N = input(50, { id: "autoN", min: 1 }), Wd = input(120, { id: "autoW", min: 1 });
  P.append(gb("Secciones automáticas", el("div", { class: "grid3" }, field("cada (m)", N), field("ancho (m)", Wd), el("div", {}, btn("Colocar", autoPlace, "small secondary")))));

  // reach n
  const n = draft?.n;
  const nl = input(n && typeof n === "object" ? n.left : null), nc = input(typeof n === "number" ? n : n?.channel), nr = input(n && typeof n === "object" ? n.right : null);
  const setN = () => { const a = numIn(nl.value), c = numIn(nc.value), b = numIn(nr.value); if (!draft) return; draft.n = c == null ? undefined : a == null && b == null ? c : { left: a ?? c, channel: c, right: b ?? c }; setDirty(); };
  for (const i of [nl, nc, nr]) i.addEventListener("change", setN);
  P.append(gb("n de Manning del tramo", el("div", { class: "grid3" }, field("planicie izq.", nl), field("cauce", nc), field("planicie der.", nr)),
    el("div", { class: "small muted" }, "Rige en las secciones que no tienen su propio n. Con n por subsección, cada sección necesita sus riberas.")));

  // section list: one click selects, two open the cross-section editor
  const tbl = el("table", { class: "list" }, el("tr", {}, el("th", {}, "sección"), el("th", {}, "estación"), el("th", {}, "geometría"), el("th", {}, "pts")));
  for (const s of draft?.sections ?? []) {
    const src = s.pts ? s.source ?? "manual" : "none";
    tbl.append(el("tr", { class: s.id === selId ? "sel" : "", onclick: () => { selId = s.id; renderAll(); }, ondblclick: () => { selId = s.id; setGeomTab("xs"); } },
      el("td", {}, s.name ?? s.id), el("td", {}, fmtSt(s.station)), el("td", {}, el("span", { class: `src ${src}` }, s.pts ? SRC_LABEL[src] ?? src : "sin geometría"), s.provenance?.stale ? " ⚠" : ""), el("td", {}, s.pts ? String(s.pts.length) : "—")));
  }
  P.append(el("h2", {}, "Secciones transversales"), tbl,
    el("div", { class: "row" }, btn("Abrir la sección elegida", () => { if (selId) setGeomTab("xs"); else flash("info", "Elija una sección en la lista o en el mapa."); }, "small secondary")));

  // geometry from the DEM
  const selOnly = el("input", { type: "checkbox" });
  const ids = () => (selOnly.checked && selId ? [selId] : draft.sections.map((s) => s.id));
  const demName = R.watershedDem?.path ? `DEM del proyecto (${R.watershedDem.path})` : "Copernicus GLO-30 (30 m)";
  P.append(gb("Cortar la geometría de las secciones",
    el("label", { class: "small" }, selOnly, "solo la sección elegida"),
    el("div", { class: "row" }, btn("Cortar del DEM", async () => {
      if (dirty && !(await saveReach())) return;
      await cutProfiles({ source: "dem", sections: ids() });
    }, "small secondary")),
    el("div", { class: "small muted" }, "Con un plano CAD (DWG/DXF) de la batimetría: Terreno ▸ construir la superficie ▸ cortar las secciones. De un levantamiento o de un modelo HEC-RAS: Importar."),
    el("div", { class: "flag small" }, el("b", {}, "DEM de superficie"), `${demName}: no ve el cauce bajo el agua y, a 30 m, tampoco su forma. Las secciones cortadas del DEM quedan marcadas «solo trazado» y la corrida lo advierte.`)));
  return P;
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

/** Cross Section Data, as HEC-RAS lays it out: the section and its neighbours, the station–elevation
 * grid, and beside it the reach length, Manning's n, the bank stations and the ineffective areas. */
function sectionPanel() {
  const P = el("div", {});
  const list = draft?.sections ?? [];
  if (!list.length) { P.append(el("div", { class: "msg info" }, "El tramo no tiene secciones: dibújelas en «Eje y tramo» o impórtelas.")); return P; }
  let s = sec(selId);
  if (!s) { s = list[0]; selId = s.id; }
  const i = list.indexOf(s);
  const go = (k) => { const t = list[k]; if (t) { selId = t.id; renderAll(); } };
  const pick = select(list.map((x) => [x.id, `${x.name ?? x.id}  ·  ${fmtSt(x.station)}`]), s.id, { "aria-label": "Sección" });
  pick.addEventListener("change", () => { selId = pick.value; renderAll(); });
  const up = btn("▲", () => go(i - 1), "small secondary"), dn = btn("▼", () => go(i + 1), "small secondary");
  up.title = "Sección de aguas arriba"; dn.title = "Sección de aguas abajo";
  up.disabled = i <= 0; dn.disabled = i >= list.length - 1;
  P.append(el("div", { class: "xsnav" }, pick, up, dn));

  // description and provenance
  const name = textIn(s.name ?? "", { maxlength: 80 });
  name.addEventListener("change", () => { s.name = name.value.trim() || undefined; setDirty(); renderAll(); });
  const pv = s.provenance ?? {};
  const prov = !s.pts ? "sin geometría" : s.source === "dem" || s.source === "project_dem" ? `${pv.dem ?? "DEM"}, celda ${pv.cell_m ?? "?"} m, corrida ${pv.runId ?? "?"}${pv.layoutOnly ? " · solo trazado" : ""}`
    : s.source === "survey" ? `${pv.file ?? "?"} (${pv.crs ?? "?"}), ${pv.points ?? "?"} puntos a ≤ ${pv.buffer_m ?? "?"} m, hueco máx. ${pv.max_gap_m ?? "?"} m, corrida ${pv.runId ?? "?"}`
      : s.source === "terrain" ? `${pv.cad ?? "plano"} (capas ${(pv.layers ?? []).join(", ")}, ${pv.method === "tin" ? "TIN" : "curvas"}, ${pv.crs ?? "?"}, dx ${pv.offset?.dx ?? 0} dy ${pv.offset?.dy ?? 0} dz ${pv.offset?.dz ?? 0} m), base ${pv.base ?? "—"}, ${Math.round((pv.cad_share ?? 0) * 100)} % del plano, superficie ${pv.terrainRunId ?? "?"}, corrida ${pv.runId ?? "?"}`
      : s.source === "hecras" ? `${pv.file ?? "modelo"} RS ${pv.rs ?? "?"} (${pv.placed === "cut_line" ? "línea de corte GIS" : "ubicada por estación"})`
        : `manual${pv.editedFrom ? `, editada desde ${SRC_LABEL[pv.editedFrom.source] ?? pv.editedFrom.source}${pv.editedFrom.runId ? ` (${pv.editedFrom.runId})` : ""}` : ""}`;
  P.append(el("div", { class: "grid2" }, field("descripción", name), field("estación en el eje", el("div", { style: "padding:3px 0" }, fmtSt(s.station)))),
    el("div", { class: "small", style: "margin-top:4px" }, el("span", { class: `src ${s.pts ? s.source : "none"}` }, s.pts ? SRC_LABEL[s.source] ?? s.source : "sin geometría"), " ", prov));
  if (pv.stale) P.append(el("div", { class: "flag" }, el("b", {}, "línea movida"), "La línea se movió después de cortar la geometría: vuelva a cortarla."));
  if (s.lineFrom) P.append(el("div", { class: "small muted" }, `Línea importada de ${s.lineFrom.file} (capa ${s.lineFrom.layer}, elemento ${s.lineFrom.feature})`));

  const right = el("div", {});
  // reach lengths to the next section downstream (left overbank, channel, right overbank): empty = the distance along the axis
  const next = list[i + 1];
  if (next) {
    const d = +(next.station - s.station).toFixed(2), L = s.lengths ?? {};
    const li = input(L.left, { placeholder: String(L.channel ?? d) }), ci = input(L.channel, { placeholder: String(d) }), ri = input(L.right, { placeholder: String(L.channel ?? d) });
    const setL = () => {
      const o = {};
      for (const [k, e] of [["left", li], ["channel", ci], ["right", ri]]) { const v = numIn(e.value); if (v != null) { if (!(v > 0)) { flash("err", "Las distancias deben ser mayores que 0."); return; } o[k] = v; } }
      if (Object.keys(o).length) s.lengths = o; else delete s.lengths;
      setDirty(); renderAll();
    };
    for (const e of [li, ci, ri]) e.addEventListener("change", setL);
    right.append(gb("Distancias a la sección de aguas abajo (m)", el("div", { class: "grid3" }, field("planicie izq.", li), field("cauce", ci), field("planicie der.", ri)),
      el("div", { class: "small muted" }, `Vacío: la distancia por el eje (${nf(d, 2)} m). Con distancias distintas, el cálculo las pondera por el caudal de cada zona.`)));
  } else right.append(gb("Distancias a la sección de aguas abajo (m)", el("div", { class: "small muted" }, "Última sección del tramo: no tiene tramo aguas abajo.")));
  const n = s.n, rn = draft.n;
  const ph = (v) => (v != null ? { placeholder: String(v) } : {});
  const nl = input(n && typeof n === "object" && !Array.isArray(n) ? n.left : null, ph(typeof rn === "object" ? rn?.left : rn)),
    nc = input(typeof n === "number" ? n : n?.channel, ph(typeof rn === "object" ? rn?.channel : rn)),
    nr = input(n && typeof n === "object" && !Array.isArray(n) ? n.right : null, ph(typeof rn === "object" ? rn?.right : rn));
  const setN = () => { const a = numIn(nl.value), c = numIn(nc.value), b = numIn(nr.value); if (c == null) delete s.n; else s.n = a == null && b == null ? c : { left: a ?? c, channel: c, right: b ?? c }; setDirty(); renderXS(); };
  for (const x of [nl, nc, nr]) x.addEventListener("change", setN);
  right.append(gb("n de Manning", el("div", { class: "grid3" }, field("planicie izq.", nl), field("cauce", nc), field("planicie der.", nr)),
    el("div", { class: "small muted" }, Array.isArray(n) ? `n por estaciones (${n.length} tramos, del modelo importado).` : "Vacío: el del tramo (en gris).")));
  const bl = input(s.banks?.[0]), br = input(s.banks?.[1]);
  const setB = () => { const a = numIn(bl.value), b = numIn(br.value); if (a == null && b == null) delete s.banks; else if (a != null && b != null && a < b) s.banks = [a, b]; else { flash("err", "Riberas: la izquierda debe ser menor que la derecha."); return; } setDirty(); renderAll(); };
  bl.addEventListener("change", setB); br.addEventListener("change", setB);
  right.append(gb("Estaciones de ribera del cauce", el("div", { class: "grid2" }, field("izquierda (m)", bl), field("derecha (m)", br)),
    el("div", { class: "row" }, btn("Marcar izq. en el gráfico", () => { bankPick = "left"; renderXS(); }, `small ${bankPick === "left" ? "on" : "secondary"}`), btn("Marcar der.", () => { bankPick = "right"; renderXS(); }, `small ${bankPick === "right" ? "on" : "secondary"}`))));
  const cci = input(s.Cc, { placeholder: String(R.bridge?.Cc ?? 0.1) }), cei = input(s.Ce, { placeholder: String(R.bridge?.Ce ?? 0.3) });
  const setC = () => {
    for (const [k, e] of [["Cc", cci], ["Ce", cei]]) { const v = numIn(e.value); if (v == null) delete s[k]; else if (v >= 0 && v <= 1) s[k] = v; else { flash("err", "Los coeficientes van de 0 a 1."); return; } }
    setDirty();
  };
  cci.addEventListener("change", setC); cei.addEventListener("change", setC);
  right.append(gb("Coef. de contracción y expansión", el("div", { class: "grid2" }, field("contracción", cci), field("expansión", cei)),
    el("div", { class: "small muted" }, "Rigen hasta la sección de aguas abajo. Vacío: los del tramo (en gris).")));
  const ie = s.ineffective ?? {};
  const ils = input(ie.left?.s), ile = input(ie.left?.elev), irs = input(ie.right?.s), ire = input(ie.right?.elev);
  const setI = () => {
    const o = {};
    if (numIn(ils.value) != null && numIn(ile.value) != null) o.left = { s: numIn(ils.value), elev: numIn(ile.value) };
    if (numIn(irs.value) != null && numIn(ire.value) != null) o.right = { s: numIn(irs.value), elev: numIn(ire.value) };
    if (o.left || o.right) s.ineffective = o; else delete s.ineffective;
    setDirty(); renderXS();
  };
  for (const x of [ils, ile, irs, ire]) x.addEventListener("change", setI);
  right.append(gb("Áreas inefectivas", el("div", { class: "grid2" }, field("izq. hasta estación", ils), field("bajo la cota", ile), field("der. desde estación", irs), field("bajo la cota", ire))));

  P.append(el("div", { class: "xsed" }, pointsGrid(s), right));

  // the line on the map
  const len = input(+lineLength(draft.axis, s.line).toFixed(2));
  len.addEventListener("change", () => {
    const Lnew = numIn(len.value); if (!(Lnew > 0)) return;
    editLine(s, (Q) => { const c = center(Q), Lold = cumLength(Q).at(-1); return Q.map((q) => [c[0] + (q[0] - c[0]) * Lnew / Lold, c[1] + (q[1] - c[1]) * Lnew / Lold]); });
    if (s.pts) flash("info", "La línea cambió: la geometría cortada ya no corresponde; vuelva a cortarla.");
    renderAll();
  });
  const rot = input(5);
  const rotate = (sign) => { const a = sign * (numIn(rot.value) || 0) * Math.PI / 180; editLine(s, (Q) => { const c = center(Q); return Q.map((q) => [c[0] + (q[0] - c[0]) * Math.cos(a) - (q[1] - c[1]) * Math.sin(a), c[1] + (q[0] - c[0]) * Math.sin(a) + (q[1] - c[1]) * Math.cos(a)]); }); renderAll(); };
  P.append(gb("Línea de la sección en el mapa", el("div", { class: "grid3" }, field("largo (m)", len), field("girar (°)", rot), el("div", { class: "row" }, btn("↺", () => rotate(1), "small secondary"), btn("↻", () => rotate(-1), "small secondary"))),
    el("div", { class: "row" }, btn("Eliminar sección", () => { if (!confirm(`¿Eliminar la sección ${s.id}?`)) return; draft.sections = draft.sections.filter((x) => x !== s); selId = null; ptsDraft = null; setDirty(); renderAll(); }, "small secondary"))));
  return P;
}

/** The station–elevation grid of a section: always open, typed or pasted from a spreadsheet. */
function pointsGrid(s) {
  if (!ptsDraft || ptsDraft.id !== s.id) ptsDraft = { id: s.id, rows: clone(s.pts ?? [{ s: 0, z: 0 }, { s: 10, z: -1 }, { s: 20, z: 0 }]), touched: !s.pts };
  const D = ptsDraft, rows = D.rows;
  const wrap = el("div", {});
  const draw = () => {
    const t = el("table", { class: "list pts" }, el("tr", {}, el("th", {}, "#"), el("th", {}, "estación (m)"), el("th", {}, "cota (m)")));
    rows.forEach((r, i) => {
      const a = input(r.s), b = input(r.z);
      a.addEventListener("change", () => { r.s = numIn(a.value); D.touched = true; foot(); });
      b.addEventListener("change", () => { r.z = numIn(b.value); D.touched = true; foot(); });
      const tr = el("tr", {}, el("td", { class: "muted", style: "padding:2px 4px;text-align:right" }, String(i + 1)), el("td", {}, a), el("td", {}, b));
      tr.addEventListener("contextmenu", (ev) => { ev.preventDefault(); if (rows.length > 3) { rows.splice(i, 1); D.touched = true; draw(); } });
      t.append(tr);
    });
    box.replaceChildren(t);
    foot();
  };
  const box = el("div", { class: "ptwrap" });
  const bar = el("div", {});
  const foot = () => bar.replaceChildren(
    el("div", { class: "row" }, btn("+ fila", () => { const l = rows[rows.length - 1]; rows.push({ s: (l?.s ?? 0) + 5, z: l?.z ?? 0 }); D.touched = true; draw(); box.scrollTop = box.scrollHeight; }, "small secondary"),
      btn("Aplicar", () => {
        if (rows.length < 3 || !rows.every((r) => Number.isFinite(r.s) && Number.isFinite(r.z))) { flash("err", "Al menos 3 puntos con estación y cota numéricas."); return; }
        s.pts = [...rows].sort((p, q) => p.s - q.s).map((p) => ({ s: +p.s, z: +p.z }));
        s.source = "manual";
        ptsDraft = null; setDirty(); renderAll();
        flash("info", "Puntos aplicados como geometría manual; guarde la geometría para escribirlos en el caso.");
      }, D.touched ? "small" : "small secondary")),
    el("div", { class: "small muted" }, D.touched ? `${rows.length} puntos, sin aplicar.` : `${rows.length} puntos.`, " Pegue dos columnas desde una planilla; clic derecho borra la fila."));
  // paste two columns (station, elevation) copied from a spreadsheet: replaces the grid
  box.addEventListener("paste", (ev) => {
    const text = ev.clipboardData?.getData("text") ?? "";
    const got = [];
    for (const line of text.split(/\r?\n/)) {
      const cells = (line.includes("\t") ? line.split("\t") : line.trim().split(/[;\s]+/)).map((c) => numIn(c));
      if (cells.length >= 2 && Number.isFinite(cells[0]) && Number.isFinite(cells[1])) got.push({ s: cells[0], z: cells[1] });
    }
    if (got.length < 2) return; // a single value: the normal paste into the cell
    ev.preventDefault();
    rows.splice(0, rows.length, ...got);
    D.touched = true;
    draw();
    flash("info", `${got.length} puntos pegados en la tabla; «Aplicar» los pasa a la sección.`);
  });
  draw();
  wrap.append(box, bar);
  return wrap;
}

// ------------------------------------------------------------------ structure panel
function renderStructPanel() {
  const P = $("modeStruct");
  P.replaceChildren();
  if (!R) { P.append(el("div", { class: "muted small" }, "Cargando…")); return; }
  if (view === "geom") P.append(geomTabs());
  const kb = (k, t) => btn(t, () => { if (structKind === k) return; structKind = k; runSel = null; for (const x of Object.keys(fd)) delete fd[x]; structDirty = false; loadReach({ keepDraft: true }); }, structKind === k ? "on" : "");
  P.append(el("div", { class: "seg", "data-g": "geom" }, kb("bridge", "Puente"), kb("culvert", "Alcantarilla")));
  if (R.case.structure?.type && R.case.structure.type !== structKind) P.append(el("div", { class: "flag" }, el("b", {}, "tipo de obra"), `El caso es de tipo «${R.case.structure.type}». Guardar esta estructura lo cambia a «${structKind}».`));
  if (!R.reach?.sections?.length) P.append(el("div", { class: "msg info" }, "Primero arme el tramo (Geometría ▸ Eje y tramo): eje, secciones y su geometría."));
  // flows of the case: the return periods of the road, and the adopted design flow when there is one
  const fl = R.flows;
  const fbox = el("fieldset", { class: "gb small", "data-g": "flow plan" }, el("legend", {}, "Perfiles de caudal"));
  if (fl.T?.error) fbox.append(el("div", { class: "muted" }, fl.T.error));
  else if (fl.T) {
    const src = fl.adopted?.runId && !fl.adopted.error ? fl.adopted : null;
    const q = (k) => (src ? src[k] : (structKind === "bridge" ? R.bridge : R.culvert)?.Q?.[k]);
    const t = el("table", { class: "grid" }, el("tr", {}, el("th", {}, "perfil"), el("th", {}, "T (años)"), el("th", {}, "Q (m³/s)"), el("th", { class: "l" }, "origen")));
    for (const [k, lab, T] of [["design", "diseño", fl.T.T_design], ["verification", "verificación", fl.T.T_verification]]) {
      if (T == null) continue;
      t.append(el("tr", {}, el("td", {}, lab), el("td", {}, String(T)), el("td", {}, q(k) != null ? nf(q(k), 2) : "—"), el("td", { class: "l" }, src ? `corrida ${src.runId}` : q(k) != null ? "manual" : "falta")));
    }
    fbox.append(t, el("div", { class: "muted" }, "Diseño y verificación: períodos de retorno de la Tabla 3.702.2.B según el camino y la obra. Son los que se verifican."));
  }
  if (fl.adopted?.runId && !fl.adopted.error) fbox.append(el("div", {}, `Rige el caudal adoptado (corrida ${fl.adopted.runId}); los Q manuales se ignoran.`));
  else fbox.append(el("div", { class: "muted" }, fl.adopted?.error ? `Caudal adoptado no legible: ${fl.adopted.error}` : "Sin caudal adoptado (adopted.design_flow): rigen los Q manuales y la corrida lo advierte (flows_manual)."));
  P.append(fbox);
  P.append(structKind === "bridge" ? bridgeForm() : culvertForm());
  P.append(planBox(), resultsBox());
  // unsaved fields survive a re-render and a change of view
  for (const e of P.querySelectorAll("[data-k]")) if (e.dataset.k in fd) e.value = fd[e.dataset.k];
  status();
}
$("modeStruct").addEventListener("input", (ev) => { const k = ev.target?.dataset?.k; if (k) { fd[k] = ev.target.value; structDirty = true; status(); } });
$("modeStruct").addEventListener("change", (ev) => { const k = ev.target?.dataset?.k; if (k) { fd[k] = ev.target.value; structDirty = true; status(); } });

const kv = (k) => document.querySelector(`#modeStruct [data-k="${k}"]`);
const kvNum = (k) => { const e = kv(k); return e ? numIn(e.value) : null; };
const kvStr = (k) => { const e = kv(k); return e ? e.value : null; };

function bridgeForm() {
  const b = R.bridge ?? {};
  const secOpts = (draft?.sections ?? []).map((s) => [s.id, `${s.name ?? s.id} · ${fmtSt(s.station)}${s.pts ? "" : " (sin geometría)"}`]);
  const box = el("div", {});
  const ii = (k, v) => input(v, { "data-k": k });
  const G = (g, title, ...kids) => el("fieldset", { class: "gb", "data-g": g }, el("legend", {}, title), ...kids);
  box.append(G("geom", "Tablero",
    field("sección del puente", select([["", "—"], ...secOpts], b.fromReach?.bridgeSection, { "data-k": "bridgeSection" })),
    el("div", { class: "grid3" }, field("bajo viga (m)", ii("lowChord_m", b.lowChord_m)), field("rasante (m)", ii("deckTop_m", b.deckTop_m)), field("largo tablero (m)", ii("deckLength_m", b.deckLength_m))),
    el("div", { class: "grid3" }, field("ancho en el sentido del flujo (m)", ii("deckWidth_m", b.deckWidth_m))),
    Array.isArray(b.deck) ? el("div", { class: "small muted" }, `El caso trae un perfil de tablero (deck, ${b.deck.length} puntos, de HEC-RAS); si escribe bajo viga o rasante, lo reemplazan.`) : null));
  // piers
  const piers = fd.__piers ?? (fd.__piers = clone(b.piers ?? []));
  const touch = () => { structDirty = true; status(); };
  const pw = el("div", {});
  const shapes = R.options.pierShapes;
  const drawP = () => {
    const t = el("table", { class: "list pts" }, el("tr", {}, el("th", {}, "estación (m)"), el("th", {}, "ancho"), el("th", {}, "largo"), el("th", {}, "forma"), el("th", {}, "")));
    piers.forEach((p, i) => {
      const a = input(p.s), w = input(p.width_m), l = input(p.length_m), sh = select(shapes, p.shape ?? "circular");
      a.addEventListener("change", () => { p.s = numIn(a.value); touch(); }); w.addEventListener("change", () => { p.width_m = numIn(w.value); touch(); });
      l.addEventListener("change", () => { p.length_m = numIn(l.value) ?? undefined; touch(); }); sh.addEventListener("change", () => { p.shape = sh.value; touch(); });
      t.append(el("tr", {}, el("td", {}, a), el("td", {}, w), el("td", {}, l), el("td", {}, sh), el("td", {}, btn("×", () => { piers.splice(i, 1); touch(); drawP(); }, "small secondary"))));
    });
    pw.replaceChildren(t, btn("+ pila", () => { piers.push({ s: 0, width_m: 1, shape: "circular" }); touch(); drawP(); }, "small secondary"));
  };
  drawP();
  box.append(G("geom", "Pilas", pw));
  const ab = (side) => (b.abutments ?? []).find((a) => a.side === side) ?? {};
  const types = [["", "sin estribo"], ...R.options.abutmentTypes.map((t) => [t, t])];
  box.append(G("geom", "Estribos", el("div", { class: "grid2" },
    field("izquierdo: tipo", select(types, ab("left").type ?? (ab("left").length_m ? "pared_vertical" : ""), { "data-k": "abL_type" })), field("izq.: largo (m)", ii("abL_len", ab("left").length_m)),
    field("derecho: tipo", select(types, ab("right").type ?? (ab("right").length_m ? "pared_vertical" : ""), { "data-k": "abR_type" })), field("der.: largo (m)", ii("abR_len", ab("right").length_m)))));
  box.append(G("geom", "Material del lecho", el("div", { class: "grid2" }, field("D50 (mm)", ii("D50_mm", b.bed?.D50_mm)), field("D84 (mm)", ii("D84_mm", b.bed?.D84_mm)))));
  box.append(G("flow", "Caudales manuales", el("div", { class: "grid2" }, field("Q diseño (m³/s)", ii("Qd", b.Q?.design)), field("Q verificación (m³/s)", ii("Qv", b.Q?.verification))),
    el("div", { class: "small muted" }, "Se usan solo si el caso no tiene un caudal de diseño adoptado.")));
  // more flow profiles: informative (levels and tables, no checks)
  const profs = fd.__profiles ?? (fd.__profiles = clone(b.profiles ?? []));
  const pwrap = el("div", {});
  const drawProfs = () => {
    const t = el("table", { class: "list pts" }, el("tr", {}, el("th", {}, "nombre"), el("th", {}, "T (años)"), el("th", {}, "Q (m³/s)"), el("th", {}, "")));
    profs.forEach((p, i) => {
      const nm = textIn(p.name ?? "", { maxlength: 40, placeholder: p.T != null ? `T=${p.T}` : "" }), T = input(p.T), Q = input(p.Q, { placeholder: p.T != null ? "del estudio" : "" });
      nm.addEventListener("change", () => { const v = nm.value.trim(); if (v) p.name = v; else delete p.name; touch(); });
      T.addEventListener("change", () => { const v = numIn(T.value); if (v == null) delete p.T; else p.T = v; touch(); });
      Q.addEventListener("change", () => { const v = numIn(Q.value); if (v == null) delete p.Q; else p.Q = v; touch(); });
      t.append(el("tr", {}, el("td", {}, nm), el("td", {}, T), el("td", {}, Q), el("td", {}, btn("×", () => { profs.splice(i, 1); touch(); drawProfs(); }, "small secondary"))));
    });
    pwrap.replaceChildren(t, btn("+ perfil", () => { profs.push({}); touch(); drawProfs(); }, "small secondary"));
  };
  drawProfs();
  box.append(G("flow", "Otros perfiles de caudal", pwrap,
    el("div", { class: "small muted" }, "Los que hagan falta (hasta 20): con Q, o con T para tomar el caudal del estudio adoptado. Son informativos: niveles, tablas y mancha, sin verificación de revancha ni socavación.")));
  box.append(G("flow", "Régimen", field("régimen del flujo", select([["auto", "automático"], ["sub", "subcrítico"], ["super", "supercrítico"]], b.regime ?? "auto", { "data-k": "regime" }))));
  box.append(G("flow", "Condición de borde de aguas abajo", el("div", { class: "grid2" }, field("tipo", select([["auto", "altura normal, pendiente del lecho"], ["slope", "altura normal con pendiente"], ["wse", "cota del agua conocida"]], b.downstream?.wse_m != null ? "wse" : b.downstream?.slope != null ? "slope" : "auto", { "data-k": "dsKind" })),
    field("pendiente (m/m) o cota (m)", ii("dsVal", b.downstream?.wse_m ?? b.downstream?.slope)))));
  box.append(el("div", { class: "row", "data-g": "geom flow" }, btn("Guardar en el caso", async () => {
    const abuts = [["left", "abL"], ["right", "abR"]].map(([side, k]) => ({ side, type: kvStr(`${k}_type`), length_m: kvNum(`${k}_len`) })).filter((a) => a.type && a.length_m > 0);
    const ds = kvStr("dsKind"), dv = kvNum("dsVal");
    const Qd = kvNum("Qd"), Qv = kvNum("Qv");
    const data = {
      bridgeSection: kvStr("bridgeSection"), lowChord_m: kvNum("lowChord_m"), deckTop_m: kvNum("deckTop_m"), deckLength_m: kvNum("deckLength_m"), deckWidth_m: kvNum("deckWidth_m"),
      profiles: profs.filter((p) => p.Q != null || p.T != null).length ? profs.filter((p) => p.Q != null || p.T != null) : null,
      regime: kvStr("regime") === "auto" ? null : kvStr("regime"),
      piers: piers.length ? piers.map((p) => ({ s: p.s, width_m: p.width_m, ...(p.length_m ? { length_m: p.length_m } : {}), shape: p.shape ?? "circular" })) : null,
      abutments: abuts.length ? abuts : null,
      bed: kvNum("D50_mm") != null ? { D50_mm: kvNum("D50_mm"), ...(kvNum("D84_mm") != null ? { D84_mm: kvNum("D84_mm") } : {}) } : null,
      downstream: ds === "wse" && dv != null ? { wse_m: dv } : ds === "slope" && dv != null ? { slope: dv } : null,
      Q: Qd != null ? { design: Qd, ...(Qv != null ? { verification: Qv } : {}) } : null,
    };
    await saveStructure("bridge", data);
  })));
  return box;
}

function culvertForm() {
  const c = R.culvert ?? {};
  const ii = (k, v) => input(v, { "data-k": k });
  const secOpts = [["", "salida libre / dada"], ...(draft?.sections ?? []).map((s) => [s.id, `${s.id} · ${fmtSt(s.station)}`])];
  const box = el("div", {});
  const geo = el("fieldset", { class: "gb", "data-g": "geom" }, el("legend", {}, "Alcantarilla"));
  const flo = el("fieldset", { class: "gb", "data-g": "flow" }, el("legend", {}, "Caudales manuales y salida"));
  box.append(geo, flo);
  geo.append(
    el("div", { class: "grid2" }, field("estación de la entrada (m)", ii("station", c.fromReach?.station)), el("div", {}, btn("Tomar del mapa", () => { tool = "culvert"; flash("info", "Haga clic sobre el eje en la entrada de la alcantarilla."); }, "small secondary"))),
    el("div", { class: "grid3" }, field("forma", select([["box", "cajón"], ["circular", "circular"]], c.shape ?? "box", { "data-k": "shape" })),
      field("código de entrada", select(R.options.inletCodes.map((x) => [x.code, `${x.code} · ${x.label}`]), c.code ?? 7, { "data-k": "code" })),
      field("conductos", ii("barrels", c.barrels ?? 1))),
    el("div", { class: "grid3" }, field("D o alto (m)", ii("D_m", c.D_m)), field("ancho B (m)", ii("B_m", c.B_m)), field("largo (m)", ii("length_m", c.length_m))),
    el("div", { class: "grid3" }, field("pendiente (m/m)", ii("slope", c.slope)), field("material", select(R.options.materials, c.material ?? "concrete", { "data-k": "material" })),
      field("entrada (Ke)", select(R.options.entrances, c.entrance ?? "box_wings_30_75_square", { "data-k": "entrance" }))),
    el("div", { class: "grid3" }, field("SAP sobre radier (m)", ii("sapAboveInvert_m", c.sapAboveInvert_m)), field("terraplén (m)", ii("embankment_m", c.embankment_m)),
      field("clase", select([["small", "menor (≤ 1,75 m²)"], ["large", "mayor"]], R.culvertClass ?? "small", { "data-k": "culvertClass" }))),
    el("div", { class: "grid2" }, field("terreno a la salida", select([["", "—"], ...R.options.soils], c.soil ?? "", { "data-k": "soil" })), field("cauce", select([["natural", "natural"], ["canal", "canal"]], c.stream ?? "natural", { "data-k": "stream" }))));
  flo.append(
    el("div", { class: "grid2" }, field("sección de salida (nivel normal)", select(secOpts, c.fromReach?.tailwaterSection ?? "", { "data-k": "tailwaterSection" })), field("pendiente de salida (vacío: la del lecho)", ii("tailwaterSlope", c.fromReach?.tailwaterSlope))),
    el("div", { class: "grid2" }, field("Q diseño (m³/s)", ii("Qd", c.Q?.design)), field("Q verificación (m³/s)", ii("Qv", c.Q?.verification))));
  box.append(
    el("div", { class: "row", "data-g": "geom flow" }, btn("Guardar en el caso", async () => {
      const shape = kvStr("shape"), Qd = kvNum("Qd"), Qv = kvNum("Qv");
      const data = {
        station: kvNum("station"), shape, code: Number(kvStr("code")), barrels: kvNum("barrels") ?? 1, D_m: kvNum("D_m"), B_m: shape === "box" ? kvNum("B_m") : null,
        length_m: kvNum("length_m"), slope: kvNum("slope"), material: kvStr("material"), entrance: kvStr("entrance"), sapAboveInvert_m: kvNum("sapAboveInvert_m"),
        embankment_m: kvNum("embankment_m"), soil: kvStr("soil") || null, stream: kvStr("stream"), culvertClass: kvStr("culvertClass"),
        tailwaterSection: kvStr("tailwaterSection") || null, tailwaterSlope: kvNum("tailwaterSlope"),
        Q: Qd != null ? { design: Qd, ...(Qv != null ? { verification: Qv } : {}) } : null,
      };
      await saveStructure("culvert", data);
    })));
  return box;
}

async function saveStructure(kind, data) {
  if (dirty && !(await saveReach())) return;
  const j = await post("/api/structure", { kind, data });
  if (!j.ok) { flash("err", `No se guardó: ${j.error}`); return; }
  for (const x of Object.keys(fd)) delete fd[x];
  structDirty = false;
  flash(j.pending?.length ? "info" : "ok", `${kind === "bridge" ? "Puente" : "Alcantarilla"} guardado en el caso.${j.structureChanged ? ` El tipo de obra quedó «${j.structureChanged}».` : ""}${j.pending?.length ? ` Falta para correr: ${j.pending.join("; ")}` : ""}`);
  await loadReach({ keepDraft: true });
}

async function runOp(op) {
  if (structDirty && !confirm("Hay datos de la obra o de caudales sin guardar. El cálculo usa lo que está guardado en el caso. ¿Calcular igual?")) return;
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

const runLabel = (r) => `${r.startedAt?.replace("T", " ").slice(0, 19)} · ${r.status === "ok" ? (r.compliant ? "cumple" : "no cumple") : "falló"}${r.adopted ? " · ADOPTADA" : ""}`;
function runPicker() {
  const runs = R.runs.filter((r) => r.op === structKind);
  if (!runs.length) return el("div", { class: "muted small" }, "Sin cálculos todavía.");
  const s = select(runs.map((r) => [r.runId, runLabel(r)]), runSel, { "aria-label": "Corrida" });
  s.addEventListener("change", async () => { runSel = s.value; await loadRun(); renderAll(); });
  return s;
}
/** Pass / fail of the selected run and its checks. */
function verdict() {
  const d = runDetail, box = el("div", {});
  if (!d) return box;
  if (d.status !== "ok") { box.append(el("div", { class: "msg err" }, d.error ?? "falló")); return box; }
  const res = d.result;
  box.append(el("div", { class: "small", style: "margin:4px 0" }, el("span", { class: `badge ${res.compliant ? "ok" : "failed"}` }, res.compliant ? "cumple" : "no cumple"), " ", el("span", { class: "muted" }, `${d.runId}${d.intact ? "" : " · ¡hashes no coinciden!"}`)));
  const t = el("table", {});
  for (const c of res.checks ?? []) t.append(el("tr", {}, el("td", {}, `${c.ok ? "✓" : "✗"} ${c.label}`), el("td", { class: "v" }, `${nf(c.value, 2)} ${c.unit} ${({ "<=": "≤", ">=": "≥", ">": ">" })[c.cmp] ?? "≤"} ${nf(c.limit, 2)}`)));
  box.append(t);
  return box;
}

/** The plan: the geometry and the flows saved in the case, computed together; its runs, and the adoption. */
function planBox() {
  const box = el("div", { "data-g": "plan" });
  const st = structKind === "bridge" ? R.bridge : R.culvert;
  const nSec = (R.reach?.sections ?? []).filter((x) => x.pts).length;
  const brSec = R.reach?.sections?.find((x) => x.id === R.bridge?.fromReach?.bridgeSection);
  const geomTxt = structKind === "bridge"
    ? `${nSec} secciones con geometría${brSec ? `; puente en ${brSec.name ?? brSec.id}` : R.bridge?.sections ? "; secciones escritas en el puente (sin tramo)" : "; falta elegir la sección del puente"}`
    : `${nSec} secciones con geometría${R.culvert?.fromReach?.station != null ? `; entrada en ${fmtSt(R.culvert.fromReach.station)}` : ""}`;
  const fa = R.flows.adopted?.runId && !R.flows.adopted.error;
  box.append(el("fieldset", { class: "gb small" }, el("legend", {}, "Plan"), el("div", { class: "kvl" },
    el("div", {}, "geometría"), el("div", {}, geomTxt),
    el("div", {}, "caudales"), el("div", {}, fa ? `adoptados (corrida ${R.flows.adopted.runId})` : st?.Q?.design != null ? "manuales" : "faltan"),
    el("div", {}, "régimen"), el("div", {}, structKind === "bridge" ? (st?.regime ?? "automático") : "control de entrada o de salida, el que gobierne")),
    el("div", { class: "muted", style: "margin-top:4px" }, "El cálculo usa lo guardado en el caso y queda registrado como una corrida con su identificador."),
    el("div", { class: "row" }, btn(structKind === "bridge" ? "Calcular eje hidráulico" : "Calcular alcantarilla", () => runOp(structKind)))));
  if (structKind === "bridge") {
    const ex = el("div", { class: "small" });
    const show = (j) => {
      ex.replaceChildren(el("div", {}, `Proyecto HEC-RAS (corrida ${j.runId}): ${j.sections} secciones, ${j.bridges} puente(s), ${j.profiles.length} perfil(es)${j.crs ? ` · ${j.crs}` : ""}.`),
        el("div", { class: "row" }, ...j.files.map((f) => el("a", { href: `/api/export/file?id=${encodeURIComponent(j.runId)}&name=${encodeURIComponent(f)}`, download: f, class: "dl" }, f))),
        el("div", { class: "muted" }, `También están en ${j.folder}. Guarde los cuatro archivos en una misma carpeta y abra el .prj en HEC-RAS.`),
        ...j.notes.map((n) => el("div", { class: "flag" }, el("b", {}, n.code), n.message)));
    };
    if (lastExport) show(lastExport);
    box.append(el("fieldset", { class: "gb small" }, el("legend", {}, "HEC-RAS"),
      el("div", { class: "muted" }, "Escribe la geometría, el puente y todos los perfiles de caudal guardados en el caso como proyecto HEC-RAS de flujo permanente. HEC-RAS calcula sus propios resultados: sirven de contraste."),
      el("div", { class: "row" }, btn("Exportar a HEC-RAS", async () => {
        if ((dirty || structDirty) && !confirm("Hay cambios sin guardar. Se exporta lo que está guardado en el caso. ¿Exportar igual?")) return;
        let j;
        busy(true, "Escribiendo el proyecto HEC-RAS…");
        try { j = await post("/api/export/hecras", {}); } finally { busy(false); }
        if (!j.ok) { flash("err", `No se exportó: ${j.error}`); return; }
        lastExport = j; show(j);
        flash("ok", `Proyecto HEC-RAS escrito (corrida ${j.runId}).`);
      }, "secondary")), ex));
  }
  box.append(el("h2", {}, "Cálculos de este plan"), runPicker(), verdict());
  const d = runDetail;
  if (d?.status === "ok") {
    const ad = R.adopted?.[structKind];
    const just = el("textarea", { placeholder: "Justificación (obligatoria): p. ej. secciones de levantamiento; revancha cumple; alertas revisadas" });
    box.append(el("h2", {}, "Adopción"), el("div", { class: "small" }, ad ? `Adoptada en el caso: ${ad.runId}` : "Sin corrida adoptada."), just, btn("Adoptar este cálculo", async () => {
      const j = await post("/api/adopt", { runId: d.runId, justification: just.value });
      if (!j.ok) { flash("err", `No se adoptó: ${j.error}`); return; }
      flash("ok", `Corrida ${j.adopted.runId} adoptada en adopted.${j.op}.`);
      await loadReach({ keepDraft: true });
    }));
  }
  return box;
}

function resultsBox() {
  const box = el("div", { "data-g": "results" });
  box.append(el("h2", {}, "Cálculo que se muestra"), runPicker(), verdict());
  const d = runDetail;
  if (d?.status !== "ok") return box;
  if (structKind === "bridge") box.append(floodBox());
  box.append(el("div", { class: "small muted", style: "margin-top:8px" }, "Las tablas (resumen por sección, detalle de la sección y avisos) y el perfil están en el panel inferior."));
  return box;
}

// ------------------------------------------------------------------ output dock: profile plot and tables
const DOCK = [["profile", "Perfil"], ["summary", "Tabla resumen"], ["detail", "Detalle de sección"], ["notes", "Avisos"]];

function renderDock() {
  const tabs = $("dockTabs");
  const res = runDetail?.status === "ok" ? runDetail.result : null;
  const cs = runDetail?.op === "bridge" ? allCases(res) : res?.cases ?? [];
  if (detCase >= cs.length) detCase = 0;
  const nNotes = res ? (res.flags ?? []).length + (res.checks ?? []).filter((c) => !c.ok).length : 0;
  tabs.replaceChildren(...DOCK.map(([k, t]) => el("span", { class: `dtab ${dockTab === k ? "on" : ""}`, onclick: () => { dockTab = k; renderDock(); } }, k === "notes" && nNotes ? `${t} (${nNotes})` : t)), el("span", { class: "sp" }));
  if (cs.length && runDetail.op === "bridge" && dockTab !== "notes") {
    const s = select(cs.map((c, i) => [String(i), caseName(c)]), String(detCase), { "aria-label": "Perfil de caudal", style: "width:auto" });
    s.addEventListener("change", () => { detCase = Number(s.value); renderXS(); renderDock(); });
    tabs.append(el("span", { class: "muted" }, "perfil"), s);
  }
  if (runDetail) tabs.append(el("span", { class: "ttl" }, runDetail.runId));
  for (const [k, id] of [["profile", "lpChart"], ["summary", "tblSummary"], ["detail", "tblDetail"], ["notes", "tblNotes"]]) $(id).hidden = dockTab !== k;
  if (dockTab === "profile") renderLP();
  else if (dockTab === "summary") renderSummary();
  else if (dockTab === "detail") renderDetail();
  else renderNotes();
  status();
}

const noRun = (box) => box.replaceChildren(el("div", { class: "muted small", style: "padding:6px" }, runDetail?.status === "failed" ? `El cálculo falló: ${runDetail.error}` : "Sin cálculo: en Plan, calcule el eje hidráulico."));
const cell = (v, d) => (typeof v === "number" && Number.isFinite(v) ? nf(v, d) : "—");
const th = (t, u, cls) => el("th", cls ? { class: cls } : {}, t, u ? el("small", {}, u) : null);
/** Select the reach section at a station (the row clicked in a table). */
function pickStation(st) { const s = draft?.sections.find((x) => Math.abs(x.station - st) < 0.01); if (s) { selId = s.id; renderAll(); } }

/** One row per section and flow profile, like the profile output table of HEC-RAS. */
function renderSummary() {
  const box = $("tblSummary");
  const res = runDetail?.status === "ok" ? runDetail.result : null;
  if (!res) return noRun(box);
  if (runDetail.op !== "bridge") {
    const t = el("table", { class: "grid" }, el("thead", {}, el("tr", {}, th("perfil", null, "l"), th("Q", "m³/s"), th("carga a la entrada He", "m"), th("control", null, "l"), th("cota aguas arriba", "m"), th("cota a la salida", "m"))));
    const tb = el("tbody", {});
    for (const c of res.cases ?? []) tb.append(el("tr", {}, el("td", {}, caseName(c)), el("td", {}, cell(c.Q, 2)), el("td", {}, cell(c.He, 2)), el("td", { class: "l" }, c.control === "inlet" ? "entrada" : "salida"), el("td", {}, cell(c.hwElev, 2)), el("td", {}, cell(c.twElev, 2))));
    t.append(tb);
    return box.replaceChildren(t);
  }
  const cs = allCases(res);
  const t = el("table", { class: "grid" }, el("thead", {}, el("tr", {}, th("sección", null, "l"), th("estación", "m"), th("perfil", null, "l"), th("Q total", "m³/s"), th("cota mín. cauce", "m"), th("nivel del agua", "m"), th("nivel crítico", "m"),
    th("cota de energía", "m"), th("pend. de energía", "m/m"), th("vel. cauce", "m/s"), th("área de flujo", "m²"), th("ancho superficial", "m"), th("Froude", ""))));
  const tb = el("tbody", {});
  const selSt = sec(selId)?.station;
  const n = cs[0]?.profile?.length ?? 0;
  let old = false;
  for (let i = 0; i < n; i++) cs.forEach((c, k) => {
    const p = c.profile[i];
    if (!p) return;
    if (p.A === undefined) old = true;
    const isSel = Number.isFinite(selSt) && Math.abs(p.station - selSt) < 0.01;
    tb.append(el("tr", { class: `${isSel ? "sel" : ""} ${k === 0 && i > 0 && cs.length > 1 ? "brk" : ""}`, onclick: () => { detCase = k; pickStation(p.station); } },
      el("td", {}, k === 0 ? p.name ?? "" : ""), el("td", {}, k === 0 ? cell(p.station, 2) : ""), el("td", { class: "l" }, caseName(c)), el("td", {}, cell(c.Q, 2)), el("td", {}, cell(p.bed, 2)), el("td", {}, cell(p.wse, 2)), el("td", {}, cell(p.crit, 2)),
      el("td", {}, cell(p.energy, 2)), el("td", {}, cell(p.Sf, 6)), el("td", {}, cell(p.zones?.channel?.V ?? p.V, 2)), el("td", {}, cell(p.A, 2)), el("td", {}, cell(p.W, 2)), el("td", {}, cell(p.Fr, 2))));
  });
  t.append(tb);
  box.replaceChildren(t);
  if (old) box.prepend(el("div", { class: "flag small" }, el("b", {}, "cálculo anterior"), "Este cálculo no guardó nivel crítico, pendiente de energía, área ni ancho. Vuelva a calcular (Plan) para verlos."));
}

/** One section and one flow profile, with the split between overbanks and channel (HEC-RAS cross section output). */
function renderDetail() {
  const box = $("tblDetail");
  const res = runDetail?.status === "ok" ? runDetail.result : null;
  if (!res) return noRun(box);
  if (runDetail.op !== "bridge") return box.replaceChildren(el("div", { class: "muted small", style: "padding:6px" }, "El detalle por sección es del eje hidráulico de un puente."));
  const s = sec(selId), c = allCases(res)[detCase], p = s ? rowOf(s.station, detCase) : null;
  if (!s || !p) return box.replaceChildren(el("div", { class: "muted small", style: "padding:6px" }, "Elija una sección del cálculo: en el mapa, en la lista o en la tabla resumen."));
  const kv = (rows) => { const t = el("table", { class: "grid" }); for (const [a, v, u] of rows) t.append(el("tr", {}, el("td", {}, a), el("td", {}, v), el("td", { class: "l muted" }, u))); return t; };
  const left = kv([
    ["Cota de energía", cell(p.energy, 3), "m"], ["Altura de velocidad", cell(p.energy - p.wse, 3), "m"], ["Nivel del agua", cell(p.wse, 3), "m"], ["Nivel crítico", cell(p.crit, 3), "m"],
    ["Pendiente de energía", cell(p.Sf, 6), "m/m"], ["Q total", cell(c.Q, 2), "m³/s"], ["Ancho superficial", cell(p.W, 2), "m"], ["Velocidad media", cell(p.V, 2), "m/s"],
    ["Profundidad máxima", cell(p.wse - p.bed, 2), "m"], ["Radio hidráulico", cell(p.R, 3), "m"], ["Coef. alfa", cell(p.alpha, 2), ""], ["Froude", cell(p.Fr, 3), ""], ["Cota mínima del cauce", cell(p.bed, 2), "m"],
    ...(p.reach ? [["Distancia a aguas abajo (ponderada)", cell(p.reach.length, 2), "m"], ["  planicie izq. / cauce / planicie der.", `${cell(p.reach.left, 1)} / ${cell(p.reach.channel, 1)} / ${cell(p.reach.right, 1)}`, "m"],
      ["Coef. contracción / expansión", `${p.reach.Cc} / ${p.reach.Ce}`, ""]] : []),
  ]);
  const z = p.zones ?? {};
  const zt = el("table", { class: "grid" }, el("thead", {}, el("tr", {}, th("elemento", null, "l"), th("planicie izq."), th("cauce"), th("planicie der."))));
  const zb = el("tbody", {});
  for (const [lab, k, d, u] of [["Área de flujo", "A", 2, "m²"], ["Caudal", "Q", 2, "m³/s"], ["Ancho superficial", "W", 2, "m"], ["Velocidad media", "V", 2, "m/s"]])
    zb.append(el("tr", {}, el("td", {}, `${lab} (${u})`), ...["left", "channel", "right"].map((q) => el("td", {}, cell(z[q]?.[k], d)))));
  zt.append(zb);
  box.replaceChildren(el("div", { class: "small", style: "margin:2px 0 6px" }, el("b", {}, `${p.name ?? s.id}`), ` · estación ${fmtSt(p.station)} · perfil ${caseName(c)}`),
    el("div", { style: "display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start" }, el("div", { style: "flex:1;min-width:230px" }, left), el("div", { style: "flex:1.2;min-width:280px" }, zt,
      s.banks ? null : el("div", { class: "small muted", style: "margin-top:4px" }, "Sin estaciones de ribera: toda la sección cuenta como cauce."))));
  if (p.A === undefined) box.prepend(el("div", { class: "flag small" }, el("b", {}, "cálculo anterior"), "Este cálculo no guardó el detalle por sección. Vuelva a calcular (Plan) para verlo."));
}

/** Checks that fail, the alerts of the run and the notes of the flood extent, in one list. */
function renderNotes() {
  const box = $("tblNotes");
  const res = runDetail?.status === "ok" ? runDetail.result : null;
  if (!res) return noRun(box);
  const t = el("table", { class: "grid" }, el("thead", {}, el("tr", {}, th("tipo", null, "l"), th("código", null, "l"), th("mensaje", null, "l"))));
  const tb = el("tbody", {});
  const row = (kind, code, msg) => tb.append(el("tr", {}, el("td", { class: "l" }, kind), el("td", { class: "l" }, code), el("td", { class: "l", style: "white-space:normal" }, msg)));
  for (const c of res.checks ?? []) if (!c.ok) row("no cumple", c.id ?? "verificación", `${c.label}: ${nf(c.value, 2)} ${c.unit} (límite ${nf(c.limit, 2)})`);
  for (const f of res.flags ?? []) row("alerta", f.code, f.message);
  if (floodData?.ok) for (const n of floodData.notes) row("mancha", n.code, n.message);
  if (!tb.children.length) return box.replaceChildren(el("div", { class: "muted small", style: "padding:6px" }, "Sin avisos: el cálculo no dejó alertas y todas las verificaciones cumplen."));
  t.append(tb);
  box.replaceChildren(t, el("div", { class: "small muted", style: "margin-top:4px" }, "Los avisos son del cálculo completo, no de cada sección."));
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
  if (mode !== "basin") { renderXS(); renderDock(); }
  window.dispatchEvent(new CustomEvent("nxh:reach"));
}

renderImport();
loadReach().catch(() => {});
// shared with the terrain mode (terrain.js)
window.nxhReach = { selected: () => selId, mode: () => mode, sections: () => draft?.sections ?? [], reload: (o) => loadReach(o ?? {}), saveIfDirty: async () => !dirty || saveReach(), fit: () => fitReach() };
map.on("zoomend", () => { if (draft?.axis) drawReach(); });
let resizeT = null;
window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (mode !== "basin") { renderXS(); renderLP(); } }, 150); });
