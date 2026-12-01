// CAD plans for the terrain op (HIDRO-CONTRACT §4.12): DWG → DXF through AutoCAD's console
// (accoreconsole.exe) and reading the DXF with koi-flow's parser (js/koi/bati/dxf.js, imported, not
// copied). A converted DXF is kept in the case's .nxh/cad/ folder, keyed by the DWG's SHA-256, with
// a small JSON record of the conversion, so a run can cite the DWG and the DXF it actually read.

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { importKoi } from "../koi.js";

export const DXF_MODULE = "js/koi/bati/dxf.js";
const CONVERT_TIMEOUT_MS = 180_000;

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * The AutoCAD core console: NXH_ACCORECONSOLE, else the newest "AutoCAD 20xx" folder under the
 * Program Files Autodesk folders. Returns { path, version, from } or null.
 */
export function findAccoreconsole() {
  const env = process.env.NXH_ACCORECONSOLE;
  if (env) return existsSync(env) ? { path: env, version: env.match(/AutoCAD (\d{4})/i)?.[1] ?? null, from: "NXH_ACCORECONSOLE" } : null;
  if (process.platform !== "win32") return null;
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, "C:\\Program Files"].filter(Boolean).map((p) => join(p, "Autodesk"));
  const found = [];
  for (const root of [...new Set(roots)]) {
    if (!existsSync(root)) continue;
    let dirs = [];
    try { dirs = readdirSync(root); } catch { continue; }
    for (const d of dirs) {
      const m = d.match(/^AutoCAD (\d{4})$/i);
      const exe = join(root, d, "accoreconsole.exe");
      if (m && existsSync(exe)) found.push({ path: exe, version: m[1], from: "auto" });
    }
  }
  found.sort((a, b) => Number(b.version) - Number(a.version));
  return found[0] ?? null;
}

export const NO_CONVERTER = "no se encontró AutoCAD (accoreconsole.exe) para convertir el DWG: expórtelo a DXF en AutoCAD o en el programa CAD (comando SAVEAS o DXFOUT, formato DXF ASCII) y suba el .dxf, o indique la ruta de accoreconsole.exe en NXH_ACCORECONSOLE";

/** Kill a process tree we started (accoreconsole waits forever on a wrong prompt). */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}

/**
 * Run accoreconsole on one drawing with a script. Resolves { code, log } or rejects on timeout (the
 * process tree is killed). The script is ASCII with CRLF line ends, as the console expects.
 * @param {string} exe @param {string} input @param {string[]} lines @param {{ timeoutMs?: number, cwd: string }} opts
 */
export function runConsole(exe, input, lines, { timeoutMs = CONVERT_TIMEOUT_MS, cwd }) {
  const scr = join(cwd, "nxh.scr");
  writeFileSync(scr, Buffer.from(lines.join("\r\n") + "\r\n", "ascii"));
  return new Promise((resolveP, reject) => {
    const child = spawn(exe, ["/i", input, "/s", scr, "/l", "es-ES"], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let log = "";
    child.stdout.on("data", (c) => { log += c.toString("utf16le").replace(/\0/g, ""); });
    child.stderr.on("data", (c) => { log += c.toString(); });
    const timer = setTimeout(() => {
      killTree(child.pid);
      reject(Object.assign(new Error(`accoreconsole no terminó en ${Math.round(timeoutMs / 1000)} s (proceso detenido)`), { log }));
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`no se pudo iniciar accoreconsole: ${e.message}`)); });
    child.on("close", (code) => { clearTimeout(timer); resolveP({ code, log }); });
  });
}

/** A scratch folder whose path is plain ASCII (the console script must be ASCII). */
function asciiScratch() {
  const base = /^[\x20-\x7e]+$/.test(tmpdir()) ? tmpdir() : (process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp");
  return mkdtempSync(join(base, "nxh-cad-"));
}

/**
 * DWG → DXF (AutoCAD 2018 ASCII DXF, 16 decimals) with the AutoCAD console. The DXF goes to
 * `<cacheDir>/<sha16>.dxf` with `<sha16>.json` (source file, its SHA-256, the DXF's SHA-256, the
 * console and the date); an existing conversion of the same DWG bytes is reused.
 * @param {string} dwgPath @param {{ cacheDir: string, label?: string, timeoutMs?: number, console?: { path: string, version: string|null, from: string } | null }} opts
 * @returns {Promise<{ dxfPath: string, record: any, reused: boolean }>}
 */
export async function convertDwg(dwgPath, { cacheDir, label, timeoutMs, console: acc } = {}) {
  const bytes = readFileSync(dwgPath);
  const dwgSha = sha256(bytes);
  if (bytes.subarray(0, 4).toString("latin1") !== "AC10") throw new Error(`${label ?? basename(dwgPath)}: no es un DWG (no empieza con AC10xx)`);
  mkdirSync(cacheDir, { recursive: true });
  const key = dwgSha.slice(0, 16);
  const dxfPath = join(cacheDir, `${key}.dxf`), recPath = join(cacheDir, `${key}.json`);
  if (existsSync(dxfPath) && existsSync(recPath)) {
    const record = JSON.parse(readFileSync(recPath, "utf8"));
    if (record.source_sha256 === dwgSha && record.dxf_sha256 === sha256(readFileSync(dxfPath))) return { dxfPath, record, reused: true };
  }
  const exe = acc === undefined ? findAccoreconsole() : acc;
  if (!exe) throw Object.assign(new Error(NO_CONVERTER), { code: "no_converter" });
  const work = asciiScratch();
  try {
    const inDwg = join(work, "in.dwg"), outDxf = join(work, "out.dxf");
    copyFileSync(dwgPath, inDwg);
    const r = await runConsole(exe.path, inDwg, ["_.FILEDIA 0", `_.DXFOUT "${outDxf}" V 2018 16`, "_.QUIT Y"], { timeoutMs, cwd: work });
    if (!existsSync(outDxf) || statSync(outDxf).size < 100) {
      const tail = r.log.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-4).join(" | ");
      throw new Error(`accoreconsole no escribió el DXF (código ${r.code})${tail ? `: ${tail}` : ""}`);
    }
    copyFileSync(outDxf, dxfPath);
    const record = {
      source: label ?? basename(dwgPath), source_sha256: dwgSha, dxf: basename(dxfPath), dxf_sha256: sha256(readFileSync(dxfPath)),
      converter: { program: "accoreconsole", version: exe.version, from: exe.from, command: "DXFOUT V 2018 16" }, at: new Date().toISOString(),
    };
    writeFileSync(recPath, JSON.stringify(record, null, 2) + "\n");
    return { dxfPath, record, reused: false };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** DXF bytes → text: UTF-8, or Latin-1 when UTF-8 leaves replacement characters (old CAD exports). */
export function dxfText(buf) {
  const u = buf.toString("utf8");
  return (u.match(/\uFFFD/g) ?? []).length > 20 ? buf.toString("latin1") : u;
}

/** Does this look like an ASCII DXF? (binary DXF and DWG are refused with a clear message) */
export function checkDxf(buf, label) {
  const head = buf.subarray(0, 22).toString("latin1");
  if (head.startsWith("AutoCAD Binary DXF")) throw new Error(`${label}: DXF binario; expórtelo como DXF ASCII`);
  if (head.startsWith("AC10")) throw new Error(`${label}: es un DWG con extensión .dxf`);
  const t = buf.subarray(0, 4096).toString("latin1");
  if (!/^\s*0\s*\r?\n\s*SECTION/m.test(t) && !/\n\s*0\s*\r?\n\s*SECTION/.test(t)) throw new Error(`${label}: no parece un DXF ASCII (no tiene SECTION)`);
}

let dxfMod = null;
/** koi-flow's DXF parser. */
export async function dxfModule() {
  dxfMod ??= await importKoi(DXF_MODULE);
  return dxfMod;
}

/**
 * Read a CAD plan: a .dxf as is, a .dwg converted first (cached in cacheDir). Returns the parsed
 * DXF (koi-flow's { entidades, capas, bbox }) and the provenance of the bytes read.
 * @param {string} absPath @param {{ cacheDir: string, label: string, timeoutMs?: number }} opts
 */
export async function readCad(absPath, { cacheDir, label, timeoutMs }) {
  const ext = extname(absPath).toLowerCase();
  if (![".dxf", ".dwg"].includes(ext)) throw new Error(`${label}: el plano debe ser .dwg o .dxf`);
  const src = readFileSync(absPath);
  const source = { file: label, sha256: sha256(src), format: ext.slice(1) };
  let dxfBuf = src, conversion = null;
  if (ext === ".dwg") {
    const c = await convertDwg(absPath, { cacheDir, label, timeoutMs });
    dxfBuf = readFileSync(c.dxfPath);
    conversion = { ...c.record, reused: c.reused, dxf_file: c.dxfPath };
  } else checkDxf(src, label);
  const { parseDXF } = await dxfModule();
  const text = dxfText(dxfBuf);
  const raw = parseDXF(text);
  const extras = scanExtras(text);
  // `parsed`: koi-flow's reading plus blocks with elevation, polyface meshes and labelled elevation texts
  return { parsed: withExtras(raw, extras), raw, extras, source, conversion, dxf_sha256: sha256(dxfBuf), dxf_bytes: dxfBuf.length };
}

/** Layer inventory for the engineer: entity counts by type, how many vertices carry z, z range. */
export function inventory(parsed) {
  return Object.values(parsed.capas).map((c) => ({
    name: c.nombre, entities: c.n,
    types: Object.fromEntries(Object.entries(c.tipos).map(([k, v]) => [{ polilinea: "polyline", punto: "point", linea: "line", cara: "3dface", texto: "text", bloque: "block" }[k] ?? k, v])),
    vertices: c.nZ, withZ: c.conZ, zShare: c.nZ ? +(c.conZ / c.nZ).toFixed(3) : 0,
    zmin: Number.isFinite(c.minZ) ? +c.minZ.toFixed(3) : null, zmax: Number.isFinite(c.maxZ) ? +c.maxZ.toFixed(3) : null,
    elevationText: !!c.esCota,
    ...(parsed.blocks?.[c.nombre] ? { blocks: blockInfo(parsed.blocks[c.nombre]) } : {}),
    ...(c.mallas ? { polyfaceFaces: c.mallas } : {}),
  })).sort((a, b) => b.entities - a.entities);
}

const blockInfo = (b) => ({
  count: b.count, withZ: b.used, from: b.from, mismatch: b.mismatch,
  names: Object.entries(b.names).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k]) => k),
  tags: Object.entries(b.tags).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k]) => k),
});

// ------------------------------------------------------------------ what koi-flow's parser leaves out
// koi-flow reads LWPOLYLINE, POLYLINE/VERTEX, POINT, LINE, 3DFACE, TEXT and MTEXT. Topographic plans also
// carry survey points as blocks (INSERT, often "PTO" or "COTA") whose elevation is an attribute (ATTRIB
// "COTA", "Z", "ELEV"…) or the insertion z, and TIN surfaces as polyface meshes (POLYLINE flag 64), which
// koi-flow would read as a polyline through the face records. These are read here, from the same DXF
// text, and merged into the parsed plan (withExtras).

/** Attribute tags read as an elevation (case-insensitive); terrain.cad.block_z_tag names another one. */
export const Z_TAG_RE = /^(cota|cotas|cota_?t|cota_?terreno|z|elev|elevacion|elevación|elevation|altura|alt|nivel|nt|n\.t\.?)$/i;
/** Block names of survey points: their insertion z is the elevation when no attribute gives it. */
export const POINT_BLOCK_RE = /^(pto|ptos|pt|pts|punto|puntos|point|points|cota|cotas|nivel|topo|lev|levantamiento)([\s_\-.\d]|$)/i;

/** An elevation written as text: "24.35", "24,35", "+24.35 m", "Cota 24.35", "NT=24,35", "z: 24.35". */
export function parseElevation(s) {
  if (typeof s !== "string") return NaN;
  const t = s.replace(/\\[A-Za-z][^;\\]*;/g, "").replace(/[{}]/g, "").trim();
  const m = t.match(/^(?:(?:cota|c\.|n\.?\s?t\.?|z|elev\.?|elevaci[oó]n|h)\s*[:=]?\s*)?([+-]?\d+(?:[.,]\d+)?)\s*(?:m|msnm|m\.s\.n\.m\.?)?$/i);
  return m ? Number(m[1].replace(",", ".")) : NaN;
}

/**
 * Block references and polyface meshes of the ENTITIES section of a DXF text. Returns
 * { inserts: [{ layer, block, x, y, z, attribs: [{ tag, value }] }], polyfaces: [{ layer, vertices, faces, records }] }.
 * @param {string} text
 */
export function scanExtras(text) {
  const out = { inserts: [], polyfaces: [] };
  if (!/\n\s*(INSERT|POLYLINE)\s*\r?\n/.test(text)) return out;
  const lines = text.split(/\r\n|\r|\n/);
  let i = 0;
  for (let k = 0; k + 1 < lines.length; k += 1) if (lines[k].trim() === "2" && lines[k + 1].trim() === "ENTITIES") { i = k + 2; break; }
  let rec = null;
  const recs = [];
  for (; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) { i -= 1; continue; }
    const v = lines[i + 1];
    if (code === 0) {
      const t = v.trim();
      if (t === "ENDSEC" || t === "EOF") break;
      rec = { type: t, c: new Map() };
      recs.push(rec);
    } else if (rec && !rec.c.has(code)) rec.c.set(code, v);
  }
  const n = (r, c, d = NaN) => { const x = parseFloat(r.c.get(c)); return Number.isFinite(x) ? x : d; };
  const lay = (r) => (r.c.get(8) ?? "0").trim();
  for (let k = 0; k < recs.length; k++) {
    const r = recs[k];
    if (r.type === "INSERT") {
      const neg = n(r, 230, 1) < 0; // extrusion (0, 0, −1): mirrored OCS
      const ins = { layer: lay(r), block: (r.c.get(2) ?? "").trim(), x: (neg ? -1 : 1) * n(r, 10, 0), y: n(r, 20, 0), z: (neg ? -1 : 1) * n(r, 30, 0), attribs: [] };
      if (n(r, 66, 0) === 1) {
        for (k++; k < recs.length && recs[k].type === "ATTRIB"; k++) ins.attribs.push({ tag: (recs[k].c.get(2) ?? "").trim(), value: (recs[k].c.get(1) ?? "").trim() });
        if (k < recs.length && recs[k].type !== "SEQEND") k--;
      }
      if (Number.isFinite(ins.x) && Number.isFinite(ins.y)) out.inserts.push(ins);
    } else if (r.type === "POLYLINE" && (n(r, 70, 0) & 64)) {
      const pf = { layer: lay(r), vertices: [], faces: [], records: 0 };
      for (k++; k < recs.length && recs[k].type === "VERTEX"; k++) {
        const v = recs[k], fl = n(v, 70, 0);
        pf.records++;
        if ((fl & 128) && (fl & 64)) pf.vertices.push({ x: n(v, 10), y: n(v, 20), z: n(v, 30, 0) });
        else if (fl & 128) {
          const idx = [71, 72, 73, 74].map((c) => Math.abs(n(v, c, 0))).filter((x) => x > 0);
          if (idx.length >= 3) pf.faces.push(idx.map((x) => x - 1));
        }
      }
      if (k < recs.length && recs[k].type !== "SEQEND") k--;
      out.polyfaces.push(pf);
    }
  }
  return out;
}

/** Layer statistics as koi-flow's parseDXF builds them (plus the blocks and meshes read here). */
function layerStats(entidades) {
  const capas = {};
  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity, minz = Infinity, maxz = -Infinity;
  for (const e of entidades) {
    const c = capas[e.capa] || (capas[e.capa] = { nombre: e.capa, n: 0, tipos: {}, conZ: 0, nZ: 0, minZ: Infinity, maxZ: -Infinity });
    c.n++; c.tipos[e.tipo] = (c.tipos[e.tipo] || 0) + 1;
    if (e.malla) c.mallas = (c.mallas || 0) + 1;
    for (const p of e.puntos) {
      if (Number.isFinite(p.x)) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); }
      if (Number.isFinite(p.y)) { miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y); }
      if (Number.isFinite(p.z)) {
        minz = Math.min(minz, p.z); maxz = Math.max(maxz, p.z);
        if (p.z !== 0) { c.conZ++; c.minZ = Math.min(c.minZ, p.z); c.maxZ = Math.max(c.maxZ, p.z); }
        c.nZ++;
      }
    }
    if (e.tipo === "texto" && Number.isFinite(e.valor)) c.esCota = true;
  }
  return { capas, bbox: { minx, maxx, miny, maxy, minz, maxz } };
}

/**
 * The parsed plan with what koi-flow's parser leaves out: block references with an elevation become
 * points (tipo "punto", bloque: name), polyface meshes become 3D faces (tipo "cara", malla: true) in place
 * of koi-flow's polyline through the face records, labelled elevation texts ("Cota 24.35") get their
 * value. Block references are listed by layer (`blocks`) with their names, attribute tags and how many
 * gave an elevation.
 * @param {any} parsed koi-flow parseDXF output @param {{ inserts: any[], polyfaces: any[] } | null} extras
 * @param {{ blockZTag?: string }} [o] the attribute that carries the elevation (default: Z_TAG_RE)
 */
export function withExtras(parsed, extras, o = {}) {
  const ent = [];
  const tagRe = o.blockZTag ? new RegExp(`^${o.blockZTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") : Z_TAG_RE;
  const pfs = [...(extras?.polyfaces ?? [])];
  for (const e of parsed.entidades) {
    if (e.tipo === "polilinea" && pfs.length) {
      const j = pfs.findIndex((pf) => pf.layer === e.capa && pf.records === e.puntos.length && pf.vertices.length && Math.abs(e.puntos[0].x - pf.vertices[0].x) < 1e-6 && Math.abs(e.puntos[0].y - pf.vertices[0].y) < 1e-6);
      if (j >= 0) {
        const pf = pfs.splice(j, 1)[0];
        for (const f of pf.faces) { const p = f.map((i) => pf.vertices[i]).filter(Boolean); if (p.length >= 3) ent.push({ tipo: "cara", capa: pf.layer, puntos: p, malla: true }); }
        continue;
      }
    }
    if (e.tipo === "texto" && !Number.isFinite(e.valor)) { const v = parseElevation(e.texto); if (Number.isFinite(v)) { ent.push({ ...e, valor: v, rotulada: true }); continue; } }
    ent.push(e);
  }
  const blocks = {};
  for (const b of extras?.inserts ?? []) {
    const B = blocks[b.layer] || (blocks[b.layer] = { count: 0, used: 0, names: {}, tags: {}, from: { attribute: 0, insertion: 0 }, mismatch: 0 });
    B.count++; B.names[b.block] = (B.names[b.block] || 0) + 1;
    for (const a of b.attribs) B.tags[a.tag] = (B.tags[a.tag] || 0) + 1;
    const at = b.attribs.find((a) => tagRe.test(a.tag) && Number.isFinite(parseElevation(a.value)));
    let z = NaN;
    if (at) { z = parseElevation(at.value); B.from.attribute++; if (b.z !== 0 && Math.abs(b.z - z) > 0.01) B.mismatch++; }
    else if (!o.blockZTag && b.z !== 0 && POINT_BLOCK_RE.test(b.block)) { z = b.z; B.from.insertion++; }
    if (!Number.isFinite(z)) continue;
    B.used++;
    ent.push({ tipo: "punto", capa: b.layer, puntos: [{ x: b.x, y: b.y, z }], bloque: b.block });
  }
  const { capas, bbox } = layerStats(ent);
  // blocks without an elevation still show in the inventory (as blocks, no geometry for the surface)
  for (const [k, v] of Object.entries(blocks)) {
    const c = capas[k] || (capas[k] = { nombre: k, n: 0, tipos: {}, conZ: 0, nZ: 0, minZ: Infinity, maxZ: -Infinity });
    if (v.count > v.used) { c.n += v.count - v.used; c.tipos.bloque = (c.tipos.bloque || 0) + v.count - v.used; }
  }
  return { ...parsed, entidades: ent, capas, bbox, blocks, unreadPolyfaces: pfs.length };
}

/** The plan with every vertex mapped by fn(x, y) → [x', y'] (swapped axes, lon/lat projected to UTM). */
export function transformParsed(parsed, fn) {
  const entidades = parsed.entidades.map((e) => ({ ...e, puntos: e.puntos.map((p) => { const [x, y] = fn(p.x, p.y); return { ...p, x, y }; }) }));
  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
  for (const e of entidades) for (const p of e.puntos) {
    if (Number.isFinite(p.x)) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); }
    if (Number.isFinite(p.y)) { miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y); }
  }
  return { ...parsed, entidades, bbox: { ...parsed.bbox, minx, maxx, miny, maxy } };
}

