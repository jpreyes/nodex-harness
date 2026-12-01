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

Requiere Node 20 o superior y git.

```
git clone --recurse-submodules https://github.com/jpreyes/nodex-harness
cd nodex-harness
npm test
node cli/nxh.js capabilities
node cli/nxh.js run normal_depth examples/canal-rectangular.hidro.json
```

- La frontera del motor está en [`engine/contract/HIDRO-CONTRACT.md`](engine/contract/HIDRO-CONTRACT.md): el caso, el manifiesto de corrida y cada op.
- Cada corrida queda en `<carpeta del caso>/.nxh/runs/<runId>/`, con el caso exacto, el resultado y sus hashes.
- `nxh query <runId> <valueId>` lee un valor guardado sin volver a correr.

**Desde Claude:** el repo trae `.mcp.json`, así que Claude Code abierto en esta carpeta ve las tools `hydro_*`. En otra carpeta de trabajo:

```json
{ "mcpServers": { "nxh": { "command": "node", "args": ["<ruta>/nodex-harness/mcp/server.js"] } } }
```

## Estado

Semana 0–1 del harness hidráulico: contrato v0.1.0, almacén de corridas, CLI `nxh`, servidor MCP y koi-flow fijado como submódulo. La op `normal_depth` prueba la cadena completa. Lo que sigue es la cuenca.

## Licencia

AGPL-3.0. Ver [LICENSE](LICENSE).
