// Survey points for the reach sections (HIDRO-CONTRACT §4.11): a table of points (CSV, or the first
// sheet of an .xlsx) with x, y, z in UTM or lon, lat, z, or the points of a GIS layer (KML/KMZ/shapefile,
// z from the coordinate or from an attribute). Each section is cut from the points within a buffer of
// its line: projected onto the line, sorted by the distance along it, with the gaps reported.

import { readFileSync } from "node:fs";
import { extname, basename } from "node:path";
import { unzip, readGis } from "../import/gis.js";
import { parseCrs, toUtm, utmZoneOf, fromUtm, project, cumLength } from "./geo.js";

const num = (v) => typeof v === "number" && Number.isFinite(v);
const COLS = {
  x: /^(x|e|este|east|easting|coord_?x|utm_?e|utm_?x)$/i,
  y: /^(y|n|norte|north|northing|coord_?y|utm_?n|utm_?y)$/i,
  lon: /^(lon|long|lng|longitud|longitude)$/i,
  lat: /^(lat|latitud|latitude)$/i,
  z: /^(z|cota|elev|elevacion|elevación|elevation|h|altura|alt|height)$/i,
};

/** Rows of the first sheet of an .xlsx (shared strings and numbers; formulas by their cached value). */
export function xlsxRows(buf) {
  const entries = unzip(buf);
  const get = (n) => entries.find((e) => e.name === n)?.data.toString("utf8");
  const wb = get("xl/workbook.xml") ?? "";
  const rels = get("xl/_rels/workbook.xml.rels") ?? "";
  const rid = wb.match(/<sheet\b[^>]*r:id="([^"]+)"/)?.[1];
  const target = rid ? rels.match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`))?.[1] ?? rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`))?.[1] : null;
  const sheet = get(target ? `xl/${target.replace(/^\/?xl\//, "")}` : "xl/worksheets/sheet1.xml") ?? get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("xlsx: no se encontró la primera hoja");
  const unx = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const shared = [...(get("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unx([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  const colIdx = (ref) => { let c = 0; for (const ch of ref.replace(/\d+$/, "")) c = c * 26 + (ch.charCodeAt(0) - 64); return c - 1; };
  const rows = [];
  for (const r of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = c[1].match(/r="([A-Z]+\d+)"/)?.[1], t = c[1].match(/t="(\w+)"/)?.[1], body = c[2] ?? "";
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      const val = t === "s" ? shared[Number(v)] : t === "inlineStr" ? unx([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join("")) : t === "str" ? unx(v ?? "") : v != null ? Number(v) : "";
      row[ref ? colIdx(ref) : row.length] = val;
    }
    rows.push(Array.from(row, (x) => x ?? ""));
  }
  return rows;
}

/** Rows of a CSV/TXT text: delimiter `;`, tab, `,` or spaces; with `;` or tab the decimal may be a comma. */
export function csvRows(text) {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  const first = lines[0] ?? "";
  const delim = first.includes(";") ? ";" : first.includes("\t") ? "\t" : first.includes(",") ? "," : /\s+/;
  return lines.map((l) => l.split(delim).map((c) => {
    const t = c.trim().replace(/^"(.*)"$/, "$1");
    const n = Number(delim === "," ? t : t.replace(",", "."));
    return t !== "" && Number.isFinite(n) ? n : t;
  }));
}

/**
 * Points of a table: header names (x/este, y/norte, z/cota, lon, lat) or `columns` { x, y, z } (0-based
 * indices, or lon/lat instead of x/y). Without header nor columns, three numeric columns are x, y, z.
 * Returns { points: [{ x, y, z }] in the table's CRS, geographic, columns, assumed, skipped }.
 */
export function tablePoints(rows, columns) {
  const head = rows[0] ?? [];
  const hasHeader = head.some((c) => typeof c === "string" && c !== "");
  let map = null, assumed = false;
  if (columns) map = columns;
  else if (hasHeader) {
    const find = (re) => { const i = head.findIndex((h) => typeof h === "string" && re.test(h.trim())); return i < 0 ? null : i; };
    map = { x: find(COLS.x), y: find(COLS.y), lon: find(COLS.lon), lat: find(COLS.lat), z: find(COLS.z) };
    if (map.lon != null && map.lat != null) map = { lon: map.lon, lat: map.lat, z: map.z };
    else map = { x: map.x, y: map.y, z: map.z };
  } else {
    const numCols = (rows[0] ?? []).map((c, i) => (num(c) ? i : null)).filter((i) => i != null);
    if (numCols.length !== 3) throw new Error(`la tabla no tiene encabezado y tiene ${numCols.length} columnas numéricas: indique columns { x, y, z } (0 = primera columna)`);
    map = { x: numCols[0], y: numCols[1], z: numCols[2] };
    assumed = true;
  }
  const geographic = map.lon != null;
  const [cx, cy] = geographic ? [map.lon, map.lat] : [map.x, map.y];
  if (cx == null || cy == null || map.z == null) throw new Error(`columnas no reconocidas en el encabezado (${head.join(", ")}): use x/este, y/norte, z/cota o lon, lat, z, o indique columns`);
  const points = [];
  let skipped = 0;
  for (const r of rows.slice(hasHeader && !columns ? 1 : 0)) {
    const x = r[cx], y = r[cy], z = r[map.z];
    if (num(x) && num(y) && num(z)) points.push({ x, y, z }); else skipped++;
  }
  return { points, geographic, columns: map, assumed, skipped };
}

/**
 * Survey points of a file in WGS84 + z, with what was read. CSV/TXT/XLSX tables need `crs` for x, y
 * (e.g. "EPSG:32719") or lon/lat columns; GIS files give their own CRS, and `layer` and `zField` pick
 * the point layer and the elevation attribute when the points carry no z.
 * @param {string} path @param {{ crs?: string, columns?: any, layer?: string, zField?: string, name?: string }} opts
 */
export function readSurvey(path, opts = {}) {
  const name = opts.name ?? basename(path);
  const ext = extname(name).toLowerCase();
  if ([".kml", ".kmz", ".shp", ".zip"].includes(ext)) {
    const g = readGis(path, { crs: opts.crs, name });
    const layers = opts.layer != null ? g.layers.filter((l) => l.name === opts.layer) : g.layers.filter((l) => l.features.some((f) => f.type === "Point"));
    if (!layers.length) throw new Error(opts.layer != null ? `capa "${opts.layer}" no está en ${name} (capas: ${g.layers.map((l) => l.name).join(", ")})` : `${name} no tiene puntos`);
    const pts = [];
    let skipped = 0;
    for (const l of layers) for (const f of l.features.filter((x) => x.type === "Point")) {
      const zf = opts.zField != null ? Number(String(f.props?.[opts.zField] ?? "").replace(",", ".")) : f.coords[2];
      if (num(zf)) pts.push({ lon: f.coords[0], lat: f.coords[1], z: zf }); else skipped++;
    }
    if (!pts.length) throw new Error(`${name}: los puntos no traen cota${opts.zField ? ` en el campo ${opts.zField}` : " en la coordenada z; indique zField (el atributo con la cota)"}`);
    return { points: pts, skipped, crs: layers[0].crs, read: { format: g.format, layers: layers.map((l) => l.name), zField: opts.zField ?? "z de la coordenada" }, warnings: g.warnings };
  }
  const buf = readFileSync(path);
  const rows = ext === ".xlsx" ? xlsxRows(buf) : csvRows(buf.toString("utf8"));
  const t = tablePoints(rows, opts.columns);
  const crs = t.geographic ? null : parseCrs(opts.crs);
  if (!t.geographic && !crs) throw new Error("tabla con x, y: indique el sistema de coordenadas (crs, p. ej. \"EPSG:32719\" o \"UTM 19S\")");
  if (crs) {
    const bad = t.points.find((p) => p.x > 1e6 && p.y < 1e6);
    if (bad) throw new Error(`la columna x parece norte y la y parece este (${bad.x}, ${bad.y}): revise el orden de columnas`);
  }
  const points = t.points.map((p) => (crs ? (() => { const [lon, lat] = fromUtm(p.x, p.y, crs); return { lon, lat, z: p.z, x: p.x, y: p.y }; })() : { lon: p.x, lat: p.y, z: p.z }));
  return { points, skipped: t.skipped, crs: crs ? crs.label : "WGS84 lon/lat", zone: crs, read: { format: ext === ".xlsx" ? "xlsx (primera hoja)" : "csv", columns: t.columns, columnsAssumed: t.assumed }, warnings: t.assumed ? ["sin encabezado: las tres columnas numéricas se leyeron como x, y, z"] : [] };
}

/**
 * Cut each section line from the points: those within `buffer_m` of the line (and between its ends) are
 * projected onto it (points beyond the ends are left out); s is the distance from the line's first point (left bank). Coincident stations
 * (within 1 cm) keep the point closest to the line.
 * @param {{ lon: number, lat: number, z: number, x?: number, y?: number }[]} points
 * @param {{ id: string, line: number[][] }[]} sections
 * @param {{ buffer_m?: number, zone?: { zone: number, south: boolean } | null }} opts zone: the survey's UTM (its x, y are used as given)
 */
export function cutSections(points, sections, { buffer_m = 5, zone = null } = {}) {
  const z0 = zone ?? utmZoneOf(sections[0].line[0][0], sections[0].line[0][1]);
  const P = points.map((p) => (zone && num(p.x) ? [p.x, p.y, p.z] : (() => { const u = toUtm(p.lon, p.lat, z0); return [u.x, u.y, p.z]; })()));
  return sections.map((sec) => {
    const L = sec.line.map(([lon, lat]) => { const u = toUtm(lon, lat, z0); return [u.x, u.y]; });
    const c = cumLength(L), len = c[c.length - 1];
    const bx0 = Math.min(...L.map((q) => q[0])) - buffer_m, bx1 = Math.max(...L.map((q) => q[0])) + buffer_m;
    const by0 = Math.min(...L.map((q) => q[1])) - buffer_m, by1 = Math.max(...L.map((q) => q[1])) + buffer_m;
    const near = [];
    for (const p of P) {
      if (p[0] < bx0 || p[0] > bx1 || p[1] < by0 || p[1] > by1) continue;
      const pr = project(L, p);
      if (Math.abs(pr.offset) <= buffer_m && pr.t > 1e-6 && pr.t < len - 1e-6) near.push({ s: pr.t, z: p[2], off: Math.abs(pr.offset) });
    }
    near.sort((a, b) => a.s - b.s);
    const pts = [];
    for (const q of near) {
      const last = pts[pts.length - 1];
      if (last && q.s - last.s < 0.01) { if (q.off < last.off) pts[pts.length - 1] = q; } else pts.push(q);
    }
    const ss = pts.map((q) => q.s);
    const gaps = ss.length ? [ss[0], ...ss.slice(1).map((s, i) => s - ss[i]), len - ss[ss.length - 1]] : [len];
    return {
      id: sec.id, line: sec.line, length_m: +len.toFixed(3),
      pts: pts.map((q) => ({ s: +q.s.toFixed(3), z: +q.z.toFixed(3) })),
      n_points: pts.length, max_gap_m: +Math.max(...gaps).toFixed(2), coverage: ss.length ? [+ss[0].toFixed(2), +ss[ss.length - 1].toFixed(2)] : null,
      mean_offset_m: pts.length ? +(pts.reduce((a, q) => a + q.off, 0) / pts.length).toFixed(2) : null,
    };
  });
}
