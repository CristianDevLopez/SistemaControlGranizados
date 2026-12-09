import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { admin, cashier, cmd, ids, other } from '../support/fixture.ts';
import { cashExpected, locationBalance, visibleClosingPreview } from '../../src/domain/engine.ts';
import { previousProfitPeriod } from '../../src/domain/profit-distributions.ts';
import type { CommandType, Snapshot } from '../../src/domain/types.ts';

const origin = 'http://127.0.0.1:5180';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};

async function snapshot(request: APIRequestContext): Promise<Snapshot> {
  const response = await request.get(origin + '/dexter/snapshot', { headers });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function openMoney(page: Page, email?: string) {
  if (email) {
    await page.goto('/');
    await page.getByRole('button', { name: 'Administrador', exact: true }).click();
    await page.getByLabel('Correo electrónico').fill(email);
    await page.getByLabel('Contraseña', { exact: true }).fill('test-password-only');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  }
  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if ((page.viewportSize()?.width ?? 1280) <= 900) await menu.click();
  await page.getByRole('navigation').getByRole('button', { name: 'Dinero', exact: true }).click();
  await page.getByRole('button', { name: 'Entregas, retiros y consignaciones', exact: true }).click();
}

const dialog = (page: Page) => page.getByRole('dialog');
const profitTable = (page: Page) =>
  page.getByRole('table', { name: 'Reparto de utilidades · Noviembre 2026' });
const partner = (page: Page, person: string) =>
  profitTable(page)
    .getByRole('row')
    .filter({ has: page.getByRole('cell', { name: person, exact: true }) });

async function approve(page: Page) {
  await page.getByRole('button', { name: 'Revisar y aprobar' }).click();
  await expect(dialog(page).getByText('Ya repartido en el período')).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Aprobar reparto' }).click();
  await expect(dialog(page)).toHaveCount(0);
}

test('reparte noviembre, registra comprobantes, resuelve un reclamo y exporta el período', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(180_000);
  expect((await request.post(origin + '/reset')).ok()).toBe(true);
  const before = await snapshot(request);
  const opening = await request.post(origin + '/dexter/commands', {
    headers,
    data: {
      commands: [
        cmd(
          'save_location',
          {
            name: 'Gallo banco',
            type: 'bank',
            bank: 'Banco de prueba',
            account: '1234',
            custodianId: ids.admin,
            openingBalance: 2500000,
          },
          admin,
          {
            at: before.serverAt,
            branchId: before.branch?.id,
            configVersion: before.state.settings[0].version,
          },
        ),
      ],
    },
  });
  const account = (await opening.json()).results[0];
  expect(account.status).toBe('accepted');
  await openMoney(page, 'admin@test.invalid');
  await page.getByRole('button', { name: 'Repartir utilidades' }).click();
  await expect(dialog(page).getByLabel('Período')).toHaveValue(previousProfitPeriod(before.serverAt));
  await expect(dialog(page).getByRole('button', { name: 'Solicitar reparto' })).toBeDisabled();
  await dialog(page).getByLabel('Período').fill('2026-11');
  await dialog(page).getByRole('combobox', { name: 'Origen', exact: true }).selectOption(account.referenceId);
  await dialog(page).getByRole('button', { name: 'Partes iguales' }).click();
  await dialog(page).getByLabel('Total a repartir').fill('2.600.000');
  await dialog(page).getByRole('button', { name: 'Dividir total' }).click();
  await expect(dialog(page).getByRole('alert')).toHaveText('El total supera el saldo del origen.');
  await expect(dialog(page).getByRole('button', { name: 'Solicitar reparto' })).toBeDisabled();
  await dialog(page).getByRole('button', { name: 'Partes iguales' }).click();
  await dialog(page).getByLabel('Total a repartir').fill('2.400.000');
  await dialog(page).getByRole('button', { name: 'Dividir total' }).click();
  await dialog(page).getByRole('button', { name: 'Solicitar reparto' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await approve(page);
  await expect(page.getByText('1 de 2 aprobaciones')).toBeVisible();
  await expect(profitTable(page).getByRole('button', { name: 'Registrar entrega' })).toHaveCount(0);

  const second = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  const third = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
  try {
    const daniel = await second.newPage();
    await openMoney(daniel, 'other@test.invalid');
    await approve(daniel);
    await expect(daniel.getByText('2 de 2 aprobaciones')).toBeVisible();
    await page.reload();
    await openMoney(page);
    const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .getByRole('navigation')
      .getByRole('button', { name: /^Revisiones/ })
      .click();
    await page
      .getByLabel('Categorías de revisión')
      .getByRole('button', { name: /^Utilidades ·/ })
      .click();
    await page.getByLabel('Estado de la solicitud').selectOption('all');
    await expect(partner(page, 'Administrador de prueba')).toContainText(
      'Aprobado. Falta que Administrador de prueba registre la entrega desde Gallo banco.',
    );
    for (const person of ['Administrador de prueba', 'Otro administrador', 'Tercer administrador']) {
      const row = partner(page, person);
      await row.getByRole('button', { name: 'Registrar entrega' }).click();
      if (person === 'Administrador de prueba')
        await dialog(page).getByLabel('Nota (opcional)').fill('Entrega sin foto');
      else await dialog(page).locator('input[type=file]').setInputFiles('public/dexter.jpg');
      await dialog(page).getByRole('button', { name: 'Registrar entrega' }).click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(row).toContainText('Entregada · Listo');
    }
    await daniel.reload();
    await openMoney(daniel);
    await expect(partner(daniel, 'Otro administrador')).toContainText(/800[.\s]000/);
    await partner(daniel, 'Otro administrador').getByRole('button', { name: 'No me llegó' }).click();
    await dialog(daniel).getByLabel('Motivo').fill('El abono no aparece');
    await dialog(daniel).getByRole('button', { name: 'No me llegó' }).click();
    await expect(dialog(daniel)).toHaveCount(0);
    const jhoan = await third.newPage();
    await openMoney(jhoan, 'third@test.invalid');
    await partner(jhoan, 'Otro administrador').getByRole('button', { name: 'Sí se entregó' }).click();
    await dialog(jhoan).getByLabel('Motivo').fill('Entrega verificada');
    await dialog(jhoan).getByRole('button', { name: 'Sí se entregó' }).click();
    await expect(dialog(jhoan)).toHaveCount(0);
    const after = await snapshot(request);
    const movements = after.state.transfers.filter((line) => line.profitShare);
    expect(movements.map((line) => line.status)).toEqual(['confirmed', 'confirmed', 'confirmed']);
    expect(
      movements.every(
        (line, index) =>
          line.amount === 800000 &&
          line.from === account.referenceId &&
          (index === 0
            ? !line.evidenceId && line.profitShare?.deliveryNote === 'Entrega sin foto'
            : after.state.attachments.some(
                (item) => item.id === line.evidenceId && item.status === 'uploaded',
              )),
      ),
    ).toBe(true);
    expect(after.state.expenses).toEqual(before.state.expenses);
    expect(after.state.payments).toEqual(before.state.payments);

    await openMoney(page);
    await page.getByRole('button', { name: 'Saldos', exact: true }).click();
    await expect(page.getByText('Saldo en Gallo banco').locator('..')).toContainText(/100[.\s]000/);
    await page.getByRole('button', { name: 'Utilidades por socio', exact: true }).click();
    await expect(page.getByRole('row', { name: /Noviembre 2026/ })).toContainText(/2[.\s]400[.\s]000/);
    await page.getByRole('button', { name: 'Noviembre 2026', exact: true }).click();
    await expect(page.getByRole('listitem').filter({ hasText: 'Gallo banco' })).toHaveCount(3);
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Exportar CSV' }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe('utilidades-por-socio.csv');
    expect(await readFile((await download.path())!, 'utf8')).toContain(
      '"Noviembre 2026","Otro administrador","800000","Gallo banco"',
    );
    await page.getByRole('button', { name: 'Entregas, retiros y consignaciones', exact: true }).click();
    await page.getByRole('button', { name: 'Repartir utilidades' }).click();
    await dialog(page).getByLabel('Período').fill('2026-11');
    await dialog(page)
      .getByRole('combobox', { name: 'Origen', exact: true })
      .selectOption(account.referenceId);
    await dialog(page).getByLabel('Administrador de prueba', { exact: true }).fill('50.000');
    await dialog(page).getByRole('button', { name: 'Solicitar reparto' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Revisar y aprobar' }).click();
    await expect(dialog(page).getByText(/Total ya repartido.*2[.\s]400[.\s]000/)).toBeVisible();
    await dialog(page).getByRole('button', { name: 'Cancelar', exact: true }).click();
    await page.getByRole('button', { name: 'Anular solicitud' }).click();
    await dialog(page).getByLabel('Motivo').fill('Ya se había entregado');
    await dialog(page).getByRole('button', { name: 'Anular solicitud' }).click();
    await expect(page.getByText(/Anuló.*Ya se había entregado/)).toBeVisible();

    await jhoan.reload();
    await openMoney(jhoan);
    await partner(jhoan, 'Tercer administrador').getByRole('button', { name: 'No me llegó' }).click();
    await dialog(jhoan).getByLabel('Motivo').fill('El tercer socio reporta una entrega pendiente');
    await dialog(jhoan).getByRole('button', { name: 'No me llegó' }).click();
    await expect(dialog(jhoan)).toHaveCount(0);
    await daniel.reload();
    await openMoney(daniel);
    await partner(daniel, 'Tercer administrador')
      .getByRole('button', { name: 'Anular', exact: true })
      .click();
    await expect(dialog(daniel).getByLabel('Caja o cuenta donde se registra el reverso')).toHaveCount(0);
    await dialog(daniel).getByLabel('Motivo').fill('Verifiqué que la entrega no se hizo');
    await dialog(daniel).getByRole('button', { name: 'Anular entrega', exact: true }).click();
    await expect(dialog(daniel)).toHaveCount(0);

    const reversed = (await snapshot(request)).state;
    const oldAttempt = movements.find((line) => line.recipientId === ids.third)!;
    expect(
      reversed.transfers.find((line) => line.profitReversal?.transferId === oldAttempt.id),
    ).toMatchObject({
      to: account.referenceId,
      amount: 800000,
    });
    expect(
      reversed.transfers.find((line) => line.profitShare?.replacesAttemptId === oldAttempt.id),
    ).toMatchObject({
      from: account.referenceId,
      status: 'requested',
    });
    expect(locationBalance(reversed, account.referenceId)).toBe(900000);
  } finally {
    await Promise.all([second.close(), third.close()]);
  }
});

function fixtureCommands(request: APIRequestContext) {
  return async (type: CommandType, payload: Record<string, unknown>, actor = admin) => {
    const before = await snapshot(request);
    const command = cmd(type, payload, actor, {
      at: before.serverAt,
      branchId: before.branch?.id,
      configVersion: before.state.settings[0].version,
    });
    const response = await request.post(origin + '/dexter/commands', {
      headers: { ...headers, authorization: 'Bearer ' + actor.id, 'x-device-id': actor.deviceId },
      data: { commands: [command] },
    });
    const result = (await response.json()).results[0];
    expect(result.status, result.message).toBe('accepted');
    return result.referenceId as string;
  };
}

test('A-40 anula la entrega seguida de su devolución y deja la reentrega al custodio', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  expect((await request.post(origin + '/reset', { data: { v4: true } })).ok()).toBe(true);
  const run = fixtureCommands(request);
  const account = await run('save_location', {
    name: 'Cuenta de prueba del reparto',
    type: 'bank',
    bank: 'Banco ficticio',
    account: '5005',
    custodianId: ids.admin,
    openingBalance: 1000000,
  });
  await run('save_location', {
    name: 'Segunda cuenta de prueba',
    type: 'bank',
    bank: 'Banco ficticio',
    account: '5006',
    custodianId: ids.third,
    openingBalance: 0,
  });
  const paid = async (amount: number, correctsId?: string) => {
    const requestId = await run('profit_distribution', {
      action: 'request',
      from: account,
      period: '2026-11',
      lines: [{ recipientId: ids.other, amount }],
      ...(correctsId && { correctsId, returnsFunds: true, note: 'Devolución vinculada de prueba' }),
    });
    await run('profit_distribution', { action: 'approve', requestId }, other);
    await run('profit_distribution', { action: 'approve', requestId });
    const line = (await snapshot(request)).state.transfers.find(
      (item) => item.profitShare?.requestId === requestId,
    )!;
    await run('profit_distribution', { action: 'deliver', transferId: line.id });
    return line.id;
  };
  const delivery = await paid(800000);
  const returned = await paid(100000, delivery);
  await run(
    'profit_distribution',
    { action: 'claim', transferId: delivery, note: 'Reclamo de entrega' },
    other,
  );
  await openMoney(page, 'third@test.invalid');
  const cancelFromTable = async (table: string, action: string) => {
    await page
      .getByRole('table', { name: table })
      .getByRole('button', { name: 'Anular', exact: true })
      .click();
    await dialog(page).getByLabel('Motivo').fill('Registro ficticio verificado');
    await dialog(page).getByRole('button', { name: action, exact: true }).click();
    await expect(dialog(page)).toHaveCount(0);
  };
  await cancelFromTable('Reparto de utilidades · Noviembre 2026', 'Anular entrega');
  const netted = (await snapshot(request)).state;
  expect(netted.transfers.find((row) => row.profitReversal?.transferId === delivery)?.amount).toBe(700000);
  expect(locationBalance(netted, account)).toBe(1000000);

  await run(
    'profit_distribution',
    { action: 'claim', transferId: returned, note: 'Reclamo de devolución' },
    other,
  );
  await page.reload();
  await openMoney(page);
  await cancelFromTable('Devolución de utilidades · Noviembre 2026', 'Anular devolución');
  const final = (await snapshot(request)).state;
  expect(locationBalance(final, account)).toBe(1000000);
  expect(
    final.transfers
      .filter((row) => row.status === 'requested')
      .map((row) => row.profitShare?.replacesAttemptId),
  ).toEqual([delivery]);

  const menu = page.getByRole('button', { name: 'Abrir menú', exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole('navigation')
    .getByRole('button', { name: /^Revisiones/ })
    .click();
  await expect(page.getByRole('button', { name: /^Para mí · 0$/ })).toBeVisible();
  await expect(
    page.getByText(
      /Le toca a Administrador de prueba.*Registrar la entrega desde Cuenta de prueba del reparto/,
    ),
  ).toBeVisible();
});

test('A-40 concilia la devolución compensada después de cerrar la misma caja', async ({ page, request }) => {
  test.setTimeout(90000);
  expect((await request.post(origin + '/reset', { data: { v4: true } })).ok()).toBe(true);
  const run = fixtureCommands(request);
  const drawer = 'cash:' + ids.shift;
  const third = { ...other, id: ids.third };
  const paid = async (amount: number, correctsId?: string) => {
    const requestId = await run('profit_distribution', {
      action: 'request',
      from: drawer,
      period: '2026-11',
      lines: [{ recipientId: ids.other, amount }],
      ...(correctsId && { correctsId, returnsFunds: true, note: 'Devolución vinculada ficticia' }),
    });
    await run('profit_distribution', { action: 'approve', requestId }, other);
    await run('profit_distribution', { action: 'approve', requestId });
    const line = (await snapshot(request)).state.transfers.find(
      (item) => item.profitShare?.requestId === requestId,
    )!;
    await run('profit_distribution', { action: 'deliver', transferId: line.id }, cashier);
    await run(
      'profit_distribution',
      { action: 'claim', transferId: line.id, note: 'Reclamo ficticio' },
      other,
    );
    return line.id;
  };
  const delivery = await paid(16000);
  const returned = await paid(2000, delivery);
  await run(
    'profit_distribution',
    { action: 'resolve_claim', transferId: delivery, cancelled: true, note: 'Entrega anulada' },
    third,
  );
  const restored = (await snapshot(request)).state;
  expect(cashExpected(restored, ids.shift)).toBe(20000);
  const shift = restored.shifts.find((row) => row.id === ids.shift)!;
  const preview = visibleClosingPreview(restored, shift);
  const countId = await run(
    'submit_blind_count',
    {
      kind: 'closing',
      shiftId: ids.shift,
      attempt: 1,
      blind: true,
      closingCountMode: shift.closingCountMode,
      cash: preview.expectedCash,
      items: preview.expectedItems,
    },
    cashier,
  );
  await run(
    'submit_closing',
    { shiftId: ids.shift, countId, retained: 20000, sent: 0, verified: true, cashTotal: 0, transferTotal: 0 },
    cashier,
  );
  const closed = (await snapshot(request)).state;
  expect(closed.shifts.find((row) => row.id === ids.shift)?.status).toBe('closed');
  await openMoney(page, 'third@test.invalid');
  await page
    .getByRole('table', { name: 'Devolución de utilidades · Noviembre 2026' })
    .getByRole('button', { name: 'Anular', exact: true })
    .click();
  await expect(dialog(page).getByLabel('Caja o cuenta donde se registra el reverso')).toHaveCount(0);
  await dialog(page).getByLabel('Motivo').fill('La devolución ya quedó compensada en la misma caja');
  await dialog(page).getByRole('button', { name: 'Anular devolución', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  const final = (await snapshot(request)).state;
  expect(final.transfers.find((row) => row.id === returned)?.status).toBe('cancelled');
  expect(cashExpected(final, ids.shift)).toBe(20000);
  expect(final.shifts).toEqual(closed.shifts);
  expect(final.counts).toEqual(closed.counts);
  expect(final.transfers.filter((row) => row.profitReversal)).toEqual(
    closed.transfers.filter((row) => row.profitReversal),
  );
});

test('A-40 espera el arqueo y registra el reverso en la caja de destino una sola vez', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  expect((await request.post(origin + '/reset', { data: { v4: true } })).ok()).toBe(true);
  const run = fixtureCommands(request);
  const bank = await run('save_location', {
    name: 'Banco ficticio de la devolución',
    type: 'bank',
    bank: 'Banco ficticio',
    account: '5010',
    custodianId: ids.admin,
    openingBalance: 0,
  });
  const drawer = 'cash:' + ids.shift;
  const paid = async (amount: number, from: string, correctsId?: string) => {
    const requestId = await run('profit_distribution', {
      action: 'request',
      from,
      period: '2026-11',
      lines: [{ recipientId: ids.other, amount }],
      ...(correctsId && { correctsId, returnsFunds: true, note: 'Devolución vinculada de prueba' }),
    });
    await run('profit_distribution', { action: 'approve', requestId }, other);
    await run('profit_distribution', { action: 'approve', requestId });
    const line = (await snapshot(request)).state.transfers.find(
      (item) => item.profitShare?.requestId === requestId,
    )!;
    await run(
      'profit_distribution',
      { action: 'deliver', transferId: line.id },
      from === drawer ? cashier : admin,
    );
    await run(
      'profit_distribution',
      { action: 'claim', transferId: line.id, note: 'Reclamo de prueba' },
      other,
    );
    return line.id;
  };
  const delivery = await paid(16000, drawer);
  const returned = await paid(2000, bank, delivery);
  const third = { ...other, id: ids.third };
  await run(
    'profit_distribution',
    {
      action: 'resolve_claim',
      transferId: delivery,
      cancelled: true,
      note: 'Entrega anulada',
    },
    third,
  );
  await run('start_audit', { when: 'in_shift', scope: 'custom', shiftId: ids.shift, cash: true, items: [] });
  const blocked = (await snapshot(request)).state;
  expect(cashExpected(blocked, ids.shift)).toBe(18000);
  expect(locationBalance(blocked, bank)).toBe(2000);

  await openMoney(page, 'third@test.invalid');
  await page
    .getByRole('table', { name: 'Devolución de utilidades · Noviembre 2026' })
    .getByRole('button', { name: 'Anular', exact: true })
    .click();
  const resolution = dialog(page);
  await resolution.getByLabel('Motivo').fill('Devolución ficticia verificada');
  const cancel = resolution.getByRole('button', { name: 'Anular devolución', exact: true });
  await cancel.click();
  await expect(resolution.getByRole('alert')).toContainText('Completa el arqueo de la caja de destino');
  const waiting = (await snapshot(request)).state;
  expect(waiting.transfers).toEqual(blocked.transfers);
  expect(waiting.transfers.find((row) => row.id === returned)?.status).toBe('disputed');
  await run(
    'v4',
    {
      action: 'submit_audit',
      auditId: blocked.settings[0].auditId,
      shiftId: ids.shift,
      attempt: 1,
      cash: 18000,
    },
    cashier,
  );
  const counted = (await snapshot(request)).state;
  expect(counted.settings[0].auditId).toBeUndefined();
  await cancel.click();
  await expect(resolution).toHaveCount(0);
  const final = (await snapshot(request)).state;
  expect(cashExpected(final, ids.shift)).toBe(20000);
  expect(locationBalance(final, bank)).toBe(0);
  expect(final.counts).toEqual(counted.counts);
  expect(final.transfers.filter((line) => line.profitReversal?.transferId === returned)).toMatchObject([
    { from: bank, to: drawer, amount: 2000 },
  ]);
});
