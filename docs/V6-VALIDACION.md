# Dexter v6 · Validación y prueba del cliente

Fecha: 1 de diciembre de 2026. Alcance: V6-01 a V6-41 de la especificación y su anexo de bolsas y tanques.

## Cambios implementados

| Requisitos | Resultado                                                                                                                                                                                                                              | Evidencia automatizada principal                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 01–05      | Dulces por presentación cerrada en compras y conteos; tabla conjunta de recetas; apertura de varios paquetes acumulando el saldo abierto; cierre básico con paquetes; acción de abrir insumo oculta.                                   | v5-inventory, v5-workflows, v6-inventory, v6-operations, navegador v4                                       |
| 06–11      | Resultado de apertura visible; segundo conteo precargado y diferencias resaltadas; aviso inmediato del primero; solicitudes simultáneas con rechazo de las restantes; autorización separada de la resolución y originales conservados. | blind-count, closing-review-server, v6-operations                                                           |
| 12–13      | Turno actual, acciones e historial; mis turnos restringido al dueño; filtros y notas. El servidor oculta los agregados de efectivo al empleado hasta el primer cierre, conservando transferencias por cuenta.                          | employee-view, blind-count, v6-operations, navegador transferencia                                          |
| 14–15      | Franja de pendientes antes del título; configuración dividida en seis pestañas.                                                                                                                                                        | navegador actualizacion y v4; TypeScript                                                                    |
| 16–22      | Categorías con baja o desactivación según uso, reclasificación con motivo, enlaces a compras/envíos, comisión de compra, compras separadas de gastos sueltos, alta de artículo desde compra y naturaleza Inversión.                    | v4, v6-operations, navegador actualizacion                                                                  |
| 23–27      | Pérdidas y recuperaciones; indicador al final; filtros y tarjetas de primeros conteos; horas y ventas comparables al revisar anulación; Confirmar único cuando no hay diferencias ni correcciones.                                     | v4, closing-review-server, navegador v4                                                                     |
| 28         | Delta por revisión, retiradas de registros, caché de filas por local, auditoría y parámetros paginados, base confirmada separada de la cola optimista y recuperación completa.                                                         | v6-sync, v6-history, v6-raw-cache, operational-history, counter-server, navegador operacion y actualizacion |
| 29–33      | Miles mientras se escribe; coronitas según ventas de nevera con licor; resultado y entrega arriba; cierre de sesión visible y pregunta posterior al cierre; tableta principal compartida y cambio obligatorio del PIN temporal.        | shared-terminal, pin-change, navegador transferencia y v4                                                   |
| 34         | Formulario de reclasificación precargado únicamente para el gasto identificado de Claudia, con importe, proveedor y compra Frolix verificados. Sin duplicar el pago. Requiere propuesta autenticada y aprobación de otro admin.        | v6-corrections; v6-operations                                                                               |
| 35         | Pedido sugerido para líquido, vasos, paquetes e insumos, sin tratar aperturas de bolsas como consumo.                                                                                                                                  | v6-inventory                                                                                                |
| 36         | Global con resto de bolsa obligatorio por sabor, opciones nuevas de tanque, capacidad guardada en el conteo y referencia que incluye el resto. Conteos anteriores sin resto equivalen a cero.                                          | v6-inventory                                                                                                |
| 37         | Faltantes sellados crean aperturas de conteo y sobrantes anulan aperturas elegibles. Corrección separada de pérdidas, sin doble aplicación al cambiar referencia. La primera referencia no genera aperturas del ensayo.                | v6-inventory, v6-operations, v6-closing                                                                     |
| 38         | Nivel previo obligatorio al abrir una bolsa nueva, recordatorio, lista y exportación. Compatibilidad con comandos antiguos ya encolados.                                                                                               | v6-operations, navegador v6                                                                                 |
| 39–40      | Tres alertas por sabor con deduplicación por ciclo y canal de pérdidas; tolerancias y medidas de tanque configurables con aprobación. Tanques predeterminados de 13 L, mínimo 1/8 y máximo 6,5 L.                                      | v6-inventory                                                                                                |
| 41         | Exportación de nivel, origen, anulación, niveles de bolsas y tanques. Rendimiento acumulado e intervalos limpios por sabor desde la activación, sin clasificación de personas.                                                         | v6-inventory; export.ts                                                                                     |

Las correcciones administrativas quedan pendientes sin alterar inventario, efectivo, pedidos o bolsas hasta la aprobación independiente. Se conserva el comando propuesto y se vuelve a validar al aprobar. Rechazar no crea movimientos de compensación. Las anulaciones tardías se reflejan una sola vez.

## Medición de sincronización

Ensayo aislado con PGlite y 10.000 filas históricas de auditoría. JSON UTF-8 sin comprimir; tiempos locales, no consumo facturado ni latencia de producción:

| Consulta                              |     Bytes | Tiempo |
| ------------------------------------- | --------: | -----: |
| Estado completo anterior              | 5.617.270 | 475 ms |
| Inicio protocolo 6                    |     7.831 | 237 ms |
| Sin cambios                           |     1.215 |   8 ms |
| Cambios tras crear y cobrar una venta |     8.110 | 245 ms |

Reducción del delta frente al estado completo: 99,86 %. Reproducir con `npx tsx scripts/measure-v6-sync.ts`. Se mantienen los registros operativos necesarios para los reductores, saldos e idempotencia; la auditoría antigua y las versiones de parámetros se consultan por páginas. El caché de servidor es temporal, acotado y separado por local; un proceso frío recupera el estado completo.

## Prueba operativa del cliente

1. Actualizar la app y comprobar la sincronización de pendientes en cada equipo.
2. Desde Configuración → Dulces, cargar los valores solicitados, proponerlos y hacer que otro admin los apruebe con su vigencia. Vender un 24 oz y revisar los consumos históricos.
3. Desde Categorías de gastos, proponer las categorías solicitadas que aún falten y aprobar con otro admin. Comprobar que Inversión queda fuera del gasto mensual.
4. En el gasto de Claudia de $380.000, revisar la propuesta precargada de Comisión de compra y el enlace a Frolix. Proponer y aprobar con administradores distintos. El gasto original conserva el importe y no se registra otro pago.
5. Programar y realizar el arqueo global físico con nivel de cada tanque y resto por sabor. Otro admin lo revisa y lo elige como referencia. La publicación no activa v5 ni inventa un conteo físico.
6. Abrir dos paquetes de un dulce; abrir líquido indicando el nivel previo; verificar cierres básicos y el caso de nevera con licor.
7. Probar dos solicitudes de turno, autorizar una y revisar el rechazo de la restante. En una apertura con diferencias, autorizar ventas y resolver después con aprobación independiente.
8. Verificar el primer conteo en Revisiones, repetir con esperados visibles, completar la entrega y probar el cambio de usuario de la tableta. Cambiar un PIN temporal al entrar.
9. Mantener la observación operativa de tiempos de espera y consumo de Supabase. La medición local no sustituye el consumo real del ciclo.

## Publicación

Producción verificada: https://dexter-granizados.vercel.app. Despliegue final `dpl_G6n2J2KrQCYUYAUkM7Kr2JNFus7D`, bundle `/assets/index-DuyS95Vj.js`; función `dexter` versión 54, activa, con `incrementalSync=true` y `syncProtocol=6`.

Aplicadas exclusivamente `20261201011330_dexter_v6_sync` y `20261201061917_dexter_staff_pin_change`. Los 31 módulos TypeScript descargados de la función coinciden con la copia publicada. Verificados candidato, dominio público, configuración de API, manifest, service worker, CORS y rechazo de consultas anónimas. Se retiraron los bypass temporales de Vercel y se comprobó que no queda ninguno.

Pasaron 438 pruebas en 58 archivos, TypeScript, Deno, compilación y formato. Los flujos de navegador afectados pasaron en escritorio, iPhone y Android; se verificaron además venta entre dos equipos, reintento sin duplicación, recuperación de red, actualización PWA con pendientes y el historial propio completo. Se añadieron regresiones para la receta de nevera real de 101 oz y para la revisión legible de compras vinculadas; ambas pasaron en los tres navegadores. El aviso de tamaño de bundle y el de importación dinámica de `db.ts` continúan como advertencias de compilación.

Las huellas de las ocho colecciones comprobadas permanecieron iguales antes y después: 707 pedidos, 557 pagos, 968 entregas, 19 turnos, 59 conteos, 7 gastos, 3.173 movimientos de inventario y la configuración. Las tres propuestas creadas desde la sesión real de Cristian López están pendientes, cada una con cero votos y una aprobación independiente requerida: Corrección de gasto (Claudia/Frolix), Categorías de gastos y Dulces por vaso. El gasto de Claudia conserva $380.000 y su categoría original hasta la aprobación. `v5.activatedAt` sigue vacío: requiere el arqueo físico aprobado.

Los avisos de seguridad de Supabase siguen siendo los dos preexistentes, sin nuevos hallazgos. El conector denegó el acceso a logs de producción; no se pudo comprobar retrospectivamente la ausencia de `statement timeout`. Las pruebas de recuperación e idempotencia y las consultas de verificación sí pasaron. Mantener la observación operativa.

Copia anterior del servidor: `.local/v6-before-20261201`; copia descargada verificada: `.local/v6-published-20261201`; copia final de publicación: `.local/v6-release-final-20261201`. Despliegue web anterior al inicio: `dpl_GSb1oNtunrSVszAPXfquhyALC3Au`. Las migraciones mantienen los contratos anteriores para permitir recuperar la función anterior si fuera necesario.
