// DGA data layer and the stations / streamflow / rainfall(dgaStation) ops — offline.
// The cache ($NXH_CACHE) is filled by the test: a small ZIP in the CR2 format stands in for the
// bulk file, and the Explorador answer is written as its cache entry. No network is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { tmp, writeCase } from "./helpers.js";

const CACHE = tmp();
process.env.NXH_CACHE = CACHE;
const { cr2Series, dailySeries, nearest, bna } = await import("../engine/src/data/dga.js");
const { zipText } = await import("../engine/src/data/zip.js");
const { run } = await import("../engine/src/index.js");

/** ZIP writer for the test: entries stored (method 0) or deflated (method 8). */
function zip(entries) {
  const locals = [], centrals = [];
  let off = 0;
  for (const { name, text, deflate } of entries) {
    const raw = Buffer.from(text, "utf8"), data = deflate ? deflateRawSync(raw) : raw, nm = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, data); centrals.push(ch, nm);
    off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Synthetic qflx station 04810001 (written "4810001" in the station list, as CR2 does) and a
// neighbour; 24 complete hydrological years 1990/91…2013/14 with one known peak each, then
// 2014-01-01…2015-03-31 missing in CR2 and filled by the Explorador.
const PEAKS = [12, 31, 8, 44, 19, 15, 27, 22, 10, 52, 25, 17, 38, 11, 29, 21, 47, 9, 26, 33, 14, 49, 20, 28];
const dates = [];
for (let t = Date.UTC(1990, 3, 1); t <= Date.UTC(2015, 2, 31); t += 86_400_000) dates.push(new Date(t).toISOString().slice(0, 10));
const cr2Value = (d) => {
  if (d >= "2014-01-01") return -9999;
  const [y, m] = d.split("-").map(Number), hy = m >= 4 ? y : y - 1;
  return d === `${hy}-07-15` ? PEAKS[hy - 1990] : 1.234;
};
const header = [
  "codigo_estacion,04810001,04810005", "institucion,DGA,DGA", "fuente,dga_web,dga_web", "nombre,Estero Prueba,Vecina",
  "altura,570,600", "latitud,-31.9481,-31.95", "longitud,-71.0747,-71.06", "codigo_cuenca,48,48", "nombre_cuenca,Prueba,Prueba",
  "codigo_sub_cuenca,481,481", "nombre_sub_cuenca,Sub,Sub", "inicio_observaciones,1990-04-01,1990-04-01",
  "fin_observaciones,2013-12-31,2013-12-31", "cantidad_observaciones,8676,0", "inicio_automatica,-,-",
];
const dataTxt = [...header, ...dates.map((d) => `${d},${cr2Value(d)},-9999`)].join("\n") + "\n";
const stationsTxt = "codigo_estacion,institucion,fuente,nombre,altura,latitud,longitud,codigo_cuenca,nombre_cuenca,codigo_sub_cuenca,nombre_sub_cuenca,inicio_observaciones,fin_observaciones,cantidad_observaciones,inicio_automatica\n" +
  "4810001,DGA,dga_web,Estero Prueba,570,-31.9481,-71.0747,48,Prueba,481,Sub,1990-04-01,2013-12-31,8676,-\n" +
  "4810005,DGA,dga_web,Vecina,600,-31.95,-71.06,48,Prueba,481,Sub,1990-04-01,2013-12-31,0,-\n";
const cr2Dir = join(CACHE, "dga", "cr2");
mkdirSync(cr2Dir, { recursive: true });
writeFileSync(join(cr2Dir, "cr2_qflxDaily_2020.zip"), zip([
  { name: "cr2_qflxDaily_2020/cr2_qflxDaily_2020_stations.txt", text: stationsTxt },
  { name: "cr2_qflxDaily_2020/cr2_qflxDaily_2020.txt", text: dataTxt, deflate: true },
]));
writeFileSync(join(cr2Dir, "cr2_qflxDaily_2020.zip.json"), JSON.stringify({ file: "cr2_qflxDaily_2020.zip", sha256: "test" }));
// The Explorador: same values rounded to 0,1 on the CR2 days, plus the days CR2 lacks
const exRows = dates.map((d) => [d, cr2Value(d) === -9999 ? 2 : Math.round(cr2Value(d) * 10) / 10]);
mkdirSync(join(CACHE, "dga", "explorer", "qflx"), { recursive: true });
writeFileSync(join(CACHE, "dga", "explorer", "qflx", "04810001.json"), JSON.stringify({ code: "04810001", fetchedAt: new Date().toISOString(), sha256: "ex", rows: exRows }));
writeFileSync(join(CACHE, "dga", "explorer", "qflx-stations.json"), JSON.stringify({ fetchedAt: new Date().toISOString(), stations: [] }));

test("zip reader and CR2 column scan: BNA codes with leading zero, -9999 as missing", async () => {
  assert.match(await zipText(join(cr2Dir, "cr2_qflxDaily_2020.zip"), "cr2_qflxDaily_2020_stations.txt"), /^codigo_estacion/);
  assert.equal(bna("4810001"), "04810001");
  const s = await cr2Series("qflx", "4810001");
  assert.equal(s.found, true);
  assert.equal(s.fileEnd, "2015-03-31");
  assert.equal(s.rows.length, dates.filter((d) => d < "2014-01-01").length);
  assert.equal(s.rows.find(([d]) => d === "1993-07-15")[1], 44);
});

test("merge: CR2 governs its days, the Explorador fills the gap, agreement is measured", async () => {
  const s = await dailySeries("qflx", "04810001");
  assert.equal(s.rows.length, dates.length);
  assert.equal(s.rows.find((r) => r.date === "1999-07-15").v, 52, "peak of 1999/00");
  assert.equal(s.rows.find((r) => r.date === "2005-01-10").v, 1.234, "CR2 value, not the Explorador's 1,2");
  assert.equal(s.rows.find((r) => r.date === "2014-06-01").v, 2, "filled from the Explorador");
  assert.equal(s.provenance.overlap.agreement, 1, "rounding to 0,1 is within the tolerance");
  assert.equal(s.provenance.explorer.daysAdded, dates.filter((d) => d >= "2014-01-01").length);
  const near = await nearest("qflx", -71.0747, -31.9481, { n: 2 });
  assert.deepEqual(near.map((x) => x.code), ["04810001", "04810005"]);
});

const caseOf = (inputs) => ({ contract: "hidro/0.1", name: "Puente de prueba", structure: { type: "bridge", roadCategory: "collector" }, site: { lon: -71.0731, lat: -31.9501 }, inputs });

test("streamflow: hydrological-year maxima of the merged series and a normal fit reproduced in closed form", async () => {
  const d = tmp();
  const out = await run("streamflow", writeCase(d, caseOf({ streamflow: { station: "04810001", T: [10, 25], distribution: "normal" } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const f = out.result.frequency;
  // 1990/91…2013/14 from CR2, plus 2014/15: complete only thanks to the Explorador's days, max 2 m³/s
  assert.equal(f.n, 25);
  assert.deepEqual(f.discarded, []);
  const xs = [...PEAKS, 2];
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
  const q10 = out.result.values.find((v) => v.id === "qmd_T10").value;
  assert.ok(Math.abs(q10 - (mean + 1.2815516 * sd)) < 1e-6, `Q10 ${q10}`);
  assert.ok(out.result.flags.some((x) => x.code === "explorer_rounded"));
  assert.ok(out.result.warnings.some((w) => /máximo instantáneo/.test(w)));
  const { readFileSync } = await import("node:fs");
  const m = JSON.parse(readFileSync(out.manifestPath, "utf8"));
  assert.equal(m.externals.dga.qflx["04810001"].cr2.file, "cr2_qflxDaily_2020.zip");
});

test("stations lists the nearest gauges with distance and record; it does not choose", async () => {
  const d = tmp();
  const out = await run("stations", writeCase(d, caseOf({ stations: { variables: ["qflx"], n: 2 } })));
  assert.equal(out.ok, true, JSON.stringify(out.error));
  const rows = out.result.tables.qflx.rows;
  assert.equal(rows[0].code, "04810001");
  assert.ok(rows[0].distance_km < 1);
  assert.equal(out.result.values[0].id, "nearest_qflx_km");
});
