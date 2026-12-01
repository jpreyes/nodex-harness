"""Synthetic V-valley DEM with a known catchment, for the watershed tests (no network).

usage: synthetic_dem.py <out_dir> [--no-north-ridge] [--dammed]
Writes dem.tif (EPSG:32719, 10 m cells, 300 x 200) and boundary.geojson, and prints JSON:
  {"dem", "boundary", "outlet": {lon, lat}, "expected": {area_km2, channel_length_km, channel_drop_m}}

Geometry: valley axis at column 100, draining south. A ridge at row 40 closes the valley to the
north; lateral ridges at columns 50 and 150. The catchment of cell (250, 100) is rows 40..250 x
columns 50..150, minus the two bottom triangles whose hillslope cells flow diagonally to the axis
below the outlet (row + |col - 100| > 250). Its longest flow path runs 50 diagonal steps from a
corner to the axis and then 160 cells down the axis.

--dammed (window test): the valley narrows below row 150 (`outlet_dammed`) into a gorge closed by a
wall from row 230 down, and a trench leaves the valley eastwards at row 130 with its sill 5,5 m above
the valley floor. While the window leaves the wall out, the valley drains south through the gorge and
the click; once the wall is in, the gorge fills up to the trench sill and the valley spills east above
the click, as a road embankment or a forested reach does in a surface DEM: the click keeps only the gorge.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin
from pyproj import Transformer

N, M, RES, JC, IR, IO, WC = 300, 200, 10.0, 100, 40, 250, 50
X0, Y0, EPSG = 300000.0, 6460000.0, 32719


def main():
    out = Path(sys.argv[1])
    north_ridge = "--no-north-ridge" not in sys.argv
    dammed = "--dammed" in sys.argv
    out.mkdir(parents=True, exist_ok=True)
    i = np.arange(N)[:, None].astype(float)
    j = np.arange(M)[None, :].astype(float)
    ir = IR if north_ridge else -10_000
    zb = np.where(i >= ir, 0.05 * RES * (N - 1 - i), 0.05 * RES * (N - 1 - ir) - 0.05 * RES * (ir - i))
    dj = np.abs(j - JC)
    k = 0.3 if dammed else 0.1
    zl = np.where(dj <= WC, k * RES * dj, k * RES * (2 * WC - dj))
    if dammed:
        gorge = np.where(dj <= 5, 0.0, np.where(dj <= 15, 30.0 * (dj - 5), 300.0 - 3.0 * (dj - 15)))
        zl = np.where(i > 150, gorge, zl)
    z = (zb + zl + 100.0).astype("float32")
    if dammed:
        z[230:, JC - 15:JC + 16] = np.maximum(z[230:, JC - 15:JC + 16], 600.0)  # wall across the gorge
        sill = 100.0 + 0.05 * RES * (N - 1 - 130) + 5.5          # 5,5 m above the floor at row 130
        for c in range(JC + 1, M):                               # trench from the axis to the east edge
            z[129:132, c] = np.minimum(z[129:132, c], sill - max(0, c - (JC + WC)) * 0.8)
    tr = from_origin(X0, Y0, RES, RES)
    with rasterio.open(out / "dem.tif", "w", driver="GTiff", height=N, width=M, count=1, dtype="float32",
                       crs=f"EPSG:{EPSG}", transform=tr, nodata=-9999) as ds:
        ds.write(z, 1)

    to_ll = Transformer.from_crs(EPSG, 4326, always_xy=True).transform
    cell = lambda r, c: to_ll(X0 + (c + 0.5) * RES, Y0 - (r + 0.5) * RES)
    olon, olat = cell(IO, JC)
    dlon, dlat = cell(150, JC)
    # boundary = the analytic D8 catchment, as an engineer would draw it: the valley rectangle minus
    # the two bottom triangles whose hillslope cells reach the axis below the outlet (row + dj > IO)
    E = lambda c, r: to_ll(X0 + c * RES, Y0 - r * RES)
    ring = [E(JC - WC, IR), E(JC + WC + 1, IR), E(JC + WC + 1, IO - WC), E(JC + 0.5, IO + 1), E(JC - WC, IO - WC), E(JC - WC, IR)]
    (out / "boundary.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [[list(p) for p in ring]]}}]}),
        encoding="utf-8")
    cells = (IO - IR + 1) * (2 * WC + 1) - 2 * (WC * (WC + 1) // 2)
    L = (WC * math.sqrt(2) + (IO - IR - WC)) * RES
    drop = 0.05 * RES * (IO - IR) + 0.1 * RES * WC
    print(json.dumps({
        "dem": str(out / "dem.tif"), "boundary": str(out / "boundary.geojson"),
        "outlet": {"lon": olon, "lat": olat},
        "outlet_dammed": {"lon": dlon, "lat": dlat},
        "expected": {"area_km2": cells * RES * RES / 1e6,
                     "channel_length_km": L / 1000, "channel_drop_m": drop},
    }))


if __name__ == "__main__":
    main()
