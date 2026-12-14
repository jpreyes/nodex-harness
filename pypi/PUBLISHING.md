# Publicar `nodex-hydro` en PyPI

El workflow [`.github/workflows/pypi.yml`](../.github/workflows/pypi.yml) arma el wheel, lo prueba y lo sube. La subida usa **Trusted Publishing** de PyPI: GitHub le prueba a PyPI qué repo, workflow y environment piden subir. No hay token guardado en ninguna parte.

## Una sola vez

1. **PyPI.** En <https://pypi.org>, entra a *Your account → Publishing → Add a new pending publisher → GitHub* y completa:

   | Campo | Valor |
   |---|---|
   | PyPI Project Name | `nodex-hydro` |
   | Owner | `jpreyes` |
   | Repository name | `nodex-harness` |
   | Workflow name | `pypi.yml` |
   | Environment name | `pypi` |

   El publicador pendiente no reserva el nombre. El proyecto pasa a ser tuyo con la primera subida exitosa, y desde ahí el publicador queda como uno normal del proyecto.

2. **GitHub.** En `jpreyes/nodex-harness`, entra a *Settings → Environments → New environment* y créalo con el nombre `pypi`. Si te agregas como *Required reviewer*, cada subida espera tu aprobación.

## Cada versión

1. Sube la versión en `package.json` y haz commit en `main`. El wheel toma esa versión, y el motor la estampa en cada corrida. PyPI no acepta dos veces la misma versión, así que el workflow lo revisa antes de construir.
2. Corre una prueba en *Actions → pypi → Run workflow*, con `publish` desmarcado. El workflow:
   - construye el wheel una vez, en Linux;
   - lo instala desde el archivo en un venv nuevo, en Linux (Python 3.11), Windows (3.12) y macOS 15 arm64 (3.13);
   - ahí corre `python -m nodex_hydro selftest` (motor y pin de koi-flow, `normal_depth`, cuenca sobre el DEM sintético, servidor MCP), desde una carpeta sin el repo.

   El wheel queda como artefacto `wheel` durante 7 días.
3. Corre de nuevo con `publish` marcado, desde `main`. Repite la construcción y las pruebas, y solo si pasan sube el wheel. Con revisor obligatorio, apruébalo en la página de la corrida.
4. Comprueba la instalación con:

   ```
   pip install nodex-hydro
   nxh selftest
   ```

## Sin GitHub Actions

Arma y prueba el wheel en local con `python pypi/build_wheel.py --smoke`; queda en `pypi/dist/`.

Para subirlo a mano necesitas un token de API de PyPI. Créalo en *Account settings → API tokens*, limitado al proyecto `nodex-hydro` una vez que exista. Después:

```
python -m pip install twine
python -m twine upload pypi/dist/nodex_hydro-*.whl
```

twine pide usuario `__token__` y el token como contraseña. Escríbelo tú en la terminal y no lo guardes en el repo.
