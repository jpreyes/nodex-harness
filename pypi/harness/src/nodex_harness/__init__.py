"""nodex-harness — the harness in one install: hydraulics (nodex-hydro) and structures (opennodex).

This package is the seam, not an engine. Each engine stays its own package with its own Python API:

    import nodex_hydro          # basin → flow → culvert/bridge → memoria (nxh)
    import opennodex            # structural FEA from .ndx decks

What it adds is one command (`nodex-harness`) and one MCP server with the tools of both. It reaches each engine
as a separate process — `python -m nodex_hydro …` and `python -m opennodex …` — and never imports opennodex.

    import nodex_harness
    nodex_harness.info()        # the installed versions of both engines and how they are launched
"""
from __future__ import annotations

import sys
from importlib.metadata import PackageNotFoundError, version as _version
from typing import Any, Dict, List

__all__ = ["info", "ENGINES", "engine_command", "__version__"]

try:
    __version__ = _version("nodex-harness")
except PackageNotFoundError:  # running from a source tree
    __version__ = "0+unknown"

# Each engine: its pip distribution, the module `python -m` runs, and the name its MCP tools go under.
ENGINES: Dict[str, Dict[str, str]] = {
    "nxh": {"dist": "nodex-hydro", "module": "nodex_hydro", "label": "hidráulica (nodex-hydro)"},
    "opennodex": {"dist": "opennodex", "module": "opennodex", "label": "estructuras (opennodex)"},
}


def engine_command(engine: str, *args: str) -> List[str]:
    """`python -m <module> args…` with THIS interpreter: the one both engines were installed into."""
    return [sys.executable, "-m", ENGINES[engine]["module"], *args]


def info() -> Dict[str, Any]:
    """Versions of this package and of both engines (from the installed metadata: nothing is imported)."""
    engines = {}
    for name, e in ENGINES.items():
        try:
            v = _version(e["dist"])
        except PackageNotFoundError:
            v = None
        engines[name] = {"package": e["dist"], "version": v, "command": engine_command(name)}
    return {"package": "nodex-harness", "version": __version__, "python": sys.executable, "engines": engines}
