#!/usr/bin/env node
// =============================================================================
// nxh MCP server — a THIN stdio transport over the engine surface (HIDRO-CONTRACT
// §1). No logic of its own: every tool maps 1:1 to an engine function, and the
// CLI stays the complete interface (opennodex's agent will call the CLI, not MCP).
// JSON-RPC 2.0, one message per line, no dependencies.
// =============================================================================

import { createInterface } from "node:readline";
import { resolve, isAbsolute } from "node:path";
import { capabilities, validate, run, runs, show, query, defaultStore, ENGINE, CONTRACT_VERSION } from "../engine/src/index.js";

const WORKDIR = resolve(process.env.NXH_WORKDIR ?? process.cwd());
const abs = (p) => (isAbsolute(p) ? p : resolve(WORKDIR, p));
const storeArg = (a) => (a.store ? abs(a.store) : a.case ? defaultStore(abs(a.case)) : resolve(WORKDIR, ".nxh", "runs"));

const INSTRUCTIONS = `nxh — motor hidráulico de nodex-harness (HIDRO-CONTRACT ${CONTRACT_VERSION}).
- El caso (*.hidro.json) es la fuente de verdad. Cámbialo con tus herramientas de archivo, como diffs que el ingeniero ve; este servidor nunca lo escribe.
- Todo número que reportes viene de hydro_run o hydro_query, citando su runId. Nunca de memoria.
- Las decisiones (T, método, Q de diseño) las propones tú, pero solo el ingeniero las escribe en "adopted", con justificación.
- Si una corrida falla, informa el error; no inventes el resultado.
- Cuenca (op watershed): muestra al ingeniero los cauces candidatos del snap (área y distancia) y el archivo basin.geojson. Si quality es "verify", explica cada alerta y pide que confirme el cauce (snap.pick con el índice) o que entregue topografía o un polígono (boundary) antes de usar el área para un caudal. Con GLO-30 la primera corrida descarga el DEM y puede tardar minutos.
- Red del DEM y exutorio: los cauces del DEM no siempre calzan con el río real y el exutorio debe estar sobre una línea de flujo del DEM. Cada corrida watershed deja streams.geojson (la red D8 de su ventana, result.network). Sugiere al ingeniero abrir "nxh map <caso>" (visor local en 127.0.0.1) para ver la red sobre la imagen satelital, fijar el exutorio con un clic sobre un cauce (inputs.watershed.outlet con window_km y window_center de la red, sin snap) y adoptar la cuenca con su justificación. Si fijas el exutorio tú en el caso, usa un vértice de streams.geojson y la ventana de esa corrida.
- DEM quemado: inputs.watershed.burn (línea del río) y breach (terraplenes) cambian solo el ruteo y dejan dem_burned. Propónlos solo cuando la red no siga el río real, con la línea que dé el ingeniero o el eje del tramo; nunca los inventes. Las corridas sin streams.geojson no se rehacen: "nxh streams <caso>" calcula su red aparte.
- Contrastes que no gobiernan: el nivel del puente contra HEC-RAS (inputs.bridge.hecrasCheck) y la socavación HEC-18 (FHWA) se informan como contraste; la socavación de diseño sigue siendo la del MC-V3 3.707.4 y la adopta el ingeniero.
- Batimetría CAD: el sesgo vertical plano − base (fuse.base_dz_proposed) es una propuesta; no lo apliques sin mostrárselo al ingeniero. Si el plano cubre solo el cauce, el corte profiles con terrain.mode "splice" conserva las planicies existentes.
- Lluvia (op rainfall): la estación pluviográfica representativa (idfStation) la elige el ingeniero entre las 36 de la Tabla 3.702.402.A; puedes proponer una cercana y de clima similar, pero no la escribas en el caso sin su acuerdo. Si la distribución de frecuencia quedó sugerida, pide que la fije.
- Datos DGA: usa la op stations para listar las estaciones cercanas y muéstralas al ingeniero con distancia y años de registro; él elige cuál representa el sitio (rainfall.dgaStation, streamflow.station). Los caudales de streamflow son medios diarios, no instantáneos.
- Caudal (op design_flow): necesita la cuenca adoptada (adopted.watershed con runId y justificación, que escribe el ingeniero). Muestra los Tc de las cuatro fórmulas y los métodos de contraste; el Tc, la curva número y el caudal de diseño los adopta el ingeniero. El hidrograma sintético es muy sensible al CN y al Tc: dilo cuando haya dispersión.
- Alcantarilla (op culvert): lee los caudales de la corrida design_flow adoptada (adopted.design_flow). Informa cada verificación con su valor, límite y fuente; si compliant es false, propone cambios de sección o de entrada, pero no los escribe en el caso sin acuerdo del ingeniero.
- Tramo y secciones (inputs.reach, op profiles, HIDRO-CONTRACT §4.11): el ingeniero traza el eje y las secciones en "nxh map <caso>" (modos Tramo y Estructura) e importa KML/KMZ/shapefile, levantamientos (CSV/XLSX) o un modelo HEC-RAS. Las secciones cortadas de un DEM de superficie (source dem, provenance.layoutOnly) sirven solo para el trazado: dilo siempre y pide levantamiento o batimetría antes de usar el puente o la alcantarilla para diseño (alerta sections_surface_dem). Para escribir en el caso los puntos de una corrida profiles usa "nxh reach apply <runId> --case <caso>"; no copies puntos a mano ni cambies source/provenance. bridge con fromReach { bridgeSection } y culvert con fromReach { station, tailwaterSection } leen las secciones del tramo al correr.
- Batimetría desde planos CAD (op terrain, HIDRO-CONTRACT §4.12): inputs.terrain.cad apunta a un DWG o DXF (un DWG se convierte con la consola de AutoCAD si está instalada; si no, pide el DXF). Sin capas ni CRS la op los sugiere y lo marca (layers_suggested, crs_detected): muestra al ingeniero el inventario (result.cad.inventory), las capas sugeridas y las excluidas, el CRS detectado y la huella, y que él confirme capas, CRS/datum (PSAD56/SAD69 dejan datum_shift_approx), ajuste dx/dy/dz y base (fuse) antes de usar la superficie; lo cómodo es el modo Terreno de "nxh map <caso>". Con vertical_mismatch explica la diferencia plano − base en el borde. Las secciones se cortan con profiles source "terrain" (terrain.runId o adopted.terrain) y se escriben con "nxh reach apply"; si cad_share < 1 parte del perfil viene de la base (GLO-30 es superficie de 30 m). Adoptar la superficie (adopted.terrain) es decisión del ingeniero.
- Puente (op bridge): informa nivel, revancha y socavación con el mismo T; muestra Neill y Lischtvan-Lebediev juntos (el MC sugiere valores intermedios). La cota de socavación de diseño la adopta el ingeniero.
- Estación fluviométrica: si hay una en el sitio o en una cuenca vecina parecida, proponga correr streamflow y usarla en design_flow (inputs.design_flow.gauge); gobierna sobre los métodos por área. Diga siempre qué factor a instantáneo usó y de dónde sale.
- Alcance: cada método y fórmula de Tc vale solo para ciertas cuencas (MC-V3 y DGA 1995); design_flow deja fuera los que no aplican y lo dice en result.scope. No proponga un método ni un Tc fuera de alcance sin decirlo y sin la justificación del ingeniero.
- Memoria (op report): transcribe las corridas adoptadas (adopted.watershed, design_flow, culvert o bridge) sin recalcular y deja memoria.docx en la corrida. Si sale como BORRADOR, la cadena no es consistente o una corrida es más vieja que el caso: diga qué corrida rehacer y adoptar. Adoptar la corrida de la obra (adopted.culvert / adopted.bridge) es decisión del ingeniero.`;

const storeProps = {
  case: { type: "string", description: "Case file whose folder holds the run store (<case folder>/.nxh/runs)" },
  store: { type: "string", description: "Explicit run-store folder (overrides case)" },
};

const TOOLS = [
  {
    name: "hydro_capabilities",
    description: "List the engine's ops, contract version and pinned externals (koi-flow commit).",
    inputSchema: { type: "object", properties: {} },
    call: () => capabilities(),
  },
  {
    name: "hydro_validate_case",
    description: "Validate a *.hidro.json case against the contract without running anything.",
    inputSchema: { type: "object", properties: { case: { type: "string" } }, required: ["case"] },
    call: (a) => validate(abs(a.case)),
  },
  {
    name: "hydro_run",
    description: "Run one op on a case and record it (runId, manifest with hashes). Returns every value with method, source, inputs and assumptions. Ops: terrain (channel surface from a CAD plan, DWG or DXF, with koi-flow's bathymetry modules: layers, CRS/datum, TIN or contours, manual dx/dy/dz, fused with GLO-30, a project DEM or a survey; GeoTIFF in the run), profiles (ground profiles of the reach sections in inputs.reach, cut from the DEM — layout only with GLO-30 —, from a survey CSV/XLSX/KML/shapefile or from a terrain run's surface), normal_depth, watershed (basin at the case's site; may download GLO-30 and take minutes), return_period (Tabla 3.702.2.B), rainfall (design rainfall and IDF, MC-V3 3.702.4), stations (nearest DGA gauges), streamflow (frequency of daily-mean flow maxima at a DGA gauge; downloads data), design_flow (design peak flow by MC-V3 area rule: rational or Linsley synthetic UH, with Verni-King/DGA-AC contrast), culvert (MC-V3 3.703 headwater by inlet/outlet control, outlet velocity and MC checks), bridge (1D profile with pressure/weir flow, freeboard 1,0/0,30 m, scour at piers, abutments and general, MC-V3 3.707.4), report (memoria hidráulica DOCX from the adopted runs, no recalculation; checks the chain and marks a draft if it is broken).",
    inputSchema: {
      type: "object",
      properties: { op: { type: "string", description: "Op name, see hydro_capabilities" }, case: { type: "string" }, store: storeProps.store },
      required: ["op", "case"],
    },
    call: async (a) => {
      const { exitCode, ...out } = await run(a.op, abs(a.case), { store: a.store ? abs(a.store) : undefined });
      return out;
    },
  },
  {
    name: "hydro_list_runs",
    description: "List recorded runs (newest first) for a case's store or an explicit store.",
    inputSchema: { type: "object", properties: storeProps },
    call: (a) => runs(storeArg(a)),
  },
  {
    name: "hydro_show_run",
    description: "Show one recorded run: manifest, result, and whether its hashes still match the files.",
    inputSchema: { type: "object", properties: { runId: { type: "string" }, ...storeProps }, required: ["runId"] },
    call: (a) => show(storeArg(a), a.runId),
  },
  {
    name: "hydro_query",
    description: "Read ONE cited value (by id) from a recorded run without re-running.",
    inputSchema: { type: "object", properties: { runId: { type: "string" }, valueId: { type: "string" }, ...storeProps }, required: ["runId", "valueId"] },
    call: (a) => query(storeArg(a), a.runId, a.valueId),
  },
];

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });

async function handle(msg) {
  const { id, method, params = {} } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "nxh", version: ENGINE.version },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ call, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return fail(id, -32602, `unknown tool: ${params.name}`);
      try {
        const out = await tool.call(params.arguments ?? {});
        return reply(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: out?.ok === false });
      } catch (e) {
        return reply(id, { content: [{ type: "text", text: `tool failed: ${e?.message ?? e}` }], isError: true });
      }
    }
    default:
      if (isRequest) return fail(id, -32601, `method not found: ${method}`);
      return undefined; // notifications (initialized, cancelled, …) need no answer
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, "parse error"); }
  handle(msg).catch((e) => fail(msg?.id ?? null, -32603, e?.message ?? String(e)));
});
