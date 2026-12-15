"""`nodex-harness mcp` — ONE MCP server (stdio) with the tools of both engines.

It starts each engine's own server as a child process — `python -m nodex_hydro mcp` and `python -m opennodex mcp`
— and stands between them and the host, speaking MCP (newline-delimited JSON-RPC) on both sides:

  · initialize goes to both; the answer merges their capabilities and instructions.
  · tools/list (resources, prompts too) asks both and joins the lists; tools/call goes to the engine that
    listed the tool. Request ids are remapped per child, so two engines never collide on an id.
  · notifications (progress, logging, list_changed) pass through to the host; a host's cancellation reaches
    the child running that request. A child's own requests to the host (roots, sampling…) pass up, and the
    host's answer goes back to that child.

An engine that does not start leaves the other one serving: the host still gets its tools, and the
instructions say which engine is missing. Nothing here prints to stdout but the protocol; diagnostics go to
stderr, which hosts keep as the server's log.
"""
from __future__ import annotations

import itertools
import json
import os
import subprocess
import sys
import threading
from typing import Any, Callable, Dict, List, Optional

from . import ENGINES, __version__, engine_command

LIST_METHODS = {  # method → the key of the list in its result
    "tools/list": "tools",
    "resources/list": "resources",
    "resources/templates/list": "resourceTemplates",
    "prompts/list": "prompts",
}
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603


def log(msg: str) -> None:
    sys.stderr.write(f"nodex-harness mcp: {msg}\n")
    sys.stderr.flush()


class Child:
    """One engine's MCP server, as a child process with its own id space."""

    def __init__(self, name: str, argv: List[str], cwd: Optional[str], on_message: Callable[["Child", dict], None],
                 on_exit: Callable[["Child"], None]):
        self.name = name
        self.alive = False
        self.capabilities: Dict[str, Any] = {}  # what its initialize answer declared
        self._ids = itertools.count(1)
        self._lock = threading.Lock()
        self.pending: Dict[int, Callable[[dict], None]] = {}  # our id → what to do with the child's answer
        try:
            self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None,
                                         cwd=cwd or None, env=os.environ.copy())
        except OSError as e:
            log(f"{name} no arrancó: {e}")
            self.proc = None
            return
        self.alive = True
        self._on_message, self._on_exit = on_message, on_exit
        threading.Thread(target=self._read, name=f"read-{name}", daemon=True).start()

    def _read(self) -> None:
        assert self.proc is not None and self.proc.stdout is not None
        for raw in self.proc.stdout:
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                log(f"{self.name} escribió algo que no es JSON en stdout: {line[:200]!r}")
                continue
            if isinstance(msg, dict):
                self._on_message(self, msg)
        self.alive = False
        self._on_exit(self)

    def send(self, msg: dict) -> None:
        if not self.alive or self.proc is None or self.proc.stdin is None:
            raise BrokenPipeError(f"{self.name} no está corriendo")
        data = (json.dumps({"jsonrpc": "2.0", **msg}, ensure_ascii=False) + "\n").encode("utf-8")
        with self._lock:
            self.proc.stdin.write(data)
            self.proc.stdin.flush()

    def request(self, method: str, params: Any, on_reply: Callable[[dict], None]) -> int:
        """Send a request; `on_reply` gets the child's whole answer ({result} or {error})."""
        cid = next(self._ids)
        self.pending[cid] = on_reply
        msg: Dict[str, Any] = {"id": cid, "method": method}
        if params is not None:
            msg["params"] = params
        try:
            self.send(msg)
        except (BrokenPipeError, OSError) as e:
            self.pending.pop(cid, None)
            on_reply({"error": {"code": INTERNAL_ERROR, "message": str(e)}})
        return cid

    def stop(self) -> None:
        if self.proc is None:
            return
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


class Proxy:
    def __init__(self, out: Any, root: Optional[str] = None, engines: Optional[Dict[str, List[str]]] = None):
        self._out = out
        self._out_lock = threading.Lock()
        self.root = root
        self.argv = engines or {
            "nxh": engine_command("nxh", "mcp"),
            "opennodex": engine_command("opennodex", "mcp", *(["--root", root] if root else [])),
        }
        self.children: Dict[str, Child] = {}
        self.routes: Dict[str, Dict[str, str]] = {"tools": {}, "resources": {}, "prompts": {}}
        self.inflight: Dict[Any, tuple] = {}  # host request id → (child, child id), for cancellation
        self.upstream: Dict[str, tuple] = {}  # our id for a child's request → (child, the child's id)
        self._up_ids = itertools.count(1)
        self.missing: Dict[str, str] = {}

    # ---- writing to the host -----------------------------------------------------------------------------

    def emit(self, msg: dict) -> None:
        data = (json.dumps({"jsonrpc": "2.0", **msg}, ensure_ascii=False) + "\n").encode("utf-8")
        with self._out_lock:
            self._out.write(data)
            self._out.flush()

    def reply(self, mid: Any, result: Any = None, error: Optional[dict] = None) -> None:
        self.emit({"id": mid, "error": error} if error else {"id": mid, "result": result})

    # ---- from the children ---------------------------------------------------------------------------------

    def on_child_message(self, child: Child, msg: dict) -> None:
        if "method" not in msg:  # an answer to one of our requests
            cb = child.pending.pop(msg.get("id"), None)
            if cb:
                cb(msg)
            return
        if "id" in msg:  # the child asks the host something: pass it up under an id of ours
            uid = f"{child.name}:{next(self._up_ids)}"
            self.upstream[uid] = (child, msg["id"])
            self.emit({"id": uid, "method": msg["method"], **({"params": msg["params"]} if "params" in msg else {})})
            return
        if msg["method"] == "notifications/cancelled":  # the child gave up a request it had sent us
            return
        self.emit({k: v for k, v in msg.items() if k != "jsonrpc"})  # progress, logging, list_changed…

    def on_child_exit(self, child: Child) -> None:
        log(f"{child.name} terminó")
        for cid, cb in list(child.pending.items()):
            child.pending.pop(cid, None)
            cb({"error": {"code": INTERNAL_ERROR, "message": f"el servidor {child.name} terminó sin responder"}})

    # ---- from the host -----------------------------------------------------------------------------------

    def handle(self, msg: dict) -> None:
        method, mid = msg.get("method"), msg.get("id")
        if method is None:  # the host answers a child's request
            target = self.upstream.pop(mid, None)
            if target:
                child, cid = target
                try:
                    child.send({"id": cid, **{k: v for k, v in msg.items() if k in ("result", "error")}})
                except (BrokenPipeError, OSError):
                    pass
            return
        params = msg.get("params")
        if method == "initialize":
            return self._initialize(mid, params)
        if method == "ping":
            return self.reply(mid, {}) if mid is not None else None
        if method == "notifications/cancelled":
            rid = (params or {}).get("requestId")
            if rid in self.inflight:
                child, cid = self.inflight.pop(rid)
                self._notify(child, method, {**params, "requestId": cid})
            return
        if mid is None:  # any other notification (initialized, roots/list_changed…) goes to every engine
            for child in self._live():
                self._notify(child, method, params)
            if method == "notifications/initialized":  # learn which engine owns each tool before any call
                self._gather(None, "tools/list", None, respond=lambda _result: None)
            return
        if method in LIST_METHODS:
            return self._gather(mid, method, params)
        if method == "tools/call":
            return self._route(mid, method, params, "tools", (params or {}).get("name"))
        if method == "prompts/get":
            return self._route(mid, method, params, "prompts", (params or {}).get("name"))
        if method in ("resources/read", "resources/subscribe", "resources/unsubscribe"):
            return self._route(mid, method, params, "resources", (params or {}).get("uri"))
        if method == "logging/setLevel":
            return self._broadcast(mid, method, params, "logging")
        self.reply(mid, error={"code": METHOD_NOT_FOUND, "message": f"método no soportado: {method}"})

    def _live(self, capability: Optional[str] = None) -> List[Child]:
        """Running engines; with `capability`, only those whose initialize declared it (a host may only ask a
        server for resources, prompts or logging if it said it has them)."""
        return [c for c in self.children.values() if c.alive and (capability is None or capability in c.capabilities)]

    @staticmethod
    def _notify(child: Child, method: str, params: Any) -> None:
        try:
            child.send({"method": method, **({"params": params} if params is not None else {})})
        except (BrokenPipeError, OSError):
            pass

    def _initialize(self, mid: Any, params: Any) -> None:
        for name, argv in self.argv.items():
            child = Child(name, argv, self.root, self.on_child_message, self.on_child_exit)
            if child.alive:
                self.children[name] = child
            else:
                self.missing[name] = "no arrancó"
        answers: Dict[str, dict] = {}
        done = threading.Event()
        lock = threading.Lock()
        live = self._live()

        def got(name: str) -> Callable[[dict], None]:
            def cb(ans: dict) -> None:
                with lock:
                    answers[name] = ans
                    if len(answers) == len(live):
                        done.set()
            return cb

        for child in live:
            child.request("initialize", params, got(child.name))
        if live:
            done.wait(timeout=120)
        for child in live:
            ans = answers.get(child.name)
            if not ans or "error" in ans:
                why = (ans or {}).get("error", {}).get("message", "no respondió a initialize")
                self.missing[child.name] = why
                log(f"{child.name}: {why}")
                child.stop()
                self.children.pop(child.name, None)
        results = {n: answers[n]["result"] for n in self.children if "result" in answers.get(n, {})}
        for n, r in results.items():
            self.children[n].capabilities = dict(r.get("capabilities") or {})
        if not results:
            return self.reply(mid, error={"code": INTERNAL_ERROR, "message": "ningún motor arrancó: " + "; ".join(
                f"{n}: {w}" for n, w in self.missing.items())})
        caps: Dict[str, Any] = {}
        for r in results.values():
            for k, v in (r.get("capabilities") or {}).items():
                if k in ("tools", "resources", "prompts", "logging", "completions"):
                    merged = caps.setdefault(k, {})
                    for kk, vv in (v or {}).items():
                        merged[kk] = merged.get(kk, False) or vv
        caps.pop("completions", None)  # completion/complete is not routed
        requested = (params or {}).get("protocolVersion")
        versions = [r.get("protocolVersion") for r in results.values()]
        version = requested if requested and all(v == requested for v in versions) else min(v for v in versions if v)
        self.reply(mid, {
            "protocolVersion": version,
            "capabilities": caps,
            "serverInfo": {"name": "nodex-harness", "version": __version__},
            "instructions": self._instructions(results),
        })

    def _instructions(self, results: Dict[str, dict]) -> str:
        parts = ["nodex-harness — un servidor con dos motores: hidráulica (herramientas hydro_*, motor nxh) y "
                 "estructuras (opennodex). Cada motor conserva sus reglas; las de cada uno van abajo."]
        for name, r in results.items():
            text = (r.get("instructions") or "").strip()
            parts.append(f"## {ENGINES.get(name, {}).get('label', name)}\n\n{text or '(sin instrucciones)'}")
        for name, why in self.missing.items():
            parts.append(f"## {ENGINES.get(name, {}).get('label', name)}\n\nNo disponible en esta sesión: {why}.")
        return "\n\n".join(parts)

    def _gather(self, mid: Any, method: str, params: Any, respond: Optional[Callable[[dict], None]] = None) -> None:
        """Ask every engine for its whole list (following nextCursor) and answer with the union. `respond`
        replaces the answer to the host (the tool table fetched right after initialization)."""
        respond = respond or (lambda result: self.reply(mid, result))
        key = LIST_METHODS[method]
        live = self._live({"tools": "tools", "prompts": "prompts"}.get(key, "resources"))
        lists: Dict[str, List[dict]] = {c.name: [] for c in live}
        left = {"n": len(live)}
        lock = threading.Lock()
        if not live:
            return respond({key: []})

        def finish() -> None:
            items, seen = [], set()
            route = self.routes.get("resources" if key in ("resources", "resourceTemplates") else key)
            for name in self.argv:  # a stable order: hydraulics first
                for it in lists.get(name, []):
                    ident = it.get("uri") or it.get("uriTemplate") or it.get("name")
                    if ident in seen:
                        log(f"{name}: '{ident}' ya lo ofrece otro motor; se omite")
                        continue
                    seen.add(ident)
                    if route is not None and ident:
                        route[ident] = name
                    items.append(it)
            respond({key: items})

        def page(child: Child, cursor: Optional[str]) -> None:
            p = dict(params or {})
            p.pop("cursor", None)
            if cursor:
                p["cursor"] = cursor

            def cb(ans: dict) -> None:
                nxt = None
                if "result" in ans:
                    lists[child.name].extend(ans["result"].get(key) or [])
                    nxt = ans["result"].get("nextCursor")
                elif ans.get("error", {}).get("code") != METHOD_NOT_FOUND:
                    log(f"{child.name} {method}: {ans.get('error', {}).get('message')}")
                if nxt:
                    return page(child, nxt)
                with lock:
                    left["n"] -= 1
                    last = left["n"] == 0
                if last:
                    finish()
            child.request(method, p or None, cb)

        for child in live:
            page(child, None)

    def _route(self, mid: Any, method: str, params: Any, kind: str, ident: Optional[str]) -> None:
        name = self.routes[kind].get(ident or "")
        if name is None and kind == "resources" and ident:  # a resource read before any list: by template
            name = next((n for u, n in self.routes[kind].items() if ident.startswith(u.split("{")[0])), None)
        child = self.children.get(name or "")
        if child is None or not child.alive:
            what = {"tools": "herramienta desconocida", "prompts": "prompt desconocido", "resources": "recurso desconocido"}[kind]
            return self.reply(mid, error={"code": INVALID_PARAMS, "message": f"{what}: {ident}"})

        def cb(ans: dict) -> None:
            self.inflight.pop(mid, None)
            self.reply(mid, ans.get("result"), ans.get("error"))
        cid = child.request(method, params, cb)
        self.inflight[mid] = (child, cid)

    def _broadcast(self, mid: Any, method: str, params: Any, capability: Optional[str] = None) -> None:
        live = self._live(capability)
        left = {"n": len(live)}
        lock = threading.Lock()
        if not live:
            return self.reply(mid, {})

        def cb(_ans: dict) -> None:
            with lock:
                left["n"] -= 1
                last = left["n"] == 0
            if last:
                self.reply(mid, {})
        for child in live:
            child.request(method, params, cb)

    def stop(self) -> None:
        for child in self.children.values():
            child.stop()


def serve(root: Optional[str] = None) -> int:
    """Run on this process's stdin/stdout until the host closes stdin."""
    proxy = Proxy(sys.stdout.buffer, root=root)
    try:
        for raw in sys.stdin.buffer:
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                proxy.emit({"id": None, "error": {"code": -32700, "message": "JSON inválido"}})
                continue
            for m in (msg if isinstance(msg, list) else [msg]):  # a batch is handled message by message
                if isinstance(m, dict):
                    try:
                        proxy.handle(m)
                    except Exception as e:  # never let one message take the server down
                        log(f"{m.get('method')}: {e!r}")
                        if m.get("id") is not None and m.get("method"):
                            proxy.reply(m["id"], error={"code": INTERNAL_ERROR, "message": str(e)})
    except KeyboardInterrupt:
        pass
    finally:
        proxy.stop()
    return 0


def config() -> Dict[str, Any]:
    """What a host needs to launch the server: this interpreter, absolute, so PATH does not matter."""
    return {"mcpServers": {"nodex-harness": {"command": sys.executable, "args": ["-m", "nodex_harness", "mcp"]}}}
