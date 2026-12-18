// `nxh map <case>` — local viewer of the watershed runs of one case: the D8 stream network of the
// DEM (streams.geojson), the basin, the snap candidates and the outlet, over satellite imagery.
// The engineer pins the outlet on a DEM stream (inputs.watershed.outlet with the network's window,
// HIDRO-CONTRACT §4.1) and adopts a run (adopted.watershed with a justification). In the reach and
// structure modes (reach-api.js, §4.11) the engineer lays out a reach, gets its sections' ground, fills a
// bridge or a culvert, runs it and adopts the run (adopted.bridge / adopted.culvert). In the terrain mode
// (terrain-api.js, §4.12) a CAD plan becomes a surface fused with the DEM, and the sections are cut from it.
//
// A tiny http server with no dependencies, bound to 127.0.0.1. It writes only the case file (on the
// engineer's explicit action) and, through the engine, its run store.

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, basename, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { run, show, defaultStore, CONTRACT_VERSION } from "../../engine/src/index.js";
import { listCaseRuns, RUN_ID_RE } from "../../engine/src/run-store.js";
import { streamsForRun, readDerivedStreams, derivedStreamsPath, checkCondition } from "../../engine/src/ops/watershed.js";
import { reachApi } from "./reach-api.js";
import { terrainApi } from "./terrain-api.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC = {
  "/": { file: "page.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/shell.js": { file: "shell.js", type: "text/javascript; charset=utf-8" },
  "/reach.js": { file: "reach.js", type: "text/javascript; charset=utf-8" },
  "/terrain.js": { file: "terrain.js", type: "text/javascript; charset=utf-8" },
  "/geo.js": { file: "../../engine/src/reach/geo.js", type: "text/javascript; charset=utf-8" },
};
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://server.arcgisonline.com https://tile.openstreetmap.org https://unpkg.com",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const MAX_BODY = 64 * 1024;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Read the case file; keeps its bytes to restore them and its line ending to write it back alike. */
function readCaseFile(casePath) {
  const bytes = readFileSync(casePath);
  const text = bytes.toString("utf8").replace(/^﻿/, "");
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new HttpError(422, `el caso no es JSON válido: ${e.message}`); }
  if (!isObj(data)) throw new HttpError(422, "el caso no es un objeto JSON");
  return { bytes, data, eol: text.includes("\r\n") ? "\r\n" : "\n" };
}

function writeCaseFile(casePath, data, eol) {
  const text = JSON.stringify(data, null, 2) + "\n";
  writeFileSync(casePath, eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text);
}

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

/** Watershed runs of the case's store, newest first, with what the run selector shows. */
function watershedRuns(store, casePath, adoptedId) {
  return listCaseRuns(store, casePath).filter((m) => m.op === "watershed").map((m) => {
    const r = m.status === "ok" ? readJson(join(store, m.runId, "result.json")) : null;
    const snap = readJson(join(store, m.runId, "case.snapshot.json"));
    return {
      runId: m.runId,
      startedAt: m.startedAt,
      status: m.status,
      error: m.error?.message ?? null,
      area_km2: r?.values?.find((v) => v.id === "area")?.value ?? null,
      quality: r?.quality ?? null,
      flags: (r?.flags ?? []).map((f) => f.code),
      mode: r?.mode ?? null,
      pinned: !!(r?.outlet?.pinned ?? snap?.inputs?.watershed?.outlet?.window_km != null),
      streams: m.outputs.some((o) => o.role === "streams"),
      // a network computed afterwards for a run that has none (outside the run, not in its hashes)
      derived: !m.outputs.some((o) => o.role === "streams") && existsSync(derivedStreamsPath(store, m.runId)),
      burned: m.outputs.some((o) => o.role === "burn"),
      adopted: m.runId === adoptedId,
    };
  });
}

/** One run for the map: result essentials and its GeoJSON files (only when the hashes match). */
function runDetail(store, runId) {
  const s = show(store, runId);
  if (!s.ok) throw new HttpError(404, s.error.message);
  const m = s.manifest;
  const out = { runId, status: m.status, intact: s.intact, startedAt: m.startedAt, error: m.error?.message ?? null, basin: null, streams: null, burn: null, derived: null, result: null };
  if (m.status !== "ok") return out;
  const r = s.result;
  out.result = {
    mode: r.mode, quality: r.quality, flags: r.flags ?? [],
    values: (r.values ?? []).map(({ id, label, value, unit }) => ({ id, label, value, unit })),
    outlet: r.outlet, network: r.network ?? null,
    dem: r.dem ? { name: r.dem.name, source: r.dem.source, file: r.dem.file ?? null, resolution_m: r.dem.resolution_m, crs: r.dem.crs, window_km: r.dem.window_km, expansions: r.dem.expansions } : null,
    conditioning: r.conditioning ? { burn: r.conditioning.burn ?? null, breach: r.conditioning.breach ?? [], cells_changed: r.conditioning.cells_changed } : null,
    inputs: r.values?.[0]?.inputs ?? null,
  };
  for (const f of s.files) {
    if (f.role === "basin" || f.role === "streams" || f.role === "burn") out[f.role] = readJson(f.path);
  }
  if (!out.streams && m.op === "watershed") {
    const dv = readDerivedStreams(store, runId);
    if (dv) {
      out.streams = dv;
      out.derived = dv.derived;
      out.result.network = dv.derived.pinnable ? dv.network : { ...dv.network, window_km: null, window_center: null };
    }
  }
  return out;
}

function checkOutletBody(b) {
  const errs = [];
  if (!isObj(b)) return ["cuerpo: { lon, lat, window_km, window_center: { lon, lat } }"];
  if (!num(b.lon) || b.lon < -180 || b.lon > 180) errs.push("lon: longitud WGS84");
  if (!num(b.lat) || b.lat < -90 || b.lat > 90) errs.push("lat: latitud WGS84");
  if (!num(b.window_km) || b.window_km <= 0 || b.window_km > 400) errs.push("window_km: km, > 0 y ≤ 400 (el de la red)");
  if (b.window_center != null && (!isObj(b.window_center) || !num(b.window_center.lon) || !num(b.window_center.lat))) errs.push("window_center: { lon, lat } (el de la red)");
  return errs;
}

/**
 * Start the viewer. Resolves once it listens.
 * @param {{ casePath: string, port?: number, host?: string, log?: (s: string) => void }} opts
 * @returns {Promise<{ server: import("node:http").Server, url: string, port: number, close: () => Promise<void> }>}
 */
export function startMapServer({ casePath, port = 0, host = "127.0.0.1", log = () => {} }) {
  const CASE = resolve(casePath);
  if (!existsSync(CASE)) return Promise.reject(new Error(`case not found: ${CASE}`));
  const STORE = defaultStore(CASE);
  const lock = { job: null }; // the run in progress: { startedAt, op }
  const reachHandler = reachApi({ CASE, STORE, readCaseFile, writeCaseFile, body, HttpError, lock, log });
  const terrainHandler = terrainApi({ CASE, STORE, readCaseFile, writeCaseFile, body, HttpError, lock, log });

  async function api(req, url) {
    const route = `${req.method} ${url.pathname}`;
    if (route === "GET /api/state") {
      const { data } = readCaseFile(CASE);
      const adopted = isObj(data.adopted?.watershed) ? data.adopted.watershed : null;
      const runs = watershedRuns(STORE, CASE, adopted?.runId);
      const want = url.searchParams.get("run");
      if (want && !RUN_ID_RE.test(want)) throw new HttpError(400, "run: no es un runId");
      // by default: the adopted run if it has the D8 network, else the newest one that has it
      const okRuns = runs.filter((r) => r.status === "ok");
      const net = (r) => r.streams || r.derived;
      const sel = want ?? (okRuns.find((r) => r.adopted && net(r)) ?? okRuns.find(net) ?? okRuns.find((r) => r.adopted) ?? okRuns[0] ?? runs[0])?.runId ?? null;
      return {
        ok: true,
        contractVersion: CONTRACT_VERSION,
        case: { file: basename(CASE), name: data.name ?? null, site: data.site ?? null, structure: data.structure?.type ?? null,
          reachAxis: Array.isArray(data.inputs?.reach?.axis) && data.inputs.reach.axis.length >= 2 },
        watershed: data.inputs?.watershed ?? null,
        adopted,
        job: lock.job ? { startedAt: lock.job.startedAt, op: lock.job.op ?? "watershed" } : null,
        runs,
        selected: sel,
        run: sel ? runDetail(STORE, sel) : null,
      };
    }
    if (route === "POST /api/outlet") {
      const b = await body(req);
      const errs = checkOutletBody(b);
      if (errs.length) throw new HttpError(400, errs.join("; "));
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      const { bytes, data, eol } = readCaseFile(CASE);
      const next = structuredClone(data);
      if (!isObj(next.inputs)) next.inputs = {};
      if (!isObj(next.inputs.watershed)) next.inputs.watershed = {};
      const center = b.window_center ?? data.site;
      next.inputs.watershed.outlet = { lon: b.lon, lat: b.lat, window_km: b.window_km, ...(center ? { window_center: { lon: center.lon, lat: center.lat } } : {}) };
      lock.job = { startedAt: new Date().toISOString(), op: "watershed" };
      try {
        writeCaseFile(CASE, next, eol);
        log(`exutorio fijado en (${b.lon}, ${b.lat}), ventana ${b.window_km} km: corriendo watershed…`);
        const out = await run("watershed", CASE);
        if (!out.ok) {
          // a failed pin (off-stream, truncated, bad input) leaves the case as it was; the failed run stays recorded
          writeFileSync(CASE, bytes);
          log(`watershed falló (${out.runId ?? "sin corrida"}): ${out.error?.message ?? JSON.stringify(out.errors)}`);
          return { ok: false, runId: out.runId ?? null, restored: true, error: out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ") };
        }
        log(`watershed ${out.runId}: ${out.result.values.find((v) => v.id === "area")?.value} km²`);
        return { ok: true, runId: out.runId, quality: out.result.quality };
      } finally {
        lock.job = null;
      }
    }
    if (route === "POST /api/streams") {
      // the D8 network of a run that has none: computed again for its DEM window, kept outside the run
      const b = await body(req);
      if (!isObj(b) || typeof b.runId !== "string" || !RUN_ID_RE.test(b.runId)) throw new HttpError(400, "cuerpo: { runId, force? }");
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      lock.job = { startedAt: new Date().toISOString(), op: "streams" };
      try {
        log(`red D8 de la corrida ${b.runId}: calculando (no modifica la corrida)…`);
        const out = await streamsForRun({ casePath: CASE, store: STORE, runId: b.runId, force: b.force === true });
        if (!out.ok) return { ok: false, error: out.error };
        const d = out.streams.derived;
        log(out.inRun ? `la corrida ${b.runId} ya trae su red` : `red D8 de ${b.runId}: ${out.streams.features.length} tramos${out.cached ? " (ya calculada)" : ""}${d?.dem?.same_as_run === false ? " · ¡el DEM no coincide con el de la corrida!" : ""}`);
        return { ok: true, runId: b.runId, inRun: out.inRun, cached: !!out.cached, derived: d ?? null };
      } finally {
        lock.job = null;
      }
    }
    if (route === "POST /api/burn") {
      // DEM conditioning: write inputs.watershed.burn / breach (null removes them) and re-run watershed
      const b = await body(req, 1024 * 1024);
      if (!isObj(b) || !("burn" in b || "breach" in b)) throw new HttpError(400, "cuerpo: { burn?: { lines | from | path, depth_m?, width_cells?, layer? } | null, breach?: [...] | null }");
      const w = { ...(b.burn != null ? { burn: b.burn } : {}), ...(b.breach != null ? { breach: b.breach } : {}) };
      const errs = checkCondition(w);
      if (errs.length) throw new HttpError(400, errs.join("; "));
      if (isObj(b.burn) && b.burn.path != null) {
        const abs = resolve(dirname(CASE), b.burn.path);
        if (!abs.startsWith(dirname(CASE) + sep) || !existsSync(abs)) throw new HttpError(400, "burn.path: un archivo dentro de la carpeta del caso");
      }
      if (lock.job) throw new HttpError(409, "ya hay una corrida en curso");
      const { bytes, data, eol } = readCaseFile(CASE);
      const next = structuredClone(data);
      if (!isObj(next.inputs)) next.inputs = {};
      if (!isObj(next.inputs.watershed)) next.inputs.watershed = {};
      for (const k of ["burn", "breach"]) {
        if (!(k in b)) continue;
        if (b[k] == null) delete next.inputs.watershed[k];
        else next.inputs.watershed[k] = b[k];
      }
      lock.job = { startedAt: new Date().toISOString(), op: "watershed" };
      try {
        writeCaseFile(CASE, next, eol);
        log(`condicionamiento del DEM: ${next.inputs.watershed.burn ? "quemado" : "sin quemado"}, ${next.inputs.watershed.breach?.length ?? 0} rotura(s): corriendo watershed…`);
        const out = await run("watershed", CASE);
        if (!out.ok) {
          writeFileSync(CASE, bytes);
          const error = out.error?.message ?? (out.errors ?? []).map((e) => `${e.path}: ${e.message}`).join("; ");
          log(`watershed falló (${out.runId ?? "sin corrida"}): ${error}`);
          return { ok: false, runId: out.runId ?? null, restored: true, error };
        }
        log(`watershed ${out.runId}: ${out.result.values.find((v) => v.id === "area")?.value} km²`);
        return { ok: true, runId: out.runId, quality: out.result.quality };
      } finally {
        lock.job = null;
      }
    }
    if (route === "POST /api/adopt") {
      const b = await body(req);
      if (!isObj(b)) throw new HttpError(400, "cuerpo: { runId, justification }");
      const ADOPTABLE = ["watershed", "terrain", "bridge", "culvert"];
      if (typeof b.runId !== "string" || !RUN_ID_RE.test(b.runId)) throw new HttpError(400, "runId: no es un runId");
      const just = typeof b.justification === "string" ? b.justification.trim() : "";
      if (!just) throw new HttpError(400, "justification: la adopción necesita una justificación escrita");
      if (just.length > 4000) throw new HttpError(400, "justification: 4000 caracteres como máximo");
      const s = show(STORE, b.runId);
      if (!s.ok) throw new HttpError(404, s.error.message);
      if (!ADOPTABLE.includes(s.manifest.op) || s.manifest.status !== "ok") throw new HttpError(400, `la corrida ${b.runId} no es una corrida terminada de cuenca, superficie, puente o alcantarilla`);
      const op = s.manifest.op;
      if (op === "bridge" || op === "culvert") {
        const { data: cur } = readCaseFile(CASE);
        if (cur.structure?.type !== op) throw new HttpError(400, `el caso es de tipo ${cur.structure?.type}: no se adopta una corrida de ${op}`);
      }
      if (!s.intact) throw new HttpError(409, `la corrida ${b.runId} no está íntegra (sus hashes no coinciden)`);
      const { data, eol } = readCaseFile(CASE);
      const next = structuredClone(data);
      if (!isObj(next.adopted)) next.adopted = {};
      next.adopted[op] = { runId: b.runId, justification: just };
      writeCaseFile(CASE, next, eol);
      log(`adoptada la corrida ${op} ${b.runId}`);
      return { ok: true, op, adopted: next.adopted[op] };
    }
    const r = await reachHandler(req, url, route);
    if (r !== undefined) return r;
    const t = await terrainHandler(req, url, route);
    if (t !== undefined) return t;
    throw new HttpError(404, "no existe esa ruta");
  }

  const server = createServer(async (req, res) => {
    const send = (status, type, payload, extra = {}) => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra });
      res.end(payload);
    };
    const sendJson = (status, obj) => send(status, "application/json; charset=utf-8", JSON.stringify(obj));
    try {
      const port_ = server.address().port;
      // DNS rebinding: only the loopback names, on our port
      const okHosts = [`127.0.0.1:${port_}`, `localhost:${port_}`];
      if (!okHosts.includes(String(req.headers.host ?? "").toLowerCase())) return sendJson(403, { ok: false, error: "Host no permitido" });
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (origin != null && !okHosts.map((h) => `http://${h}`).includes(String(origin).toLowerCase())) return sendJson(403, { ok: false, error: "Origin no permitido" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return sendJson(415, { ok: false, error: "Content-Type debe ser application/json" });
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith("/api/")) {
        const out = await api(req, url);
        if (out?.__binary) return send(200, out.__binary.type, out.__binary.bytes, out.__binary.name ? { "Content-Disposition": `attachment; filename="${out.__binary.name.replace(/[^A-Za-z0-9._-]/g, "_")}"` } : {});
        return sendJson(200, out);
      }
      const st = req.method === "GET" ? STATIC[url.pathname] : null;
      if (!st) return sendJson(404, { ok: false, error: "no existe" });
      return send(200, st.type, readFileSync(join(HERE, st.file)), { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`error: ${e?.stack ?? e}`);
      return sendJson(status, { ok: false, error: e?.message ?? String(e) });
    }
  });

  return new Promise((resolveP, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const p = server.address().port;
      resolveP({ server, port: p, url: `http://127.0.0.1:${p}/`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

/** JSON request body, at most `max` bytes (MAX_BODY by default). */
function body(req, max = MAX_BODY) {
  return new Promise((resolveP, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { reject(new HttpError(413, "cuerpo demasiado grande")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolveP(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")); }
      catch { reject(new HttpError(400, "el cuerpo no es JSON")); }
    });
    req.on("error", reject);
  });
}

/** Open the page in the default browser (best effort). @param {string} url */
export function openBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* the URL is printed anyway */ }
}
