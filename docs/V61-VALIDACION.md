# Dexter v6.1 · seguimiento de implementación

Fecha: 1 de diciembre de 2026 (Colombia).

## Publicación del hotfix V61-00

Producción: `dpl_8NsxdLfrSRwhQgMkDgcc7J3ML6PY`, bundle `/assets/index-Tvbn0FMA.js`.
Campos dinámicos normalizados para renderizado y envío; se conservan valores ingresados.
Turnos a corregir: últimos 45 días, recientes primero, con apertura, cierre y responsable.
Validación: TypeScript, compilación, 439 pruebas y seis casos Playwright (con/sin compras ligadas, escritorio/iPhone/Android).
Candidato, dominio público, PWA y API verificados. Bypass temporal eliminado y ausencia comprobada.
Sin migraciones ni movimientos de negocio. Web anterior: `dpl_G6n2J2KrQCYUYAUkM7Kr2JNFus7D`.
Copia del hotfix: `.local/v61-hotfix-release`; respaldo local previo: `.local/v61-before`.

## Segundo conjunto publicado: V61-02, V61-03 y V61-04

Producción: `dpl_FhimN3WTBzXhh4dP3rVWXB4SDzDo`, bundle `/assets/index-Cn8_7KF8.js`; función `dexter` versión **55**.
Validación: **443 pruebas**, TypeScript, Deno y compilación aprobados; **24 casos de navegador** en escritorio, iPhone y Android. Incluyen actualización PWA con pendientes, recuperación de timeout sin duplicar y venta entre equipos.
Candidato y dominio público verificados con el mismo bundle, PWA y API saludables. Se comprobó la retirada del bypass temporal. Los 31 módulos TypeScript descargados de la función coinciden con la fuente local.
No se aplicaron migraciones ni movimientos del negocio. La primera lectura inmediatamente posterior a la promoción sirvió el bundle anterior; la repetición confirmó el nuevo bundle público.
Web anterior: `dpl_8NsxdLfrSRwhQgMkDgcc7J3ML6PY`. Función anterior respaldada en `.local/v61-server-before`; descarga final verificada en `.local/v61-server-published`.

- Conteos del mismo proceso y revisiones se excluyen al elegir la ventana de aperturas a anular.
- Aprobación de apertura usa la instantánea del conteo y descuenta aperturas conciliadas, conservando ventas posteriores. Admite turnos cerrados/provisionales.
- Avisos nuevos con autor Sistema; cualquier administrador puede resolverlos. Avisos históricos excluidos de proyección del cajero. Se eliminan esperados y diferencias de líquido en conteos visibles al empleado.
- Resolución Telegram de avisos de líquido sin nombre de persona.
- Regresiones: sobrante en segundo conteo, aprobación antes/después del cierre y privacidad de avisos históricos.

Respaldo previo de la función: `.local/v61-server-before`.

## Entrega final de los 13 requisitos restantes

Los 13 requisitos restantes están implementados y publicados. El plan de software V61-00 a V61-16 queda completo; las mediciones físicas y aprobaciones independientes siguen siendo acciones explícitas del negocio.

| Requisito | Implementación y evidencia principal                                                                                                                                                                                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V61-00    | Hotfix ya publicado: normalización de campos dinámicos y selección de turnos de 45 días.                                                                                                                                                                                                                                                 |
| V61-01    | Valores de 12 L, 1,5 L y 6 L; tabla y edición individual; propuesta conjunta con diferencias de campos y bloqueo en servidor de otra pendiente. Corrección histórica disponible únicamente para arqueo aprobado del 1 de diciembre que utilizó otra capacidad. Conserva conteo original y registra el movimiento una sola vez.           |
| V61-02    | Conciliación de bolsas con ventana del proceso anterior, excluyendo intentos/revisiones del mismo proceso.                                                                                                                                                                                                                               |
| V61-03    | Ajustes de apertura contra la instantánea original, conservando movimientos posteriores y permitiendo aprobación tras el cierre.                                                                                                                                                                                                         |
| V61-04    | Avisos de líquido del Sistema, solo para administradores; proyecciones completas e incrementales del cajero sin avisos, cantidades esperadas ni diferencias de líquido.                                                                                                                                                                  |
| V61-05    | Conteos de paquetes abren faltantes o anulan aperturas sobrantes de la misma presentación. El dulce suelto se aplica una sola vez; el registro se muestra como Corrección de paquetes, fuera de pérdidas.                                                                                                                                |
| V61-06    | Rayas ascendentes aprobadas, con vigencia y versión; zonas compartidas en arqueo, apertura de bolsa y lectura matutina. Las mediciones conservan capacidad, estimación e incertidumbre originales; el resto de bolsa de la mañana guarda también sus onzas para no reinterpretarlo con ajustes futuros. Sin rayas, opciones anteriores.  |
| V61-07    | Seis casos de pérdida, componentes y costo de compra guardados, tipo y rango de las últimas 24 horas, foto por cantidades o costo superior a $20.000 y nota si no hay foto. Costo desconocido exige foto. Otro admin aprueba el descuento exactamente una vez, con evidencia en Pérdidas y recuperaciones.                               |
| V61-08    | Lectura matutina encendida inicialmente, opcional y no bloqueante. Guarda nivel y resto de bolsa sin movimientos ni comparación de inventario; lecturas incompletas quedan fuera del rendimiento.                                                                                                                                        |
| V61-09    | Pedido sugerido considera aperturas manuales, de cierre y conteo; resta anulaciones positivas. Excluye referencias y correcciones de capacidad del consumo.                                                                                                                                                                              |
| V61-10    | Eliminada resolución directa de diferencias de apertura: exige resultado, nota y aprobación independiente.                                                                                                                                                                                                                               |
| V61-11    | Merma sin explicación semanal/mensual por sabor y negocio, cobertura real, incertidumbre, diferencias de vasos y totales ponderados. Rendimiento de dulces entre aperturas manuales unitarias limpias; conserva recetas consumidas en movimientos históricos. Avisos nuevos solo después de cuatro semanas medidas y umbrales aprobados. |
| V61-12    | Nueve áreas de configuración y subpestañas, sin Parámetros ni versiones en la navegación. Ajustes con una ubicación.                                                                                                                                                                                                                     |
| V61-13    | Uso de categorías detectado también por classification.name para impedir eliminarlas; permite desactivación.                                                                                                                                                                                                                             |
| V61-14    | Validación del servidor sin depender de schemaVersion para compras de dulces por paquetes, gastos y reclasificaciones. Comandos rechazados conservan evidencia en sincronización.                                                                                                                                                        |
| V61-15    | Avisos correctos de apertura sin diferencias, estado En recuento, texto de receta aprobada, miles y nombres de pérdidas.                                                                                                                                                                                                                 |
| V61-16    | Primer resultado de apertura arriba; cruces con pérdidas abiertas en revisión; Turno actual y Acciones separados; arqueo sorpresa programable; historial propio corregido; segundo conteo explícito; pedido sugerido en panel propio de Inventario.                                                                                      |

### Contratos y pruebas

- Pruebas de dominio: `tests/v61-rest.test.ts`, `tests/v6-closing.test.ts`, `tests/v61-opening.test.ts`, `tests/v5-inventory.test.ts` y regresiones anteriores. Cubren capacidad, rayas (incluido 3,75 L), lecturas sin efecto en stock, conciliación de dulces, corte y movimientos posteriores, autoaprobación, reintentos, fotografía $20.000/$20.001, intervalos excluidos, semanas incompletas y exportación con ambos extremos.
- Pruebas de API y base real local PGlite: `tests/v61-server.test.ts`. La consulta de costo permite al empleado ver únicamente el costo total y la regla de evidencia; no publica precios unitarios ni inventario. La aprobación independiente de la pérdida se verifica hasta SQL, incluidos rechazo de componentes falsificados y reintento sin duplicados. También valida la activación programada por el cajero hasta SQL y rechaza alterar su selección.
- La migración `20261201184658_dexter_v61_reported_loss_approval.sql` permite esa aprobación única sin una segunda propuesta. Valida admin distinto del autor, reporte inmutable y movimientos exactos por componente. Mantiene la ruta anterior de daños y no reescribe datos del negocio.
- La migración `20261201193632_dexter_v61_scheduled_audit_activation.sql` mantiene las acciones manuales de arqueo reservadas al admin. Permite al cajero activar únicamente una programación administrativa vencida para su turno abierto, conservando autor, selección y resto de configuración, sin movimientos de inventario. No reescribe filas del negocio.
- La suite completa pasó: **464 pruebas en 62 archivos**. TypeScript, compilación y comprobación Deno aprobados. Formato Prettier y comprobación de diferencias aprobados. Las pruebas adicionales de SQL cubren activación programada por el cajero sin ampliar sus permisos manuales.
- Se validaron **87 casos distintos de navegador** en escritorio, iPhone y Android, con revalidaciones de los casos corregidos: tanques/rayas, gastos, pérdidas, lecturas matutinas, cierres, configuración, historial, programación de arqueo, permisos, venta entre equipos, timeout sin duplicación y actualización PWA con pendientes.
- Las pruebas de navegador usan datos ficticios y PGlite local. No crean ventas, pérdidas, turnos ni aprobaciones en el negocio real.

### Publicación final verificada

Producción: `dpl_HpPMAFcqWbL65MmU7qxkUxg75yF9`, bundle `/assets/index-D1eIJz6x.js`, función `dexter` **56**. URL pública: https://dexter-granizados.vercel.app.

Se aplicaron exclusivamente las migraciones compatibles `20261201184658_dexter_v61_reported_loss_approval` y `20261201193632_dexter_v61_scheduled_audit_activation`. El candidato se verificó antes de promoverlo; el dominio público sirve el mismo bundle. PWA, salud, sincronización reintentable, CORS y rechazo de lectura anónima verificados. Además, se abrió la web pública en escritorio, iPhone y Android: acceso, bundle, ausencia de errores JavaScript y ancho de pantalla comprobados.

Los **35 archivos TypeScript** descargados de la función publicada coinciden con `.local/v61-rest-release`. Los 115 archivos de fuente de la copia fija coinciden con la implementación validada. Se retiró el bypass temporal de Vercel y se verificó que quedaron **cero** entradas. Los asesores de seguridad no cambiaron respecto a la muestra previa: continúan únicamente los dos avisos ya existentes de opciones de Auth.

Las huellas del negocio permanecieron idénticas antes y después de la publicación: 707 pedidos, 557 pagos, 968 entregas, 19 turnos, 59 conteos, 7 gastos, 3173 movimientos y la configuración. No se crearon arqueos, activaciones ni aprobaciones del negocio. La propuesta conjunta de los diez tanques está disponible en Configuración → Inventario → Tanques; guardar y aprobar esos valores sigue el flujo independiente de la aplicación.

Se corrigieron selectores de pruebas que todavía apuntaban a la navegación anterior; se revalidaron los casos afectados. El flujo completo de Nequi en iPhone recibió un límite de 90 segundos y pasó en 53,3 segundos, incluida recarga y revisión del cierre. La comprobación protegida del candidato se repitió tras la creación inicial del bypass de la CLI y terminó correctamente.

Evidencia local: `.local/v61-rest-final-check.log`, `.local/v61-rest-last-browser.log`, `.local/v61-rest-nequi-mobile.log`, `.local/v61-rest-public-checks`, `.local/v61-rest-state-final.json`, `.local/v61-rest-advisors-after.json` y `.local/v61-rest-server-published`. Las definiciones SQL anteriores se respaldaron en `.local/v61-rest-commit-before.json` y `.local/v61-rest-base-commit-before.json`.

### Operación posterior

El arqueo físico, la carga de rayas medidas el sábado 5 de diciembre de 2026 y las aprobaciones independientes siguen a cargo de sus responsables. Los valores de ejemplo no se guardan como calibración real. La programación de arqueo sorpresa se activa una sola vez mediante un cliente conectado cuando llega la hora y hay un turno disponible; si no lo hay, espera hasta que esas condiciones se cumplan.

La referencia de inventario no se crea ni activa automáticamente. Antes de publicar, producción seguía sin tanques guardados, sin arqueos globales y sin activación. La corrección histórica no se ofrece mientras no exista un arqueo aprobado elegible.

### Recuperación

Web anterior: `dpl_FhimN3WTBzXhh4dP3rVWXB4SDzDo`. Función anterior: versión 55, descargada en `.local/v61-rest-server-before`. Cambios locales previos conservados en `.local/v61-rest-before` y respaldos anteriores. Para recuperar web usar el flujo de rollback de Operación; para recuperar servidor desplegar la copia previa. La migración es compatible con ambos clientes; las correcciones del negocio se revierten mediante nuevos movimientos registrados.
