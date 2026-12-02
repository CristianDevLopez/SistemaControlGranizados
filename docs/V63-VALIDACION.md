# Dexter v6.3 · Anulaciones, inventario y arqueos

## Alcance y operación

Entrega conjunta V63-01 a V63-06 sobre la fuente local de v6–v6.2. Se conserva la copia previa en `.local/v63-before` y la función publicada previa en `.local/v63-server-before`. Las operaciones reales de inventario las solicitan y aprueban sus responsables; publicar esta versión no las ejecuta.

Telegram quedó **apagado por solicitud expresa del titular**, con el comando registrado `776494a4-6121-4a70-8eda-cada3929f2f7`, a las 20:08 de Colombia del 1 de diciembre. El programador `dexter-v4-minute` está inactivo. La funcionalidad de avisos permanece disponible cuando el titular decida habilitarla, sin reactivación durante esta entrega.

## Requisitos y comportamiento

| Requisito | Implementación y aceptación                                                                                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V63-01    | Solicitud por bolsa o paquete individual, motivo clasificado, nota para Otro, aprobación/rechazo por otro admin conectado, pendientes sin efecto sobre saldos y auditoría completa. Reversión de cantidades originales, continuidad de la bolsa anterior y exclusión de aperturas anuladas en reportes. |
| V63-02    | Identificación del incidente en producción sin modificarlo. El cajero enviará las solicitudes desde su turno abierto y otro admin las aprobará. Si interviene un conteo, se conserva su trazabilidad y se impide repetir el reintegro.                                                                  |
| V63-03    | Cuatro acciones explicadas y aperturas del turno para cajero. Secciones administrativas Saldos, Pedido sugerido, Dulces y Mermas y rendimiento; última pestaña guardada por usuario/local. Arqueo global fuera de Dulces.                                                                               |
| V63-04    | Acciones administrativas agrupadas en Arqueos y Cierre; programación visible, edición y cancelación de arqueos pendientes, con protección frente a identificadores ya sustituidos o activados.                                                                                                          |
| V63-05    | Predeterminado, Global y Personalizado; grupos con selección completa, resumen y fecha opcional. El personalizado conserva su selección hasta el conteo, incluso si excluye efectivo y vasos. La selección y sus esperados se protegen también en la proyección del servidor.                           |
| V63-06    | Tarjeta de arqueo global con contado/esperado/diferencia, discrepancias primero y botones Rechazar y Aprobar…; se conserva la opción de referencia y el motivo. Títulos específicos para avisos de líquido.                                                                                             |

Las acciones nuevas son `v4/request_opening_void` y `v4/review_opening_void`. Los metadatos de apertura, anulación y selección de arqueo son opcionales para conservar clientes y comandos anteriores. Se usa la cola existente; solo la solicitud de anulación puede registrarse sin conexión.

La migración `20261202011850_dexter_v63_opening_voids` añade validación transaccional de solicitudes y sus inversas, unicidad de solicitudes pendientes y consumo neto en el pronóstico agregado. No reescribe filas del negocio ni activa Telegram. El corte se comprueba por artículo y proceso físico aprobado; los intentos rechazados o sustituidos no crean un límite nuevo.

Los conteos originales permanecen inmutables. Al revisar uno capturado antes de una anulación, la proyección del esperado incorpora las compensaciones posteriores; la reconciliación no aplica el reintegro dos veces. Las anulaciones automáticas priorizan solicitudes pendientes y registran la apertura y el conteo que las resolvieron.

Los avisos nuevos guardan su vínculo causal. Los antiguos se vinculan por el identificador determinista de su evento, no por igualdad de horas: en el caso real la hora del dispositivo difiere de la recepción. Se conservan avisos con otra causa vigente y se recalculan los de aperturas válidas posteriores.

## Incidente real verificado antes de publicar

Consulta de lectura a producción durante esta entrega:

| Sabor         | Apertura del 1 de diciembre, Colombia | Identificador                          |
| ------------- | ------------------------------------- | -------------------------------------- |
| Santorini     | 17:46:49                              | `5c741c19-417e-48d5-b472-32d7d51bb283` |
| Ojo de Diablo | 17:46:58                              | `cb440064-746a-4133-987b-bb48c85ff39b` |
| Maracumango   | 17:47:10                              | `98f82f59-bcd9-4276-8a10-75bfb761c6cb` |

Las tres siguen sin anular y pertenecen al turno `7d350766-8304-4fe8-966d-cd90d919aea0`. El arqueo global `46d32bc3-401a-4695-a1bd-beafb7c4f6ca`, registrado a las 17:28:23, consta aprobado. Los cuatro avisos asociados **ya estaban cerrados antes de esta entrega**; no se atribuye su cierre a v6.3. Evidencia privada: `.local/v63-incident-before.json`.

Después de publicar: verificar elegibilidad actual, dejar que el cajero solicite las tres anulaciones y que otro administrador las apruebe. Comprobar las tres compensaciones y sus saldos junto con las ventas y demás movimientos legítimos posteriores. Si aparece un conteo posterior, respetar el bloqueo y comprobar su reconciliación en vez de forzar anulaciones históricas.

## Validación técnica

Pruebas de dominio, servidor y base de datos en `tests/v63-openings.test.ts`, `tests/v63-server.test.ts` y `tests/v63-sync.test.ts`. Cubren el ejemplo Santorini, dulces y vasos por unidad, parámetros posteriores, restauración de bolsas, permisos, cola offline, duplicados, inversas falsificadas, conteos concurrentes y vínculo causal de avisos antiguos.

La corrección del interruptor de Telegram usa `cron.alter_job`, conservando los permisos del catálogo de pg_cron. La prueba reproduce un rol sin permiso UPDATE al catálogo y verifica apagado/encendido. El intento antiguo rechazado con el error exacto de permiso se conserva como operación no aplicada, sin bloquear operaciones posteriores.

Pruebas de navegador en `tests/e2e/v63.spec.ts`, con datos ficticios y PGlite aislado. Incluyen solicitudes offline y revisión administrativa, pestañas y roles, programación editable/cancelable, arqueo global rechazado/aprobado y apertura personalizada de solo tres sabores. Se ejecutan además regresiones de día operativo, pérdidas, lecturas matutinas, caja entre equipos, timeout y actualización PWA con pendientes.

## Resultados y publicación

- **494 pruebas aprobadas en 67 archivos**, registro `.local/v63-unit-release.log`.
- **15 casos v6.3 aprobados** en escritorio, iPhone y Android, registro `.local/v63-browser-revalidated.log`. Las 30 regresiones de operación aprobaron en `.local/v63-browser-all.log`. Esa ronda conjunta tuvo cuatro fallos de espera en los ensayos nuevos móviles; se corrigieron las ayudas de navegación y se repitieron los 15 casos completos con éxito.
- TypeScript, compilación, Deno, formato y diferencias correctos. Capturas de cajero, administrador, programación y conteo de tres sabores en `.local/v63-*.png`; inspección visual realizada.
- Candidato final `https://dexter-granizados-37qlqglxe-crisdevlopez.vercel.app`, despliegue `dpl_gNJuey411r9wWhvdND6AAbYwGU8h`, promovido a [producción](https://dexter-granizados.vercel.app). Bundle `/assets/index-CI7uHlLJ.js`, función **58**, migración v6.3 aplicada. El primer candidato falló por archivos de pruebas omitidos en la copia de compilación; se incorporaron las dependencias ya validadas antes de crear el candidato final.
- Candidato y dominio público verificados mediante `scripts/verify-release.ps1`, incluida PWA, API, CORS y rechazo anónimo. Comprobación pública adicional de inicio y diseño sin errores JavaScript/desbordamiento en tres dispositivos: `.local/v63-public-browser.log` y `.local/v63-public-checks/`.
- Los **37 módulos** del servidor descargado coinciden byte por byte con la copia congelada. El manifiesto `.local/v63-release-manifest.json` identifica por SHA-256 los 280 archivos de fuente, compilación y pruebas de la entrega; la documentación operativa se completó después de publicar.
- **Las 12 colecciones conservan sus huellas** durante toda la publicación: `.local/v63-state-before.json`, `.local/v63-state-after-migration.json` y `.local/v63-state-final.json`.
- Comprobación final de producción `.local/v63-production-final.json`: Telegram apagado, programador inactivo, tres aperturas originales sin anular y elegibles, cero solicitudes de anulación creadas por la entrega, cuatro avisos anteriores conservados. El turno seguía abierto al comprobar. La elegibilidad puede cambiar con nuevos conteos del negocio.
- Bypass temporal retirado, cero secretos de bypass restantes. Asesores de seguridad iguales a la muestra anterior: dos advertencias existentes de configuración de Auth, sin hallazgos nuevos.

Recuperación: web anterior `dpl_6uyknWSD62EZVufxbmRUwiNZ2gbj` y servidor anterior `.local/v63-server-before`. Seguir el flujo de [Operación](OPERACION.md); conservar el apagado de Telegram y las migraciones compatibles.

## Validación del PR #21

La ejecución inicial de GitHub Actions abortó el backend PGlite con `Check failed: jit_page.has_value()` en Node 24/Linux; los rechazos de conexión posteriores fueron consecuencia de esa caída. Hay un [reporte del mismo error en Node](https://github.com/nodejs/node/issues/67556). Playwright inicia ahora el backend aislado directamente con `node --no-wasm-tier-up --import tsx`, de modo que el indicador se aplica al proceso que ejecuta PGlite. No se modifica el servidor de producción.

Las regresiones anteriores recorren las pestañas y acciones vigentes, identifican las categorías dentro de Revisiones y distinguen los mensajes temporales de la franja del día operativo. La prueba entre pestañas espera `sync?since=`. La muestra de pérdida vigente usa la hora real de captura para evitar que las 00:00 del primer día del mes pertenezcan al mes operativo anterior. La revisión de ajustes verifica tanto el saldo corregido como la conservación del esperado original.

La regresión ampliada del arqueo sorpresa completo encontró que su formulario omitía Neveras, aunque el servidor las exigía. El formulario usa ahora los artículos solicitados del arqueo, incluyendo Neveras; la prueba comprueba el campo, el envío por caja y la comparación posterior por otro administrador. La corrección afecta la web y conserva los contratos y datos del servidor.

El workflow ejecuta los 282 casos de navegador en tres trabajos independientes, uno por dispositivo, sin omitir casos ni añadir reintentos. El control final `checks` conserva su nombre y solo aprueba si terminan correctamente calidad y los tres trabajos de navegador. Los resultados finales quedan asociados al commit en el [PR #21](https://github.com/CristianDevLopez/SistemaControlGranizados/pull/21).
