import { expect, test, type Page } from '@playwright/test';
import type { CommandType, Snapshot } from '../../src/domain/types.ts';
import { admin, cashier, cmd, countedItems, support } from '../support/fixture.ts';
import { enterVisibleClosing, submitCashDistribution } from '../support/visible-closing.ts';
import { pending, seedOutbox } from '../support/outbox.ts';

const service = 'http://127.0.0.1:5180';
const gateway = service + '/dexter';
const headers = {
  authorization: 'Bearer ' + admin.id,
  'x-device-id': admin.deviceId,
  'x-device-token': 'test-device-token',
};

async function navigation(page: Page, name: string) {
  if ((page.viewportSize()?.width ?? 1280) <= 900)
    await page.getByRole('button', { name: 'Abrir menú', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}

async function exit(page: Page) {
  await page.getByText('Cerrar sesión / Cambiar de usuario', { exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Cambiar de usuario' });
  await modal.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  return modal;
}

async function loginCashier(page: Page, username: string, pin: string) {
  await page.getByLabel('Usuario', { exact: true }).fill(username);
  await page.getByLabel('PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
}

async function countOpening(page: Page) {
  await page.getByRole('button', { name: 'Contar apertura', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Conteo de apertura', exact: true });
  await expect(form.getByText(/debería haber/i)).toHaveCount(0);
  await form.getByLabel('Efectivo contado').fill('0');
  for (const field of await form.getByRole('spinbutton').all()) await field.fill('0');
  await form.getByRole('button', { name: 'Enviar conteo', exact: true }).click();
  await expect(form).toHaveCount(0);
}

test('dos cajeros entran en la misma tablet con su usuario y solo el del turno autorizado cobra', async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  expect((await request.post(service + '/reset', { data: { v4: true, registerHandoff: true } })).ok()).toBe(
    true,
  );
  const snapshot = async () =>
    (await (await request.get(gateway + '/snapshot', { headers })).json()) as Snapshot;
  const ownDevices = async (userId: string) =>
    (await snapshot()).devices.filter((device) => device.userId === userId);

  const before = {
    cashier: (await ownDevices(cashier.id)).length,
    support: (await ownDevices(support.id)).length,
  };

  // Entra sin registrar el equipo: ni código de admin ni Caja del local.
  await page.goto('/');
  await expect(page.getByText('Registrar un dispositivo nuevo')).toHaveCount(0);
  const pin = page.getByLabel('PIN', { exact: true });
  await expect(pin).toHaveAttribute('autocomplete', 'off');
  await page.getByLabel('Usuario', { exact: true }).fill(cashier.username!);
  await pin.fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hagamos un gran día.' })).toBeVisible();
  const tablet = (await ownDevices(cashier.id)).at(-1)!;
  expect(await ownDevices(cashier.id)).toHaveLength(before.cashier + 1);
  expect(tablet).toMatchObject({ active: true, primary: false });

  // Pide turno desde ese equipo y un admin lo autoriza.
  await navigation(page, 'Mi turno');
  await page.getByRole('button', { name: 'Abrir turno', exact: true }).click();
  await expect.poll(async () => (await snapshot()).state.shifts[0]?.status).toBe('requested');
  const shiftId = (await snapshot()).state.shifts[0].id;
  const authorized = await request.post(gateway + '/commands', {
    headers,
    data: {
      commands: [cmd('authorize_shift', { shiftId, base: 0 }, admin, { at: new Date().toISOString() })],
    },
  });
  expect((await authorized.json()).results[0].status).toBe('accepted');
  await page.reload();
  await navigation(page, 'Mi turno');
  await countOpening(page);
  await expect(page.getByText('Tu conteo coincidió. Ya puedes vender.')).toBeVisible();

  // Otro cajero entra en la misma tablet: ve el turno ajeno y solo envía pedidos a caja.
  await exit(page);
  await loginCashier(page, support.username!, '654321');
  await expect(
    page.getByRole('navigation').getByRole('button', { name: 'Mi turno', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText('3 · Enviar a caja')).toBeVisible();
  expect(await ownDevices(support.id)).toHaveLength(before.support + 1);

  // El cajero del turno vuelve a entrar con el mismo equipo, sin registrar otro, y cierra.
  await exit(page);
  await page.getByLabel('Usuario', { exact: true }).fill(cashier.username!);
  await pin.fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Mi turno', exact: true }).first()).toBeVisible();
  expect(await ownDevices(cashier.id)).toHaveLength(before.cashier + 1);
  await page.getByRole('button', { name: 'Cerrar turno', exact: true }).click();
  await enterVisibleClosing(page, '0', {});
  await submitCashDistribution(page, '0');
  await expect.poll(async () => (await snapshot()).state.shifts[0].status).toBe('closed');
});

test('al actualizar con un cierre en cola, la tablet de Caja del local conserva su identidad hasta subirlo', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  expect((await request.post(service + '/reset', { data: { v4: true, registerHandoff: true } })).ok()).toBe(
    true,
  );
  const snapshot = async () =>
    (await (await request.get(gateway + '/snapshot', { headers })).json()) as Snapshot;
  const register = { id: crypto.randomUUID(), token: 'ab'.repeat(32) };
  expect(
    (
      await request.post(gateway + '/devices/register-local', {
        headers,
        data: { deviceId: register.id, token: register.token },
      })
    ).ok(),
  ).toBe(true);
  const branchId = (await snapshot()).branch!.id;

  // Con la versión anterior, el cajero entró en la Caja del local y abrió su turno.
  const before = await (
    await request.post(gateway + '/login-pin', {
      data: { username: cashier.username, pin: '123456', deviceId: register.id, deviceToken: register.token },
    })
  ).json();
  expect(before.localRegister).toBe(true);
  const onRegister = { ...cashier, deviceId: register.id };
  const send = async (type: CommandType, payload: Record<string, unknown>, shiftId?: string) =>
    (
      await (
        await request.post(gateway + '/commands', {
          headers: {
            authorization: 'Bearer ' + before.session.access_token,
            'x-device-id': register.id,
            'x-device-token': register.token,
          },
          data: {
            commands: [cmd(type, payload, onRegister, { at: new Date().toISOString(), branchId, shiftId })],
          },
        })
      ).json()
    ).results[0];
  const opened = await send('request_shift', {});
  expect(opened.status).toBe('accepted');
  const shiftId = opened.referenceId;
  const counted = await send(
    'submit_blind_count',
    { kind: 'opening', shiftId, cash: 0, items: countedItems((await snapshot()).state), attempt: 1 },
    shiftId,
  );
  expect(counted.status, JSON.stringify(counted)).toBe('accepted');
  const devicesBefore = (await snapshot()).devices.filter((device) => device.userId === cashier.id).length;

  // El inicio del cierre quedó en la cola de la tablet cuando llegó la actualización.
  const queued = cmd('v4', { action: 'start_closing', shiftId }, onRegister, {
    at: new Date().toISOString(),
    branchId,
    shiftId,
    sequence: 9001,
  });
  await page.goto('/');
  // Espera a que Dexie cree las tablas antes de cargar el cierre pendiente de la tablet.
  await expect
    .poll(() =>
      page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === 'dexter-v1')),
    )
    .toBe(true);
  await page.evaluate(
    async ({ register, branchId, cashierId, username }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('dexter-v1');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({
          key: 'local-register',
          value: { ...register, branchId, confirmed: true, lastUser: { id: cashierId, username } },
        });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      database.close();
    },
    { register, branchId, cashierId: cashier.id, username: cashier.username! },
  );
  await seedOutbox(page, [pending(queued)]);
  await page.reload();

  // El mismo cajero vuelve a entrar: entra como Caja del local y el cierre en cola se sube con su autor.
  await page.getByLabel('Usuario', { exact: true }).fill(cashier.username!);
  await page.getByLabel('PIN', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect
    .poll(async () => (await snapshot()).state.shifts.find((shift) => shift.id === shiftId)?.v4ClosingStarted)
    .toBe(true);
  await expect(page.getByRole('button', { name: 'Estado de sincronización' })).toContainText('Sincronizado');
  expect((await snapshot()).devices.filter((device) => device.userId === cashier.id)).toHaveLength(
    devicesBefore,
  );
  expect((await snapshot()).state.requests.some((item) => item.type === 'sync')).toBe(false);
});
