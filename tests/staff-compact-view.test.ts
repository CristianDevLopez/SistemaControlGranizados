import { describe, expect, it } from 'vitest';
import { settledShift } from '../src/domain/closing-archive.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import {
  applyCommand,
  articles,
  closingBaseLimit,
  closingPreview,
  paymentsByMethod,
  shiftCountArticles,
  stockBalances,
  visibleClosingArticles,
  visibleClosingPreview,
} from '../src/domain/engine.ts';
import { operationalHistory } from '../src/domain/operational-history.ts';
import { COLLECTIONS, type Actor, type CommandType, type State } from '../src/domain/types.ts';
import { SupabaseBackend } from '../src/server/backend.ts';
import { counterChanges, counterState } from '../src/server/counter-state.ts';
import { PgBackend } from './support/backend.ts';
import { admin, cashier, cmd, ids, NOW, other, support } from './support/fixture.ts';

// La vista compacta del empleado (dexter_branch_read_staff_compact) debe producir exactamente la
// misma vista que la lectura completa, con un historial de semanas hecho con comandos reales.

const DAY = 86_400_000;
const safeId = '60000000-0000-4000-8000-000000000002';
const cashier2: Actor = {
  ...cashier,
  id: ids.third,
  name: 'Segunda caja',
  username: 'caja2',
  deviceId: ids.remote,
  primary: false,
};
const actors = [cashier, cashier2, support];

interface Options {
  days: number;
  final: 'open' | 'pending';
  baselineDay?: number;
}

/** Historial v4 en memoria: un turno por día con aperturas, ventas, cierres y sus revisiones. */
function history(base: State, options: Options) {
  let s = structuredClone(base);
  s.shifts = [];
  s.settings[0].v4Enabled = true;
  s.locations.push({
    ...s.locations[0],
    id: safeId,
    name: 'Caja fuerte',
    type: 'treasury',
    custodianId: other.id,
    receivesSales: false,
  });
  const start = Date.parse(NOW) - options.days * DAY - 3_600_000; // 10:00 en Bogotá
  s.stock = articles(s).map((article) => ({
    id: crypto.randomUUID(),
    article: article.id,
    quantity: 1000,
    reason: 'initial',
    at: new Date(start - DAY).toISOString(),
    by: admin.id,
    referenceId: ids.shift,
    eventId: crypto.randomUUID(),
  }));
  const at = (day: number, minutes: number) => new Date(start + day * DAY + minutes * 60_000).toISOString();
  const shift = (id: string) => s.shifts.find((item) => item.id === id)!;
  const exec = (type: CommandType, payload: Record<string, unknown>, actor: Actor, when: string) => {
    const operating = s.shifts.find((item) => ['open', 'requested', 'provisional'].includes(item.status));
    const command = cmd(type, payload, actor, {
      at: when,
      configVersion: s.settings[0].version,
      shiftId: operating?.id,
    });
    const next = applyCommand(s, command, actor, when);
    expect(next.result.status, `${type}: ${next.result.message}`).toBe('accepted');
    s = next.state;
    return next.result.referenceId!;
  };
  const sale = (actor: Actor, when: string, i: number) => {
    const orderId = exec(
      'create_order',
      {
        lines: [
          { flavorId: i % 2 ? ids.plain : ids.flavor, sizeId: s.sizes[i % 3].id, quantity: 1 + (i % 2) },
        ],
      },
      actor,
      when,
    );
    const method = i % 3 === 2 ? { method: 'transfer', accountId: ids.location } : {};
    exec('pay', { orderId, deliver: true, ...method }, actor, when);
    return orderId;
  };
  const openShift = (actor: Actor, when: string) => {
    const id = exec('request_shift', {}, actor, when);
    exec('authorize_shift', { shiftId: id }, admin, when);
    const balances = stockBalances(s);
    const items = Object.fromEntries(
      shiftCountArticles(s, shift(id), 'opening').map((a) => [a.id, Math.max(0, balances[a.id] ?? 0)]),
    );
    exec(
      'submit_blind_count',
      { kind: 'opening', shiftId: id, cash: shift(id).base, items, attempt: 1 },
      actor,
      when,
    );
    return id;
  };
  const closeShift = (actor: Actor, id: string, when: string, short = 0, confirm = true) => {
    if (!shift(id).v4ClosingStarted) exec('v4', { action: 'start_closing', shiftId: id }, actor, when);
    const balances = stockBalances(s);
    const cash = closingPreview(s, id).expectedCash - short;
    const items = Object.fromEntries(
      visibleClosingArticles(s, shift(id)).map((a) => [a.id, Math.max(0, balances[a.id] ?? 0)]),
    );
    const count = { kind: 'closing', shiftId: id, cash, blind: true, items };
    let countId = exec('submit_blind_count', { ...count, attempt: 1 }, actor, when);
    if (shift(id).blindClosing?.status === 'recount')
      countId = exec(
        'submit_blind_count',
        { ...count, attempt: 2, preview: visibleClosingPreview(s, shift(id)) },
        actor,
        when,
      );
    const totals = paymentsByMethod(s, id);
    const retained = Math.min(cash, closingBaseLimit(s, shift(id)));
    exec(
      'submit_closing',
      {
        shiftId: id,
        countId,
        retained,
        sent: cash - retained,
        locationId: actor.id === admin.id ? safeId : ids.location,
        verified: true,
        cashTotal: totals.cash,
        transferTotal: totals.transfer,
      },
      actor,
      when,
    );
    const transferId = shift(id).closingFlow?.versions.at(-1)?.transferId;
    if (transferId && confirm)
      exec('confirm_transfer', { transferId, receivedAmount: cash - retained }, admin, when);
  };
  const review = (id: string, when: string, proposer = admin, approver = other) => {
    if (shift(id).closingReview?.status === 'approved') return;
    exec(
      'v4',
      { action: 'closing_proposal', shiftId: id, notes: 'Revisado', corrections: [] },
      proposer,
      when,
    );
    const proposal = shift(id).v4Reviews?.at(-1);
    if (proposal?.status === 'pending')
      exec(
        'v4',
        { action: 'closing_resolve', shiftId: id, proposalId: proposal.id, approve: true, notes: 'Confirmo' },
        approver,
        when,
      );
  };
  const marks: Record<string, string> = {};
  for (let d = 0; d < options.days; d++) {
    const actor = Math.floor(d / 7) % 2 ? cashier2 : cashier;
    const night = d === 9;
    // El turno de la noche abre a las 20:00 y vende antes y después de la medianoche.
    const id = openShift(actor, night ? at(d, 600) : at(d, 0));
    const orders = Array.from({ length: 3 + (d % 4) }, (_, i) =>
      sale(actor, night ? at(d, 780 + i * 40) : at(d, 30 + i * 70), d + i),
    );
    if (night) marks.night = id;
    if (d === 3) {
      const request = exec(
        'request_void',
        {
          voidReason: 'Otro',
          orderId: orders[0],
          notes: 'Sabor equivocado',
          evidenceId: ids.photo,
        },
        admin,
        at(d, 300),
      );
      exec('resolve_request', { requestId: request, approve: true }, other, at(d, 301));
      marks.voided = orders[0];
    }
    if (d === 5) {
      const request = exec(
        'request_void',
        {
          voidReason: 'Otro',
          orderId: orders[1],
          notes: 'Cambio de tamaño',
          evidenceId: ids.photo,
        },
        actor,
        at(d, 300),
      );
      exec('resolve_request', { requestId: request, approve: true }, admin, at(d, 301));
    }
    if (d === 8) {
      const expense = exec(
        'expense',
        { shiftId: id, source: 'cash', amount: 3000, category: 'Aseo', supplier: 'Tienda', notes: 'Hielo' },
        actor,
        at(d, 400),
      );
      if (s.expenses.find((item) => item.id === expense)?.status === 'pending')
        exec('approve_expense', { expenseId: expense, approve: true }, admin, at(d, 401));
      const transfer = exec(
        'request_transfer',
        { shiftId: id, to: ids.location, amount: 4000, notes: 'Consignación' },
        actor,
        at(d, 402),
      );
      exec('execute_transfer', { transferId: transfer, evidenceId: ids.photo }, actor, at(d, 403));
    }
    let change: string | undefined;
    if (d === 13 || d === 17) {
      // El día 13 el admin corrige el medio al revisar el cierre; el del 17 queda pendiente.
      const paid = s.payments.find((item) => item.shiftId === id && item.method === 'transfer')!;
      change = exec(
        'request_payment_change',
        { orderId: paid.orderId, notes: 'Fue en efectivo.' },
        actor,
        at(d, 500),
      );
      marks[d === 13 ? 'corrected' : 'pendingChange'] = paid.orderId;
    }
    const close = night ? at(d, 930) : at(d, 600);
    if (d === 19) {
      exec(
        'v4',
        { action: 'absent_closing', shiftId: id, countedBy: 'Cajero de apoyo', notes: 'No volvió' },
        admin,
        at(d, 590),
      );
      closeShift(admin, id, close, 0, false);
      review(id, at(d, 700), other, admin);
      marks.absent = id;
    } else if (d === 12 || d === 13) {
      closeShift(actor, id, close, d === 12 ? 2000 : 1000);
      if (d === 13 && shift(id).closingReview?.status !== 'approved')
        exec(
          'review_shift',
          { shiftId: id, action: 'correct_payment', requestId: change, method: 'cash', notes: 'Verificado' },
          admin,
          at(d, 690),
        );
      review(id, at(d, 700));
    } else closeShift(actor, id, close);
    if (d === options.baselineDay) {
      // Misma forma que setInventoryReference: el conteo aprobado pasa a ser la referencia.
      const count = s.counts.find(
        (item) => item.id === (shift(id).closingReview?.countId ?? shift(id).closingCountId),
      )!;
      const countId = crypto.randomUUID();
      s.counts.push({
        ...structuredClone(count),
        id: countId,
        kind: 'audit',
        by: admin.id,
        revisesId: count.id,
        receivedAt: at(d, 800),
        notes: 'Referencia aprobada del arqueo global',
      });
      s.settings[0].rehearsalBaseline = { countId, at: count.cutoffAt ?? count.at, by: admin.id };
    }
    if (d === 15) marks.posterior = id;
    if (d === 16) {
      // Corrección posterior del cierre del turno anterior, ya aprobado.
      exec(
        'v4',
        {
          action: 'closing_postreview',
          shiftId: marks.posterior,
          findings: { ['cup:' + s.sizes[0].id]: -2 },
          notes: 'Faltaron dos vasos',
          evidenceNotes: 'Cámaras',
          adjustToday: false,
        },
        admin,
        at(d, 650),
      );
      exec(
        'v4',
        {
          action: 'closing_resolve',
          shiftId: marks.posterior,
          proposalId: shift(marks.posterior).v4Reviews!.at(-1)!.id,
          approve: true,
          notes: 'Verificado',
        },
        other,
        at(d, 651),
      );
    }
  }
  const d = options.days;
  if (options.final === 'pending') {
    // Último turno cerrado con faltante, pendiente de revisión, y ningún turno abierto.
    marks.pending = openShift(cashier2, at(d, 0));
    sale(cashier2, at(d, 10), 1);
    sale(cashier2, at(d, 20), 2);
    closeShift(cashier2, marks.pending, at(d, 40), 3000, false);
  } else {
    marks.open = openShift(cashier, at(d, 0));
    const orders = [sale(cashier, at(d, 10), 1), sale(cashier, at(d, 20), 2), sale(cashier, at(d, 30), 3)];
    exec('request_payment_change', { orderId: orders[2], notes: 'Fue en efectivo.' }, cashier, at(d, 40));
    exec('open_package', { quantities: { [s.sizes[0].id]: 1 } }, cashier, at(d, 50));
  }
  return { state: () => s, exec, sale, openShift, closeShift, marks };
}

/** Escribe filas tal como quedan en Supabase, en el mismo orden y con la revisión indicada. */
async function write(db: PgBackend, branch: string, changes: Partial<State>, revision = 0) {
  for (const collection of ['shifts', ...COLLECTIONS.filter((item) => item !== 'shifts')] as const) {
    const rows = changes[collection] ?? [];
    if (!rows.length) continue;
    await db.db.query(
      `insert into public.${collection}(id, branch_id, data, revision, updated_at)
       select (row->>'id')::uuid, $1, row, $3, clock_timestamp() + n * interval '1 microsecond'
       from jsonb_array_elements($2::jsonb) with ordinality item(row, n)
       on conflict (id) do update set data = excluded.data, revision = excluded.revision,
         updated_at = excluded.updated_at
       where ${collection}.data is distinct from excluded.data`,
      [branch, JSON.stringify(rows), revision],
    );
  }
  if (revision)
    await db.db.query('update private.branch_runtime set revision=$2 where branch_id=$1', [branch, revision]);
}

async function seeded(options: Options, mutate?: (state: State, marks: Record<string, string>) => void) {
  const db = await PgBackend.create();
  const branch = (await db.platform(admin.id, 'access')).legacyBranchId as string;
  const built = history((await db.forBranch(branch).load()).state, options);
  mutate?.(built.state(), built.marks);
  await db.db.exec('delete from public.shifts');
  await write(db, branch, built.state());
  return { db, branch, ...built };
}

async function compact(db: PgBackend, branch: string, bootstrap: boolean) {
  const result = await db.db.query<{ v: { revision: number; state: State } }>(
    'select public.dexter_branch_read_staff_compact($1,$2) v',
    [branch, bootstrap],
  );
  return result.rows[0].v;
}

/** Compara la vista de cada empleado con la lectura completa, en arranque y en sincronización. */
async function expectSameViews(db: PgBackend, branch: string) {
  const full = (await db.forBranch(branch).load()).state;
  for (const bootstrap of [false, true]) {
    const bounded = counterState((await compact(db, branch, bootstrap)).state);
    const project = (state: State, actor: Actor) =>
      employeeView(bootstrap ? operationalHistory(state, [], []) : state, actor, NOW);
    for (const actor of actors) expect(project(bounded, actor), actor.name).toEqual(project(full, actor));
  }
  return full;
}

/** «Mis turnos» muestra el total de cada turno liquidado: debe seguir siendo el de paymentsByMethod. */
function expectSettledTotals(bounded: State, full: State, actor: Actor) {
  const view = employeeView(bounded, actor, NOW);
  const settled = full.shifts.filter((shift) => shift.cashierId === actor.id && settledShift(shift));
  expect(settled.length).toBeGreaterThan(0);
  for (const shift of settled) {
    const totals = paymentsByMethod(full, shift.id);
    expect(view.ownTurnSummary?.find((item) => item.shiftId === shift.id)?.payments).toEqual([
      { name: 'Efectivo', amount: totals.cash },
      { name: 'Transferencias', amount: totals.transfer },
    ]);
  }
}

/** Ordena por id (o shiftId) las listas de registros: su posición depende del caché, no de los datos. */
function byId(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(byId);
    const key = (item: unknown) => {
      const row = item as { id?: unknown; shiftId?: unknown } | null;
      return typeof row?.id === 'string'
        ? row.id
        : typeof row?.shiftId === 'string'
          ? row.shiftId
          : undefined;
    };
    return items.every((item) => key(item) !== undefined)
      ? items.sort((a, b) => key(a)!.localeCompare(key(b)!))
      : items;
  }
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, byId(item)]));
  return value;
}

describe('vista compacta del empleado', () => {
  it('cinco semanas de historial producen la misma vista y la lectura no trae el historial liquidado', async () => {
    const { db, branch, marks } = await seeded({ days: 35, final: 'open' });
    try {
      const full = await expectSameViews(db, branch);
      // El historial cubre los casos que importan.
      const night = full.shifts.find((item) => item.id === marks.night)!;
      const bogotaDay = (at: string) => new Date(Date.parse(at) - 5 * 3_600_000).toISOString().slice(0, 10);
      expect(
        full.orders.some((o) => o.shiftId === night.id && bogotaDay(o.paidAt!) > night.businessDate!),
      ).toBe(true);
      expect(full.orders.find((o) => o.id === marks.voided)?.status).toBe('voided');
      expect(full.payments.some((p) => p.reversesId)).toBe(true);
      expect(full.shifts.find((item) => item.id === marks.absent)?.absentClosing).toBeTruthy();
      expect(full.shifts.find((item) => item.id === marks.posterior)?.v4Reviews?.at(-1)).toMatchObject({
        posterior: true,
        status: 'approved',
      });
      expect(
        full.requests.some((r) => r.type === 'payment_change' && r.referenceId === marks.pendingChange),
      ).toBe(true);

      const { state } = await compact(db, branch, false);
      const history = state.staffHistory!;
      const settled = full.shifts.filter(settledShift).map((item) => item.id);
      expect(Object.keys(history.shiftPayments).sort()).toEqual(settled.sort());
      // Viajan los pedidos del turno abierto y los citados por cambios de medio de pago.
      expect(state.orders.map((o) => o.id).sort()).toEqual(
        full.orders
          .filter((o) => o.shiftId === marks.open || [marks.corrected, marks.pendingChange].includes(o.id))
          .map((o) => o.id)
          .sort(),
      );
      expect(
        state.payments.every((p) => p.shiftId === marks.open || state.orders.some((o) => o.id === p.orderId)),
      ).toBe(true);
      expect(state.stock).toHaveLength(0);
      expect(Object.keys(history.cups).length).toBeGreaterThan(0);
      expect(history.saleCups.map((item) => item.day)).toContain(night.businessDate);

      expectSettledTotals(counterState(state), full, cashier);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('sin turno abierto, con el último cierre pendiente de revisión, conserva la misma vista', async () => {
    const { db, branch, marks } = await seeded({ days: 21, final: 'pending' });
    try {
      const full = await expectSameViews(db, branch);
      expect(full.shifts.find((item) => item.id === marks.pending)?.closingReview?.status).toBe('pending');
      const { state } = await compact(db, branch, false);
      expect(state.orders.filter((o) => o.shiftId === marks.pending)).toHaveLength(2);
      expect(state.staffHistory!.shiftPayments[marks.pending]).toBeUndefined();
      for (const actor of [cashier, cashier2]) expectSettledTotals(counterState(state), full, actor);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('«Mis pagos» sale igual con la vista compacta: viajan las 8 semanas pagadas más recientes', async () => {
    const monday = (weeks: number) => new Date(Date.parse('2026-11-30T12:00:00Z') - weeks * 7 * DAY);
    const date = (at: Date) => at.toISOString().slice(0, 10);
    const pay = (personId: string, weeks: number, amount: number, status = 'approved' as const) => {
      const from = monday(weeks),
        to = new Date(from.getTime() + 6 * DAY),
        paid = new Date(to.getTime() + DAY);
      return {
        id: crypto.randomUUID(),
        by: other.id,
        at: paid.toISOString(),
        businessDate: date(paid),
        category: 'Nómina',
        amount,
        source: 'treasury' as const,
        locationId: safeId,
        status,
        supplier: '',
        notes: '',
        payroll: {
          liquidationId: crypto.randomUUID(),
          personId,
          from: date(from),
          to: date(to),
          days: [{ date: date(from), worked: true, amount, defaultAmount: amount, note: '' }],
        },
      };
    };
    const { db, branch } = await seeded({ days: 21, final: 'open' }, (state) => {
      for (let weeks = 0; weeks < 10; weeks++)
        state.expenses.push(pay(cashier.id, weeks, 60000 + weeks * 1000));
      // Un pago anulado no cuenta ni ocupa lugar; otra persona tiene su propia cuenta de semanas.
      state.expenses.push({ ...pay(cashier.id, 0, 99000), status: 'voided' } as never);
      for (let weeks = 0; weeks < 3; weeks++) state.expenses.push(pay(cashier2.id, weeks, 30000));
    });
    try {
      await expectSameViews(db, branch);
      const bounded = counterState((await compact(db, branch, true)).state);
      const sent = bounded.expenses.filter((item) => item.payroll);
      expect(sent.filter((item) => item.payroll!.personId === cashier.id)).toHaveLength(8);
      expect(sent.filter((item) => item.payroll!.personId === cashier2.id)).toHaveLength(3);
      expect(sent.every((item) => item.status === 'approved')).toBe(true);
      const own = employeeView(bounded, cashier, NOW).ownPayrollSchedule!;
      expect(own.payments?.map((item) => item.total)).toEqual([60000, 61000, 62000, 63000, 64000, 65000]);
      expect(employeeView(bounded, cashier2, NOW).ownPayrollSchedule!.payments).toHaveLength(3);
      expect(employeeView(bounded, support, NOW).ownPayrollSchedule!.payments).toEqual([]);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('con referencia de inventario y datos fuera de formato, lo dudoso viaja completo', async () => {
    let edits: Record<string, string> = {};
    const { db, branch } = await seeded({ days: 21, final: 'open', baselineDay: 6 }, (state, marks) => {
      const settled = state.shifts.filter((item) => item.status === 'closed' && item.id !== marks.posterior);
      const saleOf = (shiftId: string) =>
        state.orders.find((o) => o.shiftId === shiftId && o.status === 'paid')!;
      const open = state.orders.filter((o) => o.shiftId === marks.open);
      // Un ticket del turno abierto hereda el pago de una venta liquidada.
      open[0].paymentTransferFromId = saleOf(settled[10].id).id;
      // Importe en texto: ese turno no se suma en SQL.
      state.payments.find((p) => p.shiftId === settled[11].id)!.amount = '14000' as never;
      // Hora de cobro sin zona: la venta viaja completa.
      saleOf(settled[12].id).paidAt = '2026-10-10 11:00:00';
      // Receta sin vasos: se usan los del tamaño.
      delete saleOf(settled[13].id).lines[0].recipe;
      // Un pago del turno abierto reversa uno liquidado.
      const reversed = state.payments.find((p) => p.shiftId === settled[14].id)!;
      state.payments.push({
        ...reversed,
        id: crypto.randomUUID(),
        eventId: crypto.randomUUID(),
        shiftId: marks.open,
        amount: -reversed.amount,
        reversesId: reversed.id,
      });
      // Transferencia sin cuenta y cierre archivado.
      const noAccount = state.payments.find((p) => p.shiftId === settled[15].id && p.method === 'transfer');
      if (noAccount) delete noAccount.accountId;
      settled[16].closingArchive = { at: NOW, by: admin.id, notes: 'Archivado' } as never;
      // Movimiento de vasos con cantidad fraccionaria y otro sin hora válida.
      const cup = state.stock.find((m) => m.article.startsWith('cup:') && m.reason !== 'initial')!;
      state.stock.push({ ...cup, id: crypto.randomUUID(), eventId: crypto.randomUUID(), quantity: 0.5 });
      state.stock.push({ ...cup, id: crypto.randomUUID(), eventId: crypto.randomUUID(), at: 'ayer' });
      // Paquete sin turno abierto después de la apertura y alerta de líquido.
      const opening = state.packages[0];
      state.packages.push({ ...opening, id: crypto.randomUUID(), shiftId: undefined as never });
      // Revisiones de sincronización propias, una resuelta y otra pendiente, y una sin tipo.
      for (const status of ['approved', 'pending'])
        state.requests.push({
          id: crypto.randomUUID(),
          type: 'sync',
          by: cashier.id,
          at: NOW,
          status,
          notes: 'Venta sin conexión',
          referenceId: crypto.randomUUID(),
        } as never);
      state.requests.push({
        id: crypto.randomUUID(),
        by: cashier.id,
        at: NOW,
        status: 'approved',
        notes: 'Sin tipo',
      } as never);
      state.requests.push({
        id: crypto.randomUUID(),
        type: 'difference',
        by: 'system',
        at: NOW,
        status: 'pending',
        notes: 'Alerta',
        referenceId: state.counts[0].id,
        liquidAlert: { flavorId: ids.flavor, kind: 'early_bag', cycleId: 'c', estimatedOunces: 3 },
      } as never);
      // Envíos: recibido con una recepción vieja y otra posterior al último cierre, uno en camino
      // y uno anulado con recepción reciente (merchandiseArrivals la descarta por el envío).
      const lastClose = state.shifts
        .map((item) => item.closedAt ?? '')
        .sort()
        .at(-1)!;
      const glass = 'cup:' + state.sizes[0].id;
      const shipment = (status: string) => ({
        id: crypto.randomUUID(),
        by: admin.id,
        from: 'Medellín',
        supplier: 'Vasos',
        items: [{ article: glass, quantity: 50, unitCost: 100 }],
        at: '2026-10-01T15:00:00.000Z',
        status,
        notes: '',
      });
      const receipt = (shipmentId: string, at: string) => ({
        id: crypto.randomUUID(),
        shipmentId,
        by: admin.id,
        deviceId: ids.ownerDevice,
        at,
        items: { [glass]: 50 },
        damaged: { [glass]: 2 },
        evidenceId: '',
        notes: '',
      });
      const shipments = [shipment('received'), shipment('in_transit'), shipment('voided')];
      const later = new Date(Date.parse(lastClose) + 60_000).toISOString();
      const receipts = [
        receipt(shipments[0].id, '2026-10-02T15:00:00.000Z'),
        receipt(shipments[0].id, later),
        receipt(shipments[1].id, '2026-10-02T16:00:00.000Z'),
        receipt(shipments[2].id, later),
      ];
      state.shipments.push(...(shipments as never[]));
      state.receipts.push(...(receipts as never[]));
      edits = { transferred: open[0].id, reversed: reversed.id, old: receipts[0].id };
    });
    try {
      await expectSameViews(db, branch);
      const { state } = await compact(db, branch, false);
      expect(state.settings[0].rehearsalBaseline).toBeTruthy();
      expect(state.orders.some((o) => o.id === edits.transferred)).toBe(true);
      expect(state.payments.some((p) => p.reversesId === edits.reversed)).toBe(true);
      expect(state.stock.some((m) => m.quantity === 0.5)).toBe(true);
      expect(state.requests.some((r) => r.liquidAlert)).toBe(false);
      expect(state.requests.filter((r) => r.type === 'sync').every((r) => r.notes === undefined)).toBe(true);
      expect(state.receipts).toHaveLength(3);
      expect(state.receipts.some((r) => r.id === edits.old)).toBe(false);
      const view = employeeView(counterState(state), cashier2, NOW);
      expect(view.merchandiseArrivals).toHaveLength(1);
      expect(view.shipments).toHaveLength(1);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('las solicitudes retiradas y las que el cajero aún puede retirar conservan la misma vista', async () => {
    const { db, branch } = await seeded({ days: 7, final: 'open' }, (state, marks) => {
      const open = state.shifts.find((item) => item.id === marks.open)!;
      let minute = 60;
      const exec = (type: CommandType, payload: Record<string, unknown>) => {
        const when = new Date(Date.parse(open.openedAt!) + minute++ * 60_000).toISOString();
        const applied = applyCommand(
          state,
          cmd(type, payload, cashier, { at: when, configVersion: state.settings[0].version }),
          cashier,
          when,
        );
        expect(applied.result.status, applied.result.message).toBe('accepted');
        Object.assign(state, applied.state);
        return applied.result.referenceId!;
      };
      const sales = state.orders.filter((o) => o.shiftId === marks.open && o.status === 'paid');
      // Pendientes que el cajero aún puede retirar: una anulación de venta y una de apertura.
      exec('request_void', {
        orderId: sales[0].id,
        voidReason: 'Se registró dos veces',
        evidenceId: ids.photo,
      });
      const opening = state.packages.filter((item) => item.shiftId === marks.open).at(-1)!;
      exec('v4', {
        action: 'request_opening_void',
        kind: 'package',
        openingId: opening.id,
        reason: 'Otro',
        notes: 'Prueba',
      });
      // Retiradas: un daño, una anulación de venta y el cambio de medio de pago.
      const damage = exec('report_damage', {
        loss: {
          kind: 'cups',
          sizeId: state.sizes[0].id,
          quantity: 1,
          reasonType: 'Derrame',
          from: open.openedAt,
          until: new Date(Date.parse(open.openedAt!) + 60 * 60_000).toISOString(),
          notes: 'Se cayó',
          evidenceId: ids.photo,
        },
      });
      exec('withdraw_request', { requestId: damage });
      const voided = exec('request_void', {
        orderId: sales[1].id,
        voidReason: 'Error en el pedido',
        evidenceId: ids.photo,
      });
      exec('withdraw_request', { requestId: voided });
      const change = state.requests.find((r) => r.type === 'payment_change' && r.status === 'pending')!;
      exec('withdraw_request', { requestId: change.id });
    });
    try {
      const full = await expectSameViews(db, branch);
      const { state } = await compact(db, branch, false);
      const view = employeeView(counterState(state), cashier, NOW);
      const own = [...(view.ownRequests ?? []), ...(view.ownPaymentChanges ?? [])];
      expect(own.filter((item) => item.withdrawnAt).length).toBe(3);
      expect(own.filter((item) => item.withdrawable).length).toBe(2);
      expect(full.requests.filter((r) => r.withdrawnAt).length).toBe(3);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('el caché aplica deltas del turno abierto y vuelve a leer si tocan un turno liquidado', async () => {
    const seed = await seeded({ days: 14, final: 'open' });
    const { db, branch, exec, sale, openShift, closeShift, marks } = seed;
    try {
      await write(db, branch, {}, 10);
      const calls: string[] = [];
      let beforeDelta: (() => Promise<void>) | undefined;
      // legacy: base de datos sin la función nueva, como el caché de hoy con la vista anterior.
      const client = (legacy: boolean) => ({
        async rpc(name: string, args: Record<string, unknown>) {
          if (legacy && name === 'dexter_branch_read_staff_compact')
            return { data: null, error: { code: 'PGRST202' } };
          if (!legacy) calls.push(name);
          if (name === 'dexter_branch_read_delta' && beforeDelta) {
            const run = beforeDelta;
            beforeDelta = undefined;
            await run();
          }
          const keys = Object.keys(args);
          try {
            const result = await db.db.query<{ value: unknown }>(
              `select public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(',')}) as value`,
              keys.map((key) => args[key]),
            );
            return { data: result.rows[0].value, error: null };
          } catch (error) {
            return { data: null, error: { code: (error as { code?: string }).code, message: String(error) } };
          }
        },
      });
      const backend = (legacy: boolean) => {
        const rpc = client(legacy);
        return new SupabaseBackend(rpc as never, (() => rpc) as never, branch);
      };
      const store = backend(false);
      const legacy = backend(true);
      const reads = () => calls.filter((name) => name === 'dexter_branch_read_staff_compact').length;
      type Loaded = { state: State; revision: number };
      // Cada paso se compara con la lectura completa y con el caché de hoy (vista anterior). Un
      // delta deja las filas en su posición y una lectura completa las ordena por fecha; la
      // pantalla ordena y busca por id, así que se comparan las listas ordenadas por id.
      const expectSame = async (loaded: Loaded, old: Loaded) => {
        const full = await db.forBranch(branch).load();
        expect(loaded.revision).toBe(full.revision);
        expect(old.revision).toBe(full.revision);
        for (const actor of actors) {
          const view = byId(employeeView(loaded.state, actor, NOW));
          expect(view, actor.name).toEqual(byId(employeeView(full.state, actor, NOW)));
          expect(view, actor.name).toEqual(byId(employeeView(old.state, actor, NOW)));
        }
      };
      const sync = async (since: number) =>
        expectSame(await store.loadSync(since, true), await legacy.loadSync(since, true));
      const commit = async (revision: number, change: () => void) => {
        const before = structuredClone(seed.state());
        change();
        await write(db, branch, counterChanges(before, seed.state()), revision);
      };
      await expectSame(await store.loadStaffSnapshot(), await legacy.loadStaffSnapshot());
      expect(reads()).toBe(1);
      // Una venta del turno abierto llega como delta.
      await commit(11, () => sale(cashier, new Date(Date.parse(NOW) - 300_000).toISOString(), 4));
      await sync(10);
      expect(reads()).toBe(1);
      // La corrección posterior de un turno liquidado obliga a releer la vista compacta.
      const target = seed
        .state()
        .shifts.find((item) => item.status === 'closed' && item.id !== marks.posterior)!;
      await commit(12, () => {
        exec(
          'v4',
          {
            action: 'closing_postreview',
            shiftId: target.id,
            findings: { ['cup:' + seed.state().sizes[1].id]: -1 },
            notes: 'Faltó un vaso',
            evidenceNotes: 'Cámaras',
            adjustToday: true,
          },
          admin,
          NOW,
        );
        const proposal = seed
          .state()
          .shifts.find((item) => item.id === target.id)!
          .v4Reviews!.at(-1)!;
        exec(
          'v4',
          {
            action: 'closing_resolve',
            shiftId: target.id,
            proposalId: proposal.id,
            approve: true,
            notes: 'Ok',
          },
          other,
          NOW,
        );
      });
      await sync(11);
      expect(reads()).toBe(2);
      // Un equipo atrasado pide desde antes y otra venta entra mientras tanto: no se suman dos veces.
      beforeDelta = () => commit(13, () => sale(cashier, NOW, 5));
      const late = await store.loadSync(10, true);
      expect(late.revision).toBe(13);
      await expectSame(late, await legacy.loadSync(10, true));
      expect(reads()).toBe(2);
      // Cerrar el turno abierto llega como delta; abrir otro cambia qué viaja y obliga a releer.
      await commit(14, () => closeShift(cashier, marks.open, NOW));
      await sync(13);
      expect(reads()).toBe(2);
      await commit(15, () => openShift(cashier2, NOW));
      await sync(14);
      expect(reads()).toBe(3);
    } finally {
      await db.db.close();
    }
  }, 120_000);

  it('la función nueva conserva los permisos de las lecturas del servidor', async () => {
    const db = await PgBackend.create();
    try {
      for (const name of [
        'public.dexter_branch_read_staff_compact(uuid,boolean)',
        'private.json_integer(jsonb)',
        'private.json_instant(text)',
        'private.json_truthy(jsonb)',
      ]) {
        const result = await db.db.query(
          `select has_function_privilege('anon',$1,'EXECUTE') as anon,
          has_function_privilege('authenticated',$1,'EXECUTE') as authenticated,
          has_function_privilege('service_role',$1,'EXECUTE') as service,
          (select prosecdef from pg_proc where oid=$1::regprocedure) as definer`,
          [name],
        );
        expect(result.rows[0], name).toEqual({
          anon: false,
          authenticated: false,
          service: true,
          definer: false,
        });
      }
    } finally {
      await db.db.close();
    }
  }, 60_000);
});
