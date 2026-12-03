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

test('edita la nómina desde Compras y gastos y el segundo admin decide en Revisiones', async ({
  page,
  browser,
  request,
}) => {
  const expenseId = await execute(
    request,
    'expense',
    {
      source: 'treasury',
      locationId: ids.location,
      category: 'Personal fijo (salario)',
      amount: 590000,
      supplier: 'Nómina de prueba',
      notes: 'Pago ficticio',
    },
    admin,
  );
  await execute(request, 'approve_expense', { expenseId, approve: true }, other);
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
  test.setTimeout(70000);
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
  await form.getByLabel('Categoría').selectOption('Vasos y desechables');
  await form.getByLabel('Artículo 1').selectOption(article);
  await form.getByLabel('Cantidad 1').fill('2');
  await form.getByLabel('Costo unitario 1').fill('5.000');
  await form.getByLabel('Motivo de la corrección').fill('Mercancía local no incluida en el conteo');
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
    await expect(reviewer.getByText(/Cierre · .* Paquetes · .* · 0 → -2/)).toBeVisible();
    await reviewer.getByLabel('¿Cuándo entra al inventario?').selectOption('approval');
    await expect(
      reviewer.getByText('El ingreso al aprobar conserva las diferencias de los conteos ya registrados.'),
    ).toBeVisible();
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    const inventory = stockBalances(state)[article] ?? 0;
    await expect
      .poll(async () => stockBalances((await snapshot(request)).state)[article])
      .toBe(inventory + 2);
    const approved = (await snapshot(request)).state;
    expect(approved.shifts[0].status).toBe('closed');
    expect(cashExpected(approved, ids.shift)).toBe(expected);

    await page.goto('/#purchases');
    await navigate(page, 'Compras y gastos');
    const row = page.getByRole('row', { name: /Vasos de prueba/ });
    await expect(row.getByText('Convertido en compra')).toBeVisible();
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    const purchase = page.getByRole('dialog', { name: 'Corregir compra' });
    await purchase.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('void');
    await expect(purchase.getByText(/Si la plata sí salió, no lo anules/)).toBeVisible();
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
    await expect(row.getByRole('button', { name: 'Corregir', exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Corregir', exact: true }).click();
    await purchase.getByRole('combobox', { name: 'Corrección', exact: true }).selectOption('to_expense');
    await purchase.getByLabel('Categoría').selectOption('Aseo');
    await purchase.getByLabel('Motivo de la corrección').fill('La mercancía se registró por error');
    await purchase.getByRole('button', { name: 'Ver vista previa' }).click();
    await purchase.getByRole('button', { name: 'Enviar corrección' }).click();
    await reviewer.reload();
    await reviewer.getByRole('button', { name: /^Otros admins ·/ }).click();
    await reviewer.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await expect.poll(async () => stockBalances((await snapshot(request)).state)[article]).toBe(inventory);
    expect(cashExpected((await snapshot(request)).state, ids.shift)).toBe(expected);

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
