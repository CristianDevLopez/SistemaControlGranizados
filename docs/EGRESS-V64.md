# Transferencia de Dexter v6.4

## Qué provoca una lectura completa

Antes del cambio, cobrar o canjear en v4 pedía el contexto de mostrador y después el estado completo. Abrir una tablet y reconectar con una revisión atrasada también podían cargar todas las colecciones. La caché se comparte por local dentro de cada proceso de la función y caduca a los 60 segundos. Un proceso nuevo, la expulsión de la entrada o una revisión que retrocede vuelven a consultar PostgreSQL. Las estadísticas agregadas de producción no indican la ruta, el equipo ni el estado de esa caché.

El cobro ordinario usa ahora una lectura por pedido que incluye las dependencias de costos, inventario y alertas v4. Reemplazos, créditos, catálogo programado y umbrales semanales conservan el cálculo completo. En caja y apoyo, el inicio del protocolo 6 y la sincronización con cambios leen las colecciones que necesita la vista de empleados. El servidor aplica los permisos y la proyección habituales después de la consulta. La caché de empleados tiene una clave distinta de la administrativa.

La apertura administrativa, el inicio antiguo por GET, las cotizaciones de cupones, la comparación de conflictos, las vistas previas de apertura, cierre y merma, los adjuntos y las exportaciones aún pueden llamar a `dexter_branch_read_state`. Lo mismo ocurre con comandos que necesitan el estado completo. Un conteo agregado no permite repartir la transferencia entre esas rutas. Cuando Telegram está desactivado, su comprobación termina al consultar la configuración.

## Antes y después en dos tablets simuladas

Se usó el mismo perfilador con PostgreSQL local en memoria y procesos independientes de la función. La muestra incluye 500 ventas y pagos históricos, 2.500 movimientos, 10.000 eventos de auditoría con una resolución de conteo y una venta nueva. Los valores corresponden a cuerpos JSON UTF-8 sin compresión. La columna interna suma respuestas de RPC de estado, revisión, enriquecimiento y confirmación. La columna de la tablet mide el cuerpo HTTP del gateway. Las consultas de identidad, acceso, dispositivo, recibo y límites quedan fuera de la columna interna. Los identificadores aleatorios pueden cambiar la longitud unos bytes.

| Operación                                     | RPC antes → después | Bytes internos antes → después | Bytes a la tablet después |
| --------------------------------------------- | ------------------: | -----------------------------: | ------------------------: |
| Caja abre en frío                             |               4 → 2 |            6.176.582 → 532.509 |                     4.393 |
| Apoyo abre en frío                            |               4 → 2 |            6.176.582 → 532.509 |                     3.413 |
| Apoyo crea y envía a caja                     |               4 → 4 |                  9.918 → 9.918 |                       492 |
| Caja recibe el pedido por delta               |               6 → 5 |                  3.744 → 3.742 |                     4.127 |
| Caja cobra y entrega en un proceso frío       |               6 → 2 |            6.183.204 → 103.734 |                       245 |
| Caja reintenta el mismo comando               |               0 → 0 |                          0 → 0 |                       245 |
| Apoyo recibe el cobro por delta               |               6 → 6 |                13.046 → 13.780 |                     3.871 |
| Caja reconecta con cambios en un proceso frío |               6 → 5 |            6.189.233 → 541.428 |                     4.461 |
| Caja y apoyo en reposo, un sondeo cada uno    |               2 → 2 |                        28 → 28 |                     2.183 |
| Caja antigua abre por GET en frío             |               4 → 4 |          6.183.079 → 6.183.079 |                     5.569 |
| Administrador antiguo abre por GET en frío    |               4 → 4 |          6.183.079 → 6.183.079 |                 6.185.573 |

En esta muestra, el cobro frío redujo la transferencia interna un 98,3 % y la apertura de empleado un 91,4 %. En el escenario caliente, cobrar en el mismo proceso que abrió la caja pasó de 5.163 a 103.734 bytes. Antes, abrir la caja ya había cargado todo el inventario. Ahora el primer cobro trae los movimientos líquidos que necesita para las alertas. Con ambos equipos abiertos, la mezcla real de arranques, cobros y reconexiones determinará el resultado mensual.

La app visible comprueba cambios cada cinco segundos y también al recuperar foco o conexión. En reposo, cada tablet recibió la revisión y los datos habituales de sesión. La prueba del reintento verificó el mismo recibo y un solo cobro. Para reproducir, ejecutar `node --no-wasm-tier-up --import tsx scripts/profile-checkout.ts --history` y repetir con `--warm`. La referencia anterior es `5b26a12`, con el mismo perfilador copiado al checkout de referencia. El perfilador usa datos sintéticos y no necesita credenciales.

## Lectura diaria y decisión

Tomar a las 15:00 de Colombia el egress y el egress en caché que muestra el panel de uso, el período y cualquier aviso. Desde el día 9, reunir al menos tres intervalos comparables de 24 horas dentro del mismo ciclo. Mantener las muestras, las capturas y cualquier nota de actividad en `.local/egress-monitoring/`. El archivo de cada lectura incluye contadores de consultas y pedidos, tamaño de la base, volumen de evidencias y estado de Telegram.

Pasar las cifras observadas a `scripts/record-egress.ps1` con `-EgressGB`, `-CachedEgressGB`, `-CycleStart` y `-CycleEnd`. Si el panel no abre, usar `-DashboardNote` con el motivo. Una lectura faltante queda vacía. Comparar contadores solo si `stats_reset` coincide. Registrar por separado días cerrados, actividad excepcional y cambios de despliegue. Nunca convertir llamadas, pedidos, tamaños almacenados o bytes del ensayo en consumo facturado.

Calcular el promedio diario a partir de diferencias del panel del mismo ciclo en MB decimales. Proyectar el cierre sumando al acumulado la tasa diaria representativa multiplicada por los días restantes. Registrar los intervalos utilizados y el desfase de actualización del panel, cuando se conozca. El objetivo es bajar de 120 MB por día activo y mantener una proyección de hasta 4 GB por ciclo. Entre 4 y 5 GB, revisar rutas residuales y repetir la proyección al siguiente corte. El 26 de diciembre de 2026 se presenta la decisión al titular, con el 27 como margen. Ante más de 5 GB proyectados o evidencia insuficiente, presentar la opción de mantener Free con reducción adicional y contingencia de caja, y la de evaluar un plan con cuota suficiente. Un aviso de restricción anticipa la comunicación. El cambio de plan requiere decisión del titular.

## Costos repetidos y arranque administrativo

La migración `20261223230100_dexter_packed_state.sql` agrega una lectura exclusiva del servidor. La función devuelve una copia de cada combinación de costos por local y respuesta. El servidor reconstruye los pedidos antes de calcular, validar o filtrar permisos. Los datos guardados y el protocolo del cliente siguen iguales.

En el arranque administrativo de protocolo 6, PostgreSQL selecciona el catálogo vigente y las versiones pendientes, los eventos usados por movimientos, pagos y entregas, la cola, los ajustes, las revisiones, las descargas y los últimos eventos por equipo. El servidor conserva el filtro final, incluidos los empates y las fechas antiguas. Solo se reutilizan arranques sin pendientes del mismo local y revisión. Los comandos requieren el estado íntegro. La lectura de empleados y la sincronización por cambios siguen su ruta habitual.

1. Probar en una base aislada con `npx vitest run tests/packed-state.test.ts`. Con `DEXTER_MEASURE=true` muestra los bytes de las respuestas simuladas. Evitar construir varias copias del estado para medir en producción.
2. Para publicar, aplicar primero la migración y después desplegar la función Dexter. La lectura original sigue disponible para revertir el servidor. Solo el error de función ausente `PGRST202` activa la lectura anterior.
3. Comprobar la sincronización de dos equipos, los pendientes, el historial, las entregas y la ausencia de cobros duplicados. Vigilar errores y latencia. Si hay regresión, volver a la versión anterior de la función. La migración es aditiva y se puede conservar.
4. En `scripts/measure-egress.sql`, `packed_reads` es un subconjunto de `full_reads` e incluye arranques administrativos y lecturas íntegras. No sumar ambos. Abrir una nueva serie si cambia el arranque del servidor, se reinician los contadores o faltan referencias fiables. Medir el consumo del panel en intervalos activos completos de 24 horas y separar los que atraviesan la publicación.
