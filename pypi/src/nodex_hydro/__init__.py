"""nodex-hydro — road drainage hydraulics by the Chilean Manual de Carreteras (MC-V3), from Python.

The case (``*.hidro.json``) is the source of truth. This package runs nxh — the engine of nodex-harness, shipped
inside the wheel with the pinned koi-flow — on it, through nxh's own CLI: every call is ``nxh <command> --json``
and returns that JSON, so Python, the command line and the MCP server give the same answer. Every number comes
from a recorded run (runId, manifest with hashes), never from this wrapper.

    import nodex_hydro as nxh

    out = nxh.run("normal_depth", "canal.hidro.json")
    out["ok"], out["runId"]
    nxh.query(out["runId"], "wse", case="canal.hidro.json")   # one cited value, no re-run
    nxh.case_status("canal.hidro.json")                      # the adopted chain, as the memoria sees it
    nxh.call("adopt", "culvert", run_id, "--case", "c.hidro.json", "--justification", "…", "--dry-run")
"""
from __future__ import annotations

import json
import os
import subprocess
from typing import Any, Dict, Optional, Union

from . import _paths
from ._paths import NxhInstallError

__all__ = [
    "call", "capabilities", "validate", "run", "runs", "show", "query", "case_status",
    "NxhError", "NxhInstallError", "__version__",
]

try:
    from importlib.metadata import version as _version

    __version__ = _version("nodex-hydro")
except Exception:  # running from a source tree
    __version__ = "0+unknown"

PathLike = Union[str, "os.PathLike[str]"]


class NxhError(RuntimeError):
    """nxh did not answer with JSON (it crashed, or the command was malformed). A run that FAILED is not this:
    it is recorded and comes back as a result with ``ok`` false and its error."""

    def __init__(self, message: str, exit_code: Optional[int] = None):
        super().__init__(message)
        self.exit_code = exit_code


def call(*args: Any, progress: bool = False, cwd: Optional[PathLike] = None, timeout: Optional[float] = None) -> Dict[str, Any]:
    """Any nxh command, e.g. ``call("case", "set", case, "site", "--value", '{"lon":-70,"lat":-33}', "--dry-run")``.
    Adds ``--json`` and returns nxh's JSON. With ``progress`` the run's steps go to stderr while it works."""
    argv = [str(a) for a in args]
    if "--json" not in argv:
        argv.append("--json")
    if progress and "--progress" not in argv:
        argv.append("--progress")
    proc = subprocess.run(
        [str(_paths.node()), str(_paths.cli()), *argv],
        stdout=subprocess.PIPE,
        stderr=None if progress else subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=_paths.environment(),
        cwd=str(cwd) if cwd else None,
        timeout=timeout,
    )
    out = (proc.stdout or "").strip()
    if not out:
        err = (proc.stderr or "").strip()
        raise NxhError(err or f"nxh exited {proc.returncode} with no output", proc.returncode)
    try:
        return json.loads(out)
    except json.JSONDecodeError as e:
        raise NxhError(f"nxh did not answer with JSON: {out[:300]}", proc.returncode) from e


def _store(case: Optional[PathLike], store: Optional[PathLike]) -> list:
    if store:
        return ["--store", os.fspath(store)]
    if case:
        return ["--case", os.fspath(case)]
    raise TypeError("give the case (or the run store) the run belongs to")


def capabilities() -> Dict[str, Any]:
    """Ops, contract version, and the externals in use (koi-flow commit against its pin, Python and its packages)."""
    return call("capabilities")


def validate(case: PathLike) -> Dict[str, Any]:
    """Check a case against the contract; runs nothing."""
    return call("validate", os.fspath(case))


def run(op: str, case: PathLike, *, store: Optional[PathLike] = None, progress: bool = False,
        timeout: Optional[float] = None) -> Dict[str, Any]:
    """Run one op on a case and record it (default store: <case folder>/.nxh/runs)."""
    extra = ["--store", os.fspath(store)] if store else []
    return call("run", op, os.fspath(case), *extra, progress=progress, timeout=timeout)


def runs(case: Optional[PathLike] = None, *, store: Optional[PathLike] = None) -> Dict[str, Any]:
    """The recorded runs of a case (or of a store)."""
    return call("runs", "list", *_store(case, store))


def show(run_id: str, case: Optional[PathLike] = None, *, store: Optional[PathLike] = None) -> Dict[str, Any]:
    """One recorded run: manifest, result, files and whether its hashes still match."""
    return call("runs", "show", run_id, *_store(case, store))


def query(run_id: str, value_id: str, case: Optional[PathLike] = None, *, store: Optional[PathLike] = None) -> Dict[str, Any]:
    """One cited value of a stored run, with its method, source, inputs and assumptions. No re-run."""
    return call("query", run_id, value_id, *_store(case, store))


def case_status(case: PathLike) -> Dict[str, Any]:
    """The adopted chain stage by stage (run, state, key values, chain issues), as the memoria will see it."""
    return call("case", "status", os.fspath(case))
