"""`nodex-harness` — one command over both engines.

    nodex-harness mcp [--root DIR]     ONE MCP server (stdio) with the tools of both engines, for any MCP host
    nodex-harness mcp config           the JSON block that registers that server in a host (Claude, Codex, opencode…)
    nodex-harness info                 installed versions of both engines and how they are launched (JSON)
    nodex-harness selftest             each engine's own selftest, then the combined server answering for both
    nodex-harness hydro …              nxh itself (`python -m nodex_hydro …`): run, case, map, query…
    nodex-harness opennodex …          opennodex itself (`python -m opennodex …`): run, check, info…

Each engine also keeps its own command (`nxh`, `opennodex`) and Python API (`import nodex_hydro`,
`import opennodex`); this one only puts them behind one door.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Dict, List

from . import __version__, engine_command, info
from . import _mcp

USAGE = __doc__.split("\n\n")[1]


def _engine(name: str, argv: List[str]) -> int:
    try:
        return subprocess.call(engine_command(name, *argv))
    except KeyboardInterrupt:  # `hydro map` runs until Ctrl+C; the child got it too
        return 130


def _cmd_mcp(argv: List[str]) -> int:
    if argv[:1] == ["config"]:
        print(json.dumps(_mcp.config(), indent=2))
        return 0
    root = None
    rest = [a for a in argv if a != "serve"]
    if rest[:1] == ["--root"] and len(rest) == 2:
        root = rest[1]
    elif rest:
        print("uso: nodex-harness mcp [serve] [--root DIR] · nodex-harness mcp config", file=sys.stderr)
        return 2
    return _mcp.serve(root)


# ---- selftest ------------------------------------------------------------------------------------------------

# The smallest real structural run: a cantilever the opennodex selftest also solves.
_BEAM = """model units kN, m
material steel E=210e6 nu=0.3 rho=7.85
section s A=0.00538 Iy=8.36e-5 Iz=6.04e-6 J=2.01e-7
node A at (0,0,0)
node B at (6,0,0)
beam B1 from A to B steel s div 4
fix A
load 1 nodal B fz=-10
solve linear_static
"""


def _probe(workdir: Path, timeout: float = 300.0) -> Dict[str, Any]:
    """Start `nodex-harness mcp` like a host would: initialize, list the tools, and call one tool of each
    engine through it (hydro_capabilities, and run_ndx on a beam)."""
    (workdir / "beam.ndx").write_text(_BEAM, encoding="utf-8")
    p = subprocess.Popen([sys.executable, "-m", "nodex_harness", "mcp"], stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=str(workdir))
    killer = threading.Timer(timeout, p.kill)
    killer.start()
    try:
        def send(msg: Dict[str, Any]) -> None:
            assert p.stdin is not None
            p.stdin.write((json.dumps({"jsonrpc": "2.0", **msg}) + "\n").encode("utf-8"))
            p.stdin.flush()

        def reply(msg_id: int) -> Dict[str, Any]:
            assert p.stdout is not None
            for raw in p.stdout:
                line = raw.strip()
                if not line:
                    continue
                msg = json.loads(line)
                if msg.get("id") == msg_id:
                    if "error" in msg:
                        raise RuntimeError(f"MCP error: {msg['error'].get('message')}")
                    return msg["result"]
            err = p.stderr.read().decode("utf-8", "replace") if p.stderr else ""
            raise RuntimeError(f"el servidor cerró sin responder ({err.strip()[-400:]})")

        def call(msg_id: int, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
            send({"id": msg_id, "method": "tools/call", "params": {"name": name, "arguments": args}})
            res = reply(msg_id)
            text = (res.get("content") or [{}])[0].get("text", "{}")
            if res.get("isError"):
                raise RuntimeError(f"{name} falló: {text[:300]}")
            return json.loads(text)

        send({"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-03-26", "capabilities": {},
            "clientInfo": {"name": "nodex-harness-selftest", "version": __version__}}})
        init = reply(1)
        send({"method": "notifications/initialized"})
        send({"id": 2, "method": "tools/list"})
        tools = [t["name"] for t in reply(2).get("tools", [])]
        hydro = call(3, "hydro_capabilities", {})
        beam = call(4, "run_ndx", {"file": "beam.ndx"})
        return {"init": init, "tools": tools, "hydro": hydro, "beam": beam}
    finally:
        killer.cancel()
        try:
            if p.stdin:
                p.stdin.close()
            p.wait(timeout=15)
        except Exception:
            p.kill()


def _cmd_selftest(_argv: List[str]) -> int:
    failures = 0

    def step(name: str, fn) -> None:
        nonlocal failures
        try:
            print(f"ok    {name}: {fn()}", flush=True)
        except Exception as e:  # report every step, not just the first failure
            failures += 1
            print(f"FALLA {name}: {e}", flush=True)

    def versions() -> str:
        i = info()
        missing = [n for n, e in i["engines"].items() if not e["version"]]
        if missing:
            raise RuntimeError(f"falta instalar: {', '.join(i['engines'][n]['package'] for n in missing)}")
        return " · ".join(f"{e['package']} {e['version']}" for e in i["engines"].values()) + f" · nodex-harness {i['version']}"

    step("paquetes", versions)
    for name, label in (("nxh", "nodex-hydro"), ("opennodex", "opennodex")):
        print(f"\n--- selftest de {label} ---", flush=True)
        code = _engine(name, ["selftest"])
        print(f"--- fin {label} ---\n", flush=True)
        step(f"selftest {label}", lambda code=code: "OK" if code == 0 else (_ for _ in ()).throw(
            RuntimeError(f"terminó con código {code}")))

    def combined() -> str:
        with tempfile.TemporaryDirectory(prefix="nodex-harness-mcp-") as tmp:
            r = _probe(Path(tmp))
        tools = r["tools"]
        hydro_tools = [t for t in tools if t.startswith("hydro_")]
        if not hydro_tools or "run_ndx" not in tools:
            raise RuntimeError(f"faltan herramientas de un motor: {tools}")
        contract = r["hydro"].get("contractVersion")
        results = r["beam"].get("results") or [{}]
        run_id = r["beam"].get("runId") or r["beam"].get("run_id")
        if not results or results[0].get("ok") is False:
            raise RuntimeError(f"run_ndx no resolvió la viga: {json.dumps(r['beam'])[:300]}")
        return (f"{len(tools)} herramientas ({len(hydro_tools)} hidráulicas, {len(tools) - len(hydro_tools)} estructurales); "
                f"hydro_capabilities: HIDRO-CONTRACT {contract}; run_ndx: viga resuelta"
                + (f" (run {run_id})" if run_id else ""))

    step("mcp combinado", combined)
    print("selftest: OK" if failures == 0 else f"selftest: {failures} falla(s)")
    return 0 if failures == 0 else 1


# ---- entry ---------------------------------------------------------------------------------------------------

def main(argv: List[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    for stream in (sys.stdout, sys.stderr):  # a cp1252 console must not crash on a ² or a ·
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    head, rest = (argv[0] if argv else ""), argv[1:]
    if head == "mcp":
        code = _cmd_mcp(rest)
    elif head in ("info", "locate"):
        print(json.dumps(info(), indent=2, ensure_ascii=False))
        code = 0
    elif head == "selftest":
        code = _cmd_selftest(rest)
    elif head in ("hydro", "nxh"):
        code = _engine("nxh", rest)
    elif head in ("opennodex", "ndx"):
        code = _engine("opennodex", rest)
    elif head == "--version":
        print(f"nodex-harness {__version__}")
        code = 0
    else:
        print(USAGE)
        code = 0 if head in ("", "-h", "--help", "help") else 2
        if code:
            print(f"\nnodex-harness: orden desconocida: {head}", file=sys.stderr)
    raise SystemExit(code)


if __name__ == "__main__":
    main()
