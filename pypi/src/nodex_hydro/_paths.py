"""Where the wheel's own pieces are: Node.js, nxh (CLI, engine, MCP server) and the pinned koi-flow.

nxh ships inside the package (``nodex_hydro/_vendor/nxh``) with the same layout as a checkout, koi-flow under its
``vendor/koi-flow`` — so the engine finds its tables, its Python workers and koi-flow exactly as it does in the
repository. Node.js comes from ``nodejs-wheel-binaries``; the Python workers run in THIS interpreter, which pip
gave pysheds, rasterio, shapely and pyproj.
"""
from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NXH = HERE / "_vendor" / "nxh"


class NxhInstallError(RuntimeError):
    """A piece of the installed package is missing — the install is broken, not the case."""


def node() -> Path:
    """The Node.js binary from ``nodejs-wheel-binaries`` (override: ``NXH_NODE``)."""
    override = os.environ.get("NXH_NODE")
    if override:
        return Path(override)
    try:
        import nodejs_wheel  # noqa: PLC0415 — only needed when something actually runs
    except ImportError as e:
        raise NxhInstallError("nodejs-wheel-binaries is not installed (pip install nodex-hydro brings it)") from e
    root = Path(nodejs_wheel.__file__).resolve().parent
    exe = root / "node.exe" if os.name == "nt" else root / "bin" / "node"
    if not exe.exists():
        raise NxhInstallError(f"Node.js was not found where nodejs-wheel-binaries puts it: {exe}")
    if os.name != "nt" and not os.access(exe, os.X_OK):
        try:
            exe.chmod(exe.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        except OSError as e:
            raise NxhInstallError(f"{exe} is not executable and cannot be made so ({e})") from e
    return exe


def _need(p: Path, what: str) -> Path:
    if not p.exists():
        raise NxhInstallError(f"{what} is missing from the package ({p})")
    return p


def cli() -> Path:
    return _need(NXH / "cli" / "nxh.js", "the nxh CLI")


def mcp_server() -> Path:
    return _need(NXH / "mcp" / "server.js", "the nxh MCP server")


def examples() -> Path:
    return _need(NXH / "examples", "the example cases")


def synthetic_dem() -> Path:
    return _need(NXH / "test" / "py" / "synthetic_dem.py", "the selftest's synthetic DEM")


def environment() -> dict:
    """The environment nxh runs in: this interpreter for the Python workers (unless NXH_PYTHON says otherwise)
    and NXH_PACKAGED, so a missing Python library is reported with the pip fix instead of the checkout's."""
    env = dict(os.environ)
    env.setdefault("NXH_PYTHON", sys.executable)
    env["NXH_PACKAGED"] = "1"
    return env
