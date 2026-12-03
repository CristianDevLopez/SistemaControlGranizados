# Pedido y proveedores

## V64-04 · Inventario → Pedido

El administrador elige de 8 a 90 días o una fecha de cobertura. Dexter proyecta desde el siguiente día operativo hasta esa fecha, ambos incluidos. Cada día de la semana usa las ventas de ese mismo día dentro de los últimos 28 días operativos. El denominador cuenta jornadas distintas con turno o con ticket pagado. Un turno abierto sin ventas aporta cero. Un día de la semana sin observaciones aporta cero hasta que haya registros.

El saldo parte del arqueo de referencia e incorpora los movimientos posteriores, incluidas las recepciones locales y las correcciones. La referencia no recorta los tickets del promedio. Dexter usa el tamaño y la receta guardados en cada venta y la receta del catálogo como respaldo para registros antiguos. Reparte dos sabores por mitades y tres por tercios.

- El líquido reúne las bolsas cerradas y las onzas disponibles por sabor, con el fondo configurado descontado una vez por tanque. El múltiplo inicial es de cuatro bolsas.
- Los vasos suman los sueltos y los paquetes. La merma inicial es del 4 %. La cantidad de compra se expresa en paquetes del tamaño configurado, inicialmente 20 vasos.
- Los dulces usan el contenido de la presentación y las recetas, incluidas las adiciones. Los intervalos completos de paquetes sin anulaciones ni correcciones permiten estimar cuántas unidades de receta rinde realmente un paquete. Cuando hay varias presentaciones del mismo dulce, se proyecta la compra en la última presentación activa comprada y se aprovecha el contenido disponible de las demás.
- Los artículos sin consumo se pueden pedir a mano. Una cantidad manual sigue visible al variar el horizonte. **Usar sugerida** devuelve el control al cálculo. El precio ausente se identifica en la fila y en el subtotal.

La fecha por artículo para **pedir antes de** resta entrega y seguridad a la fecha de agotamiento. La cabecera muestra la primera de estas fechas. La fecha que acompaña al horizonte resta los mismos plazos a la fecha objetivo. **Comprar en Tarazá** identifica lo que se agotaría antes de una entrega. El aviso reutilizable de Hoy se activa para el administrador cuando faltan tres días o menos para la primera fecha de pedido.

### Contrato de logística para V64-11

`logisticsRules(state)` devuelve los parámetros del local en COP. `orderLogistics(rules, bags, hasOtherGoods)` calcula una comisión por cada bolsa de líquido, redondea hacia arriba el número de cajas del conjunto de líquidos y suma un solo flete adicional si hay otros artículos. Devuelve cajas, comisión, flete de cajas, flete adicional y total. Es una estimación de compra, sin movimientos contables. Los importes por defecto son $5.000 por bolsa, $20.000 por caja de cuatro y $150.000 para los demás artículos. Se editan en **Configuración → Inventario → Pedido**.

### Contraste con el pedido manual del 2 de diciembre de 2026

La consulta de lectura de Tarazá se cortó al final del día operativo del 2 de diciembre, con objetivo el 15 de enero de 2027. Hubo ventas en 18 jornadas dentro de la ventana. Los plazos de entrega y seguridad eran de cinco días cada uno. El siguiente pedido del horizonte cae el 5 de enero. La fuente manual no detalla sus precios unitarios.

| Artículo o grupo                                      |           Manual |           Dexter |
| ----------------------------------------------------- | ---------------: | ---------------: |
| Fresa Boom                                            |        36 bolsas |        32 bolsas |
| Mango Biche, Ojo de Diablo, Manzana Verde             |     28 / 24 / 12 |     28 / 24 / 12 |
| Maracumango, Red Fantasy, Perla Negra                 |        8 / 4 / 4 |        8 / 4 / 4 |
| Santorini, Smirnoff, Cool Blue                        |        0 / 0 / 0 |        0 / 0 / 0 |
| Vasos de 12 / 16 / 20 oz, paquetes de 20              |      70 / 47 / 8 |      63 / 46 / 6 |
| Bombones / Gusanitos / Minichicles / Cintas, paquetes | 31 / 31 / 21 / 4 | 49 / 49 / 72 / 3 |
| Neveras                                               |        Sin línea |                3 |

Para Fresa Boom, la demanda proyectada fue de 40,15 bolsas y el saldo útil de 10,83. La diferencia de 29,32 se redondea a 32. Dexter proyectó para vasos de 12 oz 85,78 paquetes y encontró 23 en inventario. La referencia manual ya descontaba dos paquetes de una compra local. Si se incorpora una corrección pendiente de esa compra, el saldo y la sugerencia cambian en el local. Para los dulces había cinco aperturas de paquetes y ningún intervalo completo válido. Dexter usó las recetas. El cálculo manual usó un ritmo medido fuera de ese historial.

El manual sumó **$7.268.650**. Con las 116 bolsas manuales, la logística por defecto suma $1.310.000, lo que deja $5.958.650 de mercancía implícita. Dexter sugirió 112 bolsas y 28 cajas, con $560.000 de comisión, $560.000 de flete para cajas y $150.000 de flete adicional. A la fecha de consulta había $6.239.750 de mercancía con precio registrado. El **subtotal de $7.509.750** ya supera la referencia en $241.100 y aún faltan precios de última compra para vasos, cintas y neveras. Los $7.268.650 no se usan como objetivo del algoritmo.

## V64-05 · Documentos por proveedor

En **Configuración → Inventario → Pedido** se crean o renombran los proveedores y se elige el proveedor habitual y el múltiplo por artículo. Los iniciales son Frolix, QAP y Proveedor de vasos. La descarga usa las cantidades positivas que aparecen en pantalla. Para incluir un artículo sin proveedor en una descarga conjunta hay que asignarle uno.

**Descargar pedido** permite elegir PDF de una página o imagen PNG, un proveedor o todos, y una nota opcional para el destinatario. Cada archivo incluye el negocio, proveedor, fecha, artículos, cantidades, unidades y totales agrupados por unidad. La descarga conjunta entrega un ZIP con un archivo por proveedor. El botón **Compartir** aparece cuando el navegador puede compartir esos archivos. Cancelar la hoja nativa conserva el formulario. Una entrega completada queda en el historial del local mediante un comando idempotente.
