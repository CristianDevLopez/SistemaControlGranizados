import { recordBusinessDate } from '../domain/operating-day.ts';
import { businessDay } from '../domain/business-date.ts';
import { candyPerformance, liquidIntervals } from '../domain/performance-report.ts';
import { tankReadingHistory } from '../domain/tank-reading-history.ts';
import { approvedSupplyCounts } from '../domain/supply-consumption.ts';
import { supplies } from '../domain/supplies.ts';
import { colombiaDate, exportRange, localDates, v4ExportRows, type ExportRange } from './v4-export.ts';
import { strToU8, zipSync } from 'fflate';
import type { State } from '../domain/types.ts';
function cell(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ''
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);
  const safe = typeof value !== 'number' && /^[\s]*[=+@\-\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}
export function csv(rows: Record<string, unknown>[], columns: string[] = []): string {
  const keys = [...new Set([...columns, ...rows.flatMap(Object.keys)])];
  return (
    '\uFEFF' +
    [keys.map(cell).join(','), ...rows.map((row) => keys.map((key) => cell(row[key])).join(','))].join('\r\n')
  );
}
const schema: Record<string, string[]> = {
  settings: [
    'id',
    'version',
    'cashLimit',
    'expenseLimit',
    'expenseCategories',
    'courtesyQuota',
    'requiredChangeApprovals',
    'cupPackageUnits',
    'bagOunces',
    'liquidTolerance',
    'liquidBagWindow',
    'syncWarningMinutes',
    'skipOpeningCount',
    'baseline',
    'businessName',
    'lastRetainedCash',
    'lastCountId',
    'openingChecklist',
    'closingChecklist',
    'inventoryInitialized',
    'auditId',
    'auditRequest',
  ],
  flavors: ['id', 'name', 'alcohol', 'active', 'imageId'],
  sizes: ['id', 'name', 'ounces', 'alcoholPrice', 'plainPrice', 'cups', 'beers', 'active', 'rank'],
  orders: [
    'id',
    'number',
    'shiftId',
    'sellerId',
    'cashierId',
    'status',
    'createdAt',
    'paidAt',
    'total',
    'version',
    'origin',
    'originalAt',
    'paperFolio',
    'evidenceId',
    'replacesId',
    'paymentCredit',
    'paymentTransferFromId',
    'inventoryTransferred',
    'carriedCouponFromId',
    'resolvedAt',
    'lines',
    'additions',
    'tastings',
  ],
  payments: [
    'id',
    'orderId',
    'shiftId',
    'cashierId',
    'amount',
    'type',
    'method',
    'accountId',
    'reference',
    'at',
    'eventId',
  ],
  deliveries: ['id', 'orderId', 'lineId', 'quantity', 'by', 'at', 'eventId'],
  stock: ['id', 'article', 'quantity', 'reason', 'referenceId', 'at', 'by', 'eventId'],
  shifts: [
    'id',
    'cashierId',
    'deviceId',
    'status',
    'requestedAt',
    'openedAt',
    'authorizedBy',
    'base',
    'openingSkipped',
    'openingCountId',
    'closingCountId',
    'retained',
    'remittance',
    'closedAt',
    'offlineAuthorizedBy',
    'closingReview',
  ],
  counts: [
    'openBagLevels',
    'machineLevels',
    'machineCapacities',
    'id',
    'kind',
    'shiftId',
    'by',
    'at',
    'cash',
    'items',
    'expectedCash',
    'expectedItems',
    'difference',
    'differences',
    'payments',
    'paymentLabels',
    'expectedPayments',
    'paymentDifferences',
    'retained',
    'notes',
    'checklist',
    'auditId',
    'requestedBy',
    'requestedAt',
    'itemLabels',
    'revisesId',
    'cutoffAt',
    'receivedAt',
    'stockEventIds',
  ],
  shipments: ['id', 'by', 'from', 'supplier', 'items', 'expenseId', 'at', 'status', 'notes'],
  receipts: [
    'id',
    'shipmentId',
    'by',
    'at',
    'items',
    'damaged',
    'expected',
    'differences',
    'evidenceId',
    'notes',
  ],
  expenses: [
    'id',
    'by',
    'at',
    'category',
    'amount',
    'source',
    'locationId',
    'supplier',
    'notes',
    'evidenceId',
    'shiftId',
    'status',
    'approvedBy',
    'shipmentId',
  ],
  locations: [
    'id',
    'name',
    'type',
    'custodianId',
    'bank',
    'account',
    'active',
    'openingBalance',
    'receivesSales',
  ],
  transfers: [
    'id',
    'by',
    'recipientId',
    'from',
    'to',
    'amount',
    'status',
    'at',
    'executedAt',
    'confirmedAt',
    'confirmedBy',
    'receivedAmount',
    'evidenceId',
    'notes',
    'shiftId',
    'executionShiftId',
    'type',
    'votes',
    'expenseId',
  ],
  promotions: [
    'id',
    'name',
    'effect',
    'stackable',
    'delivery',
    'sizeIds',
    'flavorIds',
    'alcohol',
    'courtesyOnly',
    'allowMixed',
    'fixedPrice',
    'steps',
    'take',
    'pay',
    'startsAt',
    'endsAt',
    'days',
    'startTime',
    'endTime',
    'maxRedemptions',
    'redemptions',
    'active',
    'version',
    'by',
    'at',
  ],
  coupons: [
    'id',
    'code',
    'promotionId',
    'issuedBy',
    'issuedAt',
    'expiresAt',
    'status',
    'orderId',
    'redeemedAt',
    'courtesy',
    'excessApprovedBy',
    'benefit',
  ],
  requests: [
    'id',
    'type',
    'by',
    'at',
    'status',
    'referenceId',
    'article',
    'quantity',
    'notes',
    'evidenceId',
    'reviewedBy',
    'reviewedAt',
    'originalCommand',
    'resolutionNotes',
    'resolutionId',
    'change',
    'withdrawnAt',
  ],
  goals: [
    'id',
    'period',
    'startsAt',
    'endsAt',
    'cups',
    'amount',
    'repeatWeekly',
    'repeatFrom',
    'by',
    'at',
    'history',
    'archive',
  ],
  parameters: ['id', 'by', 'at', 'kind', 'before', 'after', 'version'],
  audit: [
    'id',
    'eventId',
    'by',
    'deviceId',
    'at',
    'reportedAt',
    'receivedAt',
    'action',
    'referenceId',
    'detail',
    'inventoryAdjustment',
    'change',
  ],
  notifications: ['id', 'channel', 'text', 'at', 'status', 'attempts', 'lastError'],
  packages: ['id', 'sizeId', 'units', 'openedAt', 'shiftId', 'by', 'closedAt', 'priorDifference'],
  bags: [
    'levelBefore',
    'previousBagEmpty',
    'source',
    'voidedAt',
    'id',
    'flavorId',
    'ounces',
    'openedAt',
    'shiftId',
    'by',
    'exhaustedAt',
  ],
  attachments: ['id', 'by', 'mime', 'size', 'name', 'createdAt', 'status', 'path', 'sha256'],
  outages: ['id', 'deviceId', 'from', 'until'],
  order_lines: [
    'orderId',
    'id',
    'flavorId',
    'flavorIds',
    'sizeId',
    'quantity',
    'delivered',
    'listPrice',
    'unitPrice',
    'discount',
    'promotionId',
    'couponId',
    'paidSizeId',
    'consumptionIds',
    'recipe',
    'appliedRules',
  ],
  tastings: ['orderId', 'id', 'flavorId', 'at'],
  profiles: ['id', 'name', 'role', 'active', 'username', 'permissions'],
  devices: ['id', 'userId', 'name', 'active', 'primary', 'lastSeen'],
};
export function exportZip(
  input: {
    branch?: import('../domain/platform.ts').Branch;
    state: State;
    profiles: unknown[];
    devices: unknown[];
    exportedAt: string;
    schemaVersion: number;
  },
  range?: ExportRange,
): Uint8Array {
  const files: Record<string, Uint8Array> = {},
    dictionary: Record<string, unknown>[] = [];
  input = {
    ...input,
    state: {
      ...input.state,
      ...Object.fromEntries(
        ['shifts', 'orders', 'payments', 'expenses', 'requests', 'counts'].map((key) => [
          key,
          (input.state[key as keyof State] as object[]).map((row) => ({
            ...row,
            businessDate: recordBusinessDate(input.state, row),
          })),
        ]),
      ),
    },
  };
  const fullState = input.state;
  input = { ...input, state: exportRange(fullState, range) };
  for (const [key, value] of Object.entries(input.state)) {
    const rows = value as unknown as Record<string, unknown>[];
    const dated = rows.map(localDates);
    files[`${key}.csv`] = strToU8(
      csv(
        dated,
        ['shifts', 'orders', 'payments', 'expenses', 'requests', 'counts'].includes(key)
          ? [...(schema[key] ?? []), 'businessDate']
          : schema[key],
      ),
    );
    for (const field of new Set(dated.flatMap(Object.keys).filter((k) => k.endsWith('Colombia'))))
      dictionary.push({
        archivo: key + '.csv',
        campo: field,
        descripcion: 'Fecha y hora de Colombia, UTC-05:00',
      });
  }
  files['order_lines.csv'] = strToU8(
    csv(
      input.state.orders.flatMap((o) => o.lines.map((l) => ({ orderId: o.id, ...l }))),
      schema.order_lines,
    ),
  );
  files['tastings.csv'] = strToU8(
    csv(
      input.state.orders.flatMap((o) =>
        o.tastings.map((t) => ({ orderId: o.id, ...t, businessDate: o.businessDate })),
      ),
      [...schema.tastings, 'businessDate'],
    ),
  );
  files['profiles.csv'] = strToU8(csv(input.profiles as Record<string, unknown>[], schema.profiles));
  files['devices.csv'] = strToU8(csv(input.devices as Record<string, unknown>[], schema.devices));
  for (const [key, fields] of Object.entries(schema))
    for (const field of fields)
      dictionary.push({
        archivo: `${key}.csv`,
        campo: field,
        descripcion:
          field === 'id'
            ? 'UUID estable'
            : field.endsWith('Id')
              ? 'Referencia al UUID de otra entidad'
              : field.endsWith('At') || field === 'at'
                ? 'Fecha y hora ISO 8601 en UTC'
                : /amount|price|total|cash|balance|retained|remittance/i.test(field)
                  ? 'Pesos colombianos enteros'
                  : field === 'quantity'
                    ? 'Cantidad; volúmenes en oz para artículos liquid:'
                    : field === 'appliedRules'
                      ? 'Reglas y versiones históricas, cantidades y cobros por beneficio en JSON'
                      : field === 'recipe'
                        ? 'Composición histórica: onzas, vasos y coronitas en JSON'
                        : 'Campo de la entidad; objetos y listas se representan como JSON',
      });
  files['lecturas_tanques.csv'] = strToU8(
    csv(
      tankReadingHistory(input.state).map(({ reading, ...row }) => ({
        conteo: row.recordId,
        fecha: colombiaDate(row.at),
        fecha_utc: row.at,
        tanque: reading.machineId,
        sabor: input.state.flavors.find((f) => f.id === reading.flavorId)?.name,
        zona: reading.zoneId,
        litros: reading.liters,
        onzas: reading.ounces,
        version_rayas: reading.marksVersion,
        capacidad_litros: reading.capacityLiters,
        resto_bolsa: row.bagLevel,
        resto_bolsa_oz: row.bagOunces,
        origen: row.source,
        bolsa_anterior_vacia:
          row.previousBagEmpty === undefined ? undefined : row.previousBagEmpty ? 'Sí' : 'No',
        esperado_oz: row.expectedOunces,
        margen_oz: reading.uncertaintyOunces,
      })),
      [
        'conteo',
        'fecha',
        'fecha_utc',
        'tanque',
        'sabor',
        'zona',
        'litros',
        'onzas',
        'version_rayas',
        'capacidad_litros',
        'resto_bolsa',
        'resto_bolsa_oz',
        'origen',
        'bolsa_anterior_vacia',
        'esperado_oz',
        'margen_oz',
      ],
    ),
  );
  const supplyCatalog = new Map(supplies(input.state).map((item) => [item.id, item]));
  files['consumo_insumos.csv'] = strToU8(
    csv(
      approvedSupplyCounts(input.state).flatMap((count) =>
        Object.entries(count.supplyObservations ?? {}).flatMap(([id, observation]) =>
          observation.kind === 'consumption'
            ? [
                {
                  insumo: count.itemLabels?.[id] ?? supplyCatalog.get(id)?.name ?? id,
                  unidad: supplyCatalog.get(id)?.unit,
                  cantidad: observation.quantity,
                  desde: observation.from,
                  hasta: observation.to,
                  arqueo: colombiaDate(count.cutoffAt ?? count.at),
                  arqueo_utc: count.cutoffAt ?? count.at,
                },
              ]
            : [],
        ),
      ),
      ['insumo', 'unidad', 'cantidad', 'desde', 'hasta', 'arqueo', 'arqueo_utc'],
    ),
  );
  files['perdidas_reportadas.csv'] = strToU8(
    csv(
      input.state.requests
        .filter((r) => r.reportedLoss)
        .map((r) => ({
          reporte: r.id,
          businessDate: r.businessDate,
          estado: r.status,
          fecha: r.at,
          ...r.reportedLoss,
        })),
    ),
  );
  files['merma_sin_explicacion.csv'] = strToU8(
    csv(
      liquidIntervals(fullState)
        .filter((i) => !range || (i.businessDate >= range.from && i.businessDate <= range.to))
        .map((i) => ({ ...i, sabor: input.state.flavors.find((f) => f.id === i.flavorId)?.name })),
    ),
  );
  files['rendimiento_dulces.csv'] = strToU8(
    csv(
      candyPerformance(fullState).flatMap((p) =>
        p.intervals
          .filter((i) => !range || (i.businessDate >= range.from && i.businessDate <= range.to))
          .map((i) => ({ presentacion: p.name, ...i })),
      ),
    ),
  );
  for (const [key, rows] of Object.entries(v4ExportRows(fullState, range))) {
    files[key + '.csv'] = strToU8(
      csv(
        rows,
        key === 'ventas_detalle'
          ? [
              'fecha_hora_colombia',
              'fecha_hora_utc',
              'numero_pedido',
              'pedido_id',
              'turno',
              'tamano',
              'sabores',
              'con_licor',
              'precio_normal',
              'descuento',
              'promocion',
              'precio_producto',
              'adiciones_asignadas',
              'precio_cobrado',
              'medio_pago',
              'agregada_en_cierre',
              'costo_vaso',
              'costo_liquido',
              'costo_coronitas',
              'costo_dulces',
              'costo_adiciones_asignado',
              'costo_total',
              'costos_historicos_faltantes',
              'margen_producto',
              'margen_cobrado',
            ]
          : [],
      ),
    );
    for (const field of new Set(rows.flatMap(Object.keys)))
      dictionary.push({
        archivo: key + '.csv',
        campo: field,
        descripcion: field.includes('colombia')
          ? 'Fecha y hora de Colombia, UTC-05:00'
          : field.includes('costo')
            ? 'Costo histórico de compra; vacío indica dato faltante'
            : field === 'precio_cobrado'
              ? 'COP enteros; incluye adiciones distribuidas entre los vasos, sin duplicar el total del pedido'
              : 'Campo del registro v4; cantidades en su unidad base y dinero en COP',
      });
  }
  files['diccionario.csv'] = strToU8(csv(dictionary));
  files['manifest.json'] = strToU8(
    JSON.stringify(
      {
        exportedAt: input.exportedAt,
        range,
        schemaVersion: input.schemaVersion,
        ...(input.branch ? { branch: input.branch } : {}),
        timeZone: 'UTC',
        displayTimeZone: 'America/Bogota',
        currency: 'COP',
        volume: 'US fl oz',
        files: Object.keys(files),
        notes:
          'Los registros desde papel conservan origen, folio y hora original. Las fotos se respaldan por separado.',
      },
      null,
      2,
    ),
  );
  return zipSync(files, { level: 6 });
}
export function downloadFile(data: BlobPart, name: string, type = 'application/octet-stream') {
  const href = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}
