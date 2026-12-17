import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../src/domain/types.ts';
import {
  HELPER_ORDERS_MS,
  IDLE_AFTER_MS,
  RECENT_ACTIVITY_MS,
  SYNC_CLOSED_MS,
  SYNC_FAST_MS,
  SYNC_IDLE_MS,
  SYNC_NORMAL_MS,
  helperOrdersActive,
  syncInterval,
  syncOnInteraction,
} from '../src/lib/sync-schedule.ts';
import { NOW, admin, cashier, fixture, ids, order, support } from './support/fixture.ts';

const now = Date.parse(NOW);
const snapshot = (state = fixture(), actor = cashier): Snapshot =>
  ({ actor, state, revision: 1, profiles: [], devices: [] }) as unknown as Snapshot;
const quiet = { now, lastActivity: now - 2 * 60_000, lastInteraction: now - 60_000, pendingWork: false };

describe('ritmo de consultas', () => {
  it('consulta cada 5 s durante el minuto siguiente a una actividad o con trabajo por subir', () => {
    const base = snapshot();
    expect(syncInterval({ ...quiet, lastActivity: now - RECENT_ACTIVITY_MS + 1, snapshot: base })).toBe(
      SYNC_FAST_MS,
    );
    expect(syncInterval({ ...quiet, pendingWork: true, lastInteraction: 0, snapshot: base })).toBe(
      SYNC_FAST_MS,
    );
  });

  it('consulta cada 15 s en uso normal y espacia tras diez minutos sin tocar la pantalla', () => {
    const open = snapshot();
    expect(syncInterval({ ...quiet, snapshot: open })).toBe(SYNC_NORMAL_MS);
    const idle = { ...quiet, lastInteraction: now - IDLE_AFTER_MS };
    expect(syncInterval({ ...idle, snapshot: open })).toBe(SYNC_IDLE_MS);
    const closed = fixture();
    closed.shifts = [];
    expect(syncInterval({ ...idle, snapshot: snapshot(closed) })).toBe(SYNC_CLOSED_MS);
    expect(syncInterval({ ...idle, snapshot: null })).toBe(SYNC_CLOSED_MS);
  });

  it('la caja del turno consulta cada 5 s mientras apoyo le envía pedidos', () => {
    const sent = order(fixture()).state;
    const helper = sent.orders[0];
    helper.sellerId = support.id;
    helper.createdAt = new Date(now - HELPER_ORDERS_MS + 60_000).toISOString();
    const idle = { ...quiet, lastInteraction: now - IDLE_AFTER_MS };
    expect(helperOrdersActive(snapshot(sent), now)).toBe(true);
    expect(syncInterval({ ...idle, snapshot: snapshot(sent) })).toBe(SYNC_FAST_MS);
    // Pedidos propios o antiguos no cuentan.
    expect(helperOrdersActive(snapshot(sent), now + 120_000)).toBe(false);
    helper.sellerId = cashier.id;
    expect(helperOrdersActive(snapshot(sent), now)).toBe(false);
    // Otro equipo que no es la caja del turno tampoco acelera por esos pedidos.
    helper.sellerId = support.id;
    expect(helperOrdersActive(snapshot(sent, admin), now)).toBe(false);
    expect(helperOrdersActive(snapshot(sent, { ...cashier, online: false, deviceId: ids.remote }), now)).toBe(
      false,
    );
  });

  it('un toque tras un rato sin consultar consulta de una vez', () => {
    expect(syncOnInteraction(SYNC_FAST_MS)).toBe(false);
    expect(syncOnInteraction(SYNC_NORMAL_MS - SYNC_FAST_MS)).toBe(false);
    expect(syncOnInteraction(SYNC_NORMAL_MS)).toBe(true);
    expect(syncOnInteraction(SYNC_IDLE_MS)).toBe(true);
  });

  it('cada intervalo es múltiplo del pulso del temporizador', () => {
    for (const interval of [SYNC_FAST_MS, SYNC_NORMAL_MS, SYNC_IDLE_MS, SYNC_CLOSED_MS])
      expect(interval % SYNC_FAST_MS).toBe(0);
  });
});
