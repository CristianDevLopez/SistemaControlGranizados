# cierre-version-anterior.json

Estado que deja la versión anterior al arreglo de daños pendientes (main `996f93b`), con sus movimientos, para probar la transición en `tests/danos-pendientes.test.ts`.

Cada estado (`v4-16`, `v4-18`, `v4-20`, `v5-16`, `v5-18`, `v5-20`) tiene:

- 20 vasos de 12 oz (un paquete abierto en el turno);
- un reporte de 4 vasos dañados, pendiente;
- el cierre contado a ciegas con 16, 18 o 20 vasos y enviado con $1.000 de menos, para que pida revisión.

Sin v5 el conteo ya ajustó el inventario al cerrar (`v4_employee_count`); con v5 el ajuste espera la revisión.

## Cómo se generó

En un checkout de `996f93b`, guardar esto como `tests/zz-gen-legacy.test.ts` y correr `OUT=<ruta>/cierre-version-anterior.json npx vitest run tests/zz-gen-legacy.test.ts`; luego `npx prettier --write` sobre el JSON.

```ts
import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { visibleClosingPreview } from '../src/domain/engine.ts';
import { defaultCandies } from '../src/domain/v4-catalog.ts';
import type { State } from '../src/domain/types.ts';
import { fixture, ids, NOW, run } from './support/fixture.ts';

const out: Record<string, State> = {};
for (const v5 of [false, true])
  for (const cups of [16, 18, 20]) {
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
    let s = run(state, 'open_package', { sizeId: size }).state;
    s = run(s, 'report_damage', {
      loss: {
        kind: 'cups',
        sizeId: size,
        quantity: 4,
        reasonType: 'Derrame',
        from: new Date(Date.parse(NOW) - 3600e3).toISOString(),
        until: NOW,
        notes: 'Se cayeron',
        evidenceId: ids.photo,
      },
    }).state;
    s.shifts[0].blindOpening = { depth: 'simple', status: 'matched' };
    const preview = visibleClosingPreview(s, s.shifts[0]);
    const payload = {
      shiftId: ids.shift,
      kind: 'closing',
      blind: true,
      cash: preview.expectedCash - 1000,
      payments: preview.expectedPayments,
      items: {
        ...Object.fromEntries(Object.entries(preview.expectedItems).map(([id, n]) => [id, Math.max(0, n)])),
        [`cup:${size}`]: cups,
      },
    };
    s = run(s, 'submit_blind_count', { ...payload, attempt: 1 }).state;
    if (s.shifts[0].blindClosing?.status === 'recount')
      s = run(s, 'submit_blind_count', {
        ...payload,
        attempt: 2,
        preview: visibleClosingPreview(s, s.shifts[0]),
        notes: 'Contamos otra vez',
      }).state;
    s = run(s, 'submit_closing', {
      shiftId: ids.shift,
      countId: s.shifts[0].closingCountId,
      retained: preview.expectedCash - 1000,
      sent: 0,
      verified: true,
      cashTotal: 0,
      transferTotal: 0,
    }).state;
    out[`${v5 ? 'v5' : 'v4'}-${cups}`] = s;
  }
it('genera', () => {
  writeFileSync(process.env.OUT!, JSON.stringify({ source: 'main 996f93b', states: out }) + '\n');
});
```
