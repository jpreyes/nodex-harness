"""nxh terrain worker — HIDRO-CONTRACT §4.12: the base surface for the fusion with a CAD plan.

Reads one JSON request on stdin and writes one JSON response on stdout (same protocol as watershed.py):
  {"epsg": 32718, "bounds": [x0, y0, x1, y1], "cell": 1.0, "dem": {"source": "glo30"} | {"path", "absPath", "resolution_m"?},
   "cacheDir": "...", "out": "<raw float32 file>"}
The DEM comes from the same providers and cache as the watershed op (GLO-30 window at 30 m, or the project
GeoTIFF at its own cell), read in the target WGS84 UTM and resampled bilinearly onto the target grid
(row 0 = north, cell centres at x0 + (c + 0.5) cell, y1 - (r + 0.5) cell). The grid goes to `out` as raw
little-endian float32 with NODATA where the DEM has no data.
"""
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves the script folder out of sys.path

import numpy as np
from pyproj import CRS
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject

from watershed import NODATA, Glo30, ProjectDem, InputError, aligned_bounds, clean, env_info


def run(req):
    crs = CRS.from_epsg(int(req["epsg"]))
    x0, y0, x1, y1 = (float(v) for v in req["bounds"])
    cell = float(req["cell"])
    w, h = int(round((x1 - x0) / cell)), int(round((y1 - y0) / cell))
    if w <= 0 or h <= 0:
        raise InputError("ventana vacía para el DEM base")
    dem_req = req.get("dem") or {"source": "glo30"}
    if dem_req.get("path"):
        prov = ProjectDem(dem_req["absPath"], dem_req["path"], dem_req.get("resolution_m"))
    else:
        prov = Glo30(req["cacheDir"])
    prov._crs = crs
    res = prov.res
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    half = max(x1 - x0, y1 - y0) / 2 + 3 * res
    bounds = aligned_bounds(cx, cy, half, res)
    file_sha = None
    if isinstance(prov, ProjectDem):
        bounds = prov.clip(bounds)
        if bounds[2] <= bounds[0] or bounds[3] <= bounds[1]:
            raise InputError("el plano y las secciones quedan fuera del DEM del proyecto")
        hh = hashlib.sha256()
        with open(dem_req["absPath"], "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                hh.update(chunk)
        file_sha = hh.hexdigest()
    arr, tr, meta = prov.read(crs, bounds)
    dst = np.full((h, w), NODATA, dtype="float32")
    reproject(arr, dst, src_transform=tr, src_crs=crs, src_nodata=NODATA, dst_transform=from_origin(x0, y1, cell, cell),
              dst_crs=crs, dst_nodata=NODATA, resampling=Resampling.bilinear, init_dest_nodata=False)
    Path(req["out"]).write_bytes(np.ascontiguousarray(dst, dtype="<f4").tobytes())
    valid = float(np.mean(dst != NODATA))
    d = prov.describe()
    return {
        "ok": True,
        "env": env_info(),
        "width": w, "height": h, "valid_share": round(valid, 4),
        "dem": {**d, "cell_m": res, "crs": f"EPSG:{crs.to_epsg()}",
                "sha256": hashlib.sha256(np.ascontiguousarray(arr).tobytes()).hexdigest(),
                **({"file_sha256": file_sha} if file_sha else {}),
                "window": [round(tr.c, 3), round(tr.f + tr.e * arr.shape[0], 3), round(tr.c + tr.a * arr.shape[1], 3), round(tr.f, 3)],
                "cached": meta.get("cached"), **({"tiles": meta["tiles"]} if meta.get("tiles") else {})},
    }


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")  # progress lines (NXH_PROGRESS) carry accents too
    try:
        out = run(json.loads(sys.stdin.read()))
    except InputError as e:
        out = {"ok": False, "kind": "input", "error": str(e)}
    except Exception as e:  # noqa: BLE001
        out = {"ok": False, "kind": "internal", "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write(json.dumps(clean(out), ensure_ascii=False, allow_nan=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
