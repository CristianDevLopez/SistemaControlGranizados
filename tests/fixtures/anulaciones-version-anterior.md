# anulaciones-version-anterior.json

Estados que deja la versión anterior al arreglo de anulaciones pendientes (main `996f93b`), con sus movimientos, para probar la transición en `tests/anulaciones-pendientes.test.ts`.

Cada estado (`v4-19`, `v4-20`, `v5-19`, `v5-20`, cada uno `-contado`, `-entregado` y `-revisado`) tiene:

- 20 vasos de 12 oz (un paquete abierto en el turno);
- una venta en efectivo entregada, con una anulación pedida sin la pregunta «¿Se alcanzó a preparar?», pendiente;
- el cierre contado a ciegas con 19 o 20 vasos (20: no se preparó) y con la base menos $1.000 en la caja (la plata de la venta se devolvió), para que pida revisión;
- `-contado`: el cierre contado, sin entregar; `-entregado`: entregado, sin revisar; `-revisado`: revisado y aprobado.

Sin v5 el conteo ya ajustó el inventario al entregar (`v4_employee_count`); con v5 el ajuste espera la revisión.

## Cómo se generó

En un checkout de `996f93b`, guardar esto como `tests/zz-gen-voids.test.ts` y correr `OUT=<ruta>/anulaciones-version-anterior.json npx vitest run tests/zz-gen-voids.test.ts`; luego `npx prettier --write` sobre el JSON.

```ts
import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { applyCommand, paymentsByMethod, visibleClosingPreview } from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { Actor, State } from '../src/domain/types.ts';
import { admin, cashier, cmd, fixture, ids, NOW, other } from './support/fixture.ts';

let clock = NOW;
const later = () => {
  clock = new Date(Date.parse(clock) + 3600e3).toISOString();
};
const step = (
  s: State,
  type: Parameters<typeof cmd>[0],
  payload: Record<string, unknown>,
  actor: Actor = cashier,
) =>
  applyCommand(
    s,
    cmd(type, payload, actor, { configVersion: s.settings[0].version, at: clock }),
    actor,
    clock,
  );

const out: Record<string, State> = {};
for (const v5 of [false, true])
  for (const cups of [19, 20]) {
    clock = NOW;
    const state = fixture();
    const size = state.sizes[0].id;
    state.settings[0].v4Enabled = true;
    state.settings[0].v4 = { candies: structuredClone(defaultCandies) };
    if (v5) state.settings[0].v5 = { ...(state.settings[0].v5 ?? {}), activatedAt: NOW } as never;
    state.stock.push({
      id: crypto.randomUUID(),
      eventId: crypto.randomUUID(),
      article: `package:${size}`,
      quantity: 1,
      reason: 'initial',
      referenceId: crypto.randomUUID(),
      by: ids.admin,
      at: NOW,
    });
    let s = step(state, 'open_package', { sizeId: size }).state;
    const created = step(s, 'create_order', { lines: [{ flavorId: ids.flavor, sizeId: size, quantity: 1 }] });
    const orderId = created.result.referenceId!;
    s = step(created.state, 'pay', { orderId, deliver: true }).state;
    later();
    s = step(s, 'request_void', {
      orderId,
      voidReason: 'Se le devolvió al cliente',
      notes: 'El cliente no lo quiso',
      evidenceId: ids.photo,
    }).state;
    later();
    s.shifts[0].blindOpening = { depth: 'simple', status: 'matched' };
    const preview = visibleClosingPreview(s, s.shifts[0]);
    // La plata de la venta se devolvió: en la caja queda la base, y $1.000 de menos para que pida revisión.
    const cash = 20000 - 1000;
    const payload = {
      shiftId: ids.shift,
      kind: 'closing',
      blind: true,
      cash,
      payments: preview.expectedPayments,
      items: {
        ...Object.fromEntries(Object.entries(preview.expectedItems).map(([id, n]) => [id, Math.max(0, n)])),
        [`cup:${size}`]: cups,
      },
    };
    s = step(s, 'submit_blind_count', { ...payload, attempt: 1 }).state;
    if (s.shifts[0].blindClosing?.status === 'recount')
      s = step(s, 'submit_blind_count', {
        ...payload,
        attempt: 2,
        preview: visibleClosingPreview(s, s.shifts[0]),
        notes: 'Contamos otra vez',
      }).state;
    const mode = `${v5 ? 'v5' : 'v4'}-${cups}`;
    out[`${mode}-contado`] = structuredClone(s);
    later();
    s = step(s, 'submit_closing', {
      shiftId: ids.shift,
      countId: s.shifts[0].closingCountId,
      retained: cash,
      sent: 0,
      verified: true,
      cashTotal: paymentsByMethod(s, ids.shift).cash,
      transferTotal: paymentsByMethod(s, ids.shift).transfer,
    }).state;
    out[`${mode}-entregado`] = structuredClone(s);
    later();
    const staged = step(
      s,
      'v4',
      { action: 'closing_proposal', shiftId: ids.shift, adjust: true, notes: 'Revisado' },
      other,
    );
    s = staged.state;
    const last = s.shifts[0].v4Reviews!.at(-1)!;
    if (last.status === 'pending')
      s = step(
        s,
        'v4',
        { action: 'closing_resolve', shiftId: ids.shift, proposalId: last.id, approve: true, notes: 'Visto' },
        admin,
      ).state;
    out[`${mode}-revisado`] = structuredClone(s);
  }
it('genera', () => {
  writeFileSync(process.env.OUT!, JSON.stringify(out));
});
```
