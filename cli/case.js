// `nxh adopt`, `nxh case new` and `nxh case status` — the engineer's decisions over a case, from the CLI.
//
// adopt   writes adopted.<op> = { runId, justification } (HIDRO-CONTRACT §2): the run must be intact, of
//         that op, finished ok, and (bridge/culvert) of the case's structure type; the justification is
//         mandatory. With --dry-run nothing is written and the proposed case text comes back, so a client
//         (opennodex) can show the change as a diff before the engineer accepts it.
// case new     a minimal valid case (name, structure type, optional site). Never overwrites.
// case set     one field of the case (name, structure.*, site, inputs.<op>…) set or removed, validated, with
//         --dry-run like adopt. Never contract or adopted (that is adopt).

// case status  the adopted chain as the memoria will see it: per stage the adopted run, its state
//         (ok · verify · stale · broken · available · pending · optional), key values with their runId,
//         the chain issues and the latest report. Reads only; nothing is recorded.
//
// Neither is a run: nothing goes to the run store. Errors exit with 2, like an invalid case.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, join, basename } from "node:path";
import { show, runs, defaultStore, CASE_TAG, CONTRACT_VERSION } from "../engine/src/index.js";
import { validateCase, STRUCTURE_TYPES, ROAD_CATEGORIES } from "../engine/src/case.js";
import { RUN_ID_RE, caseOfRun, runOfCase } from "../engine/src/run-store.js";
import { DEPENDS, canon } from "../engine/src/ops/report.js";

/** Ops whose run the engine reads from `adopted` (report, export_koi, design_flow, culvert, bridge, profiles). */
export const ADOPTABLE = ["watershed", "streamflow", "design_flow", "culvert", "bridge", "terrain"];
const MAX_JUSTIFICATION = 4000;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (path, message) => ({ ok: false, exitCode: 2, errors: [{ path, message }] });

/** Read a case keeping its line ending (written back alike). */
function readCaseText(casePath) {
  const text = readFileSync(casePath, "utf8").replace(/^﻿/, "");
  return { text, data: JSON.parse(text), eol: text.includes("\r\n") ? "\r\n" : "\n" };
}
const caseText = (data, eol) => {
  const t = JSON.stringify(data, null, 2) + "\n";
  return eol === "\r\n" ? t.replace(/\n/g, "\r\n") : t;
};

/**
 * Adopt a run: adopted.<op> = { runId, justification }.
 * @param {{ casePath: string, op: string, runId: string, justification: string, dryRun?: boolean }} a
 */
export function adoptRun({ casePath, op, runId, justification, dryRun = false }) {
  try {
    if (!casePath) return fail("case", "--case <case.hidro.json> is required");
    const cp = resolve(casePath);
    if (!existsSync(cp)) return fail("case", `case not found: ${cp}`);
    if (!ADOPTABLE.includes(op)) return fail("op", `"${op}" is not adoptable — one of ${ADOPTABLE.join(", ")}`);
    if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return fail("runId", `not a runId: ${runId}`);
    const just = typeof justification === "string" ? justification.trim() : "";
    if (!just) return fail("justification", "an adoption needs a written justification (--justification \"…\")");
    if (just.length > MAX_JUSTIFICATION) return fail("justification", `${MAX_JUSTIFICATION} characters at most`);

    let cur;
    try { cur = readCaseText(cp); } catch (e) { return fail("case", `not valid JSON: ${e.message}`); }
    const s = show(defaultStore(cp), runId);
    if (!s.ok) return fail("runId", s.error.message);
    if (s.manifest.op !== op) return fail("runId", `${runId} is a "${s.manifest.op}" run, not ${op}`);
    if (s.manifest.status !== "ok") return fail("runId", `${runId} did not finish ok (${s.manifest.error?.message ?? s.manifest.status})`);
    if (!s.intact) return fail("runId", `${runId} is not intact: its files no longer match the hashes of its manifest`);
    if ((op === "bridge" || op === "culvert") && cur.data.structure?.type !== op) {
      return fail("op", `the case is a ${cur.data.structure?.type}: a ${op} run is not adopted here`);
    }

    const next = structuredClone(cur.data);
    if (!isObj(next.adopted)) next.adopted = {};
    const previous = isObj(next.adopted[op]) ? next.adopted[op] : null;
    next.adopted[op] = { runId, justification: just };
    const v = validateCase(next);
    if (!v.ok) return { ok: false, exitCode: 2, errors: v.errors };
    const text = caseText(next, cur.eol);
    if (!dryRun) writeFileSync(cp, text);
    // cases of one folder share a store: adopting a run of another case is allowed, and said
    const from = caseOfRun(s.manifest);
    const foreign = from && !runOfCase(s.manifest, cp) ? { fromCase: from, warnings: [`la corrida ${runId} se hizo con el caso ${from}, no con ${basename(cp)}`] } : {};
    return { ok: true, case: cp, op, adopted: next.adopted[op], previous, dryRun: !!dryRun, changed: text !== cur.text, ...foreign, ...(dryRun ? { text } : {}) };
  } catch (e) {
    return fail("adopt", e.message);
  }
}

/**
 * A new, minimal, valid case. Never overwrites an existing file.
 * @param {{ casePath: string, name: string, type: string, roadCategory?: string, lon?: number, lat?: number, label?: string }} a
 */
export function newCase({ casePath, name, type, roadCategory, lon, lat, label }) {
  try {
    if (!casePath || !/\.hidro\.json$/i.test(casePath)) return fail("case", "the case file must end in .hidro.json");
    const cp = resolve(casePath);
    if (existsSync(cp)) return fail("case", `already exists: ${cp}`);
    if (!STRUCTURE_TYPES.includes(type)) return fail("type", `--type: one of ${STRUCTURE_TYPES.join(", ")}`);
    if (roadCategory != null && !ROAD_CATEGORIES.includes(roadCategory)) return fail("road", `--road: one of ${ROAD_CATEGORIES.join(", ")}`);
    const hasSite = lon != null || lat != null;
    const data = {
      contract: CASE_TAG,
      name: String(name ?? "").trim(),
      structure: { type, ...(roadCategory ? { roadCategory } : {}) },
      ...(hasSite ? { site: { lon: Number(lon), lat: Number(lat), ...(label ? { label: String(label) } : {}) } } : {}),
      inputs: {},
      adopted: {},
    };
    const v = validateCase(data);
    if (!v.ok) return { ok: false, exitCode: 2, errors: v.errors };
    mkdirSync(dirname(cp), { recursive: true });
    writeFileSync(cp, caseText(data, "\n"));
    return { ok: true, case: cp, caseData: data };
  } catch (e) {
    return fail("case", e.message);
  }
}

// ------------------------------------------------------------------ set

const KEY_RE = /^[A-Za-z_][\w-]*$/;
const SETTABLE_ROOTS = ["name", "structure", "site", "inputs"];

/**
 * Set (or with unset, remove) one field of a case, by its dotted path: name, structure.roadCategory, site,
 * inputs.culvert, inputs.rainfall.idfStation… Intermediate objects are created. The result must still be a
 * valid case (§2); op inputs are checked when the op runs. contract and adopted are not settable here.
 * @param {{ casePath: string, path: string, value?: any, unset?: boolean, dryRun?: boolean }} a
 */
export function setCaseField({ casePath, path, value, unset = false, dryRun = false }) {
  try {
    if (!casePath) return fail("case", "a case file is required");
    const cp = resolve(casePath);
    if (!existsSync(cp)) return fail("case", `case not found: ${cp}`);
    const keys = String(path ?? "").split(".");
    if (!path || keys.length > 8 || !keys.every((k) => KEY_RE.test(k))) return fail("path", `not a field path: "${path ?? ""}" (dotted keys, e.g. inputs.culvert.D_m)`);
    if (!SETTABLE_ROOTS.includes(keys[0])) return fail("path", `${keys[0]} is not set here — settable: ${SETTABLE_ROOTS.join(", ")} (adoptions go through nxh adopt)`);
    if (keys[0] === "inputs" && keys.length === 1) return fail("path", "set one op's inputs (inputs.<op>), not the whole inputs object");
    if (!unset && value === undefined) return fail("value", "a value is required (--value '<json>' or --file <json>), or --unset");
    let cur;
    try { cur = readCaseText(cp); } catch (e) { return fail("case", `not valid JSON: ${e.message}`); }
    const next = structuredClone(cur.data);
    let o = next;
    for (const k of keys.slice(0, -1)) {
      if (o[k] == null) { if (unset) break; o[k] = {}; }
      if (!isObj(o[k])) return fail("path", `${keys.slice(0, keys.indexOf(k) + 1).join(".")} is not an object`);
      o = o[k];
    }
    const last = keys[keys.length - 1];
    const previous = isObj(o) && last in o ? structuredClone(o[last]) : undefined;
    if (unset) { if (isObj(o)) delete o[last]; } else o[last] = value;
    const v = validateCase(next);
    if (!v.ok) return { ok: false, exitCode: 2, errors: v.errors };
    const text = caseText(next, cur.eol);
    if (!dryRun) writeFileSync(cp, text);
    return { ok: true, case: cp, path, ...(unset ? { unset: true } : { value }), previous: previous ?? null, dryRun: !!dryRun, changed: text !== cur.text, ...(dryRun ? { text } : {}) };
  } catch (e) {
    return fail("set", e.message);
  }
}

// ------------------------------------------------------------------ status

/** The case fields each stage reads (the same inputs DEPENDS compares): where an editor sends the engineer. */
export const STAGE_INPUTS = {
  watershed: ["site", "inputs.watershed"],
  streamflow: ["inputs.streamflow"],
  design_flow: ["inputs.rainfall", "inputs.design_flow", "inputs.return_period"],
  culvert: ["inputs.return_period", "inputs.culvert"],
  bridge: ["inputs.bridge"],
  terrain: ["inputs.terrain"],
  profiles: ["inputs.reach"],
  return_period: ["structure.roadCategory", "inputs.return_period"],
  rainfall: ["inputs.rainfall"],
  stations: ["site", "inputs.stations"],
};

// The inputs each stage depends on and the canonical form compared: the same rule the memoria applies.

// The values a stage card shows (ids of result.values, HIDRO-CONTRACT §4); every one keeps its runId.
const KEY_VALUES = {
  watershed: [/^area$/, /^channel_length$/, /^channel_slope_ts$/, /^z_outlet$/],
  streamflow: [/^n_years$/, /^qmd_T/],
  design_flow: [/^tc$/, /^q_design_/],
  culvert: [/^q_design$/, /^he_design$/, /^he_max_design$/, /^v_out_design$/, /^q_verification$/, /^he_verification$/],
  bridge: [/^q_design$/, /^wse_design$/, /^freeboard_design$/, /^q_verification$/, /^freeboard_verification$/, /^scour_pier\d+_total_design$/],
};

const LABEL = {
  watershed: "Cuenca", streamflow: "Estación fluviométrica", design_flow: "Caudal de diseño",
  culvert: "Alcantarilla", bridge: "Puente", terrain: "Superficie del cauce (CAD)", profiles: "Secciones del tramo",
  return_period: "Período de retorno", rainfall: "Lluvia de diseño", stations: "Estaciones DGA", report: "Memoria",
  export_koi: "Proyecto koi-flow", normal_depth: "Altura normal",
};

const pickValues = (op, result, n = 6) => {
  const vals = result?.values ?? [];
  const pats = KEY_VALUES[op];
  const chosen = pats ? vals.filter((v) => pats.some((p) => p.test(v.id))) : vals.slice(0, 4);
  return chosen.slice(0, n).map(({ id, label, value, unit }) => ({ id, label, value, unit }));
};

/**
 * The case's adopted chain, stage by stage. Reads the case and its run store only.
 * @param {string} casePath
 */
export function caseStatus(casePath) {
  try {
    if (!casePath) return fail("case", "a case file is required");
    const cp = resolve(casePath);
    if (!existsSync(cp)) return fail("case", `case not found: ${cp}`);
    let data;
    try { data = readCaseText(cp).data; } catch (e) { return fail("case", `not valid JSON: ${e.message}`); }
    const v = validateCase(data);
    const store = defaultStore(cp);
    const listed = runs(store, { casePath: cp });
    const all = listed.runs; // this case's runs, newest first
    const latestOf = (op) => all.find((r) => r.op === op) ?? null;
    const type = data.structure?.type;
    const work = type === "culvert" || type === "bridge" ? [type] : [];
    const chainKeys = ["watershed", "streamflow", "design_flow", ...work];
    const chain = [];
    const issue = (code, message, stages) => chain.push({ code, message, stages });

    /** One stage: the adopted run (if any), re-checked. */
    const stage = (key, required) => {
      const ad = isObj(data.adopted?.[key]) ? data.adopted[key] : null;
      const latest = latestOf(key);
      const out = {
        key, op: key, label: LABEL[key] ?? key, required, adoptable: ADOPTABLE.includes(key), inputs: STAGE_INPUTS[key] ?? [],
        adopted: ad ? { runId: ad.runId ?? null, justification: ad.justification ?? "" } : null,
        run: null, state: "pending", issues: [], values: [],
        latest: latest ? { runId: latest.runId, status: latest.status, startedAt: latest.startedAt } : null,
        newer: false, runCount: all.filter((r) => r.op === key).length,
      };
      if (!ad) { out.state = latest ? "available" : required ? "pending" : "optional"; return out; }
      const s = typeof ad.runId === "string" && RUN_ID_RE.test(ad.runId) ? show(store, ad.runId) : { ok: false, error: { message: `adopted.${key}.runId is not a runId` } };
      if (!s.ok) { out.state = "broken"; out.issues.push(s.error.message); return out; }
      const m = s.manifest, r = s.result;
      out.run = { runId: m.runId, op: m.op, status: m.status, intact: s.intact, startedAt: m.startedAt, contractVersion: m.contractVersion,
        quality: r?.quality ?? null, compliant: r?.compliant ?? null, draft: r?.draft ?? null,
        flags: (r?.flags ?? []).map((f) => ({ code: f.code, message: f.message })), warnings: (r?.warnings ?? []).length };
      out.newer = !!latest && latest.runId !== m.runId && latest.startedAt > m.startedAt;
      if (m.op !== key) { out.state = "broken"; out.issues.push(`${m.runId} is a "${m.op}" run, not ${key}`); return out; }
      if (m.status !== "ok") { out.state = "broken"; out.issues.push(`${m.runId} did not finish ok`); return out; }
      if (!s.intact) { out.state = "broken"; out.issues.push(`${m.runId}: its files no longer match the hashes of its manifest`); return out; }
      out.values = pickValues(key, r);
      out._result = r;
      const snapFile = m.inputs.find((i) => i.role === "case")?.file;
      const snapPath = snapFile ? join(store, m.runId, snapFile) : null;
      const snap = snapPath && existsSync(snapPath) ? JSON.parse(readFileSync(snapPath, "utf8").replace(/^﻿/, "")) : null;
      if (snap && DEPENDS[key] && canon(DEPENDS[key](snap)) !== canon(DEPENDS[key](data))) {
        out.state = "stale";
        out.issues.push(`los insumos de ${key} cambiaron en el caso después de la corrida ${m.runId}: vuelva a correrla y adóptela`);
      } else out.state = r?.quality === "verify" || r?.compliant === false ? "verify" : "ok";
      if (!runOfCase(m, cp)) out.issues.push(`la corrida adoptada ${m.runId} se hizo con el caso ${caseOfRun(m)}, no con este`);
      if (m.contractVersion !== CONTRACT_VERSION) out.issues.push(`la corrida es del contrato ${m.contractVersion} (el actual es ${CONTRACT_VERSION})`);
      return out;
    };

    const stages = chainKeys.map((k) => stage(k, k !== "streamflow"));
    const by = Object.fromEntries(stages.map((s) => [s.key, s]));
    const okRun = (s) => s && s.run && s.state !== "broken";
    // the chain the memoria checks (engine/src/ops/report.js chainChecks)
    const other = type === "culvert" ? "bridge" : type === "bridge" ? "culvert" : null;
    if (other && isObj(data.adopted?.[other])) issue("chain_mismatch", `structure.type es "${type}" pero se adoptó una corrida de ${other}`, [type]);
    if (okRun(by.design_flow)) {
      const df = by.design_flow, r = df._result;
      const b = r?.basin?.source;
      if (okRun(by.watershed) && b?.runId !== by.watershed.adopted.runId) issue("chain_mismatch", `el caudal (${df.adopted.runId}) se calculó con la cuenca ${b?.runId ?? "dada a mano"}, no con la adoptada ${by.watershed.adopted.runId}`, ["design_flow"]);
      if (!by.watershed.adopted && b?.runId) issue("chain_incomplete", `el caudal usa la cuenca ${b.runId}, que no está adoptada en adopted.watershed`, ["watershed", "design_flow"]);
      const gs = r?.methods?.find((x) => x.id === "gauge")?.station;
      if (gs?.runId && okRun(by.streamflow) && gs.runId !== by.streamflow.adopted.runId) issue("chain_mismatch", `el caudal (${df.adopted.runId}) usó la estación de la corrida ${gs.runId}, no la adoptada ${by.streamflow.adopted.runId}`, ["design_flow"]);
      if (gs?.runId && !by.streamflow.adopted) issue("chain_incomplete", `el caudal usa la estación de la corrida ${gs.runId}, que no está adoptada en adopted.streamflow`, ["streamflow", "design_flow"]);
    }
    const st = work.length ? by[work[0]] : null;
    if (okRun(st)) {
      const f = (st._result?.culvert ?? st._result?.bridge)?.flows;
      if (okRun(by.design_flow) && f?.runId !== by.design_flow.adopted.runId) issue("chain_mismatch", `la obra (${st.adopted.runId}) usó ${f?.runId ? `el caudal ${f.runId}` : "caudales dados a mano"}, no el caudal adoptado ${by.design_flow.adopted.runId}`, [st.key]);
      if (!by.design_flow.adopted && f?.runId) issue("chain_incomplete", `la obra usa el caudal ${f.runId}, que no está adoptado en adopted.design_flow`, ["design_flow", st.key]);
    }
    for (const c of chain) for (const k of c.stages) {
      const s = by[k];
      if (!s) continue;
      s.issues.push(c.message);
      if (s.state === "ok") s.state = "verify";
    }

    // the auxiliary ops of the chain (reach, terrain, data): their latest run; terrain is adoptable
    const aux = ["terrain", "profiles", "return_period", "rainfall", "stations"].map((k) => {
      if (k === "terrain" && isObj(data.adopted?.terrain)) return stage("terrain", false);
      const latest = latestOf(k);
      return { key: k, op: k, label: LABEL[k] ?? k, required: false, adoptable: ADOPTABLE.includes(k), inputs: STAGE_INPUTS[k] ?? [], adopted: null, run: null,
        state: latest ? "available" : "optional", issues: [], values: [],
        latest: latest ? { runId: latest.runId, status: latest.status, startedAt: latest.startedAt } : null, newer: false,
        runCount: all.filter((r) => r.op === k).length };
    });

    // the latest memoria: its file, and whether it came out as a draft
    let report = null;
    const rep = latestOf("report");
    if (rep) {
      const s = show(store, rep.runId);
      if (s.ok) {
        const doc = s.files.find((f) => f.role === "report");
        report = { runId: rep.runId, status: s.manifest.status, startedAt: s.manifest.startedAt, intact: s.intact,
          draft: s.result?.draft ?? null, quality: s.result?.quality ?? null, file: doc?.path ?? null,
          flags: (s.result?.flags ?? []).map((f) => ({ code: f.code, message: f.message })) };
      }
    }

    for (const s of [...stages, ...aux]) delete s._result;
    return {
      ok: true, case: cp, store, contractVersion: CONTRACT_VERSION, valid: v.ok, errors: v.errors, warnings: v.warnings,
      name: data.name ?? null, structure: data.structure ?? null, site: data.site ?? null,
      stages, aux, chain, report, runCount: all.length, otherCases: listed.otherCases,
    };
  } catch (e) {
    return fail("status", e.message);
  }
}
