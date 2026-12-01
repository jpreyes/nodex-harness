// LandXML TIN surfaces (HIDRO-CONTRACT §4.12) for the base of the terrain op: the <Surface> elements of a
// LandXML 1.x file (Civil 3D, 12d, TBC, CivilCAD exports), their points <P id="…">northing easting
// elevation</P> and triangles <F>i j k</F> (faces flagged invisible, i="1", are left out). Lengths in
// feet are converted to metres. The coordinate system is the file's <CoordinateSystem epsgCode> when it
// has one, else the case must give it.

const FEET = { foot: 0.3048, intlfoot: 0.3048, ussurveyfoot: 1200 / 3937 };

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i"))?.[1] ?? null;

/**
 * Read the TIN surfaces of a LandXML text.
 * @param {string} text
 * @param {{ surface?: string }} [o] the surface to read (by name; default: the one with most faces)
 * @returns {{ surfaces: { name: string, points: number, faces: number }[], name: string, vertices: { x: number, y: number, z: number }[], faces: number[][], epsg: number|null, units: string, scale: number }}
 */
export function readLandXml(text, o = {}) {
  if (!/<LandXML\b/i.test(text)) throw new Error("no es un archivo LandXML (falta <LandXML>)");
  const unitsTag = text.match(/<(Metric|Imperial)\b[^>]*>/i)?.[0] ?? "";
  const linear = (attr(unitsTag, "linearUnit") ?? (/^<Imperial/i.test(unitsTag) ? "foot" : "meter")).toLowerCase();
  const scale = FEET[linear] ?? 1;
  const csTag = text.match(/<CoordinateSystem\b[^>]*>/i)?.[0] ?? "";
  const epsgRaw = attr(csTag, "epsgCode");
  const epsg = epsgRaw && /^\d{4,5}$/.test(epsgRaw.trim()) ? Number(epsgRaw) : null;
  const surfaces = [];
  for (const m of text.matchAll(/<Surface\b([^>]*)>([\s\S]*?)<\/Surface>/gi)) {
    const name = attr(m[1], "name") ?? `superficie ${surfaces.length + 1}`;
    const body = m[2];
    const pnts = body.match(/<Pnts\b[^>]*>([\s\S]*?)<\/Pnts>/i)?.[1] ?? "";
    const facesTxt = body.match(/<Faces\b[^>]*>([\s\S]*?)<\/Faces>/i)?.[1] ?? "";
    surfaces.push({ name, pnts, facesTxt });
  }
  if (!surfaces.length) throw new Error("el LandXML no tiene superficies (<Surface>)");
  const summary = surfaces.map((s) => ({ name: s.name, points: (s.pnts.match(/<P\b/gi) ?? []).length, faces: (s.facesTxt.match(/<F\b/gi) ?? []).length }));
  let pick;
  if (o.surface != null) {
    pick = surfaces.find((s) => s.name === o.surface);
    if (!pick) throw new Error(`el LandXML no tiene la superficie "${o.surface}" (tiene: ${surfaces.map((s) => s.name).join(", ")})`);
  } else pick = surfaces[summary.reduce((b, s, i) => (s.faces > summary[b].faces ? i : b), 0)];
  const idx = new Map(), vertices = [];
  for (const p of pick.pnts.matchAll(/<P\b([^>]*)>([^<]*)<\/P>/gi)) {
    const id = attr(p[1], "id") ?? String(vertices.length + 1);
    const v = p[2].trim().split(/[\s,]+/).map(Number);
    if (v.length < 3 || !v.slice(0, 3).every(Number.isFinite)) continue;
    // LandXML points are northing, easting, elevation
    idx.set(id, vertices.length);
    vertices.push({ x: v[1] * scale, y: v[0] * scale, z: v[2] * scale });
  }
  const faces = [];
  let invisible = 0, broken = 0;
  for (const f of pick.facesTxt.matchAll(/<F\b([^>]*)>([^<]*)<\/F>/gi)) {
    if (attr(f[1], "i") === "1") { invisible++; continue; }
    const ids = f[2].trim().split(/\s+/);
    const k = ids.map((x) => idx.get(x));
    if (k.length < 3 || k.some((x) => x == null)) { broken++; continue; }
    faces.push(k.slice(0, 3));
  }
  if (!faces.length) throw new Error(`la superficie "${pick.name}" del LandXML no tiene triángulos (<Faces><F>)`);
  return { surfaces: summary, name: pick.name, vertices, faces, invisible, broken, epsg, units: linear, scale };
}
