import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { applyCommand } from '../src/domain/engine.ts';
import { employeeView } from '../src/domain/employee-view.ts';
import type { Snapshot } from '../src/domain/types.ts';
import { DexterDB, type OutboxEntry } from '../src/lib/db.ts';
import { showSettled, withPendingOperations } from '../src/lib/local-state.ts';
import { NOW, cashier, cmd, fixture, ids } from './support/fixture.ts';

const sizeId = fixture().sizes[0].id;
const entry = (command: ReturnType<typeof cmd>, status: OutboxEntry['status']): OutboxEntry => ({
  id: command.id,
  actorId: cashier.id,
  sequence: command.sequence,
  command,
  optimistic: true,
  status,
});
const apply = (snapshot: Snapshot, command: ReturnType<typeof cmd>) => ({
  ...snapshot,
  state: employeeView(
    applyCommand(snapshot.state, command, cashier, NOW, undefined, { employeePreview: true }).state,
    cashier,
  ),
});

// Reproduce la carrera del e2e «cobra 43.000 por cuatro vasos…»: el sync que confirma la creación del
// pedido calcula su copia, y mientras tanto el cajero suma un vaso. Si esa copia se muestra, el
// pedido vuelve a un vaso y la siguiente edición sale con la versión anterior.
it('una sincronización no tapa una edición registrada mientras calculaba su copia', async () => {
  const database = new DexterDB(`local-state-${crypto.randomUUID()}`);
  const create = cmd(
    'create_order',
    { lines: [{ id: crypto.randomUUID(), flavorId: ids.flavor, sizeId, quantity: 1 }] },
    cashier,
    { sequence: 1 },
  );
  const created = applyCommand(fixture(), create, cashier, NOW);
  const orderId = created.result.referenceId!;
  const server = {
    actor: cashier,
    state: created.state,
    revision: 5,
    profiles: [],
    devices: [],
  } as unknown as Snapshot;
  // Lo que muestra el equipo antes del sync: el pedido creado de forma optimista.
  let display = apply({ ...server, state: fixture() }, create);
  const before = display.state.orders.find((order) => order.id === orderId)!;
  await database.outbox.add(entry(create, 'acknowledged'));
  const edit = cmd(
    'update_order',
    {
      orderId,
      expectedVersion: before.version,
      lines: before.lines.map((line) => ({ id: line.id, sizeId, flavorId: ids.flavor, quantity: 2 })),
    },
    cashier,
    { sequence: 2 },
  );
  let writes = 0,
    reads = 0;
  const read = database.outbox.toArray.bind(database.outbox);
  // El cajero registra la edición justo después de que el sync leyó la cola, como en el e2e.
  (database.outbox as { toArray: () => Promise<OutboxEntry[]> }).toArray = async () => {
    const rows = await read();
    if (reads++ === 0) {
      await database.outbox.add(entry(edit, 'pending'));
      writes++;
      display = apply(display, edit);
    }
    return rows;
  };
  const shown = await showSettled(
    () => writes,
    () => withPendingOperations(server, database),
    (value) => {
      display = value;
    },
  );
  const order = display.state.orders.find((item) => item.id === orderId)!;
  expect(order.lines.map((line) => line.quantity)).toEqual([2]);
  expect(order.version).toBe(before.version + 1);
  expect(shown).toBe(display);
  expect(reads).toBe(2);
  // La creación confirmada sale de la cola y la edición sigue pendiente de enviar.
  expect((await read()).map((row) => [row.id, row.status])).toEqual([[edit.id, 'pending']]);
  database.close();
});

it('sin operaciones nuevas calcula y muestra una sola vez', async () => {
  let builds = 0,
    shown: number | undefined;
  const value = await showSettled(
    () => 7,
    async () => ++builds,
    (built) => {
      shown = built;
    },
  );
  expect([value, shown, builds]).toEqual([1, 1, 1]);
});
