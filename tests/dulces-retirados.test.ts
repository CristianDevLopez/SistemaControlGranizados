import { expect, it } from 'vitest';
import {
  blindCountArticles,
  countArticles,
  shiftCountArticles,
  stockBalances,
  visibleClosingArticles,
} from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import { globalArticles, machines, packageArticle } from '../src/domain/v5-inventory.ts';
import type { State } from '../src/domain/types.ts';
import { admin, cashier, chooseReference, fixture, ids, run } from './support/fixture.ts';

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
