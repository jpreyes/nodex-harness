// Time of concentration — MC-V3 Tabla 3.702.501.A (p. 694). Minutes; L km, S m/m, A km²,
// H = difference between the extreme elevations of the basin (m), Hm = mean elevation − outlet (m).
// MC 3.702.501: Tc ≥ 10 min unless field measurements justify less; the physical feasibility of
// each result has to be judged — the engine computes all of them and the engineer adopts one.

export const TC_MIN_MINUTES = 10;

/**
 * SCS (1975): the table prints Tc = 258,7·L^0,8·((1000/CN) − 9)^0,7 / (1900·S^0,5) and declares L in km
 * and S in m/m. With those units it gives a Tc 25 times smaller than the SCS lag formula
 * (Tc = lag/0,6, L in ft, S in %). 258,7 = 100·3,2808^0,8, i.e. the printed coefficient assumes L in
 * METRES and S in PERCENT; that is how it is evaluated here, which reproduces SCS (1975).
 */
export const TC_FORMULAS = {
  spanish: { label: "Normas Españolas", expr: "Tc = 18·L^0,76 / S^0,19", needs: ["L", "S"],
    f: ({ L, S }) => 18 * L ** 0.76 / S ** 0.19 },
  california: { label: "California Culverts Practice (1942)", expr: "Tc = 57·(L³/H)^0,385", needs: ["L", "H"], note: "cuencas de montaña",
    f: ({ L, H }) => 57 * (L ** 3 / H) ** 0.385 },
  giandotti: { label: "Giandotti", expr: "Tc = 60·(4·A^0,5 + 1,5·L) / (0,8·Hm^0,5)", needs: ["A", "L", "Hm"], note: "cuencas pequeñas con pendiente",
    f: ({ A, L, Hm }) => 60 * (4 * Math.sqrt(A) + 1.5 * L) / (0.8 * Math.sqrt(Hm)) },
  scs: { label: "SCS (1975)", expr: "Tc = 258,7·L^0,8·((1000/CN) − 9)^0,7 / (1900·S^0,5), con L en m y S en %", needs: ["L", "S", "CN"], note: "cuencas rurales",
    f: ({ L, S, CN }) => 258.7 * (1000 * L) ** 0.8 * (1000 / CN - 9) ** 0.7 / (1900 * Math.sqrt(100 * S)) },
};

/**
 * All formulas that have their inputs, in minutes, each floored at 10 min.
 * @param {{ L: number, S: number, A: number, H?: number, Hm?: number, CN?: number }} b
 */
export function tcAll(b) {
  const out = {};
  for (const [id, t] of Object.entries(TC_FORMULAS)) {
    if (!t.needs.every((k) => Number.isFinite(b[k]) && b[k] > 0)) continue;
    const raw = t.f(b);
    out[id] = { id, label: t.label, expr: t.expr, raw, min: Math.max(TC_MIN_MINUTES, raw), floored: raw < TC_MIN_MINUTES };
  }
  return out;
}

/** Median of the available formulas — a suggestion, never an adoption. */
export function tcSuggested(all) {
  const v = Object.values(all).map((x) => x.min).sort((a, b) => a - b);
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
}
