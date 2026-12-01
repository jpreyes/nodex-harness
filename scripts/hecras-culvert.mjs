#!/usr/bin/env node
// Minimal HEC-RAS 6 steady-flow project for one culvert of a `culvert` case (HIDRO-CONTRACT §4.7),
// used to contrast our culvert hydraulics with an independent implementation (HEC-RAS culvert
// routines: FHWA HDS-5 inlet-control equations by chart and scale, and its own outlet-control
// energy balance with a backwater profile inside the barrel).
//
// usage: node scripts/hecras-culvert.mjs <case.hidro.json> <outDir> [--flows q1,q2,...] [--chart c --scale s]
//
// Layout (river "Cauce", reach "Tramo", river stations in m):
//   approach  RS 1200, 1100, U  — wide flat pool (bottom 4 × the culvert opening width, at least
//                                 20 m), slope 0.001, ending at the inlet invert
//   culvert   RS U − 1          — the culvert, upstream face 1 m below RS U, road crest well above
//                                 any headwater so there is no weir flow
//   outlet    RS 200, 100, 0    — the case's tailwater channel (prismatic, its n and slope, normal
//                                 depth at RS 0), invert at RS 200 = outlet invert; without a
//                                 tailwater channel, a wide steep channel 1 m + D below the
//                                 outlet invert (free outfall: TW under the invert)
// The barrel slope is entered through the inverts: Δz = L·S, as in ec. 3.703.304(2).1.

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Our inlet code (Lámina 3.703.303.A, the FHWA/HYDRAIN polynomial table) → HDS-5 chart and scale.
export const HECRAS_CHART = {
  1: { chart: 1, scale: 1, label: "Chart 1 concrete pipe, square edge with headwall" },
  2: { chart: 1, scale: 2, label: "Chart 1 concrete pipe, groove end with headwall" },
  3: { chart: 1, scale: 3, label: "Chart 1 concrete pipe, groove end projecting" },
  4: { chart: 2, scale: 1, label: "Chart 2 CMP, headwall" },
  5: { chart: 2, scale: 2, label: "Chart 2 CMP, mitered to conform to slope" },
  6: { chart: 2, scale: 3, label: "Chart 2 CMP, projecting" },
  7: { chart: 8, scale: 1, label: "Chart 8 box, wingwalls flared 30° to 75°" },
  8: { chart: 8, scale: 2, label: "Chart 8 box, wingwalls flared 90° or 15°" },
  9: { chart: 8, scale: 3, label: "Chart 8 box, wingwalls flared 0° (extensions of sides)" },
  10: { chart: 9, scale: 1, label: "Chart 9 box, 45° flared wingwalls, top edge bevel d = 0.043D" },
};

const RIVER = "Cauce", REACH = "Tramo";
const f8 = (v) => { const s = String(+(+v).toFixed(4)); return (s.length > 8 ? (+v).toPrecision(6) : s).padStart(8); };
const rows = (vals, perLine) => { const out = []; for (let i = 0; i < vals.length; i += perLine) out.push(vals.slice(i, i + perLine).map(f8).join("")); return out; };
const rsField = (rs) => String(rs).padEnd(8);

function xs(rs, lenToNext, pts, n, banks) {
  const sta = pts.map((p) => p.s);
  return [
    `Type RM Length L Ch R = 1 ,${rsField(rs)},${lenToNext},${lenToNext},${lenToNext}`,
    `#Sta/Elev= ${pts.length} `,
    ...rows(pts.flatMap((p) => [p.s, p.z]), 10),
    `#Mann= 3 , 0 , 0 `,
    ...rows([sta[0], n, 0, banks[0], n, 0, banks[1], n, 0], 9),
    `Bank Sta=${banks[0]},${banks[1]}`,
    `XS Rating Curve= 0 ,0`,
    `Exp/Cntr=0.3,0.1`,
    ``,
  ];
}

/** Rectangular-ish section: flat bottom of width b at z0, walls up to z0 + h, shifted by s0. */
const box = (b, z0, h, s0 = 0) => [{ s: s0, z: z0 + h }, { s: s0 + 0.01, z: z0 }, { s: s0 + b - 0.01, z: z0 }, { s: s0 + b, z: z0 + h }];

/**
 * @param {{ shape: "circular"|"box", code: number, D: number, B?: number, barrels?: number, L: number,
 *           S: number, n: number, Ke: number, flows: number[], chart?: number, scale?: number,
 *           tailwater?: { section: {s:number,z:number}[], n: number, slope: number } | null,
 *           title?: string }} spec
 */
export function buildProject(spec) {
  const N = spec.barrels ?? 1, D = spec.D, B = spec.shape === "box" ? spec.B : spec.D;
  const gap = Math.max(0.4, Math.min(1, D / 2)); // barrel spacing of 3.703.204(1)
  const opening = N * B + (N - 1) * gap;
  const { chart, scale } = spec.chart ? spec : HECRAS_CHART[spec.code];
  const zOut = 100, zIn = zOut + spec.L * spec.S;
  const wall = 4 * D + 10;                          // section walls: far above any headwater
  const road = zIn + 4 * D + 5;                     // road crest: no weir flow
  const bApp = Math.max(20, 4 * opening);
  const sApp = 5;                                   // approach bottom starts here
  const center = sApp + bApp / 2;                   // culvert centerline station (approach)
  const U = 1000, dist = 1, width = spec.L;         // RS of the XS at the inlet; deck distance and width

  const L = [`Geom Title=${spec.title ?? "nxh culvert"}`, `Program Version=6.60`, `Viewing Rectangle= 0 , 1 , 1 , 0 `, ``,
    `River Reach=${RIVER.padEnd(16)},${REACH.padEnd(16)}`, `Reach XY= 2 `,
    `${"0".padStart(16)}${"1".padStart(16)}${"0".padStart(16)}${"0".padStart(16)}`,
    `Rch Text X Y=0,0.5`, `Reverse River Text= 0 `, ``];
  // approach pool
  const app = (z) => [{ s: 0, z: z + wall }, ...box(bApp, z, wall, sApp).slice(1, 3), { s: sApp + bApp + 5, z: z + wall }];
  L.push(...xs(1200, 100, app(zIn + 0.2), 0.035, [0, sApp + bApp + 5]));
  L.push(...xs(1100, 100, app(zIn + 0.1), 0.035, [0, sApp + bApp + 5]));
  L.push(...xs(U, dist + width + dist, app(zIn), 0.035, [0, sApp + bApp + 5]));

  // culvert node
  const stations = [0, sApp + bApp + 5];
  const cl = Array.from({ length: N }, (_, i) => center - opening / 2 + B / 2 + i * (B + gap));
  L.push(`Type RM Length L Ch R = 2 ,${rsField(U - dist)},,,`,
    `Bridge Culvert--1,0,-1,-1, 0 `,
    `Deck Dist Width WeirC Skew NumUp NumDn MinLoCord MaxHiCord MaxSubmerge Is_Ogee`,
    `${dist},${width},1.44,0, 2, 2, , , 0.98, 0, 0,0,,`,
    ...rows(stations, 10), ...rows([road, road], 10), ...rows([zOut, zOut], 10),
    ...rows(stations, 10), ...rows([road, road], 10), ...rows([zOut, zOut], 10),
    `BR Coef=-1 , 0 , 0 ,, 0 ,,,0.8,-1,,0,`,
    `WSPro=,,,, 1 ,,,, 0 ,,,, 0 ,,,,-1 ,-1 ,-1 , 0 , 0 , 0 , 0 , 0 `,
    // shape (1 circular, 2 box), rise, span, length, n, Ke, exit coef, chart, scale, US invert, DS invert,
    // barrels, name, solution criterion (0 = highest upstream energy), depth with bottom n
    `Multiple Barrel Culv=${spec.shape === "box" ? 2 : 1},${D},${spec.shape === "box" ? B : D},${spec.L},${spec.n},${spec.Ke},1,${chart},${scale},${+zIn.toFixed(4)},${zOut}, ${N},Culvert #1      , 0 ,0`,
    ...rows(cl.flatMap((c) => [c, c]), 10),
    `Culvert Bottom n=${spec.n}`,
    `BC Design=,, 0 ,, 0 ,,,,,,`, `BC Use User HTab Curves=0`, `BC User HTab FreeFlow(D)= 0 `, ``);

  // outlet channel: the case's tailwater channel, centred on the culvert, or a free outfall
  let dn, dnSlope, dnN;
  if (spec.tailwater) {
    const t = spec.tailwater, z0 = Math.min(...t.section.map((p) => p.z));
    const s0 = Math.min(...t.section.map((p) => p.s)), s1 = Math.max(...t.section.map((p) => p.s));
    const shift = center - (s0 + s1) / 2;
    // walls extended vertically far above the section (no overflow onto the floodplain)
    const pts = t.section.map((p) => ({ s: p.s + shift, z: p.z - z0 }));
    pts[0] = { ...pts[0], z: Math.max(pts[0].z, wall) }; pts[pts.length - 1] = { ...pts[pts.length - 1], z: Math.max(pts[pts.length - 1].z, wall) };
    dn = (z) => pts.map((p) => ({ s: +p.s.toFixed(4), z: +(p.z + z).toFixed(4) }));
    dnSlope = t.slope; dnN = t.n;
  } else {
    const b = Math.max(30, 6 * opening), s0 = center - b / 2;
    dn = (z) => [{ s: s0 - 5, z: z + wall }, ...box(b, z, wall, s0).slice(1, 3), { s: s0 + b + 5, z: z + wall }];
    dnSlope = 0.01; dnN = 0.035;
  }
  const zDn = spec.tailwater ? zOut : zOut - (1 + D);
  for (const [rs, len] of [[200, 100], [100, 100], [0, 0]]) {
    const pts = dn(zDn - (200 - rs) * dnSlope);
    L.push(...xs(rs, len, pts, dnN, [pts[0].s, pts[pts.length - 1].s]));
  }
  L.push(`Chan Stop Cuts=-1`, ``, `Use User Specified Reach Order=0`, `GIS Ratio Cuts To Invert=-1`, `GIS Limit At Bridges=0`, `Composite Channel Slope=5`, ``);

  const P = spec.flows.length;
  const F = [`Flow Title=nxh flows`, `Program Version=6.60`, `Number of Profiles= ${P} `,
    `Profile Names=${spec.flows.map((_, i) => `Q${i + 1}`).join(",")}`,
    `River Rch & RM=${RIVER},${REACH},${rsField(1200)}`, ...rows(spec.flows, 10)];
  for (let i = 1; i <= P; i++) F.push(`Boundary for River Rch & Prof#=${RIVER},${REACH}, ${i} `, `Up Type= 0 `, `Dn Type= 3 `, `Dn Slope=${dnSlope}`);
  F.push(`DSS Import StartDate=`, `DSS Import StartTime=`, `DSS Import EndDate=`, `DSS Import EndTime=`, `DSS Import GetInterval= 0 `, `DSS Import Interval=`, `DSS Import GetPeak= 0 `, `DSS Import FillOption= 0 `, ``);

  const Pl = [`Plan Title=nxh culvert`, `Program Version=6.60`, `Short Identifier=nxh`, `Simulation Date=,,,`,
    `Geom File=g01`, `Flow File=f01`, `Subcritical Flow`, `K Sum by GR= 0 `, `Std Step Tol= 0.001 `, `Critical Tol= 0.001 `,
    `Num of Std Step Trials= 40 `, `Max Error Tol= 0.1 `, `Flow Tol Ratio= 0.001 `, `Split Flow NTrial= 30 `, `Split Flow Tol= 0.006 `,
    `Split Flow Ratio= 0.02 `, `Log Output Level= 0 `, `Friction Slope Method= 1 `, `Parabolic Critical Depth`,
    `Global Vel Dist= 0 , 0 , 0 `, `Global Log Level= 0 `, `CheckData=True`, `Encroach Param=-1 ,0,0, 0 `, `Run HTab= 0 `, `Run UNet= 0 `,
    `Run Sediment= 0 `, `Run PostProcess= 0 `, `Run WQNet= 0 `, `Run RASMapper= 0 `, `Echo Input=False`, `Echo Parameters=False`,
    `Echo Output=False`, `Write Detailed= 0 `, ``];

  const Pr = [`Proj Title=${spec.title ?? "nxh culvert"}`, `Current Plan=p01`, `Default Exp/Contr=0.3,0.1`, `SI Units`,
    `Geom File=g01`, `Flow File=f01`, `Plan File=p01`, `Y Axis Title=Elevation`, `X Axis Title(PF)=Main Channel Distance`,
    `X Axis Title(XS)=Station`, `BEGIN DESCRIPTION:`, ``, `END DESCRIPTION:`, `DSS File=dss`, ``];

  return {
    files: { "nxh.prj": Pr.join("\r\n"), "nxh.g01": L.join("\r\n"), "nxh.f01": F.join("\r\n"), "nxh.p01": Pl.join("\r\n") },
    layout: { river: RIVER, reach: REACH, rsInlet: U, rsCulvert: U - dist, rsOutlet: 200, zInlet: zIn, zOutlet: zOut, chart, scale, freeOutfall: !spec.tailwater },
  };
}

/** Write the project into dir; returns the .prj path and the layout. */
export function writeProject(dir, spec) {
  mkdirSync(dir, { recursive: true });
  const p = buildProject(spec);
  for (const [name, text] of Object.entries(p.files)) writeFileSync(join(dir, name), text, "latin1");
  return { prj: join(dir, "nxh.prj"), layout: p.layout };
}

/** Spec from a case (inputs.culvert), with the MC tables for n and Ke when the case gives names. */
export async function specFromCase(caseData, extra = {}) {
  const { MC } = await import("../engine/src/mc/tables.js");
  const w = caseData.inputs.culvert, CT = MC.culverts;
  return {
    shape: w.shape, code: w.code, D: w.D_m, B: w.B_m, barrels: w.barrels ?? 1, L: w.length_m, S: w.slope,
    n: w.n ?? CT.manning_n.rows[w.material], Ke: w.Ke ?? CT.ke.rows[w.entrance],
    flows: [w.Q?.design, w.Q?.verification].filter((q) => Number.isFinite(q)),
    tailwater: w.tailwater?.channel ?? null, title: caseData.name, ...extra,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const flows = opt("--flows"), chart = opt("--chart"), scale = opt("--scale");
  const [casePath, outDir] = args;
  if (!casePath || !outDir) { console.error("usage: node scripts/hecras-culvert.mjs <case.hidro.json> <outDir> [--flows q1,q2] [--chart c --scale s]"); process.exit(2); }
  const spec = await specFromCase(JSON.parse(readFileSync(casePath, "utf8")), {
    ...(flows ? { flows: flows.split(",").map(Number) } : {}), ...(chart ? { chart: +chart, scale: +(scale ?? 1) } : {}),
  });
  const { prj, layout } = writeProject(resolve(outDir), spec);
  console.log(JSON.stringify({ prj, layout }, null, 2));
}
