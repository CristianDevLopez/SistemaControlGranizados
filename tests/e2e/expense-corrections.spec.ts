import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { admin, cashier, cmd, ids, other } from '../support/fixture.ts';
import {
  cashExpected,
  locationBalance,
  stockBalances,
  visibleClosingPreview,
} from '../../src/domain/engine.ts';
import type { Actor, CommandType, State } from '../../src/domain/types.ts';

const server = 'http://127.0.0.1:5180';
const gateway = server + '/dexter';
const headers = (actor = admin) => ({
  authorization: 'Bearer ' + actor.id,
  'x-device-id': actor.deviceId,
  'x-device-token': 'test-device-token',
});

async function snapshot(request: APIRequestContext): Promise<{ state: State; branch: { id: string } }> {
  return (await request.get(gateway + '/snapshot', { headers: headers() })).json();
}
async function execute(
  request: APIRequestContext,
  type: CommandType,
  payload: Record<string, unknown>,
  actor: Actor,
) {
  const { state, branch } = await snapshot(request);
  const command = cmd(type, payload, actor, {
    at: new Date().toISOString(),
    branchId: branch.id,
    configVersion: state.settings[0].version,
  });
  const r = await (
    await request.post(gateway + '/commands', { headers: headers(actor), data: { commands: [command] } })
  ).json();
  expect(r.results[0].status, JSON.stringify(r)).toBe('accepted');
  return r.results[0].referenceId as string;
}
async function login(page: Page, actor = admin) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Administrador', exact: true }).click();
  await page
    .getByLabel('Correo electrónico')
    .fill(actor.id === other.id ? 'other@test.invalid' : 'admin@test.invalid');
  await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

test('caja conserva acceso al turno sin ver controles de corrección administrativa', async ({ page }) => {
  await page.goto('/');
  // Una apertura anticipada de IndexedDB crearía la base vacía antes de la migración de Dexie.
  await expect
    .poll(() =>
      page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === 'dexter-v1')),
    )
    .toBe(true);
  await page.evaluate(async (base) => {
    const response = await fetch(base + '/dexter/test-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'caja@test.invalid' }),
    });
    const { device } = await response.json();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('dexter-v1');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({ key: 'device', value: device });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, server);
  await page.getByLabel('Usuario', { exact: true }).fill('caja');
  await page.getByLabel('PIN', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await navigate(page, 'Mi turno');
  await expect(page.getByRole('button', { name: 'Registrar gasto', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Corregir', exact: true })).toHaveCount(0);
});

test('A-18 y A-20 corrige mercancía recibida por tandas con un faltante definitivo', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(90000);
  const { state } = await snapshot(request);
  const old = 'package:' + state.sizes[0].id;
  const replacement = 'package:' + state.sizes[1].id;
  const supplier = 'Proveedor ficticio por tandas';
  const shipmentId = await execute(
    request,
    'create_shipment',
    {
      from: 'Medellín',
      paidWith: 'treasury',
      locationId: ids.location,
      supplier,
      items: [{ article: old, quantity: 10, unitCost: 1000 }],
    },
    admin,
  );
  for (const [good, missing] of [
    [2, 'later'],
    [3, 'lost'],
  ] as const)
    await execute(
      request,
      'v4',
      {
        action: 'receive',
        shipmentId,
        notes: 'Parte del pedido no llegó',
        lines: { [old]: { good, missing } },
      },
      admin,
    );
  const receipts = (await snapshot(request)).state.receipts;
  await execute(
    request,
    'v4',
    {
      action: 'review_receipt',
      receiptId: receipts.at(-1)!.id,
      article: old,
      good: 0,
      notes: 'Faltante definitivo',
    },
    other,
  );
  const reviewed = (await snapshot(request)).state;
  expect(reviewed.receipts).toEqual(receipts);
  expect(reviewed.audit.find((row) => row.receiptReview?.receiptId === receipts.at(-1)!.id)).toMatchObject({
    by: other.id,
    receiptReview: { article: old, good: 0, notes: 'Faltante definitivo' },
  });

  await login(page);
  await navigate(page, 'Compras y gastos');
  await page
    .getByRole('row', { name: new RegExp(supplier) })
    .getByRole('button', { name: 'Corregir', exact: true })
    .click();
  const correction = page.getByRole('dialog', { name: 'Corregir compra' });
  await correction.getByRole('combobox', { name: 'Artículo', exact: true }).selectOption(replacement);
  await correction.getByRole('spinbutton', { name: 'Cantidad', exact: true }).fill('3');
  await correction.getByLabel('Motivo de la corrección').fill('El paquete registrado era de otro tamaño.');
  await correction.getByRole('button', { name: 'Ver vista previa' }).click();
  await expect(correction.getByText(/3 paquetes de vasos/).first()).toBeVisible();
  await correction.getByRole('button', { name: 'Enviar corrección' }).click();
  await expect(correction).toHaveCount(0);

  const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const reviewer = await context.newPage();
    await login(reviewer, other);
    await review(reviewer);
    await expect(
      reviewer.getByText('La mercancía corregida conserva las fechas de recepción.'),
    ).toBeVisible();
    await expect(reviewer.getByLabel('¿Cuándo entra al inventario?')).toHaveCount(0);
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect.poll(async () => stockBalances((await snapshot(request)).state)[replacement]).toBe(3);

    await page.reload();
    await navigate(page, 'Compras y gastos');
    await page
      .getByRole('row', { name: new RegExp(supplier) })
      .getByRole('button', { name: 'Corregir', exact: true })
      .click();
    await correction.getByRole('spinbutton', { name: 'Cantidad', exact: true }).fill('10');
    await correction.getByLabel('Motivo de la corrección').fill('La factura registra diez paquetes.');
    await correction.getByRole('button', { name: 'Ver vista previa' }).click();
    await expect(correction.getByText(/2 paquetes de vasos/).first()).toBeVisible();
    await correction.getByRole('button', { name: 'Enviar corrección' }).click();
    await expect(correction).toHaveCount(0);
    await reviewer.reload();
    await review(reviewer);
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect.poll(async () => stockBalances((await snapshot(request)).state)[replacement]).toBe(5);
    const after = (await snapshot(request)).state;
    expect(stockBalances(after)[old]).toBe(0);
    const moves = after.stock.filter((row) => row.referenceId === shipmentId && row.article === replacement);
    expect(moves).toHaveLength(4);
    expect(
      receipts.map((receipt) =>
        moves.filter((row) => row.at === receipt.at).reduce((total, row) => total + row.quantity, 0),
      ),
    ).toEqual([2, 3]);
    expect(after.receipts).toEqual(receipts);
    expect(after.requests.filter((row) => row.merma?.receiptId === receipts.at(-1)!.id)).toEqual(
      reviewed.requests.filter((row) => row.merma?.receiptId === receipts.at(-1)!.id),
    );
  } finally {
    await context.close();
  }
});
for (const existingSize of [false, true])
  test(`A-18 y A-20 reclasifica cuatro paquetes entre las tandas, tamaño existente=${existingSize}`, async ({
    page,
    browser,
    request,
  }) => {
    test.setTimeout(90000);
    const { state } = await snapshot(request);
    const old = 'package:' + state.sizes[0].id;
    const replacement = 'package:' + state.sizes[1].id;
    const supplier = 'Tienda ficticia de reclasificación';
    const shipmentId = await execute(
      request,
      'create_shipment',
      {
        from: 'Medellín',
        paidWith: 'treasury',
        locationId: ids.location,
        supplier,
        items: [
          { article: old, quantity: 10, unitCost: 1000 },
          ...(existingSize ? [{ article: replacement, quantity: 2, unitCost: 1000 }] : []),
        ],
      },
      admin,
    );
    for (const good of [3, 7])
      await execute(
        request,
        'v4',
        {
          action: 'receive',
          shipmentId,
          lines: {
            [old]: { good, missing: 'later' },
            ...(existingSize ? { [replacement]: { good: good === 3 ? 2 : 0, missing: 'later' } } : {}),
          },
        },
        admin,
      );
    const receipts = (await snapshot(request)).state.receipts;
    await login(page);
    await navigate(page, 'Compras y gastos');
    await page
      .getByRole('row', { name: new RegExp(supplier) })
      .getByRole('button', { name: 'Corregir', exact: true })
      .click();
    const correction = page.getByRole('dialog', { name: 'Corregir compra' });
    await correction.getByRole('spinbutton', { name: 'Cantidad', exact: true }).first().fill('6');
    if (!existingSize) await correction.getByRole('button', { name: 'Agregar artículo' }).click();
    await correction
      .getByRole('combobox', { name: 'Artículo', exact: true })
      .last()
      .selectOption(replacement);
    await correction
      .getByRole('spinbutton', { name: 'Cantidad', exact: true })
      .last()
      .fill(existingSize ? '6' : '4');
    await correction.getByRole('textbox', { name: 'Costo unitario', exact: true }).last().fill('1.000');
    await correction.getByLabel('Motivo de la corrección').fill('Cuatro paquetes eran de otro tamaño.');
    await correction.getByRole('button', { name: 'Ver vista previa' }).click();
    await expect(correction.getByText(/Entran al inventario.*4 paquetes/)).toBeVisible();
    await correction.getByRole('button', { name: 'Enviar corrección' }).click();
    await expect(correction).toHaveCount(0);

    const context = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    try {
      const reviewer = await context.newPage();
      await login(reviewer, other);
      await review(reviewer);
      await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
      await expect
        .poll(async () => stockBalances((await snapshot(request)).state)[replacement])
        .toBe(existingSize ? 6 : 4);
      const after = (await snapshot(request)).state;
      expect(stockBalances(after)).toMatchObject({ [old]: 6, [replacement]: existingSize ? 6 : 4 });
      expect(after.receipts).toEqual(receipts);
      expect(
        receipts.map(({ at }) =>
          after.stock
            .filter((row) => row.referenceId === shipmentId && row.article === replacement && row.at === at)
            .reduce((sum, row) => sum + row.quantity, 0),
        ),
      ).toEqual([1, 3]);
    } finally {
      await context.close();
    }
  });

async function navigate(page: Page, name: string) {
  await expect(page.locator('.app-shell')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) {
    await menu.click();
    await expect(page.locator('.sidebar')).toHaveClass(/mobile-open/);
  }
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
async function review(page: Page) {
  await page.goto('/#review');
  await page.getByRole('button', { name: /^Otros admins ·/ }).click();
}
test.beforeEach(async ({ request }) => {
  expect((await request.post(server + '/reset', { data: { v4: true } })).ok()).toBe(true);
});

test('edita un gasto histórico de nómina y el segundo admin decide en Revisiones', async ({
  page,
  browser,
  request,
}) => {
  const reset = await request.post(server + '/reset', {
    data: {
      v4: true,
      historicalExpenses: [
        {
          id: crypto.randomUUID(),
          by: admin.id,
          approvedBy: other.id,
          status: 'approved',
          at: new Date().toISOString(),
          source: 'treasury',
          locationId: ids.location,
          category: 'Personal fijo (salario)',
          amount: 590000,
          supplier: 'Nómina de prueba',
          notes: 'Pago ficticio',
        },
      ],
    },
  });
  expect(reset.ok()).toBe(true);
  const original = locationBalance((await snapshot(request)).state, ids.location);
  await login(page);
  await navigate(page, 'Compras y gastos');
  const row = page.getByRole('row', { name: /Nómina de prueba/ });
  await row.getByRole('button', { name: 'Corregir', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Corregir gasto' });
  await edit.getByLabel('Monto pagado').fill('490.000');
  await edit.getByLabel('Motivo de la corrección').fill('Importe corregido con el soporte ficticio');
  await edit.getByRole('button', { name: 'Ver vista previa' }).click();
  await expect(edit.getByText(/590.000.*490.000/)).toBeVisible();
  await edit.getByRole('button', { name: 'Enviar corrección' }).click();
  await expect(row.getByRole('button', { name: 'Corrección pendiente' })).toBeVisible();
  expect(locationBalance((await snapshot(request)).state, ids.location)).toBe(original);
  await row.getByRole('button', { name: 'Corrección pendiente' }).click();
  const own = page.getByRole('dialog', { name: 'Historial de correcciones' });
  await expect(own.getByRole('button', { name: 'Aprobar', exact: true })).toHaveCount(0);
  await expect(own.getByText('Otro administrador debe aprobar tu corrección.')).toBeVisible();

  const reviewerContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const reviewer = await reviewerContext.newPage();
    await login(reviewer, other);
    await review(reviewer);
    await expect(reviewer.getByText('Motivo · Importe corregido con el soporte ficticio')).toBeVisible();
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect
      .poll(async () => locationBalance((await snapshot(request)).state, ids.location))
      .toBe(original + 100000);
  } finally {
    await reviewerContext.close();
  }
});

test('convierte, rechaza, revierte y anula desde compras o desde un turno cerrado', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(90000);
  const expenseId = await execute(
    request,
    'expense',
    {
      source: 'cash',
      category: 'Otros',
      nature: 'Gasto',
      behavior: 'Variable',
      amount: 10000,
      supplier: 'Vasos de prueba',
      notes: 'Se pagó en efectivo',
    },
    cashier,
  );
  await execute(request, 'approve_expense', { expenseId, approve: true }, admin);
  const { state } = await snapshot(request);
  const article = 'package:' + state.sizes[0].id;
  const secondArticle = 'coronita';
  const expected = cashExpected(state, ids.shift);
  const closing = visibleClosingPreview(state, state.shifts[0]);
  const counted = await execute(
    request,
    'submit_blind_count',
    {
      kind: 'closing',
      shiftId: ids.shift,
      attempt: 1,
      blind: true,
      closingCountMode: state.shifts[0].closingCountMode,
      cash: expected,
      preview: closing,
      items: closing.expectedItems,
    },
    cashier,
  );
  const beforeClose = (await snapshot(request)).state.shifts[0];
  await execute(
    request,
    'submit_closing',
    {
      shiftId: ids.shift,
      countId: beforeClose.closingCountId ?? counted,
      retained: expected,
      sent: 0,
      verified: true,
      cashTotal: 0,
      transferTotal: 0,
    },
    cashier,
  );
  await login(page);
  await page.goto('/#review?registro=' + ids.shift);
  const shift = page.getByRole('dialog', { name: 'Revisión del cierre', exact: true });
  await expect(shift.getByText('Compras y gastos del turno')).toBeVisible();
  await shift.getByRole('button', { name: 'Corregir', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Corregir gasto' });
  await form.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('to_purchase');
  await expect(form.getByRole('option', { name: 'Convertir en compra' })).toBeAttached();
  await expect(form.getByText('Gasto registrado', { exact: true })).toBeVisible();
  await form.getByLabel('Categoría de compra').selectOption('Vasos y desechables');
  const articles = form.getByRole('combobox', { name: 'Artículo', exact: true });
  const quantities = form.getByRole('spinbutton', { name: 'Cantidad', exact: true });
  const costs = form.getByRole('textbox', { name: 'Costo unitario', exact: true });
  const add = form.getByRole('button', { name: 'Agregar artículo' });
  await articles.first().selectOption(article);
  await quantities.first().fill('2');
  await expect(form.getByText(/2 paquetes de vasos de/)).toBeVisible();
  await costs.first().fill('3.000');
  await add.click();
  await articles.nth(1).selectOption('nevera');
  await costs.nth(1).fill('1.000');
  await add.click();
  await articles.nth(2).selectOption(secondArticle);
  await costs.nth(2).fill('4.000');
  await form.getByRole('button', { name: 'Eliminar artículo' }).nth(1).click();
  await expect(costs.nth(1)).toHaveValue(/4\.?000/);
  await form.getByLabel('Motivo de la corrección').fill('Mercancía local no incluida en el conteo');
  await costs.nth(1).fill('3.000');
  await form.getByRole('button', { name: 'Ver vista previa' }).click();
  await expect(form.getByRole('alert')).toHaveText(
    'Los artículos deben sumar exactamente el monto del gasto.',
  );
  await costs.nth(1).fill('4.000');
  await form.getByRole('button', { name: 'Ver vista previa' }).click();
  await form.getByRole('button', { name: 'Volver a editar' }).click();
  await expect(articles.nth(1)).toHaveValue(secondArticle);
  await form.getByRole('button', { name: 'Ver vista previa' }).click();
  await form.getByRole('button', { name: 'Enviar corrección' }).click();
  await expect(shift.getByRole('button', { name: 'Corrección pendiente' })).toBeVisible();
  expect((await snapshot(request)).state.shipments).toHaveLength(0);

  const reviewerContext = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const reviewer = await reviewerContext.newPage();
    await login(reviewer, other);
    await review(reviewer);
    await expect(reviewer.getByText('Diferencias en conteos posteriores')).toBeVisible();
    await expect(reviewer.getByText(/Cierre · .* Paquetes · .* 0 → -2/)).toBeVisible();
    await reviewer.getByLabel('¿Cuándo entra al inventario?').selectOption('approval');
    await expect(
      reviewer.getByText('No cambian las diferencias de los conteos ya registrados.'),
    ).toBeVisible();
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    const inventory = stockBalances(state)[article] ?? 0;
    await expect
      .poll(async () => stockBalances((await snapshot(request)).state)[article])
      .toBe(inventory + 2);
    const approved = (await snapshot(request)).state;
    const converted = approved.shipments.find((purchase) => purchase.expenseId === expenseId);
    expect(converted?.items).toEqual([
      { article, quantity: 2, unitCost: 3000 },
      { article: secondArticle, quantity: 1, unitCost: 4000 },
    ]);
    expect(
      approved.stock
        .filter((move) => move.referenceId === converted?.id && move.reason === 'expense_purchase')
        .map(({ article, quantity }) => ({ article, quantity }))
        .sort((a, b) => a.article.localeCompare(b.article)),
    ).toEqual([
      { article: secondArticle, quantity: 1 },
      { article, quantity: 2 },
    ]);
    expect(approved.shifts[0].status).toBe('closed');
    expect(cashExpected(approved, ids.shift)).toBe(expected);

    await page.goto('/#purchases');
    await navigate(page, 'Compras y gastos');
    const row = page.getByRole('row', { name: /Vasos de prueba/ });
    await expect(row.getByText('Convertido en compra')).toBeVisible();
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    const purchase = page.getByRole('dialog', { name: 'Corregir compra' });
    await purchase.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('void');
    await expect(purchase.getByText(/Si la plata sí salió, conserva el pago del turno/)).toBeVisible();
    await purchase.getByLabel('Motivo de la corrección').fill('Propuesta de anulación de ejemplo');
    await purchase.getByRole('button', { name: 'Ver vista previa' }).click();
    await purchase.getByRole('button', { name: 'Enviar corrección' }).click();
    await reviewer.reload();
    await reviewer.getByRole('button', { name: /^Otros admins ·/ }).click();
    await reviewer.getByRole('button', { name: 'Rechazar', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await snapshot(request)).state.requests.find(
            (item) => item.change?.expenseCorrection?.operation === 'void',
          )?.status,
      )
      .toBe('rejected');
    expect(stockBalances((await snapshot(request)).state)[article]).toBe(inventory + 2);

    await page.reload();
    const replacement = 'package:' + state.sizes[1].id;
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    const editArticle = purchase.getByRole('combobox', { name: 'Artículo', exact: true }).first();
    await expect(editArticle).toHaveValue(article);
    await editArticle.selectOption(replacement);
    await expect(purchase.getByRole('textbox', { name: 'Costo unitario', exact: true }).first()).toHaveValue(
      /3\.?000/,
    );
    await purchase.getByLabel('Motivo de la corrección').fill('El paquete es de otro tamaño');
    await purchase.getByRole('button', { name: 'Ver vista previa' }).click();
    await expect(purchase.getByText(/Entran al inventario/)).toBeVisible();
    await purchase.getByRole('button', { name: 'Enviar corrección' }).click();
    await reviewer.reload();
    await reviewer.getByRole('button', { name: /^Otros admins ·/ }).click();
    await reviewer.getByLabel('¿Cuándo entra al inventario?').selectOption('approval');
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect
      .poll(async () => stockBalances((await snapshot(request)).state)[replacement] ?? 0)
      .toBe((stockBalances(state)[replacement] ?? 0) + 2);
    const edited = (await snapshot(request)).state;
    expect(stockBalances(edited)[article]).toBe(inventory);
    expect(cashExpected(edited, ids.shift)).toBe(expected);

    await page.reload();
    await expect(row.getByRole('button', { name: 'Corregir', exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    await purchase.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('to_expense');
    await purchase.getByLabel('Categoría').selectOption('Aseo');
    await purchase.getByLabel('Motivo de la corrección').fill('La mercancía se registró por error');
    await purchase.getByRole('button', { name: 'Ver vista previa' }).click();
    await purchase.getByRole('button', { name: 'Enviar corrección' }).click();
    await reviewer.reload();
    await reviewer.getByRole('button', { name: /^Otros admins ·/ }).click();
    await expect(reviewer.getByLabel('¿Cuándo sale del inventario?')).toHaveCount(0);
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect
      .poll(async () => stockBalances((await snapshot(request)).state)[replacement] ?? 0)
      .toBe(stockBalances(state)[replacement] ?? 0);
    const reversed = (await snapshot(request)).state;
    expect(stockBalances(reversed)[secondArticle] ?? 0).toBe(stockBalances(state)[secondArticle] ?? 0);
    expect(cashExpected(reversed, ids.shift)).toBe(expected);

    await page.reload();
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    await form.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('void');
    await form.getByLabel('Motivo de la corrección').fill('El registro de prueba estaba duplicado');
    await form.getByRole('button', { name: 'Ver vista previa' }).click();
    await form.getByRole('button', { name: 'Enviar corrección' }).click();
    await reviewer.reload();
    await reviewer.getByRole('button', { name: /^Otros admins ·/ }).click();
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect
      .poll(async () => cashExpected((await snapshot(request)).state, ids.shift))
      .toBe(expected + 10000);
    await page.goto('/#review?registro=' + ids.shift);
    await expect(shift.getByText(/Ajustado por corrección del/)).toBeVisible();
    expect((await snapshot(request)).state.shifts[0].status).toBe('closed');
  } finally {
    await reviewerContext.close();
  }
});

test('desglosa un solo pago, vincula flete y consulta el mismo mes en Dinero', async ({ page, request }) => {
  test.setTimeout(90000);
  const registered = {
    source: 'treasury',
    locationId: ids.location,
    supplier: 'Transportador de ensayo',
    notes: 'Un solo comprobante ficticio',
  };
  const expenseId = await execute(
    request,
    'expense',
    {
      ...registered,
      category: 'Flete Medellín–Tarazá',
      amount: 500000,
    },
    admin,
  );
  const commission = await execute(
    request,
    'expense',
    {
      ...registered,
      category: 'Comisión de compra',
      amount: 380000,
    },
    admin,
  );
  const shipment = await execute(
    request,
    'create_shipment',
    {
      from: 'Medellín',
      supplier: 'Proveedor de ensayo',
      items: [{ article: 'sealed_bag:' + ids.flavor, quantity: 4, unitCost: 10000 }],
    },
    admin,
  );
  await execute(request, 'approve_expense', { expenseId, approve: true }, other);
  await execute(request, 'approve_expense', { expenseId: commission, approve: true }, other);
  const original = locationBalance((await snapshot(request)).state, ids.location);
  await login(page);
  await navigate(page, 'Compras y gastos');
  const originalRow = page.getByRole('row', { name: /Flete Medellín–Tarazá.*Transportador de ensayo/ });
  await originalRow.getByRole('button', { name: 'Corregir', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Corregir gasto' });
  await form.getByLabel('Corrección', { exact: true }).selectOption('split');
  await form.getByLabel('Categoría 1').selectOption('Flete Medellín–Tarazá');
  await form.getByLabel('Importe 1').fill('380000');
  await form.getByLabel('Categoría 2').selectOption('Mobiliario y equipos');
  await form.getByLabel('Importe 2').fill('120000');
  await form.getByLabel('Detalle 2 (opcional)').fill('Sillas y canastas de ensayo');
  await form.getByLabel('Motivo de la corrección').fill('Pago de ensayo con dos categorías');
  await form.getByRole('button', { name: 'Ver vista previa' }).click();
  await expect(form.locator('small').filter({ hasText: /Mobiliario y equipos.*120.000/ })).toBeVisible();
  await form.getByRole('button', { name: 'Enviar corrección' }).click();
  await expect(form).toHaveCount(0);
  const pending = (await snapshot(request)).state.requests.find((row) => row.referenceId === expenseId);
  expect(pending?.status).toBe('pending');
  await execute(request, 'resolve_change', { requestId: pending!.id, approve: true }, other);
  await page.reload();
  await navigate(page, 'Compras y gastos');
  const split = page.getByRole('row', { name: /Gasto desglosado.*Transportador de ensayo/ });
  await expect(split).toContainText(/500.000/);
  await expect(split).toContainText('Sillas y canastas de ensayo');
  await page.getByLabel('Categoría', { exact: true }).selectOption('Mobiliario y equipos');
  await expect(page.getByText(/Total filtrado.*120.000/)).toBeVisible();
  await page.getByRole('button', { name: 'Logística', exact: true }).click();
  await expect(page.getByText(/760.000 en logística aprobada/)).toBeVisible();
  await expect(page.getByRole('row', { name: /Sillas y canastas/ })).toHaveCount(0);
  await page
    .getByRole('row', { name: /Flete Medellín–Tarazá/ })
    .getByRole('button', { name: 'Vincular envíos' })
    .click();
  const link = page.getByRole('dialog', { name: 'Vincular logística a envíos' });
  await link.getByLabel(/Proveedor de ensayo/).check();
  await link.getByLabel('Motivo de la vinculación').fill('Envío de prueba');
  await link.getByRole('button', { name: 'Enviar a revisión' }).click();
  await expect(link).toHaveCount(0);
  const linkage = (await snapshot(request)).state.requests.find(
    (row) => row.referenceId === expenseId && row.status === 'pending',
  );
  await execute(request, 'resolve_change', { requestId: linkage!.id, approve: true }, other);
  const { state } = await snapshot(request);
  expect(locationBalance(state, ids.location)).toBe(original);
  expect(state.expenses.find((row) => row.id === expenseId)?.splits?.[0].shipmentIds).toEqual([shipment]);

  await navigate(page, 'Dinero');
  await expect(page.getByRole('button', { name: 'Saldos', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const month = await page.getByLabel('Mes', { exact: true }).inputValue();
  await page.getByRole('button', { name: 'Origen de compras y gastos', exact: true }).click();
  const origin = page.getByRole('row', { name: /Cuenta de prueba/ });
  await expect(origin).toContainText(/880.000/);
  await page.getByLabel('Mes', { exact: true }).fill('2025-01');
  await expect(origin).toHaveCount(0);
  await page.getByRole('button', { name: 'Utilidades por socio', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Utilidades por socio', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Origen de compras y gastos', exact: true }).click();
  await expect(page.getByLabel('Mes', { exact: true })).toHaveValue('2025-01');
  await expect(origin).toHaveCount(0);
  await page.getByLabel('Mes', { exact: true }).fill(month);
  await origin.getByRole('button', { name: 'Ver compras y gastos', exact: true }).click();
  await expect(page.getByLabel('Mes', { exact: true })).toHaveValue(month);
  await expect(page.getByLabel('Caja, cuenta o bolsillo')).toHaveValue(ids.location);
  await expect(page.getByText(/Total filtrado.*880.000/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Dinero oculta el importe al receptor y retira el remanente al confirmar', async ({ page, request }) => {
  const transferId = await execute(
    request,
    'execute_transfer',
    {
      to: ids.location,
      amount: 5000,
      notes: 'Remanente de cierre',
      evidenceId: ids.photo,
    },
    cashier,
  );
  await login(page);
  await navigate(page, 'Dinero');
  const pending = page.locator('.list-row').filter({ hasText: 'Remanente de cierre' });
  await expect(pending).toContainText('Desde');
  await expect(pending).toContainText('Recepción a ciegas');
  await expect(pending).not.toContainText('5.000');
  await page.getByRole('button', { name: 'Ver movimientos del mes', exact: true }).click();
  await page
    .getByRole('row', { name: /Remanente de cierre/ })
    .getByRole('button', { name: 'Confirmar', exact: true })
    .click();
  const form = page.getByRole('dialog', { name: 'Confirmar recepción' });
  await form.getByLabel('Monto recibido').fill('5000');
  await form.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(form).toHaveCount(0);
  await page.getByRole('button', { name: 'Saldos', exact: true }).click();
  await expect(page.getByText('Sin remanentes pendientes en el mes')).toBeVisible();
  expect((await snapshot(request)).state.transfers.find((item) => item.id === transferId)?.status).toBe(
    'confirmed',
  );
});
