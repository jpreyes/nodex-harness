// The two transports — CLI and MCP — exercised as real child processes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { tmp, rect, writeCase, baseCase } from "./helpers.js";

const NXH = fileURLToPath(new URL("../cli/nxh.js", import.meta.url));
const MCP = fileURLToPath(new URL("../mcp/server.js", import.meta.url));
const nxh = (...args) => spawnSync(process.execPath, [NXH, ...args], { encoding: "utf8" });

test("CLI --json: run, runs list, query — one JSON object on stdout, contract exit codes", () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(4), Q: 10, n: 0.015, slope: 0.001 } }));

  const r = nxh("run", "normal_depth", p, "--json");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.exitCode, undefined, "exitCode is the process status, not part of the body");

  const list = JSON.parse(nxh("runs", "list", "--case", p, "--json").stdout);
  assert.deepEqual(list.runs.map((x) => x.runId), [out.runId]);

  const q = nxh("query", out.runId, "froude", "--case", p, "--json");
  assert.equal(q.status, 0);
  assert.equal(JSON.parse(q.stdout).value.id, "froude");

  const bad = nxh("run", "normal_depth", writeCase(d, { contract: "x" }, "malo.hidro.json"), "--json");
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).ok, false);

  assert.equal(nxh("validate", p).status, 0);
});

test("MCP: initialize, tools/list and a hydro_run that records a run", async () => {
  const d = tmp();
  const p = writeCase(d, baseCase({ normal_depth: { section: rect(4), Q: 10, n: 0.015, slope: 0.001 } }));
  const child = spawn(process.execPath, [MCP], { env: { ...process.env, NXH_WORKDIR: d }, stdio: ["pipe", "pipe", "inherit"] });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(msg.id)?.(msg);
    }
  });
  let next = 1;
  const rpc = (method, params) => new Promise((res) => {
    const id = next++;
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    assert.equal(init.result.serverInfo.name, "nxh");
    assert.match(init.result.instructions, /runId/);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const tools = (await rpc("tools/list", {})).result.tools.map((t) => t.name);
    assert.deepEqual(tools, ["hydro_capabilities", "hydro_validate_case", "hydro_run", "hydro_list_runs", "hydro_show_run", "hydro_query",
      "hydro_flood_extent", "hydro_case_status", "hydro_adopt", "hydro_case_set", "hydro_streams", "hydro_export_hecras", "hydro_import_hecras", "hydro_reach_apply"]);

    const call = await rpc("tools/call", { name: "hydro_run", arguments: { op: "normal_depth", case: "caso.hidro.json" } });
    assert.equal(call.result.isError, false);
    const out = JSON.parse(call.result.content[0].text);
    assert.equal(out.ok, true);

    const q = await rpc("tools/call", { name: "hydro_query", arguments: { runId: out.runId, valueId: "wse", case: "caso.hidro.json" } });
    assert.equal(JSON.parse(q.result.content[0].text).value.value, out.result.values[0].value);

    const call_ = (name, args) => rpc("tools/call", { name, arguments: args }).then((m) => ({ isError: m.result.isError, out: JSON.parse(m.result.content[0].text) }));
    const st = await call_("hydro_case_status", { case: "caso.hidro.json" });
    assert.equal(st.isError, false);
    assert.ok(Array.isArray(st.out.stages));
    const before = readFileSync(p, "utf8");
    const ad = await call_("hydro_adopt", { op: "watershed", runId: out.runId, case: "caso.hidro.json", justification: "x", dry_run: true });
    assert.equal(ad.isError, true, "a normal_depth run is not a watershed run");
    assert.equal(ad.out.errors[0].path, "runId");
    const noJust = await call_("hydro_adopt", { op: "watershed", runId: out.runId, case: "caso.hidro.json", justification: " " });
    assert.equal(noJust.out.errors[0].path, "justification");
    const ra = await call_("hydro_reach_apply", { runId: out.runId, case: "caso.hidro.json" });
    assert.equal(ra.isError, true, "not a profiles run");
    const sw = await call_("hydro_streams", { case: "caso.hidro.json" });
    assert.equal(sw.isError, true, "no watershed run in the store");
    const hr = await call_("hydro_import_hecras", { geometry: "no-existe.g01" });
    assert.equal(hr.isError, true);
    assert.match(hr.out.errors[0].message, /no existe/);
    const bad = await call_("hydro_case_set", { case: "caso.hidro.json", path: "adopted.watershed", value: {} });
    assert.equal(bad.out.errors[0].path, "path", "adoptions only through hydro_adopt");
    const dry = await call_("hydro_case_set", { case: "caso.hidro.json", path: "site", value: { lon: -71, lat: -32 }, dry_run: true });
    assert.equal(dry.isError, false);
    assert.equal(dry.out.changed, true);
    assert.equal(dry.out.text, undefined, "the proposed text stays out of the model's context");
    assert.equal(readFileSync(p, "utf8"), before, "failed calls and dry runs write nothing");
    const set = await call_("hydro_case_set", { case: "caso.hidro.json", path: "site.label", value: "km 3" });
    assert.equal(set.isError, true, "site.label alone leaves a site without lon/lat: invalid");

    const err = await rpc("tools/call", { name: "hydro_run", arguments: { op: "nope", case: "caso.hidro.json" } });
    assert.equal(err.result.isError, true);
    assert.equal((await rpc("no/such", {})).error.code, -32601);
  } finally {
    child.kill();
  }
  assert.ok(p);
});
