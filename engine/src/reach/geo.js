// Reach geometry (HIDRO-CONTRACT §4.11): UTM on WGS84 and polyline helpers for the reach axis and
// its cross-section lines. Pure functions, no Node imports: the `nxh map` page loads this same file
// (served as /geo.js), so the viewer and the engine measure stations and widths the same way.
//
// UTM by the Krüger series to n³ (Karney 2011), millimetre-accurate within a zone. Stations, widths
// and offsets are measured in the UTM zone of the first vertex of the axis.

const A_ = 6378137, F_ = 1 / 298.257223563, K0 = 0.9996;
const N_ = F_ / (2 - F_);
const AA = (A_ / (1 + N_)) * (1 + N_ ** 2 / 4 + N_ ** 4 / 64);
const ALPHA = [N_ / 2 - (2 / 3) * N_ ** 2 + (5 / 16) * N_ ** 3, (13 / 48) * N_ ** 2 - (3 / 5) * N_ ** 3, (61 / 240) * N_ ** 3];
const BETA = [N_ / 2 - (2 / 3) * N_ ** 2 + (37 / 96) * N_ ** 3, (1 / 48) * N_ ** 2 + (1 / 15) * N_ ** 3, (17 / 480) * N_ ** 3];
const DELTA = [2 * N_ - (2 / 3) * N_ ** 2 - 2 * N_ ** 3, (7 / 3) * N_ ** 2 - (8 / 5) * N_ ** 3, (56 / 15) * N_ ** 3];
const E2 = 2 * Math.sqrt(N_) / (1 + N_);
const RAD = Math.PI / 180;

/** UTM zone of a longitude (1–60) and hemisphere of a latitude. */
export const utmZoneOf = (lon, lat) => ({ zone: Math.min(Math.max(Math.floor((lon + 180) / 6) + 1, 1), 60), south: lat < 0 });

/** WGS84 lon/lat → UTM { x, y } in a given zone. @param {number} lon @param {number} lat @param {{ zone: number, south: boolean }} z */
export function toUtm(lon, lat, z) {
  const phi = lat * RAD, lam = (lon - (z.zone * 6 - 183)) * RAD;
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - E2 * Math.atanh(E2 * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let x = eta, y = xi;
  for (let j = 1; j <= 3; j++) {
    x += ALPHA[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    y += ALPHA[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return { x: 500000 + K0 * AA * x, y: (z.south ? 10000000 : 0) + K0 * AA * y };
}

/** UTM → WGS84 [lon, lat]. */
export function fromUtm(x, y, z) {
  const xi = (y - (z.south ? 10000000 : 0)) / (K0 * AA), eta = (x - 500000) / (K0 * AA);
  let xp = xi, ep = eta;
  for (let j = 1; j <= 3; j++) {
    xp -= BETA[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    ep -= BETA[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xp) / Math.cosh(ep));
  let phi = chi;
  for (let j = 1; j <= 3; j++) phi += DELTA[j - 1] * Math.sin(2 * j * chi);
  const lam = Math.atan2(Math.sinh(ep), Math.cos(xp));
  return [z.zone * 6 - 183 + lam / RAD, phi / RAD];
}

/**
 * A projected CRS this module handles: WGS84 UTM (EPSG 326zz / 327zz), SIRGAS-Chile UTM 19S / 18S
 * (EPSG 5361 / 5362, same as WGS84 within a metre), or "UTM 19S"-style text. PSAD56 and SAD69 are
 * refused: their datum shift is hundreds of metres. Returns { zone, south, label } or null for lon/lat.
 * @param {string|number|null|undefined} crs
 */
export function parseCrs(crs) {
  if (crs == null || crs === "" || /^(lonlat|wgs84|epsg:4326|4326)$/i.test(String(crs).trim())) return null;
  const s = String(crs).trim().toUpperCase().replace(/\s+/g, "");
  const m = s.match(/^(?:EPSG:)?(\d{4,5})$/);
  if (m) {
    const c = Number(m[1]);
    if (c >= 32601 && c <= 32660) return { zone: c - 32600, south: false, label: `EPSG:${c}` };
    if (c >= 32701 && c <= 32760) return { zone: c - 32700, south: true, label: `EPSG:${c}` };
    if (c === 5361) return { zone: 19, south: true, label: "EPSG:5361" };
    if (c === 5362) return { zone: 18, south: true, label: "EPSG:5362" };
    if ([24877, 24878, 24879, 24880, 29187, 29188, 29189, 29190, 29191].includes(c))
      throw new Error(`crs EPSG:${c}: PSAD56/SAD69 no se transforma aquí (el cambio de datum es de cientos de metros); transforme los puntos a WGS84 o SIRGAS UTM`);
    throw new Error(`crs EPSG:${c}: se aceptan WGS84 UTM (EPSG 326zz/327zz), SIRGAS-Chile UTM (5361, 5362) o lon/lat`);
  }
  const u = s.match(/^UTM(\d{1,2})([NS])$/) ?? s.match(/^(\d{1,2})([NS])$/);
  if (u && +u[1] >= 1 && +u[1] <= 60) return { zone: +u[1], south: u[2] === "S", label: `UTM ${u[1]}${u[2]} (WGS84)` };
  throw new Error(`crs "${crs}": use "EPSG:32719", "UTM 19S" o "lonlat"`);
}

// ------------------------------------------------------------------ polylines in a metric frame

/** A metric frame for a reach: the UTM zone of its first axis vertex. */
export function frameOf(axis) {
  const z = utmZoneOf(axis[0][0], axis[0][1]);
  return { ...z, fwd: ([lon, lat]) => { const p = toUtm(lon, lat, z); return [p.x, p.y]; }, inv: ([x, y]) => fromUtm(x, y, z) };
}

/** Cumulative lengths of a polyline [[x, y], …]. */
export function cumLength(pts) {
  const c = [0];
  for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return c;
}

/** Closest point of a polyline to p: { t (distance along), offset (signed: + to the left of the direction), x, y, seg }. */
export function project(pts, p) {
  const c = cumLength(pts);
  let best = null;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-12;
    const u = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2));
    const x = ax + u * dx, y = ay + u * dy, d = Math.hypot(p[0] - x, p[1] - y);
    if (!best || d < best.d) {
      const side = Math.sign(dx * (p[1] - ay) - dy * (p[0] - ax)) || 1;
      best = { d, t: c[i - 1] + u * Math.sqrt(L2), offset: side * d, x, y, seg: i - 1 };
    }
  }
  return best;
}

/** Point and unit direction at distance t along a polyline (clamped to its ends). */
export function pointAt(pts, t) {
  const c = cumLength(pts);
  const L = c[c.length - 1];
  const tt = Math.max(0, Math.min(L, t));
  let i = 1;
  while (i < pts.length - 1 && c[i] < tt) i++;
  const [ax, ay] = pts[i - 1], [bx, by] = pts[i], seg = c[i] - c[i - 1] || 1e-12;
  const u = (tt - c[i - 1]) / seg;
  return { x: ax + u * (bx - ax), y: ay + u * (by - ay), dir: [(bx - ax) / seg, (by - ay) / seg] };
}

/** Intersection of segment p1–p2 with segment q1–q2: the parameter along p, or null. */
function segX(p1, p2, q1, q2) {
  const r = [p2[0] - p1[0], p2[1] - p1[1]], s = [q2[0] - q1[0], q2[1] - q1[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-12) return null;
  const qp = [q1[0] - p1[0], q1[1] - p1[1]];
  const t = (qp[0] * s[1] - qp[1] * s[0]) / den, u = (qp[0] * r[1] - qp[1] * r[0]) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : null;
}

/**
 * Station of a cross-section line on the axis (both [[lon, lat], …]): the distance along the axis to
 * where the line crosses it, or, if it does not cross, to the projection of the line's midpoint.
 * Returns { station, crosses }.
 */
export function stationOfLine(axis, line) {
  const f = frameOf(axis), A = axis.map(f.fwd), Lp = line.map(f.fwd), c = cumLength(A);
  for (let i = 1; i < A.length; i++) {
    for (let k = 1; k < Lp.length; k++) {
      const t = segX(A[i - 1], A[i], Lp[k - 1], Lp[k]);
      if (t != null) return { station: c[i - 1] + t * (c[i] - c[i - 1]), crosses: true };
    }
  }
  const cl = cumLength(Lp), mid = pointAt(Lp, cl[cl.length - 1] / 2);
  return { station: project(A, [mid.x, mid.y]).t, crosses: false };
}

/** Length of the axis (m). */
export const axisLength = (axis) => { const f = frameOf(axis), c = cumLength(axis.map(f.fwd)); return c[c.length - 1]; };

/** Length of a line [[lon, lat], …] in the frame of the axis (m). */
export const lineLength = (axis, line) => { const f = frameOf(axis), c = cumLength(line.map(f.fwd)); return c[c.length - 1]; };

/**
 * A cross-section line perpendicular to the axis at a station: from the left bank to the right bank
 * looking downstream (HEC-RAS convention), `width` metres long, `shift` metres of its centre to the
 * left of the axis, rotated `rot_deg` counterclockwise from the perpendicular. Returns [[lon, lat], [lon, lat]].
 */
export function perpendicularLine(axis, station, width, { shift = 0, rot_deg = 0 } = {}) {
  const f = frameOf(axis), A = axis.map(f.fwd);
  const p = pointAt(A, station);
  const r = rot_deg * RAD, nl = [-p.dir[1], p.dir[0]]; // left normal (looking downstream)
  const d = [nl[0] * Math.cos(r) - nl[1] * Math.sin(r), nl[0] * Math.sin(r) + nl[1] * Math.cos(r)];
  const cx = p.x + nl[0] * shift, cy = p.y + nl[1] * shift;
  return [f.inv([cx + d[0] * width / 2, cy + d[1] * width / 2]), f.inv([cx - d[0] * width / 2, cy - d[1] * width / 2])];
}

/** Sections every `every` metres along the axis, from station 0 to its end (the end included). */
export function stationsEvery(axis, every) {
  const L = axisLength(axis), out = [];
  for (let s = 0; s < L - 0.25 * every; s += every) out.push(+s.toFixed(3));
  out.push(+L.toFixed(3));
  return out;
}

/** Distance (m) between two lon/lat points in the frame of the axis. */
export const distance = (axis, a, b) => { const f = frameOf(axis), p = f.fwd(a), q = f.fwd(b); return Math.hypot(p[0] - q[0], p[1] - q[1]); };
