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

## Estado

En arranque (diciembre de 2026).

## Licencia

AGPL-3.0. Ver [LICENSE](LICENSE).
