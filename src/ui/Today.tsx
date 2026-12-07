import { useMemo } from 'react';
import { OrderNotice } from './PurchaseOrderPanel.tsx';
import { operatingDay } from '../domain/operating-day.ts';
import { inventoryDiscrepancies, inventoryDiscrepanciesAt } from '../domain/inventory.ts';
import { displayTodayCups, todayData } from '../domain/today.ts';
import type { State } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, Panel, Stat, calendarDate, money } from './components.tsx';

const signed = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 6, signDisplay: 'exceptZero' });

export function InventoryComparison({ state, day }: { state: State; day: string }) {
  const yesterdayEnd = new Date(Date.parse(`${day}T00:00:00-05:00`) - 1).toISOString();
  const today = new Map(inventoryDiscrepancies(state).map((row) => [row.id, row]));
  const yesterday = inventoryDiscrepanciesAt(state, yesterdayEnd);
  const before = new Map((yesterday ?? []).map((row) => [row.id, row]));
  const differences = new Map([...before, ...today]);

  const display = (row: ReturnType<typeof inventoryDiscrepancies>[number] | undefined) =>
    row ? `${signed.format(row.amount)} ${row.unit}` : 'Sin diferencia detectada';
  return (
    <Panel title="Lo que no cuadra">
      {differences.size ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Artículo</th>
                <th>Hoy</th>
                <th>Ayer al cierre</th>
                <th>Qué revisar</th>
              </tr>
            </thead>
            <tbody>
              {[...differences.values()].map((row) => (
                <tr key={row.id}>
                  <th scope="row">{row.article}</th>
                  <td>{display(today.get(row.id))}</td>
                  <td>{yesterday ? display(before.get(row.id)) : '—'}</td>
                  <td>{today.get(row.id)?.explanation ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="Sin diferencias detectadas" />
      )}
    </Panel>
  );
}

const number = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 });

export function Today({ onOrder }: { onOrder: () => void }) {
  const { state, actor } = useApp().data!;
  const settings = state.settings[0];
  const day = operatingDay(settings);
  const financial = actor.role === 'admin' && !state.todayCups;
  const calculated = useMemo(
    () =>
      state.todayCups
        ? { cups: state.todayCups, money: undefined }
        : todayData(state, new Date().toISOString(), financial),
    [state, day, financial],
  );
  const cups = displayTodayCups(calculated.cups, day);
  const amounts = calculated.money;

  return (
    <div className="page-stack">
      {financial && <OrderNotice onOpen={onOrder} />}
      <Panel title="Día operativo" action={<Badge>{calendarDate(day)}</Badge>} className="today-kpis">
        <div className="stats-grid">
          <Stat label="Vasos vendidos hoy" value={number.format(cups.count)} />
          {amounts && (
            <>
              <Stat label="Ventas de hoy" value={money(amounts.sales)} />
              <Stat label="Ticket promedio" value={money(amounts.ticket)} />
            </>
          )}
        </div>
      </Panel>
      <div className={amounts ? 'two-columns' : undefined}>
        <Panel title="Meta semanal">
          {cups.goal ? (
            <div className="today-progress">
              <strong>
                {number.format(cups.goal.actualCups)} de {number.format(cups.goal.cups)} vasos
              </strong>
              <progress
                aria-label="Avance semanal en vasos"
                value={Math.min(cups.goal.actualCups, cups.goal.cups)}
                max={cups.goal.cups}
              />
            </div>
          ) : (
            <Empty
              title="Sin meta semanal vigente"
              description={`${number.format(cups.weekCount)} vasos vendidos esta semana.`}
            />
          )}
        </Panel>
        {amounts && (
          <Panel title="Acumulado mensual">
            <div className="today-progress">
              <strong>{money(amounts.month)}</strong>
              {amounts.monthlyGoal ? (
                <>
                  <span>
                    {money(amounts.monthlyGoal.actual)} de {money(amounts.monthlyGoal.amount)} de la meta
                    mensual
                  </span>
                  <progress
                    aria-label="Avance mensual en pesos"
                    value={Math.min(amounts.monthlyGoal.actual, amounts.monthlyGoal.amount)}
                    max={amounts.monthlyGoal.amount}
                  />
                </>
              ) : (
                <small>Sin meta mensual en pesos vigente</small>
              )}
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
