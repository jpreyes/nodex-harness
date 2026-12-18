// Op `export_hecras` (HIDRO-CONTRACT §4.14): the bridge case as a HEC-RAS steady-flow project in
// text (.prj, .g01, .f01, .p01), to open and compute in HEC-RAS. It reads what the bridge op reads
// (sections of the case or of the reach, flows adopted or manual, the other flow profiles) and
// computes no hydraulics. Before handing the files out it reads them back with the importer.

import { bridgeFromReach } from "../reach/reach.js";
import { checkInputs, flowsOf, profileName } from "./bridge.js";
import { hecrasProject } from "../export/hecras.js";
import { parseGeometry, parseFlow } from "../import/hecras.js";

const reject = (errs) => { throw Object.assign(new Error(errs.join("; ")), { inputErrors: errs }); };
const num = (v) => typeof v === "number" && Number.isFinite(v);
const zMin = (pts) => Math.min(...pts.map((p) => p.z));

export default {
  name: "export_hecras",
  summary: "Exporta el puente y su tramo a un proyecto HEC-RAS de flujo permanente en texto (.prj, .g01, .f01, .p01), con todos los perfiles de caudal; no calcula.",
  needsCase: true,

  /** @param {{ caseData: any, casePath: string }} ctx */
  async run({ caseData, casePath }) {
    if (caseData.structure.type !== "bridge") reject([`structure.type is "${caseData.structure.type}"; export_hecras writes bridge cases (for a culvert: scripts/hecras-culvert.mjs builds a contrast model)`]);
    const fr = bridgeFromReach(caseData);
    if (fr.errors.length) reject(fr.errors);
    const w = fr.w;
    const errs = checkInputs(w);
    if (errs.length) reject(errs);
    const flags = [];
    const flag = (code, message) => { if (!flags.some((f) => f.code === code)) flags.push({ code, message }); };
    const fl = flowsOf(caseData, casePath, w, flag);
    const flows = [{ name: `Diseno T=${fl.T.T_design}`, Q: fl.design }];
    if (num(fl.verification)) flows.push({ name: `Verif T=${fl.T.T_verification}`, Q: fl.verification });
    for (const p of w.profiles ?? []) {
      const Q = num(p.Q) ? p.Q : fl.at?.(p.T);
      if (!num(Q)) reject([`profiles "${profileName(p)}": no flow for T = ${p.T}; give its Q`]);
      flows.push({ name: profileName(p), Q });
    }
    const secs = [...w.sections].sort((a, b) => a.station - b.station), last = secs[secs.length - 1];
    const bedSlope = (zMin(secs[0].pts) - zMin(last.pts)) / ((last.station - secs[0].station) || 1);
    const downstream = num(w.downstream?.wse_m) ? { wse_m: w.downstream.wse_m, slope: Math.max(1e-4, bedSlope) } : { slope: num(w.downstream?.slope) ? w.downstream.slope : Math.max(1e-4, bedSlope) };
    if (!w.downstream) flag("downstream_normal_depth", `condición de borde aguas abajo: altura normal con la pendiente media del lecho del tramo (${downstream.slope.toPrecision(3)})`);

    const p = hecrasProject({ name: caseData.name ?? "nxh", w, reach: w === fr.w && caseData.inputs?.bridge?.fromReach ? caseData.inputs.reach : null, flows, downstream,
      regime: w.regime, frictionSlope: w.frictionSlope });
    for (const n of p.notes) flag(n.code, n.message);

    // the files must read back: same cross sections, same points, same flows
    const g = parseGeometry(p.files[`${p.base}.g01`]), f = parseFlow(p.files[`${p.base}.f01`]);
    const back = g.reaches[0]?.nodes ?? [], want = p.nodes;
    if (back.length !== want.length || back.some((n, i) => n.rs !== want[i].rs || (n.type === "xs") !== (want[i].kind === "xs") || (n.type === "xs" && n.pts?.length !== want[i].points)))
      throw new Error("export_hecras: the geometry file did not read back as written");
    if (f.profiles.length !== flows.length || f.flows[0]?.q.some((q, i) => Math.abs(q - flows[i].Q) > 1e-3 * Math.max(1, flows[i].Q)))
      throw new Error("export_hecras: the flow file did not read back as written");

    return {
      op: "export_hecras",
      quality: "ok",
      flags,
      values: [],
      warnings: flags.map((x) => x.message),
      hecras: { project: `${p.base}.prj`, files: Object.keys(p.files), river: p.river, reach: p.reach, crs: p.crs, nodes: p.nodes, profiles: p.profiles, downstream,
        flows: fl.source },
      artifacts: Object.entries(p.files).map(([file, text]) => ({ role: `hecras_${file.split(".").pop()}`, file, content: Buffer.from(text, "latin1") })),
    };
  },
};
