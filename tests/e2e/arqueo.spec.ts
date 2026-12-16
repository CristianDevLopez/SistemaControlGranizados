import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { admin, cashier, cmd, ids, other } from '../support/fixture.ts';
import { defaultAuditArticles } from '../../src/domain/operational-audit.ts';
import type { Actor, CommandType } from '../../src/domain/types.ts';
import { pending, seedOutbox } from '../support/outbox.ts';
import { enterVisibleClosing, submitCashDistribution } from '../support/visible-closing.ts';

async function nav(page: Page, name: string) {
  await expect(page.locator('.app-shell')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}

async function enterCashier(page: Page) {
  await page.goto('/');
  await expect(page.getByLabel('Usuario', { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const response = await fetch('http://127.0.0.1:5180/dexter/test-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'caja@test.invalid' }),
    });
    const data = await response.json();
    await new Promise<void>((resolve, reject) => {
      const opening = indexedDB.open('dexter-v1');
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result,
          tx = db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({ key: 'device', value: data.device });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  });
  await page.getByLabel('Usuario', { exact: true }).fill('caja');
  await page.getByLabel('PIN', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

async function enterAdmin(page: Page, email = 'admin@test.invalid') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page.getByLabel('Correo electrónico').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

const server = 'http://127.0.0.1:5180';
function headers(actor: Actor) {
  return {
    authorization: 'Bearer ' + actor.id,
    'x-device-id': actor.deviceId,
    'x-device-token': 'test-device-token',
  };
}
async function command(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor = admin,
) {
  const response = await request.post(server + '/dexter/commands', {
    headers: headers(actor),
    data: {
      commands: [
        cmd(type, payload, actor, {
          shiftId: payload.shiftId as string | undefined,
          at: new Date().toISOString(),
        }),
      ],
    },
  });
  expect(response.ok()).toBeTruthy();
  const { results } = await response.json();
  return results[0];
}
async function snapshot(request: APIRequestContext, actor = admin) {
  return (await request.get(server + '/dexter/snapshot', { headers: headers(actor) })).json();
}
async function fillAudit(page: Page, cash?: string) {
  const form = page.getByRole('dialog', { name: /^Arqueo (?:a ciegas|· Segundo conteo)$/ });
  await expect(form).toBeVisible();
  for (const input of await form.getByRole('spinbutton').all()) await input.fill('0');
  if (cash !== undefined) await form.getByLabel(/Efectivo contado/).fill(cash);
  for (const input of await form.getByRole('checkbox').all()) await input.check();
  return form;
}

test('el primer conteo es a ciegas y el recuento de cierre muestra lo esperado', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset');
  const snapshot = page.waitForResponse(
    (response) => response.url().endsWith('/dexter/snapshot') && response.ok(),
  );
  await enterCashier(page);
  const data = await (await snapshot).json();
  expect(data.state.counts).toEqual([]);
  expect(data.state.payments).toEqual([]);
  expect(data.state.shifts[0]).not.toHaveProperty('base');
  await nav(page, 'Mi turno');
  await page.getByRole('button', { name: 'Cerrar turno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Cierre de caja', exact: true });
  const submit = dialog.getByRole('button', { name: 'Enviar primer conteo' });
  await expect(submit).toBeVisible();
  await expect(dialog.getByRole('columnheader', { name: 'Debería haber' })).toHaveCount(0);
  await expect(dialog).toContainText('Paquetes cerrados');
  await expect(dialog).not.toContainText(/Bolsas selladas|Coronitas/);
  await dialog.getByLabel('Efectivo', { exact: true }).fill('0');
  for (const input of await dialog.getByRole('spinbutton').all()) await input.fill('0');
  await submit.click();
  const recount = page.getByRole('dialog', { name: 'Cierre de caja · Segundo conteo', exact: true });
  await expect(recount.getByRole('columnheader', { name: 'Debería haber' })).toBeVisible();
  await expect(recount.getByLabel('Efectivo', { exact: true })).toHaveValue('0');
});

test('el admin inicia el arqueo completo, el cajero cuenta a ciegas y el admin revisa el corte original', async ({
  page,
  context,
  browser,
  request,
}, testInfo) => {
  test.setTimeout(60000);
  await request.post('http://127.0.0.1:5180/reset');
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  await page.getByRole('button', { name: 'Arqueo', exact: true }).click();
  const setup = page.getByRole('dialog', { name: 'Arqueo', exact: true });
  await expect(setup.getByLabel('Momento')).toHaveValue('in_shift');
  await setup.getByRole('button', { name: 'Iniciar arqueo', exact: true }).click();
  const adminCount = page.getByRole('dialog', { name: 'Arqueo a ciegas' });
  await expect(adminCount).toBeVisible();
  await adminCount.getByRole('button', { name: 'Cancelar', exact: true }).click();
  const snapshot = await (
    await request.get('http://127.0.0.1:5180/dexter/snapshot', {
      headers: {
        authorization: `Bearer ${admin.id}`,
        'x-device-id': admin.deviceId,
        'x-device-token': 'test-device-token',
      },
    })
  ).json();
  const itemCount = defaultAuditArticles(snapshot.state).length;
  await page.getByRole('button', { name: 'Turno actual', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Presentar arqueo y reanudar', exact: true })).toBeVisible();

  // Otro contexto conserva separadas la identidad y la sesión de caja.
  const cashierContext = await browser.newContext({
    viewport: context.pages()[0].viewportSize() ?? undefined,
    userAgent: testInfo.project.use.userAgent,
    isMobile: testInfo.project.use.isMobile,
    hasTouch: testInfo.project.use.hasTouch,
  });
  try {
    const cash = await cashierContext.newPage();
    await enterCashier(cash);
    await nav(cash, 'Mi turno');
    await expect(cash.getByRole('button', { name: 'Iniciar arqueo sorpresa', exact: true })).toHaveCount(0);
    await cash.getByRole('button', { name: 'Presentar arqueo', exact: true }).click();
    const form = cash.getByRole('dialog');
    await expect(form.getByRole('spinbutton')).toHaveCount(itemCount);
    await expect(form.getByRole('spinbutton', { name: /Neveras/ })).toBeVisible();
    for (const input of await form.getByRole('spinbutton').all()) await input.fill('0');
    await expect(form).not.toContainText('Esperado');
    await form.getByRole('textbox', { name: 'Efectivo contado *', exact: true }).fill('21.000');
    await expect(
      form.getByLabel('Transferencias verificadas · Cuenta de prueba *', { exact: true }),
    ).toHaveCount(0);
    await form.getByRole('spinbutton', { name: /Vasos · 12 oz/ }).fill('3');
    expect(await cash.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await cash.screenshot({ path: testInfo.outputPath('arqueo-cajero.png'), fullPage: true });
    await form.getByRole('button', { name: 'Enviar arqueo', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(cash.getByRole('button', { name: 'Revisar conteo', exact: true })).toHaveCount(0);
    await expect(cash.getByRole('button', { name: 'Presentar arqueo', exact: true })).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
    await nav(page, 'Revisiones');
    await page
      .getByLabel('Categorías de revisión')
      .getByRole('button', { name: /^Inventario ·/ })
      .click();
    const review = page
      .locator('.request-card')
      .filter({ has: page.getByRole('heading', { name: 'Arqueo por aprobar', exact: true }) });
    // E1-03: el admin programó el arqueo pero lo contó el cajero, así que puede revisarlo.
    await expect(review).not.toContainText('Debe revisarla otro admin');
    await expect(review.getByRole('button', { name: 'Rechazar', exact: true })).toBeVisible();
    await expect(review).toContainText('Corte del conteo');
    const cashRow = review
      .getByRole('row')
      .filter({ has: page.getByRole('rowheader', { name: 'Efectivo', exact: true }) });
    await expect(cashRow).toContainText('21.000');
    await expect(cashRow).toContainText('20.000');
    await expect(cashRow.getByRole('cell').last()).toContainText('1.000');
    const cups = review.getByRole('row').filter({ hasText: 'Vasos · 12 oz' });
    await expect(cups.getByRole('cell').nth(0)).toHaveText('3');
    await expect(cups.getByRole('cell').nth(1)).toHaveText('0');
    await expect(review.locator('tbody tr')).toHaveCount(itemCount + 1);
    await page.screenshot({ path: testInfo.outputPath('arqueo-admin.png'), fullPage: true });
  } finally {
    await cashierContext.close();
  }
});

test('programa una apertura completa y permite proponer un ajuste de inventario desde el conteo', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset', { data: { emptyCash: true } });
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  const legacy = await command(request, 'start_audit', { when: 'next_opening', mode: 'full' });
  expect(legacy.status).toBe('accepted');
  await page.reload();
  await nav(page, 'Turno y caja');
  await expect(page.getByText('Arqueo programado para apertura', { exact: true })).toBeVisible();
  const dialog = page.getByRole('dialog');

  await page.getByRole('button', { name: 'Iniciar caja', exact: true }).click();
  await dialog.getByLabel('Base inicial', { exact: false }).fill('12.000');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Conteo de apertura' })).toBeVisible();
  await expect(dialog.getByRole('spinbutton', { name: /Líquido ·/ })).toHaveCount(0);
  await dialog.getByRole('textbox', { name: 'Efectivo contado *', exact: true }).fill('12.000');
  await expect(dialog.getByLabel('Saldo de apertura · Cuenta de prueba *', { exact: true })).toHaveCount(0);
  for (const field of await dialog.getByRole('spinbutton').all()) await field.fill('0');
  await dialog.getByRole('spinbutton', { name: 'Coronitas' }).fill('3');
  await dialog.getByRole('button', { name: 'Enviar conteo' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Volver a contar la apertura' }).click();
  await dialog.getByRole('textbox', { name: 'Efectivo contado *', exact: true }).fill('12.000');
  for (const field of await dialog.getByRole('spinbutton').all()) await field.fill('0');
  await dialog.getByRole('spinbutton', { name: 'Coronitas' }).fill('3');
  await dialog.getByRole('button', { name: 'Enviar conteo' }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Arqueo', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cerrar y contar caja' })).toHaveCount(0);
  await nav(page, 'Turnos');
  await page.getByRole('button', { name: /^Ver turno/ }).click();
  await page
    .getByRole('button', { name: /^Revisar conteo/ })
    .last()
    .click();
  const adjustment = page.getByRole('dialog').last();
  await adjustment.getByRole('button', { name: 'Ajustar inventario al conteo' }).click();
  await expect(adjustment.getByRole('spinbutton', { name: /Coronitas/ })).toHaveValue('3');
  await adjustment.getByLabel('Motivo del ajuste').fill('Inventario de entrega verificado por los socios.');
  await adjustment.getByLabel('Verifiqué las cantidades físicas actuales').check();
  const proposalResponse = page.waitForResponse(
    (entry) =>
      entry.url().endsWith('/dexter/commands') &&
      entry.request().postData()?.includes('adjust_count_inventory') === true,
  );
  await adjustment.getByRole('button', { name: 'Proponer ajuste de inventario' }).click();
  const proposal = (await (await proposalResponse).json()).results[0];
  expect(proposal.approvalPending).toBe(true);
  await expect(adjustment).not.toContainText('Inventario ajustado por');
  const approver = { ...other, deviceId: admin.deviceId };
  const response = await request.post('http://127.0.0.1:5180/dexter/commands', {
    headers: {
      authorization: `Bearer ${approver.id}`,
      'x-device-id': approver.deviceId,
      'x-device-token': 'test-device-token',
    },
    data: {
      commands: [
        cmd('resolve_change', { requestId: proposal.referenceId, approve: true }, approver, {
          at: new Date().toISOString(),
          shiftId: undefined,
        }),
      ],
    },
  });
  expect((await response.json()).results[0].status).toBe('accepted');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  await nav(page, 'Turnos');
  await page.getByRole('button', { name: /^Ver turno/ }).click();
  await page
    .getByRole('button', { name: /^Revisar conteo/ })
    .last()
    .click();
  await expect(adjustment).toContainText('Inventario ajustado por');
  const coronitas = adjustment.getByRole('row').filter({ hasText: 'Coronitas' });
  // La revisión conserva el esperado y la diferencia del conteo original.
  await expect(coronitas.getByRole('cell').nth(1)).toContainText('Existencia confirmada: 3');
  await expect(coronitas.getByRole('cell').nth(2)).toHaveText('0 unidades');
  await expect(coronitas.getByRole('cell').nth(3)).toHaveText('3');
  const final = await (
    await request.get('http://127.0.0.1:5180/dexter/snapshot', {
      headers: {
        authorization: `Bearer ${admin.id}`,
        'x-device-id': admin.deviceId,
        'x-device-token': 'test-device-token',
      },
    })
  ).json();
  expect(
    final.state.stock
      .filter((m: { article: string }) => m.article === 'coronita')
      .reduce((sum: number, m: { quantity: number }) => sum + m.quantity, 0),
  ).toBe(3);
  await expect(adjustment.getByRole('button', { name: 'Ajustar inventario al conteo' })).toHaveCount(0);
});

test('V64-09 Inventario abre un global sin turno y conserva el corte para el segundo administrador', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  await enterAdmin(page);
  await nav(page, 'Inventario');
  await page.getByRole('button', { name: 'Arqueo', exact: true }).click();
  const setup = page.getByRole('dialog', { name: 'Arqueo', exact: true });
  await expect(setup.getByLabel('Momento')).toHaveValue('without_shift');
  await setup.getByLabel('Alcance').selectOption('global');
  await expect(setup.getByText(/Incluye todo lo del Predeterminado/)).toBeVisible();
  await setup.getByRole('button', { name: 'Iniciar arqueo', exact: true }).click();
  const audit = await fillAudit(page, '0');
  await expect(audit.getByLabel(/Nivel estimado/).first()).toBeVisible();
  await expect(audit.getByLabel(/Bolsa abierta con resto/).first()).toBeVisible();
  await expect(audit.getByLabel(/Paquetes cerrados/).first()).toBeVisible();
  for (const select of await audit.getByRole('combobox').all()) await select.selectOption({ index: 1 });
  await audit.getByRole('button', { name: 'Enviar arqueo' }).click();
  await expect(audit).toHaveCount(0);
  const state = (await snapshot(request)).state;
  const count = state.counts.find((entry: { auditMoment?: string }) => entry.auditMoment === 'without_shift');
  expect(count).toMatchObject({ auditScope: 'global', global: true });
  expect(count.cutoffAt).toBeTruthy();
  expect(count.shiftId).toBeUndefined();
  const decision = {
    requestId: state.requests.at(-1).id,
    approve: true,
    notes: 'Conteo ficticio verificado.',
  };
  expect((await command(request, 'resolve_request', decision)).code).toBe('FORBIDDEN');
  await nav(page, 'Revisiones');
  await page.getByRole('button', { name: /^Inventario ·/ }).click();
  await page.getByRole('button', { name: 'Ver arqueo', exact: true }).click();
  const detail = page.getByRole('dialog', { name: 'Detalle del arqueo global' });
  await expect(detail.getByRole('button', { name: /^Confirmar/ })).toHaveCount(0);
  await detail.getByRole('button', { name: 'Cerrar', exact: true }).click();

  const reviewContext = await page.context().browser()!.newContext({ viewport: page.viewportSize() });
  try {
    const reviewer = await reviewContext.newPage();
    await enterAdmin(reviewer, 'other@test.invalid');
    await nav(reviewer, 'Revisiones');
    const openReview = reviewer.getByRole('button', { name: 'Revisar arqueo', exact: true });
    await openReview.focus();
    await openReview.press('Enter');
    const review = reviewer.getByRole('dialog', { name: 'Revisar arqueo global' });
    await expect(review.getByRole('columnheader', { name: 'Conteo del admin' })).toBeVisible();
    await expect(review.getByRole('button', { name: 'Cerrar', exact: true })).toBeFocused();
    await reviewer.keyboard.press('Escape');
    await expect(openReview).toBeFocused();
    await openReview.click();
    const article = 'coronita';
    const editedAmount = count.items[article] + 2;
    await review
      .getByRole('spinbutton', { name: /Conteo del admin · .*Coronita/i })
      .fill(String(editedAmount));
    await review.getByRole('radio', { name: 'Mantener el inventario actual' }).check();
    await expect(review.getByRole('checkbox', { name: /nueva referencia/ })).toHaveCount(0);
    await review.getByLabel('Motivo de la revisión').fill('Corrección verificada con la planilla.');
    await review.getByRole('button', { name: 'Confirmar sin ajustar inventario' }).click();
    await expect(review).toHaveCount(0);
    const confirmed = (await snapshot(request)).state;
    expect(confirmed.stock).toEqual(state.stock);
    expect(confirmed.bags).toEqual(state.bags);
    expect(confirmed.counts.find((entry: { id: string }) => entry.id === count.id)).toEqual(count);
    expect(confirmed.requests.find((entry: { id: string }) => entry.id === decision.requestId)).toMatchObject(
      {
        status: 'approved',
        reviewedBy: other.id,
        globalAuditReview: { adjustInventory: false, items: { [article]: editedAmount } },
      },
    );
    await reviewer.getByRole('button', { name: /^Inventario ·/ }).click();
    await reviewer.getByLabel('Estado de la solicitud').selectOption('all');
    await reviewer.getByRole('button', { name: 'Ver arqueo', exact: true }).click();
    const reviewed = reviewer.getByRole('dialog', { name: 'Detalle del arqueo global' });
    await expect(
      reviewed
        .getByRole('row', { name: /Coronita/i })
        .getByRole('cell')
        .last(),
    ).toHaveText(String(editedAmount));
  } finally {
    await reviewContext.close();
  }
});

test('V64-09 el próximo cierre obliga a presentar el alcance programado antes del cuadre', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { v4: true } });
  const scheduled = await command(request, 'start_audit', {
    when: 'next_closing',
    scope: 'custom',
    cash: false,
    items: ['coronita'],
  });
  expect(scheduled.status).toBe('accepted');
  await enterCashier(page);
  await nav(page, 'Mi turno');
  await expect(page.getByRole('button', { name: 'Arqueo', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Cerrar turno', exact: true }).click();
  const audit = await fillAudit(page);
  await expect(audit).toContainText('Próximo cierre');
  await expect(audit.getByRole('spinbutton')).toHaveCount(1);
  await expect(audit.getByLabel(/Efectivo contado/)).toHaveCount(0);
  expect((await snapshot(request, cashier)).state.settings[0].auditRequest).not.toHaveProperty(
    'expectedItems',
  );
  await audit.getByRole('button', { name: 'Enviar arqueo' }).click();
  await expect(audit).toHaveCount(0);
  await page.getByRole('button', { name: 'Cerrar turno', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Cierre de caja', exact: true })).toBeVisible();
  const state = (await snapshot(request)).state;
  expect(state.settings[0].nextClosingAudit).toBeUndefined();
  expect(state.counts.at(-1)).toMatchObject({
    auditMoment: 'next_closing',
    auditScheduleId: scheduled.referenceId,
    items: { coronita: 0 },
  });
});

test('V64-09 la caja recibe la sorpresa a ciegas y el servidor conserva un pedido pendiente hasta terminar', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  await request.post(server + '/reset', { data: { v4: true } });
  await enterCashier(page);
  await nav(page, 'Mi turno');
  const access = page.getByRole('button', { name: 'Presentar arqueo', exact: true });
  await expect(access).toHaveCount(0);
  const scheduled = await command(request, 'start_audit', {
    when: 'surprise',
    scope: 'custom',
    cash: false,
    items: ['coronita'],
    scheduledAt: new Date(Date.now() + 3250).toISOString(),
  });
  expect(scheduled.status).toBe('accepted');
  await page.reload();
  await nav(page, 'Mi turno');
  await expect(access).toBeVisible({ timeout: 20000 });
  const orderId = crypto.randomUUID();
  const before = await snapshot(request);
  const sizeId = before.state.sizes[0].id;
  const queued = cmd(
    'create_order',
    {
      orderId,
      offline: true,
      lines: [{ flavorId: ids.flavor, sizeId, quantity: 1 }],
    },
    cashier,
    { at: new Date().toISOString(), branchId: before.branch.id, sequence: 9001 },
  );
  const sendQueued = async () => {
    const response = await request.post(server + '/dexter/commands', {
      headers: headers(cashier),
      data: { commands: [queued] },
    });
    return (await response.json()).results[0];
  };
  const blocked = page.waitForResponse(
    (response) =>
      response.url().endsWith('/dexter/commands') && !!response.request().postData()?.includes(queued.id),
  );
  await seedOutbox(page, [pending(queued)]);
  expect((await (await blocked).json()).results[0]).toMatchObject({
    code: 'AUDIT_ACTIVE',
    status: 'conflict',
  });
  await expect
    .poll(async () =>
      page.evaluate(async (id) => {
        const db = indexedDB.open('dexter-v1');
        return new Promise<string | undefined>((resolve, reject) => {
          db.onerror = () => reject(db.error);
          db.onsuccess = () => {
            const result = db.result.transaction('outbox', 'readonly').objectStore('outbox').get(id);
            result.onsuccess = () => {
              db.result.close();
              resolve(result.result?.status);
            };
            result.onerror = () => {
              db.result.close();
              reject(result.error);
            };
          };
        });
      }, queued.id),
    )
    .toBe('pending');
  await access.click();
  const audit = await fillAudit(page);
  await expect(audit).toContainText('Sorpresa');
  await expect(audit).not.toContainText('Esperado');
  await audit.getByRole('button', { name: 'Enviar arqueo' }).click();
  await expect(audit).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await snapshot(request)).state.orders.filter((order: { id: string }) => order.id === orderId).length,
      { timeout: 15000 },
    )
    .toBe(1);
  expect(await sendQueued()).toMatchObject({ status: 'accepted', referenceId: orderId });
  expect(
    (await snapshot(request)).state.orders.filter((order: { id: string }) => order.id === orderId),
  ).toHaveLength(1);
});

test('V64-09 la próxima apertura muestra solo lo solicitado y conserva el recuento ciego', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  const scheduled = await command(request, 'start_audit', {
    when: 'next_opening',
    scope: 'custom',
    cash: false,
    items: ['coronita'],
  });
  const requested = await command(request, 'request_shift', {}, cashier);
  const authorized = await command(
    request,
    'authorize_shift',
    { shiftId: requested.referenceId, base: 12000 },
    other,
  );
  expect(authorized.status).toBe('accepted');
  await enterCashier(page);
  await nav(page, 'Mi turno');
  const access = page.getByRole('button', { name: 'Presentar arqueo de apertura', exact: true });
  await access.click();
  const audit = await fillAudit(page);
  await expect(audit).toContainText('Próxima apertura');
  await expect(audit.getByRole('spinbutton')).toHaveCount(1);
  await audit.getByRole('spinbutton').fill('2');
  await audit.getByRole('button', { name: 'Enviar arqueo' }).click();
  await expect(audit).toHaveCount(0);
  await access.click();
  await expect(audit).toHaveAccessibleName('Arqueo · Segundo conteo');
  await expect(audit).not.toContainText('Esperado');
  const second = await fillAudit(page);
  await second.getByRole('spinbutton').fill('2');
  await second.getByRole('button', { name: 'Enviar arqueo' }).click();
  await expect(second).toHaveCount(0);
  const state = (await snapshot(request)).state;
  expect(state.settings[0].nextOpeningAudit).toBeUndefined();
  expect(state.counts.slice(-2)).toMatchObject([
    { auditScheduleId: scheduled.referenceId, blindAttempt: 1 },
    { auditScheduleId: scheduled.referenceId, blindAttempt: 2 },
  ]);
  expect(state.shifts[0].blindOpening.status).toBe('review');
});

test('E-15 la próxima apertura suma vasos y paquetes al tanque programado', async ({
  page,
  browser,
  request,
}, testInfo) => {
  test.setTimeout(90000);
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  const configured = await command(request, 'v4', {
    action: 'inventory_configure',
    machines: [
      { id: 'tanque-licor', name: 'Tanque de prueba', flavorId: ids.flavor, liters: 12, marks: [1, 3, 5] },
    ],
  });
  expect(configured.status).toBe('accepted');
  if (configured.approvalPending) {
    expect(
      (await command(request, 'resolve_change', { requestId: configured.referenceId, approve: true }, other))
        .status,
    ).toBe('accepted');
  }
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  const launch = page.getByRole('button', { name: 'Arqueo', exact: true });
  await launch.focus();
  await page.keyboard.press('Enter');
  const setup = page.getByRole('dialog', { name: 'Arqueo', exact: true });
  await expect(setup).toBeVisible();
  expect(await setup.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(setup).toHaveCount(0);
  await expect(launch).toBeFocused();
  await launch.click();
  await setup.getByLabel('Momento').selectOption('next_opening');
  await setup.getByLabel('Alcance').selectOption('custom');
  await setup.getByLabel('Contar efectivo').uncheck();
  await setup.getByRole('checkbox', { name: /Niveles de tanques · Sabor de prueba con licor/ }).check();
  await setup.getByRole('button', { name: 'Guardar programación' }).click();
  await expect(setup).toHaveCount(0);
  await expect(
    page.getByText('Niveles de tanques · Sabor de prueba con licor', { exact: true }),
  ).toBeVisible();
  const requested = await command(request, 'request_shift', {}, cashier);
  expect(
    (await command(request, 'authorize_shift', { shiftId: requested.referenceId, base: 20000 }, other))
      .status,
  ).toBe('accepted');

  const cashierContext = await browser.newContext({
    viewport: page.viewportSize() ?? undefined,
    userAgent: testInfo.project.use.userAgent,
    isMobile: testInfo.project.use.isMobile,
    hasTouch: testInfo.project.use.hasTouch,
  });
  try {
    const cash = await cashierContext.newPage();
    await enterCashier(cash);
    await nav(cash, 'Mi turno');
    const access = cash.getByRole('button', { name: 'Presentar arqueo de apertura', exact: true });
    for (const attempt of [1, 2]) {
      await access.click();
      const audit = await fillAudit(cash);
      await expect(audit.getByRole('spinbutton', { name: /Vasos · 12 oz/ })).toBeVisible();
      await expect(audit.getByRole('spinbutton', { name: /Paquetes · 12 oz/ })).toBeVisible();
      await expect(audit.getByRole('combobox', { name: /Nivel estimado/ })).toHaveCount(1);
      await audit.getByLabel(/Nivel estimado/).selectOption('between:0');
      await audit.getByLabel(/Bolsa abierta con resto/).selectOption('0.5');
      expect(await cash.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (attempt === 1) await cash.screenshot({ path: testInfo.outputPath('arqueo-tanque.png') });
      await audit.getByRole('button', { name: 'Enviar arqueo', exact: true }).click();
      await expect(audit).toHaveCount(0);
    }
  } finally {
    await cashierContext.close();
  }
  await page.reload();
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión')
    .getByRole('button', { name: /^Inventario ·/ })
    .click();
  const review = page
    .locator('.request-card')
    .filter({ has: page.getByRole('heading', { name: 'Arqueo por aprobar', exact: true }) });
  await expect(review.getByText(/Tanque de prueba · Entre raya 1 y 2 · 67,63 oz/)).toBeVisible();
  await expect(
    review.getByText(/Bolsa abierta con resto · Sabor de prueba con licor · Más o menos la mitad/),
  ).toBeVisible();
});

test('A-10 Contar apertura vuelve a abrir el global rechazado', async ({ page, request }) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  await command(request, 'start_audit', { when: 'next_opening', scope: 'global' });
  const requested = await command(request, 'request_shift', {}, cashier);
  expect(
    (await command(request, 'authorize_shift', { shiftId: requested.referenceId, base: 12000 }, other))
      .status,
  ).toBe('accepted');
  const active = (await snapshot(request)).state.settings[0].auditRequest;
  const values = {
    action: 'submit_audit',
    auditId: active.id,
    shiftId: requested.referenceId,
    cash: 12000,
    items: Object.fromEntries(active.countFields.map(({ id }: { id: string }) => [id, 0])),
    machineLevels: Object.fromEntries(active.tanks.map(({ id }: { id: string }) => [id, 0])),
    openBagLevels: Object.fromEntries(active.openBags.map(({ id }: { id: string }) => [id, 0])),
  };
  expect((await command(request, 'v4', { ...values, attempt: 1 }, cashier)).status).toBe('accepted');
  const first = (await snapshot(request)).state;
  if (first.settings[0].auditRequest)
    expect((await command(request, 'v4', { ...values, attempt: 2 }, cashier)).status).toBe('accepted');
  const current = (await snapshot(request)).state;
  const auditReview = current.requests.find(
    (item: { referenceId: string }) => item.referenceId === current.counts.at(-1).id,
  );
  expect(
    (
      await command(
        request,
        'resolve_request',
        { requestId: auditReview.id, approve: false, notes: 'Hay que volver a contar' },
        other,
      )
    ).status,
  ).toBe('accepted');
  await enterCashier(page);
  await nav(page, 'Mi turno');
  await page.getByRole('button', { name: 'Contar apertura', exact: true }).click();
  const audit = await fillAudit(page, '12.000');
  await expect(audit).toContainText('Próxima apertura · Global');
  await expect(audit.getByLabel(/Nivel estimado/).first()).toBeVisible();
  await expect(audit.getByLabel(/Paquetes · 12 oz/)).toBeVisible();
});

test('E1-02 termina la revisión de una apertura que un arqueo aprobado ya resolvió', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { v4: true, stuckOpening: true } });
  await enterAdmin(page);
  await nav(page, 'Turnos');
  await page.getByRole('button', { name: /^Ver turno/ }).click();
  await expect(page.getByText('Apertura sin terminar')).toBeVisible();
  // Antes este botón seguía visible y respondía "La apertura ya fue autorizada".
  await expect(
    page.getByRole('button', { name: 'Dejar vender sin ajustar inventario', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Terminar revisión de apertura', exact: true }).click();
  const dialog = page.getByRole('dialog').last();
  await dialog.getByLabel('Nota').fill('El arqueo de apertura ya se aprobó en Revisiones.');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(
    page.getByText('Revisión de apertura terminada. No se movió inventario ni plata.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Terminar revisión de apertura', exact: true })).toHaveCount(
    0,
  );
  const snapshot = await request.get(server + '/dexter/snapshot', { headers: headers(admin) });
  const shift = (await snapshot.json()).state.shifts.find(
    (item: { status: string }) => item.status === 'open',
  );
  expect(shift.blindOpening).toMatchObject({ status: 'reviewed', review: { by: admin.id } });
});

test('E1-07 el botón que abre el turno y pide la base se llama "Autorizar turno"', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  await command(request, 'request_shift', {}, cashier);
  await enterAdmin(page);
  await nav(page, 'Revisiones');
  await expect(page.getByRole('button', { name: 'Autorizar turno', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Autorizar apertura', exact: true })).toHaveCount(0);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Autorizar turno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Autorizar turno', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Base inicial', { exact: false }).fill('12.000');
  await dialog.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Autorizar turno', exact: true })).toHaveCount(0);
});

test('un admin anula una solicitud de turno equivocada y se puede pedir otra', async ({ page, request }) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  await command(request, 'request_shift', {}, cashier);
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Anular turno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Anular turno', exact: true });
  await expect(dialog).toContainText('Sirve aunque ya tenga el conteo de apertura.');
  await dialog.getByLabel('Motivo', { exact: false }).fill('Lo pidió la persona equivocada');
  await dialog.getByRole('button', { name: 'Anular turno', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Autorizar turno', exact: true })).toHaveCount(0);
  const snapshot = await request.get(server + '/dexter/snapshot', { headers: headers(admin) });
  const shifts = (await snapshot.json()).state.shifts as { status: string; rejectionNotes?: string }[];
  expect(shifts.at(-1)).toMatchObject({
    status: 'rejected',
    rejectionNotes: 'Turno anulado: Lo pidió la persona equivocada',
  });
  expect((await command(request, 'request_shift', {}, cashier)).status).toBe('accepted');
});

test('la ventana de anular explica por qué no se puede anular un turno con ventas', async ({
  page,
  request,
}) => {
  await request.post(server + '/reset', { data: { v4: true } });
  const before = (await snapshot(request)).state;
  const open = before.shifts.find((s: { status: string }) => s.status === 'open');
  const sale = await command(
    request,
    'create_order',
    {
      orderId: crypto.randomUUID(),
      lines: [{ flavorId: ids.flavor, sizeId: before.sizes[0].id, quantity: 1 }],
    },
    cashier,
  );
  expect(sale).toMatchObject({ status: 'accepted' });
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Anular turno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Anular turno', exact: true });
  await expect(dialog.getByRole('alert')).toContainText('Este turno no se puede anular.');
  await expect(dialog.getByLabel(/Motivo/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Entendido', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await snapshot(request)).state.shifts.find((s: { id: string }) => s.id === open.id).status).toBe(
    'open',
  );
});

test('un admin cierra en ausencia el turno con ventas de un cajero que no está', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  await request.post(server + '/reset', { data: { v4: true } });
  const before = (await snapshot(request)).state;
  const open = before.shifts.find((s: { status: string }) => s.status === 'open');
  const sale = await command(
    request,
    'create_order',
    {
      orderId: crypto.randomUUID(),
      lines: [{ flavorId: ids.flavor, sizeId: before.sizes[0].id, quantity: 1 }],
    },
    cashier,
  );
  expect(sale).toMatchObject({ status: 'accepted' });
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Cerrar en ausencia', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Cerrar turno en ausencia', exact: true });
  await expect(dialog).toContainText('ya no puede vender ni cerrar');
  await dialog.getByLabel('Quién cuenta en el local').fill('Cajero de apoyo');
  await dialog.getByLabel('Motivo').fill('El cajero no volvió al local');
  await dialog.getByRole('button', { name: 'Tomar el cierre', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/Cierre en ausencia de .* · cuenta Cajero de apoyo/)).toBeVisible();
  const blocked = await command(
    request,
    'create_order',
    {
      orderId: crypto.randomUUID(),
      lines: [{ flavorId: ids.flavor, sizeId: before.sizes[0].id, quantity: 1 }],
    },
    cashier,
  );
  expect(blocked.status).not.toBe('accepted');
  await page.getByRole('button', { name: 'Cerrar y contar caja', exact: true }).click();
  await enterVisibleClosing(page, '0', {});
  await submitCashDistribution(page, '0');
  const state = (await snapshot(request)).state;
  expect(state.shifts.find((s: { id: string }) => s.id === open.id)).toMatchObject({
    status: 'closed',
    cashierId: cashier.id,
    absentClosing: { by: admin.id, countedBy: 'Cajero de apoyo' },
  });
  expect(
    state.counts.some(
      (c: { kind: string; shiftId: string; by: string }) =>
        c.kind === 'closing' && c.shiftId === open.id && c.by === admin.id,
    ),
  ).toBe(true);
  // Quien cerró en ausencia no aprueba su propio cierre: lo hace otro admin.
  const own = await command(request, 'v4', { action: 'closing_proposal', shiftId: open.id });
  expect(own).toMatchObject({ status: 'conflict', message: 'Otro administrador debe revisar el cierre.' });
});

test('anula un turno abierto sin conteo y asigna otro principal con un admin', async ({ page, request }) => {
  await request.post(server + '/reset', { data: { emptyCash: true, v4: true } });
  const shiftId = (await command(request, 'request_shift', {}, cashier)).referenceId;
  expect((await command(request, 'authorize_shift', { shiftId, base: 0 })).status).toBe('accepted');
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  const cancel = page.getByRole('button', { name: 'Anular turno', exact: true });
  await cancel.focus();
  await cancel.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Anular turno', exact: true });
  await dialog.getByLabel(/Motivo/).fill('Solicitud equivocada y caja sin ventas');
  await dialog.getByRole('button', { name: 'Anular turno', exact: true }).press('Enter');
  await expect(dialog).toHaveCount(0);
  expect((await snapshot(request)).state.shifts.find((s: { id: string }) => s.id === shiftId)).toMatchObject({
    status: 'rejected',
    cancellation: { wasOpen: true },
  });
  await nav(page, 'Configuración');
  await page.getByRole('button', { name: 'Equipo', exact: true }).click();
  await page.getByRole('button', { name: 'Dispositivos', exact: true }).click();
  const assign = page.getByRole('button', { name: 'Asignar como principal' }).first();
  await assign.focus();
  await assign.press('Enter');
  const confirmation = page.getByRole('dialog', { name: 'Asignar equipo principal' });
  const agree = confirmation.getByRole('checkbox');
  await agree.focus();
  await agree.press('Space');
  await expect(agree).toBeChecked();
  await confirmation.getByRole('button', { name: 'Asignar ahora' }).press('Enter');
  await expect(confirmation).toHaveCount(0);
  const devices = (await snapshot(request)).devices.filter((d: { primary: boolean }) => d.primary);
  expect(devices).toHaveLength(1);
  expect(devices[0].id).not.toBe(cashier.deviceId);
});

test('E1-03 quien programó el arqueo lo puede revisar si lo contó el cajero', async ({ page, request }) => {
  await request.post(server + '/reset', { data: { v4: true } });
  expect(
    (
      await command(request, 'start_audit', {
        when: 'in_shift',
        scope: 'custom',
        shiftId: ids.shift,
        cash: false,
        items: ['coronita'],
      })
    ).status,
  ).toBe('accepted');
  const active = (await snapshot(request)).state.settings[0].auditRequest;
  expect(
    (
      await command(
        request,
        'v4',
        {
          action: 'submit_audit',
          auditId: active.id,
          shiftId: active.shiftId,
          attempt: 1,
          items: { coronita: 0 },
        },
        cashier,
      )
    ).status,
  ).toBe('accepted');
  await enterAdmin(page);
  await nav(page, 'Revisiones');
  await page
    .getByLabel('Categorías de revisión')
    .getByRole('button', { name: /^Inventario ·/ })
    .click();
  const review = page
    .locator('.request-card')
    .filter({ has: page.getByRole('heading', { name: 'Arqueo por aprobar', exact: true }) });
  await expect(review).toBeVisible();
  await expect(review.getByText('Debe revisarla otro admin', { exact: true })).toHaveCount(0);
  await expect(review.getByRole('button', { name: 'Rechazar', exact: true })).toBeVisible();
});

test('E1-09 quien inició el arqueo en turno lo quita antes de que lo cuenten y la caja vuelve a vender', async ({
  page,
  request,
}) => {
  await request.post('http://127.0.0.1:5180/reset');
  await enterAdmin(page);
  await nav(page, 'Turno y caja');
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  await page.getByRole('button', { name: 'Arqueo', exact: true }).click();
  const setup = page.getByRole('dialog', { name: 'Arqueo', exact: true });
  await expect(setup.getByLabel('Momento')).toHaveValue('in_shift');
  await setup.getByRole('button', { name: 'Iniciar arqueo', exact: true }).click();
  const adminCount = page.getByRole('dialog', { name: 'Arqueo a ciegas' });
  await expect(adminCount).toBeVisible();
  await adminCount.getByRole('button', { name: 'Cancelar', exact: true }).click();
  expect((await snapshot(request)).state.settings[0].auditId).toBeTruthy();

  // En Acciones, debajo del botón Arqueo.
  const notice = page.locator('.notice').filter({ hasText: 'En curso · Ahora en turno' });
  await expect(notice).toContainText('la caja no vende por la app');
  await expect(notice.getByRole('button', { name: 'Quitar arqueo', exact: true })).toBeVisible();
  // En Turno actual, debajo de "Arqueo en curso", que es donde lo busca el admin.
  await page.getByRole('button', { name: 'Turno actual', exact: true }).click();
  const current = page.locator('.notice').filter({ hasText: 'Arqueo en curso.' });
  await current.getByRole('button', { name: 'Quitar arqueo', exact: true }).click();
  await expect(page.getByText('Arqueo quitado. La caja vuelve a vender normal.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Presentar arqueo y reanudar', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Quitar arqueo', exact: true })).toHaveCount(0);
  const state = (await snapshot(request)).state;
  expect(state.settings[0].auditId).toBeFalsy();
  expect(state.requests.filter((r: { type: string }) => r.type === 'difference')).toHaveLength(0);
  await page.getByRole('button', { name: 'Acciones', exact: true }).click();
  await expect(page.locator('.notice').filter({ hasText: 'En curso · Ahora en turno' })).toHaveCount(0);
});
