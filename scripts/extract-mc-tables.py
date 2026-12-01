"""Extract the MC-V3 (2019) rainfall tables used by the engine into engine/data/mc-v3-2019.json.

usage: python scripts/extract-mc-tables.py <MC-V3_2019.pdf>      (needs PyMuPDF: pip install pymupdf)

The tables are rebuilt from word coordinates (rows by height, columns by position), not from the
text order, because the PDF interleaves rows on some pages. Every table is checked for shape and
monotonicity, and the two IDF tables are checked against each other in the engine tests.
Nothing of the PDF is copied except the numbers of these tables and their page references.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

import fitz

NUM = re.compile(r"^\d+(,\d+)?$")
OUT = Path(__file__).resolve().parents[1] / "engine" / "data" / "mc-v3-2019.json"

# One canonical name per station; the three tables spell some of them differently.
CANON = {
    "Santiago-Q. Normal": "Santiago-Quinta Normal", "Santiago-Q.Normal": "Santiago-Quinta Normal",
    "Santiago-Quinta Normal": "Santiago-Quinta Normal", "Santiago- Quinta Normal": "Santiago-Quinta Normal",
    "Santiago- San Joaquín": "Santiago-San Joaquín", "Santiago-San Joaquín": "Santiago-San Joaquín",
    "Co bun en Colorado": "Colbún en Los Colorados", "Colbún en Colorado": "Colbún en Los Colorados",
    "Colbún en Los Colorados": "Colbún en Los Colorados",
}
canon = lambda n: CANON.get(re.sub(r"\s+", " ", n).strip(), re.sub(r"\s+", " ", n).strip())
f = lambda s: float(s.replace(",", "."))
yc = lambda w: (w[1] + w[3]) / 2


def header(ws, labels):
    """Words of the header row whose last tokens are `labels`, left to right."""
    for last in [w for w in ws if w[4] == labels[-1]]:
        row = sorted([w for w in ws if abs(yc(w) - yc(last)) < 3], key=lambda w: w[0])
        if [w[4] for w in row][-len(labels):] == labels:
            return row[-len(labels):]
    raise SystemExit(f"header {labels} not found")


def idf_402A(doc, pages):
    DUR = ["1", "2", "4", "6", "8", "10", "12", "14", "18", "24"]
    out = {}
    for p in pages:
        ws = doc[p - 1].get_text("words")
        hdr = header(ws, DUR)
        xs = [(w[0] + w[2]) / 2 for w in hdr]
        body = [w for w in ws if w[1] > hdr[0][3] + 1 and w[4] not in ("EDICIÓN", "2019")]
        tc = [w for w in body if w[4] in ("10", "25", "50", "100") and w[2] < xs[0] - 10]
        tx = min(w[0] for w in tc)
        rows = sorted([w for w in tc if w[0] <= tx + 12], key=lambda w: w[1])
        for i in range(0, len(rows), 4):
            b = rows[i:i + 4]
            assert [w[4] for w in b] == ["10", "25", "50", "100"], (p, [w[4] for w in b])
            y0, y1 = b[0][1] - 4, b[-1][3] + 4
            name = canon(" ".join(w[4] for w in sorted([w for w in body if w[2] < tx - 3 and y0 <= yc(w) <= y1],
                                                       key=lambda w: (round(w[1]), w[0]))))
            out[name] = {}
            for tw in b:
                vals = sorted([w for w in body if w[0] > tw[2] + 5 and abs(yc(w) - yc(tw)) < 3 and NUM.match(w[4])], key=lambda w: w[0])
                assert len(vals) == 10 and all(abs((w[0] + w[2]) / 2 - x) < 20 for w, x in zip(vals, xs)), (p, name, tw[4])
                out[name][tw[4]] = [f(w[4]) for w in vals]
    return out


def coef_table(doc, page, labels):
    """One row per station: name on the left (maybe on two lines), len(labels) numbers."""
    ws = doc[page - 1].get_text("words")
    hdr = header(ws, labels)
    xs = [(w[0] + w[2]) / 2 for w in hdr]
    body = [w for w in ws if w[1] > hdr[0][3] + 1 and w[4] not in ("EDICIÓN", "2019")]
    nums = [w for w in body if NUM.match(w[4]) and w[0] > xs[0] - 25]
    lines = []
    for w in sorted(nums, key=yc):
        if lines and abs(yc(w) - yc(lines[-1][0])) < 3:
            lines[-1].append(w)
        else:
            lines.append([w])
    out, names = {}, [w for w in body if w[2] < xs[0] - 20]
    for ln in lines:
        ln = sorted(ln, key=lambda w: w[0])
        if len(ln) != len(labels):
            continue
        y = yc(ln[0])
        nm = sorted([w for w in names if abs(yc(w) - y) < 9], key=lambda w: (round(w[1]), w[0]))
        name = canon(" ".join(w[4] for w in nm))
        assert name and all(abs((w[0] + w[2]) / 2 - x) < 20 for w, x in zip(ln, xs)), (page, name, [w[4] for w in ln])
        out[name] = [f(w[4]) for w in ln]
    return out


def main():
    pdf = Path(sys.argv[1])
    doc = fitz.open(pdf)
    sha = hashlib.sha256(pdf.read_bytes()).hexdigest()
    i402 = idf_402A(doc, (686, 687, 688))
    cd = coef_table(doc, 689, ["1", "2", "4", "6", "8", "10", "12", "14", "18", "24"])
    cf = coef_table(doc, 690, ["2", "5", "10", "20", "25", "50", "100", "200"])
    assert len(i402) == len(cd) == len(cf) == 36, (len(i402), len(cd), len(cf))
    assert set(i402) == set(cd) == set(cf), (set(i402) ^ set(cd), set(i402) ^ set(cf))
    for n, d in i402.items():
        for T, v in d.items():
            assert all(a >= b for a, b in zip(v, v[1:])), (n, T)
    order = list(i402)
    data = {
        "source": {"document": "Manual de Carreteras, Volumen 3, Instrucciones y Criterios de Diseño",
                   "edition": "2019 (Resolución DV Exenta N° 2290 de 2019); el Complemento N°1 de marzo de 2020 no modifica 3.702",
                   "publisher": "MOP-DGOP-Dirección de Vialidad, Chile", "pdf_sha256": sha,
                   "extracted_by": "scripts/extract-mc-tables.py"},
        "return_periods": {
            "table": "Tabla 3.702.2.B", "pdf_page": 678, "notes_page": 679,
            "_comment": "transcrita a mano desde la página 678 y verificada contra el texto extraído",
            "rows": [
                {"work": "bridge", "label": "Puentes y viaductos", "carreteras": [200, 300], "caminos": [100, 150], "life_years": [50, 50], "risk_pct": {"carreteras": [22, 15], "caminos": [40, 28]}, "note": "(1) iguales T para socavación en puentes"},
                {"work": "culvert_large", "label": "Alcantarillas (S > 1,75 m²) o H terraplén ≥ 10 m y estructuras enterradas", "carreteras": [100, 150], "caminos": [50, 100], "life_years": [50, 30], "risk_pct": {"carreteras": [40, 28], "caminos": [45, 26]}},
                {"work": "culvert_small", "label": "Alcantarillas (S < 1,75 m²)", "carreteras": [50, 100], "caminos": [25, 50], "life_years": [50, 30], "risk_pct": {"carreteras": [64, 40], "caminos": [71, 45]}},
                {"work": "road_drainage", "label": "Drenaje de la plataforma", "carreteras": [10, 25], "caminos": [5, 10], "life_years": [10, 5], "risk_pct": {"carreteras": [65, 34], "caminos": [67, 41]}},
                {"work": "bank_protection", "label": "Defensas de riberas", "carreteras": [100, None], "caminos": [100, None], "life_years": [20, 20], "risk_pct": {"carreteras": [18, None], "caminos": [18, None]}},
            ],
            "freeboard_m": {"design": 1.0, "verification": 0.30, "applies_to": ["bridge", "bank_protection"], "notes": "(3) y (4) de la Tabla 3.702.2.B; la verificación con 0,30 m es para puentes"},
        },
        "idf_pluviographic": {"table": "Tabla 3.702.402.A", "pdf_pages": [686, 687, 688], "unit": "mm/h",
                              "durations_h": [1, 2, 4, 6, 8, 10, 12, 14, 18, 24], "T": [10, 25, 50, 100],
                              "stations": {n: i402[n] for n in order}},
        "duration_coefficients": {"table": "Tabla 3.702.403.A", "pdf_page": 689, "T": 10,
                                  "durations_h": [1, 2, 4, 6, 8, 10, 12, 14, 18, 24], "stations": {n: cd[n] for n in order}},
        "frequency_coefficients": {"table": "Tabla 3.702.403.B", "pdf_page": 690,
                                   "T": [2, 5, 10, 20, 25, 50, 100, 200], "stations": {n: cf[n] for n in order}},
        "pluviometric_K": {"value": 1.1, "equation": "ec. 3.702.404.1", "pdf_page": 691,
                           "meaning": "corrección de la lluvia diaria (8 a 8 h) a las 24 h más lluviosas"},
        "bell": {"equation": "ec. 3.702.405.1", "pdf_page": 692, "a": 0.54, "b": 0.25, "c": 0.50, "d": 0.21, "e": 0.52,
                 "valid_minutes": [5, 120], "valid_T": [2, 100],
                 "form": "P(t,T) = (0,54·t^0,25 − 0,50)·(0,21·ln T + 0,52)·P(60 min, T=10), t en minutos"},
        # ---- 3.703 Alcantarillas: transcribed by hand from pages 704–734 and checked against the page images
        "culverts": {
            "min_diameter": {"section": "3.703.204(1)", "pdf_page": 704,
                             "rule": "caminos locales o de desarrollo: 0,8 m, o 1 m si la obra mide más de 10 m; demás categorías: 1 m",
                             "local_development": {"m": 0.8, "m_if_longer_than_10m": 1.0}, "other": 1.0},
            "barrel_spacing": {"section": "3.703.204(1)", "pdf_page": 704, "rule": "mitad del diámetro, mínimo 0,4 m, máximo 1 m"},
            "he_max": {"table": "Tabla 3.703.301.A", "pdf_page": 707,
                       "note": "He máximo no puede sobrepasar la cota exterior del SAP − 0,3 m; losas con L > 6,0 m llevan revancha como puentes",
                       "canal": {"pipe": "D", "box": "H", "slab": "H - 0.10"},
                       "natural_design": {"pipe": "D + 0.3", "box": "H + 0.3", "slab": "H - 0.10"},
                       "natural_verification": {"pipe": "D + 0.6", "box": "H + 0.6", "slab": "H"},
                       "sap_margin_m": 0.30, "slab_max_span_m": 6.0},
            "v_max": {"table": "Tabla 3.703.301.B", "pdf_page": 708, "unit": "m/s", "source": "Manual de Carreteras de California",
                      "rows": {"arena_fina": [0.75, 0.75], "arcilla_arenosa": [0.75, 0.75], "arcilla_limosa": [0.90, 0.90],
                               "arcilla_fina": [1.00, 1.00], "ceniza_volcanica": [1.20, 1.00], "grava_fina": [1.50, 1.20],
                               "arcilla_dura": [1.80, 1.40], "graduado_arcilla_grava": [2.00, 1.50], "graduado_limo_grava": [2.10, 1.70],
                               "grava": [2.30, 1.80], "grava_gruesa": [2.40, 2.00], "grava_piedras_bajo_15cm": [2.70, 2.10],
                               "grava_piedras_sobre_20cm": [3.00, 2.40]},
                      "columns": ["intermitente", "permanente"]},
            "inlet_polynomial": {"table": "Tabla 3.703.303.A", "pdf_page": 719, "equation": "ec. 3.703.303(1).1",
                                 "form": "He = [a + b·zF + c·(zF)² + d·(zF)³ + e·(zF)⁴ + f·(zF)⁵ − 0,5·i]·D ; F = Q/D^2,5 (circular) o Q/(B·D^1,5) (cajón); z = 1,81130889",
                                 "z": 1.81130889, "valid_he_over_d": [0.5, 3.0],
                                 "codes": {
                                     "1": {"shape": "circular", "label": "circular de hormigón (o PEAD liso), aristas vivas, muro frontal, alas 33g ≤ β ≤ 83g", "c": [0.087483, 0.706578, -0.2533, 0.0667, -0.00662, 0.000251]},
                                     "2": {"shape": "circular", "label": "circular de hormigón, aristas ranuradas, muro frontal, alas 33g ≤ β ≤ 83g", "c": [0.114099, 0.653562, -0.2336, 0.059772, -0.00616, 0.000243]},
                                     "3": {"shape": "circular", "label": "circular de hormigón, aristas ranuradas, tubo prolongado (sin muros ni alas)", "c": [0.108786, 0.662381, -0.2338, 0.057959, -0.00558, 0.000205]},
                                     "4": {"shape": "circular", "label": "circular de acero corrugado, muro frontal, alas 33g ≤ β ≤ 83g", "c": [0.167433, 0.538595, -0.14937, 0.039154, -0.00344, 0.000116]},
                                     "5": {"shape": "circular", "label": "circular de acero corrugado (o PEAD liso), tubo cortado a bisel (sin alas)", "c": [0.107137, 0.757789, -0.3615, 0.123393, -0.01606, 0.000767]},
                                     "6": {"shape": "circular", "label": "circular de acero corrugado (o PEAD liso), tubo prolongado (sin muros ni alas)", "c": [0.187321, 0.567719, -0.15654, 0.044705, -0.00344, 0.00009]},
                                     "7": {"shape": "box", "label": "cajón, aristas vivas, muro frontal, alas 33g ≤ β ≤ 83g", "c": [0.072493, 0.507087, -0.11747, 0.02217, -0.00149, 0.000038]},
                                     "8": {"shape": "box", "label": "cajón, aristas vivas, muro frontal, alas β = 17g o 100g", "c": [0.122117, 0.505435, -0.10856, 0.020781, -0.00137, 0.000035]},
                                     "9": {"shape": "box", "label": "cajón, aristas vivas, muro frontal, alas β = 0g", "c": [0.144133, 0.461363, -0.09215, 0.020003, -0.00136, 0.000036]},
                                     "10": {"shape": "box", "label": "cajón, aristas biseladas, muro frontal, alas 50g", "c": [0.156609, 0.398935, -0.06404, 0.011201, -0.00064, 0.000015]}}},
            "ke": {"table": "Tabla 3.703.304.A", "pdf_page": 724,
                   "rows": {"concrete_projecting_groove": 0.2, "concrete_projecting_square": 0.5,
                            "concrete_headwall_groove": 0.2, "concrete_headwall_square": 0.5, "concrete_headwall_rounded": 0.2, "concrete_headwall_beveled": 0.2,
                            "cmp_projecting": 0.9, "cmp_headwall_square": 0.5, "cmp_headwall_beveled": 0.2,
                            "hdpe_projecting": 0.9, "hdpe_headwall_square": 0.5, "hdpe_headwall_beveled": 0.2,
                            "box_headwall_square": 0.5, "box_headwall_rounded": 0.2,
                            "box_wings_30_75_square": 0.4, "box_wings_30_75_rounded": 0.2,
                            "box_wings_10_25_square": 0.5, "box_wings_parallel_square": 0.7}},
            "manning_n": {"table": "Tabla 3.703.304.B", "pdf_page": 724,
                          "rows": {"concrete": 0.012, "cmp_68x13": 0.024, "cmp_68x13_25pct_paved": 0.021, "cmp_68x13_paved": 0.012,
                                   "cmp_76x25": 0.027, "cmp_76x25_25pct_paved": 0.023, "cmp_76x25_paved": 0.012,
                                   "cmp_152x51_25pct_paved": 0.026, "cmp_152x51_paved": 0.012, "hdpe_smooth": 0.012}},
            "outlet_control": {"equations": ["ec. 3.703.304(1).1: H = (1 + Ke + 19,6·n²·L/R^1,33)·V²/19,6",
                                             "ec. 3.703.304(2).1: He = H1 + H − L·i ; H1 = TW si TW ≥ D, si no máx(TW, (hc + D)/2)",
                                             "ec. 3.703.304(2).2: hc = 0,467·(Q/B)^(2/3) en cajones"],
                               "pdf_pages": [723, 726, 734], "valid": "satisfactorio para He > 0,75·D (3.703.304(2))"},
        },
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{OUT}: {len(order)} estaciones")


if __name__ == "__main__":
    main()
