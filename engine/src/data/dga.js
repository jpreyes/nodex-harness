// DGA rainfall (pr) and streamflow (qflx) daily series, downloaded on demand and cached.
//
//   history:  CR2 bulk compilation of the DGA records (cr2_prDaily_2020 / cr2_qflxDaily_2020,
//             to March 2020), one ZIP per variable from https://www.cr2.cl
//   update:   CR2 Explorador Climático (https://explorador.cr2.cl), per station. Rainfall reaches
//             the present; streamflow there ends mid-2020 and is rounded to 0,1 m³/s.
//   merge:    CR2 governs every day it has; the Explorador fills the days CR2 lacks (after the
//             file ends and its gaps). Where both have data their agreement is measured and reported.
//
// The DGA's own portal (SNIA) needs a reCAPTCHA and its real-time network a login: neither is
// used. Cache: $NXH_CACHE or ~/.nxh/cache, folder dga/.

import { progress } from "../progress.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { zipStream, zipText } from "./zip.js";

const UA = "Mozilla/5.0 (compatible; nxh)";
const EXPLORER = "https://explorador.cr2.cl/request.php";
export const VARS = {
  pr: { label: "precipitación diaria", unit: "mm", base: "cr2_prDaily_2020", landing: "https://www.cr2.cl/download/cr2-prdaily-2019-zip/",
    referer: "https://www.cr2.cl/datos-de-precipitacion/", explorer: { id: "prDaily", var: "precip", stat: "sum" }, tol: (a) => 0.05 },
  qflx: { label: "caudal medio diario", unit: "m3/s", base: "cr2_qflxDaily_2020", landing: "https://www.cr2.cl/download/cr2-qflxdaily-2019-zip/",
    referer: "https://www.cr2.cl/datos-de-caudales/", explorer: { id: "qflxDaily", var: "caudal", stat: "mean" }, tol: (a) => Math.max(0.051, 0.01 * Math.abs(a)) },
};
const EXPLORER_MAX_AGE_DAYS = 30;

export const cacheRoot = () => process.env.NXH_CACHE || join(homedir(), ".nxh", "cache");
const dgaDir = (...p) => join(cacheRoot(), "dga", ...p);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
/** BNA codes: 8 digits with leading zeros ("04810001"); CR2's station list drops the zero. */
export const bna = (c) => String(c).trim().replace(/\D/g, "").padStart(8, "0");
const writeJson = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const ageDays = (iso) => (Date.now() - Date.parse(iso)) / 86_400_000;

async function get(url, referer) {
  progress("data", `descargando ${new URL(url).hostname}${new URL(url).pathname.length > 1 ? new URL(url).pathname.slice(0, 60) : ""}`);
  const res = await fetch(url, { headers: { "user-agent": UA, ...(referer ? { referer } : {}) } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ------------------------------------------------------------------ CR2 bulk files

/** Download (once) the CR2 ZIP of a variable. @param {"pr"|"qflx"} v */
export async function ensureBulk(v) {
  const V = VARS[v];
  const path = dgaDir("cr2", `${V.base}.zip`);
  const meta = `${path}.json`;
  if (existsSync(path) && statSync(path).size > 0 && existsSync(meta)) return { path, ...readJson(meta), downloaded: false };
  const html = (await get(V.landing, V.referer)).toString("utf8");
  const m = /wpdm-download-link[^>]*href=['"]([^'"]+wpdmdl=[^'"]+)['"]/.exec(html);
  if (!m) throw new Error(`CR2: no download link on ${V.landing} (the page may have changed)`);
  const bytes = await get(m[1].replace(/&amp;/g, "&"), V.landing);
  if (bytes.readUInt32LE(0) !== 0x04034b50) throw new Error(`CR2: the download for ${v} is not a ZIP`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  const info = { file: `${V.base}.zip`, sha256: sha256(bytes), bytes: bytes.length, url: V.landing, downloadedAt: new Date().toISOString() };
  writeJson(meta, info);
  return { path, ...info, downloaded: true };
}

/** Station list of the CR2 file (code, name, coordinates, basin, period). @param {"pr"|"qflx"} v */
export async function cr2Stations(v) {
  const p = dgaDir("cr2", `${v}-stations.json`);
  if (existsSync(p)) return readJson(p);
  const bulk = await ensureBulk(v);
  const lines = (await zipText(bulk.path, `${VARS[v].base}_stations.txt`)).split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(",");
  const rows = lines.slice(1).map((l) => Object.fromEntries(l.split(",").map((x, i) => [head[i], x])));
  const out = rows.map((r) => ({
    code: bna(r.codigo_estacion), name: r.nombre, institution: r.institucion, source: r.fuente,
    lat: Number(r.latitud), lon: Number(r.longitud), alt: Number(r.altura), basin: r.nombre_cuenca, subbasin: r.nombre_sub_cuenca,
    start: r.inicio_observaciones, end: r.fin_observaciones, nObs: Number(r.cantidad_observaciones),
  }));
  writeJson(p, out);
  return out;
}

/** Daily series of one station from the CR2 file (column scan, cached per station). */
export async function cr2Series(v, code) {
  code = bna(code);
  const p = dgaDir("cr2", v, `${code}.json`);
  if (existsSync(p)) return readJson(p);
  const bulk = await ensureBulk(v);
  const rl = createInterface({ input: zipStream(bulk.path, `${VARS[v].base}.txt`), crlfDelay: Infinity });
  let col = -1, i = 0, last = null;
  const rows = [];
  for await (const line of rl) {
    if (i++ === 0) {
      col = line.split(",").findIndex((x) => x.trim() === code);
      if (col < 0) { rl.close(); break; }
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2},/.test(line)) continue;
    // only the column we need: walk to the col-th comma instead of splitting 900 fields
    let a = 0;
    for (let k = 0; k < col; k++) a = line.indexOf(",", a) + 1;
    const b = line.indexOf(",", a);
    const raw = line.slice(a, b < 0 ? undefined : b);
    const date = line.slice(0, 10);
    last = date;
    const x = Number(raw);
    if (raw !== "-9999" && Number.isFinite(x)) rows.push([date, x]);
  }
  const out = { code, found: col >= 0, fileEnd: last, file: bulk.file, sha256: bulk.sha256, rows };
  writeJson(p, out);
  return out;
}

// ------------------------------------------------------------------ CR2 Explorador

const explorerOptions = (v, action, sites, start, end) => ({
  variable: { id: VARS[v].explorer.id, var: VARS[v].explorer.var, intv: action === "map" ? "year" : "daily", season: "year",
    stat: action === "map" ? "max" : VARS[v].explorer.stat, minFrac: 0 },
  time: { start, end, months: "Año completo" },
  anomaly: { enabled: false, type: "dif", rank: "no", start_year: 1980, end_year: 2010, minFrac: 70 },
  map: { stat: "max", minFrac: 0, borderColor: "7F7F7F", colorRamp: "Jet", showNaN: true, limits: { range: [5, 95], size: [4, 12], type: "prc" } },
  series: { sites, start: null, end: null },
  export: { map: "JSON", series: "CSV", view: { frame: "Vista Actual", map: "roadmap", clat: -33.5, clon: -70.6, zoom: 5, width: 400, height: 800 } },
  action: [action],
});

async function explorer(opts) {
  const bytes = await get(`${EXPLORER}?options=${encodeURIComponent(JSON.stringify(opts))}`);
  const j = JSON.parse(bytes.toString("utf8"));
  if (j.errors?.length) throw new Error(`CR2 Explorador: ${j.errors.join(", ")}`);
  return { j, sha256: sha256(bytes) };
}

/** Stations the Explorador knows for a variable (active in the last years). */
export async function explorerStations(v, { refresh = false } = {}) {
  const p = dgaDir("explorer", `${v}-stations.json`);
  if (!refresh && existsSync(p) && ageDays(readJson(p).fetchedAt) < EXPLORER_MAX_AGE_DAYS) return readJson(p).stations;
  const now = Math.floor(Date.now() / 1000);
  const { j } = await explorer(explorerOptions(v, "map", [], now - 6 * 365 * 86400, now));
  const stations = (j.map?.points ?? []).map((s) => ({
    code: /^\d+$/.test(s.id) ? bna(s.id) : s.id, name: s.name.replace(/\s*\[[^\]]*\]\s*$/, ""), institution: s.institution,
    source: s.source, lat: s.lat, lon: s.lon, alt: s.alt,
  }));
  writeJson(p, { fetchedAt: new Date().toISOString(), stations });
  return stations;
}

/** Daily series of one station from the Explorador (cached for 30 days). */
export async function explorerSeries(v, code, { refresh = false } = {}) {
  code = bna(code);
  const p = dgaDir("explorer", v, `${code}.json`);
  if (!refresh && existsSync(p) && ageDays(readJson(p).fetchedAt) < EXPLORER_MAX_AGE_DAYS) return readJson(p);
  const now = Math.floor(Date.now() / 1000);
  const { j, sha256: sha } = await explorer(explorerOptions(v, "series", [code], Date.UTC(1900, 0, 1) / 1000, now));
  const data = j.series?.series?.[0]?.data ?? [];
  const rows = data.filter(([, x]) => x !== null && Number.isFinite(x)).map(([t, x]) => [new Date(t).toISOString().slice(0, 10), x]);
  const out = { code, fetchedAt: new Date().toISOString(), sha256: sha, title: j.series?.title?.text?.trim() ?? null, rows };
  writeJson(p, out);
  return out;
}

// ------------------------------------------------------------------ catalogue and merged series

const haversine = (lon1, lat1, lon2, lat2) => {
  const r = Math.PI / 180, a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
};

/** CR2 stations plus the ones only the Explorador has (new after 2020). */
export async function catalog(v, opts = {}) {
  const cr2 = await cr2Stations(v);
  const known = new Set(cr2.map((s) => s.code));
  let extra = [];
  try {
    extra = (await explorerStations(v, opts)).filter((s) => !known.has(s.code) && s.institution === "DGA").map((s) => ({ ...s, start: null, end: null, nObs: null }));
  } catch { /* the Explorador is an update, not a requirement */ }
  return [...cr2.map((s) => ({ ...s, origin: "cr2" })), ...extra.map((s) => ({ ...s, origin: "explorer" }))];
}

/** Nearest stations of a variable to a point, with distance and years of record. */
export async function nearest(v, lon, lat, { n = 8, radius_km = Infinity } = {}) {
  return (await catalog(v))
    .map((s) => ({ ...s, distance_km: haversine(lon, lat, s.lon, s.lat), years: s.nObs ? s.nObs / 365.25 : null }))
    .filter((s) => s.distance_km <= radius_km)
    .sort((a, b) => a.distance_km - b.distance_km)
    .slice(0, n);
}

/**
 * Merged daily series: CR2 for every day it has, the Explorador after the CR2 file ends.
 * @param {"pr"|"qflx"} v @param {string} code @param {{ refresh?: boolean }} [opts]
 */
export async function dailySeries(v, code, opts = {}) {
  code = bna(code);
  const c = await cr2Series(v, code);
  let e = null, explorerError = null;
  try { e = await explorerSeries(v, code, opts); } catch (err) { explorerError = err.message; }
  if (!c.rows.length && !e?.rows.length) {
    throw new Error(`estación ${code}: sin datos de ${VARS[v].label} en CR2 ni en el Explorador${explorerError ? ` (${explorerError})` : ""}`);
  }
  const end = c.fileEnd ?? "0000-00-00";
  const cr2Map = new Map(c.rows);
  let overlap = 0, equal = 0;
  for (const [d, x] of e?.rows ?? []) {
    if (cr2Map.has(d)) { overlap++; if (Math.abs(cr2Map.get(d) - x) <= VARS[v].tol(cr2Map.get(d))) equal++; }
  }
  // the Explorador fills every day CR2 lacks: after the file ends, and gaps CR2 left before it
  const added = (e?.rows ?? []).filter(([d]) => !cr2Map.has(d));
  const fromExplorerOnly = !c.rows.length;
  const rows = (fromExplorerOnly ? e.rows : [...c.rows, ...added].sort((a, b) => (a[0] < b[0] ? -1 : 1))).map(([date, x]) => ({ date, v: x }));
  const span = (r) => (r.length ? [r[0][0], r[r.length - 1][0]] : null);
  return {
    code, rows,
    provenance: {
      cr2: { file: c.file, sha256: c.sha256, fileEnd: c.fileEnd, days: c.rows.length, span: span(c.rows) },
      explorer: e ? { url: "https://explorador.cr2.cl", fetchedAt: e.fetchedAt, sha256: e.sha256, days: e.rows.length, span: span(e.rows),
        daysAdded: fromExplorerOnly ? e.rows.length : added.length, daysAddedAfterCr2: added.filter(([d]) => d > end).length,
        ...(v === "qflx" ? { note: "el Explorador entrega caudales redondeados a 0,1 m³/s" } : {}) }
        : { error: explorerError },
      overlap: { days: overlap, agreeing: equal, agreement: overlap ? equal / overlap : null },
      explorerOnly: fromExplorerOnly,
    },
  };
}
