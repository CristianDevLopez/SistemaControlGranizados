# Despliegue y operación

## Entornos

- Desarrollo: checkout local, `.env.local` con URL y clave **publicable** del proyecto exclusivo de Dexter.
- Pruebas automatizadas: PGlite aislado; servidor `127.0.0.1:5180` y PWA compilada en `.local/e2e-dist`. No usan datos del proyecto real.
- Preparación del negocio: Supabase `nglfyhcrpxuuqqnaeevf`. No habilitar ventas reales hasta cargar catálogo y completar el ensayo.
- Producción: proyecto Vercel del negocio y Supabase Dexter. Para un entorno permanente de pruebas, crear otro proyecto vacío con las mismas migraciones y sus propias claves. La configuración es independiente; no mezclar bases.

## Vercel

### Arqueos V64-09

**Turno y caja → Acciones → Arqueo** e **Inventario → Arqueo** abren el mismo formulario para administradores. Se puede contar con o sin turno, programar una sorpresa para una hora de hoy o pedir el conteo del próximo cierre o apertura. En Revisiones → Inventario se conserva el corte, el conteo y la decisión de un administrador distinto de quien contó. Quien lo programó puede revisarlo si no contó. Mientras nadie lo haya contado, quien inició un arqueo en turno lo puede quitar con **Quitar arqueo** en **Turno y caja** (pestaña Turno actual, debajo de "Arqueo en curso", o pestaña Acciones), y las ventas vuelven a quedar normales. Los arqueos de apertura no se quitan desde ahí.

Para un arqueo global pendiente, **Revisiones → Inventario → Revisar arqueo** abre el conteo original, lo esperado y la columna **Conteo del admin**. El revisor puede corregir cantidades y confirmar con o sin ajuste de inventario. Ambas decisiones conservan el original y el motivo. Aprobar el arqueo no cambia la referencia de inventario: se propone en **Configuración → Inventario → Referencia de inventario** y se aplica cuando otro administrador aprueba la propuesta. **Ver arqueo** abre el detalle en modo consulta.

Para recuperar una publicación con un arqueo V64-09 en curso, conserva la función compatible mientras se completa el conteo y se sincroniza la cola. La web anterior vuelve con el ID guardado antes de la promoción. Antes de restaurar una función anterior a V64-09, comprueba desde la aplicación que las operaciones y programaciones V64-09 se hayan atendido.

### Correcciones de compras y gastos

Desde **Compras y gastos** o el detalle del turno, **Corregir** muestra el efecto antes de enviar la solicitud. Otro administrador, distinto del custodio del pago, decide en **Revisiones → Otros admins**. El registro original sigue vigente hasta la aprobación. Un turno cerrado conserva su conteo original y muestra el ajuste posterior. El archivo `correcciones_compras_gastos.csv` usa el mes contable original y conserva motivo, versiones, solicitante y aprobadores.

Para ampliar este flujo con un reparto de categorías, extiende el plan validado en `src/domain/expense-correction.ts` y su vista previa. El reparto debe conservar un solo pago y la suma original antes de pasar por la misma aprobación.

### 3 de diciembre · publicación desde main protegido

La web automática de Git `dpl_FeaDUgKWLTfiMDcBPcLrD3nKgmss` sirvió `/assets/index-DMUlrff_.js` desde `5b26a127` después del hotfix del 2 de diciembre. La función 59 ya contenía la corrección. El aviso vuelve al código versionado y GitHub exige el check agregado `checks` de GitHub Actions para integrar un PR actualizado, también a administradores.

Se ensayó `git.deploymentEnabled` en la rama `codex/v64-ensayo-git`. Vercel omitió el despliegue de `8efa1f4` y creó el preview `dpl_AWvF33G9LujGkWRR22UntgeB3epe` al retirar la regla en `9a0ffe7`. En esa entrega se bloqueó la publicación automática de `main` para promover manualmente cada candidato. El flujo vigente se describe en [GitHub Actions y publicación](#github-actions-y-publicación).

Para recuperar la web anterior, el despliegue original es `dpl_FeaDUgKWLTfiMDcBPcLrD3nKgmss`. Su código está en `5b26a127` y el ensayo separado de reconstrucción es `dpl_CpLnFuAUkhgnUc1Ca1tLJz1FauKv`. El esquema de esta entrega es el del commit anterior. Para ensayar su restauración, ejecutar `npx vitest run tests/backup.test.ts` en un checkout limpio con `npm ci`. La prueba aplica las migraciones a PGlite, cifra una base con registros ficticios y una imagen de muestra, restaura en otra instancia y compara el estado y la imagen. Para el respaldo externo y su activación, ver [Respaldos](RESPALDOS.md).

### 2 de diciembre · aviso de revisión antes de enviar el cierre

Corregido el mensaje «Otro administrador debe revisar el cierre» que aparecía al consultar un turno con conteos terminados pero sin entrega de efectivo confirmada. La revisión muestra ahora «Falta enviar el cierre. El cajero debe confirmar la entrega de efectivo en Turno y caja» y mantiene la consulta sin acciones de aprobación hasta recibir ese envío. El servidor distingue también turno ausente, cierre archivado y caja propia. Autorizar la apertura de otra persona no impide revisar su cierre.

Publicados web `dpl_AuQcPF69e67sKSE9eiVnoizLhf5s`, bundle `/assets/index-BY00dN7g.js`, y función `dexter` **59**. Pasaron **498 pruebas en 67 archivos**, TypeScript, Deno, compilación y formato. Aprobaron **seis casos nuevos** de navegador con y sin ajuste, incluidos intentos desde clientes anteriores, más **18 regresiones** de caja propia, venta entre equipos, timeout sin duplicados y actualización PWA con operaciones pendientes. Los casos nuevos requirieron corregir su preparación para respetar el modo de cuadre y la comparación del segundo conteo; la repetición final aprobó en escritorio, iPhone y Android.

Candidato, dominio público, PWA, salud, CORS y bloqueo anónimo verificados. Los **37 módulos** descargados del servidor coinciden byte por byte con la fuente fija `.local/closing-review-release`. El acceso público respondió HTTP 200 sin errores de JavaScript ni desbordamiento en los tres perfiles. Bypass temporal retirado y cero nuevos comprobados. No se aplicaron migraciones ni comandos de negocio.

Recuperación: web anterior `dpl_8HtmBQFSXvpE2UyiiUpf1P3eWj6d`; servidor anterior en `.local/closing-review-server-before`, descarga publicada en `.local/closing-review-server-published` y manifiesto en `.local/closing-review-release-manifest.json`. Para volver atrás, promover o restaurar el despliegue anterior y desplegar la función desde su copia; repetir `scripts/verify-release.ps1`.

### 1 de diciembre · Dexter v6.3 anulaciones, inventario y arqueos

Publicada la entrega conjunta V63-01 a V63-06. Las bolsas y paquetes pueden solicitar anulación por unidad, con motivo y aprobación de otro administrador conectado. Se revierten las cantidades originales y se conservan apertura, responsables, conteos y movimientos. Inventario incorpora cuatro acciones explicadas, aperturas del turno y pestañas administrativas persistentes. Caja agrupa arqueos y cierre; los arqueos programados permiten editar/quitar y la apertura personalizada pide exclusivamente los artículos seleccionados. La revisión global compara contado, esperado y diferencia antes de aprobar o rechazar. Ver [validación y operación v6.3](V63-VALIDACION.md).

Web `dpl_gNJuey411r9wWhvdND6AAbYwGU8h`, bundle `/assets/index-CI7uHlLJ.js`, función `dexter` versión **58**. La migración compatible `20261202011850_dexter_v63_opening_voids` está aplicada. Telegram sigue **apagado**, con `dexter-v4-minute` inactivo. Las huellas de las 12 colecciones del negocio resultaron idénticas antes de la migración y después de publicar. Las tres aperturas del incidente permanecen sin anular y elegibles al finalizar la comprobación; sus responsables deben solicitar y aprobar las correcciones. Los cuatro avisos ya cerrados conservaron su estado.

Pasaron **494 pruebas en 67 archivos**, **15 casos nuevos de navegador** en escritorio/iPhone/Android y **30 regresiones de operación**, incluidas sincronización entre equipos, timeout y actualización PWA con pendientes. La primera ronda conjunta tuvo cuatro fallos de espera en los nuevos ensayos móviles; se corrigieron sus ayudas de navegación y los 15 casos completos aprobaron al repetir. TypeScript, compilación, Deno, formato y comprobación de diferencias correctos. El primer candidato de publicación omitía dependencias de compilación en `tests`; se completó la copia y el candidato final compiló y se verificó antes de promoverlo.

Se verificaron candidato, dominio público, PWA, salud, CORS, bloqueo anónimo y acceso público sin errores de navegador ni desbordamiento en tres dispositivos. Los **37 módulos TypeScript** descargados del servidor publicado coinciden byte por byte con la fuente congelada. Se retiró el bypass temporal de verificación y se comprobó que quedan cero. Los asesores de seguridad conservan únicamente las dos advertencias anteriores de configuración de Auth.

Fuente congelada y manifiesto SHA-256 en `.local/v63-release` y `.local/v63-release-manifest.json`; servidor anterior en `.local/v63-server-before`, publicado en `.local/v63-server-published`. Para recuperar la web anterior, `npx vercel rollback dpl_6uyknWSD62EZVufxbmRUwiNZ2gbj --yes --scope crisdevlopez`. Para recuperar la función anterior, desplegar desde `.local/v63-server-before` y repetir `scripts/verify-release.ps1`. La migración conserva compatibilidad con ambas versiones; no retirar el arreglo de permisos de Telegram.

### 1 de diciembre · Telegram desactivado por solicitud del titular

A las 20:08 de Colombia se registró el comando `776494a4-6121-4a70-8eda-cada3929f2f7` (`v4/configure`) de Cristian López, con `telegram.enabled=false`. Se verificaron el interruptor persistido, `dexter-v4-minute` inactivo, cero locales en `telegram_branches`, contexto desactivado y colas de envíos/resoluciones vacías. Se conservan grupos, reglas, histórico y configuración; no se modificó inventario ni dinero. La desactivación no demuestra por sí sola la causa del consumo anterior.

El primer intento desde la app falló por `permission denied for table job`. Se aplicó la migración compatible `20261202010434_dexter_telegram_scheduler_permissions`: el disparador usa `cron.alter_job` en vez de escribir directamente en el catálogo protegido de pg_cron. Once pruebas aprobadas, incluida una reproducción con rol sin UPDATE al catálogo. En ese momento la web y la función permanecieron en v6.2; posteriormente se publicó v6.3 manteniendo el apagado. Evidencia privada: `.local/telegram-off-verification.json`.

### 1 de diciembre · Dexter v6.2 día operativo

Publicados V62-01 a V62-04: día operativo de Colombia con corte inicial 06:00, reportes y CSV por día operativo, vencimiento de turnos con cobro de pendientes y configuración del corte con aprobación independiente. El resumen de Telegram queda a las **06:00 del día siguiente**, incluyendo la madrugada y marcando el resultado parcial si sigue abierto un turno. Ver [validación v6.2](V62-VALIDACION.md).

Web `dpl_6uyknWSD62EZVufxbmRUwiNZ2gbj`, bundle `/assets/index-BcJ-1QNI.js`, función **57**. Aplicada la migración compatible `20261201202108_dexter_v62_operating_day`, con respaldo privado de los registros anteriores y conservación de fechas reales. Pasaron **474 pruebas**, TypeScript, compilación, Deno, formato y **45 casos de navegador** en escritorio, iPhone y Android. Candidato, dominio público, PWA y API verificados; acceso público comprobado en los tres perfiles. Los **36 módulos** descargados del servidor coinciden con la fuente fija `.local/v62-release`. Bypass temporal retirado; cero entradas comprobadas.

Las huellas de negocio coinciden antes y después en 12 colecciones, incluidos 707 pedidos, 559 pagos, 20 turnos, 61 conteos y 3173 movimientos. Se preservó el turno que se abrió durante el desarrollo. No se activó inventario ni se crearon arqueos o aprobaciones. Los asesores de seguridad no variaron. Recuperación: web anterior `dpl_HpPMAFcqWbL65MmU7qxkUxg75yF9` y función **56** en `.local/v62-server-before`; conservar movimientos posteriores al reparar metadatos.

### 1 de diciembre · Dexter v6.1 completa

Publicados los 13 requisitos restantes, con trazabilidad completa V61-00 a V61-16 en [validación v6.1](V61-VALIDACION.md). Web `dpl_HpPMAFcqWbL65MmU7qxkUxg75yF9`, bundle `/assets/index-D1eIJz6x.js`, función **56**. Pasaron **464 pruebas** en 62 archivos, TypeScript, Deno, compilación, formato y **87 casos distintos de navegador** en escritorio, iPhone y Android, con revalidaciones de los casos corregidos. Incluyen PWA con pendientes, venta entre equipos, reintentos, permisos, tanques/rayas, lectura matutina, pérdidas y cierres. El acceso de la web pública también se comprobó en los tres perfiles, sin errores JavaScript ni desbordamiento horizontal.

Se aplicaron `20261201184658_dexter_v61_reported_loss_approval` y `20261201193632_dexter_v61_scheduled_audit_activation`: validan aprobación independiente de pérdidas y activación por el cajero de una programación administrativa ya vencida. La segunda conserva la reserva al administrador de los arqueos manuales. Ambas mantienen los clientes y la cola anteriores.

Candidato, dominio público, PWA y API verificados. Los **35 archivos TypeScript** descargados del servidor coinciden con la copia fija `.local/v61-rest-release`; bypass temporal retirado y cero entradas comprobadas. Los asesores de seguridad no variaron. Huellas intactas: 707 pedidos, 557 pagos, 968 entregas, 19 turnos, 59 conteos, 7 gastos, 3173 movimientos y configuración.

No se activó inventario ni se crearon conteos o aprobaciones del negocio. Los diez tanques de 12 L se proponen juntos desde Configuración → Inventario → Tanques; las rayas reales se cargarán después de medirlas. El arqueo físico y las aprobaciones siguen a cargo de sus responsables. Un arqueo sorpresa programado se activa desde un cliente conectado cuando llega la hora y hay un turno disponible.

Recuperación: web anterior `dpl_FhimN3WTBzXhh4dP3rVWXB4SDzDo`; servidor anterior **55** en `.local/v61-rest-server-before`. Las migraciones conservan compatibilidad con ambos. Las correcciones del negocio se revierten mediante nuevos movimientos registrados. Evidencia y definiciones SQL anteriores en [validación v6.1](V61-VALIDACION.md).

### 1 de diciembre · v6.1 conciliación y privacidad

Publicados V61-02, V61-03 y V61-04, junto al hotfix V61-00: web `dpl_FhimN3WTBzXhh4dP3rVWXB4SDzDo`, bundle `/assets/index-Cn8_7KF8.js`, función **55**. Pasaron 443 pruebas, TypeScript, Deno, compilación y 24 casos de navegador (escritorio/iPhone/Android), incluida PWA con pendientes, timeout sin duplicación y venta entre equipos. Candidato, dominio público, PWA y API verificados; 31 módulos del servidor coinciden con la fuente; bypass temporal retirado. Sin migraciones ni movimientos de negocio. Esta entrega fue parcial; la entrega final se documenta en [seguimiento v6.1](V61-VALIDACION.md).

### 1 de diciembre · hotfix v6.1 de gastos

Publicado V61-00: `dpl_8NsxdLfrSRwhQgMkDgcc7J3ML6PY`, bundle `/assets/index-Tvbn0FMA.js`. Pasaron TypeScript, compilación, 439 pruebas y seis casos de navegador en escritorio, iPhone y Android. Candidato, dominio público, PWA y API verificados; bypass retirado y comprobado. Sin migraciones ni cambios de inventario. Ver [seguimiento v6.1](V61-VALIDACION.md).

### 1 de diciembre · Dexter v6

Publicados los requisitos V6-01 a V6-41; ver [validación y prueba del cliente](V6-VALIDACION.md). Producción final: `dpl_G6n2J2KrQCYUYAUkM7Kr2JNFus7D`, bundle `/assets/index-DuyS95Vj.js`, función `dexter` **54**. Se aplicaron las migraciones compatibles `20261201011330_dexter_v6_sync` y `20261201061917_dexter_staff_pin_change`. Pasaron 438 pruebas automatizadas, TypeScript, Deno, compilación y pruebas de navegador en escritorio, iPhone y Android, incluidos PWA con pendientes, ventas entre equipos y reintentos sin duplicados. Candidato, dominio público, PWA, API y 31 módulos descargados del servidor verificados. Bypass temporales retirados y comprobados.

Se conservaron las huellas de pedidos, pagos, entregas, turnos, conteos, gastos, inventario y configuración. Las recetas solicitadas, las categorías nuevas y la reclasificación de Claudia/Frolix quedaron como tres propuestas reales de Cristian López en **Revisiones → Otros admins**, cada una pendiente de otro administrador. La publicación no activa la referencia física: `v5.activatedAt` sigue vacío hasta que se realice y apruebe el arqueo global. Copia anterior del servidor: `.local/v6-before-20261201`; copia publicada verificada: `.local/v6-published-20261201`; fuente final: `.local/v6-release-final-20261201`. Web previa al inicio: `dpl_GSb1oNtunrSVszAPXfquhyALC3Au`.

La sincronización protocolo 6 consulta deltas por revisión y conserva comandos antiguos y la cola offline. La auditoría y las versiones antiguas de parámetros se cargan por páginas al abrir sus pantallas. En el ensayo aislado de 10.000 registros, una respuesta sin cambios pesó 1.215 bytes y la actualización tras una venta 8.110 bytes frente a 5.617.270 del estado completo (JSON sin comprimir; no consumo facturado). El conector no permitió leer los logs de producción; queda pendiente la observación operativa de tiempos de espera y consumo real.

### 30 de noviembre · conciliación de sincronización

Publicados la función `dexter` **53** y el despliegue `dpl_DbmRZ1oVM56aqjZde26dCKPotgdf`, bundle `/assets/index-B99pEmpr.js`. Se verificaron candidato, dominio público, PWA, salud y los **31 archivos descargados** del servidor; coinciden con el código validado. El bypass temporal se retiró y verificó. No se aplicaron migraciones.

La app reconoce operaciones ya guardadas por la referencia completa del pedido. Los cobros exigen coincidencia de importe, productos conservados en la intención, adiciones, medio, cuenta, comprobante, cupones y entrega solicitada. Un intento antiguo sin evidencia suficiente permanece en revisión. Una cadena del mismo responsable, dispositivo y turno puede conciliarse cuando su última edición absoluta coincide; no se dan por cumplidos nombres o adiciones anteriores que esa edición no sobrescribe. La resolución `matched` conserva los intentos y el motivo, sin repetir pagos ni inventario.

Los conflictos de la cola se comprueban automáticamente al sincronizar; sin novedades se evita repetir esa lectura para la misma revisión e identificadores. **Revisiones → Sincronización** agrupa los intentos por pedido y ofrece **Comprobar registros del pedido**, con el resultado o la diferencia encontrada. Esta comprobación puede reconocer hechos de un turno cerrado sin modificarlo. **Volver a registrar** conserva sus restricciones de permisos y turno original abierto. Los vínculos desde clientes antiguos se rechazan si apuntan a otro pedido o no acreditan coincidencia. Mientras un cobro espera confirmación, se impiden nuevas ediciones o entregas del mismo pedido. El error de versión explica que la copia está desactualizada, sin atribuirlo necesariamente a otro dispositivo.

Pasaron **407 pruebas automatizadas**, la compilación, **24 pruebas de navegador** en escritorio, iPhone y Android y **nueve revalidaciones finales** de conciliación, recuperación de timeout y actualización PWA con pendientes. La suite incluye venta entre dos equipos, rechazo de vínculos ajenos, diferencias de pago, conservación de entregas e intentos antiguos malformados. El pedido `2C152988`, sus pagos, los turnos y los conteos conservaron sus huellas antes y después; el servidor tenía cero conflictos pendientes en ambas muestras. No se reescribieron las conciliaciones históricas del incidente.

Respaldo del servidor anterior: `.local/sync-fix-before-20261129`; descarga publicada: `.local/sync-fix-published-20261130`; copia de publicación: `.local/sync-fix-release-20261130`. Web anterior: `dpl_G8EUdUu6aYPv1i5FU9Sda4BQtjsC`. Para recibir el cambio en cada equipo, elegir **Actualizar app** y después **Sincronizar ahora**, conservando los datos del navegador.

### Dexter v5 · cierre de pendientes del 29 de noviembre

Se publicaron la función `dexter` versión **52** y la web `dpl_G8EUdUu6aYPv1i5FU9Sda4BQtjsC`, bundle `/assets/index-BxMDrjfa.js`. El candidato se verificó antes de promoverlo; el dominio público, la PWA y la salud del servidor se comprobaron después. Se retiró y verificó el bypass temporal de Vercel. La entrega incorpora los pendientes de v5: paquetes y lotes de dulces con costo por presentación, recetas aprobadas con fecha de vigencia, insumos por paquetes, arqueo global con niveles de tanques y referencia elegible, merma de líquido por bolsa, pedido mensual sugerido, corrección de tamaño/sabores, pistas de cierre, revisión posterior, devolución de traslados con origen cerrado, menciones de Telegram y resolución explícita de conflictos. Ver [prueba de aceptación y respuestas al cliente](V5-PRUEBAS-CLIENTE.md).

Se aplicaron `20261130020928_dexter_v5_inventory_forecast` y `20261130022110_dexter_order_leases`. La aprobación del arqueo se guarda en su revisión; los conteos originales permanecen inmutables. La nueva referencia conserva movimientos posteriores al corte, incluso si comparten la misma hora. El ajuste que fija la referencia no se computa como consumo. Los pedidos se reservan mediante una tabla privada con RLS, sin lecturas completas del historial; la reserva se renueva cada 30 segundos mientras la pestaña está visible y vence a los 90 segundos. Los pedidos ya compartidos quedan en consulta sin conexión; los nuevos locales conservan su flujo offline. El responsable puede volver a registrar su operación en su turno aún abierto, con comprobación y motivo; los casos de otro responsable o de turnos cerrados requieren revisión administrativa.

Pasaron **390 pruebas automatizadas**, incluidas las migraciones en PGlite, la API del arqueo, la equivalencia del saldo agregado, el acceso a las reservas sin cargar el historial y la activación de recetas desde una venta acotada. La compilación de producción pasó. La suite inicial de escritorio aprobó 67 de 73 casos; las correcciones de compatibilidad y las pruebas adaptadas aprobaron en las ejecuciones dirigidas posteriores. Se verificaron después 12 flujos de escritorio y 19 móviles; un caso largo de superadministrador en WebKit agotó 40 segundos y se repitió con 60 segundos de límite, sin cambiar el producto para ocultar el fallo. La ejecución final aprobó sus **nueve casos**: superadministrador, arqueo global y bloqueo entre equipos en escritorio, iPhone y Android.

La descarga final de los **27 módulos** del servidor coincide con el código validado. Los controles de seguridad de la base no encontraron errores. Durante la comparación previa y posterior a las migraciones se registró un cobro real concurrente: un pedido, un pago y ocho movimientos a las 22:00:50 de Colombia. Los turnos y conteos conservaron sus huellas; las migraciones de esta entrega no modifican registros del negocio. El respaldo del servidor anterior está en `.local/v5-inventory-before-20261129`, la descarga final en `.local/v5-inventory-final-published-20261129`; el despliegue web anterior es `dpl_FtoiVKqEnrW3LX8bqjsC22BoMSyG`.

Se conserva la optimización agregada de Telegram y su interruptor general. No se añade ninguna tarea programada ni se activa un plan de pago. Las muestras locales de las 22:00 y 22:06 están en `.local/v5-inventory-egress-before.json` y `.local/v5-inventory-egress-after.json`: hubo cuatro pedidos adicionales, actividad de consultas y respuestas HTTP 200 del programador. Es una ventana con actividad y no permite atribuir lecturas a un período ocioso ni estimar transferencia facturada. Continúa el seguimiento de Free descrito abajo.

El modelo por paquetes se activa al elegir un **arqueo físico real** ya aprobado como referencia, desde **Configuración → Inventario → Referencia de inventario** y con la aprobación de otro administrador. Preparar las capacidades de los tanques y programar el arqueo global del **1 de diciembre de 2026** desde la app; publicar no inventa existencias ni sustituye ese trabajo. Las alertas de dulces comienzan desactivadas y requieren revisar su histórico antes de habilitarlas.

### Dexter v5 · primera entrega del 29 de noviembre

La función `dexter` versión **50** incorpora las primeras correcciones de v5. La revisión administrativa conserva el efectivo y los conteos originales aunque el administrador sea receptor de un traslado pendiente. La exportación funciona en ese estado y conserva la marca de recepción a ciegas del traslado. Las anulaciones aprobadas en el flujo v4 reintegran los componentes realmente consumidos y revierten los pagos en su turno y medio originales. Las aprobaciones tardías añaden una corrección del esperado de caja y de la merma, conservando los conteos físicos.

La migración `20261129235700_dexter_v5_cash` cerró exclusivamente las siete anulaciones históricas identificadas, por $236.000. Sus datos anteriores están en `private.v5_void_cleanup_backup`. Se verificó que solo cambiaron `resolvedAt` y la nota de limpieza de esas siete ventas. Los pagos, movimientos de inventario, turnos y conteos conservaron sus huellas. Durante la ventana de publicación se crearon otros pedidos del negocio, por lo que el conjunto completo de pedidos cambió por actividad concurrente.

«Confirmar sin ajustar inventario» aplaza la merma de inventario y el consumo de componentes hasta verificar la apertura; el faltante de efectivo se registra al confirmar y esa verificación solo lo recalcula. Las diferencias de recepción generan un único caso de tipo **Efectivo**, que se actualiza al corregir lo recibido. El cierre conserva la diferencia aunque la recepción haya ocurrido antes de su revisión. Se bloquea el reenvío de cierres devueltos. La apertura muestra los esperados únicamente después del primer intento. El empleado recibe los agregados de efectivo después de su primer conteo de cierre. Revisiones muestra porcentajes de coincidencia por período y clasifica anulaciones y pedidos sin pagar en Caja. Los saldos de inventario incorporan el último conteo y la variación; las correcciones nuevas permiten elegir un motivo clasificado.

La migración `20261129235836_dexter_v5_telegram_switch` incorpora el interruptor general. Al apagarlo se excluye el local de la preparación periódica y se detienen envíos y reintentos. Un disparador privado desactiva `dexter-v4-minute` cuando todos los locales están apagados y lo reactiva al encender alguno. Las pruebas verificaron el disparador con un programador simulado y la ausencia de lecturas de historial. La implementación agregada de v48 permanece en el servidor. El seguimiento diario de Supabase Free continúa pendiente de jornadas comparables. La muestra durante esta entrega tuvo actividad comercial y no sirve para proyectar un consumo en reposo.

El respaldo del servidor anterior está en `.local/v5-before-20261129`; su descarga verificada está en `.local/v5-final-published-20261129`. El despliegue web anterior es `dpl_6ZzjZLemoajKm5DDewEB39m9mnWu`. Las dos migraciones conservan el contrato del servidor anterior para permitir su recuperación.

Se publicó la web `dpl_FtoiVKqEnrW3LX8bqjsC22BoMSyG`, bundle `/assets/index-NW3cMWja.js`. Se verificaron candidato, dominio público, PWA, salud y la coincidencia de los 26 módulos descargados del servidor. Pasaron 369 pruebas automatizadas. La ejecución inicial de navegador aprobó 84 de 87 casos; se actualizó la prueba de anulación para elegir la nueva justificación obligatoria. Las 18 verificaciones dirigidas posteriores aprobaron, incluidas esa anulación en los tres dispositivos, recuperación de timeout y venta entre dos equipos. Se retiró y verificó el bypass temporal de Vercel. Las comprobaciones de seguridad de la base no encontraron errores nuevos.

Esta primera entrega fue parcial; sus pendientes de implementación quedaron cubiertos en la entrega descrita arriba. El aviso rojo de operaciones fallidas ya estaba disponible, con pedido y monto cuando se conocen. El arqueo físico del 1 de diciembre requiere ejecución y aprobación del equipo del negocio.

El 29 de noviembre de 2026 se publicó la primera entrega de ahorro de transferencia para conservar Supabase Free. La función `dexter` versión **48** está activa y la migración `20261129192732_telegram_egress` está aplicada. Telegram conserva su ejecución cada minuto. El despachador consulta configuración y avisos pendientes sin cargar el historial; el pronóstico recibe saldos y consumos agrupados por artículo y día y se recalcula al cambiar sus entradas o el día colombiano. El resumen consulta únicamente los datos del día cuando corresponde y conserva su deduplicación. La preparación de Telegram incrementa la revisión únicamente al crear avisos o cambiar datos visibles, incluidas mermas vencidas y retención. La expiración de fotos también invalida la vista.

Se verificaron 359 pruebas automatizadas; la prueba de venta entre dos equipos agotó su límite de 30 segundos durante la ejecución conjunta y pasó al repetirla por separado (7,53 segundos). Compilación correcta y 11 pruebas de navegador aprobadas: recuperación de timeout sin duplicados, consulta de cierres, actualización PWA con pendientes y apertura/cobro/cierre desde admin y superadmin en escritorio, iPhone y Android. Los 26 módulos TypeScript descargados coinciden con el código validado. La web, PWA y salud pública se verificaron con el bundle vigente `/assets/index-g5fsSlcI.js`. La entrega corresponde al servidor.

En producción, el contexto inicial agregado midió 50.528 bytes y el contexto sin novedades 1.160 bytes, frente a los aproximadamente 4.256.411 bytes del estado completo anterior. Estas medidas son JSON sin comprimir, no transferencia facturada. Entre las 14:34:33 y las 14:35:38 de Colombia hubo cero lecturas completas adicionales y cero pedidos nuevos; la revisión permaneció en 4439 hasta la comprobación de las 14:36:06. Las respuestas recientes del programador fueron HTTP 200. La copia anterior del servidor está en `.local/egress-investigation-20261129`, la descarga verificada en `.local/egress-after-20261129`. Para recuperar el servidor anterior, desplegar desde la copia anterior con la CLI autenticada y repetir `scripts/verify-release.ps1`; la migración conserva los contratos anteriores.

### Seguimiento de Supabase Free

El [informe de transferencia de v6.4](EGRESS-V64.md) detalla el perfil por operación, la medición diaria de las 15:00 de Colombia y la decisión del 26 de diciembre de 2026.

La medición inicial del panel del 29 de noviembre muestra 7,269 GB en el ciclo 9 de noviembre–9 de diciembre. El panel puede retrasar su actualización hasta una hora. Los agregados y la medición del panel se conservan en `.local/egress-monitoring`. Ejecutar `supabase db query --linked --file scripts/measure-egress.sql` para obtener fecha, pedidos, lecturas completas, lecturas del mostrador y salud reciente del programador. Comparar contadores únicamente si `stats_reset` coincide. Las fechas se interpretan en Colombia.

Se creó el seguimiento local `medir-consumo-de-dexter-free` en este hilo, a las 15:00 de Colombia, con cuatro ejecuciones: una base y tres intervalos diarios. Requiere que el equipo y la aplicación puedan ejecutar la automatización. Se consultará el panel con el perfil Edge CritianDevLopez. Si falta alguna muestra, registrarla como faltante y ampliar la observación sin inventar resultados. La meta es un promedio máximo de 130 MB/día y una proyección máxima de 4 GB por ciclo. Si reaparecen lecturas completas periódicas sin actividad, corregir su causa. Tras tres jornadas comparables, si se supera la meta, implementar la segunda entrega autorizada: sincronización incremental compatible, retiradas de registros visibles, recuperación completa y cobros v4 acotados con equivalencia probada. Si cumple, conservar la versión y pasar a revisión semanal. El consumo mensual real queda pendiente de estas mediciones.

El 28 de noviembre de 2026 se corrigió el bloqueo del cierre que mostraba «Completa el conteo de apertura» tras pausar las ventas con `start_closing`. La consulta del cierre reconoce `v4ClosingStarted`, igual que el envío del conteo, y permite continuar un turno del día anterior sin repetir ni modificar su apertura. La función `dexter` versión **47** está publicada; sus 25 módulos descargados coinciden con el código validado. Pasaron 354 pruebas automatizadas, la compilación y 15 pruebas de navegador en escritorio, iPhone y Android: cierre completo con v4, actualización PWA con operaciones pendientes, reintento sin duplicados y venta entre dos equipos. Se verificaron la web pública, la PWA y la salud del servidor. El bundle sigue siendo `/assets/index-g5fsSlcI.js`, idéntico al publicado; no fue necesario crear ni promover un nuevo candidato web. No se aplicaron migraciones ni cambios a registros del negocio. La copia anterior del servidor está en `.local/closing-fix-before-20261128`. En una ventana que ya muestre el error basta con **Reintentar consulta**.

El 28 de noviembre de 2026 se reinició el conteo de mermas por solicitud de Diego Gallo, desde las 00:00 de Colombia de ese día. La migración `20261128184526_merma_tracking_reset` fija `v4.lossTrackingFrom=2026-11-28` exclusivamente para el local existente. Las siete mermas anteriores permanecen en **Revisiones → Mermas → Ver historial anterior al reinicio**, en consulta; el conteo vigente quedó en cero. Los indicadores, las pistas de sobrantes y los reportes respetan el corte; revisar un cierre anterior después del reinicio conserva su fecha original. La exportación identifica los registros anteriores con `anteriorAlReinicio`. El reporte de líquido mantiene el saldo físico de entrada al cortar el período.

Se publicó el despliegue `dpl_6Y8T3zgBF5WHY4cbV3o4sy4TPoN3`, bundle `/assets/index-g5fsSlcI.js`, y la función `dexter` versión **46**. Pasaron 353 pruebas automatizadas y seis pruebas de navegador en escritorio, iPhone y Android. Se verificaron candidato, dominio público, PWA, salud y los 25 módulos descargados del servidor. Las huellas de los 584 pedidos, 455 pagos, 15 turnos, 42 conteos, 105 solicitudes y 2337 movimientos de inventario resultaron idénticas antes y después; también los demás ajustes de configuración. Se retiró y verificó el bypass temporal de Vercel. El servidor anterior está en `.local/merma-reset-before-20261128`.

El 28 de noviembre de 2026 se publicó Dexter v4 completa: nombre del pedido persistente, cierre en dos pasos y revisión versionada, Mermas y conciliaciones, recepción con cantidades anunciadas, gastos clasificados y logística, recetas y conteos de dulces, búsqueda de inventario, campañas Versus y exportación detallada por fechas colombianas. Ver [prueba del cliente](V4-PRUEBAS-CLIENTE.md).

Producción: `dpl_7DHDfLsknSMxvjSgLU5dBVn3TSgu`, bundle `/assets/index-Do5qa_Ej.js`, función `dexter` versión **45** y migración `20261128141113_dexter_v4`. Se verificaron candidato, dominio público, service worker, salud y los 25 módulos del servidor descargado. El estado anterior se conserva en `private.v4_rollout_backup`; 584 pedidos, 455 pagos y 15 turnos permanecieron idénticos. La cola anterior de 341 avisos quedó comprobada y archivada en las tablas privadas `v4_notification_archive` y `v4_notification_dispatch_archive` antes del corte. Las bolsas de dulces existentes se convirtieron a su unidad base sin eliminar movimientos.

Telegram despacha cada minuto mediante `dexter-v4-minute`, incluso sin la app abierta. El destino inicial es Dexter’s · Admins; el resumen diario está a las 22:00 de Colombia y se configura desde la app. Se comprobó un envío técnico real al grupo, la edición de su mensaje original y la respuesta sin sonido al resolverlo. El secreto del bot permanece en el servidor. La credencial del programador se guarda en Vault y en la función; no se expone en la app ni en los logs. El bypass temporal de Vercel se retiró tras verificar el candidato. La copia anterior de la función está en `.local/v4-full-before-20261128`.

El 25 de noviembre de 2026 se publicó la resolución de transferencias en disputa por el administrador receptor y la corrección de inventario mediante saldo final. La revisión del cierre identifica explícitamente el conteo final del administrador. Se aplicó `20261125211500_transfer_dispute_resolution`, se publicó la función `dexter` versión 40 y se verificaron el candidato, la web pública, el service worker y el bundle `/assets/index-Bc6JKT4T.js`. El motor descargado del servidor coincide con el validado localmente.

El 25 de noviembre de 2026 se publicaron los gastos desde cuentas administrativas, la recepción de envíos a ciegas desde caja y el registro directo de traslados por el custodio del origen. Se verificaron la web de producción, el service worker y la función `dexter` versión 39. La publicación no requirió migraciones.

El 24 de noviembre de 2026 se publicó el catálogo de sabores con las diez fotos, el cálculo de vuelto en el mostrador y el historial de promociones. El cajero solicita autorización para abrir caja y el primer conteo de cierre se hace a ciegas. Si hay diferencias, el segundo recupera los valores ingresados y muestra los esperados. Se verificaron el bundle público, las fotos precargadas por la PWA y la función `dexter` versión 36. La entrega no requirió migraciones.

El 23 de noviembre de 2026 se publicó la lectura acotada de operaciones del mostrador y la escritura de los registros que cambian. La migración `20261124010827_dexter_counter_state` agregó una lectura separada para la función `dexter` versión 34. Se verificó que la API anterior conserva su contrato, que el candidato y el dominio público sirven el mismo bundle y que los reintentos automáticos se espacian ante fallos temporales.

El 23 de noviembre de 2026 se publicó el reintento de operaciones interrumpidas por un timeout de base de datos. La función `dexter` versión 32 devuelve `RETRY_SYNC` y la PWA recupera conflictos antiguos de este tipo cuando el servidor no tiene una revisión registrada. Se verificó el candidato antes de promoverlo y después se comprobó el mismo bundle en el dominio público. No se aplicaron migraciones.

El 23 de noviembre de 2026 se publicó la corrección de la base de apertura. Dexter usa el efectivo aprobado en el último cierre y resta el remanente que ya salió de caja. La función `dexter` versión 31, el dominio de producción y el service worker se verificaron tras el despliegue. No se aplicaron migraciones.

El 22 de noviembre de 2026 se publicó el aviso persistente de actualización y la instalación con registros locales pendientes. La función `dexter` versión 29 impide reabrir los conflictos archivados del incidente. En el local principal se archivaron 28 intentos de sincronización de tres pedidos y se verificó que la bandeja quedó en cero. Se conservaron los pedidos, pagos, entregas e inventario registrados. No se aplicaron migraciones.

El 22 de noviembre de 2026 se publicó la revisión conjunta de operaciones de un pedido y la actualización de la PWA con conflictos ya recibidos por el servidor. Se verificaron el dominio de producción, el service worker y la función `dexter` versión 28. El despliegue no requirió migraciones.

El 21 de noviembre de 2026 se publicó la corrección de sincronización y envío a caja con la función `dexter` versión 27. Se verificaron el dominio de producción, el bundle, la PWA y la respuesta de salud. El despliegue no requirió migraciones.

El 21 de noviembre de 2026 se publicó Dexter v3. La migración `20261121174910_dexter_operacion_v3` está aplicada y la función `dexter` está activa en Supabase (versión 23). Se verificaron el dominio de producción, el bundle v3, la PWA y el endpoint de salud.

Actualización del 14 de noviembre de 2026: migraciones de permisos y revisión de cierres aplicadas, función `dexter` versión 13 activa y frontend de producción publicado. Se verificaron el dominio, el bundle con los controles nuevos, el backend correcto y la actualización PWA. Los registros del negocio conservan sus huellas antes y después del despliegue. Ver [cuadres e inventario](CUADRES.md) y [validación](VALIDACION.md).

Publicada para revisión en **https://dexter-granizados.vercel.app**, bajo `cristiandevlopez@gmail.com`, equipo `crisdevlopez` (Dev), proyecto `dexter-granizados`. El titular eligió Hobby gratuito; no se activó ningún plan de pago. [Vercel restringe Hobby al uso personal no comercial](https://vercel.com/docs/limits/fair-use-guidelines). Resolver esa condición de alojamiento antes de operar el negocio.

1. La CLI ya está conectada y este directorio está vinculado al proyecto. En otro equipo, iniciar sesión con `npx vercel login` y vincular con `npx vercel link --yes --scope crisdevlopez --project dexter-granizados`.
2. `VITE_SUPABASE_URL=https://nglfyhcrpxuuqqnaeevf.supabase.co` y `VITE_SUPABASE_PUBLISHABLE_KEY` están configuradas en los tres destinos de Vercel. Solo son valores públicos; no se subieron claves de servicio, sesiones ni códigos de arranque.
3. `vercel.json` fija el preset Vite, la instalación con `npm ci`, la compilación con `npm run build` y la salida en `dist`. Vercel publica la web de `main` mediante su integración con GitHub.
4. La función de Supabase usa el dominio publicado como `APP_URL` predeterminada y lo incluye en los orígenes permitidos. También permite los dos orígenes locales para esta etapa de revisión. Las variables de servidor `APP_URL` y `ALLOWED_ORIGINS` permiten sustituir esos valores por entorno; en producción definitiva, limitar los orígenes a los dominios usados allí. Auth tiene como Site URL `https://dexter-granizados.vercel.app` y admite el destino exacto `/recuperar-contrasena` para los enlaces de recuperación.
5. Se verificaron HTTPS, archivos PWA y CORS: origen publicado aceptado, dominio ajeno rechazado y lectura anónima bloqueada. Falta validar acceso real con Google o contraseña y dispositivo y el ensayo completo con el equipo de caja.

`vercel.json` configura las rutas de la app y la revalidación de `sw.js`. Dexter busca actualizaciones al abrir, al volver a primer plano, al recuperar conexión y cada minuto mientras está visible. Cuando la versión ya se descargó, **Actualizar app** aparece en la cabecera incluso con el turno abierto. La app conserva la cola y las fotos guardadas en el equipo y retoma la sincronización al volver a abrir. Para pasar desde una versión anterior que no muestra el aviso, cierra todas las ventanas y pestañas de Dexter y vuelve a abrir en el mismo navegador. Las pruebas usan el modo `e2e`; **no desplegar ese modo** ni su directorio.

### GitHub Actions y publicación

`Validar Dexter` comprueba formato, TypeScript, pruebas del dominio, compilación y los tres perfiles de navegador. El check agregado `checks` solo aprueba si terminaron correctamente `quality` y todas las variantes de `e2e`. Una rama se valida al abrir o actualizar su PR; `main` se vuelve a validar después de integrar. Las ejecuciones anteriores del mismo PR se cancelan cuando llega un commit nuevo.

Vercel genera vistas previas para las ramas de PR. Cada cambio en `main` inicia automáticamente una compilación de producción de `dexter-granizados`. Al completarla con éxito, Vercel asigna el dominio público. La validación posterior de GitHub corre en paralelo. El control previo es el check obligatorio `checks` del PR actualizado.

1. **Antes de integrar**, guardar el ID activo con `npx vercel inspect dexter-granizados.vercel.app --scope crisdevlopez`. Si la web requiere cambios en Supabase, el publicador debe respaldar la función, aplicar las migraciones compatibles, publicar la función y comprobar su salud y compatibilidad con la web anterior y las operaciones pendientes antes del merge. La integración de Vercel solo publica la web. Si las versiones son incompatibles, separar la entrega en etapas compatibles.
2. **Al integrar**, comprobar en Vercel que la fuente del despliegue de producción sea el SHA de `main` en GitHub. Para una entrega normal basta con el merge. Evitar un segundo despliegue por CLI.
3. **Después de publicar**, verificar que el dominio apunte al ID nuevo con `vercel inspect` y ejecutar `./scripts/verify-release.ps1` para comprobar la web, la PWA y la API. Registrar en `.local/` el PR, SHA, IDs anterior y nuevo, bundle, versión de la función y resultados de CI. Ante una regresión, ejecutar `npx vercel rollback <id-anterior> --yes --scope crisdevlopez` y repetir la verificación. Tras un rollback, promover la versión corregida y comprobar que la asignación automática de dominios vuelva a estar activa.

El repositorio es público y usa ejecutores estándar `ubuntu-latest`, cuyo tiempo de cómputo es gratuito según [GitHub](https://docs.github.com/en/actions/concepts/billing-and-usage). Los informes de fallo se conservan siete días. El workflow independiente `Respaldo cifrado Dexter` queda omitido mientras `DEXTER_BACKUPS_ENABLED` no sea `true`; habilitarlo requiere completar y verificar la configuración de [Respaldos](RESPALDOS.md).

### Publicación manual de contingencia con candidato y promoción

Usar este procedimiento si la integración de Git no publicó el SHA esperado y se confirmó que no hay un despliegue automático en curso.

1. Integrar el PR con `checks` aprobado. En un checkout limpio, ejecutar `git fetch origin main` y `git switch --detach origin/main`. Registrar `git rev-parse HEAD` y comprobar que `git status --porcelain` esté vacío. Ejecutar `npm ci`, `npm run check`, `npm run build` y las pruebas de navegador del flujo afectado sobre ese commit. Para cambios de caja o sincronización, comprobar una venta entre dos equipos con historial acumulado, un reintento sin duplicados y la actualización de la PWA con un turno abierto y operaciones pendientes. Las pruebas usan PGlite y datos de ejemplo.
2. Guardar el ID del despliegue activo (`npx vercel inspect dexter-granizados.vercel.app --scope crisdevlopez`). Si cambia la función de Supabase, guardar su código activo con `supabase functions download dexter --use-api --workdir <directorio-vacío> --project-ref nglfyhcrpxuuqqnaeevf`. Validar que la función nueva acepta los comandos de la versión web activa y su cola antes de publicarla. Cuando haya cambios de esquema, aplicar primero las migraciones compatibles con las versiones activa y nueva.
3. Crear el candidato de Vercel con la configuración de producción y conservar el dominio en el despliegue activo. Tomar la URL del resultado.

   ```powershell
   npx vercel deploy --prod --skip-domain --yes --scope crisdevlopez
   ```

4. Al cambiar la función, publicarla y comprobar primero su salud. Verificar la web candidata y guardar el nombre del bundle que devuelve el script. Usar `-ProtectedDeployment` para la URL protegida de Vercel. Si la CLI crea un secreto de bypass para la comprobación, retirarlo al terminar desde la configuración de protección del proyecto.

   ```powershell
   $bundle = ./scripts/verify-release.ps1 -WebOrigin $candidato -ProtectedDeployment
   ```

5. Volver a consultar `git ls-remote origin refs/heads/main` antes de promover. Si el SHA cambió, preparar el candidato del nuevo commit. Comprobar con `vercel inspect` que el dominio sigue en el despliegue anterior. Promover el candidato validado y comprobar que el dominio público resuelve al ID de ese candidato y sirve el mismo bundle. Registrar el SHA, el PR, ambos IDs, el bundle y la versión de la función en la evidencia de la entrega. Si falla la verificación pública, volver al despliegue anterior con `npx vercel rollback <id-anterior> --yes --scope crisdevlopez` y verificar de nuevo. Si falla la función, volver a publicar su código anterior mientras el esquema siga siendo compatible.

   ```powershell
   npx vercel promote $candidato --yes --scope crisdevlopez
   ./scripts/verify-release.ps1 -ExpectedBundle $bundle
   ```

   Al publicar por primera vez los reclamos de utilidades de Dexter v6.5, ejecuta
   `select private.activate_v65_profit_claims();` como operador de la base una vez verificadas la web pública
   y la función. Guarda el instante devuelto en la evidencia de publicación. Ese instante abre los siete
   días de reclamo para las entregas y devoluciones antiguas. Repetir la activación conserva el plazo original.

## Migraciones y función

```powershell
supabase login
supabase link --project-ref nglfyhcrpxuuqqnaeevf
supabase db push
supabase functions deploy dexter --no-verify-jwt
```

El `--no-verify-jwt` solo desactiva la comprobación genérica del gateway: la función implementa su propia autenticación y autorización, necesarias para el acceso con PIN y la configuración inicial. Las rutas protegidas verifican el JWT con Supabase Auth; admin requiere un perfil activo con rol administrativo. La única ruta pública sin credenciales que muestra información es `health`. PIN y configuración tienen límites de intentos y credenciales propias.

La función usa `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y `SUPABASE_ANON_KEY` provistos por el entorno. Configurar los otros secretos con `supabase secrets set --env-file <archivo privado>`. Nunca añadir `VITE_` a una clave privada. Ver `.env.example`.

## Activación privada de superadministrador

Reservada para `cristiandevlopez@gmail.com`. La cuenta administradora del cliente mantiene su rol habitual. La migración `superadmin_access` añade una reserva privada con RLS y una función limitada a `service_role`; los roles de negocio siguen siendo admin, encargado y apoyo.

1. Aplicar todas las migraciones y preparar con `npm run superadmin -- --email cristiandevlopez@gmail.com --prepare`. Para otro dominio, añadir `--url https://dominio`.
2. Ejecutar `.local/superadmin-setup.sql` exclusivamente en el proyecto correspondiente. Solo renueva una reserva aún sin activar para el mismo correo.
3. Abrir `.local/acceso-superadmin.html` en el equipo del titular. El enlace privado vence en 24 horas y se usa una sola vez. El token viaja en el fragmento y se elimina de la barra al abrir. Los archivos `.local` no se publican.
4. Elegir nombre y contraseña (14–200 caracteres). El superadministrador entra directamente: no registra equipos, cajas ni PIN offline.
5. Para volver a ingresar, elegir **Administrador** e introducir Google o el correo y contraseña. Solo esta identidad recibe **Vista de la aplicación**.

El gateway identifica al superadministrador con su perfil reservado, JWT validado con Auth. El `session_id` firmado proporciona un contexto interno de auditoría creado automáticamente. No se solicita un nombre de equipo, PIN o código de dispositivo; el contexto no aparece en Dispositivos registrados y no admite convertirse en equipo principal. El titular puede iniciar su propia caja como administrador conectado, conservando su identidad y la sesión que realizó cada operación. Los demás roles mantienen su validación de dispositivo y token.

La vista **Administrador** permite operar el catálogo y la configuración con la identidad real del titular. Un solo admin activo puede agregar sabores, modificar precios y parámetros, crear promociones y metas; los cambios se guardan directamente y conservan responsable e histórico. No se usa la cuenta de otro administrador para operar.

Las vistas **Encargado** y **Apoyo** son de consulta. Adaptan identidad, menús y datos visibles, conservando la sesión real. Las escrituras se bloquean en el estado de la app, en la API del navegador y en el gateway con `X-Preview-Role`. Hay que terminar y sincronizar pendientes antes de cambiar de vista. Volver a Superadministrador recupera la vista completa y descarta los formularios de la vista anterior. Al recargar o salir se abandona la vista elegida. Las aprobaciones de operaciones financieras conservan sus reglas.

La función `dexter_superadmin` reclama la reserva y crea el perfil en una transacción, borrando hash y vencimiento al completarla. Los intentos concurrentes no dejan cuentas Auth huérfanas. La creación genérica de usuarios rechaza el correo reservado. Los administradores de negocio no pueden modificar ni asignar este acceso o sus dispositivos; sus listados y exportaciones omiten la identidad privada. El privilegio se elimina del caché offline.

## Inicio de caja por un administrador

En **Turno y caja → Iniciar caja**, un admin con conexión indica la base inicial y confirma. El turno queda abierto y autorizado por ese mismo usuario; a continuación se presenta el conteo de apertura. Si existe un saldo físico anterior, se utiliza ese saldo en lugar de reemplazarlo con una base nueva.

Esto también funciona desde Superadministrador y desde su vista Administrador, sin registrar una caja física. El admin puede cobrar, contar y cerrar su propio turno conectado, incluso tras volver a ingresar con su cuenta. Las operaciones conservan el usuario y la sesión real que las hizo. Puede haber varias solicitudes de turno pendientes; al autorizar una se rechazan las demás con motivo. Solo puede existir un turno abierto o provisional a la vez **por local**; un admin no pasa a ser cajero del turno de otra persona por tener ese rol. Ver [locales y mensualidades](MULTILOCALES.md) para selección, solicitudes y gestión del desarrollador.

El encargado sigue solicitando apertura desde el equipo principal para que un admin la autorice. La contingencia offline conserva el registro del equipo principal y la autorización presencial existente; abrir directamente como admin requiere conexión.

## Turno equivocado y equipo principal

1. Antes de anular, comprueba que no haya operaciones ni fotos pendientes en los equipos del turno. Sincroniza primero y conserva los datos del navegador.
2. Un administrador conectado abre **Turno y caja → Turno actual → Anular turno**, verifica el responsable y escribe el motivo. También puede hacerlo desde la tarjeta en **Revisiones**. Sirve para solicitudes y turnos abiertos sin movimientos, sin cierre iniciado ni arqueo en curso. No exige aprobar la apertura. Quedan registrados el motivo, el administrador y los conteos originales, que dejan de afectar los cálculos.
3. Si el turno tiene movimientos, completa el cierre habitual. Salir de una Caja del local con conexión y sin pendientes conserva el turno. Su titular puede volver con su PIN. Otro cajero necesita que el turno se cierre o se anule.
4. Para sustituir el equipo principal individual, un administrador conectado abre **Configuración → Equipo → Dispositivos → Asignar como principal** y confirma el equipo activo. La asignación se aplica de inmediato y queda en el historial. No puede haber turnos solicitados, abiertos o provisionales. Registrar una **Caja del local** es una operación distinta. Las activaciones siguen requiriendo aprobación.

La migración `20261216000329` conserva las propuestas de clientes anteriores. Para volver atrás, restaura la web y la función anteriores y conserva la migración compatible. No restaures una copia antigua de los movimientos. Si se asignó el dispositivo equivocado, corrígelo desde Configuración con la caja cerrada y sincronizada.

## Caja del local y relevo

1. Con el turno anterior terminado y la cola sincronizada, un administrador abre **Configuración → Equipo → Dispositivos → Registrar Caja del local**. Después de confirmar, cierra sesión. El registro queda en ese navegador, para ese local.
2. Cada encargado con permiso para abrir y cerrar entra con su usuario y PIN. En **Mi turno**, abre la caja y cuenta la apertura. Solo quien abrió puede cobrar desde el equipo de su turno.
3. El cajero saliente usa **Cerrar para relevo**, presenta el conteo ciego y confirma la entrega de efectivo. El cierre pasa a revisión administrativa. Tras sincronizar los pendientes, el cajero cierra sesión.
4. El siguiente cajero ingresa con su propio PIN. Cuando el cierre anterior esté confirmado, abre otro turno y cuenta la apertura. El historial conserva ambos turnos, sus responsables y sus conteos.
5. Si se corta la conexión, vuelve con el mismo usuario y sincroniza los registros y fotos antes de cambiar de cajero. Los pasos enviados se retoman desde el turno guardado. Al desactivar la tablet o cambiar los permisos o el PIN, el servidor verifica el acceso de nuevo al conectar. Conserva la cola para conciliación.

Para volver a una versión anterior a Caja del local, termina los relevos y sincroniza la cola desde la versión que los admite. Conserva la migración al restaurar la web y función anteriores para que el registro siga disponible al volver a publicar.

## Compras, gastos y traslados de dinero

- En **Dinero → Entregas, retiros y consignaciones → Repartir utilidades**, selecciona el mes y la cuenta o caja. Dos administradores distintos aprueban el reparto. El custodio registra cada entrega con comprobante y el socio confirma su parte. Si ambos son la misma persona, la entrega queda confirmada al registrarla.
- En **Dinero → Utilidades por socio**, abre un período para consultar sus entregas o descarga el CSV. **Sin período** reúne los retiros históricos. Se pueden anular las partes pendientes con motivo. Para corregir una entrega, abre su detalle y solicita un movimiento adicional o una devolución con dos aprobaciones.

- Para pagar un gasto desde una cuenta del negocio, un administrador entra a **Compras y gastos → Registrar gasto**, elige **Cuenta administrativa o caja principal** y selecciona la cuenta que pagó. Puede registrarlo con o sin turno abierto. Cuando lo aprueba un administrador distinto del custodio de la cuenta, Dexter descuenta el gasto de esa cuenta y el gasto queda fuera del cuadre de caja.
- Para un envío de Medellín con destino a Tarazá, el administrador abre **Compras y gastos → Compra y envío** con el local de Tarazá seleccionado. Elige **Medellín · crea envío**, anota proveedor, artículos, cantidades y costos y guarda. El envío aparece en el local seleccionado y el inventario se actualiza con la recepción.
- Cuando llega la mercancía, un empleado con permiso de inventario o un administrador, con o sin turno, abre **Compras y gastos → Recibir mercancía**. Ve la cantidad anunciada, indica por separado lo bueno y lo dañado y adjunta las fotos. Decide si el faltante viene después o no llegó; en este último caso añade una nota. Revisa el resumen antes de confirmar. Solo lo bueno entra al inventario. La siguiente entrega se registra sobre el mismo envío. En **Revisiones → Mermas** otro administrador acepta la pérdida de transporte o corrige los dañados que en realidad llegaron bien. Los empleados no reciben costos ni existencias en su consulta.
- El encargado registra la salida desde **Mi turno → Registrar traslado** después de entregar o consignar el efectivo. El administrador usa **Dinero → Nuevo movimiento** para mover fondos de sus cuentas, o de la caja si es el responsable del turno activo. Se pide comprobante cuando el destino es bancario. El movimiento queda ejecutado al guardarlo y el custodio del destino confirma cuánto recibió. Si ambas ubicaciones están bajo la misma custodia, la confirmación es automática. Los pagos de utilidades y los reembolsos históricos conservan su proceso de autorización.
- En **Dinero**, una recepción **En disputa** ofrece **Corregir recepción** y **Declinar envío** exclusivamente al administrador receptor. La corrección solicita el total recibido y un motivo; si coincide con el envío, queda confirmado. Declinar requiere confirmar la devolución física del dinero y registrar un motivo. Con origen abierto el saldo vuelve a esa caja; con origen cerrado se elige la próxima base o la caja actualmente abierta. La devolución aumenta la base permitida y se asigna una sola vez.
- En la revisión del cierre, **Conteo final del administrador** recibe el total contado físicamente; un campo vacío conserva el conteo del cajero y cero significa cero. **Confirmar y ajustar inventario** aplica ese conteo, conservando el original. **Confirmar sin ajustar inventario** mantiene la verificación del inventario pendiente para la siguiente apertura; el faltante de efectivo se registra de una vez. **Cambiar medio de pago** cambia el efectivo esperado y, como las demás correcciones, queda pendiente de otro administrador.
- En **Inventario → Saldos de inventario → Proponer corrección de inventario**, **Cantidad final en inventario** indica el saldo definitivo que debe quedar, incluido cero. El cambio se aplica tras las aprobaciones requeridas. Si el saldo cambia mientras la propuesta está pendiente, se debe rechazar y crear otra actualizada. Las propuestas antiguas conservan su interpretación original.

## Recuperación de contraseña

El acceso de administrador incluye **Olvidé mi contraseña**. Los administradores conectados pueden abrir la recuperación desde su perfil sin cerrar la sesión. Supabase envía el enlace; la aplicación verifica la sesión antes de cambiar la contraseña. No solicita Authenticator ni usa rutas de servidor que cambien contraseñas con privilegios de servicio.

Configurar en **Authentication → URL Configuration**:

- **Site URL:** `https://dexter-granizados.vercel.app`.
- **Redirect URLs:** incluir exactamente `https://dexter-granizados.vercel.app/recuperar-contrasena`, conservando los destinos legítimos existentes.

La plantilla de recuperación debe usar `{{ .ConfirmationURL }}` para conservar el destino solicitado. El correo predeterminado de Supabase tiene límites de prueba y restricciones de destinatarios; para usuarios del negocio fuera del equipo de Supabase, configurar el SMTP del negocio. No se activa un proveedor de pago automáticamente.

La respuesta a la solicitud es genérica, exista o no la cuenta. Se manejan límites de envío y enlaces vencidos. La nueva contraseña se envía directamente a Supabase Auth: no se guarda en IndexedDB, la cola de operaciones, exportaciones ni auditoría del negocio. Las pruebas sustituyen los endpoints de Auth y nunca envían correos ni cambian contraseñas del proyecto real.

## Telegram

En v6.5 el envío de Telegram está apagado. Las aperturas y liquidaciones de nómina pendientes aparecen en **Revisiones**. Los mensajes preparados para Telegram omiten los nombres.

El bot y Dexter’s · Admins ya están configurados. En **Configuración → Avisos → Telegram** se editan grupos, destinos por tipo y hora colombiana del resumen, y se prueba el envío. **Configuración → Registros → Auditoría** muestra estados y reintentos; Hoy destaca los fallidos. Cada ciclo se detiene tras cinco fallos y requiere reintento manual. El servidor reserva intervalos por grupo, guarda los identificadores y edita el aviso al resolver el caso, con respuesta sin sonido. Los enviados se retiran a los 90 días; los fallidos conservan el error sin el token. Las aprobaciones se realizan dentro de Dexter.

Para renovar la credencial privada del programador y reinstalar el cron, ejecutar `python scripts/setup-v4-scheduler.py` con la CLI autenticada en el proyecto. No hace falta acceder al token del bot.

## Jornada de ensayo

El empleado hace el primer conteo a ciegas. Si hay diferencias, el segundo muestra los valores esperados y Dexter conserva ambos conteos. Las transferencias siguen visibles por cuenta. El cierre básico incluye efectivo, vasos sueltos y paquetes cerrados. Los insumos se cuentan en el arqueo global o al seleccionarlos en un arqueo configurado.

La apertura o el cierre se aprueba automáticamente cuando coincide el primer conteo a ciegas. El cierre automático requiere confirmar la entrega de efectivo como siempre. El recuento, las diferencias y el arqueo de apertura requieren la autorización o aprobación manual con nota. **Turnos** muestra quién intervino, cuándo y qué inventario se ajustó. Si un administrador confirma el cierre sin ajustar inventario, la diferencia de inventario queda por verificar hasta el siguiente arqueo de apertura; el faltante de efectivo se registra al confirmar.

1. Registrar y autorizar turno, contar apertura sin consultar esperados y abrir una bolsa/paquete reales de ensayo.
2. Crear pedidos desde apoyo y caja; realizar entrega parcial, cobro y entrega pendiente; registrar degustación sin venta.
3. Probar promoción con varios tamaños, cupón por QR/manual y segundo intento de canje rechazado.
4. Desconectar wifi y datos, vender, cerrar y reabrir la PWA offline con PIN; conectar y comprobar un solo pago y consumo por operación.
5. Como admin, solicitar un arqueo sorpresa seleccionando los ítems. Como responsable del turno, presentar solo los conteos solicitados; separar el efectivo posterior de la planilla. Como admin, revisar los resultados y diferencias contra el corte original e ingresar después cada folio con foto.
6. Anular con otro admin y corregir conservando o reemplazando la entrega física según corresponda. Comprobar la diferencia de dinero real.
7. Recibir mercancía parcial y dañada, revisar cruce; aprobar o rechazar los gastos y mermas con soporte.
8. Cerrar con base retenida y remanente. El custodio de destino confirma el traslado contando a ciegas. Otro administrador puede confirmar el cierre con el traslado en camino. Abrir el siguiente día y comprobar el saldo físico.
9. Exportar CSV y ejecutar el ensayo de recuperación de respaldo antes de habilitar producción.

## Incidentes

- **Tiempo de espera de la base de datos.** Dexter conserva la operación en la cola y la reintenta con la misma referencia, aumentando la pausa si persiste el fallo. **Sincronizar ahora** permite pedir un intento inmediato. Si una versión anterior dejó un timeout **Por conciliar** y el servidor no tiene una revisión registrada, actualizar en el mismo navegador recupera la cola en orden. Conservar los datos del navegador y evitar repetir cobros pendientes. En Supabase, revisar el código y la fase de los eventos `Temporary database failure` para ubicar el retraso de lectura, guardado o actualización de la vista.
- **Conflicto al sincronizar un pedido.** Actualizar la app y usar **Sincronizar ahora**. La app comprueba coincidencias sin repetir dinero ni inventario. En **Revisiones → Sincronización**, **Comprobar registros del pedido** permite repetir la comprobación y muestra la diferencia si persiste. El aviso rojo identifica pedido y monto disponible. **Volver a registrar** exige comprobar productos, dinero y entrega y escribir un motivo; verifica si el registro ya existe antes de aplicarlo. El responsable puede recuperar sus operaciones del turno original aún abierto. Un administrador revisa los demás casos en **Revisiones → Sincronización**, donde también puede descartar con explicación. Los casos de turnos cerrados pasan por revisión posterior. Los pedidos independientes siguen sincronizando; no repetir cobros pendientes.
- **Pedido de apoyo:** el borrador solo aparece a quien lo toma. **Enviar a caja** muestra la confirmación cuando el servidor lo pone a disposición de caja. Desde entonces, caja gestiona los cambios de productos. En caja, si se trabaja sin conexión, el mensaje de venta indica que quedó guardada en ese equipo y pendiente de sincronizar.
- **Cortesía rechazada por cuota agotada:** el código no se emitió. En la versión corregida, incluso los rechazos guardados por la versión anterior pasan a **Operaciones no aplicadas**; **Sincronizar ahora** envía los pendientes en orden. Para emitir esa cortesía, usar **Promociones → Solicitar cortesía adicional**, esperar la aprobación de otro administrador y seleccionarla al emitir. Si la versión anterior impide actualizar por el conflicto, exportar el respaldo local; una vez descargada la actualización, cerrar todas las ventanas y pestañas de la app y volver a abrirla en el mismo navegador, usuario y local. No borrar los datos ni repetir la operación pendiente.
- **Vigencia equivocada:** comprobar **Promociones → Cortesías y cupones emitidos**. Si la emisión fue rechazada y no hay código, corregir **Vence (hora de Colombia)** en el formulario o empezar una emisión nueva. Si el código aparece como **Vencido**, sí se emitió y cuenta en la cuota mensual del administrador que lo generó. No se edita ni se elimina el código emitido; si el beneficio sigue autorizado, se emite uno nuevo con la vigencia correcta, con aprobación adicional si ya no hay cuota.
- **Dispositivo desactivado:** la API lo rechaza en cada operación conectada. Los pendientes permanecen locales para conciliación por un admin; no se deben borrar los datos del navegador.
- **Cierre y aprobación tardía:** el conteo original no cambia. El movimiento aprobado se conserva aparte y la apertura toma el efectivo físico que quedó, considerando salidas realmente ejecutadas.
- **Consignación diferente:** queda en disputa. El dinero no se considera utilidad ni gasto por estar bajo custodia de un admin.
- **Pérdida del equipo desconectado:** el servidor no puede recuperar registros que nunca recibió. El panel permite una exportación local adicional; volver a conectar y sincronizar con frecuencia.

Supervisar cola de sincronización, fotos pendientes, errores de funciones, avisos de Telegram y resultado del respaldo. Los logs no deben contener PIN, tokens, contraseñas ni fotos.
