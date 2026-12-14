"""`nxh` from the wheel: nxh's own CLI, plus what only an installed package needs.

    nxh <command> …          nxh itself (capabilities, run, runs, query, adopt, case, map, …) — `nxh --help`
    nxh mcp                  the nxh tools as a local MCP server (stdio) for any MCP host
    nxh mcp config           the JSON block that registers that server in a host (Claude, Codex, opencode…)
    nxh locate               where the installed pieces are, as JSON (cli, mcp, node, python, versions): for an
                             app that runs nxh with its own Node, like the opennodex desktop
    nxh selftest             prove the install: engine and koi-flow pin, a normal_depth run, a watershed on a
                             synthetic DEM (pysheds + rasterio, no network) and the MCP server answering
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Dict, List

from . import _paths, call, __version__


def _passthrough(argv: List[str]) -> int:
    try:
        return subprocess.call([str(_paths.node()), str(_paths.cli()), *argv], env=_paths.environment())
    except KeyboardInterrupt:  # `nxh map` runs until Ctrl+C; the child got it too
        return 130


# ---- MCP -------------------------------------------------------------------------------------------------

def _mcp_command() -> List[str]:
    return [str(_paths.node()), str(_paths.mcp_server())]


def _mcp_config() -> Dict[str, Any]:
    """Launch through THIS interpreter: it sets the environment (NXH_PYTHON) the server's workers need."""
    return {"mcpServers": {"nxh": {"command": sys.executable, "args": ["-m", "nodex_hydro", "mcp"]}}}


def _mcp_probe(workdir: Path, timeout: float = 120.0) -> Dict[str, Any]:
    """Start the server, list its tools and call hydro_capabilities, like a host would."""
    p = subprocess.Popen(_mcp_command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         env=_paths.environment(), cwd=str(workdir), text=True, encoding="utf-8")
    killer = threading.Timer(timeout, p.kill)
    killer.start()
    try:
        def send(msg: Dict[str, Any]) -> None:
            assert p.stdin is not None
            p.stdin.write(json.dumps({"jsonrpc": "2.0", **msg}) + "\n")
            p.stdin.flush()

        def reply(msg_id: int) -> Dict[str, Any]:
            assert p.stdout is not None
            for line in p.stdout:
                line = line.strip()
                if not line:
                    continue
                msg = json.loads(line)
                if msg.get("id") == msg_id:
                    if "error" in msg:
                        raise RuntimeError(f"MCP error: {msg['error'].get('message')}")
                    return msg["result"]
            err = p.stderr.read() if p.stderr else ""
            raise RuntimeError(f"the MCP server closed without answering ({err.strip()[:300]})")

        send({"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "nxh-selftest", "version": __version__}}})
        reply(1)
        send({"method": "notifications/initialized"})
        send({"id": 2, "method": "tools/list"})
        tools = [t["name"] for t in reply(2).get("tools", [])]
        send({"id": 3, "method": "tools/call", "params": {"name": "hydro_capabilities", "arguments": {}}})
        res = reply(3)
        text = (res.get("content") or [{}])[0].get("text", "{}")
        if res.get("isError"):
            raise RuntimeError(f"hydro_capabilities failed over MCP: {text[:300]}")
        return {"tools": tools, "capabilities": json.loads(text)}
    finally:
        killer.cancel()
        try:
            if p.stdin:
                p.stdin.close()
            p.wait(timeout=10)
        except Exception:
            p.kill()


def _cmd_mcp(argv: List[str]) -> int:
    if argv[:1] == ["config"]:
        print(json.dumps(_mcp_config(), indent=2))
        return 0
    if argv:
        print("usage: nxh mcp [config]", file=sys.stderr)
        return 2
    # stdout is the protocol: print nothing here
    return subprocess.call(_mcp_command(), env=_paths.environment())


# ---- locate ----------------------------------------------------------------------------------------------

def _cmd_locate(_argv: List[str]) -> int:
    """An app that runs nxh's cli/nxh.js with its own Node needs only `cli` and `env` (NXH_PYTHON: the
    interpreter that has pysheds and rasterio); `node` is the one this package would use."""
    koi = _paths.NXH / "vendor" / "koi-flow" / "KOI_COMMIT"
    pkg = json.loads((_paths.NXH / "package.json").read_text(encoding="utf-8"))
    print(json.dumps({
        "package": "nodex-hydro", "version": __version__, "nxh": pkg.get("version"),
        "cli": str(_paths.cli()), "mcp": str(_paths.mcp_server()), "repo": str(_paths.NXH),
        "node": str(_paths.node()), "python": sys.executable,
        "koiCommit": koi.read_text(encoding="ascii").strip() if koi.exists() else None,
        "env": {"NXH_PYTHON": sys.executable, "NXH_PACKAGED": "1"},
    }, indent=2))
    return 0


# ---- selftest ---------------------------------------------------------------------------------------------

def _value(out: Dict[str, Any], vid: str) -> Any:
    return next(v["value"] for v in out["result"]["values"] if v["id"] == vid)


def _cmd_selftest(_argv: List[str]) -> int:
    failures = 0

    def step(name: str, fn) -> None:
        nonlocal failures
        try:
            print(f"ok    {name}: {fn()}")
        except Exception as e:  # each step reports and the next one still runs
            failures += 1
            print(f"FALLA {name}: {e}")

    def engine() -> str:
        c = call("capabilities")
        koi, py = c["externals"]["koiFlow"], c["externals"]["python"]
        if not koi["present"] or not koi["matchesPin"]:
            raise RuntimeError(f"koi-flow {koi.get('commit')} does not match the pin {koi['pinned']}")
        if not py.get("present"):
            raise RuntimeError(f"Python workers unavailable: {py.get('error')} — {py.get('hint')}")
        pk = py.get("packages", {})
        libs = ", ".join(f"{k} {pk[k]}" for k in ("pysheds", "rasterio", "shapely", "pyproj") if k in pk)
        return (f"nxh {c['engine']['version']} · HIDRO-CONTRACT {c['contractVersion']} · {len(c['ops'])} ops · "
                f"koi-flow {koi['commit'][:8]} (pin) · Python {py.get('version', '?')} ({libs})")

    with tempfile.TemporaryDirectory(prefix="nxh-selftest-") as tmp:
        work = Path(tmp)
        step("motor", engine)

        def normal_depth() -> str:
            case = work / "canal.hidro.json"
            shutil.copy2(_paths.examples() / "canal-rectangular.hidro.json", case)
            out = call("run", "normal_depth", case)
            if not out.get("ok"):
                raise RuntimeError(json.dumps(out.get("error"))[:300])
            q = call("query", out["runId"], "wse", "--case", case)
            return f"canal rectangular, nivel normal {q['value']['value']:.3f} m (run {out['runId']})"

        step("normal_depth", normal_depth)

        def watershed() -> str:
            d = work / "valle"
            g = subprocess.run([sys.executable, str(_paths.synthetic_dem()), str(d)],
                               capture_output=True, text=True, encoding="utf-8")
            if g.returncode != 0:
                raise RuntimeError(f"synthetic DEM: {g.stderr.strip()[-300:]}")
            gen = json.loads(g.stdout)
            case = d / "valle.hidro.json"
            case.write_text(json.dumps({
                "contract": "hidro/0.1", "name": "Valle sintético", "structure": {"type": "culvert"},
                "site": {**gen["outlet"], "label": "eje del valle"},
                "inputs": {"watershed": {"dem": {"path": "dem.tif"}}},
            }), encoding="utf-8")
            out = call("run", "watershed", case, timeout=600)
            if not out.get("ok"):
                raise RuntimeError(json.dumps(out.get("error"))[:300])
            area, expected = _value(out, "area"), gen["expected"]["area_km2"]
            if abs(area - expected) > 0.02 * expected:
                raise RuntimeError(f"area {area:.4f} km² vs analytic {expected:.4f} km²")
            return f"valle sintético, área {area:.4f} km² (analítica {expected:.4f}) (run {out['runId']})"

        step("watershed", watershed)

        def mcp() -> str:
            r = _mcp_probe(work)
            return f"{len(r['tools'])} herramientas; hydro_capabilities: HIDRO-CONTRACT {r['capabilities']['contractVersion']}"

        step("mcp", mcp)

    print("selftest: OK" if failures == 0 else f"selftest: {failures} paso(s) fallaron")
    return 0 if failures == 0 else 1


# ---- entry ---------------------------------------------------------------------------------------------------

def main(argv: List[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    for stream in (sys.stdout, sys.stderr):  # a cp1252 console must not crash on a ² or a ·
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    head = argv[0] if argv else ""
    if head == "mcp":
        code = _cmd_mcp(argv[1:])
    elif head == "locate":
        code = _cmd_locate(argv[1:])
    elif head == "selftest":
        code = _cmd_selftest(argv[1:])
    elif head == "--version":
        print(f"nodex-hydro {__version__}")
        code = 0
    else:
        code = _passthrough(argv)
        if head in ("", "-h", "--help"):
            print("\nnodex-hydro (pip): nxh mcp [config] · nxh locate · nxh selftest · nxh --version", file=sys.stderr)
    raise SystemExit(code)


if __name__ == "__main__":
    main()
