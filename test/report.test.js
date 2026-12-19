// report: the memoria transcribes adopted runs without recalculating, checks the chain
// (watershed → design_flow → structure), marks a draft when the chain is broken or a run is older
// than the case, and writes a valid DOCX (ZIP + well-formed XML) with the runIds and values.
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { run } from "../engine/src/index.js";
import { writeRun } from "../engine/src/run-store.js";
import { fmt } from "../engine/src/ops/report.js";
import { basinMap } from "../engine/src/report/map-png.js";
import { chart, niceTicks } from "../engine/src/report/chart-png.js";
import { culvertFigure } from "../engine/src/report/figures.js";
import { zip, crc32 } from "../engine/src/report/zip-writer.js";
import { tmp, writeCase } from "./helpers.js";

/** Read every entry of a ZIP buffer (stored or deflate). */
function unzip(buf) {
  const out = {};
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  let p = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < buf.readUInt16LE(eocd + 10); k++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), crc = buf.readUInt32LE(p + 16);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const data = method === 8 ? inflateRawSync(buf.subarray(start, start + csize)) : buf.subarray(start, start + csize);
    assert.equal(crc32(data), crc, `CRC of ${name}`);
    out[name] = data;
    p += 46 + nlen + elen + clen;
  }
  return out;
}

/** Tag balance of an XML string (no parser in Node): every open tag closes in order. */
function wellFormed(xml) {
  const stack = [];
  for (const m of xml.replace(/<\?xml[^>]*\?>/, "").matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
    const [, close, name, self] = m;
    if (self) continue;
    if (close) { if (stack.pop() !== name) return false; } else stack.push(name);
  }
  return stack.length === 0 && !/&(?!amp;|lt;|gt;|quot;|apos;|#)/.test(xml);
}

// a recorded run made by hand; `caseData` is the case it is stored with (its snapshot)
const fakeRun = (d, op, result, caseData = {}) => writeRun({
  store: join(d, ".nxh", "runs"), op, caseInfo: { path: join(d, "c.hidro.json"), bytes: Buffer.from(JSON.stringify(caseData)) },
  result: { op, ...result }, status: "ok", error: null, startedAt: new Date(), finishedAt: new Date(), externals: {},
}).manifest.runId;

const designFlow = (d, wsRun = null, caseData = {}) => fakeRun(d, "design_flow", {
  quality: "ok", values: [{ id: "q_design_T100", label: "Caudal de diseño, T = 100 años", value: 180, unit: "m3/s", method: "HU", source: "MC-V3 2019, 3.702.7" },
    { id: "q_design_T150", label: "Caudal de diseño, T = 150 años", value: 240, unit: "m3/s", method: "HU", source: "MC-V3 2019, 3.702.7" }],
  basin: { source: wsRun ? { runId: wsRun } : { manual: true }, A: 120 }, T: { values: [100, 150] },
  methods: [{ id: "hu_linsley", name: "Hidrograma unitario sintético tipo Linsley", role: "governs", source: "MC-V3 2019, 3.702.7", values: { 100: { Q: 180, Pe: 30 }, 150: { Q: 240, Pe: 36 } } }],
}, caseData);

const bridgeInputs = () => {
  const sec = (st) => ({ station: st, pts: [{ s: 0, z: 106 - 0.002 * st }, { s: 30, z: 100 - 0.002 * st }, { s: 60, z: 100 - 0.002 * st }, { s: 90, z: 106 - 0.002 * st }] });
  const S = [0, 100, 200].map(sec); S[1].bridge = true;
  return { sections: S, n: 0.035, lowChord_m: 104.5, deckTop_m: 105.6, piers: [{ s: 45, width_m: 1.2 }], abutments: [{ side: "left", length_m: 8 }], bed: { D50_mm: 25 } };
};

async function bridgeChain() {
  const d = tmp();
  const c = { contract: "hidro/0.1", name: "Puente de prueba", structure: { type: "bridge", roadCategory: "collector" }, inputs: { bridge: bridgeInputs() } };
  const df = designFlow(d, null, c);
  c.adopted = { design_flow: { runId: df, justification: "HU sintético" } };
  const p = writeCase(d, c);
  const br = await run("bridge", p);
  assert.equal(br.ok, true, JSON.stringify(br.error));
  c.adopted.bridge = { runId: br.runId, justification: "revancha cumple" };
  writeCase(d, c);
  return { d, p, c, df, br };
}

const docOf = (out) => {
  const f = out.result.files.find((x) => x.role === "report");
  const parts = unzip(readFileSync(join(out.manifestPath, "..", f.file)));
  return parts;
};

test("report: a consistent chain gives a DOCX with every runId and the checks, no draft", async () => {
  const { p, df, br } = await bridgeChain();
  const out = await run("report", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.draft, false, JSON.stringify(out.result.flags));
  assert.deepEqual(out.result.report.chapters, ["design_flow", "bridge"]);
  const parts = docOf(out);
  assert.ok(parts["[Content_Types].xml"] && parts["word/document.xml"] && parts["word/styles.xml"]);
  for (const [name, data] of Object.entries(parts)) if (/\.(xml|rels)$/.test(name)) assert.ok(wellFormed(data.toString("utf8")), `${name} is well formed`);
  const xml = parts["word/document.xml"].toString("utf8");
  for (const s of [df, br.runId, "Revancha bajo viga", "Verificaciones normativas", "Anexo C", "Hidrograma unitario sintético tipo Linsley", "180,00"]) assert.ok(xml.includes(s), `document has ${s}`);
  assert.ok(!parts["word/header1.xml"].toString().includes("BORRADOR"));

  // the same content as neutral blocks, for the memoria of the whole obra
  const dir = join(out.manifestPath, "..");
  assert.equal(out.result.report.blocks, "memoria.blocks.json");
  assert.ok(out.result.files.some((x) => x.role === "report_blocks" && x.file === "memoria.blocks.json"));
  const b = JSON.parse(readFileSync(join(dir, "memoria.blocks.json"), "utf8"));
  assert.equal(b.schema, "hidro-report-blocks/1");
  assert.equal(b.draft, false);
  assert.deepEqual(b.runs.map((r) => r.runId), [df, br.runId]);
  assert.deepEqual([...new Set(b.blocks.map((x) => x.part))], ["cover", "body", "annex"]);
  assert.deepEqual(b.blocks.filter((x) => x.t === "h" && x.level === 1).map((x) => x.text).slice(0, 2), ["Antecedentes", "Hidrología: caudal de diseño"]);
  const tables = b.blocks.filter((x) => x.t === "table");
  assert.ok(tables.length > 5 && tables.every((t) => t.rows.every((r) => r.length === t.cols.length)), "tables keep their columns");
  assert.ok(JSON.stringify(tables).includes(br.runId), "the run that gave a table is named in its source");
  // a table's caption and source are part of the table block, not blocks of their own
  assert.equal(b.blocks.filter((x) => x.t === "note" && typeof x.runs === "string" && tables.some((t) => t.source === x.runs)).length, 0);
  // the figures are drawn from the adopted runs, name their run and are files of this run
  const figs = b.blocks.filter((x) => x.t === "image");
  assert.equal(out.result.report.figures, figs.length);
  for (const [text, id] of [["Caudal peak por método", df], ["Eje hidráulico del tramo", br.runId], ["Sección del puente", br.runId]]) {
    const f = figs.find((x) => x.caption.startsWith(text));
    assert.ok(f, `figure: ${text}`);
    assert.ok(f.caption.endsWith(`Corrida ${id}.`), "the figure names its run");
    const png = readFileSync(join(dir, f.file));
    assert.equal(png.readUInt32BE(0), 0x89504e47); assert.equal(png.readUInt32BE(16), f.pxW); assert.equal(png.readUInt32BE(20), f.pxH);
  }
});

test("report: the structure built on another design_flow run is a broken chain → draft", async () => {
  const { d, p, c } = await bridgeChain();
  c.adopted.design_flow = { runId: designFlow(d, null, c), justification: "otra corrida" };
  writeCase(d, c);
  const out = await run("report", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.equal(out.result.draft, true);
  assert.ok(out.result.flags.some((f) => f.code === "chain_mismatch"));
  assert.ok(docOf(out)["word/header1.xml"].toString().includes("BORRADOR"));
});

test("report: a run older than the case inputs is stale → draft", async () => {
  const { d, p, c } = await bridgeChain();
  c.inputs.bridge.lowChord_m = 104.0;
  writeCase(d, c);
  const out = await run("report", p);
  assert.equal(out.result.draft, true);
  assert.ok(out.result.flags.some((f) => f.code === "stale_run" && /bridge/.test(f.message)));
});

test("report: nothing adopted, or an adopted run of the wrong op, is an input error", async () => {
  const d = tmp();
  const c = { contract: "hidro/0.1", name: "Sin corridas", structure: { type: "bridge", roadCategory: "collector" }, inputs: {} };
  const a = await run("report", writeCase(d, c));
  assert.equal(a.ok, false); assert.match(JSON.stringify(a.error), /nothing to report/);
  c.adopted = { watershed: { runId: designFlow(d), justification: "x" } };
  const b = await run("report", writeCase(d, c));
  assert.equal(b.ok, false); assert.match(JSON.stringify(b.error), /not watershed/);
});

test("report: culvert with manual flows reports them and shows the failed check", async () => {
  const d = tmp();
  const c = JSON.parse(readFileSync(new URL("../examples/alcantarilla-cajon.hidro.json", import.meta.url), "utf8"));
  const p = writeCase(d, c);
  const cv = await run("culvert", p);
  c.adopted = { culvert: { runId: cv.runId, justification: "cajón 2,0 × 1,5" } };
  writeCase(d, c);
  const out = await run("report", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.flags.some((f) => f.code === "flows_manual"));
  assert.equal(out.result.report.compliant, false);
  const xml = docOf(out)["word/document.xml"].toString("utf8");
  assert.ok(xml.includes("Velocidad de salida con el caudal de diseño") && xml.includes("No cumple"));
  assert.ok(xml.includes("Curva de desempeño"));
  assert.ok(xml.includes("Curva de desempeño de la alcantarilla: carga a la entrada"), "the performance curve is also a figure");
});

test("es-CL numbers, ZIP writer and basin map PNG", () => {
  assert.equal(fmt(1234.5, "m"), "1234,50");
  assert.equal(fmt(-0.12345, "m/m"), "−0,1235");
  assert.equal(fmt(4, undefined), "4");
  assert.equal(fmt(null, "m"), "—");
  const z = unzip(zip([{ name: "a.txt", data: "hola" }, { name: "b/c.xml", data: "<x/>" }]));
  assert.equal(z["a.txt"].toString(), "hola");
  const sq = { type: "FeatureCollection", features: [
    { type: "Feature", properties: { role: "basin" }, geometry: { type: "Polygon", coordinates: [[[-71, -32], [-70.9, -32], [-70.9, -31.9], [-71, -31.9], [-71, -32]]] } },
    { type: "Feature", properties: { role: "outlet" }, geometry: { type: "Point", coordinates: [-71, -32] } }] };
  const m = basinMap(sq, { width: 400, height: 300 });
  assert.deepEqual([...m.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(m.png.readUInt32BE(16), 400); assert.equal(m.png.readUInt32BE(20), 300);
  assert.ok(m.extent_km[0] > 9 && m.extent_km[0] < 10, "0,1° of longitude at 32° S ≈ 9,4 km");
  assert.equal(basinMap({ features: [] }), null);
  // XY chart: a PNG of the asked size; nothing to draw is null; ticks read well
  const ch = chart({ width: 500, height: 300, lines: [{ pts: [[0, 1], [10, 3]], color: [0, 0, 0] }] });
  assert.equal(ch.png.readUInt32BE(16), 500); assert.equal(ch.png.readUInt32BE(20), 300);
  assert.equal(chart({ lines: [] }), null);
  assert.deepEqual(niceTicks(0, 10, 5).ticks, [0, 2, 4, 6, 8, 10]);
  assert.equal(culvertFigure({ tables: {} }), null);
});

test("report: the design flow built on another gauge run than the adopted streamflow is a broken chain", async () => {
  const d = tmp();
  const c = { contract: "hidro/0.1", name: "Con estación", structure: { type: "bridge", roadCategory: "collector" }, inputs: { streamflow: { station: "04810001" } } };
  const sfA = fakeRun(d, "streamflow", { quality: "ok", values: [{ id: "n_years", label: "Años", value: 25, unit: "años" }], station: { code: "04810001", name: "El Romero" } }, c);
  const sfB = fakeRun(d, "streamflow", { quality: "ok", values: [{ id: "n_years", label: "Años", value: 25, unit: "años" }], station: { code: "04810001", name: "El Romero" } }, c);
  const df = fakeRun(d, "design_flow", { quality: "ok", values: [], basin: { source: { manual: true } }, T: { values: [100] },
    methods: [{ id: "gauge", name: "Estación", role: "governs", source: "MC", station: { runId: sfB }, values: { 100: { Q: 50, Q_gauge: 31, f_inst: 1.6, f_area: 1 } } }] }, c);
  c.adopted = { streamflow: { runId: sfA, justification: "x" }, design_flow: { runId: df, justification: "y" } };
  const out = await run("report", writeCase(d, c));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.ok(out.result.flags.some((f) => f.code === "chain_mismatch" && f.message.includes(sfB)));
  assert.deepEqual(out.result.report.chapters, ["streamflow", "design_flow"]);
  const xml = docOf(out)["word/document.xml"].toString("utf8");
  assert.ok(xml.includes("Estación fluviométrica") && xml.includes("Factor a caudal instantáneo"));
});

test("export_koi: the adopted runs become a koi-flow project that koi-flow's own reader opens", async () => {
  const { importKoi } = await import("../engine/src/koi.js");
  const { p, df, br } = await bridgeChain();
  const c = JSON.parse(readFileSync(p, "utf8"));
  c.site = { lon: -71.07, lat: -31.95, label: "Sitio de prueba" };
  writeCase(join(p, ".."), c);
  const out = await run("export_koi", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const f = out.result.files.find((x) => x.role === "koi_project");
  const { leerKoi } = await importKoi("js/koi/proyecto/koi_file.js");
  const { proyecto } = await leerKoi(readFileSync(join(out.manifestPath, "..", f.file)));
  assert.equal(proyecto.app, "koi-flow");
  assert.equal(proyecto.puntos[0].nombre, "Sitio de prueba");
  assert.deepEqual(Object.keys(proyecto.puntos[0].contexto.resultados).sort(), ["nxh_bridge", "nxh_design_flow"]);
  assert.equal(proyecto.reg.nxh.corridas.design_flow, df);
  assert.equal(proyecto.puntos[0].contexto.resultados.nxh_bridge.runId, br.runId);
  assert.ok(out.result.flags.some((x) => x.code === "no_basin"));
});

test("report: a basin imported as a polygon (boundary mode) is described as such, with the DEM catchment as contrast", async () => {
  const d = tmp();
  const c = { contract: "hidro/0.1", name: "Puente con cuenca dibujada", structure: { type: "bridge", roadCategory: "collector" },
    inputs: { watershed: { boundary: "cuenca.geojson" }, bridge: bridgeInputs() } };
  const ws = fakeRun(d, "watershed", { quality: "verify", flags: [{ code: "boundary_mismatch", message: "IoU 0,65" }],
    values: [{ id: "area", label: "Área de la cuenca", value: 120, unit: "km2", method: "área del polígono importado, en UTM", source: "x" },
      { id: "outlet_lat", value: -40.5 }, { id: "outlet_lon", value: -73.1 }, { id: "snap_distance", value: 12 }],
    dem: { name: "Copernicus DEM GLO-30", resolution_m: 30, crs: "EPSG:32718" }, comparison: { dem_area_km2: 96, iou: 0.65, area_diff: -0.2 } }, c);
  const df = designFlow(d, ws, c);
  c.adopted = { watershed: { runId: ws, justification: "polígono del estudio" }, design_flow: { runId: df, justification: "HU" } };
  const p = writeCase(d, c);
  const br = await run("bridge", p);
  c.adopted.bridge = { runId: br.runId, justification: "cumple" };
  writeCase(d, c);
  const out = await run("report", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const xml = docOf(out)["word/document.xml"].toString("utf8");
  assert.ok(xml.includes("La cuenca es el polígono importado «cuenca.geojson»"), "boundary mode is named");
  assert.ok(!xml.includes("La cuenca se delimitó sobre"), "the basin was not delineated");
  assert.ok(xml.includes("96,00 km²") && xml.includes("IoU 0,65"), "the DEM catchment as contrast");
  assert.ok(xml.includes("Períodos de retorno: 100 y 150 años"));
});

test("report: the bridge chapter shows the HEC-RAS level contrast and the HEC-18 scour contrast (MC governs)", async () => {
  const { d, p, c } = await bridgeChain();
  const first = await run("bridge", p);
  const wse = first.result.cases[0].wse;
  c.inputs.bridge.hecrasCheck = { source: "modelo HEC-RAS sintético, plan 01, perfil T=100", wse_m: { design: wse - 0.03 } };
  writeCase(d, c);
  const br = await run("bridge", p);
  assert.equal(br.ok, true, JSON.stringify(br.error));
  c.adopted.bridge = { runId: br.runId, justification: "contrastado con HEC-RAS" };
  writeCase(d, c);
  const out = await run("report", p);
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const xml = docOf(out)["word/document.xml"].toString("utf8");
  for (const s of ["Contraste con HEC-RAS", "modelo HEC-RAS sintético, plan 01, perfil T=100", "Niveles de agua contra HEC-RAS", ">0,03<",
    "Contraste con HEC-18 (FHWA)", "no como valor de diseño", "Pilas: MC-V3 contra HEC-18", "Estribos: MC-V3 contra HEC-18", "conducción media"]) assert.ok(xml.includes(s), `document has ${s}`);
  // a bridge run without the contrast says so in the chapter
  const { p: p2 } = await bridgeChain();
  const x2 = docOf(await run("report", p2))["word/document.xml"].toString("utf8");
  assert.ok(x2.includes("Contraste con HEC-RAS: no hay"));
});
