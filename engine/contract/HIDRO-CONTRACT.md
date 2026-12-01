# HIDRO-CONTRACT

**Versión del contrato: 0.1.0** · motor `nxh` (nodex-harness)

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
  - `nxh runs list --json` y `nxh runs show <runId> --json`.
  - `nxh query <runId> <valueId> --json`: lee un valor de una corrida guardada sin volver a correr.

El servidor MCP (`mcp/server.js`) expone las mismas órdenes como tools. No agrega lógica propia.

## 2. El caso (`*.hidro.json`)

El caso es la **fuente de verdad**. Es texto y se cambia con diffs que el ingeniero ve. El motor nunca lo modifica.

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

Cada corrida es una carpeta `<store>/<runId>/` con tres archivos: `run_manifest.json`, `case.snapshot.json` (los bytes exactos del caso) y `result.json`.

```json
{
  "runId": "20261201T153000-a1b2c3",
  "contract": "hidro",
  "contractVersion": "0.1.0",
  "engine": { "name": "nxh", "version": "0.1.0" },
  "op": "normal_depth",
  "status": "ok",
  "startedAt": "2026-12-01T15:30:00.000Z",
  "finishedAt": "2026-12-01T15:30:00.020Z",
  "inputs":  [{ "role": "case", "file": "case.snapshot.json", "sha256": "…", "source": "/ruta/al/canal.hidro.json" }],
  "outputs": [{ "role": "result", "file": "result.json", "sha256": "…" }],
  "externals": { "koiFlow": { "commit": "3afd47e…", "pinned": "3afd47e…", "matchesPin": true } },
  "error": null
}
```

- `runId` = fecha y hora UTC (`YYYYMMDDTHHMMSS`) + 6 caracteres hexadecimales. Es el mismo formato de opennodex.
- Los hashes son SHA-256 de los bytes guardados. Con ellos se comprueba que un número citado viene de esa entrada exacta.

## 4. Ops

| Op | Desde | Entradas (`inputs.<op>`) | Qué entrega |
|---|---|---|---|
| `normal_depth` | 0.1.0 | `section`: `[{s, z}]` en m, ordenada por `s`; `Q` (m³/s); `n` (Manning); `slope` (m/m) | Nivel y profundidad normal, área, perímetro mojado, ancho superficial, radio hidráulico, velocidad, Froude y régimen. Flujo uniforme, sección única |

Ops planificadas, todavía fuera del contrato: `watershed` (cuenca), `rainfall` (T, IDF y estaciones), `design_flow` (selector MC-V3), `culvert` (alcantarilla), `bridge` (puente y socavación) y `report` (memoria DOCX).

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
- Desde aquí koi-flow no se modifica. Una corrección suya se hace en su repo y llega aquí subiendo el commit fijado.

## 8. Registro de cambios

- **0.1.0** (2026-12-01): primera versión. Caso, manifiesto, `capabilities`, `validate`, `runs`, `query` y la op `normal_depth`.
