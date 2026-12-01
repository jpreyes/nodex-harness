"""nxh watershed worker — HIDRO-CONTRACT §4.1.

Reads one JSON request on stdin and writes one JSON response on stdout:
  {"ok": true, ...}  or  {"ok": false, "kind": "input"|"internal", "error": "..."}
The Node op (engine/src/ops/watershed.js) labels every number; this file only computes.
Method validated in experimentos/cuencas (26 sites, north and south of Chile).
"""
import hashlib
import json
import math
import os
import sys
import time
from pathlib import Path

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")
os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "3")
os.environ.setdefault("GDAL_HTTP_RETRY_DELAY", "1")

import numpy as np

if not hasattr(np, "in1d"):  # pysheds 0.5 still calls np.in1d (removed in NumPy 2.4)
    np.in1d = lambda a, b, **k: np.isin(a, b, **k)

import rasterio
from rasterio.features import rasterize, shapes
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject, transform_bounds
from pyproj import CRS, Transformer
import shapely
from shapely.geometry import LineString, Point, mapping, shape
from shapely.ops import unary_union

NODATA = -9999.0
DIRMAP = (64, 128, 1, 2, 4, 8, 16, 32)  # N NE E SE S SW W NW (pysheds default)
STEP = {64: (-1, 0), 128: (-1, 1), 1: (0, 1), 2: (1, 1), 4: (1, 0), 8: (1, -1), 16: (0, -1), 32: (-1, -1)}
GLO30_URL = "https://copernicus-dem-30m.s3.amazonaws.com/{n}/{n}.tif"
GLO30_ATTRIBUTION = ("Copernicus DEM GLO-30 © DLR e.V. 2010-2014 y © Airbus Defence and Space GmbH 2014-2018, "
                     "provisto bajo COPERNICUS por la Unión Europea y la ESA")

# Quality thresholds (HIDRO-CONTRACT §4.1) — from the 26-basin experiment, not from a code.
SMALL_KM2, TINY_KM2, COARSE_DEM_M = 2.0, 0.1, 25.0
FLAT_SLOPE, DEPRESSION_SHARE = 0.03, 0.05
IOU_MIN, AREA_TOL = 0.7, 0.15
WINDOW_SHRINK = 0.95  # final basin under 95 % of a truncated one: the routing changed with the window


class InputError(Exception):
    """A problem the engineer can fix in the case (exit 1, run recorded as failed)."""


# --------------------------------------------------------------------------- DEM

def utm_epsg(lon, lat):
    zone = min(max(int((lon + 180) // 6) + 1, 1), 60)
    return (32600 if lat >= 0 else 32700) + zone


def aligned_bounds(x, y, half, res):
    """Window of half-size `half` around (x, y), snapped to multiples of the cell size."""
    return (math.floor((x - half) / res) * res, math.floor((y - half) / res) * res,
            math.ceil((x + half) / res) * res, math.ceil((y + half) / res) * res)


def glo30_names(w, s, e, n):
    names = []
    for lat in range(math.floor(s) - 1, math.floor(n) + 2):
        for lon in range(math.floor(w) - 1, math.floor(e) + 2):
            ns = f"{'N' if lat >= 0 else 'S'}{abs(lat):02d}"
            ew = f"{'E' if lon >= 0 else 'W'}{abs(lon):03d}"
            names.append(f"Copernicus_DSM_COG_10_{ns}_00_{ew}_00_DEM")
    return names


def warp_into(sources, crs, bounds, res):
    """Reproject one or more open datasets onto the aligned grid `bounds` (bilinear)."""
    x0, y0, x1, y1 = bounds
    w, h = int(round((x1 - x0) / res)), int(round((y1 - y0) / res))
    tr = from_origin(x0, y1, res, res)
    dst = np.full((h, w), NODATA, dtype="float32")
    for ds in sources:
        reproject(rasterio.band(ds, 1), dst, src_nodata=ds.nodata, dst_transform=tr, dst_crs=crs,
                  dst_nodata=NODATA, resampling=Resampling.bilinear, init_dest_nodata=False)
    return dst, tr


class Glo30:
    name = "glo30"

    def __init__(self, cache_dir, res=30.0):
        self.cache, self.res = Path(cache_dir), float(res)

    def work_crs(self, lon, lat):
        return CRS.from_epsg(utm_epsg(lon, lat))

    def clip(self, bounds):
        return bounds  # the whole world: the window can always grow

    def read(self, crs, bounds):
        x0, y0, x1, y1 = bounds
        key = f"glo30_{crs.to_epsg()}_{int(self.res)}_{int(x0)}_{int(y0)}_{int(x1)}_{int(y1)}.tif"
        path = self.cache / "dem" / key
        w, s, e, n = transform_bounds(crs, "EPSG:4326", x0, y0, x1, y1, densify_pts=21)
        tiles = []
        if path.exists():
            with rasterio.open(path) as ds:
                arr, tr = ds.read(1), ds.transform
            meta = json.loads(path.with_suffix(".json").read_text(encoding="utf-8"))
            return arr, tr, {"tiles": meta["tiles"], "cached": True}
        srcs = []
        for nm in glo30_names(w, s, e, n):
            url = GLO30_URL.format(n=nm)
            try:
                ds = rasterio.open("/vsicurl/" + url)
            except Exception:
                continue  # no tile there (ocean) or not on this side of the window
            b = ds.bounds
            if b.right > w and b.left < e and b.top > s and b.bottom < n:
                srcs.append(ds)
                tiles.append(url)
            else:
                ds.close()
        if not srcs:
            raise InputError(f"no hay teselas GLO-30 para la ventana ({w:.3f}, {s:.3f}, {e:.3f}, {n:.3f}); "
                             "revise el punto o la conexión a internet")
        try:
            arr, tr = warp_into(srcs, crs, bounds, self.res)
        finally:
            for ds in srcs:
                ds.close()
        path.parent.mkdir(parents=True, exist_ok=True)
        write_tif(path, arr, tr, crs)
        path.with_suffix(".json").write_text(json.dumps({"tiles": tiles}), encoding="utf-8")
        return arr, tr, {"tiles": tiles, "cached": False}

    def describe(self):
        return {"source": "glo30", "name": "Copernicus DEM GLO-30 (AWS Open Data)", "attribution": GLO30_ATTRIBUTION}


class ProjectDem:
    name = "project"

    def __init__(self, path, label, res=None):
        self.path, self.label = Path(path), label
        if not self.path.exists():
            raise InputError(f"dem.path: no existe el archivo {label}")
        self.ds = rasterio.open(self.path)
        if self.ds.crs is None:
            raise InputError("dem.path: el DEM del proyecto no declara su sistema de coordenadas")
        if self.ds.crs.is_geographic and not res:
            raise InputError("dem.resolution_m: un DEM en coordenadas geográficas necesita la celda en metros para reproyectarlo a UTM")
        self.res = float(res or abs(self.ds.res[0]))

    def work_crs(self, lon, lat):
        return CRS.from_epsg(utm_epsg(lon, lat)) if self.ds.crs.is_geographic else CRS.from_user_input(self.ds.crs)

    def clip(self, bounds):
        crs = self._crs
        b = self.ds.bounds
        dx0, dy0, dx1, dy1 = transform_bounds(self.ds.crs, crs, b.left, b.bottom, b.right, b.top, densify_pts=21)
        r = self.res
        ext = (math.ceil(dx0 / r) * r, math.ceil(dy0 / r) * r, math.floor(dx1 / r) * r, math.floor(dy1 / r) * r)
        x0, y0, x1, y1 = bounds
        return (max(x0, ext[0]), max(y0, ext[1]), min(x1, ext[2]), min(y1, ext[3]))

    def read(self, crs, bounds):
        self._crs = crs
        arr, tr = warp_into([self.ds], crs, bounds, self.res)
        return arr, tr, {"tiles": [], "cached": False}

    def describe(self):
        return {"source": "project", "name": "DEM del proyecto", "file": self.label}


def reproj(g, transformer, nd=None):
    """Reproject a shapely geometry with a pyproj Transformer (optionally rounding coordinates)."""
    def f(a):
        x, y = transformer.transform(a[:, 0], a[:, 1])
        out = np.column_stack([x, y])
        return np.round(out, nd) if nd is not None else out
    return shapely.transform(g, f)


def write_tif(path, arr, tr, crs):
    prof = dict(driver="GTiff", height=arr.shape[0], width=arr.shape[1], count=1, dtype="float32",
                crs=crs, transform=tr, nodata=NODATA, compress="deflate")
    with rasterio.open(path, "w", **prof) as o:
        o.write(arr.astype("float32"), 1)


# --------------------------------------------------------------------------- routing

class Routed:
    """D8 on the work grid: fill pits and depressions, resolve flats (pysheds)."""

    def __init__(self, arr, tr, crs, scratch):
        from pysheds.grid import Grid
        scratch.parent.mkdir(parents=True, exist_ok=True)
        write_tif(scratch, arr, tr, crs)
        self.grid = Grid.from_raster(str(scratch))
        dem = self.grid.read_raster(str(scratch))
        filled = self.grid.fill_depressions(self.grid.fill_pits(dem))
        inflated = self.grid.resolve_flats(filled)
        self.fdir = self.grid.flowdir(inflated, dirmap=DIRMAP)
        self.acc = np.asarray(self.grid.accumulation(self.fdir, dirmap=DIRMAP), dtype="float64")
        self.raw = np.asarray(arr, dtype="float64")
        self.filled = np.asarray(filled, dtype="float64")
        self.fd = np.asarray(self.fdir).astype("int64")
        self.tr, self.res, self.shape = tr, abs(tr.a), arr.shape
        self.acc_km2 = self.acc * self.res * self.res / 1e6
        try:
            scratch.unlink()
        except OSError:
            pass

    def rc(self, x, y):
        return int((y - self.tr.f) // self.tr.e), int((x - self.tr.c) // self.tr.a)

    def xy(self, r, c):
        return self.tr.c + (c + 0.5) * self.tr.a, self.tr.f + (r + 0.5) * self.tr.e

    def down(self, r, c):
        d = STEP.get(int(self.fd[r, c]))
        if d is None:
            return None
        rr, cc = r + d[0], c + d[1]
        if 0 <= rr < self.shape[0] and 0 <= cc < self.shape[1]:
            return rr, cc
        return None

    def catchment(self, r, c):
        m = np.asarray(self.grid.catchment(x=c, y=r, fdir=self.fdir, dirmap=DIRMAP, xytype="index")).astype(bool)
        m[r, c] = True
        return m


def snap_candidates(rt, r0, c0, radius_m, min_km2):
    """Stream cells within the radius, grouped by stream (HIDRO-CONTRACT §4.1 'Snap')."""
    if radius_m <= 0:
        a = float(rt.acc_km2[r0, c0])
        return [{"rc": (r0, c0), "area_max_km2": a, "area_km2": a, "distance_m": 0.0}]
    k = int(math.ceil(radius_m / rt.res))
    cells = []
    for dr in range(-k, k + 1):
        for dc in range(-k, k + 1):
            r, c = r0 + dr, c0 + dc
            if not (0 <= r < rt.shape[0] and 0 <= c < rt.shape[1]):
                continue
            d = math.hypot(dr, dc) * rt.res
            if d <= radius_m and rt.acc_km2[r, c] >= min_km2:
                cells.append((float(rt.acc_km2[r, c]), d, r, c))
    if not cells:
        raise InputError(f"no hay cauce con área aportante ≥ {min_km2} km² a {radius_m:g} m o menos del punto; "
                         "aumente snap.radius_m o baje snap.minArea_km2")
    cells.sort(key=lambda t: -t[0])
    inside = {(r, c) for _, _, r, c in cells}
    group_of, groups = {}, []
    for a, d, r, c in cells:
        g = None
        cur, steps = (r, c), 0
        while steps <= 2 * k + 2:
            nxt = rt.down(*cur)
            if nxt is None or nxt not in inside:
                break
            if nxt in group_of:
                if a >= 0.5 * rt.acc_km2[nxt]:
                    g = group_of[nxt]
                break
            cur, steps = nxt, steps + 1
        if g is None:
            groups.append({"rc": (r, c), "area_max_km2": a, "area_km2": a, "distance_m": d})
            g = len(groups) - 1
        elif d < groups[g]["distance_m"]:
            # the outlet is the cell of that stream nearest the click, not its most downstream cell
            groups[g].update(rc=(r, c), area_km2=a, distance_m=d)
        group_of[(r, c)] = g
    # keep the largest stream and the nearest others (at most 8), listed by area, then distance
    keep = [groups[0]] + sorted(groups[1:], key=lambda gr: (gr["distance_m"], -gr["area_km2"]))[:7]
    return sorted(keep, key=lambda gr: (-gr["area_max_km2"], gr["distance_m"]))


def pick_candidate(cands, pick):
    if pick == "largest":
        return 0
    if pick == "nearest":
        return min(range(len(cands)), key=lambda i: (cands[i]["distance_m"], -cands[i]["area_km2"]))
    if isinstance(pick, int) and not isinstance(pick, bool):
        if 0 <= pick < len(cands):
            return pick
        raise InputError(f"snap.pick: el índice {pick} no existe; hay {len(cands)} candidatos (0 a {len(cands) - 1})")
    raise InputError('snap.pick: debe ser "largest", "nearest" o el índice de un candidato')


def touches_edge(m, margin=2):
    """pysheds leaves the outermost cells without a flow direction, so a basin cut by the window
    stops one cell short of it: test a band of `margin` cells, not just the border row."""
    k = margin
    return bool(m[:k, :].any() or m[-k:, :].any() or m[:, :k].any() or m[:, -k:].any())


# --------------------------------------------------------------------------- stream network

# The D8 network the engineer sees on the map (nxh map) and pins the outlet on (HIDRO-CONTRACT §4.1).
NET_START_KM2 = 0.02      # first accumulation threshold; doubled until the network fits
NET_MAX_VERTICES = 20000  # stream cells drawn at most (≈ vertices of streams.geojson)
NET_MARGIN_M = 1000.0     # margin around the basin, at least; 15 % of the basin's extent if larger
NET_SITE_M = 2500.0       # half-side of the square always drawn around the click and the outlet


def network_region(rt, masks, points):
    """Rows/columns [r0, r1) x [c0, c1) to draw: the bounding box of the masks plus a margin, and at
    least NET_SITE_M around each point (work-CRS x, y), clipped to the routing window."""
    rows, cols = [], []
    for mk in masks:
        rr, cc = np.nonzero(mk)
        if rr.size:
            rows += [int(rr.min()), int(rr.max())]
            cols += [int(cc.min()), int(cc.max())]
    k = int(math.ceil(NET_SITE_M / rt.res))
    for px, py in points:
        r, c = rt.rc(px, py)
        rows += [r - k, r + k]
        cols += [c - k, c + k]
    r0, r1, c0, c1 = min(rows), max(rows), min(cols), max(cols)
    ext = max(r1 - r0, c1 - c0) * rt.res
    mc = int(math.ceil(max(NET_MARGIN_M, 0.15 * ext) / rt.res))
    return (max(r0 - mc, 0), min(r1 + mc + 1, rt.shape[0]), max(c0 - mc, 0), min(c1 + mc + 1, rt.shape[1]))


def stream_network(rt, region, to_ll, start_km2=NET_START_KM2, max_vertices=NET_MAX_VERTICES):
    """D8 stream cells (upstream area >= threshold) inside `region`, as polylines through the cell
    centres from each head or confluence down to the next confluence (included as the last vertex)
    or to where the stream leaves the region. The threshold starts at start_km2 and doubles until
    the region has max_vertices stream cells or fewer. Returns (features, meta)."""
    r0, r1, c0, c1 = region
    sub = rt.acc_km2[r0:r1, c0:c1]
    t = float(start_km2)
    while np.count_nonzero(sub >= t) > max_vertices:
        t *= 2
    rs, cs = np.nonzero(sub >= t)
    r, c = rs + r0, cs + c0
    nrow, ncol = rt.shape
    flat = r * ncol + c                       # ascending: np.nonzero walks row-major
    n = int(flat.size)
    if n == 0:
        return [], {"threshold_km2": t, "cells": 0, "segments": 0, "vertices": 0}
    code = rt.fd[r, c]
    code = np.where((code >= 0) & (code < 256), code, 0)
    ok = _OK[code]
    rr, cc = r + _DR[code], c + _DC[code]
    ok &= (rr >= r0) & (rr < r1) & (cc >= c0) & (cc < c1)
    dflat = np.where(ok, rr * ncol + cc, -1)
    dpos = np.clip(np.searchsorted(flat, dflat), 0, n - 1)
    ok &= flat[dpos] == dflat
    down = np.where(ok, dpos, -1)
    indeg = np.bincount(down[down >= 0], minlength=n)
    xs = rt.tr.c + (c + 0.5) * rt.tr.a
    ys = rt.tr.f + (r + 0.5) * rt.tr.e
    lons, lats = to_ll(xs, ys)
    lons, lats = np.round(np.asarray(lons), 7).tolist(), np.round(np.asarray(lats), 7).tolist()
    areas = np.round(rt.acc_km2[r, c], 5).tolist()
    down_l, indeg_l = down.tolist(), indeg.tolist()
    feats, vertices = [], 0
    for s in np.flatnonzero(indeg != 1).tolist():   # heads (0) and confluences (2 or more)
        path, cur, junction = [s], s, False
        while True:
            nx = down_l[cur]
            if nx < 0:
                break
            path.append(nx)
            if indeg_l[nx] != 1:
                junction = True
                break
            cur = nx
        if len(path) < 2:
            continue
        a = [areas[i] for i in path]
        vertices += len(path)
        feats.append({"type": "Feature",
                      "properties": {"id": len(feats), "area_km2": a[-2] if junction else a[-1], "areas": a,
                                     "to_confluence": junction},
                      "geometry": {"type": "LineString", "coordinates": [[lons[i], lats[i]] for i in path]}})
    return feats, {"threshold_km2": t, "cells": n, "segments": len(feats), "vertices": vertices}


# --------------------------------------------------------------------------- morphometry

_DR = np.zeros(256, dtype="int64")
_DC = np.zeros(256, dtype="int64")
_OK = np.zeros(256, dtype=bool)
for _code, (_dr, _dc) in STEP.items():
    _DR[_code], _DC[_code], _OK[_code] = _dr, _dc, True


def flow_distance(rt, m, outlet):
    """D8 flow distance (m) from every cell of mask m to the outlet, -1 where the path leaves m.
    Pointer jumping in numpy: no recursion and no native pysheds code (its distance_to_outlet
    crashed on Windows with basins near the window edge)."""
    nrow, ncol = rt.shape
    idx = np.flatnonzero(m)
    pos = np.full(m.size, -1, dtype="int64")
    pos[idx] = np.arange(idx.size)
    r, c = np.divmod(idx, ncol)
    code = rt.fd.ravel()[idx]
    code = np.where((code >= 0) & (code < 256), code, 0)
    ok = _OK[code]
    rr, cc = r + _DR[code], c + _DC[code]
    ok &= (rr >= 0) & (rr < nrow) & (cc >= 0) & (cc < ncol)
    nxt = np.where(ok, pos[np.where(ok, rr * ncol + cc, 0)], -1)
    w = np.where((_DR[code] != 0) & (_DC[code] != 0), rt.res * math.sqrt(2), rt.res)
    self_ = np.arange(idx.size)
    o = pos[outlet[0] * ncol + outlet[1]]
    nxt[o], w[o] = o, 0.0
    dead = nxt < 0
    nxt[dead], w[dead] = self_[dead], 0.0
    D, J = w.astype("float64"), nxt
    for _ in range(64):
        D2, J2 = D + D[J], J[J]
        if np.array_equal(J2, J) and np.array_equal(D2, D):
            break
        D, J = D2, J2
    D = np.where(J == o, D, -1.0)
    out = np.full(m.shape, -1.0)
    out.ravel()[idx] = D
    return out


def trace_down(rt, start, outlet, limit):
    """D8 path from `start` down to the outlet: list of (r, c)."""
    path, cur = [tuple(map(int, start))], tuple(map(int, start))
    for _ in range(limit):
        if cur == outlet:
            break
        nxt = rt.down(*cur)
        if nxt is None:
            break
        path.append(nxt)
        cur = nxt
    return path


def path_cum(path, res):
    """Cumulative length (m) along a D8 path."""
    cum = [0.0]
    for (r1, c1), (r2, c2) in zip(path, path[1:]):
        cum.append(cum[-1] + res * (math.sqrt(2) if (r1 != r2 and c1 != c2) else 1.0))
    return cum


def longest_path(rt, catch, outlet, select=None, dist=None):
    """Longest D8 flow path to the outlet, starting in `select` (default: the whole catchment):
    list of (r, c) from the divide down."""
    if dist is None:
        dist = flow_distance(rt, catch, outlet)
    if select is not None:
        dist = np.where(select, dist, -1.0)
    start = np.unravel_index(int(np.argmax(dist)), dist.shape)
    return trace_down(rt, start, outlet, catch.size)


HYPSO_LEVELS = 50  # intervals of the hypsometric curve: 51 elevations from z_min to z_max


def hypsometry(rt, m, outlet, dist, area_km2, slope):
    """Hypsometric curve on the unconditioned DEM: basin area below each of HYPSO_LEVELS + 1 equally
    spaced elevations, and the morphometry of the part of the basin below each one — the pluvial
    basin under a snow line at that elevation, whose parameters the DGA (1995, §2.1) asks for the
    pluvial floods: longest flow path, length to its centroid, drop, mean slope and mean elevation.
    `dist` is the D8 flow distance to the outlet (-1 where the path leaves the catchment)."""
    valid = m & (rt.raw != NODATA)
    rows, cols = np.nonzero(valid)
    if rows.size == 0:
        return None
    z = rt.raw[rows, cols]
    order = np.argsort(z, kind="stable")
    rows, cols, z = rows[order], cols[order], z[order]
    d = dist[rows, cols]
    s = slope[rows, cols]
    s_ok = np.isfinite(s)
    cell_km2 = area_km2 / z.size  # the curve ends at the basin area (the polygon's, in boundary mode)
    levels = np.linspace(float(z[0]), float(z[-1]), HYPSO_LEVELS + 1)
    counts = np.searchsorted(z, levels, side="right")
    run_max = np.maximum.accumulate(d)          # longest flow distance among the cells sorted so far
    idx = np.arange(d.size)
    best = np.maximum.accumulate(np.where(d == run_max, idx, 0))
    c_r, c_c, c_z = np.cumsum(rows), np.cumsum(cols), np.cumsum(z)
    c_s, c_n = np.cumsum(np.where(s_ok, s, 0.0)), np.cumsum(s_ok)
    z_out = float(rt.filled[outlet])
    out = {k: [] for k in ("z_m", "area_below_km2", "channel_length_km", "centroid_channel_length_km",
                           "channel_drop_m", "slope_mean", "z_mean_m")}
    for lev, n in zip(levels, counts):
        k = int(n) - 1
        out["z_m"].append(round(float(lev), 2))
        out["area_below_km2"].append(round(float(n * cell_km2), 5))
        out["z_mean_m"].append(round(float(c_z[k] / n), 2))
        out["slope_mean"].append(round(float(c_s[k] / c_n[k]), 5) if c_n[k] else None)
        j = int(best[k])
        if d[j] < 0:
            out["channel_length_km"].append(None)
            out["centroid_channel_length_km"].append(None)
            out["channel_drop_m"].append(None)
            continue
        path = trace_down(rt, (rows[j], cols[j]), outlet, m.size)
        cum = path_cum(path, rt.res)
        L = cum[-1]
        cx = rt.tr.c + (c_c[k] / n + 0.5) * rt.tr.a
        cy = rt.tr.f + (c_r[k] / n + 0.5) * rt.tr.e
        pts = [rt.xy(r, c) for r, c in path]
        i = int(np.argmin([(x - cx) ** 2 + (y - cy) ** 2 for x, y in pts]))
        out["channel_length_km"].append(round(L / 1000, 5))
        out["centroid_channel_length_km"].append(round((L - cum[i]) / 1000, 5))
        out["channel_drop_m"].append(round(float(rt.filled[path[0]]) - z_out, 2))
    out["levels"] = len(levels)
    return out


FLAT_RUN_M = 300.0   # a channel at one constant elevation this long is a water body or a filled depression
FLAT_DZ = 0.01
FLAT_FLAG_SHARE = 0.10  # flag for verification when flat runs are this share of the main channel or more


def flat_runs(cum, z, min_len=FLAT_RUN_M):
    """Runs of the channel profile at one constant elevation, at least min_len long: GLO-30 flattens
    lakes, reservoirs and tailings ponds, and filling leaves depressions flat. [(i, j)] index pairs."""
    runs, i = [], 0
    while i < len(z) - 1:
        j = i
        while j + 1 < len(z) and abs(z[j + 1] - z[i]) < FLAT_DZ:
            j += 1
        if cum[j] - cum[i] >= min_len:
            runs.append((i, j))
        i = max(j, i + 1)
    return runs


def without_flats(cum, z, runs):
    """The profile with each flat run collapsed to a point: same drop, length of the flowing channel."""
    skip, out_c, out_z, removed = set(), [], [], 0.0
    for i, j in runs:
        skip.update(range(i + 1, j + 1))
    for k in range(len(z)):
        if k in skip:
            removed += cum[k] - cum[k - 1]
            continue
        out_c.append(cum[k] - removed)
        out_z.append(z[k])
    return out_c, out_z


def taylor_schwarz(cum, z, n=10):
    L = cum[-1]
    if L <= 0 or len(cum) < 2:
        return None
    n = max(1, min(n, len(cum) - 1))
    edges = np.linspace(0, L, n + 1)
    ze = np.interp(edges, cum, z)
    l = L / n
    s = np.maximum((ze[:-1] - ze[1:]) / l, 1e-5)
    return float((L / np.sum(l / np.sqrt(s))) ** 2)


def morphometry(rt, m, outlet, poly_override=None, catch=None):
    """Metrics of basin mask m. In boundary mode m is the drawn polygon and `catch` the DEM
    catchment: the main channel is the longest flow path that starts inside both."""
    res, cell = rt.res, rt.res * rt.res
    n = int(m.sum())
    valid = m & (rt.raw != NODATA)
    z = rt.raw[valid]
    raw = np.where(rt.raw == NODATA, np.nan, rt.raw)
    gy, gx = np.gradient(raw, res)
    slope = np.hypot(gx, gy)
    slope_mean = float(np.nanmean(slope[m])) if n else float("nan")

    if poly_override is not None:
        poly_exact = poly_present = poly_override
        area_km2 = poly_override.area / 1e6
    else:
        polys = [shape(g) for g, v in shapes(m.astype("uint8"), mask=m, transform=rt.tr) if v]
        poly_exact = unary_union(polys)
        poly_present = poly_exact.simplify(res, preserve_topology=True)
        area_km2 = n * cell / 1e6
    perim_km = poly_present.length / 1000

    dist = flow_distance(rt, m if catch is None else catch, outlet)
    if catch is not None:
        dist = np.where(m & catch, dist, -1.0)
    path = longest_path(rt, m if catch is None else catch, outlet, dist=dist)
    pts = [rt.xy(r, c) for r, c in path]
    cum = path_cum(path, res)
    zp = [float(rt.filled[r, c]) for r, c in path]
    L = cum[-1]
    flats = flat_runs(cum, zp)
    cum_flow, z_flow = without_flats(cum, zp, flats)
    H = zp[0] - zp[-1] if zp else 0.0

    rows, cols = np.nonzero(m)
    cx = rt.tr.c + (cols.mean() + 0.5) * rt.tr.a
    cy = rt.tr.f + (rows.mean() + 0.5) * rt.tr.e
    j = int(np.argmin([(x - cx) ** 2 + (y - cy) ** 2 for x, y in pts]))
    depressions = float(np.mean((rt.filled[valid] - rt.raw[valid]) > 0.05)) if valid.any() else 0.0
    zmin, zmax = (float(z.min()), float(z.max())) if z.size else (None, None)

    return {
        "hypsometry": hypsometry(rt, m, outlet, dist, area_km2, slope),
        "hypsometric_integral": (float(z.mean()) - zmin) / (zmax - zmin) if z.size and zmax > zmin else None,
        "area_km2": area_km2, "cells": n, "perimeter_km": perim_km,
        "compactness": 0.28209479 * perim_km / math.sqrt(area_km2) if area_km2 > 0 else None,
        "z_outlet": float(rt.raw[outlet]) if rt.raw[outlet] != NODATA else None,
        "z_min": float(z.min()) if z.size else None, "z_max": float(z.max()) if z.size else None,
        "z_mean": float(z.mean()) if z.size else None, "slope_mean": slope_mean,
        "channel_length_km": L / 1000, "channel_drop_m": H,
        "channel_slope": H / L if L > 0 else None, "channel_slope_ts": taylor_schwarz(cum_flow, z_flow),
        "channel_slope_ts_all": taylor_schwarz(cum, zp),
        "channel_flats": [{"from_km": (L - cum[j]) / 1000, "to_km": (L - cum[i]) / 1000, "length_km": (cum[j] - cum[i]) / 1000, "z": zp[i]} for i, j in flats],
        "centroid_channel_length_km": (L - cum[j]) / 1000, "centroid_xy": (cx, cy),
        "depression_share": depressions, "nodata_cells": int((m & (rt.raw == NODATA)).sum()),
        "channel_xy": pts, "poly_present": poly_present, "poly_exact": poly_exact,
    }


# --------------------------------------------------------------------------- main

def read_boundary(path, label):
    p = Path(path)
    if not p.exists():
        raise InputError(f"boundary: no existe el archivo {label}")
    gj = json.loads(p.read_text(encoding="utf-8-sig"))
    if gj.get("type") == "FeatureCollection":
        geoms = [shape(f["geometry"]) for f in gj.get("features", []) if f.get("geometry")]
    elif gj.get("type") == "Feature":
        geoms = [shape(gj["geometry"])]
    else:
        geoms = [shape(gj)]
    geoms = [g for g in geoms if g.geom_type in ("Polygon", "MultiPolygon")]
    if not geoms:
        raise InputError("boundary: el GeoJSON no tiene polígonos")
    g = unary_union(geoms)
    if not g.is_valid:
        g = g.buffer(0)
    return g


def run(req):
    t0 = time.time()
    lon, lat = float(req["outlet"]["lon"]), float(req["outlet"]["lat"])
    snap = req.get("snap") or {}
    radius = float(snap.get("radius_m", 60))
    min_km2 = float(snap.get("minArea_km2", 0.01))
    pick = snap.get("pick", "largest")
    win = req.get("window") or {}
    initial_km, max_km = float(win.get("initial_km", 6)), float(win.get("max_km", 100))
    if not (0 < initial_km <= max_km):
        raise InputError("window: se requiere 0 < initial_km ≤ max_km")
    cache = Path(req["cacheDir"])
    dem_req = req.get("dem") or {"source": "glo30"}
    if dem_req.get("path"):
        prov = ProjectDem(dem_req["absPath"], dem_req["path"], dem_req.get("resolution_m"))
    elif dem_req.get("source", "glo30") == "glo30":
        prov = Glo30(cache)
    else:
        raise InputError('dem: use { "source": "glo30" } o { "path": "..." }')

    # A pinned outlet (inputs.watershed.outlet with window_km) is a D8 stream cell the engineer chose on
    # the network of an earlier run: no snap, and the routing window that run drew its network on
    # (same centre, same side, same CRS), so the DEM, the filling and the D8 network are the same.
    pin = req.get("pin")
    if pin:
        radius, pick = 0.0, "pinned"
        wlon, wlat = float(pin["center"]["lon"]), float(pin["center"]["lat"])
    else:
        wlon, wlat = lon, lat
    crs = prov.work_crs(wlon, wlat)
    prov._crs = crs
    T_work = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    T_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    to_work, to_ll = T_work.transform, T_ll.transform
    x, y = to_work(lon, lat)
    wx, wy = to_work(wlon, wlat)

    boundary = None
    if req.get("boundary"):
        boundary = reproj(read_boundary(req["boundary"]["absPath"], req["boundary"]["path"]), T_work)
        bx0, by0, bx1, by1 = boundary.union(Point(x, y)).bounds
        half = max(bx1 - bx0, by1 - by0, 2000.0)  # room for the DEM catchment used as contrast
        cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
        bounds_list = [prov.clip(aligned_bounds(cx, cy, half, prov.res))]
        net_center = to_ll(cx, cy)
    else:
        bounds_list = None
        half = (float(pin["window_km"]) if pin else initial_km) * 500.0
        net_center = (wlon, wlat)

    expansions, last = 0, None
    truncated = None  # basin at the click in the last window it touched the edge of (a lower bound of the true one)
    while True:
        bounds = bounds_list[0] if bounds_list else prov.clip(aligned_bounds(wx, wy, half, prov.res))
        arr, tr, meta = prov.read(crs, bounds)
        if not np.any(arr != NODATA):
            raise InputError("el DEM no tiene datos en la ventana del punto")
        rt = Routed(arr, tr, crs, cache / "tmp" / f"route_{os.getpid()}.tif")
        r0, c0 = rt.rc(x, y)
        if not (0 <= r0 < rt.shape[0] and 0 <= c0 < rt.shape[1]):
            raise InputError("el exutorio fijado queda fuera de la ventana de ruteo (outlet.window_km y outlet.window_center)"
                             if pin else "el punto queda fuera del DEM")
        if pin:
            a = float(rt.acc_km2[r0, c0])
            if a < min_km2 or rt.raw[r0, c0] == NODATA:
                raise InputError(f"el exutorio fijado no está sobre un cauce del DEM: la celda en ({lon:.6f}, {lat:.6f}) drena "
                                 f"{a:.4g} km², menos que el mínimo de {min_km2:g} km² (snap.minArea_km2). Fije un punto sobre "
                                 "una línea de flujo de la red del DEM (streams.geojson, nxh map) dibujada con la misma ventana")
            cx0, cy0 = rt.xy(r0, c0)
            cands = [{"rc": (r0, c0), "area_max_km2": a, "area_km2": a, "distance_m": math.hypot(cx0 - x, cy0 - y)}]
            k = 0
        else:
            cands = snap_candidates(rt, r0, c0, radius, min_km2)
            k = pick_candidate(cands, pick)
        outlet = cands[k]["rc"]
        m = rt.catchment(*outlet)
        edge = touches_edge(m)
        if boundary is not None or not edge:
            break
        if pin:
            wk = 2 * half / 1000
            raise InputError(f"la cuenca del exutorio fijado toca el borde de la ventana de {wk:g} km con que se dibujó la red: "
                             f"está truncada. Corra la cuenca sin fijar el exutorio con window.initial_km de {2 * wk:g} o más, "
                             "para ver la red del DEM en una ventana mayor, y fije el punto sobre esa red")
        truncated = {"area_km2": float(m.sum() * rt.res ** 2 / 1e6), "window_km": round(2 * half / 1000, 3)}
        nxt = prov.clip(aligned_bounds(x, y, half * 2, prov.res))
        if half * 2 > max_km * 500.0 + 1e-6 or nxt == bounds:
            what = "del DEM del proyecto" if prov.name == "project" else f"de la ventana máxima ({max_km:g} km)"
            raise InputError(f"la cuenca toca el borde {what}: está truncada. "
                             + ("Use un DEM que cubra toda la cuenca." if prov.name == "project"
                                else "Aumente window.max_km o revise el punto."))
        half *= 2
        expansions += 1

    flags = []
    comparison = None
    if boundary is not None:
        mb = rasterize([(boundary, 1)], out_shape=rt.shape, transform=rt.tr, fill=0).astype(bool)
        if not mb.any():
            raise InputError("boundary: el polígono es menor que una celda del DEM")
        inter, union = int((mb & m).sum()), int((mb | m).sum())
        iou = inter / union if union else 0.0
        dem_area = float(m.sum() * rt.res ** 2 / 1e6)
        if not (mb & m).any():
            raise InputError("boundary: el exutorio no drena ninguna celda del polígono según el DEM; revise outlet")
        mo = morphometry(rt, mb, outlet, poly_override=boundary, catch=m)
        comparison = {"dem_area_km2": dem_area, "iou": iou, "dem_touches_edge": edge,
                      "area_diff": (dem_area - mo["area_km2"]) / mo["area_km2"] if mo["area_km2"] else None}
        if iou < IOU_MIN or abs(comparison["area_diff"] or 0) > AREA_TOL:
            flags.append({"code": "boundary_mismatch",
                          "message": f"la cuenca importada y la del DEM no coinciden (IoU {iou:.2f}, área DEM {dem_area:.3f} km² "
                                     f"vs {mo['area_km2']:.3f} km²): verifique la divisoria o el exutorio"})
    else:
        mo = morphometry(rt, m, outlet)

    pinned = pin is not None or radius <= 0 or (isinstance(pick, int) and not isinstance(pick, bool))
    j = pick_candidate(cands, "nearest")
    if j != k and not pinned:
        # the experiment's failure: a click on a creek jumps to the river (or the reverse)
        cj, ck = cands[j], cands[k]
        flags.append({"code": "snap_ambiguous",
                      "message": f"el cauce más cercano al punto es [{j}] ({cj['area_km2']:.3g} km² a {cj['distance_m']:.0f} m), "
                                 f'pero "{pick}" tomó [{k}] ({ck["area_km2"]:.3g} km² a {ck["distance_m"]:.0f} m). '
                                 "Confirme el cauce fijando snap.pick con su índice"})
    A = mo["area_km2"]
    if A < TINY_KM2:
        flags.append({"code": "tiny_basin", "message": f"cuenca de {A * 100:.1f} ha: con este DEM la forma depende de qué celda es el exutorio; dibújela o verifíquela con topografía"})
    if A < SMALL_KM2 and prov.res >= COARSE_DEM_M:
        flags.append({"code": "small_basin_dem", "message": f"cuenca de {A:.2f} km² con un DEM de {prov.res:g} m: bajo ~2 km² requiere verificación con topografía, LiDAR o un DEM del proyecto"})
    if mo["slope_mean"] < FLAT_SLOPE or mo["depression_share"] > DEPRESSION_SHARE:
        flags.append({"code": "flat_divide", "message": f"terreno plano o con depresiones (pendiente media {mo['slope_mean'] * 100:.1f} %, "
                                                         f"{mo['depression_share'] * 100:.0f} % de la cuenca en depresiones rellenadas): "
                                                         "divisoria incierta, revisión manual obligatoria"})
    fl = mo["channel_flats"]
    tot = sum(f["length_km"] for f in fl)
    if fl and tot >= FLAT_FLAG_SHARE * mo["channel_length_km"]:
        dec = lambda x: f"{x:.1f}".replace(".", ",")
        where = "; ".join(f"{dec(f['length_km'])} km a cota {dec(f['z'])} m, entre {dec(f['from_km'])} y {dec(f['to_km'])} km del exutorio" for f in fl)
        flags.append({"code": "channel_flat_reach",
                      "message": f"el cauce principal cruza {dec(tot)} km a cota constante ({where}): el DEM aplana embalses, tranques y lagos, "
                                 "y el relleno deja planas las depresiones. La pendiente equivalente (Taylor–Schwarz) se calcula sin esos tramos; "
                                 "revise si hay un embalse o tranque en el cauce, que además lamina la crecida"})
    c1 = lambda v: f"{v:.1f}".replace(".", ",")
    if truncated is not None and A < WINDOW_SHRINK * truncated["area_km2"]:
        # a truncated basin can only grow with the window: if it shrank, the routing changed (depressions
        # filled up to another spill point over flat ground) and the river no longer reaches the click
        flags.append({"code": "window_unstable",
                      "message": f"la cuenca se achicó al ampliar la ventana: {c1(truncated['area_km2'])} km² cortada por el borde de la ventana de "
                                 f"{c1(truncated['window_km'])} km y {c1(A)} km² completa en la de {c1(2 * half / 1000)} km. Con más terreno el relleno "
                                 "de depresiones cambió el ruteo y el cauce ya no pasa por el punto (DEM de superficie en terreno plano: "
                                 "bosque, terraplenes). Dibuje la cuenca (boundary) o use un DEM del proyecto"})
    if mo["nodata_cells"]:
        flags.append({"code": "nodata_in_basin", "message": f"{mo['nodata_cells']} celdas sin dato del DEM dentro de la cuenca"})

    ox, oy = rt.xy(*outlet)
    olon, olat = to_ll(ox, oy)
    clon, clat = to_ll(*mo["centroid_xy"])
    r6 = lambda v: round(v, 7)
    ll = lambda g: reproj(g, T_ll, 7)
    cand_out = []
    for i, c in enumerate(cands):
        cl, ca = to_ll(*rt.xy(*c["rc"]))
        cand_out.append({"index": i, "lon": r6(cl), "lat": r6(ca), "area_km2": c["area_km2"],
                         "distance_m": round(c["distance_m"], 1), "selected": i == k})
    feats = [
        {"type": "Feature", "properties": {"role": "basin", "area_km2": A}, "geometry": mapping(ll(mo["poly_present"]))},
        {"type": "Feature", "properties": {"role": "basin_raster"}, "geometry": mapping(ll(mo["poly_exact"]))},
        {"type": "Feature", "properties": {"role": "main_channel", "length_km": mo["channel_length_km"]},
         "geometry": mapping(ll(LineString(mo["channel_xy"])) if len(mo["channel_xy"]) > 1 else ll(Point(*mo["channel_xy"][0])))},
        {"type": "Feature", "properties": {"role": "click"}, "geometry": {"type": "Point", "coordinates": [r6(lon), r6(lat)]}},
        {"type": "Feature", "properties": {"role": "outlet"}, "geometry": {"type": "Point", "coordinates": [r6(olon), r6(olat)]}},
    ] + [{"type": "Feature", "properties": {"role": "candidate", **{k2: v for k2, v in c.items() if k2 not in ("lon", "lat")}},
          "geometry": {"type": "Point", "coordinates": [c["lon"], c["lat"]]}} for c in cand_out]

    # the D8 network of this routing window around the basin (the DEM catchment in boundary mode)
    region = network_region(rt, [m] + ([mb] if boundary is not None else []), [(x, y), (ox, oy)])
    net_feats, net = stream_network(rt, region, to_ll)
    reg_ll = transform_bounds(crs, "EPSG:4326", rt.tr.c + region[2] * rt.tr.a, rt.tr.f + region[1] * rt.tr.e,
                              rt.tr.c + region[3] * rt.tr.a, rt.tr.f + region[0] * rt.tr.e, densify_pts=21)
    network = {**net, "window_km": round(2 * half / 1000, 6), "window_center": {"lon": net_center[0], "lat": net_center[1]},
               "window_from": "boundary" if boundary is not None else ("pin" if pin else "outlet"),
               "cell_m": prov.res, "crs": f"EPSG:{crs.to_epsg()}" if crs.to_epsg() else crs.to_wkt(),
               "bbox": [round(v, 7) for v in reg_ll], "start_km2": NET_START_KM2, "max_vertices": NET_MAX_VERTICES}
    streams = {"type": "FeatureCollection", "network": network, "features": net_feats}

    b = bounds
    metrics = {k2: v for k2, v in mo.items() if k2 not in ("channel_xy", "poly_present", "poly_exact", "centroid_xy", "hypsometry")}
    metrics.update({"centroid_lon": clon, "centroid_lat": clat, "outlet_lon": olon, "outlet_lat": olat,
                    "snap_distance_m": math.hypot(ox - x, oy - y)})
    return {
        "ok": True,
        "mode": "boundary" if boundary is not None else "delineated",
        "metrics": metrics,
        "hypsometry": mo["hypsometry"],
        "flags": flags,
        "comparison": comparison,
        "outlet": {"click": {"lon": lon, "lat": lat}, "lon": olon, "lat": olat, "pick": pick, "radius_m": radius,
                   "minArea_km2": min_km2, "selected": k, "candidates": cand_out, "pinned": pin is not None},
        "network": network,
        "streams": streams,
        "dem": {**prov.describe(), "resolution_m": prov.res, "crs": f"EPSG:{crs.to_epsg()}" if crs.to_epsg() else crs.to_wkt(),
                "window": [b[0], b[1], b[2], b[3]], "window_km": round((b[2] - b[0]) / 1000, 3),
                "expansions": expansions, "tiles": meta["tiles"], "cached": meta["cached"],
                "sha256": hashlib.sha256(np.ascontiguousarray(arr).tobytes()).hexdigest()},
        "geojson": {"type": "FeatureCollection", "features": feats},
        "env": env_info(),
        "seconds": round(time.time() - t0, 2),
    }


def env_info():
    import importlib.metadata as md
    pk = {}
    for name in ("pysheds", "rasterio", "shapely", "pyproj", "numpy", "scipy"):
        try:
            pk[name] = md.version(name)
        except Exception:
            pk[name] = None
    pk["gdal"] = rasterio.__gdal_version__
    return {"version": sys.version.split()[0], "packages": pk}


def clean(v):
    """JSON-safe: numpy scalars to Python, non-finite floats to null."""
    if isinstance(v, dict):
        return {k: clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [clean(x) for x in v]
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        return float(v) if math.isfinite(v) else None
    return v


def main():
    # the engine speaks UTF-8 JSON on both pipes; Windows defaults the console pipes to cp1252
    # (and -I ignores PYTHONIOENCODING), which garbled ©, ó and – in the DEM attribution and messages
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        req = json.loads(sys.stdin.read())
        out = run(req)
    except InputError as e:
        out = {"ok": False, "kind": "input", "error": str(e)}
    except Exception as e:  # noqa: BLE001 — reported to the run, never swallowed
        out = {"ok": False, "kind": "internal", "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write(json.dumps(clean(out), ensure_ascii=False, allow_nan=False))
    sys.stdout.flush()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--env":
        sys.stdout.write(json.dumps(env_info()))
    else:
        main()
