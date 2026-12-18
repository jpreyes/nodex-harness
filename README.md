# nodex-harness

Harness de ingeniería civil: un solo entorno donde un ingeniero, con un agente, pasa del sitio de la obra a la memoria de cálculo con cada número trazado a la corrida que lo produjo.

Este repo **integra** motores que viven en sus propios repos y **no los modifica**. Los consume por su contrato público (CLI, paquete o formato de archivo) con una versión fijada.

| Dominio | Motor externo | Cómo se consume |
|---|---|---|
| Estructuras (FEM, diseño, SHM) | opennodex / nodex | `onx` y el paquete `opennodex` de PyPI |
| Hidrología e hidráulica | koi-flow (AGPL-3.0) | Motores JS headless, en una versión fijada |
| CAE de sólidos | FieldCraft, SolidCraft | Formatos de archivo y CLI |

## Primera etapa: harness hidráulico

Del punto en el mapa a la memoria hidráulica, según el Manual de Carreteras (MC-V3) y la DGA:

1. Cuenca en cualquier punto (GLO-30, snap interactivo, morfometría sobre el raster).
2. Datos pluviométricos y fluviométricos, y período de retorno según el tipo de obra.
3. Caudal de diseño con selector de método normado; el ingeniero adopta con justificación.
4. Alcantarilla y puente: hidráulica, verificaciones y socavación.
5. Memoria hidráulica que lee los resultados adoptados, sin recalcular, y cita norma y corrida.

## Reglas

- El harness pide, registra y muestra; los cálculos los hacen los motores.
- Ningún número sin la corrida que lo produjo (`runId`).
- Los criterios los decide el código; la norma se cita.
- Los motores externos no se modifican desde aquí.

## Uso

Requiere Node 20 o superior, git y, para la cuenca, Python 3.11 o superior.

```
git clone --recurse-submodules https://github.com/jpreyes/nodex-harness
cd nodex-harness
python -m venv .venv
.venv/Scripts/python -m pip install -r engine/py/requirements.txt   # en Linux o macOS: .venv/bin/python
npm test
node cli/nxh.js capabilities
node cli/nxh.js run normal_depth examples/canal-rectangular.hidro.json
node cli/nxh.js run watershed examples/puente-pupio.hidro.json
node cli/nxh.js map examples/puente-pupio.hidro.json            # red del DEM, cuenca, exutorio, tramo y estructura en el navegador
node cli/nxh.js run return_period examples/puente-pupio.hidro.json
node cli/nxh.js run rainfall examples/puente-pupio.hidro.json
node cli/nxh.js run stations examples/puente-pupio.hidro.json
node cli/nxh.js run streamflow examples/puente-pupio.hidro.json
node cli/nxh.js import hecras modelo.g01 --flow modelo.f01 --bridge 452 --out puente.hidro.json
node cli/nxh.js import hecras modelo.g01 --flow modelo.f01 --to-reach --crs EPSG:32719 --out puente.hidro.json
node cli/nxh.js run terrain puente.hidro.json                    # superficie del cauce desde un plano CAD (DWG/DXF) fusionada con el DEM
node cli/nxh.js run profiles puente.hidro.json                   # perfiles de las secciones del tramo (DEM, levantamiento o superficie CAD)
node cli/nxh.js reach apply <runId> --case puente.hidro.json     # los puntos de esa corrida al tramo, con su procedencia
node cli/nxh.js case new puente.hidro.json --name "Puente X" --type bridge --lon -71.07 --lat -31.95   # caso mínimo
node cli/nxh.js adopt watershed <runId> --case puente.hidro.json --justification "…"              # adoptar una corrida
node cli/nxh.js case status puente.hidro.json                       # la cadena adoptada, etapa por etapa
node cli/nxh.js case set puente.hidro.json inputs.return_period --value '{"culvertClass":"large"}' --dry-run   # editar un campo
node cli/nxh.js run watershed puente.hidro.json --progress          # con el avance de cada paso en la salida de error
node cli/nxh.js streams puente.hidro.json                           # red D8 de corridas de cuenca anteriores
```

Para el caudal de diseño, el ingeniero adopta la cuenca en el caso (`adopted.watershed` con el `runId` de la corrida de cuenca y una justificación) y corre `design_flow`. La op aplica el método que el MC-V3 asigna según el área (Racional bajo 25 km², hidrograma unitario sintético tipo Linsley entre 25 y 4.500 km²), calcula el Tc con las cuatro fórmulas de la Tabla 3.702.501.A y muestra Verni-King y DGA-AC como contraste. El caudal de diseño lo adopta el ingeniero.

La alcantarilla se verifica con `culvert`, que lee los caudales de diseño y verificación de la corrida `design_flow` adoptada (`adopted.design_flow`). Calcula la carga a la entrada por control de entrada (polinomios de la FHWA, Tabla 3.703.303.A) y de salida, la velocidad de salida y las verificaciones del MC-V3: He máximo (Tabla 3.703.301.A, SAP − 0,30 m), velocidad (Tabla 3.703.301.B), diámetro mínimo y clase de alcantarilla. Ejemplo sin cuenca: `node cli/nxh.js run culvert examples/alcantarilla-cajon.hidro.json`.

El puente se verifica con `bridge`: eje hidráulico 1D por paso estándar entre las secciones del cauce (con presión y vertedero si el agua toca el tablero), revancha bajo viga de 1,0 m en diseño y 0,30 m en verificación, y socavación general (Lischtvan-Lebediev y Neill), en pilas y en estribos con el mismo T, según 3.707.4. Ejemplo: `node cli/nxh.js run bridge examples/puente-valle.hidro.json`. La pendiente de fricción es por conducción media, como HEC-RAS. Con `hecrasCheck` el nivel se contrasta con el de HEC-RAS (`nxh import hecras --results <modelo.RASexport.sdf>` lo llena desde la exportación GIS), y la socavación se contrasta con FHWA HEC-18 (5.ª ed.) sin reemplazar al MC-V3.

La memoria hidráulica sale con `report`: lee las corridas adoptadas en el caso (`adopted.watershed`, `adopted.design_flow` y `adopted.culvert` o `adopted.bridge`, cada una con su justificación), comprueba que formen una cadena y que el caso no haya cambiado después de correrlas, y escribe `memoria.docx` en la corrida sin recalcular nada. Si la cadena no calza, la memoria sale marcada como BORRADOR con lo que hay que rehacer.

La op `watershed` delinea la cuenca en el punto del caso sobre Copernicus GLO-30, que descarga la primera vez y guarda en `<carpeta del caso>/.nxh/cache/`. También acepta el DEM del proyecto o un polígono dibujado. Entrega los cauces candidatos del snap y marca la cuenca "por verificar" cuando el resultado depende de una decisión del ingeniero (ver §4.1 del contrato).

Los cauces del DEM no siempre calzan con el río real, y el exutorio de la cuenca tiene que estar sobre una línea de flujo del DEM. Cada corrida de cuenca deja la red D8 del DEM en `streams.geojson`, y `nxh map <caso>` la muestra sobre la imagen satelital junto con la cuenca, el cauce principal y el exutorio. El ingeniero hace clic sobre una línea de flujo del DEM, ve su área aportante y fija ahí el exutorio: el visor escribe `inputs.watershed.outlet` con la ventana de ruteo de esa red (`window_km`, `window_center`), así que la nueva corrida usa la misma red D8, sin snap. Si el punto no está sobre un cauce, la corrida falla y el caso queda como estaba. Desde el mismo visor se adopta la cuenca con su justificación. El servidor escucha solo en 127.0.0.1 y no escribe nada fuera del caso y de sus corridas.

**Red de corridas anteriores y DEM quemado.** Si una corrida de cuenca es anterior a `streams.geojson`, el visor (botón «Calcular la red D8 de esta corrida») o `nxh streams <caso>` calcula su red para la misma ventana del DEM, sin tocar la corrida: queda aparte, en `.nxh/derived/streams/`, y sobre ella se fija el exutorio (una corrida nueva). Cuando GLO-30 desvía el río en un valle plano o en un terraplén de camino, el panel «Condicionar el DEM» deja dibujar o importar (KML/KMZ/shape/GeoJSON, o el eje del tramo) una línea para quemar en el DEM (`inputs.watershed.burn`, 5 m por defecto) o marcar roturas donde están las alcantarillas y puentes (`inputs.watershed.breach`), y recalcular. Solo cambia el ruteo: la corrida lo registra con la alerta `dem_burned` y `burn.geojson`.

**Tramo y estructura en el mapa.** En `nxh map <caso>`, el modo **Tramo** deja dibujar el eje del cauce (de aguas arriba a aguas abajo, con su sentido y estaciones), colocar secciones perpendiculares cada N m o una a una, moverlas, girarlas y alargarlas, y darles geometría: cortada del DEM (GLO-30 o el del proyecto; con un DEM de superficie queda marcada «solo trazado», porque no ve el cauce bajo el agua), de un levantamiento (CSV o XLSX con x, y, z en UTM o lon, lat, z; o los puntos de un KML/KMZ/shapefile), de un modelo HEC-RAS (sobre sus líneas de corte GIS o sobre el eje por estación) o a mano en una tabla. En el gráfico de cada sección se fijan los bancos con un clic, el n por subsección y las áreas inefectivas. El botón «Importar KMZ/KML/shape» muestra las capas del archivo y deja usar cada una como eje, líneas de sección, puntos topográficos, exutorio (sobre un cauce del DEM) o cuenca. El modo **Estructura** llena el puente (sección del puente, bajo viga, rasante, pilas, estribos, lecho, borde aguas abajo) o la alcantarilla (estación en el eje, forma, dimensiones, entrada, SAP, sección de salida), con los caudales adoptados; «Correr» ejecuta `bridge` o `culvert` y muestra el perfil longitudinal, el nivel en cada sección, las verificaciones y las alertas, y la corrida se adopta con su justificación. Todo queda en el caso (`inputs.reach`, `inputs.bridge.fromReach`, `inputs.culvert.fromReach`), cada geometría con su procedencia (corrida, archivo con su huella, capa y CRS), y los archivos subidos en `.nxh/inputs/` (§4.11 del contrato).

**Batimetría desde planos CAD.** El modo **Terreno** de `nxh map` (y la op `terrain`, §4.12 del contrato) hace con un plano DWG o DXF lo que el panel de batimetría de koi-flow, con sus mismos módulos: sube el plano (un DWG se convierte a DXF con la consola de AutoCAD si está instalada, o `NXH_ACCORECONSOLE`; si no, hay que exportarlo a DXF), muestra el inventario de capas con las de terreno sugeridas, el sistema de coordenadas detectado (huso y datum: WGS84, SIRGAS, PSAD56, SAD69) y una vista previa del plano y su huella sobre la imagen; el ingeniero cambia lo que haga falta (capas, CRS, método TIN o curvas, celda, cobertura, ajuste dx, dy, dz con números o arrastrando el plano, base GLO-30 o DEM del proyecto, franja de mezcla y desplazamiento vertical de la base). «Construir superficie» deja en la corrida un GeoTIFF con la superficie fusionada (el plano dentro de su cobertura, la base en las planicies, mezcladas en el borde), su huella y un sombreado; «Cortar secciones desde la superficie» las escribe en el tramo con la procedencia del plano y de ambas corridas, y siguen editables a mano en el modo Tramo. El plano puede venir en cualquier huso UTM, en grados o con X e Y intercambiados (norte, este): el sistema y el orden se detectan contra el sitio y se pueden fijar a mano. Además de curvas, caras 3D y puntos, se leen líneas 3D, bloques de punto con su cota (atributo COTA/Z/ELEV o z de inserción) y mallas policara. Como el plano suele cubrir solo el cauce, «Cortar secciones» tiene un modo que reemplaza solo la parte de cada sección dentro del plano y conserva las planicies de la sección existente (HEC-RAS, levantamiento o a mano), informando el escalón en el borde. La base de las planicies puede ser GLO-30, un GeoTIFF del proyecto, puntos XYZ/CSV o un TIN LandXML. El desfase vertical entre plano y base se propone (mediana y dispersión en el borde), pero no se aplica sin que el ingeniero lo vea.

`return_period` lee la Tabla 3.702.2.B según el tipo de obra y la categoría de ruta. `rainfall` entrega la lluvia de diseño y la curva IDF con las tablas de 3.702.4 del MC-V3 2019 (36 estaciones pluviográficas, coeficientes de duración y de frecuencia, Bell bajo 1 h), o desde una serie diaria de una estación pluviométrica, por año hidrológico y con filtro de completitud. Las tablas están en `engine/data/mc-v3-2019.json`, extraídas del PDF del Manual con `scripts/extract-mc-tables.py`. La edición 2025 del Manual todavía no está revisada.

Los datos de la DGA se descargan solos: `stations` lista las estaciones pluviométricas y fluviométricas cercanas al sitio, `rainfall` acepta el código BNA de una estación pluviométrica (`dgaStation`) y `streamflow` hace el análisis de frecuencia de los caudales máximos de una estación fluviométrica. La historia viene de la compilación CR2 de los registros DGA (hasta marzo de 2020) y la actualización del Explorador Climático CR2; todo queda en `~/.nxh/cache/` con su procedencia en el manifiesto. Los caudales llegan a 2020: los posteriores solo están en el portal de la DGA, que exige reCAPTCHA.

Con una estación fluviométrica en el sitio o en una cuenca vecina, `design_flow` la usa y gobierna (3.702.3): toma los cuantiles de la corrida `streamflow` adoptada en `adopted.streamflow` (o cuantiles publicados con su fuente), los pasa a caudal instantáneo con un factor (o el α de la zona DGA-AC) y, si la estación no está en el sitio, los transpone por área con el exponente 0,88 de Verni-King. Así reproduce el caso dorado S17.

- La frontera del motor está en [`engine/contract/HIDRO-CONTRACT.md`](engine/contract/HIDRO-CONTRACT.md): el caso, el manifiesto de corrida y cada op.
- Cada corrida queda en `<carpeta del caso>/.nxh/runs/<runId>/`, con el caso exacto, el resultado y sus hashes.
- `nxh query <runId> <valueId>` lee un valor guardado sin volver a correr.
- `nxh flood <runId> --case <caso>` da la mancha de inundación de una corrida de puente (nivel de cada sección contra su terreno, unido entre secciones: interpolación 1D, no un modelo 2D); `--out` la escribe como GeoJSON. En `nxh map` se ve en el modo Estructura.
- `nxh export hecras <caso> --out <carpeta>` escribe el puente y su tramo como proyecto HEC-RAS de flujo permanente (.prj, .g01, .f01, .p01) con todos los perfiles de caudal, para abrirlo y calcularlo en HEC-RAS como contraste independiente.
- Varios casos en una carpeta comparten el almacén: `nxh runs list --case <caso>` y `nxh case status` muestran solo las corridas de ese caso.

**Desde Claude:** el repo trae `.mcp.json`, así que Claude Code abierto en esta carpeta ve las tools `hydro_*` (la primera vez pide aprobar el servidor `nxh`): correr ops, leer corridas y valores, ver la cadena adoptada (`hydro_case_status`), adoptar una corrida con justificación (`hydro_adopt`, con `dry_run` para ver el cambio antes), la red de corridas antiguas (`hydro_streams`), importar HEC-RAS (`hydro_import_hecras`) y pasar al tramo los puntos de una corrida `profiles` (`hydro_reach_apply`). En otra carpeta de trabajo:

```json
{ "mcpServers": { "nxh": { "command": "node", "args": ["<ruta>/nodex-harness/mcp/server.js"] } } }
```

### Paquete de Python (`nodex-hydro`)

`pypi/` arma un wheel que lleva nxh y koi-flow en el commit fijado. Node.js y las librerías de Python llegan como dependencias de pip. El paquete trae la orden `nxh`, el servidor MCP (`nxh mcp`) y la API `import nodex_hydro`.

```
python pypi/build_wheel.py --smoke   # wheel en pypi/dist; --smoke lo instala en un venv nuevo y corre nxh selftest
```

`pypi/harness/` arma `nodex-harness`, el harness completo en una instalación. Instala `nodex-hydro` y `opennodex` como dependencias, y agrega un comando (`nodex-harness`) y un servidor MCP con las herramientas de los dos motores. Habla con cada motor como proceso aparte y no importa el código de opennodex.

```
python pypi/harness/build_wheel.py --smoke   # wheel en pypi/dist; --smoke corre nodex-harness selftest en un venv nuevo
```

La publicación en PyPI la hace el workflow `pypi` (GitHub Actions, Trusted Publishing), con la entrada `package` para elegir cuál; los pasos están en [`pypi/PUBLISHING.md`](pypi/PUBLISHING.md).

## Estado

Harness hidráulico, contrato v0.19.0: almacén de corridas, CLI `nxh`, servidor MCP, koi-flow fijado como submódulo y las ops `normal_depth`, `watershed` (cuenca), `return_period`, `rainfall` (lluvia de diseño e IDF), `stations` y `streamflow` (datos DGA descargados solos) , `design_flow` (caudal de diseño), `culvert` (alcantarilla), `bridge` (puente), `terrain` (superficie del cauce desde un plano CAD), `profiles` (secciones del tramo), `report` (memoria hidráulica DOCX) y `export_koi` (el caso como proyecto koi-flow). La alcantarilla está contrastada con HEC-RAS 6.6 en una matriz de 182 caudales (§4.7 del contrato; `scripts/hecras-culvert-compare.mjs`). El puente está contrastado con HEC-RAS en cuatro puentes reales (nivel a 4 cm o menos, §4.8), y los modelos HEC-RAS en texto se importan con `nxh import hecras` (geometría y flujo permanente → `inputs.bridge` del caso, o al tramo con `--to-reach`). El tramo del cauce y sus secciones se trazan en el mapa con `nxh map` y la op `profiles` (§4.11), y la batimetría de un plano CAD entra con la op `terrain` (§4.12).

## Licencia

AGPL-3.0. Ver [LICENSE](LICENSE).
