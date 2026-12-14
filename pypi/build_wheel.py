#!/usr/bin/env python3
"""Build the nodex-hydro wheel: stage nxh and the pinned koi-flow into src/nodex_hydro/_vendor, build ONE
universal wheel (py3-none-any) and, with --smoke, prove it in a fresh virtual environment.

    python pypi/build_wheel.py [--out pypi/dist] [--smoke]

WHAT SHIPS IS WHAT GIT TRACKS. nxh's cli/, engine/, mcp/, examples/ and the selftest's DEM generator are taken
from `git ls-files` of this checkout, koi-flow's runtime (js/, lib/, wasm/, data/) from `git ls-files` of the
submodule — never a stray local file (a client's case, a cache, a DEM). koi-flow must sit at the commit nxh pins
(engine/src/koi.js, KOI_PINNED_COMMIT) and have no local changes there; the commit goes in as KOI_COMMIT, so every
run of the installed engine records it as a checkout would.

The wheel version is nxh's package.json version: the engine stamps that same version on every run manifest.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
KOI = REPO / "vendor" / "koi-flow"

NXH_PATHS = ["package.json", "LICENSE", "README.md", "cli", "engine", "mcp", "examples", "test/py/synthetic_dem.py"]
KOI_PATHS = ["LICENSE", "README.md", "js", "lib", "wasm", "data"]


def die(msg: str) -> None:
    sys.stderr.write(f"\nbuild_wheel: {msg}\n\n")
    raise SystemExit(1)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, encoding="utf-8",
                          check=True).stdout


def tracked(repo: Path, paths: list[str]) -> list[str]:
    files = [f for f in git(repo, "ls-files", "-z", "--", *paths).split("\0") if f]
    if not files:
        die(f"git ls-files found nothing to ship in {repo} for {paths}")
    return files


def copy_files(src: Path, files: list[str], dst: Path) -> int:
    size = 0
    for f in files:
        s = src / f
        if not s.is_file():  # tracked but deleted in the working tree
            die(f"{s} is tracked but missing — commit or restore it before building")
        d = dst / f
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(s, d)
        size += s.stat().st_size
    return size


def pinned_commit() -> str:
    m = re.search(r'KOI_PINNED_COMMIT\s*=\s*"([0-9a-f]{40})"', (REPO / "engine" / "src" / "koi.js").read_text(encoding="utf-8"))
    if not m:
        die("KOI_PINNED_COMMIT not found in engine/src/koi.js")
    return m.group(1)


def check_sources() -> tuple[str, str]:
    """The version to build and the koi-flow commit, after refusing a tree that would ship something else."""
    version = json.loads((REPO / "package.json").read_text(encoding="utf-8"))["version"]
    if not (KOI / "js" / "koi").is_dir():
        die(f"koi-flow is not checked out at {KOI} (git submodule update --init)")
    pin, head = pinned_commit(), git(KOI, "rev-parse", "HEAD").strip()
    if head != pin:
        die(f"koi-flow is at {head[:8]}, nxh pins {pin[:8]}: check out the pin or update KOI_PINNED_COMMIT")
    dirty = git(KOI, "status", "--porcelain", "--", *KOI_PATHS).strip()
    if dirty:
        die(f"koi-flow has local changes in what ships:\n{dirty}")
    dirty = git(REPO, "status", "--porcelain", "--", *NXH_PATHS).rstrip()
    if dirty:
        print(f"build_wheel: aviso: cambios sin commit en lo que se empaqueta (se incluyen):\n{dirty}", file=sys.stderr)
    return version, pin


def stage(work: Path, version: str, koi_commit: str) -> dict:
    shutil.copy2(HERE / "README.md", work / "README.md")
    shutil.copy2(REPO / "LICENSE", work / "LICENSE")
    pyproject = (HERE / "pyproject.toml").read_text(encoding="utf-8")
    pyproject, n = re.subn(r'^version = ".*"$', f'version = "{version}"', pyproject, count=1, flags=re.M)
    if n != 1:
        die("no `version = \"…\"` line in pypi/pyproject.toml")
    (work / "pyproject.toml").write_text(pyproject, encoding="utf-8")
    shutil.copytree(HERE / "src", work / "src", ignore=shutil.ignore_patterns("__pycache__", "*.egg-info", "_vendor"))

    nxh = work / "src" / "nodex_hydro" / "_vendor" / "nxh"
    nxh_bytes = copy_files(REPO, tracked(REPO, NXH_PATHS), nxh)
    koi = nxh / "vendor" / "koi-flow"
    koi_bytes = copy_files(KOI, tracked(KOI, KOI_PATHS), koi)
    (koi / "KOI_COMMIT").write_text(koi_commit + "\n", encoding="ascii")
    return {"nxh_MB": nxh_bytes / 1e6, "koi_MB": koi_bytes / 1e6}


def build(work: Path, out: Path) -> Path:
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("nodex_hydro-*.whl"):
        old.unlink()
    subprocess.run([sys.executable, "-m", "pip", "wheel", str(work), "--no-deps", "-w", str(out), "-q"],
                   check=True)
    wheels = list(out.glob("nodex_hydro-*-py3-none-any.whl"))
    if len(wheels) != 1:
        die(f"expected one py3-none-any wheel in {out}, found {[w.name for w in wheels]}")
    return wheels[0]


def smoke(whl: Path) -> None:
    """Install the wheel in a brand-new venv (dependencies from PyPI) and run `nxh selftest` there, from a
    directory that is not this checkout."""
    with tempfile.TemporaryDirectory(prefix="nodex-hydro-smoke-") as tmp:
        venv = Path(tmp) / "venv"
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        py = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        subprocess.run([str(py), "-m", "pip", "install", "-q", "--upgrade", "pip"], check=True)
        subprocess.run([str(py), "-m", "pip", "install", "-q", str(whl)], check=True)
        nxh = venv / ("Scripts/nxh.exe" if os.name == "nt" else "bin/nxh")
        env = {k: v for k, v in os.environ.items() if not k.startswith("NXH_")}  # nothing from the checkout
        r = subprocess.run([str(nxh), "selftest"], cwd=tmp, env=env)
        if r.returncode != 0:
            die("selftest failed in the fresh environment")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", default=HERE / "dist", type=Path)
    ap.add_argument("--smoke", action="store_true", help="install in a fresh venv and run nxh selftest")
    a = ap.parse_args()

    version, koi_commit = check_sources()
    with tempfile.TemporaryDirectory(prefix="nodex-hydro-wheel-") as tmp:
        sizes = stage(Path(tmp), version, koi_commit)
        whl = build(Path(tmp), a.out.resolve())
    print(f"build_wheel: {whl.name} ({whl.stat().st_size / 1e6:.1f} MB) · nxh {sizes['nxh_MB']:.1f} MB + "
          f"koi-flow {koi_commit[:8]} {sizes['koi_MB']:.1f} MB")
    if a.smoke:
        smoke(whl)


if __name__ == "__main__":
    main()
