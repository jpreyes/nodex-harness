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
  const parsed = parseDXF(dxfText(dxfBuf));
  return { parsed, source, conversion, dxf_sha256: sha256(dxfBuf), dxf_bytes: dxfBuf.length };
}

/** Layer inventory for the engineer: entity counts by type, how many vertices carry z, z range. */
export function inventory(parsed) {
  return Object.values(parsed.capas).map((c) => ({
    name: c.nombre, entities: c.n,
    types: Object.fromEntries(Object.entries(c.tipos).map(([k, v]) => [{ polilinea: "polyline", punto: "point", linea: "line", cara: "3dface", texto: "text" }[k] ?? k, v])),
    vertices: c.nZ, withZ: c.conZ, zShare: c.nZ ? +(c.conZ / c.nZ).toFixed(3) : 0,
    zmin: Number.isFinite(c.minZ) ? +c.minZ.toFixed(3) : null, zmax: Number.isFinite(c.maxZ) ? +c.maxZ.toFixed(3) : null,
    elevationText: !!c.esCota,
  })).sort((a, b) => b.entities - a.entities);
}

