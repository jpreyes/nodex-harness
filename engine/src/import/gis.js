// GIS files for the reach and the basin (HIDRO-CONTRACT §4.11): KML, KMZ (Google Earth) and ESRI
// shapefiles (.shp + .dbf + .prj, loose or inside a .zip), read without dependencies into layers of
// WGS84 features. KML is WGS84 by definition; a shapefile's projection comes from its .prj (WGS84
// geographic or UTM on WGS84/SIRGAS; PSAD56 and SAD69 are detected and refused, their datum shift is
// hundreds of metres) or, without .prj, from an explicit `crs`.

import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { inflateRawSync } from "node:zlib";
import { parseCrs, fromUtm } from "../reach/geo.js";

const MAX_FEATURES = 50_000;

// ------------------------------------------------------------------ zip (in memory)

/** Entries of a ZIP buffer: [{ name, data: Buffer }]. Stored and deflate entries. */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("no es un archivo ZIP (KMZ o shapefile comprimido)");
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("ZIP: directorio central dañado");
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nl);
    p += 46 + nl + xl + cl;
    if (name.endsWith("/")) continue;
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(start, start + csize);
    if (method !== 0 && method !== 8) throw new Error(`ZIP: método de compresión ${method} no soportado (${name})`);
    out.push({ name, data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw) });
  }
  return out;
}

// ------------------------------------------------------------------ KML

const unxml = (s) => String(s ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
const tag = (s, name) => { const m = s.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`)); return m ? m[1] : null; };
const coordsOf = (s) => s.trim().split(/\s+/).filter(Boolean).map((t) => t.split(",").map(Number)).filter((c) => c.length >= 2 && c.every(Number.isFinite)).map((c) => (c.length >= 3 ? [c[0], c[1], c[2]] : [c[0], c[1]]));

function kmlGeoms(pm) {
  const out = [];
  for (const m of pm.matchAll(/<(?:\w+:)?(Point|LineString|Polygon)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1>/g)) {
    const [, type, body] = m;
    if (type === "Polygon") {
      const outer = tag(body, "outerBoundaryIs") ?? body;
      const c = coordsOf(tag(outer, "coordinates") ?? "");
      if (c.length >= 4) out.push({ type, coords: c });
    } else {
      const c = coordsOf(tag(body, "coordinates") ?? "");
      if (type === "Point" && c.length) out.push({ type, coords: c[0] });
      else if (type === "LineString" && c.length >= 2) out.push({ type, coords: c });
    }
  }
  return out;
}

/** Layers of a KML text: one per Folder (Placemarks outside folders go to the document's layer). */
export function parseKml(text, fileName = "kml") {
  const layers = new Map();
  const stack = [];
  const docName = unxml(tag(text.replace(/<(?:\w+:)?(Folder|Placemark)\b[\s\S]*$/, ""), "name")) || basename(fileName);
  const re = /<(\/?)(?:\w+:)?(Folder|Placemark)\b[^>]*>/g;
  let m;
  while ((m = re.exec(text))) {
    if (m[2] === "Folder") {
      if (m[1]) stack.pop();
      else {
        const rest = text.slice(re.lastIndex, re.lastIndex + 2000);
        const nm = rest.match(/^\s*<(?:\w+:)?name>([\s\S]*?)<\/(?:\w+:)?name>/);
        stack.push(nm ? unxml(nm[1]) : `Carpeta ${stack.length + 1}`);
      }
      continue;
    }
    if (m[1]) continue;
    const close = text.slice(re.lastIndex).search(/<\/(?:\w+:)?Placemark>/);
    if (close < 0) break;
    const pm = text.slice(re.lastIndex, re.lastIndex + close);
    re.lastIndex += close;
    const lname = stack.length ? stack.join(" / ") : docName;
    if (!layers.has(lname)) layers.set(lname, []);
    const feats = layers.get(lname);
    const props = {};
    const nm = pm.replace(/<(?:\w+:)?(Point|LineString|Polygon|MultiGeometry|ExtendedData)\b[\s\S]*?<\/(?:\w+:)?\1>/g, "");
    const name = unxml(tag(nm, "name"));
    for (const d of pm.matchAll(/<(?:\w+:)?Data\s+name="([^"]*)"[^>]*>[\s\S]*?<(?:\w+:)?value>([\s\S]*?)<\/(?:\w+:)?value>/g)) props[unxml(d[1])] = unxml(d[2]);
    for (const d of pm.matchAll(/<(?:\w+:)?SimpleData\s+name="([^"]*)"[^>]*>([\s\S]*?)<\/(?:\w+:)?SimpleData>/g)) props[unxml(d[1])] = unxml(d[2]);
    const desc = unxml(tag(nm, "description"));
    if (desc && Object.keys(props).length === 0 && desc.length < 200) props.description = desc;
    const geoms = kmlGeoms(pm);
    geoms.forEach((g, k) => feats.push({ name: geoms.length > 1 ? `${name || "sin nombre"} (${k + 1})` : name || null, ...g, props }));
    if (feats.length > MAX_FEATURES) throw new Error(`KML: más de ${MAX_FEATURES} elementos en la capa ${lname}`);
  }
  return [...layers.entries()].filter(([, f]) => f.length).map(([name, features]) => ({ name, crs: "EPSG:4326 (KML)", features: features.map((f, index) => ({ index, ...f })) }));
}

// ------------------------------------------------------------------ shapefile

/** Projection of a .prj (WKT): null for geographic WGS84/SIRGAS, a UTM zone, or an error for PSAD56/SAD69 and others. */
export function crsOfPrj(wkt) {
  const w = String(wkt ?? "").toUpperCase();
  if (/PSAD|PROVISIONAL_S(OUTH)?_AMERICAN|SAD_?1969|SAD69|SOUTH_AMERICAN_1969/.test(w)) throw new Error("proyección PSAD56 o SAD69 (datum distinto de WGS84, cientos de metros): transforme la capa a WGS84 o SIRGAS antes de importarla");
  if (!/WGS|SIRGAS|D_WGS_1984|GRS_1980|GRS 1980/.test(w)) throw new Error(`datum no reconocido en el .prj (${w.slice(0, 80)}…): se aceptan WGS84 y SIRGAS`);
  if (!w.startsWith("PROJCS")) return null;
  const z = w.match(/UTM[ _]?ZONE[ _]?(\d{1,2})[ _]?([NS])?/) ?? w.match(/UTM[ _](\d{1,2})([NS])/);
  if (!z) throw new Error(`proyección del .prj no soportada (${w.slice(0, 80)}…): se aceptan geográficas WGS84 y UTM`);
  const south = z[2] ? z[2] === "S" : /FALSE_NORTHING",\s*10000000/.test(w);
  return { zone: +z[1], south, label: `UTM ${z[1]}${south ? "S" : "N"} (${w.includes("SIRGAS") ? "SIRGAS" : "WGS84"}, del .prj)` };
}

/** Records of a .dbf (dBASE III): [{ field: value }]. */
export function parseDbf(buf) {
  const n = buf.readUInt32LE(4), hlen = buf.readUInt16LE(8), rlen = buf.readUInt16LE(10);
  const fields = [];
  for (let p = 32; p < hlen - 1 && buf[p] !== 0x0d; p += 32) {
    fields.push({ name: buf.toString("latin1", p, p + 11).replace(/\0.*$/, "").trim(), type: String.fromCharCode(buf[p + 11]), len: buf[p + 16] });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const r = hlen + i * rlen;
    if (r + rlen > buf.length) break;
    let o = r + 1;
    const rec = {};
    for (const f of fields) {
      const raw = buf.toString("latin1", o, o + f.len).trim();
      o += f.len;
      rec[f.name] = (f.type === "N" || f.type === "F") ? (raw === "" ? null : Number(raw)) : raw;
    }
    out.push(rec);
  }
  return out;
}

/** Geometries of a .shp: [{ type, coords (in the file's CRS, z when the shape has it) }] or null for null shapes. */
export function parseShp(buf) {
  if (buf.readInt32BE(0) !== 9994) throw new Error(".shp: no es un shapefile");
  const out = [];
  let p = 100;
  while (p + 8 <= buf.length) {
    const len = buf.readInt32BE(p + 4) * 2, c = p + 8;
    p = c + len;
    if (c + 4 > buf.length) break;
    const t = buf.readInt32LE(c);
    const hasZ = t === 11 || t === 13 || t === 15 || t === 18;
    if (t === 0) { out.push(null); continue; }
    if (t === 1 || t === 11 || t === 21) {
      const x = buf.readDoubleLE(c + 4), y = buf.readDoubleLE(c + 12);
      out.push({ type: "Point", coords: hasZ ? [x, y, buf.readDoubleLE(c + 20)] : [x, y] });
    } else if (t === 8 || t === 18 || t === 28) {
      const np = buf.readInt32LE(c + 36), pts = [];
      for (let k = 0; k < np; k++) pts.push([buf.readDoubleLE(c + 40 + 16 * k), buf.readDoubleLE(c + 48 + 16 * k)]);
      if (hasZ) { const zo = c + 40 + 16 * np + 16; pts.forEach((q, k) => q.push(buf.readDoubleLE(zo + 8 * k))); }
      out.push({ type: "MultiPoint", coords: pts });
    } else if ([3, 5, 13, 15, 23, 25].includes(t)) {
      const nparts = buf.readInt32LE(c + 36), np = buf.readInt32LE(c + 40);
      const parts = [];
      for (let k = 0; k < nparts; k++) parts.push(buf.readInt32LE(c + 44 + 4 * k));
      const po = c + 44 + 4 * nparts, pts = [];
      for (let k = 0; k < np; k++) pts.push([buf.readDoubleLE(po + 16 * k), buf.readDoubleLE(po + 8 + 16 * k)]);
      if (hasZ) { const zo = po + 16 * np + 16; pts.forEach((q, k) => q.push(buf.readDoubleLE(zo + 8 * k))); }
      const rings = parts.map((s, k) => pts.slice(s, k + 1 < parts.length ? parts[k + 1] : np));
      const poly = t % 10 === 5;
      out.push({ type: poly ? "Polygon" : "LineString", coords: rings[0], ...(rings.length > 1 ? { parts: rings.length } : {}) });
    } else throw new Error(`.shp: tipo de geometría ${t} no soportado`);
    if (out.length > MAX_FEATURES) throw new Error(`.shp: más de ${MAX_FEATURES} elementos`);
  }
  return out;
}

const looksGeographic = (geoms) => geoms.every((g) => !g || (Array.isArray(g.coords[0]) ? g.coords : [g.coords]).every((c) => Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90));

/** A shapefile layer from its parts; coordinates converted to WGS84. */
function shapefileLayer(name, shp, dbf, prj, crsHint, warnings) {
  const geoms = parseShp(shp);
  const recs = dbf ? parseDbf(dbf) : [];
  let crs, label;
  if (prj != null) { crs = crsOfPrj(prj); label = crs ? crs.label : "WGS84 geográficas (del .prj)"; }
  else if (crsHint != null) { crs = parseCrs(crsHint); label = crs ? `${crs.label} (indicado, sin .prj)` : "WGS84 geográficas (indicado, sin .prj)"; }
  else if (looksGeographic(geoms)) { crs = null; label = "WGS84 geográficas (supuesto: sin .prj, coordenadas en grados)"; warnings.push(`${name}: sin .prj; se suponen coordenadas geográficas WGS84 por su rango`); }
  else throw new Error(`${name}: sin .prj y con coordenadas proyectadas; indique el sistema (p. ej. EPSG:32719)`);
  const conv = (c) => (crs ? [...fromUtm(c[0], c[1], crs), ...(c.length > 2 ? [c[2]] : [])] : c);
  const features = [];
  geoms.forEach((g, i) => {
    if (!g) return;
    const props = recs[i] ?? {};
    const nm = props.NAME ?? props.Name ?? props.name ?? props.NOMBRE ?? props.Nombre ?? props.ID ?? props.id ?? null;
    if (g.type === "MultiPoint") g.coords.forEach((c, k) => features.push({ index: features.length, name: nm != null ? `${nm} (${k + 1})` : null, type: "Point", coords: conv(c), props, record: i }));
    else features.push({ index: features.length, name: nm != null ? String(nm) : null, type: g.type, coords: g.type === "Point" ? conv(g.coords) : g.coords.map(conv), props, record: i, ...(g.parts ? { parts: g.parts } : {}) });
  });
  if (geoms.some((g) => g?.parts > 1)) warnings.push(`${name}: elementos de varias partes; se usa la primera`);
  return { name, crs: label, features };
}

/**
 * Layers of a GIS file, in WGS84: [{ name, crs, features: [{ index, name, type: Point|LineString|Polygon, coords, props }] }].
 * Points keep z as a third coordinate when the file has it.
 * @param {string} path @param {{ crs?: string, name?: string }} [opts] crs: projection of a shapefile without .prj
 * @returns {{ format: string, layers: any[], warnings: string[] }}
 */
export function readGis(path, opts = {}) {
  const name = opts.name ?? basename(path);
  const ext = extname(name).toLowerCase();
  const buf = readFileSync(path);
  const warnings = [];
  if (ext === ".kml") return { format: "kml", layers: parseKml(buf.toString("utf8"), name), warnings };
  if (ext === ".kmz" || ext === ".zip") {
    const entries = unzip(buf);
    const kml = entries.find((e) => /(^|\/)doc\.kml$/i.test(e.name)) ?? entries.find((e) => /\.kml$/i.test(e.name));
    if (kml) return { format: "kmz", layers: parseKml(kml.data.toString("utf8"), name), warnings };
    const shps = entries.filter((e) => /\.shp$/i.test(e.name));
    if (!shps.length) throw new Error(`${name}: el ZIP no trae un .kml ni un .shp`);
    const sib = (e, x) => entries.find((o) => o.name.toLowerCase() === e.name.slice(0, -4).toLowerCase() + x);
    const layers = shps.map((e) => shapefileLayer(basename(e.name, extname(e.name)), e.data, sib(e, ".dbf")?.data, sib(e, ".prj")?.data.toString("latin1"), opts.crs, warnings));
    return { format: "shapefile", layers, warnings };
  }
  if (ext === ".shp") {
    const base = path.slice(0, -4);
    const tryRead = (x) => { for (const e of [x, x.toUpperCase()]) { try { return readFileSync(base + e); } catch { /* next */ } } return null; };
    const prj = tryRead(".prj");
    return { format: "shapefile", layers: [shapefileLayer(basename(name, ext), buf, tryRead(".dbf"), prj ? prj.toString("latin1") : null, opts.crs, warnings)], warnings };
  }
  throw new Error(`${name}: formato no soportado (KML, KMZ, .shp o .zip con un shapefile)`);
}

/** One feature of a read file by layer name and index (throws with the choices when missing). */
export function pickFeature(gis, layer, index) {
  const l = gis.layers.find((x) => x.name === layer) ?? (layer == null && gis.layers.length === 1 ? gis.layers[0] : null);
  if (!l) throw new Error(`capa "${layer}" no está en el archivo (capas: ${gis.layers.map((x) => x.name).join(", ")})`);
  if (index == null) return { layer: l, feature: null };
  const f = l.features.find((x) => x.index === index);
  if (!f) throw new Error(`la capa ${l.name} no tiene el elemento ${index}`);
  return { layer: l, feature: f };
}
