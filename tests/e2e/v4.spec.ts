import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { admin, other, cashier, cmd, ids } from '../support/fixture.ts';
import { signInCashierOffline, signInCashierWithPin } from '../support/offline-terminal.ts';
import { physicalArticles, visibleClosingArticles, visibleClosingPreview } from '../../src/domain/engine.ts';
import { cupBalances, locationBalance } from '../../src/domain/engine.ts';
import type { CommandType, State } from '../../src/domain/types.ts';
const gateway = 'http://127.0.0.1:5180/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};
const snapshot = async (request: APIRequestContext) =>
  (await request.get(gateway + '/snapshot', { headers })).json();
async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor = admin,
) {
  const s = await snapshot(request);
  const command = cmd(type, payload, actor, {
    at: new Date().toISOString(),
    branchId: s.branch.id,
    configVersion: s.state.settings[0].version,
  });
  const result = await (
    await request.post(gateway + '/commands', {
      headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
      data: { commands: [command] },
    })
  ).json();
  expect(result.results[0].status, JSON.stringify(result)).toBe('accepted');
  return result.results[0];
}
async function login(page: Page, email = 'admin@test.invalid') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}
async function nav(page: Page, name: string) {
  if ((page.viewportSize()?.width ?? 1280) <= 900)
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
test.beforeEach(async ({ request }) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true } });
});

test('A-41 el cajero registra una compra en Tarazá desde la interfaz', async ({ page, request }) => {
  test.setTimeout(60000);
  await execute(request, 'v4', {
    action: 'purchase_configure',
    section: 'supplier',
    newId: crypto.randomUUID(),
    name: 'Proveedor ficticio de Tarazá',
    city: 'Tarazá',
    categories: ['Vasos y desechables'],
    active: true,
  });
  const before = (await snapshot(request)).state as State;
  const pack = 'package:' + before.sizes.find((size) => size.name === '12 oz')!.id;
  await page.goto('/');
  await signInCashierWithPin(page);
  await nav(page, 'Compras y gastos');
  const openPurchase = page.getByRole('button', { name: 'Compra en Tarazá', exact: true });
  await openPurchase.focus();
  await openPurchase.press('Enter');
  const dialog = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: 'Compra en Tarazá', exact: true }),
  });
  await expect.poll(() => dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await dialog.getByLabel(/^Proveedor(?: \*)?$/).fill('Proveedor ficticio de Tarazá');
  await dialog.getByLabel('Categoría de compra').selectOption({ label: 'Vasos y desechables' });
  await dialog
    .getByRole('combobox', { name: 'Tipo de artículo', exact: true })
    .selectOption({ label: 'Vasos' });
  const article = dialog.getByRole('combobox', { name: 'Artículo', exact: true });
  await expect(article.getByRole('option', { name: 'Paquetes de vasos de 12 oz', exact: true })).toHaveCount(
    1,
  );
  await expect(article.locator('option[value^="cup:"]')).toHaveCount(0);
  await expect(article.locator('option[value^="sealed_bag:"]')).toHaveCount(0);
  await article.selectOption({ label: 'Paquetes de vasos de 12 oz' });
  await dialog.getByLabel('Cantidad', { exact: true }).fill('2');
  await dialog.getByLabel('Costo unitario', { exact: true }).fill('10000');
  await dialog.getByLabel('Nota (obligatoria si no hay foto)').fill('Compra de caja para verificar el flujo');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const after = (await snapshot(request)).state as State;
  const purchase = after.shipments.find((item) => item.supplier === 'Proveedor ficticio de Tarazá');
  expect(purchase).toMatchObject({
    status: 'received',
    by: cashier.id,
    items: [{ article: pack, quantity: 2 }],
  });
  expect(after.receipts.find((row) => row.shipmentId === purchase?.id)?.autoReviewed?.notes).toBe(
    'Revisada sola: sin novedades',
  );
  expect(after.expenses.find((item) => item.shipmentId === purchase?.id)).toMatchObject({
    source: 'cash',
    shiftId: ids.shift,
    amount: 20000,
  });
});

for (const missing of [false, true]) {
  test(`E-04 resuelve la transferencia de un cierre automático desde Para mí, faltante=${missing}`, async ({
    page,
    request,
  }) => {
    await execute(request, 'review_shift', {
      action: 'set_closing_count_mode',
      shiftId: ids.shift,
      mode: 'cash',
    });
    const initial = (await snapshot(request)).state as State;
    const size = initial.sizes[0];
    await execute(request, 'create_shipment', {
      from: 'Tarazá',
      alreadyHere: true,
      supplier: 'Tienda ficticia',
      items: [{ article: 'package:' + size.id, quantity: 1, unitCost: 10500 }],
    });
    await execute(request, 'open_package', { quantities: { [size.id]: 1 } }, cashier);
    const order = await execute(
      request,
      'create_order',
      {
        lines: [{ flavorId: initial.flavors[0].id, sizeId: initial.sizes[0].id, quantity: 1 }],
      },
      cashier,
    );
    await execute(
      request,
      'pay',
      {
        orderId: order.referenceId,
        method: 'transfer',
        accountId: ids.location,
        reference: 'NEQUI-PRUEBA',
      },
      cashier,
    );
    const paid = (await snapshot(request)).state as State;
    const shift = paid.shifts.find((row) => row.id === ids.shift)!;
    const preview = visibleClosingPreview(paid, shift);
    const transferAmount = paid.payments.find((item) => item.orderId === order.referenceId)!.amount;
    const closing = await execute(
      request,
      'submit_blind_count',
      {
        kind: 'closing',
        shiftId: ids.shift,
        attempt: 1,
        blind: true,
        closingCountMode: 'cash',
        cash: preview.expectedCash,
        items: preview.expectedItems,
      },
      cashier,
    );
    await execute(
      request,
      'submit_closing',
      {
        shiftId: ids.shift,
        countId: closing.referenceId,
        retained: 20000,
        sent: 0,
        verified: true,
        cashTotal: 0,
        transferTotal: transferAmount,
      },
      cashier,
    );
    expect((await snapshot(request)).state.shifts[0].closingReview.automatic).toBe(true);
    await login(page);
    const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole('navigation')
      .getByRole('button', { name: /^Revisiones/ })
      .click();
    if (missing) {
      await page.getByRole('button', { name: 'Ver detalle del turno' }).click();
      const turn = page.getByRole('dialog', { name: 'Revisión del cierre' });
      await turn.getByRole('button', { name: 'No llegó', exact: true }).click();
      await expect(turn.getByText(/Transferencia no recibida/)).toBeVisible();
    } else {
      const task = page.getByRole('button', { name: 'Verificar transferencia', exact: true });
      await task.click();
      await expect(task).toHaveCount(0);
    }
    const last = (await snapshot(request)).state as State;
    expect(locationBalance(last, ids.location)).toBe(missing ? 0 : transferAmount);
    expect(last.requests.filter((item) => item.merma?.paymentId)).toHaveLength(missing ? 1 : 0);
  });
}

test('A-35 muestra Turnos en la navegación administrativa', async ({ page }) => {
  await login(page);
  await nav(page, 'Turnos');
  await expect(page.getByRole('heading', { name: /Turnos/ }).first()).toBeVisible();
});

test('corrige el conteo de apertura de un turno V4 cerrado con otro administrador', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const initial = (await snapshot(request)).state as State;
  const shift = initial.shifts.find((row) => row.id === ids.shift)!;
  const openingItems = Object.fromEntries(physicalArticles(initial).map((article) => [article.id, 0]));
  for (const attempt of [1, 2])
    await execute(
      request,
      'submit_blind_count',
      {
        shiftId: shift.id,
        kind: 'opening',
        attempt,
        blind: true,
        cash: 22500,
        items: openingItems,
      },
      cashier,
    );
  await execute(
    request,
    'review_blind_opening',
    { shiftId: shift.id, action: 'authorize', notes: 'Diferencia de base pendiente de corrección.' },
    admin,
  );
  const opened = (await snapshot(request)).state as State;
  const openedShift = opened.shifts.find((row) => row.id === shift.id)!;
  const preview = visibleClosingPreview(opened, openedShift);
  const closing = await execute(
    request,
    'submit_blind_count',
    {
      shiftId: shift.id,
      kind: 'closing',
      attempt: 1,
      blind: true,
      closingCountMode: openedShift.closingCountMode,
      preview,
      cash: preview.expectedCash,
      items: preview.expectedItems,
    },
    cashier,
  );
  await execute(
    request,
    'submit_closing',
    {
      shiftId: shift.id,
      countId: closing.referenceId,
      retained: 20000,
      sent: 0,
      verified: true,
      cashTotal: 0,
      transferTotal: 0,
    },
    cashier,
  );
  const beforeReview = (await snapshot(request)).state as State;
  const closedShift = beforeReview.shifts.find((row) => row.id === shift.id)!;
  expect(closedShift.status).toBe('closed');
  expect(closedShift.closingReview?.status).toBe('approved');

  await login(page);
  await page.goto('/#review?registro=' + shift.id);
  const review = page.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
  const openingButton = review.getByRole('button', { name: 'Revisar conteo de apertura', exact: true });
  await expect(openingButton).toBeVisible();
  await openingButton.focus();
  await openingButton.press('Enter');
  const form = page.getByRole('dialog', { name: 'Aprobar conteo de apertura', exact: true });
  await expect.poll(() => form.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.textContent))
    .toContain('Revisar conteo de apertura');
  await openingButton.press('Enter');
  await expect(form).toBeVisible();
  await form.getByLabel('Qué ocurrió').selectOption('count_error');
  await form.getByLabel('Efectivo realmente contado').fill('22500');
  await form.getByRole('textbox', { name: /^Nota\b/ }).fill('Base física verificada: $22.500.');
  await form.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(form).toHaveCount(0);
  const proposed = (await snapshot(request)).state as State;
  const proposal = proposed.requests.find((item) => item.change?.command.type === 'review_blind_opening');
  expect(proposal?.status).toBe('pending');
  expect(proposed.shifts.find((row) => row.id === shift.id)?.base).toBe(closedShift.base);
  expect(proposal?.change?.command.payload).toMatchObject({
    action: 'approve_count',
    resolution: 'count_error',
    cash: 22500,
  });

  await execute(request, 'resolve_change', { requestId: proposal!.id, approve: true }, other);
  const final = (await snapshot(request)).state as State;
  const closed = final.shifts.find((row) => row.id === shift.id)!;
  expect(closed.status).toBe('closed');
  expect(closed.closedAt).toBe(closedShift.closedAt);
  expect(closed.closingReview).toEqual(closedShift.closingReview);
  expect(closed.base).toBe(22500);
});

for (const change of ['gasto pendiente', 'propuesta reemplazada'] as const) {
  test(`A-02 y A-32 el voto del cierre se revalida ante ${change}`, async ({ page, request }) => {
    test.setTimeout(60000);
    const state = (await snapshot(request)).state as State;
    const shift = state.shifts.find((row) => row.id === ids.shift)!;
    const preview = visibleClosingPreview(state, shift);
    let countId = '';
    for (const attempt of [1, 2]) {
      const counted = await execute(
        request,
        'submit_blind_count',
        {
          kind: 'closing',
          shiftId: shift.id,
          attempt,
          blind: true,
          closingCountMode: shift.closingCountMode,
          preview,
          cash: 19900,
          items: preview.expectedItems,
        },
        cashier,
      );
      countId = counted.referenceId;
    }
    await execute(
      request,
      'submit_closing',
      {
        shiftId: shift.id,
        countId,
        retained: 19900,
        sent: 0,
        verified: true,
        cashTotal: 0,
        transferTotal: 0,
      },
      cashier,
    );
    const proposal = {
      action: 'closing_proposal',
      turnCorrection: true,
      shiftId: shift.id,
      notes: 'Revisión ficticia',
      entries: [{ kind: 'shortage', article: 'cash', quantity: 1 }],
    };
    const first = await execute(request, 'v4', proposal);
    await login(page, 'other@test.invalid');
    await page.goto('/#review?registro=' + shift.id);
    const review = page.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
    await expect(review.getByText(/Propuesta v1/)).toBeVisible();
    await review.getByLabel(/^Motivo/).fill('Revisé este hallazgo.');
    const response = page.waitForResponse(
      (reply) =>
        reply.url().endsWith('/commands') && reply.request().postData()?.includes('closing_resolve') === true,
    );
    await page.route('**/dexter/commands', async (route) => {
      const payload = route.request().postDataJSON()?.commands?.[0]?.payload;
      if (payload?.action !== 'closing_resolve') return route.continue();
      if (change === 'gasto pendiente') {
        await execute(request, 'expense', {
          source: 'cash',
          shiftId: shift.id,
          category: 'Aseo',
          amount: 2000,
          supplier: 'Tienda ficticia',
          notes: 'Registrado mientras se revisaba el cierre',
        });
      } else {
        await execute(
          request,
          'v4',
          {
            action: 'closing_resolve',
            shiftId: shift.id,
            proposalId: first.referenceId,
            approve: false,
            notes: 'Revisión en el otro equipo',
          },
          other,
        );
        await execute(request, 'v4', {
          ...proposal,
          entries: [{ kind: 'shortage', article: 'cash', quantity: 9 }],
        });
      }
      await route.continue();
    });
    await review.getByRole('button', { name: 'Aprobar propuesta', exact: true }).click();
    const reply = await (await response).json();
    expect(reply.results[0]).toMatchObject({ status: 'conflict' });
    const final = (await snapshot(request)).state as State;
    const current = final.shifts.find((row) => row.id === shift.id)!;
    expect(current.closingReview?.status).toBe('pending');
    expect(current.v4Reviews?.at(-1)?.status).toBe('pending');
    if (change === 'gasto pendiente') {
      expect(reply.results[0].message).toMatch(/gastos en efectivo pendientes/);
      expect(final.expenses.at(-1)).toMatchObject({ status: 'pending', amount: 2000 });
      await page.reload();
      await expect(review.getByRole('button', { name: 'Aprobar propuesta', exact: true })).toHaveCount(0);
      await expect(review.getByText(/Resuelve los gastos en efectivo pendientes/)).toBeVisible();
    } else {
      expect(reply.results[0].message).toMatch(/propuesta de cierre cambió/);
      expect(current.v4Reviews?.at(-1)?.findings?.cash).toBe(-9);
    }
  });
}

test('A-28 el aviso de vasos cambia con la venta, la apertura y la recarga sin conexión', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const state = (await snapshot(request)).state as State;
  const size = state.sizes[0];
  await execute(request, 'create_shipment', {
    from: 'Tarazá',
    alreadyHere: true,
    supplier: 'Saldo ficticio',
    items: [{ article: 'cup:' + size.id, quantity: 1, unitCost: 200 }],
  });
  const before = (await snapshot(request)).state as State;
  await page.goto('/');
  await signInCashierWithPin(page);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  const warning = page.getByText('¿Abriste un paquete nuevo de ' + size.name + '?', { exact: true });
  await expect(warning).toHaveCount(0);
  await page.context().setOffline(true);
  await expect(page.getByText('Sin conexión.', { exact: false }).first()).toBeVisible();
  await page.getByRole('button').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(warning).toBeVisible();
  await page.getByRole('button', { name: 'Abrí 1 paquete de ' + size.name, exact: true }).click();
  await expect(warning).toHaveCount(0);
  await page.reload();
  await signInCashierOffline(page);
  await expect(warning).toHaveCount(0);
  await page.context().setOffline(false);
  const synced = async () => {
    const current = (await snapshot(request)).state as State;
    return {
      orders: current.orders.length - before.orders.length,
      payments: current.payments.length - before.payments.length,
      packages: current.packages.length - before.packages.length,
      cups: cupBalances(current)['cup:' + size.id] ?? 0,
    };
  };
  const expected = { orders: 1, payments: 1, packages: 1, cups: before.settings[0].cupPackageUnits };
  await expect.poll(synced, { timeout: 25000 }).toEqual(expected);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await expect(warning).toHaveCount(0);
  await expect.poll(synced).toEqual(expected);
});

for (const adjust of [true, false]) {
  test(`el cierre pendiente de entrega explica el paso faltante y permite confirmar ${adjust ? 'con' : 'sin'} ajuste al enviarlo`, async ({
    page,
    request,
  }) => {
    const state = (await snapshot(request)).state as State;
    const shift = state.shifts.find((s) => s.id === ids.shift)!;
    const items = Object.fromEntries(
      visibleClosingArticles(state, shift).map(({ id }, i) => [id, i === 0 ? 1 : 0]),
    );
    for (const attempt of [1, 2])
      await execute(
        request,
        'submit_blind_count',
        {
          kind: 'closing',
          shiftId: ids.shift,
          attempt,
          blind: true,
          closingCountMode: shift.closingCountMode,
          preview: visibleClosingPreview(state, shift),
          cash: 20000,
          items,
        },
        cashier,
      );
    await login(page);
    await page.goto('/#review?registro=' + ids.shift);
    const dialog = page.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
    await expect(dialog).toContainText(
      'Falta enviar el cierre. El cajero debe confirmar la entrega de efectivo en Turno y caja.',
    );
    await expect(dialog).not.toContainText('Otro administrador');
    await expect(dialog.getByRole('button', { name: /^Confirmar/ })).toHaveCount(0);
    const counted = (await snapshot(request)).state.shifts.find((s: any) => s.id === ids.shift);
    expect(counted.status).toBe('open');
    const blockedCommand = cmd(
      'v4',
      {
        action: 'closing_proposal',
        shiftId: ids.shift,
        notes: 'Intento desde una app anterior',
      },
      admin,
      {
        at: new Date().toISOString(),
        configVersion: state.settings[0].version,
        branchId: (await snapshot(request)).branch.id,
      },
    );
    const blocked = await (
      await request.post(gateway + '/commands', {
        headers,
        data: { commands: [blockedCommand] },
      })
    ).json();
    expect(blocked.results[0].status).toBe('conflict');
    expect(blocked.results[0].message).toContain('Falta enviar el cierre.');
    expect(
      (await snapshot(request)).state.shifts.find((s: any) => s.id === ids.shift).v4Reviews,
    ).toBeUndefined();
    await execute(
      request,
      'submit_closing',
      {
        shiftId: ids.shift,
        countId: counted.closingCountId,
        retained: 20000,
        sent: 0,
        verified: true,
        cashTotal: 0,
        transferTotal: 0,
      },
      cashier,
    );
    await page.reload();
    await expect(dialog.getByLabel('Nota del admin', { exact: true })).toBeVisible();
    await dialog.getByLabel('Nota del admin', { exact: true }).fill('Todo bien, verificado físicamente.');
    await dialog
      .getByRole('button', {
        name: adjust ? 'Confirmar y ajustar inventario' : 'Confirmar sin ajustar inventario',
        exact: true,
      })
      .click();
    await expect(page.getByText('Cierre confirmado.', { exact: true })).toBeVisible();
    const final = (await snapshot(request)).state.shifts.find((s: any) => s.id === ids.shift);
    expect(final.closingReview.status).toBe('approved');
    expect(final.closingReview.by).toBe(admin.id);
    expect(final.authorizedBy).toBe(admin.id);
    expect(final.cashierId).toBe(cashier.id);
  });
}
test('V65-17 corrige dos hallazgos del turno con una sola aprobación desde Para mí', async ({
  page,
  request,
  browser,
}) => {
  const state = (await snapshot(request)).state as State;
  const shift = state.shifts.find((row) => row.id === ids.shift)!;
  const size = state.sizes.find((row) => row.ounces === 12)!;
  const preview = visibleClosingPreview(state, shift);
  const items = Object.fromEntries(visibleClosingArticles(state, shift).map(({ id }) => [id, 0]));
  let countId = '';
  for (const attempt of [1, 2]) {
    const counted = await execute(
      request,
      'submit_blind_count',
      {
        kind: 'closing',
        shiftId: shift.id,
        attempt,
        blind: true,
        closingCountMode: shift.closingCountMode,
        preview,
        cash: preview.expectedCash,
        items: { ...items, [`cup:${size.id}`]: 19 },
      },
      cashier,
    );
    countId = counted.referenceId;
  }
  await execute(
    request,
    'submit_closing',
    {
      shiftId: shift.id,
      countId,
      retained: 20000,
      sent: 0,
      verified: true,
      cashTotal: 0,
      transferTotal: 0,
    },
    cashier,
  );
  await login(page);
  await nav(page, 'Turnos');
  await page.getByRole('button', { name: /^Ver turno/ }).click();
  const closing = page.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
  await closing.getByRole('button', { name: 'Corregir este turno', exact: true }).click();
  const wizard = page.getByRole('dialog', { name: 'Corregir este turno', exact: true });
  await wizard.getByLabel('¿Qué pasó?').selectOption('opening_add');
  await wizard.getByLabel('Paquete o bolsa').selectOption(`package:${size.id}`);
  await wizard.getByLabel('Cuántos').fill('1');
  await wizard.getByRole('button', { name: 'Agregar otra cosa' }).click();
  await wizard.getByLabel('¿Qué pasó?').last().selectOption('shortage');
  await wizard.getByLabel(/^Artículo/).selectOption(`cup:${size.id}`);
  await wizard.getByLabel(/^Cantidad/).fill('1');
  await wizard.getByLabel('¿Se puede recuperar?').selectOption('no');
  await wizard.getByLabel('Nota de lo ocurrido').fill('Se abrió un paquete y faltó un vaso.');
  await expect(wizard.getByRole('columnheader', { name: 'Inventario de hoy' })).toBeVisible();
  await expect(wizard.getByText(/vaso servido con licor/)).toBeVisible();
  await wizard.getByRole('button', { name: 'Enviar para aprobación' }).click();
  await expect(wizard).toHaveCount(0);
  await expect(closing.getByText(/Pendiente de otro administrador/)).toBeVisible();
  await expect(closing.getByRole('button', { name: 'Aprobar propuesta', exact: true })).toHaveCount(0);

  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const reviewer = await context.newPage();
    await login(reviewer, 'other@test.invalid');
    await nav(reviewer, 'Revisiones');
    await reviewer.getByRole('button', { name: /^Para mí · [1-9]/ }).click();
    await reviewer.getByRole('button', { name: 'Aprobar propuesta', exact: true }).click();
    const review = reviewer.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
    await review.getByLabel(/^Motivo/).fill('Verifiqué los dos hallazgos.');
    await review.getByRole('button', { name: 'Aprobar propuesta', exact: true }).click();
    await expect(review.getByText(/Versión 1 · Aprobado/)).toBeVisible();
    const final = (await snapshot(request)).state as State;
    expect(final.shifts.find((row) => row.id === shift.id)?.v4Reviews).toMatchObject([
      { status: 'approved', by: admin.id, reviewedBy: other.id },
    ]);
    expect(final.packages.filter((row) => row.shiftId === shift.id && row.sizeId === size.id)).toHaveLength(
      1,
    );
    expect(final.requests.find((row) => row.merma?.article === `cup:${size.id}`)?.merma).toMatchObject({
      quantity: 1,
      saleValue: size.alcoholPrice,
      state: 'lost',
    });
  } finally {
    await context.close();
  }
});

test('el admin configura dulces, consulta presentaciones, busca insumos y exporta un rango colombiano', async ({
  page,
  request,
}) => {
  await login(page);
  await nav(page, 'Configuración');
  await page.locator('.main-content').getByRole('button', { name: 'Inventario', exact: true }).click();
  await page.getByRole('button', { name: 'Dulces (presentaciones)', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Dulces', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Agregar dulce', exact: true }).click();
  const form = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Agregar dulce' }) });
  await form.getByLabel('Nombre').fill('Caramelo de prueba');
  await form.getByLabel('Cuánto trae una bolsa').fill('50');
  await form.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(form).toHaveCount(0);
  const proposal = (await snapshot(request)).state.requests.find(
    (r: any) => r.change?.command.payload.action === 'candy',
  );
  await execute(request, 'resolve_change', { requestId: proposal.id, approve: true }, other);
  await page.reload();
  await nav(page, 'Inventario');
  await page.getByRole('tab', { name: 'Dulces', exact: true }).click();
  const presentations = page
    .locator('.panel')
    .filter({ has: page.getByRole('heading', { name: 'Presentaciones de dulces', exact: true }) });
  await expect(presentations.locator('.list-row').filter({ hasText: 'Caramelo de prueba' })).toBeVisible();
  await page.getByRole('tab', { name: 'Saldos', exact: true }).click();
  await page.getByRole('tab', { name: 'Insumos', exact: true }).click();
  await page.getByRole('textbox', { name: 'Buscar en todo el inventario' }).fill('pitillo');
  await expect(page.getByRole('row').filter({ hasText: 'Pitillo cuchara' })).toBeVisible();
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Registros', exact: true }).click();
  await page.getByRole('button', { name: 'Exportación', exact: true }).click();
  await page.getByLabel('Desde (día operativo)').fill('2026-10-01');
  await page.getByLabel('Hasta (día operativo)').fill('2026-11-28');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportar información', exact: true }).click();
  expect((await download).suggestedFilename()).toContain('.zip');
});
test('la pista explica la apertura y deja la propuesta para otro administrador', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v4ClosingHint: true } });
  const s = await snapshot(request),
    state = s.state as State,
    size = state.sizes[0],
    cup = 'cup:' + size.id,
    pack = 'package:' + size.id;
  for (const attempt of [1, 2])
    await execute(
      request,
      'submit_blind_count',
      {
        kind: 'closing',
        attempt,
        shiftId: ids.shift,
        closingCountMode: 'full',
        cash: 20000,
        items: Object.fromEntries(
          physicalArticles(state).map((a) => [a.id, a.id === cup ? 119 : a.id === pack ? 1 : 0]),
        ),
      },
      cashier,
    );
  await login(page);
  await page.goto('/#review?registro=' + ids.shift);
  await expect(page.getByRole('heading', { name: 'Revisión del cierre', exact: true })).toBeVisible();
  await page
    .locator('.notice.info')
    .filter({ hasText: '¿Paquete abierto sin registrar?' })
    .getByRole('button', { name: 'Agregar apertura', exact: true })
    .click();
  await page.getByLabel('Nota del admin', { exact: true }).fill('Paquete abierto sin registrar, verificado.');
  await page.getByRole('button', { name: 'Confirmar y ajustar inventario', exact: true }).click();
  await expect(
    page.getByText('Enviado a otro admin. El cierre se confirma cuando lo apruebe.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Pendiente de otro administrador/)).toBeVisible();
  const result = (await snapshot(request)).state.shifts[0].v4Reviews[0];
  expect(result.count.differences[cup]).toBe(-1);
  expect(result.count.differences[pack]).toBe(0);
});
test('Mermas muestra las cuatro cifras y Telegram permite editar el destino', async ({ page }) => {
  await login(page);
  await nav(page, 'Revisiones');
  await page.getByRole('button', { name: 'Pérdidas y recuperaciones', exact: true }).click();
  await expect(page.getByText('Pérdida neta', { exact: true })).toBeVisible();
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Avisos', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enviar mensaje de prueba', exact: true })).toBeVisible();
  await page.screenshot({
    path: '.local/v4-telegram-' + String(page.viewportSize()?.width) + '.png',
    fullPage: true,
  });
});

test('el reinicio de mermas separa el historial del conteo vigente', async ({ page, request }) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { v4: true, v4LossReset: true } });
  await login(page);
  await nav(page, 'Revisiones');
  await page.getByRole('button', { name: 'Pérdidas y recuperaciones', exact: true }).click();
  const total = page.locator('.stat').filter({ hasText: 'Pérdidas al costo' });
  await expect(total).toContainText('100');
  await expect(total).not.toContainText('700');
  await expect(page.getByRole('button', { name: 'Conciliar', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Conciliar', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Ver historial anterior al reinicio' }).click();
  await expect(page.getByRole('heading', { name: /Historial anterior al reinicio/ })).toBeVisible();
  await expect(total).toContainText('700');
  await expect(page.getByRole('button', { name: 'Conciliar', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Volver al conteo vigente' }).click();
  await expect(total).toContainText('100');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await nav(page, 'Revisiones');
  await page.getByRole('button', { name: 'Pérdidas y recuperaciones', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ver historial anterior al reinicio' })).toBeVisible();
  await expect(total).toContainText('100');
});

test('el empleado ve las cantidades anunciadas y confirma solo lo que llegó bueno', async ({
  page,
  request,
}) => {
  await execute(request, 'create_shipment', {
    from: 'Medellín',
    supplier: 'Recepción v4',
    items: [{ article: 'coronita', quantity: 1000, unitCost: 3000 }],
    notes: 'Costo privado',
  });
  await login(page, 'caja@test.invalid');
  await nav(page, 'Mostrador');
  await expect(page.getByText(/Viene mercancía/)).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.getByRole('button', { name: 'Necesita internet', exact: true })).toBeDisabled();
  await expect(page.getByText(/Viene mercancía/)).toBeVisible();
  await page.context().setOffline(false);
  await nav(page, 'Compras y gastos');
  const panel = page
    .locator('.panel')
    .filter({ has: page.getByRole('heading', { name: 'Recibir mercancía', exact: true }) });
  await panel.getByRole('button', { name: 'Recibir', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Vienen 1000');
  await expect(dialog).not.toContainText('Costo privado');
  await dialog.getByLabel('Llegaron bien', { exact: true }).fill('980');
  await dialog.getByLabel('Dañados', { exact: true }).fill('10');
  await dialog.getByLabel('Fotos del daño').setInputFiles('public/dexter.jpg');
  await dialog.getByRole('combobox').selectOption('lost');
  await dialog.getByLabel('Nota', { exact: true }).fill('Diez unidades no llegaron');
  await dialog.getByRole('button', { name: 'Revisar resumen', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('Llegaron bien 980 · Dañados 10 · Faltan 10');
  await dialog.getByRole('button', { name: 'Confirmar recepción', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const s = (await snapshot(request)).state as State;
  expect(s.receipts[0]).toMatchObject({
    items: { coronita: 990 },
    damaged: { coronita: 10 },
    missing: { coronita: 'lost' },
  });
  expect(
    s.stock
      .filter((m) => m.reason === 'receipt' && m.article === 'coronita')
      .reduce((n, m) => n + m.quantity, 0),
  ).toBe(980);
});

test('Versus ofrece subir de 12 a 16 y aplica automáticamente la campaña', async ({ page, request }) => {
  await execute(request, 'save_promotion', {
    name: 'Versus de prueba',
    effect: 'upgrade',
    steps: 1,
    versus: { a: ids.flavor, b: ids.plain },
    delivery: 'schedule',
    checkoutText: '',
    startsAt: new Date(Date.now() - 60000).toISOString(),
    endsAt: new Date(Date.now() + 600000).toISOString(),
  });
  await login(page, 'caja@test.invalid');
  await nav(page, 'Mostrador');
  await page.getByRole('button', { name: 'Mini 12 onzas', exact: true }).click();
  await page.locator('.flavor-card').filter({ hasText: 'Sabor de prueba con licor' }).click();
  await page.getByRole('button', { name: 'Cambiar a 16', exact: true }).click();
  await expect(page.locator('.cart-line-head small').first()).toContainText('16 oz · Con licor');
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  await page.getByRole('button', { name: 'Cobrar y entregar', exact: true }).click();
  await expect(page.getByText(/Venta registrada/)).toBeVisible();
  const s = (await snapshot(request)).state as State;
  const sale = s.orders[0];
  expect(s.sizes.find((size) => size.id === sale.lines[0].sizeId)?.ounces).toBe(16);
  expect(sale.total).toBe(s.sizes.find((size) => size.ounces === 12)!.alcoholPrice);
  expect(sale.lines[0].appliedRules?.[0].promotion.versus).toEqual({ a: ids.flavor, b: ids.plain });
});

test('el arqueo global cuenta máquinas y paquetes, conserva el primer intento y activa la referencia con otro admin', async ({
  page,
  request,
  browser,
}) => {
  await execute(request, 'start_audit', { shiftId: ids.shift, mode: 'full', global: true });
  await login(page, 'caja@test.invalid');
  await nav(page, 'Mi turno');
  for (const attempt of [1, 2]) {
    await page.getByRole('button', { name: 'Contar arqueo global', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', {
        name: attempt === 1 ? 'Arqueo global a ciegas' : 'Segundo arqueo global',
      }),
    ).toBeVisible();
    if (attempt === 1) await expect(dialog.getByText(/Debería haber/)).toHaveCount(0);
    else await expect(dialog.getByText(/Debería haber.*20.000/)).toBeVisible();
    await dialog.getByLabel('Efectivo contado', { exact: false }).fill('20.000');
    for (const input of await dialog.getByRole('spinbutton').all()) await input.fill('4');
    for (const select of await dialog.getByRole('combobox').all()) await select.selectOption('0.5');
    await dialog.getByRole('button', { name: 'Enviar arqueo' }).click();
    await expect(dialog).toHaveCount(0);
  }
  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const reviewer = await context.newPage();
    await login(reviewer);
    await nav(reviewer, 'Revisiones');
    await reviewer
      .locator('[aria-label="Categorías de revisión"]')
      .getByRole('button', { name: /^Inventario/ })
      .click();
    await reviewer.getByRole('button', { name: 'Revisar arqueo', exact: true }).click();
    const dialog = reviewer.getByRole('dialog');
    await dialog.getByText('Ver conteos anteriores', { exact: true }).click();
    await expect(dialog.getByText('Primer conteo a ciegas', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: /nueva referencia/ })).toHaveCount(0);
    await dialog.getByLabel('Motivo de la revisión').fill('Existencias y niveles verificados físicamente.');
    await dialog.getByRole('button', { name: 'Confirmar y ajustar inventario', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await snapshot(request)).state.settings[0].v5?.activatedAt).toBeFalsy();
    // E1-04: la referencia se propone aparte en Configuración y la aprueba otro administrador.
    await nav(reviewer, 'Configuración');
    await reviewer.locator('.main-content').getByRole('button', { name: 'Inventario', exact: true }).click();
    await reviewer.getByRole('button', { name: 'Referencia de inventario', exact: true }).click();
    await expect(reviewer.getByText('Cambiar la referencia es una decisión grande')).toBeVisible();
    await reviewer.getByLabel('Arqueo global aprobado').selectOption({ index: 1 });
    await reviewer.getByLabel('Entiendo lo que reinicia').check();
    await reviewer.getByRole('button', { name: 'Proponer referencia', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await snapshot(request)).state.requests.find(
            (r: any) => r.status === 'pending' && r.change?.command.payload.action === 'inventory_reference',
          )?.id,
      )
      .toBeTruthy();
    expect((await snapshot(request)).state.settings[0].v5?.activatedAt).toBeFalsy();
    const proposal = (await snapshot(request)).state.requests.find(
      (r: any) => r.status === 'pending' && r.change?.command.payload.action === 'inventory_reference',
    );
    await execute(request, 'resolve_change', { requestId: proposal.id, approve: true }, other);
    const final = (await snapshot(request)).state;
    expect(final.settings[0].v5.activatedAt).toBeTruthy();
    expect(final.counts.filter((c: any) => c.global && !c.revisesId)).toHaveLength(2);
    await nav(reviewer, 'Inventario');
    await reviewer.getByRole('button', { name: 'Abrir paquete de dulces', exact: true }).click();
    await reviewer.getByRole('dialog').getByLabel('Cintas', { exact: true }).fill('1');
    await reviewer
      .getByRole('dialog')
      .getByRole('button', { name: 'Registrar aperturas', exact: true })
      .click();
    await expect(reviewer.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(async () =>
        (await snapshot(request)).state.bags.some((b: any) => b.candyLot?.candyId === 'supply:cintas'),
      )
      .toBe(true);
  } finally {
    await context.close();
  }
});

test('el pedido reservado por otro equipo se muestra en consulta', async ({ page, request }) => {
  const result = await execute(
    request,
    'create_order',
    { lines: [{ sizeId: (await snapshot(request)).state.sizes[0].id, flavorId: ids.flavor, quantity: 1 }] },
    cashier,
  );
  const reserve = await request.post(gateway + '/order-lease', {
    headers,
    data: { orderId: result.referenceId, action: 'acquire' },
  });
  expect((await reserve.json()).allowed).toBe(true);
  await login(page, 'caja@test.invalid');
  await page.getByRole('button', { name: 'Ver pedidos abiertos', exact: true }).click();
  await page.locator('.open-order-picker button').filter({ hasText: cashier.name }).click();
  await expect(
    page.getByText('Este pedido lo está editando Administrador de prueba. Se muestra en consulta.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cobrar y entregar', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Abrir otro pedido', exact: true })).toBeVisible();
});
