import { globalArticles } from '../../src/domain/v5-inventory.ts';
import { operatingDay, cutoffMinutes, cutoffTime } from '../../src/domain/operating-day.ts';
import { addDays, periodStart } from '../../src/domain/business-date.ts';
import { weekDates } from '../../src/domain/payroll-plan.ts';
// Isolated loopback fixture server. This file is never included in a production build.
import { createServer } from 'node:http';
import { PgBackend } from './backend.ts';
import { createGateway } from '../../src/server/gateway.ts';
import { admin, cashier, other, support, owner, ids, NOW } from './fixture.ts';
import { businessDay } from '../../src/domain/business-date.ts';
import { pinHash } from '../../src/server/crypto.ts';
let backend = await PgBackend.create();
let testNow: string | undefined;
let pauseCommands = false;
let pausedCommandAttempts = 0;
const gateway = () =>
  createGateway({
    backend,
    allowedOrigins: ['http://127.0.0.1:5174'],
    now: () => new Date(testNow ?? Date.now()),
  });
async function alignShiftClock(openedAt?: string) {
  const settings = (await backend.load()).state.settings[0],
    now = new Date(testNow ?? Date.now());
  const day = operatingDay(settings, now),
    minutes = cutoffMinutes(settings, now);
  const opened = openedAt ?? new Date(day + 'T' + cutoffTime(minutes) + ':00-05:00').toISOString();
  const businessDate = operatingDay(settings, opened);
  await backend.db.query('update public.shifts set data=data||$1', [
    {
      openedAt: opened,
      requestedAt: opened,
      businessDate,
      operationalCutoffMinutes: minutes,
      operationalExpiresAt: new Date(
        addDays(businessDate, 1) + 'T' + cutoffTime(minutes) + ':00-05:00',
      ).toISOString(),
    },
  ]);
}
/**
 * Semana pasada publicada por turnos con aperturas de caja reales: un turno como se programó,
 * uno que cubrió un administrador, una apertura sin programar y turnos del apoyo (que no abre caja).
 */
async function seedPayrollWeek() {
  const state = (await backend.load()).state;
  const settings = state.settings[0];
  const week = periodStart(addDays(operatingDay(settings, new Date(testNow ?? Date.now())), -7), 'week');
  const at = (day: number, time: string) =>
    new Date(addDays(week, day) + 'T' + time + ':00-05:00').toISOString();
  const shift = (personId: string, kind: 'morning' | 'night', day: number) => {
    const late = day >= 4;
    return {
      personId,
      name: personId === cashier.id ? cashier.name : support.name,
      kind,
      start: kind === 'morning' ? '13:00' : '16:30',
      end: kind === 'morning' ? '17:00' : late ? '01:30' : '00:30',
      amount: kind === 'morning' ? 30000 : late ? 80000 : 60000,
    };
  };
  const plan: Record<number, ReturnType<typeof shift>[]> = {
    0: [shift(cashier.id, 'morning', 0), shift(support.id, 'night', 0)],
    1: [shift(support.id, 'morning', 1), shift(cashier.id, 'night', 1)],
    2: [shift(support.id, 'morning', 2), shift(cashier.id, 'night', 2)],
    4: [shift(cashier.id, 'night', 4)],
    5: [shift(support.id, 'morning', 5), shift(cashier.id, 'night', 5)],
  };
  const payroll = {
    rates: [60000, 60000, 60000, 60000, 80000, 80000, 80000],
    people: [],
    availability: [],
    schedule: [],
    scheduleHistory: [],
    liquidations: [],
    weeks: [
      {
        week,
        days: weekDates(week).map((date, index) => ({
          date,
          closed: !plan[index],
          reason: index === 3 ? 'Festivo' : '',
          shifts: plan[index] ?? [],
        })),
        version: 1,
        publishedAt: at(-3, '10:00'),
        publishedBy: admin.id,
        changed: [],
      },
    ],
    colors: { [cashier.id]: '#c2255c', [support.id]: '#0f7d76' },
  };
  await backend.db.query('update public.settings set data=data||$1', [{ payroll }]);
  const openings: [string, number, string, string, number][] = [
    [cashier.id, 0, '12:58', '17:02', 0],
    [admin.id, 1, '16:35', '00:40', 1],
    [cashier.id, 2, '16:28', '00:31', 1],
    [cashier.id, 4, '10:00', '12:00', 0],
    [cashier.id, 4, '16:30', '01:40', 1],
    [cashier.id, 5, '16:31', '01:35', 1],
  ];
  for (const [personId, day, from, to, nextDay] of openings) {
    const id = crypto.randomUUID();
    await backend.db.query('insert into public.shifts(id,data) values($1,$2)', [
      id,
      {
        id,
        cashierId: personId,
        deviceId: personId === admin.id ? admin.deviceId : cashier.deviceId,
        status: 'closed',
        requestedAt: at(day, from),
        openedAt: at(day, from),
        closedAt: at(day + nextDay, to),
        businessDate: addDays(week, day),
        base: 0,
        openingSkipped: false,
      },
    ]);
  }
}

await alignShiftClock();
createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1:5180').pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const cors = {
      'Access-Control-Allow-Origin': 'http://127.0.0.1:5174',
      'Access-Control-Allow-Headers':
        'content-type, authorization, apikey, x-device-id, x-device-token, x-preview-role, x-branch-id',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (path === '/health') {
      res.writeHead(200, cors);
      res.end('ok');
      return;
    }
    if (path.startsWith('/test-files/') && req.method === 'GET') {
      const file = backend.files.get(decodeURIComponent(path.slice('/test-files/'.length)));
      if (!file) {
        res.writeHead(404, cors);
        res.end();
        return;
      }
      res.writeHead(200, { ...cors, 'Content-Type': file.type });
      res.end(Buffer.from(await file.arrayBuffer()));
      return;
    }
    if (path === '/reset' && req.method === 'POST') {
      pauseCommands = false;
      pausedCommandAttempts = 0;
      await backend.db.close();
      backend = await PgBackend.create();
      const options = body.length ? JSON.parse(body.toString()) : {};
      testNow = options.now;
      await alignShiftClock(options.shiftOpenedAt);
      if (options.registerHandoff) {
        await backend.db.exec('delete from public.shifts');
        await backend.db.query("update private.branch_members set role='encargado' where user_id=$1", [
          support.id,
        ]);
        await backend.security('staff_set', {
          userId: support.id,
          salt: 'test-register',
          hash: await pinHash('654321', 'test-register'),
        });
      }
      if (options.v4 === true)
        await backend.db.query('update public.settings set data=data||$1', [
          { v4Enabled: true, v4: { lossDays: 30, candyTolerance: 0.1, lowStockDays: 3 } },
        ]);
      if (options.stuckOpening === true) {
        // Así quedó la apertura del 11-dic con la versión anterior: el arqueo de apertura
        // aprobado y la apertura en "authorized", sin ningún botón que la termine.
        const shift = (await backend.load()).state.shifts.find((item) => item.status === 'open')!;
        const countId = crypto.randomUUID(),
          at = new Date(Date.now() - 600000).toISOString();
        await backend.db.query('insert into public.counts(id,data) values($1,$2)', [
          countId,
          {
            id: countId,
            kind: 'audit',
            auditMoment: 'next_opening',
            shiftId: shift.id,
            by: cashier.id,
            at,
            items: { coronita: 5 },
            expectedItems: { coronita: 4 },
            differences: { coronita: 1 },
            notes: '',
          },
        ]);
        await backend.db.query('update public.shifts set data=data||$1 where id=$2', [
          {
            openingCountId: countId,
            blindOpening: {
              status: 'authorized',
              reviewReason: 'audit',
              countIds: [],
              auditCountIds: [countId],
            },
            operationsReview: {
              countResolutions: { [countId]: { at, by: other.id, notes: 'Arqueo revisado' } },
            },
            openingAuthorization: {
              mode: 'admin',
              reason: 'audit',
              at,
              by: other.id,
              notes: 'Ventas habilitadas',
            },
          },
          shift.id,
        ]);
      }
      if (options.payrollWeek === true) await seedPayrollWeek();
      for (const expense of options.historicalExpenses ?? [])
        await backend.db.query('insert into public.expenses(id,data) values($1,$2)', [expense.id, expense]);
      if (options.v63 === true) {
        const loaded = await backend.load(),
          state = loaded.state,
          at = new Date(Date.now() - 3600000).toISOString(),
          referenceId = crypto.randomUUID();
        const third = {
          id: '30000000-0000-4000-8000-000000000003',
          name: 'Ojo de Diablo',
          alcohol: true,
          active: true,
        };
        state.flavors.push(third);
        for (const flavor of state.flavors)
          await backend.db.query(
            'insert into public.flavors(id,data) values($1,$2) on conflict(id) do update set data=excluded.data',
            [flavor.id, flavor],
          );
        state.settings[0].v4Enabled = true;
        state.settings[0].bagOunces = 202.88;
        state.settings[0].v5 = { activatedAt: at, referenceCountId: referenceId, bagLossOunces: 2.9 };
        state.settings[0].rehearsalBaseline = { countId: referenceId, at, by: admin.id };
        const items = Object.fromEntries(
          globalArticles(state).map((a) => [
            a.id,
            a.id.startsWith('sealed_bag:')
              ? 15
              : a.id.startsWith('liquid:')
                ? 270.51
                : a.id.startsWith('package:')
                  ? 10
                  : a.id.startsWith('candy_pack:')
                    ? 5
                    : 0,
          ]),
        );
        const count = {
          id: referenceId,
          kind: 'audit',
          global: true,
          at,
          items,
          notes: 'Referencia física ficticia aprobada',
          by: cashier.id,
          approvedAt: at,
        };
        await backend.db.query('update public.settings set data=$1', [state.settings[0]]);
        await backend.db.query('insert into public.counts(id,data) values($1,$2)', [referenceId, count]);
        if (options.noShift) await backend.db.exec('delete from public.shifts');
        const requestId = crypto.randomUUID();
        await backend.db.query('insert into public.requests(id,data) values($1,$2)', [
          requestId,
          {
            id: requestId,
            type: 'difference',
            at,
            by: cashier.id,
            status: 'approved',
            referenceId,
            reviewedBy: admin.id,
            reviewedAt: at,
            notes: 'Referencia ficticia',
          },
        ]);
      }
      if (options.v4LossReset === true) {
        const from = businessDay();
        const midnight = Date.parse(from + 'T00:00:00-05:00');
        await backend.db.query("update public.settings set data=jsonb_set(data,'{v4,lossTrackingFrom}',$1)", [
          JSON.stringify(from),
        ]);
        for (const [at, quantity, notes] of [
          [new Date(midnight - 1).toISOString(), 700, 'Merma anterior de prueba'],
          [new Date().toISOString(), 100, 'Merma vigente de prueba'],
        ] as const) {
          const id = crypto.randomUUID();
          await backend.db.query(
            'insert into public.requests(id,branch_id,data)select $1,private.legacy_branch(),$2',
            [
              id,
              {
                id,
                by: admin.id,
                type: 'difference',
                status: 'approved',
                at,
                notes,
                merma: {
                  type: 'Cierre',
                  article: 'cash',
                  quantity,
                  unitCost: 1,
                  saleValue: 1,
                  sourceId: id,
                  state: 'open',
                  recoveries: [],
                  history: [],
                },
              },
            ],
          );
        }
      }
      if (options.v4ClosingHint === true) {
        const size = (await backend.load()).state.sizes[0];
        await backend.db.exec(
          "update public.shifts set data=jsonb_set(data,'{closingCountMode}','\"full\"')",
        );
        for (const [article, quantity] of [
          ['cup:' + size.id, 100],
          ['package:' + size.id, 2],
        ] as const) {
          const id = crypto.randomUUID();
          await backend.db.query(
            'insert into public.stock(id,branch_id,data)select $1,private.legacy_branch(),$2',
            [
              id,
              {
                id,
                article,
                quantity,
                reason: 'initial',
                referenceId: id,
                at: new Date().toISOString(),
                by: admin.id,
                eventId: id,
              },
            ],
          );
        }
      }
      if (options.emptyCash === true) await backend.db.exec('delete from public.shifts');
      res.writeHead(200, cors);
      res.end('ok');
      return;
    }
    if (path === '/test/supply-name' && req.method === 'POST') {
      // Datos antiguos: un insumo que quedó con el nombre de un artículo que ya existe (compra del 20-dic).
      // La app ya no deja registrarlo así, por eso se escribe directo.
      const { id, name } = JSON.parse(body.toString());
      const settings = (await backend.load()).state.settings[0];
      const entry = settings.v5?.supplyCatalog?.find((item) => item.id === id);
      if (entry) entry.name = name;
      await backend.db.query('update public.settings set data=$1', [settings]);
      res.writeHead(entry ? 200 : 404, cors);
      res.end(entry ? 'ok' : 'insumo desconocido');
      return;
    }
    if (path === '/test/time' && req.method === 'POST') {
      testNow = JSON.parse(body.toString()).at;
      res.writeHead(200, cors);
      res.end('ok');
      return;
    }
    if (path === '/test/commands' && req.method === 'POST') {
      pauseCommands = JSON.parse(body.toString()).paused === true;
      res.writeHead(200, cors);
      res.end('ok');
      return;
    }
    if (path === '/test/commands' && req.method === 'GET') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pausedCommandAttempts }));
      return;
    }
    if (path === '/dexter/commands' && pauseCommands) {
      pausedCommandAttempts++;
      res.writeHead(503, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Error temporal de prueba', code: 'RETRY_SYNC' }));
      return;
    }
    if (path === '/dexter/test-login') {
      const input = JSON.parse(body.toString()),
        actor =
          input.email === 'owner@test.invalid'
            ? owner
            : input.email === 'support@test.invalid'
              ? support
              : input.email === 'admin@test.invalid'
                ? admin
                : input.email === 'other@test.invalid'
                  ? other
                  : input.email === 'third@test.invalid'
                    ? { ...other, id: ids.third }
                    : cashier;
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          token: actor.id,
          device: actor.superAdmin ? null : { id: actor.deviceId, token: 'test-device-token' },
        }),
      );
      return;
    }
    if (path.startsWith('/test-upload/') && req.method === 'PUT') {
      const id = path.split('/').at(-1),
        a = (await backend.load()).state.attachments.find((a) => a.id === id);
      if (!a) throw new Error('Foto no registrada');
      backend.files.set(
        new URL(req.url!, 'http://127.0.0.1:5180').searchParams.get('path')!,
        new Blob([body], { type: 'image/jpeg' }),
      );
      res.writeHead(200, cors);
      res.end('ok');
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (v) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    const response = await gateway()(
      new Request(`http://127.0.0.1:5180${req.url}`, {
        method: req.method,
        headers,
        ...(body.length ? { body } : {}),
        duplex: 'half',
      } as RequestInit),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { 'Access-Control-Allow-Origin': 'http://127.0.0.1:5174' });
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
}).listen(5180, '127.0.0.1', () => console.log('Dexter test backend http://127.0.0.1:5180'));
