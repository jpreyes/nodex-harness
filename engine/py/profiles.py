"""nxh profiles worker — HIDRO-CONTRACT §4.11: ground profiles of the reach sections cut from a DEM.

Reads one JSON request on stdin and writes one JSON response on stdout (same protocol as watershed.py):
  {"lines": [{"id", "coords": [[lon, lat], ...]}], "dem": {"source": "glo30"} | {"path", "absPath", "resolution_m"?},
   "cacheDir": "...", "step_m"?: number}
The DEM comes from the same providers and cache as the watershed op: a cached GLO-30 window of an earlier
run that covers the lines is reused as is; otherwise the window around the lines is read (and cached).
Each line is sampled every step_m (default half a cell) with bilinear interpolation between cell centres.
"""
import hashlib
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves the script folder out of sys.path

import numpy as np
import rasterio
from pyproj import Transformer

from watershed import NODATA, Glo30, ProjectDem, InputError, aligned_bounds, clean, env_info

MAX_POINTS = 500  # per section (HEC-RAS limit)


def cached_window(cache, epsg, res, bounds):
    """A cached GLO-30 window (glo30_<epsg>_<res>_<x0>_<y0>_<x1>_<y1>.tif) that contains the bounds."""
    d = Path(cache) / "dem"
    if not d.exists():
        return None
    best = None
    for p in d.glob(f"glo30_{epsg}_{int(res)}_*.tif"):
        try:
            x0, y0, x1, y1 = (float(v) for v in p.stem.split("_")[3:7])
        except ValueError:
            continue
        if x0 <= bounds[0] and y0 <= bounds[1] and x1 >= bounds[2] and y1 >= bounds[3]:
            area = (x1 - x0) * (y1 - y0)
            if best is None or area < best[0]:
                best = (area, p)
    return best[1] if best else None


def bilinear(arr, tr, x, y):
    """Elevation at (x, y) by bilinear interpolation between the four nearest cell centres; None on nodata."""
    c = (x - tr.c) / tr.a - 0.5
    r = (y - tr.f) / tr.e - 0.5
    c0, r0 = math.floor(c), math.floor(r)
    if r0 < 0 or c0 < 0 or r0 + 1 >= arr.shape[0] or c0 + 1 >= arr.shape[1]:
        return None
    q = arr[r0:r0 + 2, c0:c0 + 2]
    if np.any(q == NODATA) or not np.all(np.isfinite(q)):
        return None
    fc, fr = c - c0, r - r0
    return float(q[0, 0] * (1 - fc) * (1 - fr) + q[0, 1] * fc * (1 - fr) + q[1, 0] * (1 - fc) * fr + q[1, 1] * fc * fr)


def run(req):
    lines = req["lines"]
    if not lines:
        raise InputError("no hay secciones que muestrear")
    dem_req = req.get("dem") or {"source": "glo30"}
    lon0 = float(np.mean([p[0] for l in lines for p in l["coords"]]))
    lat0 = float(np.mean([p[1] for l in lines for p in l["coords"]]))
    if dem_req.get("path"):
        prov = ProjectDem(dem_req["absPath"], dem_req["path"], dem_req.get("resolution_m"))
    else:
        prov = Glo30(req["cacheDir"])
    crs = prov.work_crs(lon0, lat0)
    prov._crs = crs
    to_work = Transformer.from_crs("EPSG:4326", crs, always_xy=True).transform
    work = [[to_work(p[0], p[1]) for p in l["coords"]] for l in lines]
    xs = [p[0] for l in work for p in l]
    ys = [p[1] for l in work for p in l]
    res = prov.res
    margin = 3 * res
    need = (min(xs) - margin, min(ys) - margin, max(xs) + margin, max(ys) + margin)

    source_file = None
    if isinstance(prov, Glo30):
        hit = cached_window(req["cacheDir"], crs.to_epsg(), res, need)
        if hit:
            with rasterio.open(hit) as ds:
                arr, tr = ds.read(1), ds.transform
            meta = {"cached": True, "window_file": hit.name}
        else:
            cx, cy = (need[0] + need[2]) / 2, (need[1] + need[3]) / 2
            half = max(need[2] - need[0], need[3] - need[1]) / 2 + res
            bounds = aligned_bounds(cx, cy, half, res)
            arr, tr, m = prov.read(crs, bounds)
            meta = {"cached": m["cached"], "tiles": m["tiles"]}
    else:
        bounds = prov.clip(aligned_bounds((need[0] + need[2]) / 2, (need[1] + need[3]) / 2, max(need[2] - need[0], need[3] - need[1]) / 2 + res, res))
        if bounds[2] <= bounds[0] or bounds[3] <= bounds[1]:
            raise InputError("las secciones quedan fuera del DEM del proyecto")
        arr, tr, _ = prov.read(crs, bounds)
        meta = {"cached": False}
        h = hashlib.sha256()
        with open(dem_req["absPath"], "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        source_file = h.hexdigest()

    step = float(req.get("step_m") or res / 2)
    out = []
    for l, pts in zip(lines, work):
        seg = [math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) for i in range(1, len(pts))]
        L = sum(seg)
        n = int(min(MAX_POINTS - 1, max(2, math.ceil(L / step - 0.01))))
        prof, nodata = [], 0
        for k in range(n + 1):
            t = L * k / n
            acc, i = 0.0, 0
            while i < len(seg) - 1 and acc + seg[i] < t:
                acc += seg[i]
                i += 1
            u = (t - acc) / (seg[i] or 1e-12)
            x = pts[i][0] + u * (pts[i + 1][0] - pts[i][0])
            y = pts[i][1] + u * (pts[i + 1][1] - pts[i][1])
            z = bilinear(arr, tr, x, y)
            if z is None:
                nodata += 1
            else:
                prof.append({"s": round(t, 3), "z": round(z, 3)})
        out.append({"id": l["id"], "length_m": round(L, 3), "step_m": round(L / n, 3), "pts": prof, "nodata": nodata})

    d = prov.describe()
    return {
        "ok": True,
        "sections": out,
        "env": env_info(),
        "dem": {**d, "cell_m": res, "crs": f"EPSG:{crs.to_epsg()}",
                "sha256": hashlib.sha256(np.ascontiguousarray(arr).tobytes()).hexdigest(),
                **({"file_sha256": source_file} if source_file else {}),
                "window": [round(tr.c, 3), round(tr.f + tr.e * arr.shape[0], 3), round(tr.c + tr.a * arr.shape[1], 3), round(tr.f, 3)],
                **meta},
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
