# Dexter v5: prueba de aceptación

Fuente: «Dexter - Cambios a la app v5», 29 de noviembre de 2026. Los puntos numerados son requisitos del producto; las preguntas del documento se responden al final.

## Inventario y referencia del 1 de diciembre — puntos 1–9, 17, 36–40

1. En Configuración → Dulces y categorías, revisar las presentaciones, recetas, insumos y capacidad de cada tanque. La capacidad inicial es 12 litros y la merma por bolsa de líquido es 2,9 oz. Otro administrador aprueba los cambios. Los minichicles conservan su unidad base en onzas y sus dosis actuales; el paquete inicial es de 35,27 oz, sin inventar una conversión a unidades.
2. En Turno y caja → Programar arqueo de apertura, elegir arqueo global y la fecha **2026-12-01**. No se crean conteos ni existencias ficticias al publicar. Debe realizarse el conteo físico y aprobarlo otro administrador.
3. El responsable cuenta paquetes cerrados de dulces e insumos y los demás artículos. Para cada tanque elige vacío, ¼, ⅓, ½, ⅔, ¾ o completo. El líquido resultante queda identificado como estimado. El primer intento es a ciegas; si hay diferencias, el segundo muestra los esperados. Los originales permanecen inmutables.
4. En Revisiones → Inventario, otro administrador revisa y aprueba el arqueo. La aprobación no cambia la referencia: se propone después en Configuración → Inventario → Referencia de inventario y la aprueba otro administrador. Los movimientos ocurridos entre el conteo y su aprobación se conservan. La referencia elimina el saldo ficticio de copitas del cálculo vigente; la historia anterior sigue en los reportes.
5. Al activar la referencia aparece Abrir paquete de dulce. Cada apertura descuenta un paquete de la presentación elegida, conserva su costo por unidad y termina el lote anterior. Al abrir el siguiente se registra consumo y merma; el paquete abierto no se incluye en el arqueo. Los insumos dejan de abrirse individualmente y se cuentan en paquetes.
6. Probar el ejemplo de 25 unidades: vender 20 y abrir el siguiente paquete. Debe quedar consumo 20 y merma 5. Las alertas comienzan desactivadas; requieren activación administrativa y al menos tres lotes terminados del mismo dulce para comparar el rendimiento. Su histórico se consulta en Inventario → Rendimiento de paquetes abiertos.
7. Probar compra de un artículo nuevo y dos presentaciones del mismo dulce. El artículo nuevo se compra, pero comienza inactivo. Su activación y reparto en tamaños, nevera y adiciones requieren cambios administrativos aprobados. La receta puede tener fecha de vigencia colombiana; entra en efecto en la primera operación desde esa fecha, sin consultas periódicas. Las ventas servidas o cobradas conservan su receta.
8. Revisar Pedido sugerido mensual: utiliza consumo desde la referencia, saldo actual, 31 días, entrega y reserva. Sin consumo medido muestra «Sin historial suficiente». No existe promesa de precisión antes de recoger datos.
9. En Saldos de inventario comprobar último conteo, fecha, variación, negativos y líquido estimado. Las correcciones manuales exigen tipo y motivo. Los cambios de inventario de los cierres se consultan también en Inventario y se aprueban con su propuesta completa en Caja.

Las degustaciones nuevas permanecen deshabilitadas en v4. La corrección histórica de cintas no se repite.

## Conteos y revisión del cierre — puntos 10–21, 27, 34

1. Entrar como cajero: antes del primer conteo no debe verse el efectivo esperado ni el total de ventas en efectivo. Las transferencias por cuenta siguen disponibles.
2. Presentar dos conteos distintos. El administrador ve los dos originales, sus horas, diferencias y el resultado del primer o segundo intento. Revisiones muestra el porcentaje que cuadra al primer intento por período.
3. El cierre diario usa Cierre básico; los adicionales son Arqueo configurado y Arqueo global.
4. En la revisión probar las pistas de paquete olvidado, venta faltante, venta de más, tamaño incorrecto y medio de pago cruzado. Solo las ve el administrador; requieren verificar físicamente o con soportes la explicación sugerida.
5. Cambiar tamaño o sabores, agregar una venta con adiciones, anularla y agregar una apertura olvidada de dulces. Comprobar dinero, vasos, líquido y dulces. Rechazar la propuesta desde otro administrador debe deshacer sus movimientos netos.
6. Confirmar sin ajustar inventario: debe quedar «por verificar». El arqueo de la siguiente apertura verifica la diferencia y registra la merma una sola vez. El faltante de efectivo se registra al confirmar y esa verificación solo lo recalcula. No se admite devolver un cierre al cajero ni reescribir sus conteos.
7. Abrir un cierre aprobado y registrar una revisión posterior con motivo y prueba. Otro administrador la aprueba. El hallazgo queda en Mermas, a nombre del turno original; el ajuste de inventario de hoy solo se realiza si se marca expresamente. Los turnos intermedios conservan sus conteos.

## Dinero, anulaciones y exportación — puntos 22–32, 35, 41–43

1. Confirmar un traslado por un monto inferior antes de revisar el cierre. La diferencia debe aparecer en ese cierre y en Mermas de tipo Efectivo.
2. Declinar un envío tras devolver físicamente el dinero. Con origen abierto vuelve a esa caja; con origen cerrado se elige la siguiente base o la caja actualmente abierta. La devolución aumenta la base permitida y no se aplica dos veces al abrir el siguiente turno. Debe conservar responsable, fecha, destino y motivo.
3. Corregir una recepción con motivo. Con Telegram habilitado se genera el aviso; las menciones utilizan los usuarios configurados en Avisos de Telegram.
4. Pedir una anulación con una de sus tres justificaciones. Otro administrador aprueba: inventario y pago se revierten en el turno original en una operación. Si estaba cerrado, se conserva el conteo original y se actualiza la explicación del cierre. Revisar las horas y las ventas comparables entre venta y solicitud.
5. Las siete anulaciones de ensayo por $236.000 ya fueron cerradas mediante una limpieza documentada, sin crear pagos, reembolsos ni movimientos de inventario. No repetirla.
6. El administrador receptor de un traslado pendiente ve los conteos completos del cierre y puede exportar. El monto pendiente se oculta únicamente en su consulta del traslado y en la parte correspondiente de la exportación.
7. Verificar la clasificación: Caja agrupa turnos, traslados, anulaciones y entregados sin pagar; Inventario agrupa arqueos, correcciones, aperturas y daños.

## Telegram y sincronización — puntos 24, 26, 33, 44–46

1. Apagar Telegram: se detienen envíos y reintentos. Si no queda ningún local habilitado, se detiene también la tarea del servidor. Al activarlo se recupera la programación. No se incorpora un segundo programador.
2. Abrir un pedido en dos equipos distintos. El primero reserva la edición; el segundo lo ve en consulta. La reserva se renueva cada 30 segundos y vence a los 90 segundos si se abandona. Su consulta utiliza un registro pequeño, sin cargar el historial.
3. Sin conexión, los pedidos ya compartidos quedan en consulta. Se pueden crear y operar pedidos nuevos locales del equipo principal; al conectar se conservan las referencias para evitar duplicados.
4. Provocar un conflicto controlado en el entorno de prueba. Debe aparecer el aviso rojo con pedido y monto disponible, y Volver a registrar. El responsable del turno original puede verificar y repetir su propia operación con un motivo; los casos de otro responsable o de turnos cerrados requieren revisión administrativa. Antes de guardar se comprueba si el pedido o cobro ya existe. Descartar exige explicación y conserva el intento.
5. Los pedidos independientes siguen sincronizando aunque otro falle. Telegram avisa del conflicto si está habilitado. Los fallos temporales de base se reintentan con la misma referencia; no se repite manualmente un cobro mientras está pendiente.

## Respuestas a las preguntas del documento

**1. ¿Por qué se bloqueaba la exportación?** El control de privacidad del traslado pendiente impedía exportar al administrador receptor, en vez de ocultar únicamente ese importe. Se corrigieron la consulta y la exportación para permitir la descarga y conservar la ocultación puntual.

**2. ¿Ya está corregido «sin ajustar»?** Sí. La merma de inventario se difiere hasta la verificación de la apertura siguiente. Las pruebas cubren que se confirma, reduce o desaparece según el conteo, sin duplicarla. El conteo del cajero permanece intacto.

**3. ¿Cuál fue la causa principal de los conflictos?** El documento reporta 29 fallos dependientes, cuatro ediciones concurrentes y un timeout. La mayoría fueron una cadena posterior al primer fallo; esas cifras no demuestran una caída general de internet. Se separan pedidos independientes, se reserva la edición y se trata el timeout como reintentable. La relación entre aquel timeout concreto y el consumo de Supabase no puede afirmarse sin evidencia del incidente. Se redujeron las consultas periódicas del historial y se mantiene el seguimiento real de transferencia del plan Free.

## Límites operativos pendientes de datos reales

La publicación habilita los flujos; no sustituye el conteo físico del 1 de diciembre ni inventa las capacidades o existencias de los tanques. Las alertas de dulces se activan después de revisar su histórico. La permanencia dentro de Supabase Free se verifica con las muestras de consumo descritas en [Operación](OPERACION.md), no con una estimación presentada como consumo facturado.
