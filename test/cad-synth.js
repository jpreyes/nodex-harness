// Synthetic CAD plans for the terrain tests (no client data): a V-shaped channel with a constant slope,
// z(x, y) = Z0 + SIDE·|x − XC| + SLOPE·(y − Y0), in UTM 19S (WGS84) around a point of central Chile.
// Written as an R12-style ASCII DXF (ENTITIES only): a 3DFACE TIN, 3D POLYLINE contours, POINTs with z,
// a numeric TEXT, plus non-terrain layers (a bridge deck, the water surface, a title block).

export const XC = 300200, X0 = 300000, X1 = 300400, Y0 = 6350000, Y1 = 6350300;
export const Z0 = 100, SIDE = 0.05, SLOPE = 0.002;
export const zAt = (x, y) => Z0 + SIDE * Math.abs(x - XC) + SLOPE * (y - Y0);

const f = (v) => (Math.round(v * 1e6) / 1e6).toString();
const ent = (type, layer, codes) => ["0", type, "8", layer, ...codes.flatMap(([c, v]) => [String(c), typeof v === "number" ? f(v) : v])];

/** 3DFACE TIN on a square grid whose lines include x = XC (so the V is exact). */
function tin(layer, step = 20, dx = 0, dy = 0) {
  const out = [];
  for (let x = X0; x < X1; x += step) for (let y = Y0; y < Y1; y += step) {
    const p = [[x, y], [x + step, y], [x + step, y + step], [x, y + step]].map(([a, b]) => [a + dx, b + dy, zAt(a, b)]);
    for (const tri of [[p[0], p[1], p[2], p[2]], [p[0], p[2], p[3], p[3]]]) {
      out.push(...ent("3DFACE", layer, tri.flatMap((q, k) => [[10 + k, q[0]], [20 + k, q[1]], [30 + k, q[2]]])));
    }
  }
  return out;
}

/** Contours every `dz` m as 3D POLYLINEs (two straight lines per level, one on each side of the V). */
function contours(layer, dz = 0.5, dx = 0, dy = 0) {
  const out = [];
  for (let z = Z0 + dz; z <= Z0 + SIDE * 200 + SLOPE * 300; z += dz) {
    for (const side of [-1, 1]) {
      const pts = [];
      for (let y = Y0; y <= Y1; y += 10) {
        const off = (z - Z0 - SLOPE * (y - Y0)) / SIDE;
        if (off < 0 || off > 200) continue;
        pts.push([XC + side * off + dx, y + dy, z]);
      }
      if (pts.length < 2) continue;
      out.push(...ent("POLYLINE", layer, [[66, "1"], [10, 0], [20, 0], [30, 0], [70, "8"]]));
      for (const p of pts) out.push(...ent("VERTEX", layer, [[10, p[0]], [20, p[1]], [30, p[2]], [70, "32"]]));
      out.push("0", "SEQEND", "8", layer);
    }
  }
  return out;
}

/** The plan as DXF text. `which`: which terrain layers to include. */
export function synthDxf({ which = ["tin", "contours", "points"], dx = 0, dy = 0 } = {}) {
  const e = [];
  if (which.includes("tin")) e.push(...tin("MALLA-TIN", 20, dx, dy));
  if (which.includes("contours")) e.push(...contours("CURVAS", 0.5, dx, dy));
  if (which.includes("points")) for (const [x, y] of [[XC, Y0 + 5], [XC, Y0 + 150], [XC, Y1 - 5], [XC - 100, Y0 + 100], [XC + 150, Y0 + 200]]) e.push(...ent("POINT", "PUNTOS", [[10, x + dx], [20, y + dy], [30, zAt(x, y)]]));
  // not terrain: a bridge deck 3 m above the bed, the water surface, a title block with an elevation-like text
  e.push(...ent("LINE", "PUENTE", [[10, XC - 30 + dx], [20, Y0 + 150 + dy], [30, 108], [11, XC + 30 + dx], [21, Y0 + 150 + dy], [31, 108]]));
  e.push(...ent("POLYLINE", "PELO DE AGUA", [[66, "1"], [10, 0], [20, 0], [30, 0], [70, "8"]]), ...ent("VERTEX", "PELO DE AGUA", [[10, XC + dx], [20, Y0 + dy], [30, 101], [70, "32"]]), ...ent("VERTEX", "PELO DE AGUA", [[10, XC + dx], [20, Y1 + dy], [30, 101.6], [70, "32"]]), "0", "SEQEND", "8", "PELO DE AGUA");
  e.push(...ent("TEXT", "ROTULOS", [[10, X0 + dx], [20, Y0 - 20 + dy], [30, 0], [40, 2.5], [1, "PLANO <b>SINTETICO</b>"]]));
  return ["0", "SECTION", "2", "ENTITIES", ...e, "0", "ENDSEC", "0", "EOF", ""].join("\r\n");
}
