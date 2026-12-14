# nodex-hydro

Hidráulica de drenaje vial según el Manual de Carreteras de Chile (MC-V3, Vol. 3). Cubre la cuenca, la lluvia y el caudal de diseño, las alcantarillas, los puentes y la memoria hidráulica en DOCX. Cada número sale de una corrida registrada, con su `runId`, un manifiesto con hashes y la fuente de cada valor.

El paquete trae **nxh**, el motor de [nodex-harness](https://github.com/jpreyes/nodex-harness), con su CLI, su servidor MCP y una API de Python. Incluye también los módulos de [koi-flow](https://github.com/jpreyes/koi-flow) en el commit que nxh fija. Node.js llega como dependencia (`nodejs-wheel-binaries`). Las librerías de cuencas y rásteres (pysheds, rasterio, shapely y pyproj) se instalan con pip. Ninguna otra instalación es necesaria.

```
pip install nodex-hydro
nxh selftest
```

## Línea de comandos

```
nxh case new puente.hidro.json --name "Puente Estero" --type bridge --lon -71.3 --lat -32.4
nxh run watershed puente.hidro.json --progress
nxh case status puente.hidro.json
nxh map puente.hidro.json
```

`nxh map` abre un visor local en 127.0.0.1 con la cuenca, la red del DEM y el tramo sobre imagen satelital. `nxh --help` lista todas las órdenes.

## Python

```python
import nodex_hydro as nxh

out = nxh.run("normal_depth", "canal.hidro.json")
out["ok"], out["runId"]
nxh.query(out["runId"], "wse", case="canal.hidro.json")   # un valor citado, sin volver a correr
nxh.case_status("canal.hidro.json")
nxh.call("adopt", "culvert", run_id, "--case", "c.hidro.json", "--justification", "…", "--dry-run")
```

Cada función llama al mismo `nxh <orden> --json` y devuelve su JSON. Por eso Python, la consola y el MCP dan la misma respuesta.

## MCP

```
nxh mcp config     # el bloque JSON para registrar el servidor en Claude, Codex, opencode…
nxh mcp            # el servidor (stdio)
```

## Licencia

AGPL-3.0-only, igual que nodex-harness y koi-flow.
