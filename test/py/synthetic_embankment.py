"""Synthetic flat valley dammed by a road embankment, for the DEM burning / breaching tests (no network).

usage: synthetic_embankment.py <out_dir>
Writes dem.tif (EPSG:32719, 10 m cells, 200 x 160; fictitious coordinates far from any project) and
prints JSON: {"dem", "outlet", "culvert", "river": [[lon, lat], ...], "breach_line", "expected": {...}}

Geometry: valley axis at column 80, floor sloping 1 % to the south, side slopes 5 % up to ridges at
columns 30 and 130, a ridge closing the valley at row 10. A road embankment crosses the whole valley at
rows 118..121, its crest 6 m above the floor. Upstream, a trench leaves the valley eastwards at row 100
with its sill 3 m above the floor: the dammed valley fills up to the sill and spills east, as a surface
DEM routes a river over a road fill with a culvert. The outlet (row 180) then drains only the reach
below the embankment; burning the river line (5 m) or breaching the fill at the culvert restores it.
"""
import json
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin
from pyproj import Transformer

N, M, RES, JC, IR, WC = 200, 160, 10.0, 80, 10, 50
EMB = (118, 122)            # embankment rows [118, 122)
TRENCH, IO = 100, 180       # trench row, outlet row
X0, Y0, EPSG = 420000.0, 1200000.0, 32719


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    i = np.arange(N)[:, None].astype(float)
    j = np.arange(M)[None, :].astype(float)
    floor = 100.0 + 0.01 * RES * (N - 1 - i)
    zb = np.where(i >= IR, floor, 100.0 + 0.01 * RES * (N - 1 - IR) - 0.05 * RES * (IR - i))
    dj = np.abs(j - JC)
    zl = np.where(dj <= WC, 0.05 * RES * dj, 0.05 * RES * (2 * WC - dj))
    z = (zb + zl).astype("float64")
    crest = 100.0 + 0.01 * RES * (N - 1 - EMB[0]) + 6.0
    z[EMB[0]:EMB[1], JC - WC:JC + WC + 1] = np.maximum(z[EMB[0]:EMB[1], JC - WC:JC + WC + 1], crest)
    sill = 100.0 + 0.01 * RES * (N - 1 - TRENCH) + 3.0
    for c in range(JC + 1, M):
        z[TRENCH - 1:TRENCH + 2, c] = np.minimum(z[TRENCH - 1:TRENCH + 2, c], sill - max(0, c - (JC + WC)) * 0.8)
    tr = from_origin(X0, Y0, RES, RES)
    with rasterio.open(out / "dem.tif", "w", driver="GTiff", height=N, width=M, count=1, dtype="float32",
                       crs=f"EPSG:{EPSG}", transform=tr, nodata=-9999) as ds:
        ds.write(z.astype("float32"), 1)
    to_ll = Transformer.from_crs(EPSG, 4326, always_xy=True).transform
    cell = lambda r, c: list(to_ll(X0 + (c + 0.5) * RES, Y0 - (r + 0.5) * RES))
    print(json.dumps({
        "dem": str(out / "dem.tif"),
        "outlet": dict(zip(("lon", "lat"), cell(IO, JC))),
        "culvert": dict(zip(("lon", "lat"), cell(119.5, JC))),
        "river": [cell(r, JC) for r in (IR + 5, 60, 110, 130, IO + 10)],
        "breach_line": [cell(EMB[0] - 3, JC), cell(EMB[1] + 2, JC)],
        "expected": {
            "full_km2": (IO - IR + 1) * (2 * WC + 1) * RES * RES / 1e6,      # the valley down to the outlet
            "below_km2": (IO - EMB[0] + 1) * (2 * WC + 1) * RES * RES / 1e6,  # only the reach below the fill
            "crest_m": crest, "sill_m": sill,
        },
    }))


if __name__ == "__main__":
    main()
