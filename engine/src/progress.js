// Progress of a running op (HIDRO-CONTRACT §1, `--progress`). Best effort and outside the result: nothing
// here reaches result.json or the manifest. The CLI installs a sink that writes one JSON line per event on
// stderr; without a sink every call is a no-op. Python workers report with "NXH_PROGRESS {json}" lines on
// their stderr (engine/src/python.js forwards them here).

let sink = null;
let current = null; // { op, t0 }

/** Install (or remove, with null) the receiver of progress events. @param {((ev: object) => void) | null} fn */
export function setProgressSink(fn) { sink = typeof fn === "function" ? fn : null; }

/** Mark the op that is running (engine.run), so every event names it and carries the elapsed seconds. */
export function beginOp(op) { current = { op, t0: Date.now() }; emit({ stage: "start", message: `${op}: inicio` }); }
export function endOp(ok) {
  if (current) emit({ stage: "end", message: `${current.op}: ${ok ? "terminó" : "falló"}`, ok: !!ok });
  current = null;
}

/** @param {string} stage short code (dem, window, routing, basin, network, cad, surface, fuse…) @param {string} message */
export function progress(stage, message, extra = {}) { emit({ ...extra, stage, message }); }

function emit(ev) {
  if (!sink) return;
  try {
    sink({ op: current?.op ?? null, ...ev, t_s: current ? Math.round((Date.now() - current.t0) / 100) / 10 : null });
  } catch { /* a broken sink never breaks a run */ }
}
