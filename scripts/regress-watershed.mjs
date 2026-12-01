#!/usr/bin/env node
// Regression of the watershed op against the 26-basin experiment (GLO-30, network).
// usage: node scripts/regress-watershed.mjs <experiment folder> [<work folder>] [--only <id-substring>]
// The experiment folder holds resultados/sitios.json and resultados/tabla.csv; nothing of it is
// copied into this repo. Each site runs as a real case, with the experiment's snap rule
// (largest stream within 60 m). Pass criteria (PLAN-HIDRAULICA, cuenca):
//   stations:          area within 15 % of the official CAMELS-CL area
//   intermediate pts:  area within 5 % of the experiment's own GLO-30 area
//   under 2 km²:       a 30 m DEM cannot settle these (experiment, finding 5): they pass when
//                      flagged for verification; the area difference is still reported
//   known failure:     Coscaya station — every DEM agrees on ~168 km², the official basin
//                      excludes an endorheic sector; reported apart, never counted as a pass

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { run } from "../engine/src/index.js";

const args = process.argv.slice(2);
const onlyAt = args.indexOf("--only");
const only = onlyAt >= 0 ? args.splice(onlyAt, 2)[1] : null;
const [expDir, workArg] = args;
if (!expDir) { console.error("usage: node scripts/regress-watershed.mjs <experiment folder> [<work folder>] [--only <id>]"); process.exit(2); }
const work = resolve(workArg ?? join(tmpdir(), "nxh-regress-watershed"));
mkdirSync(work, { recursive: true });

const sites = JSON.parse(readFileSync(join(expDir, "resultados", "sitios.json"), "utf8"));
const [head, ...rows] = readFileSync(join(expDir, "resultados", "tabla.csv"), "utf8").trim().split(/\r?\n/).map((l) => l.split(","));
const table = Object.fromEntries(rows.map((r) => [r[0], Object.fromEntries(head.map((h, i) => [h, r[i]]))]));

const out = [];
for (const s of sites) {
  if (only && !s.id.includes(only)) continue;
  const caso = {
    contract: "hidro/0.1", name: s.id, structure: { type: s.clase === "10ha" || s.clase === "100ha" ? "culvert" : "bridge" },
    site: { lon: s.lon, lat: s.lat, label: s.nombre ?? s.osm?.cauce ?? s.tipo },
    inputs: { watershed: { snap: { radius_m: 60, pick: "largest" }, window: { initial_km: 6, max_km: 100 } } },
  };
  const dir = join(work, s.region);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${s.id}.hidro.json`);
  writeFileSync(p, JSON.stringify(caso, null, 2));
  const t0 = Date.now();
  const r = await run("watershed", p);
  const sec = ((Date.now() - t0) / 1000).toFixed(0);
  const ref = s.tipo === "estacion" ? s.area_oficial_km2 : Number(table[s.id]?.A_glo30);
  const refKind = s.tipo === "estacion" ? "oficial" : "glo30-exp";
  if (!r.ok) {
    out.push({ id: s.id, ok: false, error: r.error?.message ?? JSON.stringify(r.errors) });
    console.log(`✗ ${s.id.padEnd(28)} ${r.error?.message ?? JSON.stringify(r.errors)}`);
    continue;
  }
  const v = (id) => r.result.values.find((x) => x.id === id).value;
  const A = v("area"), err = (A - ref) / ref;
  const tol = s.tipo === "estacion" ? 0.15 : 0.05;
  const flags = r.result.flags.map((f) => f.code);
  const known = s.id === "N1_coscaya_estacion";
  const small = A < 2 && ref < 2;
  const pass = !known && (Math.abs(err) <= tol || (small && r.result.quality === "verify"));
  out.push({ id: s.id, ok: true, pass, known, small, byArea: Math.abs(err) <= tol, A, ref, refKind, err, flags, slope: v("slope_mean"), L: v("channel_length"),
    expansions: r.result.dem.expansions, window_km: r.result.dem.window_km, runId: r.runId, sec: Number(sec) });
  console.log(`${pass ? "✓" : known ? "·" : "✗"} ${s.id.padEnd(28)} A=${A.toFixed(3).padStart(9)} km²  ref(${refKind})=${ref.toFixed(3).padStart(9)}  ` +
    `err=${(err * 100).toFixed(1).padStart(6)} %  S=${(v("slope_mean") * 100).toFixed(1)} %  ventana ${r.result.dem.window_km} km  ` +
    `${sec} s  ${flags.join(",")}`);
}
writeFileSync(join(work, "regression.json"), JSON.stringify(out, null, 2));
const ran = out.filter((o) => o.ok);
const cnt = (f) => ran.filter(f).length;
console.log(`\n${cnt((o) => o.pass)}/${out.length - cnt((o) => o.known)} pasan (${cnt((o) => o.pass && o.byArea)} por área, ` +
  `${cnt((o) => o.pass && !o.byArea)} bajo 2 km² por quedar "por verificar") · ` +
  `${cnt((o) => o.known)} falla conocida · resultados en ${join(work, "regression.json")}`);
process.exitCode = out.every((o) => o.ok && (o.pass || o.known)) ? 0 : 1;
