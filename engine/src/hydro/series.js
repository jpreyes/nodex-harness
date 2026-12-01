// Daily series → annual maxima by hydrological year (April–March by default), with the
// completeness of each year. A year is labelled by the calendar year it starts in.

const MISSING = new Set(["", "na", "nan", "null", "-", "s/i", "-9999", "-999"]);

/** Parse "YYYY-MM-DD", "DD/MM/YYYY" or "DD-MM-YYYY" to "YYYY-MM-DD" (or null). */
function isoDate(s) {
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

/**
 * CSV "fecha,valor" (or ';' with decimal comma). Header lines and unparseable dates are skipped;
 * empty, NA or -9999 values count as missing.
 * @param {string} text
 * @returns {{ rows: { date: string, v: number|null }[], skipped: number }}
 */
export function parseDaily(text) {
  const rows = [], seen = new Set();
  let skipped = 0;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const semi = line.includes(";");
    const [d, v] = line.split(semi ? ";" : ",").map((x) => x.trim().replace(/^"|"$/g, ""));
    const date = isoDate(d ?? "");
    if (!date) { skipped++; continue; }
    if (seen.has(date)) continue;
    seen.add(date);
    const s = (v ?? "").toLowerCase();
    const num = MISSING.has(s) ? null : Number(semi ? s.replace(",", ".") : s);
    rows.push({ date, v: Number.isFinite(num) && num >= 0 ? num : null });
  }
  return { rows, skipped };
}

const daysIn = (y, startMonth) => {
  const a = Date.UTC(y, startMonth - 1, 1), b = Date.UTC(y + 1, startMonth - 1, 1);
  return Math.round((b - a) / 86_400_000);
};

/**
 * @param {{ date: string, v: number|null }[]} rows
 * @param {{ startMonth?: number, minCompleteness?: number }} [opts]
 */
export function hydroYearMaxima(rows, { startMonth = 4, minCompleteness = 0.8 } = {}) {
  const years = new Map();
  for (const { date, v } of rows) {
    const [y, m] = date.split("-").map(Number);
    const hy = m >= startMonth ? y : y - 1;
    const e = years.get(hy) ?? { year: hy, max: null, maxDate: null, days: 0 };
    if (v !== null) {
      e.days++;
      if (e.max === null || v > e.max) { e.max = v; e.maxDate = date; }
    }
    years.set(hy, e);
  }
  const out = [...years.values()].sort((a, b) => a.year - b.year).map((e) => {
    const expected = daysIn(e.year, startMonth);
    const completeness = e.days / expected;
    return { ...e, label: `${e.year}/${String((e.year + 1) % 100).padStart(2, "0")}`, expected, completeness,
      valid: e.max !== null && completeness >= minCompleteness };
  });
  return { years: out, valid: out.filter((e) => e.valid), discarded: out.filter((e) => !e.valid) };
}
