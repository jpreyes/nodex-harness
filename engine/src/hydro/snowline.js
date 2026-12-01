// Snow line and pluvial contributing area — DGA (1995) Manual de Cálculo de Crecidas y Caudales
// Mínimos en Cuencas sin Información Fluviométrica, §2.2 (área aportante pluvial), §2.5 and
// Tabla 2.1 (línea de nieves promedio). The pluvial floods come only from the part of the basin
// below the storm snow line; §2.1 asks the morphometric parameters for that pluvial basin.
//
// Tabla 2.1: Peña y Vidal (1993) from the III to the end of the VI Region (27,5°–34,5° S) defines
// both the pluvial and the nival area; from the VII Region south (35°–39° S) Peña y Vidal defines
// the nival area and Escobar y Vidal (1992, June–October mean) the pluvial one. Note (**): for
// pluvial design floods use the HIGHER snow line, to maximise the contributing area.
// The interpolation and the area below the line use koi-flow js/koi/hidro/linea_nieve.js.

import { importKoi } from "../koi.js";

/** Tabla 2.1, latitude (° S) → elevation (m a.s.l.). */
export const PENA_VIDAL = { 27.5: 2690, 28: 2620, 28.5: 2550, 29: 2490, 29.5: 2420, 30: 2350, 30.5: 2280, 31: 2210, 31.5: 2150, 32: 2080,
  32.5: 2010, 33: 1940, 33.5: 1870, 34: 1780, 34.5: 1640, 35: 1470, 35.5: 1300, 36: 1150, 36.5: 1000, 37: 920, 37.5: 880, 38: 850, 38.5: 800, 39: 770 };
export const ESCOBAR_VIDAL = { 35: 1980, 35.5: 1820, 36: 1680, 36.5: 1510, 37: 1420, 37.5: 1390, 38: 1360, 38.5: 1330, 39: 1300 };
export const SNOW_TABLE_LAT = { north: 27.5, split: 34.5, southStart: 35, south: 39 };
const SRC = "DGA (1995) §2.2 y Tabla 2.1";

/**
 * Pluvial snow line of Tabla 2.1 at the latitude of the basin centroid, linear between the rows.
 * @param {number} latDeg  latitude (negative south, or positive degrees south)
 * @returns {Promise<{ m: number|null, method: string, source: string, outside?: boolean, between?: boolean }>}
 */
export async function snowLineDga(latDeg) {
  const lat = Math.abs(latDeg);
  const { lineaNieveLatitud } = await importKoi("js/koi/hidro/linea_nieve.js");
  if (!(lat >= SNOW_TABLE_LAT.north && lat <= SNOW_TABLE_LAT.south))
    return { m: null, outside: true, method: `latitud ${lat.toFixed(2)}° S fuera de la Tabla 2.1 (27,5° a 39° S)`, source: SRC };
  if (lat <= SNOW_TABLE_LAT.split)
    return { m: lineaNieveLatitud(lat, PENA_VIDAL), method: `Peña y Vidal (1993), Tabla 2.1, latitud ${lat.toFixed(2)}° S interpolada entre filas (III a VI Región: línea pluvial y nival)`, source: SRC };
  if (lat < SNOW_TABLE_LAT.southStart) // VI/VII boundary: the table jumps from 1.640 m (Peña y Vidal) to 1.980 m (Escobar y Vidal)
    return { m: ESCOBAR_VIDAL[35], between: true, method: `latitud ${lat.toFixed(2)}° S entre el bloque III–VI (34,5°) y el VII al sur (35°) de la Tabla 2.1: se toma la línea más alta, 1.980 m de Escobar y Vidal (nota ** de la tabla)`, source: SRC };
  return { m: lineaNieveLatitud(lat, ESCOBAR_VIDAL), method: `Escobar y Vidal (1992), Tabla 2.1, latitud ${lat.toFixed(2)}° S interpolada entre filas (VII Región al sur: la línea más alta, que la nota ** recomienda para crecidas pluviales)`, source: SRC };
}

const lerp = (x0, x1, y0, y1, x) => (y0 == null || y1 == null ? (x - x0 < x1 - x ? y0 : y1) : y0 + ((x - x0) / (x1 - x0)) * (y1 - y0));

/**
 * Pluvial basin below the snow line from the hypsometry of a watershed run: area (koi-flow
 * areasAportantes, bands split linearly) and the morphometry of the part below the line,
 * interpolated between the two levels that bracket it.
 * @param {{ z_m: number[], area_below_km2: number[], channel_length_km: number[], centroid_channel_length_km: number[],
 *           channel_drop_m: number[], slope_mean: number[], z_mean_m: number[] }} h
 * @param {number} zs snow line, m
 */
export async function pluvialFromHypsometry(h, zs) {
  const { areasAportantes } = await importKoi("js/koi/hidro/linea_nieve.js");
  const z = h.z_m, a = h.area_below_km2, n = z.length;
  const bands = [{ cota_inf: z[0] - 1e-6, cota_sup: z[0], area: a[0] }];
  for (let k = 1; k < n; k++) bands.push({ cota_inf: z[k - 1], cota_sup: z[k], area: a[k] - a[k - 1] });
  const ar = areasAportantes(bands, zs);
  const total = a[n - 1];
  if (zs >= z[n - 1]) return { A: total, total, fraction: 1, below: "all", L: h.channel_length_km[n - 1], Lg: h.centroid_channel_length_km[n - 1],
    drop: h.channel_drop_m[n - 1], slopeMean: h.slope_mean[n - 1], zMean: h.z_mean_m[n - 1], zTop: z[n - 1] };
  if (zs <= z[0]) return { A: 0, total, fraction: 0, below: "none" };
  let k = 1;
  while (z[k] < zs) k++;
  const f = (arr) => lerp(z[k - 1], z[k], arr[k - 1], arr[k], zs);
  return { A: ar.areaPluvial, total, fraction: ar.areaPluvial / total, below: "part", L: f(h.channel_length_km), Lg: f(h.centroid_channel_length_km),
    drop: f(h.channel_drop_m), slopeMean: f(h.slope_mean), zMean: f(h.z_mean_m), zTop: zs, levels: [z[k - 1], z[k]] };
}
