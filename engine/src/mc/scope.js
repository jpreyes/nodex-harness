// Scope of each flood method and each Tc formula: the MC-V3 (2019) and the DGA (1995) say for which
// basins each one was developed, and outside that scope it is not used. Every rule carries the clause
// it comes from; where the manual is qualitative ("cuencas de montaña"), the numeric reading used
// here is stated in the reason, so the engineer can see it and override it with a justification.
//
// MC-V3 2019 (PDF pages): 3.702.5 Racional, A < 25 km² (p. 693) · Tabla 3.702.501.A, observations
// per formula (p. 694) · Tabla 3.702.503.B, relief classes (p. 696) · 3.702.6 DGA methods only for
// preliminary estimates (p. 696) · 3.702.7 unit hydrographs 25–4.500 km², synthetic relations for
// central and southern basins of 80–4.500 km² (pp. 696–697) · 3.702.3 records at the point (p. 679) ·
// 3.702.8 regional analysis in a homogeneous region, test of 3.702.801 (pp. 698–699).
// DGA (1995): §1 flood methods valid for T under 100 years · §2.3 Tc by the California formula ·
// §3.1.1 DGA-AC, §3.1.2 Verni-King and §3.1.3 rational formula: regions III–IX, pluvial areas of
// 20–10.000 km² (the rational's coefficients only in natural basins) · §3.2.1/§3.2.2/§3.2.4 synthetic
// UH (Linsley and Gray): regions III–X, pluvial areas of 10–4.500 km², no lakes or regulation works
// altering the flood wave, one main channel. The DGA areas are PLUVIAL areas (below the snow line):
// design_flow passes the area each method uses.

import { MC_EDITION } from "./tables.js";

// Regional limits by latitude of the centroid (approximate: regions are administrative, the DGA
// studies used the pre-2007 regions, so "X" includes today's Los Ríos).
export const REGION_LAT = { III_IX: { north: -25.3, south: -39.6, label: "III a IX" }, III_X: { north: -25.3, south: -44.0, label: "III a X" } };
const dec = (x, d) => x.toFixed(d).replace(".", ",").replace("-", "−");
const inRegion = (lat, r) => (Number.isFinite(lat) ? lat <= r.north && lat >= r.south : null);

const MC = (clause) => `${MC_EDITION}, ${clause}`;
// relief classes of Tabla 3.702.503.B: plano < 5 %, cerros 5–10 %, montañoso 10–30 %, escarpado > 30 %
const RELIEF = { mountain: 0.10, sloped: 0.05 };
const SMALL_KM2 = 25; // the MC calls basins under 25 km² "cuencas pequeñas" (3.702.5)
export const DGA_T_MAX = 100; // DGA §1: "inferiores a 100 años"; its tables reach T = 100, which is accepted
export const IDF_MAX_MIN = 1440; // the IDF of 3.702.4 (tables and coefficients) runs from 5 min to 24 h
const STORM_METHODS = new Set(["rational", "hu_linsley", "hu_gray", "dga_rational"]); // rain of duration Tc from the IDF

/**
 * Scope of a Tc formula of Tabla 3.702.501.A.
 * @param {string} id @param {{ A: number, slopeMean?: number }} b @param {{ landUse?: string, CN?: number }} o
 * @returns {{ applies: boolean|null, reason: string, source: string }}  applies null = could not be checked
 */
export function tcScope(id, b, o = {}) {
  const src = MC("Tabla 3.702.501.A, columna Observaciones");
  const s = b.slopeMean;
  switch (id) {
    case "spanish":
      return { applies: true, reason: "sin restricción en la tabla", source: src };
    case "california":
      if (!Number.isFinite(s)) return { applies: null, reason: "«cuencas de montaña»: falta la pendiente media de la cuenca para comprobarlo", source: src };
      return s >= RELIEF.mountain
        ? { applies: true, reason: `«cuencas de montaña»: pendiente media ${(s * 100).toFixed(0)} % ≥ 10 % (montañoso o escarpado, Tabla 3.702.503.B)`, source: src }
        : { applies: false, reason: `«cuencas de montaña»: pendiente media ${(s * 100).toFixed(0)} % < 10 % (bajo «montañoso» de la Tabla 3.702.503.B)`, source: src };
    case "giandotti": {
      const why = [];
      if (b.A >= SMALL_KM2) why.push(`área ${dec(b.A, 1)} km² ≥ 25 km² (el MC llama pequeñas a las de menos de 25 km², 3.702.5)`);
      if (Number.isFinite(s) && s < RELIEF.sloped) why.push(`pendiente media ${(s * 100).toFixed(0)} % < 5 % (relativamente plana, Tabla 3.702.503.B)`);
      if (why.length) return { applies: false, reason: `«cuencas pequeñas con pendiente»: ${why.join("; ")}`, source: src };
      return { applies: Number.isFinite(s) ? true : null, reason: `«cuencas pequeñas con pendiente»: área ${dec(b.A, 1)} km² < 25 km²${Number.isFinite(s) ? `, pendiente media ${(s * 100).toFixed(0)} %` : "; falta la pendiente media"}`, source: src };
    }
    case "scs":
      if (o.landUse === "urban") return { applies: false, reason: "«cuencas rurales»: la cuenca está declarada urbana", source: src };
      return { applies: true, reason: "«cuencas rurales»: cuenca natural o rural (inputs.design_flow.landUse distinto de \"urban\")", source: src };
    default:
      return { applies: null, reason: "fórmula sin regla de alcance", source: src };
  }
}

/**
 * Scope of a flood method for a basin. `perT` lists the periods outside the method's scope.
 * @param {string} id
 * @param {{ A: number, lat?: number, Ts: number[], regulated?: { flagged: boolean, cleared: boolean, note?: string },
 *           landUse?: string, homogeneity?: string, tcStorm?: number }} c  A: the area the method uses (pluvial for the DGA methods);
 *   tcStorm: storm duration of the methods that read the IDF at Tc (min)
 * @returns {{ applies: boolean, reasons: string[], notes: string[], outT: Record<number, string>, source: string }}
 */
export function methodScope(id, c) {
  const reasons = [], notes = [], outT = {};
  const tLimit = (src) => { for (const T of c.Ts) if (T > DGA_T_MAX) outT[T] = `T = ${T} años: la DGA valida sus métodos para T de hasta 100 años (${src})`; };
  let source;
  if (STORM_METHODS.has(id) && Number.isFinite(c.tcStorm) && c.tcStorm > IDF_MAX_MIN)
    reasons.push(`la tormenta dura Tc = ${dec(c.tcStorm, 0)} min, más que las 24 h de la curva IDF (${MC("3.702.4")}): la lluvia de esa duración no está definida`);
  switch (id) {
    case "rational":
      source = MC("3.702.5");
      if (!(c.A < SMALL_KM2)) reasons.push(`área ${dec(c.A, 1)} km²: el método racional es utilizable en cuencas menores que 25 km² (${MC("3.702.5")})`);
      break;
    case "hu_linsley":
    case "hu_gray": {
      const sec = id === "hu_gray" ? "§3.2.2" : "§3.2.1";
      source = `${MC("3.702.7")}; DGA (1995) ${sec} y §3.2.4`;
      if (c.A < 10 || c.A > 4500) reasons.push(`área pluvial ${dec(c.A, 1)} km² fuera de 10–4.500 km² (DGA ${sec}; el MC acepta hidrogramas unitarios entre 25 y 4.500 km², 3.702.7)`);
      const r = inRegion(c.lat, REGION_LAT.III_X);
      if (r === false) reasons.push(`centroide en ${dec(c.lat, 2)}°, fuera de las regiones III a X (DGA §3.2.4)`);
      if (r === null) notes.push("sin latitud del centroide: no se comprobó que la cuenca esté entre las regiones III y X");
      if (c.regulated?.flagged && !c.regulated.cleared) reasons.push(`la cuenca tiene un tramo del cauce a cota constante (probable embalse, tranque o lago): el hidrograma sintético vale sin lagos ni obras de regulación que alteren la onda de crecida (DGA §3.2.4). Si el ingeniero comprueba que no la alteran, lo declara en inputs.design_flow.regulation`);
      if (c.regulated?.cleared) notes.push(`regulación declarada no significativa por el ingeniero: ${c.regulated.note}`);
      if (c.A >= 25 && c.A < 80) notes.push("las relaciones sintéticas se derivaron con cuencas de 80 a 4.500 km² de la zona central y sur (MC 3.702.7)");
      notes.push("un solo cauce principal (DGA §3.2.4): supuesto, no se comprueba");
      if (id === "hu_gray") notes.push("contraste del hidrograma tipo Linsley: la DGA recomienda usar ambos y compararlos antes de elegir el hidrograma de diseño (§3.2.4)");
      for (const T of c.Ts) if (T > DGA_T_MAX) notes.push(`T = ${T} años supera los 100 años en que la DGA validó sus métodos (§1); el MC (3.702.7) no pone ese límite al hidrograma unitario`);
      break;
    }
    case "verni_king":
    case "dga_ac":
    case "dga_rational": {
      const sec = { verni_king: "§3.1.2", dga_ac: "§3.1.1", dga_rational: "§3.1.3" }[id];
      source = `${MC("3.702.6")}; DGA (1995) ${sec}`;
      if (c.A < 20 || c.A > 10000) reasons.push(`área pluvial ${dec(c.A, 1)} km² fuera de 20–10.000 km² (DGA ${sec})`);
      const r = inRegion(c.lat, REGION_LAT.III_IX);
      if (r === false) reasons.push(`centroide en ${dec(c.lat, 2)}°, fuera de las regiones III a IX (DGA ${sec})`);
      if (r === null) notes.push("sin latitud del centroide: no se comprobó que la cuenca esté entre las regiones III y IX");
      if (id === "dga_rational" && c.landUse === "urban") reasons.push("los coeficientes de la Tabla 3.27 valen solo en cuencas naturales; en cuencas urbanizadas se usan los coeficientes de escorrentía usuales (DGA §3.1.3 b)");
      tLimit(`DGA ${sec}`);
      if (c.Ts.length && c.Ts.every((T) => outT[T])) reasons.push(`todos los períodos de retorno del caso superan los 100 años (DGA ${sec})`);
      notes.push(id === "dga_rational" ? "fórmula empírica de la DGA: solo contraste; no es la Racional del MC (3.702.5), que gobierna bajo 25 km² con el C de las Tablas 3.702.503" : "solo estimación preliminar o contraste (MC 3.702.6)");
      break;
    }
    case "gauge":
      source = MC("3.702.3");
      notes.push("cursos de agua con registros de caudal: el análisis de frecuencia en el punto de interés (3.702.3)");
      break;
    case "regional":
      source = `${MC("3.702.8")}; transposición por área con el exponente de Verni-King (DGA 1995 §3.1)`;
      notes.push("el análisis regional exige que las estaciones y el sitio formen una región homogénea, verificada con la dócima de 3.702.801 (Tabla 3.702.801.A, crecida decenal / crecida media anual): el motor no la verifica, la decide el ingeniero");
      if (c.homogeneity) notes.push(`homogeneidad declarada por el ingeniero: ${c.homogeneity}`);
      break;
    default:
      source = "—";
  }
  return { applies: reasons.length === 0, reasons, notes, outT, source };
}
