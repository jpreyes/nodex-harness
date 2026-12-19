# HIDRO-CONTRACT

**Versión del contrato: 0.20.1** · motor `nxh` (nodex-harness)

Este documento es la autoridad sobre la frontera del motor hidráulico. Todo cliente (la CLI, el servidor MCP y, más adelante, el puente de opennodex en `packages/hydro`) habla con el motor solo a través de lo que está aquí. Lo que no está aquí es interno y puede cambiar sin aviso.

## 0. Versionado

- El contrato sigue semver. Cada manifiesto de corrida lleva `contractVersion`.
- **Mayor:** cambia un campo existente o su significado. **Menor:** agrega una op, un campo opcional o un valor. **Parche:** solo aclaraciones.
- Mientras la versión mayor sea 0, una menor también puede romper compatibilidad, y lo dice en el registro de cambios (§8).

## 1. Invocación

```
nxh run <op> <caso.hidro.json> [--store <dir>] --json
```

- La salida estándar es **un solo objeto JSON** (§5). Los mensajes de diagnóstico van por la salida de error.
- **Códigos de salida:**
  - `0`: la corrida terminó con `status: "ok"`.
  - `1`: la op falló. **La corrida queda registrada** con `status: "failed"` y el error.
  - `2`: uso incorrecto o caso inválido. No se registra corrida.
- **Almacén de corridas:** por defecto `<carpeta del caso>/.nxh/runs/`. Con `--store` se elige otra carpeta.
- **Otras órdenes del contrato:**
  - `nxh capabilities --json`: lista de ops, versión del contrato y estado de los externos.
  - `nxh validate <caso> --json`: valida el caso sin correr nada.
  - `nxh runs list [--store <dir> | --case <caso> [--all]] --json` y `nxh runs show <runId> --json`. Los casos de una misma carpeta comparten el almacén (`.nxh/runs`): cada corrida trae `case`, el nombre del archivo del caso con que se hizo (el `source` de su manifiesto, §3). Con `--case` lista solo las corridas de ese caso y responde `otherCases`, cuántas quedaron fuera (`--all` las incluye); con `--store`, todas. Una corrida cuyo caso ya no está en la carpeta (se renombró o se borró) pertenece a todos los casos de ella.
  - `nxh export hecras <caso.hidro.json> [--out <carpeta>] --json`: corre la op `export_hecras` (§4.14) y, con `--out`, copia el proyecto (.prj, .g01, .f01, .p01) a esa carpeta. Responde la corrida más `folder`, `project` y `files` (rutas absolutas).
  - `nxh flood <runId> [--store <dir> | --case <caso>] [--out <archivo.geojson>] --json`: la mancha de inundación de una corrida `bridge` sobre el mapa (§4.13). Solo lee; con `--out` la escribe como GeoJSON. No es una corrida.
  - `nxh query <runId> <valueId> --json`: lee un valor de una corrida guardada sin volver a correr.
  - `nxh import hecras <geometría.gNN> [--flow <flujo.fNN>] [--bridge <RS>] [--profile <perfil>] [--river <río>] [--reach <tramo>] [--results <modelo.RASexport.sdf>] [--out <caso.hidro.json>] --json`: arma `inputs.bridge` desde un modelo HEC-RAS en texto (§4.8). Con `--out` escribe el caso; si ya existe, reemplaza solo `inputs.bridge` y conserva el resto (y el lecho, los estribos y la forma de las pilas que el ingeniero haya completado). Sin `--out` entrega el caso. No es una corrida: no registra nada. Responde `notes` (lo que el modelo tiene y el caso no representa) y `todo` (lo que falta completar). Código 2 si un archivo falta o el puente no está en el modelo. Con `--to-reach [--crs <EPSG o "UTM 19S">]` las secciones van a `inputs.reach` (§4.11) y el puente las lee (`inputs.bridge.fromReach`): sobre las líneas de corte GIS del modelo, o sobre el eje ya dibujado en el caso, por su estación.
  - `nxh reach apply <runId> --case <caso.hidro.json> --json`: escribe en `inputs.reach.sections` los puntos de una corrida `profiles` (§4.11) íntegra, con la corrida como procedencia. No es una corrida.
  - `nxh adopt <op> <runId> --case <caso.hidro.json> --justification "<texto>" [--dry-run] --json`: escribe `adopted.<op> = { runId, justification }` (ops `watershed`, `streamflow`, `design_flow`, `culvert`, `bridge`, `terrain`). La corrida debe estar en el almacén del caso, ser de esa op, haber terminado bien y estar íntegra; para `bridge` o `culvert`, coincidir con `structure.type`. La justificación es obligatoria (hasta 4000 caracteres). Con `--dry-run` no escribe y responde `text`, el caso que escribiría, para que un cliente (opennodex) muestre el cambio antes de que el ingeniero lo acepte. Responde `adopted` y `previous`; si la corrida se hizo con otro caso de la carpeta, la adopta igual y lo dice (`fromCase` y `warnings`). No es una corrida; código 2 si algo no calza.
  - `nxh case new <caso.hidro.json> --name <nombre> --type <tipo> [--road primary|collector] [--lon <°> --lat <°> [--label <texto>]] --json`: crea un caso mínimo válido; nunca sobrescribe.
  - `nxh case set <caso.hidro.json> <campo> (--value '<json>' | --file <json> | --unset) [--dry-run] --json`: fija o elimina un campo del caso por su ruta con puntos (`name`, `structure.*`, `site`, `inputs.<op>` y lo que cuelga de ellos, p. ej. `inputs.culvert.D_m`); crea los objetos intermedios. El caso resultante debe ser válido (§2); las entradas de cada op se revisan al correrla. No toca `contract` ni `adopted` (eso es `nxh adopt`). Con `--dry-run` no escribe y responde `text`, como `adopt`. Responde `value` (o `unset`), `previous` y `changed`. No es una corrida; código 2 si algo no calza.
  - `nxh case status <caso.hidro.json> --json`: la cadena adoptada como la ve `report` (misma regla de insumos, `DEPENDS` de `report.js`). Por etapa: los campos del caso que lee (`inputs`, p. ej. `["inputs.return_period", "inputs.culvert"]`), la corrida, su estado (`ok`, `verify`, `stale`, `broken`, `available`, `pending`, `optional`), los valores clave, las alertas y los problemas de cadena (`chain_mismatch`, `chain_incomplete`, `stale_run`); además, las ops auxiliares con su última corrida y la última memoria (si es borrador y la ruta del DOCX). La «última corrida» de cada etapa (`latest`), `runCount` y la memoria son las del caso, no las de otro caso de la misma carpeta (`otherCases` dice cuántas hay); una corrida adoptada que se hizo con otro caso queda dicha en `issues`. Solo lee.
  - `nxh streams <caso> [--run <runId> | --all] [--force] --json`: la red D8 de corridas `watershed` anteriores a `streams.geojson`, para la ventana del DEM de la corrida (§4.1, «Red de corridas anteriores»). No es una corrida.

  - `nxh map <caso.hidro.json> [--port <n>] [--no-open]` (`--port 0` elige un puerto libre; la primera línea de la salida estándar es `nxh map: <url>`): visor local de las corridas `watershed` del caso (§4.1): la red D8 del DEM (`streams.geojson`), la cuenca, el cauce principal, el punto, los candidatos y el exutorio sobre imagen satelital (Esri World Imagery) u OpenStreetMap. Es un servidor http sin dependencias que escucha solo en `127.0.0.1` (puerto 8765 por defecto) y rechaza las peticiones cuyo `Host` no sea `127.0.0.1` o `localhost`. El ingeniero hace clic sobre una línea de flujo del DEM, fija ahí el exutorio (escribe `inputs.watershed.outlet` con la ventana de la red y corre `watershed`; si la corrida falla, el caso vuelve a como estaba) y adopta una corrida con su justificación (`adopted.watershed`). El visor se ordena como HEC-RAS (0.18.0): **Geometría** (eje y tramo, sección transversal con su tabla estación–cota, puente o alcantarilla), **Caudales** (perfiles de caudal y condición de borde), **Plan** (calcular y adoptar) y **Resultados** (tabla resumen por sección, detalle de la sección, avisos, perfil y mancha). En ellas (§4.11) el ingeniero dibuja el eje del tramo y sus secciones, les da geometría (DEM, levantamiento, KML/KMZ/shapefile, modelo HEC-RAS o a mano), llena el puente o la alcantarilla, corre la op y adopta la corrida (`adopted.bridge`, `adopted.culvert`). No escribe nada fuera del caso y de su carpeta `.nxh` (corridas y archivos subidos en `.nxh/inputs/`). API (JSON, solo desde la misma página; cada una valida su entrada y, si dispara una corrida que falla, deja el caso como estaba): `GET /api/state[?run=<runId>]`, `POST /api/outlet { lon, lat, window_km, window_center }`, `POST /api/adopt { runId, justification }` (corridas `watershed`, `bridge` o `culvert`; la obra debe ser del tipo del caso), `GET /api/reach`, `GET /api/run?id=<runId>`, `POST /api/reach { axis, sections, n? }`, `POST /api/upload { files: [{ name, base64 }], crs? }`, `POST /api/gis/apply { file, layer, features?, use: axis | sections | outlet | boundary, crs?, reverse?, run?, snap_m? }`, `POST /api/profiles { source, sections?, dem?, step_m?, survey? }`, `POST /api/hecras { file, flow?, crs?, bridge?, profile? }`, `POST /api/structure { kind: bridge | culvert, data }`, `POST /api/run { op: bridge | culvert }`.

**Avance (`--progress`):** con `nxh run … --progress` la salida de error lleva una línea JSON por paso, `{"progress": {"op", "stage", "message", "t_s", …}}`: `start` y `end` (con `ok`) de toda op, y los pasos largos (`dem` descarga y reproyección de GLO-30, `window` cada ventana con `window_km`, `routing`, `basin`, `network`, `cad`, `surface`, `base`, `fuse`, `data` descargas DGA/CR2). Es solo informativo: no entra al resultado ni al manifiesto, y las demás líneas de la salida de error siguen siendo diagnósticos. La salida estándar no cambia.

El servidor MCP (`mcp/server.js`) expone las mismas órdenes como tools. No agrega lógica propia: `hydro_capabilities`, `hydro_validate_case`, `hydro_run`, `hydro_list_runs` (con `case`, las corridas de ese caso; `all: true` agrega las de los otros), `hydro_show_run`, `hydro_query` y `hydro_flood_extent` (§4.13; sin coordenadas salvo `coords: true`) (el motor), y `hydro_case_status`, `hydro_adopt` (con `dry_run`), `hydro_streams`, `hydro_export_hecras` (§4.14), `hydro_import_hecras`, `hydro_reach_apply` y `hydro_case_set` (las órdenes de la CLI del mismo nombre). Solo `hydro_adopt`, `hydro_reach_apply`, `hydro_case_set` e `hydro_import_hecras` con `out` escriben el caso; sus instrucciones piden hacerlo solo con el acuerdo del ingeniero. `nxh case new` y `nxh map` quedan solo en la CLI.

## 2. El caso (`*.hidro.json`)

El caso es la **fuente de verdad**. Es texto y se cambia con diffs que el ingeniero ve. El motor nunca lo modifica. Solo estas órdenes de la CLI (y sus tools MCP, §1) lo escriben, y por una acción explícita del ingeniero: `nxh case new` (crea uno), `nxh case set`, `nxh adopt`, `nxh import hecras --out` y `nxh reach apply` (§1), y `nxh map` (al fijar el exutorio, editar el tramo o la estructura, construir la superficie de un plano CAD, cortar secciones o adoptar una corrida).

```json
{
  "contract": "hidro/0.1",
  "name": "Canal de prueba",
  "structure": { "type": "channel", "roadCategory": "collector" },
  "site": { "lon": -72.6, "lat": -38.7, "label": "km 12,4" },
  "inputs": { "<op>": { } },
  "adopted": { }
}
```

| Campo | Obligatorio | Significado |
|---|---|---|
| `contract` | sí | `hidro/<mayor>.<menor>`. El motor acepta la misma versión mayor y una menor igual o anterior a la suya |
| `name` | sí | Nombre de la obra |
| `structure.type` | sí | `culvert` · `bridge` · `bank_protection` · `road_drainage` · `channel` |
| `structure.roadCategory` | no | `primary` (autopistas, autorrutas y primarios) · `collector` (colectores, locales y de desarrollo). Define T según la Tabla 3.702.2.B |
| `site` | no | Punto WGS84 (`lon`, `lat`) y una etiqueta. Lo exigen las ops que dependen del lugar |
| `inputs.<op>` | según la op | Entradas propias de cada op (§4) |
| `adopted` | no | Decisiones que el ingeniero adoptó (T, método, Q de diseño), **cada una con `justification`**. El agente puede proponerlas, pero solo el ingeniero las escribe aquí |

## 3. Manifiesto de corrida (`run_manifest.json`)

Cada corrida es una carpeta `<store>/<runId>/` con `run_manifest.json`, `case.snapshot.json` (los bytes exactos del caso) y `result.json`. Una op puede dejar además **archivos de resultado** (por ejemplo `basin.geojson`); cada uno queda en `outputs` con su rol y su hash.

```json
{
  "runId": "20261201T153000-a1b2c3",
  "contract": "hidro",
  "contractVersion": "0.20.1",
  "engine": { "name": "nxh", "version": "0.1.0" },
  "op": "normal_depth",
  "status": "ok",
  "startedAt": "2026-12-01T15:30:00.000Z",
  "finishedAt": "2026-12-01T15:30:00.020Z",
  "inputs":  [{ "role": "case", "file": "case.snapshot.json", "sha256": "…", "source": "/ruta/al/canal.hidro.json" }],
  "outputs": [{ "role": "result", "file": "result.json", "sha256": "…" }],
  "externals": { "koiFlow": { "commit": "929fd7b…", "pinned": "929fd7b…", "matchesPin": true } },
  // las ops que usan Python agregan "python": { "version", "packages" }
  "error": null
}
```

- `runId` = fecha y hora UTC (`YYYYMMDDTHHMMSS`) + 6 caracteres hexadecimales. Es el mismo formato de opennodex.
- Los hashes son SHA-256 de los bytes guardados. Con ellos se comprueba que un número citado viene de esa entrada exacta.

## 4. Ops

| Op | Desde | Entradas (`inputs.<op>`) | Qué entrega |
|---|---|---|---|
| `normal_depth` | 0.1.0 | `section`: `[{s, z}]` en m, ordenada por `s`; `Q` (m³/s); `n` (Manning); `slope` (m/m) | Nivel y profundidad normal, área, perímetro mojado, ancho superficial, radio hidráulico, velocidad, Froude y régimen. Flujo uniforme, sección única |
| `watershed` | 0.2.0 | Ver §4.1 | Cuenca aportante en un punto: polígono, cauce principal y morfometría sobre el raster, con los cauces candidatos del snap, la red D8 del DEM y las alertas de calidad |
| `return_period` | 0.3.0 | Ver §4.2 | Períodos de retorno de diseño y de verificación según la Tabla 3.702.2.B, con la vida útil, el riesgo de falla y la revancha |
| `rainfall` | 0.3.0 | Ver §4.3 | Lluvia de diseño y curva IDF para los T de la obra: P24, P de 1 h y la tabla de intensidades de 5 min a 24 h |
| `stations` | 0.4.0 | Ver §4.4 | Estaciones pluviométricas y fluviométricas DGA más cercanas al sitio, con distancia, período y años de registro |
| `streamflow` | 0.4.0 | Ver §4.5 | Caudales máximos medios diarios de una estación fluviométrica DGA: serie por año hidrológico y análisis de frecuencia |
| `design_flow` | 0.5.0 | Ver §4.6 | Caudal de diseño con el método que el MC-V3 asigna según el área (Racional o hidrograma unitario sintético), o el registro de una estación fluviométrica cuando la hay, con Tc por las cuatro fórmulas y los métodos DGA como contraste |
| `culvert` | 0.6.0 | Ver §4.7 | Alcantarilla: carga a la entrada por control de entrada y de salida, velocidad de salida y verificaciones del MC-V3 para los caudales de diseño y verificación |
| `bridge` | 0.7.0 | Ver §4.8 | Puente: eje hidráulico 1D con presión y vertedero, revancha de diseño y verificación, y socavación general, en pilas y en estribos con el mismo T |
| `terrain` | 0.14.0 | Ver §4.12 | Superficie del cauce desde un plano CAD (DWG o DXF): TIN o curvas y puntos (koi-flow), con el CRS y datum elegidos y el ajuste manual dx, dy, dz, fusionada con GLO-30, el DEM del proyecto o un levantamiento en las planicies; GeoTIFF en la corrida |
| `profiles` | 0.13.0 | Ver §4.11 | Perfiles del terreno en las secciones del tramo dibujado: cortados del DEM (GLO-30 o del proyecto), de un levantamiento (CSV, XLSX, KML/KMZ, shapefile) o de la superficie de una corrida `terrain` (0.14.0), con su procedencia |
| `export_hecras` | 0.19.0 | Ver §4.14 | El puente y su tramo como proyecto HEC-RAS de flujo permanente en texto, con todos los perfiles de caudal; no calcula |
| `export_koi` | 0.11.0 | Ver §4.10 | El caso como proyecto koi-flow (.koi), para ver la cuenca y los resultados en la app koi-flow |
| `report` | 0.8.0 | Ver §4.9 | Memoria hidráulica DOCX: transcribe las corridas adoptadas sin recalcular, con método, fuente, insumos, supuestos y `runId` de cada valor |

### 4.1 `watershed`

```json
"watershed": {
  "outlet": { "lon": -71.0731, "lat": -31.9501 },
  "snap":   { "radius_m": 60, "minArea_km2": 0.01, "pick": "largest" },
  "dem":    { "source": "glo30" },
  "window": { "initial_km": 6, "max_km": 100 },
  "boundary": "cuenca-dibujada.geojson"
}
```

| Campo | Por defecto | Significado |
|---|---|---|
| `outlet` | `site` del caso | Punto donde va la obra (WGS84). Con `window_km` es un **exutorio fijado** sobre la red del DEM (abajo) |
| `outlet.window_km`, `outlet.window_center` | — / `site` | Exutorio fijado: lado (km) y centro (WGS84) de la ventana de ruteo de la red en que el ingeniero eligió el punto; son `network.window_km` y `network.window_center` de esa corrida |
| `snap.radius_m` | 60 | Radio de búsqueda del cauce. Con `0` se usa la celda del punto, sin snap |
| `snap.minArea_km2` | 0,01 | Área aportante mínima para considerar una celda como cauce |
| `snap.pick` | `"largest"` | `"largest"`: el cauce de mayor área dentro del radio. `"nearest"`: el cauce más cercano al punto. Un número: el índice de `outlet.candidates` de una corrida anterior |
| `dem` | `{ "source": "glo30" }` | `glo30`: Copernicus DEM GLO-30, reproyectado a UTM con celda de 30 m. `{ "path": "...", "resolution_m": 5 }`: DEM del proyecto (GeoTIFF, ruta relativa al caso). Si está en coordenadas geográficas se reproyecta a UTM con `resolution_m` |
| `window` | 6 km / 100 km | Lado inicial y máximo de la ventana de ruteo, centrada en el punto. Si la cuenca toca el borde, la ventana se duplica hasta el máximo |
| `boundary` | — | GeoJSON (WGS84) con una cuenca dibujada o levantada. Si se da, **no se delinea**: la morfometría se calcula sobre ese polígono, y la cuenca del DEM en el mismo punto queda solo como contraste |
| `burn` | — | Quemado opcional del DEM antes del relleno y del D8: `{ lines?: GeoJSON (LineString/MultiLineString, WGS84), from?: "reach" (eje de inputs.reach), path?: KML/KMZ/shapefile/GeoJSON relativo al caso, layer?, crs?, depth_m? (5 m), width_cells? (impar, 1) }`. Las celdas que toca cada línea (ensanchadas (width_cells−1)/2 a cada lado) bajan `depth_m` |
| `breach` | — | Roturas de terraplén (alcantarillas, puentes): `[{ lon, lat, radius_m? (60 m) } \| { line: [[lon, lat], …] }]`. Punto: las celdas a `radius_m` o menos bajan a la cota mínima entre ellas. Línea (de un pie del terraplén al otro): sus celdas bajan a la rasante recta entre las cotas del DEM en sus extremos |

**Método.** El DEM se reproyecta a UTM (huso según la longitud del punto). Se rellenan pozos y depresiones, se resuelven las zonas planas y se calcula la dirección de flujo D8 y la acumulación (pysheds). La cuenca son las celdas que drenan a la celda del exutorio.

**Red del DEM.** Cada corrida entrega la red D8 de la ventana de ruteo final en `streams.geojson`: las celdas con área aportante igual o mayor que un umbral, unidas por sus centros desde cada cabecera o confluencia hasta la confluencia siguiente (que queda como último vértice) o hasta donde el cauce sale de la zona dibujada. La zona es el rectángulo de la cuenca (en modo `boundary`, la cuenca del DEM y el polígono) más un margen de 1 km o del 15 % de su extensión, y al menos 2,5 km alrededor del punto y del exutorio, dentro de la ventana. El umbral parte en 0,02 km² y se duplica hasta que la red tiene 20.000 celdas o menos. Como la red depende de la ventana (el relleno de depresiones cambia con ella, `window_unstable`), el resultado registra la ventana con que se dibujó.

**Exutorio fijado.** Los cauces del DEM no siempre calzan con el río real, y el exutorio de la cuenca debe estar sobre una línea de flujo del DEM. Con `outlet: { lon, lat, window_km, window_center }` el ingeniero fija el exutorio en un vértice de `streams.geojson` (en `nxh map`, con un clic): no hay snap (radio 0) y el ruteo usa exactamente esa ventana (mismo centro, lado y huso UTM, sin ampliarla), así que el DEM, el relleno y la red D8 son los mismos que vio. La corrida comprueba que el punto cae en una celda de cauce de esa ventana (área aportante de al menos `snap.minArea_km2`, 0,01 km² por defecto; los vértices de la red la cumplen) y si no falla con un error de entrada. Si la cuenca del punto fijado toca el borde de la ventana, también falla: hay que correr la cuenca sin fijar el exutorio con una ventana mayor (`window.initial_km`) y fijar el punto sobre esa red. Es la decisión explícita del ingeniero, así que no levanta `snap_ambiguous`; `window_unstable` no aplica porque la ventana no se amplía. `site` sigue siendo la ubicación y la etiqueta de la obra. En modo `boundary` la ventana la fija el polígono y `window_km` se ignora. Un exutorio o una cuenca importados de un archivo GIS (§4.11) llevan su procedencia: `outlet.from { file, sha256, layer, feature, crs, point, to_stream_m }` (el punto del archivo se lleva al vértice de la red más cercano, a lo más `snap_m`, 60 m por defecto) y `boundaryFrom { file, sha256, layer, feature, crs }` junto a `boundary` (un GeoJSON escrito en `.nxh/inputs/`).

**Quemado y rotura.** GLO-30 es un modelo de superficie y en valles planos y en terraplenes de camino desvía el río. El ingeniero puede quemar la línea del río (`burn`) o romper el terraplén (`breach`). Es explícito y opcional; sin ellos nada cambia. Solo cambia el ruteo (red, cuenca y cauce): cotas, pendientes e hipsometría son del DEM original, y el perfil del cauce es el DEM original a lo largo del recorrido, con mínimo acumulado desde la cabecera. La corrida levanta `dem_burned` (calidad `verify`), registra `result.conditioning { burn { depth_m, width_cells, lines, length_m, cells, sources }, breach [{ kind, cells, z_m | z_from_m, z_to_m, max_lowering_m, … }], cells_changed, sha256 }` (el SHA-256 del DEM condicionado; `dem.sha256` sigue siendo el del original) y entrega `burn.geojson` (rol `burn`: las líneas y roturas tal como se dieron). Un exutorio fijado sobre la red de una corrida quemada se rutea con el mismo condicionamiento, que sigue en el caso. En `nxh map`, el panel «Condicionar el DEM» dibuja o importa la línea, marca roturas y recalcula (`POST /api/burn { burn?, breach? }`, `null` los quita).

**Red de corridas anteriores.** Las corridas sin `streams.geojson` (contrato < 0.12.0) no se reescriben. `nxh streams` o el visor (`POST /api/streams { runId, force? }`) calculan la red para la ventana del DEM de la corrida (comprobada por su SHA-256) y con el mismo condicionamiento, y la guardan en `.nxh/derived/streams/<runId>.geojson` con `derived { from_run, computed_at, dem { sha256, run_sha256, same_as_run }, outlet_area_km2, run_area_km2, pinnable }`. No es parte de la corrida ni de sus hashes. `network.window_km` y `window_center` reproducen exactamente la ventana, y fijar el exutorio sobre esa red crea una corrida nueva.

**Snap.** Se buscan las celdas de cauce dentro del radio y se agrupan por cauce: dos celdas son del mismo cauce si una drena a la otra dentro del radio sin una confluencia que más que duplique el área. Cada grupo es un candidato, ordenado de mayor a menor área; su exutorio es la celda de ese cauce más cercana al punto. Si el cauce elegido no es el más cercano al punto y el caso no fija `pick` con un número ni usa `radius_m: 0`, la cuenca queda **por verificar**: es el caso de un clic sobre un estero que salta al río (un mismo clic puede dar 1 km² o 100 km²).

**Valores** (`values[].id`): `area` (km², conteo de celdas; en modo `boundary`, área del polígono), `perimeter` (km, contorno simplificado con tolerancia de una celda), `compactness` (Kc de Gravelius), `z_outlet`, `z_min`, `z_max`, `z_mean` (m), `slope_mean` (m/m, promedio de la pendiente por celda), `depression_share` (fracción de la cuenca en depresiones rellenadas), `channel_length` (km, recorrido de flujo más largo hasta la divisoria), `channel_drop` (m), `channel_slope` (m/m, desnivel / longitud), `channel_slope_ts` (m/m, Taylor–Schwarz en 10 tramos sobre el perfil sin los tramos a cota constante de 300 m o más: el DEM aplana embalses, tranques y lagos, y el relleno deja planas las depresiones; un tramo plano entero hace colapsar la fórmula), `channel_flat_length` (km) y `channel_slope_ts_all` (m/m, con los tramos planos, como referencia) cuando hay tramos planos, `centroid_channel_length` (km, distancia por el cauce desde el exutorio hasta el punto más cercano al centroide), `hypsometric_integral` ((cota media − mínima) / (máxima − mínima), DEM sin condicionar), `outlet_lon`, `outlet_lat`, `snap_distance` (m), `centroid_lon`, `centroid_lat`.

**Además del contrato de §5,** `result` lleva:
- `quality`: `"ok"` o `"verify"`. Con `"verify"`, la cuenca no debe alimentar el caudal de diseño sin que el ingeniero la confirme en `adopted`.
- `flags`: `[{ code, message }]`. Códigos: `dem_burned`, `snap_ambiguous`, `small_basin_dem` (menos de 2 km² con un DEM de 25 m o más), `tiny_basin` (menos de 0,1 km²), `flat_divide` (pendiente media bajo 3 % o más del 5 % de la cuenca en depresiones rellenadas), `nodata_in_basin`, `channel_flat_reach` (los tramos a cota constante suman el 10 % o más del cauce principal: probable embalse, tranque o lago, que además lamina la crecida), `boundary_mismatch` (modo `boundary`: IoU bajo 0,7 o diferencia de área sobre 15 % contra la cuenca del DEM), `window_unstable` (la cuenca en el punto quedó bajo el 95 % de la que, cortada por el borde, dio la ventana anterior: al ampliar la ventana el relleno de depresiones cambió el ruteo y el cauce ya no pasa por el punto; pasa con DEM de superficie en terreno plano, con bosque o terraplenes).
- `outlet`: el punto pedido, el exutorio adoptado, `pick` (`"pinned"` con exutorio fijado), `pinned` y `candidates` (`index`, `lon`, `lat`, `area_km2`, `distance_m`).
- `network`: la red de `streams.geojson`: `threshold_km2` (umbral usado), `cells` (celdas de cauce), `segments`, `vertices`, `window_km` y `window_center` (la ventana de ruteo; con ellos se fija el exutorio), `window_from` (`outlet`, `pin` o `boundary`), `cell_m`, `crs`, `bbox` (zona dibujada, WGS84), `start_km2` y `max_vertices`.
- `hypsometry`: curva hipsométrica en 51 cotas equiespaciadas de `z_min` a `z_max` (DEM sin condicionar), en columnas: `z_m`, `area_below_km2` (área de la cuenca bajo la cota; la última es `area`) y, para la parte de la cuenca bajo cada cota (la cuenca pluvial si la línea de nieves estuviera ahí), `channel_length_km` (recorrido de flujo D8 más largo que parte bajo la cota), `centroid_channel_length_km` (por ese cauce, hasta el punto más cercano a su centroide), `channel_drop_m` (desnivel de ese cauce sobre el DEM condicionado), `slope_mean` (m/m, por celda) y `z_mean_m`. En la última cota coinciden con los valores de la cuenca. La lee `design_flow` para el área pluvial y la morfometría de la cuenca pluvial (DGA 1995 §2.1–2.2, §4.6).
- `dem`: fuente, resolución, CRS, ventana, teselas, SHA-256 del raster usado, ampliaciones y atribución.
- `comparison` (modo `boundary`): área de la cuenca del DEM e IoU contra el polígono.
- `conditioning` (solo con `burn` o `breach`): lo quemado y roto (arriba).

**Archivos de resultado** (WGS84, cada uno con su hash en el manifiesto):
- `basin.geojson` (rol `basin`): la cuenca para presentar, el contorno exacto del raster, el cauce principal, el punto pedido, el exutorio y los candidatos.
- `streams.geojson` (rol `streams`): la red D8 como `LineString` por los centros de celda (coordenadas con 7 decimales), cada tramo con `area_km2` (área aportante en su última celda propia, aguas arriba de la confluencia), `areas` (área aportante en cada vértice, km²) y `to_confluence`; el miembro `network` de la colección repite `result.network`.
- `burn.geojson` (rol `burn`, solo con `burn` o `breach`).

**Fallas (código 1):** no hay cauce dentro del radio; el exutorio fijado no está sobre un cauce o queda fuera de su ventana; la cuenca del exutorio fijado toca el borde de su ventana; la cuenca toca el borde de la ventana máxima o del DEM del proyecto; no se pudo leer el DEM. Los umbrales de las alertas vienen del experimento de 26 cuencas (norte y sur de Chile); no son norma.

**Límite conocido:** una divisoria endorreica o plana que el DEM resuelve con pendiente (el altiplano en Coscaya: GLO-30, MERIT y koi-flow coinciden en ~168 km² y la cuenca oficial tiene 114 km²) no deja señal en el DEM y no levanta alerta. Solo se detecta contrastando con un área conocida (estación DGA o CAMELS-CL) o con cartografía.

### 4.2 `return_period`

Lee `structure.type` y `structure.roadCategory` del caso (`primary` = Carreteras: autopistas, autorrutas y primarios; `collector` = Caminos: colectores, locales y de desarrollo).

```json
"return_period": { "culvertClass": "small" }
```

- `culvertClass` (solo alcantarillas): `"large"` si la sección útil supera 1,75 m², el terraplén tiene 10 m o más, o es una estructura enterrada; `"small"` en los demás casos. Si falta, la op falla y lo pide: la clase cambia T.
- `channel` no está en la tabla: la op falla y pide fijar T directamente en `inputs.rainfall.T`.

**Valores:** `T_design`, `T_verification` (años; las defensas de riberas no tienen T de verificación), `life_years` (vida útil supuesta), `risk_design` y `risk_verification` (%, de la misma tabla) y, en puentes y defensas, `freeboard_design` (1,0 m) y `freeboard_verification` (0,30 m, solo puentes). Fuente: Tabla 3.702.2.B y sus notas (MC-V3 2019, p. 678–679).

### 4.3 `rainfall`

```json
"rainfall": {
  "T": [100, 150],
  "idfStation": "Quilaco",
  "p10d_mm": 95.0,
  "dgaStation": "04900002",
  "daily": "datos/pp-diaria.csv",
  "annualMax": { "1990": 81.2, "1991": 64.0 },
  "minCompleteness": 0.8,
  "distribution": "gumbel"
}
```

| Campo | Significado |
|---|---|
| `T` | Períodos de retorno (años). Si falta, se usan los de `return_period` para la estructura del caso |
| `idfStation` | Estación pluviográfica representativa de las 36 de la Tabla 3.702.402.A. La elige el ingeniero (3.702.402: zona próxima y de clima similar); el motor no la elige por distancia |
| `p10d_mm` | Lluvia diaria máxima de 10 años de una estación pluviométrica (mm) |
| `dgaStation` | Código BNA de una estación pluviométrica DGA (ver `stations`). El motor descarga su serie diaria (§7, Datos DGA) y sigue como con `daily` |
| `daily` | Serie diaria de una estación pluviométrica (CSV `fecha,valor` en mm; acepta `;` y coma decimal). Se calcula el máximo por **año hidrológico abril–marzo** y se descartan los años con completitud bajo `minCompleteness` (por defecto 0,8). Con los máximos válidos se hace el análisis de frecuencia y se obtiene P10D |
| `annualMax` | Máximos anuales ya calculados `{año: mm}`. La completitud no se puede verificar y la lluvia queda por verificar |
| `distribution` | Distribución para P10D: `normal`, `lognormal`, `pearson3`, `logpearson3`, `gumbel` o `gamma`. Si falta, se toma la de menor χ² entre las aceptadas (sugerencia, no adopción) |

**Método.**
- **Solo `idfStation` (pluviográfico, 3.702.402):** intensidades de la Tabla 3.702.402.A para T = 10, 25, 50 y 100. Entre 10 y 100 años se interpola la tabla en ln T. Fuera de ese rango se escala desde el extremo más cercano con CF(T)/CF(Tref) de la Tabla 3.702.403.B de la misma estación. Así la lluvia crece con T y empalma con la tabla.
- **Con `p10d_mm`, `dgaStation`, `daily` o `annualMax` (pluviométrico, 3.702.404):** P(t, T) = 1,1 · CD(t) · CF(T) · P10D (ec. 3.702.404.1), con CD y CF de `idfStation` (Tablas 3.702.403.A y B). Válida de 1 a 24 h.
- **Menos de 1 h:** Bell (ec. 3.702.405.1) desde P(1 h, T = 10). Válida de 5 a 120 min y de T = 2 a 100.
- Entre las duraciones de la tabla, la intensidad se interpola en escala log-log. CF se interpola en ln T. Fuera de la tabla (T > 200, o Bell con T > 100) se extrapola y se marca.

**Valores:** `p24_T<T>` y `p1h_T<T>` (mm) para cada T; en modo pluviométrico, además `p10d` (mm). `result.tables.idf` lleva la tabla de intensidades (mm/h) para 5, 10, 15, 20, 30, 40, 50 y 60 min y 2, 4, 6, 8, 10, 12, 14, 18 y 24 h. Con `daily` o `annualMax`, `result.frequency` lleva la serie usada, los años descartados, los cuantiles de cada distribución, su χ² y la distribución tomada.

**Alertas** (`flags`, quality `verify`): `T_outside_table`, `bell_outside_range`, `bell_table_mismatch` (Bell da más lluvia bajo 1 h que la tabla en 1 h: su factor de frecuencia difiere del de la estación), `short_record` (menos de 20 años válidos, 3.702.3), `completeness_unknown` (con `annualMax`), `distribution_suggested` (la distribución no está fijada en el caso).

**Fuente de las tablas:** `engine/data/mc-v3-2019.json`, extraído del PDF del MC-V3 2019 con `scripts/extract-mc-tables.py`. El Complemento N°1 (2020) no modifica 3.702. **La edición 2025 del Manual (vigente desde el 01-01-2026) no está verificada.**

### 4.4 `stations`

```json
"stations": { "variables": ["pr", "qflx"], "n": 8, "radius_km": 100 }
```

Lista las estaciones DGA más cercanas al `site` del caso, por variable (`pr` lluvia diaria, `qflx` caudal medio diario): código BNA, nombre, distancia (km), período, años de registro, altitud, cuenca y subcuenca. **No elige:** la estación que representa el sitio la decide el ingeniero. Valor citable: `nearest_<variable>_km`. Tablas en `result.tables.<variable>`.

### 4.5 `streamflow`

```json
"streamflow": { "station": "04810001", "T": [100, 150], "minCompleteness": 0.8, "distribution": "logpearson3" }
```

- Descarga la serie de caudal medio diario de la estación (§7), toma el máximo por año hidrológico abril–marzo, descarta los años con completitud bajo `minCompleteness` y ajusta las distribuciones de 3.702.302 (análisis de frecuencia de koi-flow).
- `T`: si falta, los de la Tabla 3.702.2.B para la estructura del caso.
- **Valores:** `n_years` y `qmd_T<T>` (m³/s, caudal **medio diario** máximo para cada T). No es el máximo instantáneo: el factor de conversión corresponde a `design_flow`.
- `result.station` (nombre, coordenadas, cuenca) y `result.frequency` (años, descartados, cuantiles de cada distribución, χ² y la procedencia de la serie).
- **Alertas:** `short_record`, `distribution_suggested`, `explorer_rounded` (días tomados del Explorador, que redondea a 0,1 m³/s), `sources_disagree` (CR2 y el Explorador coinciden en menos del 95 % de los días comunes), `long_extrapolation` (T mayor que el doble del registro).

### 4.6 `design_flow`

```json
"adopted": { "watershed": { "runId": "20261201T071102-da1e9a", "justification": "…" } },
"inputs": {
  "rainfall": { "idfStation": "Illapel", "dgaStation": "04900002" },
  "design_flow": {
    "tc": { "method": "giandotti" },
    "CN": "dga_envelope",
    "hydroZone": "I",
    "C10": 0.30,
    "dga": { "region": "IV-Choapa", "zone": "Kp" },
    "snowLine_m": 2100,
    "basin": { "A_km2": 129, "L_km": 17, "Lg_km": 7.6, "S": 0.10, "H_m": 1794, "Hm_m": 695, "lat": -31.98, "slope_mean": 0.42, "pluvialArea_km2": 110 },
    "gauges": {
      "stations": [
        { "runId": "20261201T080000-1a2b3c", "area_km2": 1510, "instantaneousFactor": "dga_ac" },
        { "name": "Río X en Y", "area_km2": 640, "lon": -71.2, "lat": -31.7, "quantiles": { "100": 310, "150": 360 }, "source": "estudio Z, Tabla 4" }
      ],
      "weighting": "distance", "role": "contrast", "homogeneity": "dócima de 3.702.801 aceptada para el grupo"
    }
  }
}
```

- **Cuenca:** de una corrida `watershed` adoptada en `adopted.watershed` (se lee del almacén y se comprueban sus hashes): área, longitud del cauce, longitud al centroide (Lg), pendiente media del cauce (S), H = cota máxima − mínima, Hm = cota media − exutorio, pendiente media de la cuenca, latitud del centroide y la curva hipsométrica. Si no hay corrida, `basin` a mano (queda `basin_manual`).
- **Área pluvial** (DGA 1995 §2.1–2.2): las crecidas pluviales las genera solo la parte de la cuenca bajo la línea de nieves de las tormentas.
  - Línea de nieves: `snowLine_m` del caso o la Tabla 2.1 de la DGA en la latitud del centroide, interpolada entre filas: Peña y Vidal (1993) de 27,5° a 34,5° S; Escobar y Vidal (1992) de 35° a 39° S, la más alta, que la nota ** de la tabla recomienda para crecidas pluviales; entre 34,5° y 35° se toma 1.980 m (`snow_line_block_boundary`). Fuera de 27,5°–39° S no hay línea (`snow_line_unknown`) y se usa el área total.
  - Con la curva hipsométrica de la corrida de cuenca (§4.1): área bajo la línea (koi-flow `areasAportantes`) y morfometría de la cuenca pluvial, interpolada entre las dos cotas que encierran la línea: L, Lg, S = desnivel / L, H = línea de nieves − cota mínima, Hm, pendiente media. Así lo pide la DGA (§2.1: los parámetros morfométricos de la cuenca pluvial).
  - Cuenca a mano: `basin.pluvialArea_km2`; L, Lg, S y H siguen siendo los de la cuenca total (`pluvial_morphometry_total`). Sin curva ni área pluvial, y con la línea bajo la cota máxima (o sin cota máxima: en la cuenca a mano, `basin.z_max_m`), se usa el área total (`pluvial_area_unknown`, conservador). Una corrida de cuenca anterior a esta versión no trae la curva: hay que volver a correrla.
  - **Área por método** (`result.pluvial.areaByMethod`): Racional del MC, el área aportante de la cuenca (3.702.5 dice «área aportante»; el MC estima crecidas de lluvia y no trata cuencas con nieve, 3.702.1); hidrogramas sintéticos Linsley y Gray, Verni-King, DGA-AC y racional de la DGA, el área pluvial (DGA §3.2.1, §3.2.2, §3.2.4, §3.1.1–3.1.3); transposición desde estaciones, áreas pluviales en ambas cuencas si se da la de la estación (`pluvialArea_km2`), si no áreas totales en ambas (`gauge_total_areas`, `regional_total_areas`). El selector del MC (25 y 4.500 km²) y `basin_too_large` usan el área de la cuenca; el alcance de los métodos de la DGA, el área pluvial.
  - Tc de los métodos de la DGA: California (§2.3) sobre la cuenca pluvial (`tc_dga`); con `huTc: "adopted"`, el Tc adoptado (el de la cuenca total). La racional del MC usa el Tc adoptado.
- **Lluvia:** la del caso (`inputs.rainfall`, igual que la op `rainfall`) y sus T.
- **Tc:** las cuatro fórmulas de la Tabla 3.702.501.A, cada una con mínimo de 10 min (3.702.501). La IDF llega a 24 h: con una tormenta más larga (el Tc adoptado, o el de California en los hidrogramas sintéticos y la racional de la DGA) esos métodos quedan fuera de alcance (`tc_beyond_idf`) y la op sigue; una estación fluviométrica puede gobernar igual. El ingeniero adopta una con `tc.method` o un valor con `tc.min`; si no, se usa la mediana y queda `tc_suggested`. **SCS:** la tabla declara L en km y S en m/m, pero con esas unidades la expresión da un Tc 25 veces menor que la fórmula SCS (1975). El coeficiente 258,7 = 100·3,2808^0,8 supone L en metros y S en %, y así se evalúa.
- **CN:** valor del caso, o la relación regional de la DGA (1995) por la latitud del centroide: `"dga_envelope"` (ec. 3.24, por defecto, la que recomienda la DGA en §3.2.4) o `"dga_mean"` (ec. 3.23), con tope 98. No existe al norte de 25° S (`cn_unavailable`: sin CN no se calculan el Tc del SCS ni el hidrograma sintético).
- **Selector por área** (MC-V3):
  - A < 25 km²: **Racional** (3.702.5), Q = C(T)·i(Tc, T)·A/3,6. `C10` de las Tablas 3.702.503.A/B lo da el ingeniero; C se amplifica por 1,1 / 1,2 / 1,25 para T = 25 / 50 / 100 (interpolado en ln T; fuera de 10–100 años queda `C_outside_table`).
  - 25 ≤ A ≤ 4.500 km²: **hidrograma unitario sintético tipo Linsley** (3.702.7; DGA 1995 §3.2.1, ecs. 3.6–3.14 por zona, Tabla 3.43). Procedimiento de los ejemplos de la DGA (§3.2.5): tormenta de intensidad constante y duración Tc, P(Tc, T) de la IDF, lluvia efectiva por curva número (ecs. 3.25–3.26), N = Tc/tu bloques (tu = tp/5,5), corrección de tp si tR sale de tu ± 10 %, hidrograma corregido a volumen unitario y superposición de los N hidrogramas.
  - A > 4.500 km²: subdividir; ningún método gobierna (`basin_too_large`).
- **Alcance de cada método y de cada fórmula de Tc** (`engine/src/mc/scope.js`): fuera de su alcance no se usan; `result.scope` dice por qué.
  - Tc (Tabla 3.702.501.A, columna Observaciones): Normas Españolas sin restricción; California «cuencas de montaña» = pendiente media de la cuenca ≥ 10 % (montañoso o escarpado en la Tabla 3.702.503.B); Giandotti «cuencas pequeñas con pendiente» = menos de 25 km² (lo que el MC llama cuencas pequeñas en 3.702.5) y pendiente media ≥ 5 %; SCS «cuencas rurales» = salvo `landUse: "urban"`. La sugerencia es la mediana de las aplicables; adoptar una fuera de alcance queda marcado (`tc_out_of_scope`).
  - Racional (MC 3.702.5): menos de 25 km²; sobre eso no se calcula aunque haya `C10`.
  - Hidrogramas sintéticos Linsley y Gray (MC 3.702.7; DGA §3.2.1, §3.2.2 y §3.2.4): 10–4.500 km² de área pluvial (Linsley gobierna desde 25 km² de cuenca), regiones III a X, sin lagos ni obras de regulación que alteren la crecida. Si la cuenca adoptada tiene `channel_flat_reach` no se calcula (`hu_regulated`), salvo que el ingeniero declare `regulation: { significant: false, justification }`. La tormenta dura el Tc de California, la fórmula que adoptó la DGA para sus métodos (§2.3); `huTc: "adopted"` usa el Tc adoptado. T sobre 100 años queda como nota (`hu_beyond_dga_T`): la DGA validó sus métodos hasta 100 años (§1) y el MC no limita el T del hidrograma unitario.
  - Verni-King, DGA-AC y racional de la DGA (DGA §3.1.2, §3.1.1 y §3.1.3; MC 3.702.6): 20–10.000 km² de área pluvial, regiones III a IX y T hasta 100 años (la DGA dice «inferiores a 100» y sus tablas llegan a 100, que se acepta). Los T mayores quedan con `Q: null` y `outOfScope`. La racional de la DGA además solo en cuencas naturales (§3.1.3 b): con `landUse: "urban"` no se calcula.
  - Transposición regional (MC 3.702.8): el análisis regional exige una región homogénea (dócima de 3.702.801, Tabla 3.702.801.A). El motor no la verifica: queda `regional_homogeneity` hasta que el ingeniero la declare en `gauges.homogeneity`.
  - Las regiones se aplican por la latitud del centroide, con límites aproximados (III–IX: 25,3° a 39,6° S; III–X: 25,3° a 44,0° S).
- **Estación fluviométrica** (`gauge`, 3.702.3): si se da, **gobierna** (el análisis de frecuencia en el punto de interés es el método directo) y los demás pasan a contraste, salvo `gauge.role: "contrast"`.
  - Cuantiles de la estación: de una corrida `streamflow` adoptada en `adopted.streamflow` (máximos medios diarios), o `gauge.quantiles { T: m³/s }` con `gauge.source` (p. ej. cuantiles publicados de crecidas instantáneas; `gauge.daily: true` si son medios diarios).
  - Caudal medio diario → instantáneo: `gauge.instantaneousFactor` (Q instantáneo / Q medio diario) o `"dga_ac"`, el α de la zona homogénea de `dga.zone` (DGA 1995, Tabla 3.24). Sin factor no se calcula (`gauge_no_factor`).
  - Transposición: `gauge.atSite: true` si la estación está en el sitio; si no, `gauge.area_km2` y Q = Qc·(A/Ac)^0,88, exponente de la fórmula de Verni-King (DGA 1995 §3.1), con `gauge.P24ratio` opcional (×(P/Pc)^1,24). Con `gauge.pluvialArea_km2`, Q = Qc·(Ap/Apc)^0,88 (áreas pluviales).
  - `result.methods[gauge].values[T]`: `Q_gauge`, `f_inst`, `f_area`, `f_rain`, `Q`; `station` trae la estación, su área, años, el factor y la corrida.
- **Varias estaciones de cuencas similares** (`gauges`, «cuenca similar (regional)» de koi-flow, `transponerRegional`; MC 3.702.8): cada estación se pasa a caudal instantáneo y se transpone al sitio por (A/Ac)^0,88; el caudal regional es el promedio ponderado.
  - `gauges.stations` (dos o más): `runId` de una corrida `streamflow` del almacén del caso (máximos medios diarios; la estación y sus coordenadas salen de la corrida), o `quantiles { T: m³/s }` con `source` (`daily: true` si son medios diarios); además `area_km2`, `pluvialArea_km2` opcional, `instantaneousFactor` (número o `"dga_ac"`) y `lon`, `lat`. Una estación de caudales medios diarios sin factor queda fuera (`regional_no_factor`); con menos de dos no se calcula (`regional_too_few`).
  - `gauges.weighting`: `"distance"` (por defecto si hay coordenadas: 1/distancia al sitio, mínimo 1 km; el sitio es `site` o el exutorio de la cuenca adoptada), `"area"` (1/|ln(A/Ac)|) o `"equal"`.
  - `gauges.role`: `"contrast"` por defecto; `"governs"` si el ingeniero la adopta (los demás pasan a contraste). Si gobierna, `gauge` debe ir como contraste: dos métodos fluviométricos que gobiernan son un error del caso.
  - `gauges.homogeneity`: cómo comprobó el ingeniero la homogeneidad regional (3.702.801); sin ella queda `regional_homogeneity`.
  - `result.methods[regional]`: `stations` con peso, factor a instantáneo, factor de área, corrida o fuente y Q por T; `weighting`, `homogeneity`, `values[T].Q`.
- **Pendiente del hidrograma sintético:** Linsley y Gray usan la pendiente media de la cuenca, como la define la DGA (§2.1); sin ella, Linsley usa la del cauce y queda `linsley_channel_slope`.
- **Sin reducción areal de la lluvia:** el MC-V3 y la DGA (1995) no la prescriben, sus ejemplos usan lluvia puntual y los métodos DGA están calibrados con ella; aplicarla descontaría dos veces. Queda como supuesto declarado.
- **Contraste** (nunca gobiernan):
  - Verni-King modificada (`dga.region`) y DGA-AC (`dga.zone`) (3.702.6), con los coeficientes de la DGA (1995) que trae koi-flow, sobre el área pluvial. Usan lluvia diaria: CF(T)·P10D, o P24/1,1 si la IDF es pluviográfica (`daily_from_p24`). El factor C(T)/C(T=10) de Verni-King es el de la región en la Tabla 3.26 (el `coef_hidro.json` de koi-flow trae solo la columna de la III Región).
  - Racional de la DGA (`dga.region`; DGA §3.1.3, ec. 3.5): Q = C(T)·i·Ap/3,6, C(T=10) de la Tabla 3.27, C(T)/C(T=10) de la Tabla 3.26 de la región (interpolado en ln T), i de la IDF del caso con duración igual al Tc de la cuenca pluvial. Columna de la VIII Región: la tabla la imprime corrida dos filas (0,91 en T = 10); se usa la del ejemplo de Chillán (Tabla 3.41): 0,91 · 0,99 · 1,00 · 1,01 · 1,02 · 1,02 · 1,03.
  - Hidrograma unitario sintético tipo Gray (DGA §3.2.2, ecs. 3.15–3.22): tp y γ de L y la pendiente media de la cuenca pluvial (ecs. 3.17–3.18, S en m/m de la cuenca, como en los ejemplos: Manflas S = 0,49), forma gamma (ec. 3.19, la Tabla 3.44 la tabula hasta γ = 10) y Q = Q(t/tp)·Pe·A/(360·0,25·tp). Misma tormenta, Tc y CN que el tipo Linsley: N = Tc/tu bloques (tu = tp/5,5), desfasados tR = Tc/N y superpuestos; como en los ejemplos de la DGA, el hidrograma de tu se acepta para tR y tp no se corrige. La DGA recomienda calcular ambos hidrogramas y compararlos (§3.2.4). Sin solución si 0,34·(L/√S)^0,155 ≥ 1 (`gray_undefined`); sin pendiente media de la cuenca no se calcula (`gray_missing_slope`).
- **Valores:** `tc_<fórmula>` y `tc` (min), `tc_dga` (min, si la cuenca pluvial es menor que la total), `CN`, `snow_line` (m), `area_pluvial` (km²), `q_<método>_T<T>` para cada método calculado y `q_design_T<T>` (el que gobierna). `result.methods` lleva, por método, su rol (`governs` o `contrast`), rango, fuente, `area` (`total` o `pluvial`), `A_km2` y los valores intermedios por T (P(Tc), Pe, tp, tB, qp, N, C, i; en Gray tp/γ y γ). `result.governs` dice qué método gobierna y por qué. `result.pluvial`: línea de nieves con su método, área pluvial y total, fracción, cómo se obtuvo, morfometría de la cuenca pluvial y el área de cada método.
- **Alertas:** `tc_suggested`, `zone_from_latitude` (zona del hidrograma por la latitud, límites aproximados), `basin_manual`, `basin_unconfirmed`, `cn_unavailable`, `C_outside_table`, `hu_small_basin` (área pluvial bajo 80 km², fuera del rango de ajuste del hidrograma sintético), `storm_shorter_than_tu`, `outside_method_region`, `basin_too_large`, `dga_ac_extrapolated`, `daily_from_p24`, `no_governing_method`, `tc_beyond_idf`, `tc_out_of_scope`, `tc_none_in_scope`, `tc_scope_unchecked`, `hu_regulated`, `hu_beyond_dga_T`, `pluvial_area` (el área pluvial es menor que la total), `pluvial_area_unknown`, `pluvial_morphometry_total`, `snow_line_unknown`, `snow_line_block_boundary`, `no_pluvial_area` (la línea queda bajo la cuenca: no se calculan los métodos de lluvia), `gray_undefined`, `gray_missing_slope`, `gray_gamma_beyond_table`, `gauge_quantiles_given`, `gauge_no_factor`, `gauge_short_record` (menos de 20 años, 3.702.3), `gauge_area_ratio` (A/Ac fuera de 0,5–2), `gauge_area_mismatch`, `gauge_total_areas`, las de la corrida `streamflow` con prefijo `gauge_`, `regional_homogeneity`, `regional_no_factor`, `regional_too_few`, `regional_short_record`, `regional_area_ratio`, `regional_total_areas`, las de las corridas `streamflow` de las estaciones con prefijo `regional_`, y las de la lluvia.
- **El caudal de diseño lo adopta el ingeniero** en `adopted.design_flow`, con justificación. El resultado de esta op es la propuesta normada y sus contrastes.

**Validación:** la transposición de los cuantiles publicados de Río Camarones en Conanoxa (2.009 km², Log-Normal) a la cuenca del Sector 17 (951,3 km²) reproduce el caso dorado S17 de koi-flow en todos los T (2 a 200 años, error bajo 0,1 %; T = 100: 98,36 m³/s). El hidrograma sintético reproduce los ejemplos de la DGA (1995): Pocuro en el Sifón −2 % y Chillán en Esperanza +4 % en el caudal peak, con CN y Pe exactos. También reproduce los parámetros del informe S17 (tp, tB y qp con diferencias bajo 1 %). Verni-King y DGA-AC dan el Q10 de Manflas en Vertedero de la Tabla 3.32 (2,2 m³/s).
- **Gray:** la ec. 3.19 reproduce la Tabla 3.44 (±0,1) y la columna γ = 7,6 de la Tabla 3.46; tp/γ, tp y γ de los tres ejemplos (Manflas 46,7 / 355,2 min / 7,62 contra 46,7 / 355,6 / 7,6; Pocuro 39,9 / 239,7 / 6,01 contra 39,9 / 238,1 / 6,0; Chillán 50,1 / 440,2 / 8,80 contra 50,1 / 440,8 / 8,8). Caudal peak: Pocuro 158,2 m³/s contra 154,9 (+2,1 %), Chillán 651,7 contra 624,5 (+4,4 %; el ejemplo desfasa 1,3 h en vez de Tc/3 = 1,18 h y evalúa solo en los puntos de la tabla). Manflas da 2,81 contra 3,20 (−12 %): con 0,3 mm de lluvia efectiva su Tabla 3.46 no cuadra con sus propias ordenadas (en t = 5,9 h la suma de los cinco hidrogramas, con su tp y γ, da 1,73 m³/s y la tabla 2,83), igual que en el tipo Linsley.
- **Racional de la DGA:** reproduce las Tablas 3.31 (Manflas, III: Q10 = 2,2 y Q100 = 5,2 m³/s), 3.36 (Pocuro, V: 37,4 contra 37,2 y 95,9 contra 97,7, porque la tabla redondea C a 0,13) y 3.41 (Chillán, VIII: 373,2 contra 374,1 y 544,8 contra 543,3).
- **Línea de nieves:** la Tabla 2.1 interpolada da 2.611 m en Manflas (28°04'), 1.954 m en Pocuro (32°54') y 1.459 m en Chillán (36°47'); los ejemplos de la DGA usan la fila más cercana redondeada (2.600, 1.940 y 1.500 m).

### 4.7 `culvert`

```json
"adopted": { "design_flow": { "runId": "…", "justification": "…" } },
"inputs": {
  "return_period": { "culvertClass": "large" },
  "culvert": {
    "shape": "box", "code": 7, "D_m": 1.5, "B_m": 2.0, "barrels": 1,
    "length_m": 18, "slope": 0.02,
    "material": "concrete", "entrance": "box_wings_30_75_square",
    "stream": "natural", "sapAboveInvert_m": 2.6, "embankment_m": 4,
    "soil": "grava", "flowRegime": "intermittent",
    "tailwater": { "channel": { "section": [{ "s": 0, "z": 2 }, { "s": 0, "z": 0 }, { "s": 3, "z": 0 }, { "s": 3, "z": 2 }], "n": 0.035, "slope": 0.005 } },
    "Q": { "design": 6.0, "verification": 8.5 }
  }
}
```

| Campo | Significado |
|---|---|
| `shape`, `code` | `circular` o `box`, y el código de entrada de la Lámina 3.703.303.A (1–10), que fija el polinomio de control de entrada |
| `D_m`, `B_m`, `barrels` | Diámetro o altura interior, ancho del cajón y número de conductos idénticos |
| `material` o `n` | Rugosidad de Manning (Tabla 3.703.304.B) |
| `entrance` o `Ke` | Pérdida de entrada para control de salida (Tabla 3.703.304.A) |
| `stream` | `natural` (por defecto) o `canal`: cambia el He máximo |
| `sapAboveInvert_m` | Cota del borde exterior del SAP sobre el radier de entrada. He nunca supera SAP − 0,30 m |
| `soil`, `flowRegime` | Terreno a la salida y flujo `intermittent`/`permanent`, para la velocidad máxima de la Tabla 3.703.301.B |
| `tailwater` | `{ "depth_m" }`, o `{ "channel": { section, n, slope } }` (altura normal con el Manning de koi-flow). Sin dato: salida libre |
| `localRoad` | `true` en caminos locales o de desarrollo (diámetro mínimo 0,8 m, o 1 m si mide más de 10 m) |
| `embankment_m` | Altura de terraplén, para la clase de alcantarilla (terraplén ≥ 10 m cuenta como sección mayor) |
| `Q` | Caudales a mano, solo si no hay `adopted.design_flow` |
| `fromReach` | `{ station, tailwaterSection?, tailwaterSlope? }` (§4.11): la alcantarilla sobre el tramo. El radier de entrada es el fondo del tramo en `station` (interpolado entre las cotas mínimas de las secciones) y la salida, la altura normal en la sección `tailwaterSection` (sus puntos y el n del cauce; pendiente `tailwaterSlope` o la media del lecho), salvo que se dé `tailwater`. La op entrega además `cases[].invertIn_m`, `invertOut_m`, `hwElev`, `twElev`, el valor `hw_elev_<caso>` y `result.culvert.fromReach` |

- **Caudales:** de la corrida `design_flow` adoptada en `adopted.design_flow` (se comprueban sus hashes): `q_design_T<T>` para el T de diseño y de verificación que da la Tabla 3.702.2.B a la estructura y a `return_period.culvertClass`.
- **Hidráulica** (MC-V3 3.703.3, tomado de HDS-5):
  - **Control de entrada:** polinomios de la FHWA de la Tabla 3.703.303.A (ec. 3.703.303(1).1), con el término de pendiente −0,5·i, salvo la entrada biselada al talud (código 5), que lleva +0,7·i (HDS-5, Apéndice A). Valen para He/D entre 0,5 y 3 (`inlet_poly_outside_range`).
  - **Control de salida:** con el conducto lleno a la salida (TW ≥ D o hc ≥ D), ecs. 3.703.304(1).1 y 3.703.304(2).1 (H1 = TW, o D). Parcialmente lleno, balance de energía con el perfil del agua en el conducto (HDS-5 §3.2, el remanso que 3.703.304(2) pide bajo He = 0,75·D): parte de máx(TW, hc) en la salida, va a presión donde el conducto se llena y pasa por altura crítica donde la energía no alcanza; He = energía a la entrada + Ke·V²/2g. Si el método aproximado (h0 = máx(TW, (hc + D)/2)) da más y está en su rango (He ≥ 0,75·D), se usa ese. `cases[].outletMethod` dice cuál: `full`, `approx`, `profile` o `profile_critical_inlet`. En conductos de pendiente fuerte con salida libre, `profile_critical_inlet` es altura crítica a la entrada + Ke·V²/2g (convención de HY-8 y HEC-RAS); si gobierna, sale `outlet_critical_inlet`, porque HDS-5 lo llama control de entrada y el He queda del lado seguro.
  - He es el mayor de los dos; el control es el que lo da. La velocidad de salida usa la altura normal (control de entrada, o conducto de pendiente fuerte con salida libre) o el área a la salida (control de salida), según 3.703.301(4).
- **Verificaciones** (`result.checks`, cada una con valor, `cmp` (cómo debe compararse con el límite: `<=`, `>=` o `>`), límite y fuente):
  - `he_design` y `he_verification`: Tabla 3.703.301.A (cauce natural D o H + 0,3 m en diseño y + 0,6 m en verificación; canal D o H), con tope en SAP − 0,30 m.
  - `v_out`: Tabla 3.703.301.B. Si se excede, la salida requiere tratamiento especial (3.703.302).
  - `min_size`: 3.703.204(1).
  - `culvert_class`: que la clase usada para elegir T coincida con la sección útil (más o menos de 1,75 m²) o con un terraplén de 10 m o más.
- `result.compliant` es `true` solo si todas las verificaciones cumplen. `result.cases` trae, por caudal, He de cada control, el control que gobierna, hc, altura normal, TW y velocidades. `result.tables.performance` es la curva de descarga He–Q.
- **Valores:** `q_<caso>`, `he_<caso>`, `he_inlet_<caso>`, `he_outlet_<caso>`, `he_max_<caso>`, `v_out_<caso>`, `hc_<caso>` con `<caso>` = `design` o `verification`.
- **Alertas:** `flows_manual`, `no_verification_flow`, `tailwater_free`, `sap_unknown`, `soil_unknown`, `canal_verification_limit`, `span_over_6m` (luz mayor que 6 m: revancha como puentes), `inlet_poly_outside_range`, `outlet_critical_inlet`.

**Validación:** el polinomio se comprueba a mano. El control de entrada coincide dentro de 2 % con la otra formulación de la FHWA (ecuaciones de nomograma de HDS-5, Apéndice A) en tubos de hormigón, metal corrugado con muro y cajón con alas a 90°. El control de salida y la altura crítica se comprueban con sus expresiones cerradas (flujo uniforme, conducto sin fricción, pendiente fuerte, conducto lleno). Sin HY-8 a mano, el contraste independiente es HEC-RAS 6.6 (misma carta y escala de HDS-5 para la entrada, su propio remanso en el conducto para la salida), con proyectos generados por `scripts/hecras-culvert.mjs` y corridos por su controlador COM (`scripts/hecras-culvert-compare.mjs`): 182 caudales en cajones de códigos 7–10 y tubos de hormigón y metal corrugado de códigos 1–6, He/D de 0,3 a 3,3, con canal de salida y con salida libre, conductos cortos y empinados y largos y planos. He difiere a lo más 3,5 % (media 0,35 %); el control de salida, 0–1,2 % donde gobierna; el control que gobierna coincide en 170 de 182, y en los otros 12 los dos controles están a menos de 2,1 % entre sí. Lo que queda es la diferencia entre los polinomios de la FHWA y las ecuaciones de nomograma de HEC-RAS (hasta 6 % puntual en He de entrada). Ese contraste llevó a tres cambios: perfil en el conducto para el control de salida parcialmente lleno (el método aproximado se apartaba −32 % a +26 %), +0,7·i en la entrada biselada y altura normal para la velocidad en conductos de pendiente fuerte con salida libre. La velocidad de salida en control de entrada sigue la ec. 3.703.301(4).1 (altura normal): con la salida ahogada o en conductos cortos queda sobre la de HEC-RAS (lado seguro); con la altura normal cerca de la clave, hasta 23 % bajo ella.

### 4.8 `bridge`

```json
"adopted": { "design_flow": { "runId": "…", "justification": "…" } },
"inputs": {
  "bridge": {
    "sections": [
      { "station": 0,   "pts": [{ "s": 0, "z": 106 }, { "s": 30, "z": 100 }, { "s": 60, "z": 100 }, { "s": 90, "z": 106 }] },
      { "station": 200, "pts": [ … ], "bridge": true },
      { "station": 400, "pts": [ … ] }
    ],
    "n": { "left": 0.05, "channel": 0.035, "right": 0.05 },
    "lowChord_m": 104.5, "deckTop_m": 105.6, "deckLength_m": 60,
    "piers": [{ "s": 45, "width_m": 1.2, "length_m": 6, "shape": "rectangular_redondeado", "skew_deg": 0 }],
    "abutments": [{ "side": "left", "length_m": 8, "type": "talud_1.5_1", "skew_deg": 90 }],
    "bed": { "D50_mm": 25, "D84_mm": 80 },
    "downstream": { "slope": 0.002 },
    "Q": { "design": 180, "verification": 240 }
  }
}
```

- **Caudales:** de la corrida `design_flow` adoptada, con el T de diseño y de verificación de puentes de la Tabla 3.702.2.B (200/300 en carreteras, 100/150 en caminos). Sin corrida, `Q` a mano (`flows_manual`).
- **Rugosidad:** `n` es un número (un n por sección), `{ left, channel, right }` (cada sección lleva entonces `banks: [s_izq, s_der]`, bordes del cauce) o `[{ s, n }]` por estaciones, como `#Mann` de HEC-RAS (cada n rige desde su `s` hasta la siguiente). La conducción se subdivide como en el 1D de HEC-RAS, en los bordes del cauce de cada sección que los traiga (aunque el n sea uno solo) y en cada cambio de n: K = ΣKᵢ, Sf = (Q/K)², carga de velocidad α·V²/2g. Una sección puede traer su propio `n`. `result.cases[].split` trae el reparto de Q y la velocidad por subsección en el puente. Las franjas de socavación general usan el n de cada franja (con n uniforme es la ec. 3.707.405(2).6).
- **Eje hidráulico:** flujo permanente 1D por paso estándar, con pérdidas por fricción, contracción (`Cc`, por defecto 0,1) y expansión (`Ce`, 0,3), del módulo `remanso.js` de koi-flow. Las secciones van ordenadas con la estación creciendo hacia aguas abajo; una es la del puente. Las pilas se restan de esa sección como bloques sólidos (método de energía). Si el agua alcanza el bajo viga, la cota aguas arriba sale de la rutina de presión y vertedero de koi-flow (`puente_presion.js`). Borde aguas abajo: `downstream.wse_m`, o altura normal en la última sección con `downstream.slope` (pendiente de energía) o, sin `downstream`, con la pendiente media del lecho (`downstream_normal_depth`; si esa pendiente es plana o adversa koi-flow usa 1e-4 y se marca `downstream_flat_bed`). Con un n único por sección se marca `single_n`.
- **Tablero:** `lowChord_m` y `deckTop_m` escalares, o `deck: [{ s, low, high }]` con el bajo viga y la rasante a lo ancho de la sección (estaciones repetidas = escalones, como el tablero de HEC-RAS). Donde el bajo viga toca el terreno (terraplén, estribos) la sección del puente se cierra; lo demás es el vano (`result.bridge.opening`). Sin escalares, el bajo viga es el menor del vano y la rasante la menor del tablero; `deckLength_m` es el ancho del tablero sobre la sección.
- **Otros puentes del tramo** (puente gemelo de una doble calzada, puente antiguo): `sections[i].otherBridge: { deck | lowChord_m + deckTop_m, piers?, deckLength_m? }`. Entran al eje hidráulico igual que el puente (tablero, pilas, presión y vertedero), pero no se verifican; `result.cases[].otherBridges` trae su nivel y revancha. Alerta `other_bridges`.
- **Áreas inefectivas:** `sections[i].ineffective: { left?: { s, elev }, right?: { s, elev } }`: bajo `elev`, la sección conduce solo entre `left.s` y `right.s` (almacena, no conduce). koi-flow admite una cota de activación por sección: con cotas distintas a cada lado se usa la mayor (`ineffective_one_trigger`).
- **Secciones del tramo** (`fromReach: { bridgeSection }`, §4.11): las secciones salen de `inputs.reach` al correr (estación, puntos, bancos, n, áreas inefectivas, otros puentes), la de id `bridgeSection` es la del puente y `n` es el de `inputs.bridge` o el del tramo. `result.bridge.fromReach` registra cada sección con su fuente y procedencia, y las alertas `sections_surface_dem` (secciones del DEM de superficie: solo trazado), `section_geometry_stale` (la línea se movió después de cortar la geometría) y `sections_manual`. `result.cases[].profile[].bed` es la cota mínima de cada sección. Desde 0.18.0 cada fila de `profile` es la tabla de salida de la sección: además de `station`, `name`, `bed`, `wse`, `energy`, `V` y `Fr` trae `crit` (nivel crítico, m), `Sf` (pendiente de energía, m/m), `A` (área de flujo, m²), `W` (ancho superficial, m), `R` (radio hidráulico, m), `alpha` y `zones: { left, channel, right }`, cada zona con `{ A, W, Q, V }` o `null` si no lleva agua (sin riberas, todo es `channel`). Las corridas anteriores no los traen.
- **Distancias y coeficientes por sección (0.19.0):** una sección puede llevar `lengths: { left?, channel?, right? }` (m, > 0), sus distancias a la sección siguiente aguas abajo por la planicie izquierda, el cauce y la planicie derecha; lo que falta es la distancia entre estaciones (o la del cauce, si se dio). Con distancias distintas, cada tramo usa la distancia ponderada por caudal de HEC-RAS, L = (L_izq·Q̄_izq + L_cauce·Q̄_cauce + L_der·Q̄_der) / ΣQ̄, con Q̄ el promedio del caudal de cada zona en las dos secciones (iterado hasta 5 mm). También puede llevar sus `Cc` y `Ce` (0 a 1), que rigen hasta la sección siguiente aguas abajo; sin ellos, los de `inputs.bridge`. Con cualquiera de los dos, el mismo paso estándar de koi-flow avanza par por par desde la condición de borde (koi-flow no se modifica); sin ellos, el cálculo es el de siempre. Cada fila de `profile` trae `reach: { length, left, channel, right, Cc, Ce }` del tramo aguas abajo (`null` en la última).
- **Más perfiles de caudal (0.19.0):** `profiles: [{ name?, Q } | { name?, T }]` (hasta 20, nombres únicos). Con `T` el caudal sale de la corrida `design_flow` adoptada (`q_design_T<T>`; error si no lo tiene). Son informativos: `result.profiles[]` trae `kind: "extra"`, `name`, `T?`, `Q`, `source`, `wse`, `energy`, `velocity`, `froude`, `alpha`, `depth`, `regime`, `freeboard`, `tailwater` y `profile` (la misma tabla por sección), sin verificación de revancha ni socavación, y los valores `q_profile_<k>`, `wse_profile_<k>`, `freeboard_profile_<k>`. `result.cases` (diseño y verificación) no cambia. La mancha (§4.13) y la memoria los incluyen.
- `deckWidth_m` (0.19.0): ancho del tablero en el sentido del flujo; lo usa solo la exportación a HEC-RAS (§4.14).
- **Importar un modelo HEC-RAS:** `nxh import hecras` (§1), con `engine/src/import/hecras.js`, lee la geometría (`*.g##`) y el flujo permanente (`*.f##`) en texto y arma `inputs.bridge`: estaciones desde los largos del cauce (las RS de HEC-RAS decrecen hacia aguas abajo), n por subsección, bordes, áreas inefectivas, obstrucciones bloqueadas (se suben al terreno), tablero y pilas por la cara aguas arriba, el puente elegido como `bridge` y los demás como `otherBridge` (sección a media losa con el terreno de la sección aguas arriba), Cc/Ce, Q del perfil elegido y borde aguas abajo. Desde 0.19.0 también trae los largos de planicie distintos del cauce (`lengths`), los Cc/Ce que difieren de los del tramo (por sección), el ancho del tablero (`deckWidth_m`) y los demás perfiles del archivo de flujo (`profiles`, hasta 20). Lo que no representa (Q variable por sección, diques, caras de tablero distintas, largos de planicie del tramo que el puente parte en dos) lo devuelve en `notes`. No trae forma de pilas, estribos ni lecho: los completa el ingeniero.
- **Pendiente de fricción:** `frictionSlope`: `"conveyance"` (por defecto, como HEC-RAS: Sf = ((Q1+Q2)/(K1+K2))²), `"arithmetic"`, `"geometric"` o `"harmonic"` (koi-flow `remanso.js`). Queda en `result.bridge.frictionSlope`.
- **Contraste con HEC-RAS:** `hecrasCheck: { source, wse_m?, sections?: [{ name | station, wse_m }], Q_m3s?, tolerance_m? = 0.10 }`. Los niveles van por caso: un número es el caso de diseño, o `{ design, verification, "<T>" }`. `result.cases[].hecras` trae los puntos, la diferencia de referencia (en el puente o en la sección más cercana aguas arriba), la peor y si cumple la tolerancia; valores `wse_hecras_`, `wse_hecras_diff_` y `wse_hecras_maxdiff_`. Es un contraste, no una verificación: no afecta `compliant`. `no_hecras_check` sale solo cuando ningún caso está contrastado, y dice si la geometría viene de un modelo HEC-RAS (`hecrasModel` o secciones del tramo con fuente `hecras`). `nxh import hecras` escribe `hecrasModel { geometry, flow, profile, river, reach, rs }` y `approachSection` (la sección 4 de HEC-RAS); con `--results` (exportación GIS `*.RASexport.sdf`) llena `hecrasCheck.sections` con el nivel de cada sección; el nivel en el puente (BR U), que esa exportación no trae, se da a mano.
- **Revancha** (`result.checks`): bajo viga − nivel de agua ≥ 1,0 m con el caudal de diseño (nota 3 de la Tabla 3.702.2.B) y ≥ 0,30 m con el de verificación (nota 4).
- **Socavación con el mismo T** (nota 1), en la sección del puente, con el lecho en aguas claras y transporte incipiente (la condición más desfavorable, 3.707.401):
  - **General**, por franjas de igual ancho con el caudal unitario de la ec. 3.707.405(2).6: Lischtvan-Lebediev (ec. 3.707.405(2).7 granular, (2).8 cohesivo; β, X y ψ de las Tablas 3.707.405.A–C) y Neill (ecs. 3.707.405(2).4 y (2).5; no aplica a lechos cohesivos). El MC advierte que Neill da más y que pueden usarse valores intermedios.
  - **Pilas** (3.707.402): Breusers-Nicollet-Shen o la envolvente experimental según el Froude (bajo 0,5 BNSh, sobre 0,7 EDE, entre ambos la mayor), por K = Ks·Kω·Kg·Kgr·KR·Kd (Tabla 3.707.402.A con el extremo superior del rango salvo que se dé `Ks`; Kω de Froelich; Kg de Johnson con D84/D50; Kgr de Kothyari con `spacing_m`; Kd de Ettema). Con b/D50 < 8 no hay socavación local observable.
  - **Estribos** (3.707.403): Melville y Liu (U. de Chile), con Kφ de Froelich, KF de la Tabla 3.707.403.B y KI = V/Vc (Vc de Neill). Con Froude ≥ 0,7 se toma Melville; si no, la mayor.
  - En cada pila, la socavación total es la general de su franja más la local, y se informa la cota de lecho resultante.
  - **Contraste FHWA HEC-18 (5.ª ed., 2012)** con la misma hidráulica, nunca valor de diseño (rige MC-V3 3.707.4; `engine/src/hydraulics/hec18.js`): contracción de Laursen (ecs. 6.1–6.5), lecho vivo o agua clara según la velocidad crítica, por zona (cauce y planicies), con la sección de aproximación `approachSection` o la inmediatamente aguas arriba (`hec18_no_approach`); pilas con la ecuación HEC-18/CSU (ec. 7.1; K1 por forma, K2 con L/a ≤ 12, K3 = `bed.K3` o 1,1, Kw por ecs. 7.20–7.21, tope 2,4a/3,0a; ec. 7.34 en agua clara con D50 ≥ 20 mm y D84/D50 ≥ 1,5), con la profundidad y velocidad de la sección aguas arriba; estribos con Froehlich (ec. 8.1), o HIRE (ec. 8.2) si L/ya > 25, más NCHRP 24-20 (ecs. 8.3–8.6, α de las Figuras 8.9–8.12 digitalizadas, ±0,02), que incluye la contracción. En lechos cohesivos no se calcula (`hec18_not_cohesive`). `result.cases[].hec18`; valores `scour_hec18_contraction[_left|_right]_`, `scour_hec18_pier<i>_`, `scour_hec18_abutment_<lado>_` y `scour_hec18_abutment_<lado>_nchrp_`. La memoria compara MC y HEC-18 por zona, pila y estribo.
- **Valores** (`<caso>` = `design` o `verification`): `q_`, `wse_`, `freeboard_`, `velocity_`, `scour_general_ll_`, `scour_general_neill_`, `scour_pier<i>_local_`, `scour_pier<i>_total_`, `scour_abutment_<lado>_`. `result.cases` trae el perfil completo, las franjas con su socavación y el detalle por pila y estribo.
- **Alertas:** `flows_manual`, `no_verification_flow`, `downstream_normal_depth`, `downstream_flat_bed`, `single_n`, `sections_surface_dem`, `section_geometry_stale`, `sections_manual`, `other_bridges`, `ineffective_one_trigger`, `pressure_flow`, `overtopping`, `pier_froude_between`, `pier_no_scour`, `neill_not_cohesive`, `no_hecras_check`, `hecras_mismatch`, `hecras_flow_differs`, `hecras_sections_unmatched`, `hecras_check_partial`, `hec18_not_cohesive`, `hec18_no_approach`.
- La cota de socavación de diseño (y con ella la de fundación) la adopta el ingeniero.

**Validación:** el paso estándar reproduce dentro de 1 cm una integración independiente (Runge-Kutta) de la ecuación de flujo gradualmente variado en 3 km de remanso. Kd reproduce la Tabla 3.707.402.D y Kφ la columna de Froelich de la Tabla 3.707.403.A; las demás fórmulas se comprueban a mano. El eje se contrastó con cuatro modelos HEC-RAS reales de cruces con puentes gemelos (privados, importados con `hecras.js`, flujo subcrítico, método de energía): con el borde aguas abajo, el puente gemelo y el tablero del modelo, el nivel difiere a lo más 4 cm en todas las secciones y en la cara aguas arriba de los puentes (media 1 a 2 cm). Con la pendiente de fricción por conducción media (0.15.0) el nivel difiere a lo más 1,9 cm en todas las secciones de los cuatro modelos (sesgo de −1,3 a 0 cm; antes, con el promedio aritmético, hasta 3,7 cm); en la sección del puente, de −6,5 a +1 cm contra BR US, porque el puente es una sola sección a media losa y HEC-RAS usa dos internas. HEC-18 reproduce los ejemplos publicados del manual (5.ª ed., §6.6, §7.10, §7.11 y §8.7) y, con los datos de HEC-RAS 5.0.3, su CSU (con K4) y su Laursen. HEC-RAS 6.6 no expone la socavación por COM.

### 4.9 `report`

```json
"adopted": {
  "watershed":   { "runId": "…", "justification": "…" },
  "design_flow": { "runId": "…", "justification": "…" },
  "bridge":      { "runId": "…", "justification": "…" }
},
"inputs": { "report": { "project": "…", "client": "…", "author": "…", "reviewer": "…", "date": "…" } }
```

- **No recalcula.** Lee las corridas adoptadas en `adopted.watershed`, `adopted.streamflow`, `adopted.design_flow` y `adopted.culvert` o `adopted.bridge` (la obra también se adopta, con justificación). Cada una debe existir, ser de su op, haber terminado bien y estar íntegra (se recalculan sus hashes); si no, la op falla.
- **Cadena:** el caudal debe venir de la cuenca adoptada (`result.basin.source.runId`) y, si gobierna la estación, de la corrida `streamflow` adoptada y la obra del caudal adoptado (`result.<obra>.flows.runId`). Además, los insumos de cada etapa en el caso deben ser los mismos que guardó su corrida. Si algo no calza, la memoria sale como **BORRADOR** (en la portada y en el encabezado de cada página) con la lista de lo que falla: `chain_mismatch`, `chain_incomplete`, `stale_run`.
- **Capítulos:** solo los que tienen corrida adoptada. Antecedentes (objeto, normativa, T y caudales, corridas con su justificación) · Cuenca (delimitación, mapa, morfometría) · Estación fluviométrica (registro, años válidos, cuantiles medios diarios) · Hidrología (método que gobierna, Tc por fórmula, cálculo por T, caudales por método) · Alcantarilla (geometría, He por control, curva He(Q)) o Puente (geometría, secciones, eje y revancha, reparto por subsección, socavación general, en pilas y en estribos) · Verificaciones normativas · Supuestos y alertas. Anexo A: todos los valores con método y fuente. Anexo B: insumos de cada corrida (copia del caso guardada con ella). Anexo C: integridad (runId, contrato, commit de koi-flow, SHA-256).
- **Salida:** `memoria.docx` como archivo de la corrida (`result.files`), números con coma decimal. El mapa de la cuenca es un PNG del polígono, el cauce y el exutorio, con barra de escala y norte (la leyenda dice la escala).
- **Figuras (0.20.1):** además del mapa, cada capítulo dibuja lo que su corrida guardó, sin recalcular: cuantiles de la estación contra T; caudal peak por método contra T (el que gobierna en negro); curva de desempeño He(Q) de la alcantarilla con sus casos; eje hidráulico del tramo (lecho, nivel de cada caso, línea de energía, tableros); y sección del puente (terreno, tablero, pilas, nivel de cada caso, lecho socavado). Son PNG sin texto salvo los números de los ejes: la leyenda de cada figura dice qué es cada eje y cada color, y nombra su corrida. Si una corrida no trae los datos de una figura, esa figura no sale y las tablas llevan el resultado.
- **Bloques (0.20.0):** la corrida deja además `memoria.blocks.json` (rol `report_blocks`) y cada figura como `figura-N.png` (rol `report_figure`): el mismo contenido de la memoria como bloques neutros, para que otro documento (la memoria de toda la obra, que arma opennodex) lleve estos capítulos sin releer las corridas ni recalcular. `{ schema: "hidro-report-blocks/1", name, structure, draft, issues[], compliant, engine, contract, runs[] { stage, runId, quality }, blocks[] }`. Cada bloque trae `part` (`cover`, `body` o `annex`) y `t`: `title`/`subtitle` `{ text }` · `h` (título numerado) y `hPlain` `{ level, text }` · `p`, `note`, `warn` `{ runs }` · `bullets` `{ items }` · `toc` · `table` `{ cols[] { head, w?, align? }, rows[][], caption, source, small }` · `image` `{ file, pxW, pxH, caption, widthCm }`. Un texto (`runs`, una celda, un ítem) es una cadena, `{ t, b?, i?, sub?, sup? }` o una lista de ambos. Los números van ya formateados (coma decimal).
- `result.report`: corridas incluidas, capítulos, si la obra cumple, tamaño del archivo, `blocks` (el archivo de bloques) y `figures`. `quality` es `verify` si es borrador o si alguna corrida lo es.
- **Alertas:** `chain_mismatch`, `chain_incomplete`, `stale_run`, `streamflow_unused`, `basin_manual`, `flows_manual`, `run_contract_version`, `run_koi_commit`.

### 4.10 `export_koi`

- **No recalcula.** Lee las corridas adoptadas (`watershed`, `streamflow`, `design_flow`, `culvert` o `bridge`), cada una íntegra, y escribe `caso.koi` en la corrida con el escritor del propio koi-flow (`js/koi/proyecto/koi_file.js`), en la estructura que koi-flow guarda (`capas.js` `_proyectoKoi`, `punto_contexto.js` `serializePoint`).
- Un punto en el exutorio (o en `site`), con la cuenca (polígono y morfometría con las claves de koi-flow), el cauce principal como capa importada, la estación fluviométrica como referencia y, en `contexto.resultados.nxh_<etapa>`, los valores de cada corrida con método, fuente y `runId`. `reg.nxh` lleva las corridas y el contrato.
- La op relee el archivo con el lector de koi-flow antes de entregarlo. Alerta: `no_basin`.
- Probado abriendo el `.koi` del Pupío en la app koi-flow: cuenca, cauce, estación y resultados aparecen en el mapa.

### 4.11 Tramo, secciones y `profiles`

El ingeniero traza en el mapa el tramo del cauce y sus secciones, y la hidráulica del puente o la alcantarilla se calcula sobre ellas (`fromReach` en §4.7 y §4.8). Todo queda en el caso, y cada geometría dice de dónde salió.

```json
"reach": {
  "axis": [[-71.0731, -31.9500], [-71.0745, -31.9512]],
  "n": { "left": 0.05, "channel": 0.035, "right": 0.05 },
  "axisFrom": { "file": ".nxh/inputs/3fa2…/eje.kmz", "sha256": "…", "layer": "Eje", "feature": 0, "crs": "EPSG:4326 (KML)" },
  "sections": [
    { "id": "S1", "station": 0, "line": [[-71.0735, -31.9497], [-71.0727, -31.9503]],
      "pts": [{ "s": 0, "z": 104.2 }, …], "banks": [22, 41], "n": 0.04,
      "source": "survey", "provenance": { "runId": "…", "file": ".nxh/inputs/…/topo.csv", "sha256": "…", "crs": "EPSG:32719", "buffer_m": 2, "points": 31, "max_gap_m": 4.1 } },
    { "id": "S2", "station": 120, "line": [ … ], "source": "dem", "pts": [ … ],
      "provenance": { "runId": "…", "dem": "Copernicus DEM GLO-30 (AWS Open Data)", "cell_m": 30, "crs": "EPSG:32719", "sha256": "…", "layoutOnly": true } }
  ]
},
"profiles": { "source": "survey", "sections": ["S1", "S2"], "survey": { "file": ".nxh/inputs/…/topo.csv", "crs": "EPSG:32719", "buffer_m": 2 } },
"bridge": { "fromReach": { "bridgeSection": "S2" }, "lowChord_m": 104.5, "deckTop_m": 105.6, … }
```

| Campo | Significado |
|---|---|
| `reach.axis` | Eje del cauce, vértices `[lon, lat]` WGS84 **de aguas arriba a aguas abajo** |
| `reach.n` | n de Manning del tramo (número, `{ left, channel, right }` o `[{ s, n }]`); rige donde la sección no trae el suyo |
| `reach.sections[]` | Ordenadas por `station` creciente, sin repetir. `id`: 1–32 caracteres `A–Z 0–9 _ . + -` |
| `station` | m a lo largo del eje hasta donde la línea lo cruza (o hasta la proyección de su punto medio). Las calcula el visor; las secciones de un modelo HEC-RAS conservan las del modelo (largos del cauce) |
| `line` | ≥ 2 puntos `[lon, lat]` **de la ribera izquierda a la derecha mirando hacia aguas abajo** (convención de HEC-RAS); `s` se mide desde su primer punto |
| `pts`, `banks`, `n`, `ineffective`, `lengths`, `Cc`, `Ce`, `otherBridge`, `name` | Como las secciones de `inputs.bridge` (§4.8) |
| `source` | `dem` (GLO-30), `project_dem`, `survey`, `terrain` (superficie de un plano CAD, §4.12), `hecras` o `manual`. Obligatorio con `pts` |
| `provenance` | De dónde salió la geometría: la corrida `profiles` (DEM con nombre, celda, CRS y SHA-256 de la ventana leída; levantamiento con archivo, SHA-256, CRS, buffer, puntos y hueco máximo), el modelo HEC-RAS (`file`, `sha256`, `rs`, `placed`: `cut_line` o `axis_station`) o la edición a mano (`at`, `editedFrom` con la procedencia anterior). `stale: true` si la línea se movió después de cortarla |
| `lineFrom`, `axisFrom` | Línea o eje importados de un archivo GIS: archivo, SHA-256, capa, elemento y CRS |

**Unidades y proyección.** Estaciones, anchos y distancias se miden en UTM (WGS84, serie de Krüger, error bajo 1 mm) en el huso del primer vértice del eje; `engine/src/reach/geo.js` es el mismo archivo en el motor y en el visor.

**Op `profiles`.** Corta el terreno en las líneas de las secciones (`profiles.sections`, por defecto todas). No escribe el caso: `nxh reach apply <runId>` o el visor escriben los puntos en `inputs.reach` con la corrida como procedencia (una sección cuya línea cambió después de la corrida no se escribe).
- `source: "dem"` (por defecto): el DEM de `profiles.dem` o, si falta, el de `inputs.watershed.dem` (GLO-30 o el GeoTIFF del proyecto), con los proveedores y el caché de `watershed` (`engine/py/profiles.py`): una ventana GLO-30 guardada por una corrida de cuenca que cubra las líneas se reusa tal cual. Interpolación bilineal entre centros de celda cada `step_m` (media celda por defecto), hasta 500 puntos por sección; los puntos sin dato quedan fuera (`dem_nodata`). `result.dem` trae nombre, celda, CRS, ventana, el SHA-256 de la ventana leída y, con DEM del proyecto, el del archivo. **Un DEM de superficie no ve el cauce bajo el agua**: con GLO-30 o celda mayor que 5 m la corrida es `layoutOnly` y levanta `surface_dem_layout_only` (los perfiles sirven para trazar el tramo y ubicar las secciones, no para la hidráulica); con un DEM más fino, `dem_no_bathymetry`.
- `source: "survey"`: puntos de `survey.file` (relativo al caso): tabla CSV/TXT (`;`, tab, `,` o espacios; coma decimal con `;` o tab) o la primera hoja de un .xlsx, con encabezado `x/este`, `y/norte`, `z/cota` (o `lon`, `lat`, `z`) o `columns { x, y, z }` (índices desde 0) y `crs` (`EPSG:327zz/326zz`, SIRGAS-Chile `5361/5362`, `"UTM 19S"`; PSAD56 y SAD69 se rechazan); o los puntos de un KML/KMZ/shapefile (`layer`, y `zField` si la cota está en un atributo y no en la coordenada z). Cada sección toma los puntos a menos de `buffer_m` (5 m por defecto) de su línea y entre sus extremos, proyectados sobre ella y ordenados por `s`; de dos puntos a menos de 1 cm queda el más cercano a la línea. `result.sections[]` trae `n_points`, `max_gap_m` (incluye los extremos), `coverage` y `mean_offset_m`; `result.survey` el archivo, su SHA-256, CRS, puntos leídos y descartados. Alertas: `survey_section_empty` (menos de 3 puntos: la sección no se corta), `survey_gap` (hueco mayor que 10 m y que el 25 % del largo), `survey_rows_skipped`, `survey_assumption`.
- `source: "terrain"` (0.14.0): la superficie fusionada de una corrida `terrain` del almacén del caso (`terrain.runId`, o la de `adopted.terrain`), que debe haber terminado, estar íntegra y tener superficie. Cada línea se muestrea cada `step_m` (media celda por defecto, hasta 500 puntos) con interpolación bilineal entre centros de celda; `s` se mide en el marco del tramo y cada punto se lleva al UTM de la superficie. `result.sections[]` trae `cad_share` (fracción de los puntos con peso del plano ≥ 0,5) y `nodata`; `result.terrain`, la corrida, el SHA-256 de `surface.tif`, el plano (archivo, SHA-256, capas, método), el CRS, los ajustes y la base. Al aplicarla, la sección queda `source: "terrain"` con `provenance { runId, terrainRunId, cad, cad_sha256, dxf_sha256, layers, method, crs, offset, base, cell_m, surface_sha256, cad_share }`; editada después a mano queda `manual` con esa procedencia en `editedFrom`. Alertas: `terrain_partial_coverage` (puntos fuera de la superficie: quedan fuera) y `terrain_base_in_section` (parte del perfil viene de la base).

  `terrain.mode` (0.15.0): `"surface"` (por defecto) corta toda la línea de la superficie fusionada; `"splice"` toma de la banda `z_cad` (la cota del plano sin mezcla) solo el tramo de la línea dentro de la huella del plano y conserva fuera los puntos de la sección existente (mismo `s` sobre la misma línea: HEC-RAS, levantamiento o a mano). En cada borde interior de la huella, `sections[].splice.steps` informa `{ side, s, z_cad, z_existing, dz }`; con `terrain.junction_m` (0–50 m, por defecto 0 = escalón) los puntos del plano a menos de esa distancia del borde pasan linealmente a la sección existente. `sections[].splice` trae además `kept` (la fuente de los puntos conservados), `cad` (intervalos de `s`), `kept_points` y `cad_points`. Una sección sin puntos o con la línea cambiada se corta entera de la superficie (`splice_no_existing`, `splice_stale_existing`). Otras alertas: `splice_step` (|dz| > 0,5 m), `splice_outside_cad` y `terrain_no_cad_band` (corrida `terrain` sin `z_cad`: se usa solo donde el plano pesa 100 %). Al aplicarla, `provenance.base` es `"sección existente (<fuentes>)"`, con `provenance.mode: "splice"` y `provenance.splice { kept, cad, steps, junction_m }`. `bridge` y `culvert` agregan `sections_terrain_base` cuando una sección cortada de la superficie tiene puntos de la base.
- **Valores:** `n_sections`, `dem_cell` (con DEM) y `zmin_<id>` por sección.

**Archivos GIS** (`engine/src/import/gis.js`, sin dependencias): KML y KMZ (Placemark con Point, LineString, Polygon y MultiGeometry; una capa por carpeta; atributos de ExtendedData), shapefile suelto (.shp + .dbf + .prj) o en un .zip (Point/PointZ/MultiPoint, PolyLine(Z), Polygon(Z); de un elemento de varias partes se usa la primera). La proyección sale del .prj (WGS84 o SIRGAS geográficas o UTM; PSAD56/SAD69 se detectan y se rechazan) o, sin .prj, de `crs` (sin .prj y con coordenadas en grados se suponen geográficas, con aviso). En el visor cada capa se usa como eje, líneas de sección (se ordenan ribera izquierda primero), puntos topográficos (para cortar las secciones), exutorio (§4.1) o cuenca (`boundary`).

**Modelo HEC-RAS** (`hecrasReachCase` en `engine/src/import/hecras.js`): la geometría (`*.gNN`) va a `inputs.reach` con las estaciones del modelo. Si trae líneas de corte (`XS GIS Cut Line`) y su `crs`, cada sección va sobre su línea y el eje sobre la línea del río (`Reach XY`; si falta, por el centro de las líneas de corte). Si todos los pares GIS vienen como (norte, este) se intercambian (`provenance.xySwapped`); si la línea del río va al revés de las estaciones, se invierte el eje; un puente (sin línea de corte) va donde cae su estación entre las líneas de corte vecinas. Las tres cosas quedan en `notes` (0.14.0). Si no, cada sección va perpendicular al eje ya dibujado, en su estación, tan ancha como sus puntos y con el centro de sus bancos (o su punto más bajo) sobre el eje. El puente va perpendicular al eje en su estación. `inputs.bridge` queda con `fromReach` y el tablero, las pilas, Cc/Ce, Q y borde del modelo.

**Visor** (`nxh map`, §1): modo **Tramo** (dibujar y editar el eje con su sentido y sus estaciones; secciones automáticas cada N m con ancho W, o una a una; mover, girar, alargar y borrar secciones; cortar la geometría del DEM o de un levantamiento; tabla de puntos a mano; bancos con un clic en el gráfico de la sección, n por subsección y áreas inefectivas) y modo **Estructura** (puente sobre una sección del tramo: bajo viga, rasante, largo del tablero, pilas, estribos, lecho, borde aguas abajo, Q; o alcantarilla sobre el eje: forma, dimensiones, conductos, largo, pendiente, entrada, material, SAP, clase, sección de salida, Q), con los caudales de la corrida `design_flow` adoptada, y modo **Terreno** (§4.12). «Correr» llama a la op y muestra el perfil longitudinal (lecho, nivel y energía de diseño y verificación, tablero o alcantarilla con la carga a la entrada), el nivel en cada sección, las verificaciones y las alertas; la corrida se adopta con su justificación. Un cambio de puntos hecho en la página queda `manual` con la procedencia anterior; la página no puede escribir la procedencia.

### 4.12 `terrain`: batimetría y topografía desde planos CAD

La batimetría o topografía del cauce llega casi siempre como plano CAD (DWG o DXF). La op `terrain` arma con él una superficie, como el panel de batimetría de koi-flow (cuyos módulos `js/koi/bati/dxf.js`, `interp.js`, `proj.js` y `place.js` importa, sin copiarlos), la fusiona con una base para las planicies y la deja como GeoTIFF en la corrida; `profiles` con `source: "terrain"` (§4.11) corta de ella las secciones del tramo. **Cada paso automático queda registrado y se puede reemplazar en el caso** (o en el modo Terreno de `nxh map`).

```json
"terrain": {
  "cad":  { "file": ".nxh/inputs/3fa2…/PUENTE.dwg", "layers": ["MALLA-TIN"], "crs": { "epsg": 32718 },
            "method": "auto", "cell_m": 0.5, "coverage_m": 2, "offset": { "dx": 0, "dy": 0, "dz": 0 }, "use_text": false },
  "fuse": { "base": "dem", "feather_m": 10, "base_dz": 0, "margin_m": 30 }
}
```

| Campo | Por defecto | Significado |
|---|---|---|
| `cad.file` | — | El plano, `.dwg` o `.dxf` (ASCII), relativo al caso |
| `cad.layers` | las sugeridas | Capas de terreno. Sin ellas: las de `sugerirCapas` de koi-flow (geometría con cota en la mayoría de sus vértices, o textos de cota) menos las que por su nombre son estructura, agua o anotación (puente, vereda, berma, muro, tubo, pelo de agua, perfiles, secciones…), con la alerta `layers_suggested` |
| `cad.crs` | detectado | `{ epsg }`: UTM WGS84 326zz/327zz; SIRGAS 5361, 5362, 31965–31976 (11N–22N), 31977–31985 (17S–25S); PSAD56 24817–24821 (17N–21N), 24877–24882 (17S–22S); SAD69 29168–29172 (18N–22N), 29177–29185 y 29187–29195 (17S–25S); geográficas 4326, 4674, 5360, 4248, 4618. También `{ zone (1–60), hemisphere: "S"\|"N", datum }` o `{ geographic: true, datum }` (datum `WGS84`, `SIRGAS`, `PSAD56`, `PSAD56_CL_S`, `PSAD56_N`, `SAD69`, `SAD69_CL`). Sin él: el huso y hemisferio que dejan el plano más cerca del sitio o del eje (se prueban el huso del sitio, sus vecinos y ambos hemisferios), datum WGS84/SIRGAS, alerta `crs_detected`. Un plano en grados (detectado o indicado) se lleva al UTM WGS84 de su huso; con PSAD56/SAD69, con el `aWGS84` de koi-flow |
| `cad.swapXY` | `"auto"` | `true`: el plano está en (norte, este) o (lat, lon) y se intercambian X e Y; `false`: como está; `"auto"`: se leen ambos órdenes como UTM y como lon/lat y gana el que deja el plano más cerca del sitio (hasta 200 km) o, si no, el único plausible. Alertas `cad_xy_swapped_auto` (intercambiado automáticamente) y `cad_xy_swapped` (parece intercambiado y el caso dice `false`) |
| `cad.block_z_tag` | — | Atributo de bloque con la cota. Sin él: un atributo COTA, Z, ELEV, ELEVACION, ELEVATION, ALTURA, NIVEL o NT; si no hay, la z de inserción de los bloques de punto (nombre PTO, PT, PUNTO, POINT, COTA, NIVEL, TOPO…) |
| `cad.method` | `auto` | `tin`: caras 3D (3DFACE) rasterizadas por interpolación baricéntrica; `contours`: polilíneas y puntos quemados en la grilla y rellenados por Laplace; `auto`: TIN si las capas traen caras (koi-flow `construirDEMmetrico`) |
| `cad.cell_m` | la de koi-flow | Celda de la superficie (por defecto `max(0,5; lado/400)`, redondeada a 0,1 m). Si la grilla del plano pasa de 4 millones de nodos, koi-flow la agranda (`cell_enlarged`) |
| `cad.coverage_m` | TIN: 2 celdas; curvas: `max(3 celdas, 20 m)` | Radio del cierre morfológico de los datos del plano, que define su **cobertura** (la grilla de koi-flow rellena todo el rectángulo; fuera de la cobertura el plano no se usa) |
| `cad.offset` | 0, 0, 0 | Ajuste a mano, en m: `dx`, `dy` se suman a las coordenadas del plano antes de reproyectar (el `ajuste` de koi-flow); `dz` a sus cotas |
| `cad.use_text` | `false` | Usar los textos numéricos (cotas rotuladas) como puntos |
| `fuse.base` | `none` sin `fuse` | `dem` (Copernicus GLO-30, mismo proveedor y caché que `watershed`), `project_dem` (`fuse.dem: { path, resolution_m? }` o `inputs.watershed.dem.path`), `survey` (`fuse.survey: { file, crs?, columns?, layer?, zField?, surface?, coverage_m? }` o `inputs.profiles.survey`: tabla CSV/TXT/XYZ/XLSX, puntos KML/SHP, o TIN LandXML `.xml` (los triángulos de `<Surface>`; `surface` la elige por nombre, por defecto la de más triángulos; puntos en norte, este, cota; pies a metros; CRS de `CoordinateSystem epsgCode` o `crs`, WGS84 o SIRGAS UTM); los puntos se interpolan por el camino de curvas y puntos) o `none` (solo el plano) |
| `fuse.feather_m` | `max(10, 5 celdas)` | Franja de mezcla, hacia adentro del borde de la cobertura |
| `fuse.base_dz` | 0 | Desplazamiento vertical de la base (m), o `"auto"`. Nunca se aplica sin pedirlo: la op lo **propone** en `fuse.base_dz_proposed` (abajo) |
| `fuse.margin_m` | `max(30, 3 franjas)` | Margen de base alrededor del plano |

**Método.** (1) Un DWG se convierte a DXF con la consola de AutoCAD (`accoreconsole /i <dwg> /s <script> /l es-ES`, script `_.FILEDIA 0`, `_.DXFOUT "<dxf>" V 2018 16`, `_.QUIT Y`), en una carpeta temporal de ruta ASCII, con tiempo límite y matando el proceso si no termina. El DXF queda en `<caso>/.nxh/cad/<sha16>.dxf` con un `.json` (DWG y su SHA-256, SHA-256 del DXF, versión de AutoCAD, fecha); el mismo DWG no se vuelve a convertir. Sin AutoCAD la op falla pidiendo exportar el DXF (SAVEAS o DXFOUT). (2) koi-flow lee el DXF (LWPOLYLINE con elevación, POLYLINE 3D, LINE, 3DFACE, POINT, TEXT/MTEXT). Además, del mismo DXF, nxh lee los bloques INSERT con su cota (atributo o z de inserción, según `block_z_tag`) como puntos, las mallas policara (POLYLINE 64) como caras 3D y los textos de cota con rótulo («Cota 24,35», «NT=24.35 m»). Las LINE con cota en ambos extremos entran como líneas de quiebre; las otras LINE (`cad_lines_ignored`) y la geometría con todos sus vértices en z = 0 (`cad_zero_z_ignored`) quedan fuera. Antes de la superficie, el plano se reordena (`swapXY`) y, si está en grados, se proyecta. Con eso se arma la grilla métrica del plano en sus coordenadas. (3) La cobertura es el cierre (dilatar y erosionar con radio `coverage_m`, distancia euclidiana exacta) de las celdas con dato (TIN rasterizado o curvas y puntos quemados), con los huecos interiores rellenos; su contorno (marching squares, simplificado a una celda) es la **huella** del plano. (4) Coordenadas: el plano + (`dx`, `dy`) va a WGS84 UTM en su mismo huso: con WGS84/SIRGAS es una traslación; con PSAD56/SAD69, `aWGS84` de koi-flow (UTM inverso en el elipsoide del datum y Helmert de 3 parámetros del IGM) y el UTM de `geo.js`, invertido por Newton (alerta `datum_shift_approx`: error de algunos metros). (5) La superficie fusionada es una grilla en ese UTM que cubre la huella más el margen y, si el caso tiene tramo, todas sus secciones. La base se remuestrea a esa grilla (bilineal, `engine/py/terrain.py`). En cada celda, `w = clamp(d / feather_m, 0, 1)` con `d` la distancia hacia adentro del borde de la cobertura (la ley de fusión de koi-flow `fusion.js`, pero sobre la cobertura real en vez del rectángulo del plano, y en UTM en vez de la colocación equirectangular), y `z = w·(plano + dz) + (1 − w)·(base + base_dz)`; fuera de la cobertura, la base; sin base, sin dato.

**Sesgo vertical.** En el anillo de solape (tres celdas hacia adentro del borde de la cobertura) se calcula plano − base. `fuse.base_dz_proposed` reporta `value` (la mediana), `median`, `mad`, `sigma` (= 1,4826·MAD), `p10`, `p90`, `n`, `ring_m`, `spread_ok` (σ ≤ 0,5 m), `applied` y `basis`. El visor la precarga, visible y editable, en «desplazar base». Sin `base_dz`, la alerta informativa `base_dz_proposed`. `vertical_mismatch` sale con |mediana| > 1 m sin `base_dz`, o con σ > 0,5 m aunque se haya aplicado un desplazamiento: un valor único no corrige una diferencia que varía.

**Archivos de la corrida:** `surface.tif` (rol `terrain`: GeoTIFF float32 de tres bandas, `z`, `w_cad` y `z_cad` (la cota del plano sin mezcla, −9999 fuera de su cobertura), EPSG 327zz, celdas de `cell_m`, sin dato −9999, deflate), `footprint.geojson` (rol `footprint`: la huella del plano en WGS84 con archivo, SHA-256, capas, CRS y ajustes) y `overlay.png` (rol `overlay`: sombreado del relieve sobre colores de cota, alineado a lon/lat, más opaco donde manda el plano; `result.overlay.bounds`).

**`result`:** `cad` (archivo, SHA-256, formato, `conversion` con el DXF, su SHA-256 y el convertidor, `dxf_sha256`, `inventory` por capa con entidades por tipo, vértices con z y rango de cotas, `suggested` con las excluidas y por qué, `layers` y `layers_from`, `counts` de lo usado, `method`, `cell_m`, `grid`, `crs` con `from: "case"|"detected"` y la detección, `offset`, `coverage_m`, `area_m2`, `footprint`), `fuse` (la base con su descripción y los SHA-256 de la ventana y del archivo, `feather_m`, `base_dz` y su modo, `edge`: plano − base en las tres celdas del borde, mediana, p10 y p90), `surface` (CRS, celda, tamaño, límites, rango de cotas, SHA-256 de la banda z), `overlay` y `sections` (por sección del tramo: puntos, `outside` y `cad_share`).

**Valores:** `cad_area` (m²), `cell`, `z_min`, `z_max`, `cad_z_min` y, con base, `feather`, `base_dz`, `edge_dz_median` y `edge_dz_sigma`. Además, `result.cad.swap { mode, applied, detected, from, basis, candidates }`, `cad.inventory[].blocks { count, withZ, from, mismatch, names, tags }` y `polyfaceFaces`, `cad.counts` con `blocks`, `lines_used` y `zero_z`, `fuse.edge` con `sigma` y `ring_m`, `fuse.base_dz_proposed` y `fuse.survey` con `format`, `surface`, `faces` y `method`.

**Alertas:** `no_terrain_layers` (las capas no tienen caras, polilíneas ni puntos con cota: la corrida termina con `surface: null` y el inventario, para elegir capas; `profiles` no corta de ella), `layers_suggested`, `crs_detected`, `datum_shift_approx`, `method_fallback` (TIN pedido sin caras), `cell_enlarged`, `cad_outliers` (vértices lejos de la extensión robusta de koi-flow, que descarta el 0,4 % extremo), `cad_xy_swapped` (el plano parece tener X e Y intercambiadas y el caso dice `false`), `cad_xy_swapped_auto`, `cad_zero_z_ignored`, `cad_blocks_used`, `cad_blocks_without_z`, `cad_block_z_mismatch`, `cad_polyface_unread`, `base_dz_proposed`, `survey_surface_chosen`, `cad_lines_ignored`, `text_elevations_ignored`, `base_surface_dem` (la base es GLO-30, un modelo de superficie de 30 m), `base_partial`, `vertical_mismatch` (|mediana de plano − base en el borde| > 1 m sin `base_dz`), `partial_coverage` (secciones que salen de la superficie fusionada) y `sections_outside_cad` (secciones que no tocan el plano). `quality` es `verify` con `layers_suggested`, `crs_detected`, `datum_shift_approx`, `vertical_mismatch`, `partial_coverage`, `sections_outside_cad`, `cad_xy_swapped`, `cad_xy_swapped_auto`, `cad_block_z_mismatch` o `method_fallback`.

**Visor** (`nxh map`, modo **Terreno**; 0.15.0 agrega el atributo de cota de los bloques, CRS geográfico y EPSG libre, el selector del orden X/Y con su justificación, la base «levantamiento» (XYZ/CSV/XLSX/LandXML) con subida de bases (`POST /api/terrain/base`: .tif, .tiff, .csv, .txt, .xyz, .xlsx, .xml hasta 64 MB, en `.nxh/inputs/`), el sesgo propuesto con su dispersión y botón «Usar», y el modo de corte «solo el cauce del plano; fuera, la sección existente» con transición): subir el DWG o DXF (queda en `.nxh/inputs/` con su huella); el inventario de capas con casillas (marcadas las sugeridas; las excluidas dicen por qué); el CRS detectado con los husos probados y su distancia al sitio, y un selector (automático, EPSG, o huso + hemisferio + datum); método, celda, radio de cobertura y textos de cota; una vista previa en el mapa (huella de una superficie gruesa, curvas y puntos de las capas elegidas); el ajuste dx, dy, dz con números o arrastrando el marcador del plano (la vista previa se mueve en vivo); la base, la franja, el desplazamiento de la base y el margen. «Construir superficie» escribe `inputs.terrain`, corre la op (si falla, el caso queda como estaba) y muestra el sombreado, la huella, los valores, la procedencia, las alertas y cuánto de cada sección cae en el plano. La superficie se adopta con justificación (`adopted.terrain`) y «Cortar secciones desde la superficie» (todas o la elegida) corre `profiles` con `source: "terrain"` y escribe las secciones con su procedencia; después se editan en Geometría como cualquier otra (una edición a mano queda `manual` con `editedFrom`).

**Validación.** Con un plano sintético (cauce en V con pendiente; TIN de 3DFACE, curvas 3D y puntos, más capas que no son terreno) la superficie TIN reproduce el terreno a menos de 2 mm entre centros de celda y la de curvas y puntos a menos de 5 cm fuera del quiebre del fondo; los ajustes dx, dy, dz trasladan el plano exactamente; PSAD56 coincide con `aWGS84` de koi-flow y se invierte a menos de 1 mm; la fusión da el plano dentro, la base fuera y una mezcla lineal en la franja; las secciones cortadas reproducen el cauce. Un DWG generado con `accoreconsole` (SAVEAS) desde el DXF sintético se vuelve a convertir y da la misma superficie. En un plano real de batimetría (privado; malla TIN de 1.042 caras, UTM 18S) la superficie calza con el fondo de las secciones de un modelo HEC-RAS del mismo levantamiento (cota mínima a 0,1 m o menos en la mayoría de las secciones), y con el cauce del plano y las planicies del modelo el nivel en el puente queda a 3 cm del de HEC-RAS (a 8 cm o menos en el tramo). Con las planicies de GLO-30 el nivel baja 0,8 m: el modelo cierra sus secciones a cota 26 m en los extremos y GLO-30 abre una planicie baja; por eso las alertas `base_surface_dem` y `vertical_mismatch`, y la edición a mano de las secciones.

### 4.13 Mancha de inundación (lectura de una corrida `bridge`)

`flood(store, runId)` (`nxh flood`, `hydro_flood_extent`, `GET /api/flood?id=` del visor) dibuja hasta dónde llega el agua de una corrida `bridge` cuyas secciones vienen del tramo (`fromReach`, §4.11). **No calcula hidráulica**: toma de la corrida el nivel de cada sección (`cases[].profile[].wse`) y lo corta contra el terreno de esa misma sección, con el tramo de la **instantánea del caso de la corrida** (`case.snapshot.json`), de modo que la mancha siempre corresponde a la corrida aunque el caso haya cambiado después.

- Por caso de caudal (`design`, `verification`) y por sección: `wse` (el de la corrida, sin tocar), `depth` (nivel menos el punto más bajo), `topWidth`, `V` y `Fr` medios de la sección, y `wet`: los tramos de la sección bajo el nivel (`s0`, `s1`, `width`, `depth`, `coords` en WGS84). `main` marca el tramo que contiene el punto más bajo (el cauce); los demás son zonas bajo el nivel separadas del cauce por terreno más alto, que el modelo 1D cuenta como mojadas.
- `polygon` (WGS84) une los bordes del tramo `main` de cada sección, la ribera izquierda hacia aguas abajo y la derecha de vuelta, con rectas; `area_m2` es su superficie. **Entre secciones es una interpolación de un resultado 1D, no un modelo 2D**: `method` lo dice y quien lo informe debe decirlo.
- `open: { left, right }`: el agua llega al extremo del terreno levantado de la sección; el borde real queda más afuera y no se conoce (nota `open_section`).
- `mapping`: `line` cuando la abscisa `s` de los puntos es la distancia a lo largo de la línea de la sección desde su primer vértice (secciones cortadas del DEM, de un levantamiento o de la superficie CAD, y las demás cuando sus puntos caben en la línea); `scaled` cuando no caben (p. ej. estaciones de HEC-RAS): se reparten proporcionalmente sobre la línea, como hace RAS Mapper, y queda la nota `mapping_scaled`.
- Sin mancha, con el motivo en `error.message`: corrida que no es `bridge`, que falló o no está íntegra, o cuyas secciones se escribieron en `inputs.bridge` (sin líneas en el mapa).
- `floodGeoJson(extent)`: un polígono por caso (`role: "extent"`) y una línea por tramo mojado (`role: "wet"`), con sus valores como propiedades.

En el visor (modo **Estructura**, puente) la mancha de la corrida elegida se dibuja bajo el tramo: el contorno, y sobre cada sección su tramo mojado con el color de la velocidad media (< 1, 1–2, 2–3, 3–4, > 4 m/s), las zonas separadas con trazo segmentado y un círculo rojo donde la sección queda corta. Se elige el caso de caudal o «no mostrar».

**Validación.** En un tramo sintético trapezoidal (talud 1:5, fondo de 20 m) el ancho mojado de cada sección es 20 + 10·h con el nivel de la corrida, los bordes caen en el mapa a menos de 2 cm de su posición exacta y la superficie del contorno coincide con la regla del trapecio sobre los anchos (`test/flood.test.js`).

### 4.14 `export_hecras`

- **No calcula.** Lee lo mismo que `bridge` (secciones del caso o del tramo con `fromReach`, caudales adoptados o manuales, `profiles`) y deja en la corrida un proyecto HEC-RAS 6 de flujo permanente en texto: `<nombre>.prj`, `.g01` (geometría), `.f01` (caudales y condición de borde) y `.p01` (plan). Solo casos de puente.
- **Geometría:** un río y un tramo (`hecrasModel.river`/`reach`, o `Cauce`/`Tramo`). Cada sección con sus puntos, riberas (sin riberas, los extremos de la sección), n (izquierda/cauce/derecha, o por estaciones), áreas inefectivas, distancias a la sección siguiente (`lengths` o la distancia entre estaciones) y `Exp/Cntr`. Las estaciones de río (RS) decrecen hacia aguas abajo: las del modelo de origen si todas las secciones vienen de HEC-RAS; si no, largo del tramo − estación. Con el tramo dibujado en el mapa van la línea del río y las líneas de corte en UTM WGS84 del huso del eje (`result.hecras.crs`).
- **Puente:** nodo de puente entre dos secciones, con el tablero (perfil `deck`, o bajo viga y rasante a todo el ancho), las pilas (estación y ancho) y `deckWidth_m` (o el largo de las pilas, o 10 m: `deck_width_assumed`). Si la sección del puente copia a la de aguas arriba (caso importado de HEC-RAS), sus vecinas son las secciones que lo limitan; si trae su propio terreno, se escribe dos veces, justo aguas arriba y justo aguas abajo del tablero (`bridge_faces_copied`). Los otros puentes del tramo (`otherBridge`) van igual.
- **Caudales:** un perfil por caso: `Diseno T=…`, `Verif T=…` y cada uno de `profiles`, con el caudal en la sección de más aguas arriba. Borde de aguas abajo: cota conocida o altura normal con la pendiente dada (o la media del lecho). El plan sale subcrítico salvo `regime: "super"` (`regime_subcritical`), con el método de pendiente de fricción del caso.
- **No viaja:** forma de las pilas, estribos, lecho y socavación (`pier_shape_not_exported`, `abutments_not_exported`), ni resultado alguno: HEC-RAS calcula los suyos, que sirven de contraste independiente (`hecrasCheck`, §4.8).
- La op relee los archivos con el importador (mismas secciones, puntos y caudales) antes de entregarlos. `result.hecras`: `project`, `files`, `river`, `reach`, `crs`, `nodes[] { rs, kind: xs | bridge | otherBridge, station, name, face?, points? }`, `profiles[] { name, Q }`, `downstream`.
- Probado en HEC-RAS 6.6 (controlador COM, `scripts/hecras-run.ps1`): el proyecto exportado del río Damas en la Ruta 5 (14 secciones, 2 puentes) abre, calcula sin errores y sus niveles difieren de los de `bridge` en 1,5 cm o menos, y con cuatro perfiles (200 a 800 m³/s) en 1,7 cm o menos; un caso sintético con sección de puente propia (tablero de 10 m supuesto), distancias de planicie distintas y cuatro perfiles también calcula, con diferencias de hasta 5,5 cm.
- **Visor:** `POST /api/export/hecras` corre la op y `GET /api/export/file?id=<runId>&name=<archivo>` entrega cada archivo de esa corrida.

## 5. Respuesta de `run`

```json
{
  "ok": true,
  "runId": "…",
  "status": "ok",
  "manifestPath": "…/run_manifest.json",
  "result": { "op": "normal_depth", "values": [ … ], "warnings": [] }
}
```

Una op puede agregar `tables` (tablas con su unidad y fuente, por ejemplo la IDF) y otros campos propios que se describen en su sección de §4.

Cada elemento de `values` describe **un número citable**:

| Campo | Significado |
|---|---|
| `id` | Identificador estable dentro de la op (por ejemplo `wse`). Es lo que lee `nxh query` |
| `label` | Nombre legible en español |
| `value`, `unit` | El valor y su unidad (SI) |
| `method` | Método o fórmula |
| `source` | Tabla o cláusula normativa si existe; si no, el módulo y la función del motor que lo calculó |
| `inputs` | Los insumos de los que depende |
| `assumptions` | Supuestos explícitos |

## 6. Errores

Un caso inválido devuelve `{ "ok": false, "errors": [{ "path": "structure.type", "message": "…" }] }` con código 2.

Una op que falla devuelve `{ "ok": false, "runId": "…", "status": "failed", "error": { "message": "…" } }` con código 1, y la corrida queda en el almacén.

## 7. Externos

- **koi-flow** está fijado como submódulo en `vendor/koi-flow`. El manifiesto registra el commit en uso y si coincide con el fijado.
- **Paquete `nodex-hydro` (pip):** lleva nxh y koi-flow (`js/`, `lib/`, `wasm/`, `data/`) con el mismo orden de carpetas que el repo. Como esa copia no tiene git, trae el commit de koi-flow en `vendor/koi-flow/KOI_COMMIT` y el manifiesto lo registra igual. El paquete fija `NXH_PYTHON` al intérprete donde está instalado. `nxh locate` entrega la ruta del CLI y ese intérprete a una aplicación que corre nxh con su propio Node.
- **AutoCAD** (opcional, `terrain` con un DWG): `accoreconsole.exe` (ruta en `NXH_ACCORECONSOLE`, o la carpeta `AutoCAD 20xx` más nueva de Program Files\Autodesk). Sin él, el DWG se exporta a DXF en el CAD. El resultado registra la versión de AutoCAD de cada conversión.
- **Python** (`watershed`, `profiles` con DEM y `terrain` con base `dem` o `project_dem`): pysheds, rasterio, shapely y pyproj, con las versiones de `engine/py/requirements.txt`. El motor usa `NXH_PYTHON` si está definido; si no, `.venv` del repo; si no, `python`. El manifiesto registra la versión de Python y de cada paquete.
- **Copernicus DEM GLO-30** se lee desde AWS Open Data y se guarda en `<carpeta del caso>/.nxh/cache/`. El resultado lleva su atribución.
- **Datos DGA** (`stations`, `streamflow`, `rainfall.dgaStation`): el motor los descarga solo, sin intervención.
  - **Historia:** compilación CR2 de los registros DGA (`cr2_prDaily_2020`, `cr2_qflxDaily_2020`, hasta marzo de 2020), un ZIP por variable desde https://www.cr2.cl.
  - **Actualización:** Explorador Climático CR2 (https://explorador.cr2.cl), por estación. La lluvia llega al presente; el caudal ahí termina a mediados de 2020 y viene redondeado a 0,1 m³/s.
  - **Unión:** CR2 manda en cada día que tiene; el Explorador completa los días que faltan. Donde ambos tienen dato se mide la coincidencia y se informa.
  - **Caché:** `$NXH_CACHE` o `~/.nxh/cache/dga/`. El ZIP de CR2 se baja una vez; la serie del Explorador se renueva cada 30 días. El manifiesto registra archivo, SHA-256, fecha de descarga y días aportados por cada fuente.
  - **No se usan** el portal SNIA de la DGA (exige reCAPTCHA) ni su red en tiempo real (exige cuenta). Por eso no hay caudales diarios posteriores a 2020.
- Desde aquí koi-flow no se modifica. Una corrección suya se hace en su repo y llega aquí subiendo el commit fijado.

## 8. Registro de cambios

- **0.20.1** (2026-12-18):
  - `report`: la memoria lleva figuras dibujadas con los números de las corridas adoptadas (§4.9): cuantiles de la estación, caudal por método, curva de desempeño de la alcantarilla, eje hidráulico del tramo y sección del puente. Entran al DOCX y a los bloques; ningún resultado cambia.
- **0.20.0** (2026-12-18):
  - `report` deja también `memoria.blocks.json` y sus figuras: la memoria hidráulica como bloques neutros para la memoria de la obra (§4.9). El DOCX no cambia.
- **0.19.0** (2026-12-18):
  - `bridge`: distancias por planicie izquierda, cauce y planicie derecha (`sections[].lengths`), ponderadas por caudal como HEC-RAS; `Cc` y `Ce` por sección; más perfiles de caudal (`profiles` → `result.profiles`); `profile[].reach`; `deckWidth_m`. También en las secciones de `inputs.reach`. Sin esos campos el resultado no cambia.
  - Op `export_hecras` (§4.14), `nxh export hecras`, `hydro_export_hecras` y el botón del visor.
  - `nxh import hecras` trae las distancias de planicie, los Cc/Ce por sección, el ancho del tablero y los demás perfiles del archivo de flujo (antes iban a `notes`).
  - Mancha (§4.13) y memoria incluyen los perfiles adicionales. Visor: editor de distancias, coeficientes, perfiles y régimen.
- **0.18.0** (2026-12-18):
  - `bridge`: cada fila de `cases[].profile[]` agrega `crit`, `Sf`, `A`, `W`, `R`, `alpha` y `zones` (planicie izquierda, cauce, planicie derecha), §4.8. Solo agrega: los niveles no cambian.
  - Visor `nxh map` ordenado como HEC-RAS: Geometría, Caudales, Plan y Resultados; editor de sección con tabla estación–cota (se pega desde una planilla), riberas, n por subsección y áreas inefectivas; tablas de resultados (resumen por sección y perfil, detalle de la sección con el reparto planicie/cauce, avisos); nivel crítico en el gráfico de la sección. La API del visor no cambia.
- **0.17.0** (2026-12-18):
  - Corridas por caso: los casos de una carpeta comparten el almacén y cada uno ve solo sus corridas. `runs list` trae `case` por corrida y, con `--case`, lista las de ese caso (`otherCases`, `--all`); `case status` (`latest`, `runCount`, memoria), `nxh streams` y `nxh map` (corridas de cuenca, de estructura y de terreno) ya no ofrecen las de otro caso. `adopt` de una corrida de otro caso sigue permitido y lo dice (`fromCase`, `warnings`).
  - Mancha de inundación (§4.13): `nxh flood`, `hydro_flood_extent`, `floodGeoJson` y la capa del visor.
  - Cambia una respuesta: `runs list --case` y `hydro_list_runs` con `case` dejan de incluir las corridas de otros casos (antes todas las del almacén). Lo demás solo agrega.
- **0.16.0** (2026-12-01):
  - CLI `nxh case set`: fija o elimina un campo del caso (`name`, `structure.*`, `site`, `inputs.<op>…`), validado y con `--dry-run`. Para editores de entradas como el panel de opennodex.
  - `nxh run --progress`: avance de la op en la salida de error, una línea JSON por paso (§1). Los workers de Python lo informan con líneas `NXH_PROGRESS` y escriben su salida de error en UTF-8.
  - `nxh case status`: cada etapa trae `inputs`, los campos del caso que lee.
  - MCP: `hydro_case_status`, `hydro_adopt`, `hydro_streams`, `hydro_import_hecras`, `hydro_reach_apply` y `hydro_case_set`.
  - Solo agrega: las respuestas y los casos anteriores no cambian.
- **0.15.0** (2026-12-01):
  - `watershed`: quemado del DEM (`burn`, desde GeoJSON, el eje del tramo o un KML/KMZ/shapefile) y roturas de terraplén (`breach`), solo para el ruteo, con `dem_burned`, `result.conditioning` y `burn.geojson`. `nxh streams` y el visor calculan la red D8 de corridas anteriores sin tocarlas (`.nxh/derived/streams/`).
  - `bridge`: pendiente de fricción por conducción media por defecto (`frictionSlope`, koi-flow `cebda18`), contraste de niveles con HEC-RAS (`hecrasCheck`; `no_hecras_check` solo sin contraste) y contraste de socavación FHWA HEC-18 (5.ª ed.), que no reemplaza al MC-V3. `nxh import hecras --results` lee los niveles de la exportación GIS de HEC-RAS.
  - `terrain`: bloques con cota, mallas policara, LINE 3D y cotas con rótulo; orden X/Y detectado (`swapXY`); cualquier huso, planos en grados y más EPSG; sesgo vertical propuesto con su dispersión, nunca aplicado solo; bases LandXML; `surface.tif` con la banda `z_cad`.
  - `profiles`: `terrain.mode: "splice"` empalma el cauce del plano en las secciones existentes y conserva sus planicies, con el escalón de cada borde.
  - Visor: diseño adaptable a ventanas angostas (desde ~360 px) y panel lateral plegable.
  - CLI para clientes como opennodex: `nxh adopt` (con `--dry-run`), `nxh case new`, `nxh case status` y `nxh map --port 0`.
- **0.14.0** (2026-12-01):
  - Op `terrain` (§4.12): superficie del cauce desde un plano CAD (DWG convertido con la consola de AutoCAD y guardado en `.nxh/cad/` con su huella, o DXF), con los módulos de batimetría de koi-flow (`js/koi/bati`): inventario por capa, capas sugeridas, TIN o curvas y puntos, CRS y datum (WGS84, SIRGAS, PSAD56, SAD69) detectados o elegidos, ajuste a mano dx, dy, dz, cobertura real del plano y fusión con GLO-30, el DEM del proyecto o un levantamiento (franja de mezcla y desplazamiento vertical de la base). GeoTIFF de dos bandas, huella y sombreado en la corrida.
  - `profiles` acepta `source: "terrain"` (§4.11): corta las secciones de la superficie de una corrida `terrain` (o de `adopted.terrain`); las secciones quedan `source: "terrain"` con la procedencia del plano y de ambas corridas. `bridge` y `culvert` agregan `sections_terrain_base`. Nueva clave de adopción `adopted.terrain`.
  - `nxh import hecras --to-reach`: pares GIS (norte, este) intercambiados, línea del río invertida respecto de las estaciones y puentes ubicados entre las líneas de corte vecinas (antes, por la estación del modelo sobre el eje).
  - `nxh map`: modo Terreno (§4.12); la subida acepta `.dwg` y `.dxf` (hasta 64 MB); `/api/adopt` adopta también corridas `terrain`.
  - Campos opcionales: los casos anteriores no cambian.

- **0.13.0** (2026-12-01):
  - `inputs.reach` (§4.11): eje y secciones del tramo dibujados en el mapa, con la fuente y la procedencia de cada geometría. Op `profiles`: perfiles cortados del DEM (GLO-30 del mismo caché que `watershed`, o el del proyecto; marcados `layoutOnly` con un DEM de superficie) o de un levantamiento (CSV, XLSX, KML/KMZ, shapefile).
  - `bridge` acepta `fromReach: { bridgeSection }` y `culvert` `fromReach: { station, tailwaterSection? }`: leen las secciones del tramo al correr, con las alertas `sections_surface_dem`, `section_geometry_stale` y `sections_manual`; la alcantarilla entrega la carga a la entrada como cota (`hw_elev_<caso>`). `bridge` agrega `profile[].bed`. `report` revisa el tramo en la cadena (`stale_run`) y muestra la procedencia de las secciones.
  - Importación de KML, KMZ y shapefiles (eje, secciones, puntos topográficos, exutorio y cuenca, con archivo, capa, elemento y CRS en el caso) y de las líneas de corte GIS de un modelo HEC-RAS (`nxh import hecras --to-reach`). CLI `nxh reach apply`.
  - `nxh map`: modos Tramo y Estructura (§1, §4.11); `/api/adopt` adopta también corridas de puente y alcantarilla.
  - Campos opcionales: los casos anteriores no cambian.


- **0.12.0** (2026-12-01):
  - `watershed` entrega la red D8 del DEM de la ventana de ruteo final (`streams.geojson`, rol `streams`, y `result.network` con el umbral adaptativo y la ventana), también en modo `boundary`.
  - `inputs.watershed.outlet` acepta `window_km` y `window_center`: exutorio fijado por el ingeniero sobre una celda de cauce de la red, ruteado con la misma ventana, sin snap y sin `snap_ambiguous`; falla si el punto no está sobre un cauce. Campo opcional: los casos anteriores no cambian.
  - CLI `nxh map` (§1): visor local de la red del DEM y la cuenca para fijar el exutorio con un clic y adoptar la cuenca.

- **0.11.1** (2026-12-01):
  - `design_flow`: un Tc de más de 24 h ya no hace fallar la op: los métodos que leen la IDF en Tc quedan fuera de alcance (`tc_beyond_idf`) y una estación fluviométrica gobierna igual (antes una cuenca grande y plana con estación en el sitio quedaba sin caudal). `daily_from_p24` solo cuando se calculó Verni-King o DGA-AC (`dga.zone` puede estar solo por el α de la estación).
  - `watershed`: alerta `window_unstable` cuando la cuenca se achica al ampliar la ventana (en valles planos con bosque, el delineado GLO-30 puede perder el río en la ventana mayor y quedarse con una cuenca local de pocos km² sin otra alerta que las de terreno plano).
  - `report`: la cuenca importada (modo `boundary`) se describe como polígono importado, con la cuenca del DEM como contraste.
  - CLI `nxh import hecras` (§1).

- **0.11.0** (2026-12-01):
  - `bridge` contrastado con HEC-RAS en cuatro puentes reales: queda a 4 cm o menos en el nivel. Respeta `downstream.slope` (antes la ignoraba), acepta puentes gemelos (`otherBridge`), tablero con bajo viga variable, n por estaciones y áreas inefectivas. Importador de modelos HEC-RAS en texto (`engine/src/import/hecras.js`).
  - `culvert` contrastado con HEC-RAS 6.6 en 182 caudales (He a 3,5 % o menos): control de salida con el perfil en el conducto, carga crítica a la entrada en pendiente fuerte con salida libre (`outlet_critical_inlet`), pendiente de la entrada biselada y velocidad de salida en pendiente fuerte.
  - `watershed` entrega la curva hipsométrica; `design_flow` usa el área pluvial bajo la línea de nieves (DGA §2.2) en los métodos DGA y suma el hidrograma tipo Gray, la racional de la DGA y la transposición regional desde varias estaciones. Linsley y Gray usan la pendiente media de la cuenca (DGA §2.1). Verni-King usa el factor de frecuencia de su región. Sin reducción areal (no la prescriben el MC ni la DGA).
  - Op `export_koi` (§4.10). La memoria muestra la línea de nieves, el área por método, Gray y el método regional.
  - koi-flow fijado en `929fd7b`: c del cajón con aletas 30–75°, Ke del cajón con muros paralelos (HDS-5), velocidad de salida en control de salida al tirante máx(dc, TW) y n = 0,012 en cajones (MC-V3 Tabla 3.703.304.B).
- **0.10.0** (2026-12-01): alcance de cada método y fórmula de Tc según el MC-V3 y la DGA (1995): fuera de alcance no se usan (`result.scope`); el hidrograma sintético no se calcula con un embalse en el cauce salvo declaración del ingeniero, y usa el Tc de California (DGA §2.3); Verni-King y DGA-AC solo hasta T = 100. La memoria muestra el alcance.
- **0.9.0** (2026-12-01): `design_flow` con estación fluviométrica (`gauge`, 3.702.3): cuantiles de una corrida `streamflow` adoptada o publicados, factor a instantáneo y transposición por área; gobierna cuando se da. Reproduce el caso dorado S17. `report` agrega el capítulo de la estación y la revisa en la cadena.
- **0.8.1** (2026-12-01): `watershed` calcula la pendiente de Taylor–Schwarz sin los tramos del cauce a cota constante (antes un embalse aplanado por el DEM la hacía colapsar: Pupío 0,0008 → 0,078 m/m), con `channel_flat_length`, `channel_slope_ts_all` y la alerta `channel_flat_reach`.
- **0.8.0** (2026-12-01): op `report` (memoria hidráulica DOCX desde las corridas adoptadas, sin recalcular; borrador si la cadena no calza). Nuevas claves de adopción: `adopted.culvert` y `adopted.bridge`.
- **0.7.1** (2026-12-01): `bridge` acepta n por subsección (`{ left, channel, right }` con `sections[].banks`); koi-flow fijado en `c841438`, que agrega la rugosidad compuesta al remanso.
- **0.7.0** (2026-12-01): op `bridge` (eje 1D con presión y vertedero, revancha, socavación general, en pilas y en estribos). Tablas de 3.707.4 en `engine/data/mc-v3-2019.json`.
- **0.6.0** (2026-12-01): op `culvert` (HDS-5 según MC-V3 3.703.3, verificaciones de He, velocidad, diámetro mínimo y clase; caudales desde una corrida `design_flow` adoptada). Tablas de 3.703 en `engine/data/mc-v3-2019.json`.
- **0.5.0** (2026-12-01): op `design_flow` (Tc, Racional, hidrograma unitario sintético Linsley, contraste Verni-King y DGA-AC; cuenca desde una corrida adoptada).
- **0.4.0** (2026-12-01): ops `stations` y `streamflow`; `rainfall.dgaStation`; descarga automática de datos DGA (CR2 + Explorador).
- **0.3.0** (2026-12-01): ops `return_period` y `rainfall`; `result.tables`. Tablas del MC-V3 2019 en `engine/data/`.
- **0.2.0** (2026-12-01): op `watershed`; archivos de resultado en `outputs`; externo Python. El formato del caso no cambia (`hidro/0.1`).
- **0.1.0** (2026-12-01): primera versión. Caso, manifiesto, `capabilities`, `validate`, `runs`, `query` y la op `normal_depth`.
