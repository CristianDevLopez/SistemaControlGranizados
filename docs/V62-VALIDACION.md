# Dexter v6.2 · día operativo

Fecha: 1 de diciembre de 2026 (Colombia). Estado: V62-01 a V62-04 implementados, probados y publicados en producción.

## Alcance

Implementa V62-01 a V62-04 del documento del cliente. La fecha operativa se agrega como dato nuevo, sin reemplazar fechas reales ni ajustar dinero o inventario.

| Requisito | Entrega                                                                                                                                                                                                                                                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V62-01    | Fecha operativa calculada al abrir, con corte inicial 06:00 y zona America/Bogota. Pedidos, pagos, gastos de caja, pérdidas, diferencias, conteos y degustaciones heredan el día del turno. Gastos administrativos/personal sin caja usan su propia fecha ajustada por corte. Migración histórica registrada y respaldada.                                     |
| V62-02    | Ventas, evolución diaria/mensual, comparación, resultados por turno, dinero del período, metas, Hoy, revisiones, pérdidas e indicador del primer conteo usan fecha operativa. La gráfica por hora conserva la hora real de cobro. Exportación y filtros identifican el día operativo.                                                                          |
| V62-03    | Configuración en Turno y caja → Día operativo. El cambio de corte requiere aprobación independiente y vigencia. Bloqueo de pedidos nuevos al vencer; conserva cobro de pendientes, gastos, pérdidas y cierre. Validación local y servidor; rechazos de una cola antigua quedan en revisión. Aviso de Telegram por turno, sin nombre personal y sin duplicados. |
| V62-04    | Resumen del día operativo anterior a las 06:00 del siguiente día, con aviso explícito si el turno sigue abierto. CSV incorpora businessDate y conserva las horas originales.                                                                                                                                                                                   |

## Decisiones y compatibilidad

- El helper anterior businessDay conserva la fecha de calendario de Colombia para horarios reales, vigencias físicas, promociones y reglas no afectadas. La nueva regla operativa se comparte entre servidor y cliente; SQL mantiene el mismo contrato para clientes anteriores.
- Cada turno abierto guarda businessDate, operationalCutoffMinutes y operationalExpiresAt. Cambiar el corte no mueve la fecha ni amplía o reduce el vencimiento de turnos ya abiertos. Las solicitudes todavía sin apertura se finalizan al autorizar su primera apertura; su hora real de solicitud se conserva.
- La hora de corte se aprueba con vigencia de hoy o posterior. Si una propuesta se aprueba tarde y su vigencia ya pasó, debe volver a proponerse; no se aplica retroactivamente.
- Para los datos anteriores se usa corte 06:00. Se agregan campos a los JSONB existentes y se actualiza la revisión para que la sincronización incremental reciba el cambio. No se borran movimientos ni se recrean ventas.
- La migración 20261201202108_dexter_v62_operating_day conserva copias originales en private.v62_business_date_backup. La incorporación de metadatos a pagos y conteos usa bloqueos transaccionales y restaura los disparadores de inmutabilidad antes de terminar; comprueba que los demás campos de esos eventos no cambiaron.
- Los resúmenes usan una clave nueva por día operativo para que los resúmenes antiguos por calendario no oculten el resumen completo de una noche. Se reutilizan el cron, la cola de avisos y la caché de pedidos sugeridos; no se agrega sondeo de estado completo.
- Producción tenía el resumen a las 12:00 m., distinto de lo descrito por el PDF. El usuario confirmó enviarlo a las **06:00 del siguiente día**. Se configura ese horario en el local principal y queda ligado al corte. Otros horarios personalizados de otros locales se conservan.
- La consulta inicial encontró cero turnos activos. Durante el trabajo se abrió un turno real; la comprobación inmediatamente anterior a la migración encontró ese turno y cero turnos sin apertura/solicitud o pedidos sin turno. Se preservaron el turno y sus movimientos. El inventario sigue sin activación y no existen arqueos globales. El documento no se usa para crear un arqueo físico ni activar una referencia automáticamente.

## Validación

Pruebas nuevas de dominio y API: tests/operating-day.test.ts y tests/operating-day-server.test.ts. Cubren medianoche, fin de mes/año, apertura a las 02:00/07:00, autorización posterior a la solicitud, fecha fija, cambio aprobado de corte, vencimiento, cobro pendiente, cola antigua, protección SQL de fechas y corte, migración sin alteración de dinero/stock, resumen anterior completo y deduplicación de avisos. Los registros provisionales con cierre real no producen avisos de turno abierto.

Pruebas nuevas de navegador: tests/e2e/v62.spec.ts, en escritorio/iPhone/Android. Comprueban cobro después del corte y bloqueo sin conexión, ventas de noviembre cobradas en diciembre, CSV con ambas fechas y propuesta de corte aprobada por otra persona. Se ejecutan además regresiones de caja, arqueo global, pérdidas, lecturas matutinas, propuesta de tanques, permisos, historial propio, venta entre equipos, timeout y actualización PWA con pendientes.

Las pruebas usan datos ficticios y PGlite local. No crean operaciones ni envían Telegram de prueba en el negocio real.

Resultado final: **474 pruebas aprobadas en 64 archivos**, TypeScript, compilación de producción, comprobación Deno, formato y `git diff --check`. **45 casos de navegador aprobados**: 15 en escritorio, 15 en iPhone y 15 en Android. La compilación conserva los avisos conocidos sobre tamaño del bundle e importación de db.ts; no hay errores de compilación. Evidencias en `.local/v62-final-check.log`, `.local/v62-browser-all.log` y `.local/v62-format.log`.

## Publicación y recuperación

Producción: https://dexter-granizados.vercel.app. Despliegue **dpl_6uyknWSD62EZVufxbmRUwiNZ2gbj**, bundle **/assets/index-BcJ-1QNI.js**, función dexter **57**. Se aplicó únicamente la migración **20261201202108_dexter_v62_operating_day**. La fuente fija en `.local/v62-release` coincide con los 146 archivos de su manifiesto; los **36 módulos TypeScript** descargados de la función publicada coinciden con esa fuente.

Candidato y dominio público verificados: HTML, bundle, API, CORS, bloqueo anónimo, sincronización recuperable y actualización PWA. Se comprobó además el acceso público en escritorio, iPhone y Android, sin errores JavaScript ni desbordamiento horizontal; capturas en `.local/v62-public-checks`. Se retiró el único bypass creado para verificar el candidato y se confirmó que quedaron **cero**. Los asesores de seguridad no cambiaron: conservan los dos avisos previos de configuración Auth.

Las huellas anteriores, posteriores a la migración y finales coinciden en 12 colecciones al excluir exclusivamente los metadatos nuevos y el horario de Telegram autorizado: **707 pedidos, 559 pagos, 968 entregas, 20 turnos, 61 conteos, 8 gastos, 3173 movimientos, 128 solicitudes, 55 cupones, 89 bolsas, 61 paquetes y una configuración**. Se conservaron dinero, cantidades, fechas reales e historial. Evidencias: `.local/v62-state-before.json`, `.local/v62-state-after.json` y `.local/v62-state-final.json`. El resumen está a **06:00**, ligado al corte; activación vacía y cero arqueos globales. El próximo envío automático depende del cron y la configuración de destinatarios existentes; no se adelantó ni se envió un resumen de prueba.

Web anterior: dpl_HpPMAFcqWbL65MmU7qxkUxg75yF9, bundle /assets/index-D1eIJz6x.js. Función anterior: versión 56; copia en .local/v62-server-before. Fuentes previas preservadas en .local/v62-before. Función publicada descargada en `.local/v62-server-published`.

Si es necesario recuperar, volver a la web y función anteriores siguiendo Operación. Los metadatos nuevos son compatibles con clientes anteriores. No restaurar filas completas del respaldo sobre movimientos posteriores: una reparación de metadatos debe conservar las operaciones nuevas y quedar registrada.
