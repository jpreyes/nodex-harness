# Publicar `nodex-hydro` y `nodex-harness` en PyPI

Desde este repo salen dos paquetes:

| Paquete | Qué es | Fuente | Versión en |
|---|---|---|---|
| `nodex-hydro` | El motor hidráulico nxh, con koi-flow adentro | `pypi/` | `package.json` |
| `nodex-harness` | Un comando y un servidor MCP sobre `nodex-hydro` y `opennodex`, que instala como dependencias | `pypi/harness/` | `pypi/harness/pyproject.toml` |

El workflow [`.github/workflows/pypi.yml`](../.github/workflows/pypi.yml) arma el paquete elegido en la entrada `package`, lo prueba y lo sube. La subida usa **Trusted Publishing** de PyPI: GitHub le prueba a PyPI qué repo, workflow y environment piden subir. No hay token guardado en ninguna parte.

## Una sola vez por paquete

1. **PyPI.** En <https://pypi.org>, entra a *Your account → Publishing → Add a new pending publisher → GitHub* y completa:

   | Campo | Valor |
   |---|---|
   | PyPI Project Name | `nodex-hydro` o `nodex-harness` |
   | Owner | `jpreyes` |
   | Repository name | `nodex-harness` |
   | Workflow name | `pypi.yml` |
   | Environment name | `pypi` |

   Cada paquete necesita su propio publicador; los dos usan el mismo workflow y el mismo environment. El publicador pendiente no reserva el nombre. El proyecto pasa a ser tuyo con la primera subida exitosa, y desde ahí el publicador queda como uno normal del proyecto.

2. **GitHub**, una sola vez para los dos. En `jpreyes/nodex-harness`, entra a *Settings → Environments → New environment* y créalo con el nombre `pypi`. Si te agregas como *Required reviewer*, cada subida espera tu aprobación.

## Cada versión

1. Sube la versión del paquete (tabla de arriba) y haz commit en `main`. PyPI no acepta dos veces la misma versión, así que el workflow lo revisa antes de construir. En `nodex-hydro`, el motor estampa esa misma versión en cada corrida.
2. Corre una prueba en *Actions → pypi → Run workflow*: elige el paquete y deja `publish` desmarcado. El workflow:
   - construye el wheel una vez, en Linux;
   - lo instala desde el archivo en un venv nuevo, en Linux (Python 3.11) y Windows (3.12), con sus dependencias desde PyPI. Marca `macos` para probar también en macOS 15 arm64 (3.13); viene desmarcado porque GitHub a menudo no asigna máquina macOS y la prueba que no corre bloquea la subida;
   - ahí corre el selftest del paquete, desde una carpeta sin el repo:
     - `nodex-hydro`: motor y pin de koi-flow, `normal_depth`, cuenca sobre el DEM sintético y servidor MCP;
     - `nodex-harness`: el selftest de `nodex-hydro`, el de `opennodex` y luego el servidor MCP combinado, llamando una herramienta de cada motor a través de él.

   El wheel queda como artefacto `wheel` durante 7 días.
3. Corre de nuevo con `publish` marcado, desde `main`. Repite la construcción y las pruebas, y solo si pasan sube el wheel. Con revisor obligatorio, apruébalo en la página de la corrida.
4. Comprueba la instalación:

   ```
   pip install nodex-hydro
   nxh selftest
   ```

   ```
   pip install nodex-harness
   nodex-harness selftest
   ```

`nodex-harness` usa las versiones de `nodex-hydro` y `opennodex` que ya estén en PyPI. Si un cambio necesita una versión nueva de uno de ellos, publica ese primero y sube el mínimo en `pypi/harness/pyproject.toml`.

## Sin GitHub Actions

Arma y prueba cada wheel en local; quedan en `pypi/dist/`:

```
python pypi/build_wheel.py --smoke
python pypi/harness/build_wheel.py --smoke
```

Para probar `nodex-harness` con un `nodex-hydro` aún no publicado, agrega `--find-links pypi/dist`.

Para subirlo a mano necesitas un token de API de PyPI. Créalo en *Account settings → API tokens*, limitado al proyecto una vez que exista. Después:

```
python -m pip install twine
python -m twine upload pypi/dist/nodex_hydro-*.whl
```

twine pide usuario `__token__` y el token como contraseña. Escríbelo tú en la terminal y no lo guardes en el repo.
