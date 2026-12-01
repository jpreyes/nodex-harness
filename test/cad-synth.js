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

/**
 * A DXF text with every coordinate pair mapped: fn(x, y) → [x', y'] on the values of the group codes
 * 10/20, 11/21, 12/22 and 13/23 of each entity (swapped axes, lon/lat).
 */
export function mapDxfXY(text, fn) {
  const L = text.split("\r\n");
  const pending = new Map();
  for (let i = 0; i + 1 < L.length; i += 2) {
    const c = Number(L[i]);
    if (c === 0) pending.clear();
    else if (c >= 10 && c <= 13) pending.set(c, i + 1);
    else if (c >= 20 && c <= 23 && pending.has(c - 10)) {
      const ix = pending.get(c - 10), [x, y] = fn(Number(L[ix]), Number(L[i + 1]));
      L[ix] = String(x); L[i + 1] = String(y);
      pending.delete(c - 10);
    }
  }
  return L.join("\r\n");
}

/**
 * What koi-flow's parser leaves out, on the same V channel: contours as 3D LINEs (z at both ends), survey
 * points as blocks (PTO with a COTA attribute and the insertion at z = 0; PTZ-named blocks with only the
 * insertion z; ROTULO blocks with a point number), the TIN as a polyface mesh, and labelled elevation texts.
 */
export function extrasDxf() {
  const e = [];
  // contours as LINE segments
  for (let z = Z0 + 0.5; z <= Z0 + SIDE * 200 + SLOPE * 300; z += 0.5) for (const side of [-1, 1]) {
    let prev = null;
    for (let y = Y0; y <= Y1; y += 10) {
      const off = (z - Z0 - SLOPE * (y - Y0)) / SIDE;
      if (off < 0 || off > 200) { prev = null; continue; }
      const p = [XC + side * off, y];
      if (prev) e.push(...ent("LINE", "LINEAS", [[10, prev[0]], [20, prev[1]], [30, z], [11, p[0]], [21, p[1]], [31, z]]));
      prev = p;
    }
  }
  e.push(...ent("LINE", "LINEAS", [[10, X0], [20, Y0 - 30], [30, 0], [11, X1], [21, Y0 - 30], [31, 0]])); // a 2D line: no elevation
  // blocks with an elevation attribute (insertion at z = 0), every 25 m
  for (let x = X0; x <= X1; x += 25) for (let y = Y0; y <= Y1; y += 25) {
    e.push(...ent("INSERT", "PTOS", [[66, "1"], [2, "PTO"], [10, x], [20, y], [30, 0]]));
    e.push(...ent("ATTRIB", "PTOS", [[10, x + 1], [20, y], [30, 0], [40, 1], [1, String(e.length)], [2, "NUM"]]));
    e.push(...ent("ATTRIB", "PTOS", [[10, x + 1], [20, y - 1], [30, 0], [40, 1], [1, zAt(x, y).toFixed(3).replace(".", ",")], [2, "COTA"]]));
    e.push("0", "SEQEND", "8", "PTOS");
  }
  // point blocks with the elevation only in the insertion z
  for (let x = X0; x <= X1; x += 50) for (let y = Y0; y <= Y1; y += 50) e.push(...ent("INSERT", "PTZ", [[2, "PTO_TOPO"], [10, x], [20, y], [30, zAt(x, y)]]));
  // label blocks: a point number only (no elevation)
  for (const [x, y] of [[X0 + 10, Y0 + 10], [X1 - 10, Y1 - 10]]) {
    e.push(...ent("INSERT", "ROTULOS", [[66, "1"], [2, "ROTULO"], [10, x], [20, y], [30, 0]]), ...ent("ATTRIB", "ROTULOS", [[10, x], [20, y], [30, 0], [40, 1], [1, "17"], [2, "NUM"]]), "0", "SEQEND", "8", "ROTULOS");
  }
  // the TIN as one polyface mesh (vertices on a 50 m grid, two triangles per square)
  const step = 50, nx = (X1 - X0) / step + 1, ny = (Y1 - Y0) / step + 1;
  const verts = [], faces = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) verts.push([X0 + i * step, Y0 + j * step]);
  // the kink line x = XC is on the grid (XC − X0 = 200 = 4 · 50)
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i + 1, b = a + 1, c = a + nx + 1, d = a + nx; faces.push([a, b, c], [a, c, d]); }
  e.push(...ent("POLYLINE", "MALLA-PF", [[66, "1"], [10, 0], [20, 0], [30, 0], [70, "64"], [71, String(verts.length)], [72, String(faces.length)]]));
  for (const [x, y] of verts) e.push(...ent("VERTEX", "MALLA-PF", [[10, x], [20, y], [30, zAt(x, y)], [70, "192"]]));
  for (const f of faces) e.push(...ent("VERTEX", "MALLA-PF", [[10, 0], [20, 0], [30, 0], [70, "128"], [71, String(f[0])], [72, String(f[1])], [73, String(f[2])]]));
  e.push("0", "SEQEND", "8", "MALLA-PF");
  // labelled elevation texts
  e.push(...ent("TEXT", "COTAS", [[10, XC], [20, Y0 + 150], [30, 0], [40, 1], [1, "Cota 100,30"]]), ...ent("MTEXT", "COTAS", [[10, XC + 50], [20, Y0 + 150], [30, 0], [40, 1], [1, "NT=102.80 m"]]));
  return ["0", "SECTION", "2", "ENTITIES", ...e, "0", "ENDSEC", "0", "EOF", ""].join("\r\n");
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
