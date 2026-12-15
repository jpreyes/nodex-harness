# nodex-harness

El harness nodex en una sola instalación: hidráulica vial según el Manual de Carreteras (cuenca, caudal de diseño, alcantarillas y puentes, con `nodex-hydro`) y análisis estructural por elementos finitos (`opennodex`).

```
pip install nodex-harness
nodex-harness selftest
```

## Qué trae

Este paquete no es un motor. Instala los dos motores como dependencias y les agrega:

- un comando, `nodex-harness`, que llega a ambos;
- un servidor MCP con las herramientas de los dos, para Claude, Codex, opencode, Cursor u otro cliente MCP.

Cada motor conserva su propio comando (`nxh`, `opennodex`) y su API de Python (`import nodex_hydro`, `import opennodex`).

## Uso

| Orden | Qué hace |
|---|---|
| `nodex-harness mcp` | Servidor MCP (stdio) con las herramientas `hydro_*` y las de opennodex |
| `nodex-harness mcp config` | El bloque JSON para registrar ese servidor en un cliente MCP |
| `nodex-harness info` | Versiones instaladas de los dos motores y cómo se lanzan |
| `nodex-harness selftest` | El selftest de cada motor y luego el servidor combinado respondiendo por ambos |
| `nodex-harness hydro …` | nxh: `run`, `case`, `map`, `query`… |
| `nodex-harness opennodex …` | opennodex: `run`, `check`, `info`… |

Para registrar el servidor, pega en la configuración del cliente lo que imprime `nodex-harness mcp config`. Usa la ruta absoluta del Python donde quedó instalado, así que funciona aunque esa carpeta no esté en el PATH.

## Licencias

`nodex-harness` y `nodex-hydro` son AGPL-3.0. `opennodex` es software propietario con su propia licencia. Este paquete habla con cada motor como un proceso aparte, por su línea de comandos o su servidor MCP, y no importa el código de opennodex.

Código y documentación: <https://github.com/jpreyes/nodex-harness>.
