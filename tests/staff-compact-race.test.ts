import { describe, expect, it } from 'vitest';
import { COLLECTIONS, type Actor, type State } from '../src/domain/types.ts';
import { mergeSnapshot } from '../src/lib/incremental-sync.ts';
import { SupabaseBackend } from '../src/server/backend.ts';

// Caso que encontró Cristian: llegan cambios mientras se reintenta la sincronización y la vista
// compacta termina en una revisión más nueva que el delta. El empleado debe quedar igual que el servidor.
describe('vista compacta con cambios durante la sincronización', () => {
  for (const concurrent of [false, true]) {
    it(
      concurrent ? 'otro cambio entra en el último reintento' : 'sin cambios en el último reintento',
      async () => {
        // Solo responde las lecturas de fotos y avisos; el resto de lecturas se simula abajo.
        const client = { rpc: async () => ({ data: [], error: null }) };
        const backend = new SupabaseBackend(client as never, (() => client) as never, 'local');
        const actor = { id: 'cajero', role: 'cashier' } as unknown as Actor;
        const orders = ['A', 'B', 'C', 'D'].map((id) => ({ id, shiftId: 'activo', notes: 'anterior' }));
        const base = Object.fromEntries(COLLECTIONS.map((key) => [key, []])) as unknown as State;
        base.orders = orders as never;
        const updated = orders.map((order) => ({ ...order, notes: 'nuevo' }));
        const state = {
          ...base,
          orders: [updated[0], ...orders.slice(1)],
          staffHistory: { shiftPayments: {} },
        } as unknown as State;
        let current = 2;
        const fake = backend as unknown as Record<string, unknown>;
        fake.readStaffView = async () => ({ revision: 2, state });
        fake.revision = async () => current;
        fake.readRawDelta = async (since: number) => {
          if (since === 1) current++;
          if (concurrent && since === 3 && current === 4) current++;
          return { revision: current, changes: { orders: updated.slice(since - 1, current - 1) } };
        };
        const loaded = await backend.loadSync(1, true, 2);
        // Igual que el gateway: solo viajan las filas cambiadas y la lista de ids visibles.
        const changes = {
          orders: loaded.state.orders.filter((o) => loaded.changedIds.orders.includes(o.id)),
        };
        const visibleIds = { orders: loaded.state.orders.map((o) => o.id) };
        const result = mergeSnapshot(
          { actor, state: base, revision: 1 } as never,
          { actor, revision: loaded.revision, delta: true, changes, visibleIds, projections: {} } as never,
        );
        expect(result.revision).toBe(loaded.revision);
        expect(result.state.orders).toEqual(loaded.state.orders);
      },
    );
  }
});
