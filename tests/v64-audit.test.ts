import { expect, it } from 'vitest';
import { applyCommand, redactState, stockBalances } from '../src/domain/engine.ts';
import { defaultAuditArticles } from '../src/domain/operational-audit.ts';
import type { Actor, AuditMoment, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, NOW, order, other, run, support } from './support/fixture.ts';

const later = '2026-10-23T16:05:00.000Z';
const elapsed = '2026-10-23T16:06:00.000Z';

function plan(state: State, when: AuditMoment, extra = {}) {
  return run(
    state,
    'start_audit',
    {
      when,
      scope: 'custom',
      shiftId: ids.shift,
      cash: false,
      items: ['coronita'],
      ...extra,
    },
    admin,
  ).state;
}

function form(state: State, extra = {}) {
  const audit = state.settings[0].auditRequest!;
  return {
    action: 'submit_audit',
    auditId: audit.id,
    shiftId: audit.shiftId,
    attempt: audit.attempts?.length ? 2 : 1,
    items: { coronita: 2 },
    ...extra,
  };
}

function count(state: State, actor: Actor, extra = {}) {
  return run(state, 'v4', form(state, extra), actor).state;
}

function movement(state: State, quantity: number, at = NOW) {
  state.stock.push({
    id: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    article: 'coronita',
    quantity,
    at,
    reason: 'receipt',
    referenceId: ids.shift,
    by: admin.id,
  });
}

it('compara sin turno contra el último cierre más movimientos y conserva el corte y la cola de referencia', () => {
  const state = fixture();
  const previous = '2026-10-23T15:00:00.000Z';
  const ref = crypto.randomUUID();
  Object.assign(state.shifts[0], {
    status: 'closed',
    closedAt: previous,
    closingCountId: ref,
    retained: 12000,
  });
  state.counts.push({
    id: ref,
    by: cashier.id,
    shiftId: ids.shift,
    kind: 'closing',
    at: previous,
    items: { coronita: 7 },
    cash: 12000,
    notes: '',
  });
  state.settings[0].lastCountId = ref;
  movement(state, 3);
  const started = plan(state, 'without_shift', { cash: true });
  expect(started.settings[0].auditRequest).toMatchObject({
    cutoffAt: NOW,
    referenceCountId: ref,
    expectedCash: 12000,
    expectedItems: { coronita: 10 },
  });
  expect(() => count(started, cashier, { cash: 12000 })).toThrow(/responsable|turno/i);
  expect(() => run(started, 'request_shift', {}, admin)).toThrow(/Completa el arqueo/);
  movement(started, 5, later);
  const finished = count(started, admin, { cash: 12000, items: { coronita: 10 } });
  const counted = finished.counts.at(-1)!;
  expect(counted.shiftId).toBeUndefined();
  expect(counted).toMatchObject({
    auditMoment: 'without_shift',
    auditReferenceCountId: ref,
    auditScope: 'custom',
    differences: { coronita: 0 },
  });
  const request = finished.requests.at(-1)!;
  expect(() =>
    run(finished, 'resolve_request', { requestId: request.id, approve: true, notes: 'Verificado' }, admin),
  ).toThrow(/distinto/);
  const result = run(
    finished,
    'resolve_request',
    { requestId: request.id, approve: true, notes: 'Verificado' },
    other,
  );
  expect(result.state.requests.at(-1)).toMatchObject({ status: 'approved', reviewedBy: other.id });
  expect(result.state.counts.at(-1)).toEqual(counted);
  expect(stockBalances(result.state).coronita).toBe(15);
});

it('conserva ventas anteriores, pausa las nuevas, permite contar a caja y acepta el reintento una sola vez', () => {
  const initial = fixture();
  const created = order(initial);
  const paid = run(created.state, 'pay', { orderId: created.order.id, method: 'cash' }).state;
  const started = plan(paid, 'in_shift', { scope: 'default' });
  const audit = started.settings[0].auditRequest!;
  expect(audit.expectedCash).toBeGreaterThan(20000);
  expect(audit.items).toEqual(defaultAuditArticles(paid).map((item) => item.id));
  expect(audit.items).toContain('nevera');
  expect(() => order(started)).toThrow(/arqueo/);
  expect(() => count(started, support)).toThrow(/permiso|responsable/);
  expect(() => count(started, { ...cashier, online: false })).toThrow(/Conéctate/);
  expect(redactState(started, cashier).settings[0].auditRequest).not.toHaveProperty('expectedItems');
  expect(redactState(started, cashier).settings[0].auditRequest).not.toHaveProperty('expectedCash');
  const values = form(started, {
    items: Object.fromEntries(audit.items.map((key) => [key, 0])),
    cash: 20000,
  });
  const event = cmd('v4', values, cashier);
  const first = applyCommand(started, event, cashier, later);
  const retry = applyCommand(first.state, event, cashier, elapsed);
  expect(retry.state.counts).toEqual(first.state.counts);
  expect(retry.state.requests).toEqual(first.state.requests);
  expect(first.state.payments).toEqual(paid.payments);
  expect(first.state.counts.at(-1)).toMatchObject({ cutoffAt: NOW, requestedBy: admin.id, by: cashier.id });
  expect(order(first.state).order.status).toBe('open');
  expect(count(started, other, values).counts.at(-1)?.by).toBe(other.id);
  expect(() =>
    run(
      first.state,
      'resolve_request',
      {
        requestId: first.state.requests.at(-1)!.id,
        approve: true,
        notes: 'Aprobación',
      },
      admin,
    ),
  ).toThrow(/distinto/);
});

it('edita o quita con la programación vigente y activa la sorpresa de hoy solo en la caja disponible', () => {
  for (const actor of [cashier, support, { ...admin, online: false }])
    expect(() =>
      run(fixture(), 'start_audit', { when: 'surprise', scope: 'default', scheduledAt: later }, actor),
    ).toThrow(/administrador|permiso/);
  expect(() => plan(fixture(), 'surprise', { scheduledAt: '2026-10-24T17:00:00.000Z' })).toThrow(/hoy/);
  const scheduled = plan(fixture(), 'surprise', { scheduledAt: later });
  const original = scheduled.settings[0].scheduledSurpriseAudit!;
  const replaced = plan(scheduled, 'surprise', { expectedScheduleId: original.id, scheduledAt: elapsed });
  const next = replaced.settings[0].scheduledSurpriseAudit!;
  expect(() =>
    run(replaced, 'start_audit', { when: 'surprise', expectedScheduleId: original.id, cancel: true }, admin),
  ).toThrow(/cambió/);
  expect(
    run(replaced, 'start_audit', { when: 'surprise', expectedScheduleId: next.id, cancel: true }, admin).state
      .settings[0].scheduledSurpriseAudit,
  ).toBeUndefined();
  expect(redactState(scheduled, cashier).settings[0].scheduledSurpriseAudit?.selection.items).toEqual([]);
  const activate = (actor: Actor, at: string) =>
    applyCommand(
      scheduled,
      cmd('start_audit', { activateScheduled: true, scheduleId: original.id }, actor, { at }),
      actor,
      at,
    );
  expect(() => activate(cashier, NOW)).toThrow(/aún/);
  expect(() => activate(support, later)).toThrow(/permiso|Solo la caja/);
  expect(() => activate(cashier, '2026-10-24T17:00:00.000Z')).toThrow(/venció/);
  const active = activate(cashier, later).state;
  expect(active.settings[0].auditRequest).toMatchObject({
    moment: 'surprise',
    cutoffAt: later,
    scheduleId: original.id,
    bookedAt: NOW,
    items: ['coronita'],
  });
  expect(() => count(active, other)).toThrow(/responsable/);
  expect(count(active, cashier).settings[0].auditId).toBeUndefined();
});

it('pide el alcance programado al iniciar el cierre y mantiene ventas en pausa tras contarlo', () => {
  const initial = fixture();
  initial.settings[0].v4Enabled = true;
  const scheduled = plan(initial, 'next_closing');
  expect(order(scheduled).order.status).toBe('open');
  expect(() => run(scheduled, 'v4', { action: 'start_closing', shiftId: ids.shift }, other)).toThrow(
    /encargado|cajero/,
  );
  const closing = run(scheduled, 'v4', { action: 'start_closing', shiftId: ids.shift }, cashier).state;
  expect(closing.settings[0].nextClosingAudit).toBeUndefined();
  expect(closing.settings[0].auditRequest).toMatchObject({ moment: 'next_closing', items: ['coronita'] });
  expect(() => run(closing, 'submit_blind_count', { shiftId: ids.shift, kind: 'closing' }, cashier)).toThrow(
    /Completa el arqueo/,
  );
  const counted = count(closing, cashier);
  expect(counted.counts.at(-1)).toMatchObject({ auditMoment: 'next_closing', items: { coronita: 2 } });
  expect(counted.shifts[0].v4ClosingStarted).toBe(true);
  expect(() => order(counted)).toThrow(/ventas están en pausa/);
});

it('consume la próxima apertura en la autorización, exige recuento a ciegas y conserva ambos intentos', () => {
  const initial = fixture();
  initial.shifts = [];
  const scheduled = plan(initial, 'next_opening');
  const shift = run(scheduled, 'request_shift', {}, cashier);
  const active = run(
    shift.state,
    'authorize_shift',
    { shiftId: shift.result.referenceId, base: 20000 },
    other,
  ).state;
  expect(active.settings[0].nextOpeningAudit).toBeUndefined();
  expect(active.settings[0].auditRequest).toMatchObject({ moment: 'next_opening', items: ['coronita'] });
  expect(() => count(active, other)).toThrow(/responsable/);
  const first = count(active, cashier);
  expect(first.requests).toHaveLength(0);
  expect(first.settings[0].auditRequest?.attempts).toEqual([first.counts[0].id]);
  expect(redactState(first, cashier).counts).toEqual([]);
  const second = count(first, cashier);
  const ref = second.requests.at(-1)!.id;
  expect(second.counts).toMatchObject([{ blindAttempt: 1 }, { blindAttempt: 2 }]);
  expect(second.shifts[0].blindOpening?.status).toBe('review');
  expect(() =>
    run(second, 'review_blind_opening', { action: 'authorize', shiftId: shift.result.referenceId }, admin),
  ).toThrow(/Revisiones/);
  expect(() =>
    run(second, 'resolve_request', { requestId: ref, approve: true, notes: 'Revisado' }, admin),
  ).toThrow(/distinto/);
  const approved = run(
    second,
    'resolve_request',
    { requestId: ref, approve: true, notes: 'Revisado' },
    other,
  ).state;
  expect(approved.shifts[0].blindOpening?.status).toBe('review');
  expect(stockBalances(approved).coronita).toBe(2);
  expect(() => order(approved)).toThrow(/ventas están en pausa/);
  const authorized = run(
    approved,
    'review_blind_opening',
    {
      action: 'authorize',
      shiftId: shift.result.referenceId,
      notes: 'Arqueo aprobado y caja verificada',
    },
    other,
  ).state;
  expect(authorized.shifts[0].openingAuthorization).toMatchObject({ by: other.id, reason: 'audit' });
});

it('Global exige tanques, bolsas abiertas y paquetes de dulces y conserva la calibración del corte', () => {
  const initial = fixture();
  initial.settings[0].v5 = {
    machines: [
      {
        id: 'tanque-prueba',
        name: 'Tanque de prueba',
        liters: 12,
        flavorId: ids.flavor,
        marks: [1, 3, 5],
        marksVersion: 'rayas-prueba',
      },
    ],
  };
  const active = plan(initial, 'in_shift', { scope: 'global' });
  const audit = active.settings[0].auditRequest!;
  expect(audit.items.some((key) => key.startsWith('candy_pack:'))).toBe(true);
  expect(audit.items.some((key) => key.startsWith('liquid:'))).toBe(false);
  active.settings[0].v5!.machines![0].liters = 30;
  const items = Object.fromEntries(audit.items.map((key) => [key, 0]));
  expect(() => count(active, cashier, { cash: 20000, items })).toThrow(/Selecciona el nivel/);
  const finished = count(active, cashier, {
    cash: 20000,
    items,
    machineZones: { 'tanque-prueba': 'between:0' },
    openBagLevels: { [ids.flavor]: 0.5, [ids.plain]: 0 },
  });
  expect(finished.counts[0]).toMatchObject({
    global: true,
    machineCapacities: { 'tanque-prueba': 12 },
    tankReadings: [{ liters: 2, marksVersion: 'rayas-prueba' }],
  });
  const requestId = finished.requests[0].id;
  expect(() =>
    run(
      finished,
      'v4',
      {
        action: 'global_review',
        requestId,
        approve: true,
        notes: 'Ruta anterior',
      },
      admin,
    ),
  ).toThrow();
});

it('conserva una apertura ya contada cuando su revisión activa el arqueo programado', () => {
  const state = fixture();
  const id = crypto.randomUUID();
  state.counts.push({
    id,
    kind: 'opening',
    shiftId: ids.shift,
    by: cashier.id,
    at: NOW,
    items: { coronita: 0 },
    notes: '',
  });
  state.shifts[0].openingCountId = id;
  state.shifts[0].blindOpening = { depth: 'deep', status: 'review', countIds: [id] };
  const scheduled = plan(state, 'next_opening');
  const active = run(
    scheduled,
    'review_blind_opening',
    { shiftId: ids.shift, action: 'authorize', notes: 'Abrir tras el arqueo' },
    other,
  ).state;
  expect(active.settings[0].auditRequest).toMatchObject({ moment: 'next_opening', referenceCountId: id });
  const counted = count(active, cashier, { items: { coronita: 0 } });
  expect(counted.counts).toMatchObject([
    { id, kind: 'opening' },
    { kind: 'audit', auditMoment: 'next_opening' },
  ]);
  expect(counted.shifts[0]).toMatchObject({
    openingCountId: id,
    blindOpening: { countIds: [id], status: 'review' },
  });
  expect(counted.requests.at(-1)).toMatchObject({
    status: 'pending',
    referenceId: counted.counts.at(-1)!.id,
  });
});
