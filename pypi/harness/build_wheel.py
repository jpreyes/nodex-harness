#!/usr/bin/env python3
"""Build the nodex-harness wheel (pure Python, py3-none-any) and, with --smoke, prove it in a fresh venv.

    python pypi/harness/build_wheel.py [--out pypi/dist] [--smoke] [--find-links DIR]

The wheel holds only the seam (one command, one MCP server); nodex-hydro and opennodex arrive as its pip
dependencies. --smoke installs it into a brand-new venv — dependencies from PyPI, or first from --find-links
(a folder with a nodex-hydro wheel built by pypi/build_wheel.py, to test both before either is published) — and
runs `nodex-harness selftest` there, from a directory that is not this checkout.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent


def die(msg: str) -> None:
    sys.stderr.write(f"\nbuild_wheel (harness): {msg}\n\n")
    raise SystemExit(1)


def build(out: Path) -> Path:
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("nodex_harness-*.whl"):
        old.unlink()
    with tempfile.TemporaryDirectory(prefix="nodex-harness-wheel-") as tmp:
        work = Path(tmp)
        for f in ("pyproject.toml", "README.md"):
            shutil.copy2(HERE / f, work / f)
        shutil.copy2(REPO / "LICENSE", work / "LICENSE")
        shutil.copytree(HERE / "src", work / "src", ignore=shutil.ignore_patterns("__pycache__", "*.egg-info"))
        subprocess.run([sys.executable, "-m", "pip", "wheel", str(work), "--no-deps", "-w", str(out), "-q"], check=True)
    wheels = list(out.glob("nodex_harness-*-py3-none-any.whl"))
    if len(wheels) != 1:
        die(f"expected one py3-none-any wheel in {out}, found {[w.name for w in wheels]}")
    return wheels[0]


def smoke(whl: Path, find_links: Path | None) -> None:
    with tempfile.TemporaryDirectory(prefix="nodex-harness-smoke-") as tmp:
        venv = Path(tmp) / "venv"
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
        py = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        subprocess.run([str(py), "-m", "pip", "install", "-q", "--upgrade", "pip"], check=True)
        extra = ["--find-links", str(find_links)] if find_links else []
        subprocess.run([str(py), "-m", "pip", "install", "-q", *extra, str(whl)], check=True)
        exe = venv / ("Scripts/nodex-harness.exe" if os.name == "nt" else "bin/nodex-harness")
        # nothing from the checkout or this machine's own setup may be what makes it pass
        env = {k: v for k, v in os.environ.items() if not k.startswith(("NXH_", "NODEX_", "OPENNODEX_"))}
        r = subprocess.run([str(exe), "selftest"], cwd=tmp, env=env)
        if r.returncode != 0:
            die("selftest failed in the fresh environment")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", default=HERE.parent / "dist", type=Path)
    ap.add_argument("--smoke", action="store_true", help="install in a fresh venv and run nodex-harness selftest")
    ap.add_argument("--find-links", type=Path, help="look here first for nodex-hydro / opennodex wheels")
    a = ap.parse_args()
    whl = build(a.out.resolve())
    print(f"build_wheel (harness): {whl.name} ({whl.stat().st_size / 1e3:.0f} kB)")
    if a.smoke:
        smoke(whl, a.find_links.resolve() if a.find_links else None)


if __name__ == "__main__":
    main()
