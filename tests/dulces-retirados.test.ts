import { expect, it } from 'vitest';
import {
  blindCountArticles,
  closingSupplyOptions,
  countArticles,
  shiftCountArticles,
  stockBalances,
  visibleClosingArticles,
} from '../src/domain/engine.ts';
import { customAuditArticles, startOperationalAudit } from '../src/domain/operational-audit.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import { globalArticles, machines, packageArticle } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, chooseReference, cmd, fixture, ids, NOW, run } from './support/fixture.ts';

// Así quedó el Tajín: un dulce sin uso (inactivo) que se compró una vez y luego pasó a gasto.
const retired = 'supply:cintas';
const pack = packageArticle(retired);
const kept = packageArticle('supply:bombones');

function activated(packages = 3) {
  let s = fixture();
  s.settings[0].v4Enabled = true;
  const payload = {
    action: 'global_count',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(
      globalArticles(s)
        .filter((a) => !a.id.startsWith('liquid:'))
        .map((a) => [a.id, a.id.startsWith('candy_pack:') ? packages : 0]),
    ),
    machineLevels: Object.fromEntries(machines(s).map((m) => [m.id, 0.5])),
  };
  s = run(s, 'v4', payload, cashier).state;
  s = run(s, 'v4', payload, cashier).state;
  const requestId = s.shifts[0].v5GlobalRequestId!;
  s = run(
    s,
    'v4',
    { action: 'global_review', requestId, approve: true, notes: 'Conteo físico verificado' },
    admin,
  ).state;
  return chooseReference(s, s.requests.find((r) => r.id === requestId)!.referenceId!);
}

function setBalance(s: State, article: string, target: number) {
  const delta = target - (stockBalances(s)[article] ?? 0);
  if (delta)
    s.stock.push({
      id: crypto.randomUUID(),
      article,
      quantity: delta,
      reason: 'purchase_void',
      at: '2026-10-23T16:01:00Z',
      by: admin.id,
    } as State['stock'][number]);
}

function retire(s: State) {
  s.settings[0].v4 = {
    ...s.settings[0].v4,
    candies: (s.settings[0].v4?.candies ?? defaultCandies).map((c) =>
      c.id === retired ? { ...c, active: false } : c,
    ),
  };
}

function countLists(s: State) {
  const shift = s.shifts.find((x) => x.id === ids.shift)!;
  return {
    apertura: shiftCountArticles(s, shift, 'opening').map((a) => a.id),
    aperturaSimple: countArticles(s, 'opening', shift).map((a) => a.id),
    ciegas: blindCountArticles(s).map((a) => a.id),
    cierre: visibleClosingArticles(s, shift).map((a) => a.id),
    global: globalArticles(s).map((a) => a.id),
  };
}

it('un dulce inactivo sin paquetes no se pide en aperturas, cierres ni conteos globales', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 0);
  for (const [lista, ids] of Object.entries(countLists(s))) {
    expect(ids, lista).not.toContain(pack);
    expect(ids, lista).toContain(kept);
  }
});

it('si todavía queda un paquete del dulce inactivo, se sigue contando', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 1);
  for (const [lista, ids] of Object.entries(countLists(s))) expect(ids, lista).toContain(pack);
});

it('un dulce activo sin paquetes se sigue contando en cero', () => {
  const s = activated();
  setBalance(s, pack, 0);
  for (const [lista, ids] of Object.entries(countLists(s))) expect(ids, lista).toContain(pack);
});

it('una presentación inactiva sin paquetes tampoco se pide', () => {
  const s = activated();
  const candy = defaultCandies.find((c) => c.id === retired)!;
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    presentations: [
      { id: retired, candyId: retired, name: candy.name, contents: candy.perBag, cost: 0, active: false },
    ],
  };
  setBalance(s, pack, 0);
  for (const [lista, ids] of Object.entries(countLists(s))) expect(ids, lista).not.toContain(pack);
});

it('el cierre se envía sin el dulce retirado y no lo deja con diferencia', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 0);
  const balances = stockBalances(s);
  const result = run(s, 'submit_blind_count', {
    kind: 'closing',
    shiftId: ids.shift,
    cash: 20000,
    items: Object.fromEntries(blindCountArticles(s).map(({ id }) => [id, balances[id] ?? 0])),
    attempt: 1,
  });
  const count = result.state.counts.at(-1)!;
  expect(count.kind).toBe('closing');
  expect(Object.keys(count.items)).not.toContain(pack);
  expect(count.differences?.[pack]).toBeUndefined();
});

// Revisión de Cristian al PR #60.

const repeated = 'supply:2af796f1-87fa-4542-9d7c-62f3ad7553dc';

function withRepeated(s: State) {
  s.settings[0].v5 = {
    ...s.settings[0].v5,
    supplyCatalog: [{ id: repeated, name: 'Neveras', contents: 1, cost: 11000, active: false }],
  };
  return s;
}

function auditLists(s: State) {
  const shift = s.shifts.find((x) => x.id === ids.shift)!;
  s.settings[0].auditRequest = { items: [repeated, pack, 'nevera'] } as never;
  const audit = countArticles(s, 'audit', shift).map((a) => a.id);
  delete s.settings[0].auditRequest;
  return {
    ...countLists(s),
    arqueo: audit,
    personalizado: customAuditArticles(s).map((a) => a.id),
    cierreExtra: closingSupplyOptions(s).map((a) => a.id),
  };
}

it('caso 2: el arqueo global no pide el insumo repetido si está en cero, pero sí la nevera de verdad', () => {
  const s = withRepeated(activated());
  setBalance(s, repeated, 0);
  for (const [lista, list] of Object.entries(auditLists(s))) expect(list, lista).not.toContain(repeated);
  expect(globalArticles(s).map((a) => a.id)).toContain('nevera');
  // Se envía el arqueo global sin ese campo y no queda con diferencia.
  const items = Object.fromEntries(
    globalArticles(s)
      .filter((a) => !a.id.startsWith('liquid:'))
      .map((a) => [a.id, stockBalances(s)[a.id] ?? 0]),
  );
  const sent = run(
    s,
    'v4',
    {
      action: 'global_count',
      shiftId: ids.shift,
      cash: 20000,
      items,
      machineLevels: Object.fromEntries(machines(s).map((m) => [m.id, 0.5])),
    },
    cashier,
  ).state;
  const count = sent.counts.at(-1)!;
  expect(Object.keys(count.items)).not.toContain(repeated);
  expect(count.differences?.[repeated]).toBeUndefined();
});

it('caso 2: si el insumo repetido todavía tiene saldo, se sigue contando', () => {
  const s = withRepeated(activated());
  setBalance(s, repeated, 4);
  const lists = auditLists(s);
  for (const lista of ['global', 'arqueo', 'personalizado'] as const)
    expect(lists[lista], lista).toContain(repeated);
});

it('caso 4: el arqueo personalizado no ofrece ni acepta el dulce retirado sin saldo', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 0);
  expect(customAuditArticles(s).map((a) => a.id)).not.toContain(pack);
  expect(customAuditArticles(s).map((a) => a.id)).toContain(kept);
  expect(() =>
    run(
      s,
      'start_audit',
      { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: [pack, kept] },
      admin,
    ),
  ).toThrow('Selecciona artículos válidos y sin repetir.');
  const started = run(
    s,
    'start_audit',
    { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: false, items: [kept] },
    admin,
  ).state;
  expect(started.settings[0].auditRequest?.countFields?.map((f) => f.id)).toEqual([kept]);
});

it('caso 4: una selección guardada con el dulce antes de retirarlo no obliga a contarlo', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 0);
  const shift = s.shifts.find((x) => x.id === ids.shift)!;
  startOperationalAudit(
    s,
    cmd('start_audit', {}, admin),
    NOW,
    { cash: false, items: [pack, kept], payments: [], scope: 'custom', by: admin.id, bookedAt: NOW },
    'in_shift',
    shift,
  );
  const request = s.settings[0].auditRequest!;
  expect(request.countFields?.map((f) => f.id)).toEqual([kept]);
  expect(request.items).not.toContain(pack);
  expect(Object.keys(request.expectedItems ?? {})).not.toContain(pack);
});

it('caso 4: el arqueo completo de turno tampoco pide el dulce retirado sin saldo', () => {
  const s = activated();
  retire(s);
  setBalance(s, pack, 0);
  const started = run(s, 'start_audit', { shiftId: ids.shift, mode: 'full' }, admin).state;
  const request = started.settings[0].auditRequest!;
  expect(request.items).toContain(kept);
  expect(request.items).not.toContain(pack);
  expect(Object.keys(request.expectedItems ?? {})).not.toContain(pack);
});
