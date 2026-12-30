import { purchasePlan } from '../src/domain/purchase-plan.ts';
import { expect, test } from 'vitest';
import { fixture, admin, other, cashier, ids, cmd, NOW } from './support/fixture.ts';
import { applyCommand, stockBalances } from '../src/domain/engine.ts';
import type { State, Count, StockMovement, CommandType } from '../src/domain/types.ts';
import {
  machines,
  reconcileSealedBags,
  globalArticles,
  captureMorningReadings,
  setInventoryReference,
} from '../src/domain/v5-inventory.ts';
import { tankZones } from '../src/domain/tank-levels.ts';
import { prepareReportedLoss, lossPreview } from '../src/domain/reported-loss.ts';
import { candyPerformance, liquidPerformanceReport } from '../src/domain/performance-report.ts';
const at = '2026-12-01T18:00:00.000Z';
const execute = (s: State, type: CommandType, p: Record<string, unknown>, actor = admin, time = at) =>
  applyCommand(s, cmd(type, p, actor, { at: time, configVersion: s.settings[0].version }), actor, time);
const movement = (
  article: string,
  quantity: number,
  reason: string,
  time = at,
  referenceId = crypto.randomUUID(),
): StockMovement => ({
  id: crypto.randomUUID(),
  eventId: crypto.randomUUID(),
  by: admin.id,
  article,
  quantity,
  reason,
  at: time,
  referenceId,
});
function active() {
  const s = fixture();
  s.settings[0].v4Enabled = true;
  s.settings[0].v5 = { activatedAt: '2026-12-01T05:00:00.000Z' };
  return s;
}
function approve(result: ReturnType<typeof execute>) {
  return execute(
    result.state,
    'resolve_change',
    { requestId: result.result.referenceId, approve: true },
    other,
  ).state;
}

test('tanques de 12 L: propuesta única, aprobación independiente y campos modificados', () => {
  const s = active();
  expect(machines(s)[0]).toMatchObject({ liters: 12, minLiters: 1.5, maxLiters: 6 });
  const rows = machines(s).map((m, i) => (i ? m : { ...m, name: 'Tanque principal' }));
  const p = execute(s, 'v4', { action: 'inventory_configure', machines: rows });
  expect(p.state.settings[0].v5?.machines).toBeUndefined();
  const change = p.state.requests.find((r) => r.id === p.result.referenceId)!.change!;
  expect(Object.keys(change.after as object)).toEqual(['Tanque principal · nombre']);
  expect(() => execute(p.state, 'v4', { action: 'inventory_configure', machines: rows })).toThrow(
    /esperando aprobación/,
  );
  expect(() =>
    execute(p.state, 'resolve_change', { requestId: p.result.referenceId, approve: true }, admin),
  ).toThrow(/Otro administrador/);
  expect(approve(p).settings[0].v5?.machines?.[0].name).toBe('Tanque principal');
});
test('rayas usan puntos medios, versionan lecturas y validan orden', () => {
  let s = active();
  const rows = machines(s).map((m) => ({ ...m, marks: [1.5, 3, 4.5, 6] }));
  s = approve(execute(s, 'v4', { action: 'inventory_configure', machines: rows }));
  const first = machines(s)[0];
  expect(tankZones(first).find((z) => z.label === 'Entre raya 2 y 3')!.reading.liters).toBe(3.75);
  const payload = {
    action: 'global_count',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(
      globalArticles(s)
        .filter((a) => !a.id.startsWith('liquid:'))
        .map((a) => [a.id, 0]),
    ),
    machineZones: Object.fromEntries(rows.map((m) => [m.id, 'between:1'])),
    openBagLevels: Object.fromEntries(s.flavors.map((f) => [f.id, 0])),
  };
  const result = execute(s, 'v4', payload, cashier).state;
  expect(result.counts.at(-1)?.items['liquid:' + ids.flavor]).toBeCloseTo(3.75 * 33.8140227, 6);
  expect(result.counts.at(-1)?.tankReadings?.[0].marksVersion).toBeTruthy();
  const bag = execute(
    s,
    'open_bag',
    { flavorId: ids.flavor, machineId: first.id, machineZone: 'below_minimum', schemaVersion: 6 },
    cashier,
  ).state.bags.at(-1)!;
  expect(bag.levelBefore).toBe('below_minimum');
  expect(bag.tankReading?.liters).toBe(0.75);
  expect(() =>
    execute(s, 'v4', { action: 'inventory_configure', machines: rows.map((m) => ({ ...m, marks: [3, 1] })) }),
  ).toThrow(/ascendentes/);
});
test('lectura matutina registra nivel y resto sin ajustar inventario ni exigir lectura completa', () => {
  const s = active(),
    rows = machines(s);
  s.settings[0].v5!.machines = rows.map((m) => ({ ...m, marks: [1.5, 3, 4.5, 6] }));
  const input = { machineZones: { [rows[0].id]: 'between:1' }, openBagLevels: { [ids.flavor]: 0.5 } };
  expect(captureMorningReadings(s, input)?.tanks[0].liters).toBe(3.75);
  expect(captureMorningReadings(s, input)?.openBagOunces?.[ids.flavor]).toBeCloseTo(
    s.settings[0].bagOunces / 2,
    2,
  );
  expect(captureMorningReadings(s, { machineZones: { [rows[0].id]: 'between:1' } })).toBeUndefined();
  s.shifts[0].openingCountId = undefined;
  s.shifts[0].blindOpening = { status: 'pending' };
  const before = stockBalances(s);
  const result = execute(
    s,
    'submit_blind_count',
    {
      kind: 'opening',
      attempt: 1,
      shiftId: ids.shift,
      cash: 20000,
      items: Object.fromEntries(
        globalArticles(s)
          .filter((a) => !a.id.startsWith('liquid:'))
          .map((a) => [a.id, 0]),
      ),
      morningReadings: input,
    },
    cashier,
  ).state;
  expect(result.counts.at(-1)?.morningReadings?.tanks[0].liters).toBe(3.75);
  expect(stockBalances(result)).toEqual(before);
});
test('capacidad antigua conserva arqueo de 13 L y registra corrección de una sola aplicación', () => {
  const s = active(),
    machine = machines(s)[0],
    id = crypto.randomUUID();
  const count: Count = {
    id,
    kind: 'audit',
    global: true,
    by: cashier.id,
    at: '2026-12-01T12:00:00.000Z',
    machineLevels: { [machine.id]: 0.5 },
    machineCapacities: { [machine.id]: 13 },
    items: { ['liquid:' + ids.flavor]: 13 * 0.5 * 33.8140227 },
    stockEventIds: [],
    notes: 'Original',
  };
  s.counts.push(count);
  s.requests.push({
    id: crypto.randomUUID(),
    type: 'difference',
    status: 'approved',
    referenceId: id,
    by: cashier.id,
    at: count.at,
    notes: '',
  });
  s.settings[0].rehearsalBaseline = { countId: id, at: count.at, by: admin.id };
  const proposal = execute(s, 'v4', { action: 'tank_capacity_correction', countId: id });
  expect(stockBalances(proposal.state)['liquid:' + ids.flavor]).toBeCloseTo(13 * 0.5 * 33.8140227);
  const corrected = approve(proposal);
  expect(stockBalances(corrected)['liquid:' + ids.flavor]).toBeCloseTo(12 * 0.5 * 33.8140227);
  expect(corrected.counts.find((c) => c.id === id)?.machineCapacities?.[machine.id]).toBe(13);
  expect(corrected.stock.filter((m) => m.reason === 'tank_capacity_correction')).toHaveLength(1);
  expect(() => execute(corrected, 'v4', { action: 'tank_capacity_correction', countId: id })).toThrow(
    /ya fue aplicada/,
  );
});
test('faltante de dulce abre un paquete en conteo; sobrante anula sin pérdida ni duplicar el contenido', () => {
  const s = active();
  s.settings[0].v5!.presentations = [
    { id: 'pack', candyId: 'supply:cintas', name: 'Cintas', contents: 520, cost: 20000, active: true },
  ];
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'closing',
    shiftId: ids.shift,
    by: cashier.id,
    at,
    items: { 'candy_pack:pack': 2 },
    expectedItems: { 'candy_pack:pack': 3 },
    notes: '',
  };
  const delta = reconcileSealedBags({ state: s, actor: admin, command: cmd('v4', {}, admin), at }, count);
  expect(delta).toMatchObject({ 'candy_pack:pack': -1, 'supply:cintas': 520 });
  expect(s.bags.at(-1)?.source).toBe('count');
  expect(s.requests.filter((r) => r.merma)).toHaveLength(0);
  const next = {
    ...count,
    id: crypto.randomUUID(),
    at: '2026-12-02T18:00:00.000Z',
    items: { 'candy_pack:pack': 3 },
    expectedItems: { 'candy_pack:pack': 2 },
  };
  const undo = reconcileSealedBags(
    { state: s, actor: admin, command: cmd('v4', {}, admin), at: next.at },
    next,
  );
  expect(undo['supply:cintas']).toBe(-520);
  expect(s.bags.at(-1)?.voidedAt).toBe(next.at);
});
function priced() {
  const s = active();
  s.shipments.push({
    id: crypto.randomUUID(),
    from: 'Medellín',
    supplier: 'Costos',
    by: admin.id,
    at: '2026-12-01T05:00:00.000Z',
    status: 'received',
    notes: '',
    items: [
      { article: 'package:' + s.sizes[1].id, quantity: 1, unitCost: 2000 },
      { article: 'sealed_bag:' + ids.flavor, quantity: 1, unitCost: 10000 },
      ...['supply:cintas', 'supply:gomas-gusanitos', 'supply:bombones', 'supply:minichicles'].map(
        (article) => ({ article, quantity: 1, unitCost: 100 }),
      ),
    ],
  });
  return s;
}
const lossInput = () => ({
  kind: 'served',
  flavorIds: [ids.flavor],
  sizeId: '00000000-0000-4000-8000-000000000016',
  withCandy: true,
  quantity: 1,
  reasonType: 'Derrame',
  from: '2026-12-01T17:10:00.000Z',
  until: '2026-12-01T17:20:00.000Z',
  notes: 'Se regó al servir',
});
test('pérdida de granizado descuenta receta, vaso y dulces solo al aprobar otra persona', () => {
  const s = priced();
  const loss = prepareReportedLoss(s, lossInput(), at);
  expect(loss.photoRequired).toBe(false);
  const before = stockBalances(s);
  const report = execute(s, 'report_damage', { loss: lossInput() }, cashier);
  expect(stockBalances(report.state)).toEqual(before);
  expect(() =>
    execute(
      report.state,
      'resolve_request',
      { requestId: report.result.referenceId, approve: true },
      cashier,
    ),
  ).toThrow();
  const applied = execute(
    report.state,
    'resolve_request',
    { requestId: report.result.referenceId, approve: true },
    admin,
  ).state;
  for (const [id, n] of Object.entries(loss.components))
    expect(stockBalances(applied)[id]).toBeCloseTo((before[id] ?? 0) - n);
  expect(applied.requests.some((r) => r.merma?.type === 'Reportadas')).toBe(true);
  expect(() =>
    execute(applied, 'resolve_request', { requestId: report.result.referenceId, approve: true }, other),
  ).toThrow(/pendiente/);
});
test('foto por cantidad, costo estricto y fechas/nota validan también en servidor', () => {
  const s = priced();
  // AC-06 (29-dic): una pérdida grande sin foto se acepta con nota; sin foto ni nota, no.
  const half = { ...lossInput(), kind: 'open_bag', flavorId: ids.flavor, fraction: 0.5 };
  expect(lossPreview(s, half, at).photoRequired).toBe(true);
  expect(prepareReportedLoss(s, half, at)).toMatchObject({
    notes: 'Se regó al servir',
    evidenceId: undefined,
  });
  expect(() => prepareReportedLoss(s, { ...half, notes: '' }, at)).toThrow(/nota si no adjuntas foto/);
  expect(() => prepareReportedLoss(s, { ...lossInput(), notes: '' }, at)).toThrow(/nota/);
  expect(() => prepareReportedLoss(s, { ...lossInput(), from: '2026-11-29T00:00:00Z' }, at)).toThrow(
    /24 horas/,
  );
  s.shipments[0].items.push({ article: 'coronita', quantity: 1, unitCost: 20000 });
  const input = { ...lossInput(), kind: 'other', what: 'Coronita dañada', article: 'coronita', quantity: 1 };
  expect(lossPreview(s, input, at).photoRequired).toBe(false);
  s.shipments[0].items.at(-1)!.unitCost = 20001;
  expect(lossPreview(s, input, at).photoRequired).toBe(true);
});

test('pérdida aproximada acepta ayer calendario en Colombia al reintentar y valida motivos', () => {
  const s = priced();
  const reportedAt = '2026-12-01T23:00:00.000Z';
  const retryAt = '2026-12-03T16:00:00.000Z';
  const input = {
    ...lossInput(),
    occurredOn: '2026-11-30',
    occurredTime: '00:00',
    reasonType: 'Otro',
    notes: 'Descripción de ensayo',
    evidenceId: ids.photo,
  };
  const prepare = (updates: Partial<typeof input> = {}) =>
    prepareReportedLoss(s, { ...input, ...updates }, retryAt, { reportedAt, employeePreview: false });
  const saved = prepare();
  expect(saved).toMatchObject({
    occurredAt: '2026-11-30T05:00:00.000Z',
    from: '2026-11-30T05:00:00.000Z',
    until: '2026-11-30T05:00:00.000Z',
    reasonType: 'Otro',
    reason: 'Otro',
  });
  expect(() => prepare({ notes: '  ' })).toThrow(/nota.*Otro/);
  expect(() => prepare({ occurredOn: '2026-11-29' })).toThrow(/hoy o ayer/);
  expect(() => prepare({ occurredTime: '24:00' })).toThrow(/23:59/);
  expect(() => prepare({ occurredOn: '2026-12-01', occurredTime: '23:59' })).toThrow(/futuro/);
  expect(() => prepare({ kind: 'cups', reasonType: 'Falla de máquina' })).toThrow(/motivo válido/);
  expect(prepare({ reasonType: 'Falla de máquina' }).reason).toBe('Falla de máquina');
});
test('las aperturas, sus anulaciones y los conteos no generan demanda de ventas', () => {
  const s = active(),
    article = 'sealed_bag:' + ids.flavor;
  s.stock = [
    movement(article, -3, 'open_bag'),
    movement(article, 1, 'open_bag_void'),
    movement(article, -1, 'closing_opening'),
  ];
  const row = purchasePlan(s, '2026-12-02T05:00:00.000Z').rows.find((r) => r.id === article)!;
  expect(row.demand).toBe(0);
  expect(row.suggested).not.toBeNull();
});
test('apertura con diferencias no se resuelve con nota sola ni sin elegir resultado', () => {
  const s = active(),
    id = crypto.randomUUID();
  s.shifts[0].blindOpening = { status: 'authorized' };
  s.shifts[0].openingCountId = id;
  s.counts.push({ id, kind: 'opening', by: cashier.id, at, items: {}, difference: -1, notes: '' });
  expect(() =>
    execute(s, 'review_blind_opening', { shiftId: ids.shift, action: 'resolve', notes: 'Cerrar' }, admin),
  ).toThrow(/Acción inválida/);
  expect(() =>
    execute(
      s,
      'review_blind_opening',
      { shiftId: ids.shift, action: 'approve_count', notes: 'Cerrar' },
      admin,
    ),
  ).toThrow(/Selecciona/);
});
test('categoría reclasificada se desactiva y validaciones no dependen de schemaVersion', () => {
  let s = active();
  s.expenses.push({
    id: crypto.randomUUID(),
    by: cashier.id,
    at,
    category: 'Antigua',
    classification: { name: 'Aseo', group: 'Operación', nature: 'Gasto', behavior: 'Variable' },
    amount: 1000,
    source: 'personal',
    supplier: 'Proveedor',
    status: 'approved',
    notes: '',
  });
  const categories = awaitCategories(s).filter((c) => c.name !== 'Aseo');
  s = approve(execute(s, 'v4', { action: 'categories', categories }));
  expect(s.settings[0].v4?.expenseCategories?.find((c) => c.name === 'Aseo')?.active).toBe(false);
  for (const schemaVersion of [undefined, 5, 6]) {
    expect(() =>
      execute(s, 'expense', {
        source: 'personal',
        category: 'Dulces',
        amount: 1000,
        supplier: 'Proveedor',
        notes: 'Compra',
        schemaVersion,
      }),
    ).toThrow(/categoría/);
    expect(() =>
      execute(s, 'create_shipment', {
        from: 'Medellín',
        supplier: 'Proveedor',
        items: [{ article: 'supply:cintas', quantity: 1, unitCost: 1000 }],
        schemaVersion,
      }),
    ).toThrow(/paquetes/);
    expect(() =>
      execute(s, 'v4', {
        action: 'reclassify_expense',
        expenseId: s.expenses[0].id,
        category: 'Dulces',
        notes: 'No permitido',
        schemaVersion,
      }),
    ).toThrow(/Categoría/);
  }
});
import { expenseCategories as awaitCategories } from '../src/domain/v4-catalog.ts';
test('rendimiento de dulces usa intervalos manuales limpios y excluye aperturas múltiples/conteo', () => {
  const s = active();
  s.settings[0].v5!.presentations = [
    { id: 'pack', candyId: 'supply:cintas', name: 'Cintas', contents: 100, cost: 1000, active: true },
  ];
  const make = (time: string) => ({
    id: crypto.randomUUID(),
    flavorId: 'candy:supply:cintas',
    ounces: 100,
    openedAt: time,
    by: cashier.id,
    source: 'manual' as const,
    candyLot: { candyId: 'supply:cintas', presentationId: 'pack', unitCost: 10 },
  });
  s.bags = [make('2026-12-01T08:00:00Z'), make('2026-12-02T08:00:00Z')];
  s.stock = [{ ...movement('supply:cintas', -90, 'candy_sale', '2026-12-01T12:00:00Z'), soldPortions: 45 }];
  expect(candyPerformance(s)[0].intervals[0]).toMatchObject({ sold: 90, difference: 10, portions: 45 });
  s.bags[0].source = 'count';
  expect(candyPerformance(s)[0].intervals).toHaveLength(0);
});
test('merma de líquido conserva incertidumbre, pérdidas explicadas y ausencia de cobertura', () => {
  const s = active(),
    m = machines(s)[0];
  const make = (id: string, time: string, liters: number): Count => ({
    id,
    kind: 'opening',
    by: cashier.id,
    at: time,
    items: {},
    notes: '',
    morningReadings: {
      tanks: [
        {
          machineId: m.id,
          flavorId: m.flavorId,
          zoneId: 'below_minimum',
          liters,
          ounces: liters * 33.8140227,
          uncertaintyOunces: 5,
          marksVersion: '1',
          capacityLiters: 12,
          belowMinimum: true,
        },
      ],
      openBagLevels: { [m.flavorId]: 0 },
    },
  });
  s.counts = [make('first', '2026-12-01T08:00:00Z', 3), make('last', '2026-12-02T08:00:00Z', 1)];
  s.stock = [
    movement('liquid:' + m.flavorId, -50, 'delivery', '2026-12-01T12:00:00Z'),
    movement('liquid:' + m.flavorId, -5, 'approved_damage', '2026-12-01T13:00:00Z'),
  ];
  const row = liquidPerformanceReport(s, '2026-12-02').find((r) => r.flavorId === m.flavorId)!;
  expect(row.unexplained).toBeCloseTo(2 * 33.8140227 - 55);
  expect(row.error).toBe(10);
  expect(row.perBag).toBeNull();
  s.counts[0].morningReadings!.openBagLevels[m.flavorId] = 0.5;
  s.counts[0].morningReadings!.openBagOunces = { [m.flavorId]: 50 };
  s.settings[0].bagOunces = 1000;
  expect(
    liquidPerformanceReport(s, '2026-12-02').find((r) => r.flavorId === m.flavorId)!.unexplained,
  ).toBeCloseTo(row.unexplained + 50);
  expect(
    liquidPerformanceReport(s, '2027-01-01').find((r) => r.flavorId === m.flavorId)?.intervals,
  ).toHaveLength(0);
});
test('arqueo sorpresa se activa una sola vez desde una programación administrativa', () => {
  let s = active();
  const schedule = execute(s, 'start_audit', { scheduledAt: '2026-12-01T19:00:00Z' });
  s = schedule.state;
  const id = s.settings[0].scheduledSurpriseAudit!.id;
  expect(() => execute(s, 'start_audit', { activateScheduled: true, scheduleId: id }, cashier)).toThrow(
    /aún/,
  );
  s = execute(
    s,
    'start_audit',
    { activateScheduled: true, scheduleId: id },
    cashier,
    '2026-12-01T19:00:00Z',
  ).state;
  expect(s.settings[0].auditId).toBeTruthy();
  expect(s.settings[0].scheduledSurpriseAudit).toBeUndefined();
  const count = s.counts.length;
  const again = execute(
    s,
    'start_audit',
    { activateScheduled: true, scheduleId: id },
    cashier,
    '2026-12-01T19:01:00Z',
  ).state;
  expect(again.counts).toHaveLength(count);
});

import { processLiquidAlerts } from '../src/domain/liquid-alerts.ts';
import { exportZip } from '../src/lib/export.ts';
import { unzipSync, strFromU8 } from 'fflate';
test('el aviso semanal exige cuatro semanas medidas y se deduplica por sabor/semana', () => {
  const s = active(),
    m = machines(s)[0];
  s.settings[0].v5!.unexplainedThresholds = { [m.flavorId]: 10 };
  s.stock = [];
  s.counts = [];
  for (const day of ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29', '2027-01-05'])
    s.counts.push({
      id: crypto.randomUUID(),
      kind: 'opening',
      by: cashier.id,
      at: day + 'T08:00:00Z',
      items: {},
      notes: '',
      morningReadings: {
        tanks: [
          {
            machineId: m.id,
            flavorId: m.flavorId,
            zoneId: 'middle',
            liters: 3,
            ounces: 3 * 33.8140227,
            uncertaintyOunces: 5,
            marksVersion: '1',
            capacityLiters: 12,
            belowMinimum: false,
          },
        ],
        openBagLevels: { [m.flavorId]: 0 },
      },
    });
  s.bags = [
    {
      id: crypto.randomUUID(),
      flavorId: m.flavorId,
      ounces: 200,
      openedAt: '2026-12-30T08:00:00Z',
      by: cashier.id,
      source: 'manual',
    },
  ];
  s.stock = [
    movement('liquid:' + m.flavorId, 200, 'open_bag', '2026-12-30T08:00:00Z'),
    movement('liquid:' + m.flavorId, -100, 'delivery', '2027-01-01T12:00:00Z'),
  ];
  processLiquidAlerts({
    state: s,
    before: structuredClone(s),
    actor: cashier,
    command: cmd('v4', {}, cashier),
    at: '2026-12-20T12:00:00Z',
  });
  expect(s.requests.some((r) => r.liquidAlert?.kind === 'unexplained_week')).toBe(false);
  const before = structuredClone(s),
    command = cmd('v4', {}, cashier);
  processLiquidAlerts({ state: s, before, actor: cashier, command, at: '2027-01-12T12:00:00Z' });
  const alerts = s.requests.filter((r) => r.liquidAlert?.kind === 'unexplained_week');
  expect(alerts).toHaveLength(1);
  expect(alerts[0].by).toBe('system');
  expect(alerts[0].notes).not.toContain(cashier.name);
  processLiquidAlerts({
    state: s,
    before: structuredClone(s),
    actor: cashier,
    command: cmd('v4', {}, cashier),
    at: '2027-01-12T13:00:00Z',
  });
  expect(s.requests.filter((r) => r.liquidAlert?.kind === 'unexplained_week')).toHaveLength(1);
});
test('exportación incluye mediciones y conserva el extremo inicial de intervalos al filtrar fechas', () => {
  const s = active(),
    m = machines(s)[0];
  for (const day of ['2026-12-01', '2026-12-02'])
    s.counts.push({
      id: crypto.randomUUID(),
      kind: 'opening',
      by: cashier.id,
      at: day + 'T12:00:00Z',
      items: {},
      notes: '',
      morningReadings: {
        tanks: [
          {
            machineId: m.id,
            flavorId: m.flavorId,
            zoneId: 'middle',
            liters: 3,
            ounces: 101,
            uncertaintyOunces: 5,
            marksVersion: '1',
            capacityLiters: 12,
            belowMinimum: false,
          },
        ],
        openBagLevels: { [m.flavorId]: 0 },
      },
    });
  const files = unzipSync(
    exportZip(
      { state: s, profiles: [], devices: [], exportedAt: at, schemaVersion: 2 },
      { from: '2026-12-02', to: '2026-12-02' },
    ),
  );
  expect(strFromU8(files['lecturas_tanques.csv'])).toContain('version_rayas');
  expect(strFromU8(files['merma_sin_explicacion.csv'])).toContain('2026-12-01');
  expect(files['rendimiento_dulces.csv']).toBeDefined();
  expect(files['perdidas_reportadas.csv']).toBeDefined();
});

test('referencia posterior conserva una apertura de dulce inferida y ventas posteriores sin duplicarlas', () => {
  const s = active();
  s.stock = [];
  s.settings[0].v5!.presentations = [
    { id: 'pack', candyId: 'supply:cintas', name: 'Cintas', contents: 520, cost: 1000, active: true },
  ];
  const count: Count = {
    id: crypto.randomUUID(),
    kind: 'audit',
    global: true,
    by: cashier.id,
    at: '2026-12-01T12:00:00Z',
    items: { 'candy_pack:pack': 2 },
    expectedItems: { 'candy_pack:pack': 3, 'supply:cintas': 0 },
    stockEventIds: [],
    notes: '',
  };
  s.counts.push(count);
  const command = cmd('v4', {}, admin);
  reconcileSealedBags({ state: s, actor: admin, command, at }, count);
  s.stock.push(movement('supply:cintas', -10, 'candy_sale', '2026-12-01T13:00:00Z'));
  setInventoryReference({ state: s, actor: admin, command: cmd('v4', {}, admin), at }, count);
  expect(stockBalances(s)['supply:cintas']).toBe(510);
});
