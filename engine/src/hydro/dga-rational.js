// DGA (1995) empirical formulas by region — Manual de Cálculo de Crecidas y Caudales Mínimos en
// Cuencas sin Información Fluviométrica, §3.1.2 and §3.1.3.
//
// Fórmula Racional (§3.1.3, ec. 3.5): Q = C(T)·i·Ap/3,6, C(T) = C(T=10)·[C(T)/C(T=10)], with C(T=10) of
// Tabla 3.27 and the frequency factor of Tabla 3.26, the same as Verni-King modificado's (§3.1.3 c).
// i: intensity of period T and duration equal to the Tc of the PLUVIAL basin; Ap: pluvial area.
// Scope: natural basins without stream gauge, pluvial areas of 20–10.000 km², pluvial or
// pluvio-nival regime, III–IX Regions, T under 100 years; urbanised basins use the usual C (§3.1.3 b).
//
// Tabla 3.26 depends on the region (the text of §3.1.2 c says so, and the worked examples use it:
// Manflas, III Region, Tabla 3.31; Pocuro, V Region, Tabla 3.36). koi-flow's data/coef_hidro.json
// carries only the III Region column as `factor_frecuencia_C`, which is why the full table lives here.
// The VIII Region column is printed shifted (1,04 1,04 0,91 0,99 1,00 1,01 1,02, with 0,91 at
// T = 10, where the ratio is 1 by definition); the Chillán example (Tabla 3.41, VIII Region) uses
// 0,91 0,99 1,00 1,01 1,02 1,02 1,03, which is the printed column moved up two rows plus its T = 50
// and 100 values. That column is adopted.

export const T_FACTOR = [2, 5, 10, 20, 25, 50, 100];

/** Tabla 3.26, C(T)/C(T=10) by region (keys as koi-flow's regions). */
export const FREQ_FACTOR = {
  III: [0.90, 0.95, 1.00, 1.10, 1.14, 1.23, 1.32],
  "IV-Elqui": [0.87, 0.93, 1.00, 1.06, 1.10, 1.15, 1.20],
  "IV-Limari": [0.44, 0.75, 1.00, 1.26, 1.36, 1.62, 1.91],
  "IV-Choapa": [0.33, 0.68, 1.00, 1.38, 1.54, 2.00, 2.56],
  V: [0.38, 0.84, 1.00, 1.15, 1.22, 1.38, 1.59],
  VI: [0.63, 0.85, 1.00, 1.15, 1.20, 1.33, 1.55],
  VII: [0.86, 0.95, 1.00, 1.00, 1.00, 1.00, 1.04],
  VIII: [0.91, 0.99, 1.00, 1.01, 1.02, 1.02, 1.03], // from the Chillán example, Tabla 3.41 (see above)
  IX: [1.03, 1.02, 1.00, 0.98, 0.98, 0.97, 0.93],
};

/** Tabla 3.27, C(T=10) of the rational formula, natural basins. */
export const C10_RATIONAL = { III: 0.009, "IV-Elqui": 0.025, "IV-Limari": 0.078, "IV-Choapa": 0.080, V: 0.080, VI: 0.310, VII: 0.390, VIII: 0.360, IX: 0.280 };

export const REGIONS = Object.keys(FREQ_FACTOR);

/**
 * C(T)/C(T=10) of Tabla 3.26, linear in ln T between the tabulated periods (2 to 100 years).
 * @returns {{ f: number|null, outside: boolean }}
 */
export function freqFactor(region, T) {
  const col = FREQ_FACTOR[region];
  if (!col) return { f: null, outside: false };
  if (T <= T_FACTOR[0]) return { f: col[0], outside: T < T_FACTOR[0] };
  if (T >= 100) return { f: col[col.length - 1], outside: T > 100 };
  const j = T_FACTOR.findIndex((t) => t >= T);
  if (T_FACTOR[j] === T) return { f: col[j], outside: false };
  const [t0, t1] = [T_FACTOR[j - 1], T_FACTOR[j]];
  return { f: col[j - 1] + ((Math.log(T) - Math.log(t0)) / (Math.log(t1) - Math.log(t0))) * (col[j] - col[j - 1]), outside: false };
}

/** The frequency factor of a region as koi-flow's `factor_frecuencia_C` object {T: factor}. */
export const freqFactorObject = (region) => Object.fromEntries(T_FACTOR.map((T, i) => [T, FREQ_FACTOR[region][i]]));

/**
 * DGA rational formula, ec. 3.5.
 * @param {{ A: number, region: string, i: number, T: number, C10?: number }} o  A pluvial km², i mm/h
 */
export function dgaRational({ A, region, i, T, C10 }) {
  const c10 = C10 ?? C10_RATIONAL[region];
  const { f, outside } = freqFactor(region, T);
  if (c10 == null || f == null) return null;
  const C = c10 * f;
  return { C10: c10, fT: f, C, i, Q: (C * i * A) / 3.6, outside };
}
