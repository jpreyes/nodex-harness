// nxh map — the window chrome: the splitters of the side panel and of the output dock, the status bar
// (mouse position on the map) and the message strip. No case data passes through here.
/* global L */
(() => {
  const X = window.nxh;
  const $ = (id) => document.getElementById(id);
  const KEY = "nxh.shell";
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}; } catch { saved = {}; }
  const keep = (k, v) => { saved[k] = v; try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* private mode: sizes are not remembered */ } };
  const side = $("side"), dock = $("charts"), main = $("main");
  const relayout = () => { X.map.invalidateSize(); window.dispatchEvent(new CustomEvent("nxh:layout")); };
  if (Number.isFinite(saved.side)) side.style.width = `${saved.side}px`;
  if (Number.isFinite(saved.dock)) dock.style.height = `${saved.dock}px`;

  /** Drag a splitter: `move(dx, dy)` from the press point; sizes are clamped by the caller. */
  function drag(grip, start, move, end) {
    grip.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      grip.setPointerCapture(ev.pointerId);
      const x0 = ev.clientX, y0 = ev.clientY, s0 = start();
      document.body.classList.add("dragging");
      const onMove = (e) => move(s0, e.clientX - x0, e.clientY - y0);
      const onUp = () => {
        grip.removeEventListener("pointermove", onMove);
        grip.removeEventListener("pointerup", onUp);
        grip.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("dragging");
        end();
        relayout();
      };
      grip.addEventListener("pointermove", onMove);
      grip.addEventListener("pointerup", onUp);
      grip.addEventListener("pointercancel", onUp);
    });
  }
  drag($("vsplit"), () => side.getBoundingClientRect().width,
    (w0, dx) => { side.style.width = `${Math.round(Math.max(260, Math.min(window.innerWidth * 0.7, w0 + dx)))}px`; },
    () => keep("side", Math.round(side.getBoundingClientRect().width)));
  drag($("hsplit"), () => dock.getBoundingClientRect().height,
    (h0, dx, dy) => { dock.style.height = `${Math.round(Math.max(120, Math.min(main.getBoundingClientRect().height - 140, h0 - dy)))}px`; },
    () => keep("dock", Math.round(dock.getBoundingClientRect().height)));

  // status bar: where the mouse is on the map
  const coord = $("stCoord");
  X.map.on("mousemove", (e) => { coord.textContent = `lat ${e.latlng.lat.toFixed(6)}°  lon ${e.latlng.lng.toFixed(6)}°`; });
  X.map.on("mouseout", () => { coord.textContent = ""; });

  // the message strip closes with a click
  $("msg").addEventListener("click", () => $("msg").replaceChildren());

  // the import panel opens from the toolbar
  const imp = $("importBox"), impBtn = $("tabImport");
  imp.hidden = true;
  impBtn.addEventListener("click", () => {
    imp.hidden = !imp.hidden;
    imp.open = !imp.hidden;
    impBtn.classList.toggle("on", !imp.hidden);
    if (!imp.hidden) { document.body.classList.remove("side-off"); side.scrollTop = 0; relayout(); }
  });
  let t = null;
  window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(relayout, 120); });
})();
