import { useMemo } from 'react';
import { OrderNotice } from './PurchaseOrderPanel.tsx';
import { cutoffMinutes, operatingDay } from '../domain/operating-day.ts';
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
const chartColors = ['#00695e', '#a24408', '#5844a3', '#165e9c', '#9a335f'];
const chartDashes = ['none', '8 4', '2 4', '10 3 2 3', '5 5'];

function CupsByHour({
  series,
  firstHour,
}: {
  series: ReturnType<typeof displayTodayCups>['series'];
  firstHour: number;
}) {
  const hours = Array.from({ length: 24 }, (_, index) => (firstHour + index) % 24);
  const hourLabel = (hour: number) => String(hour).padStart(2, '0') + ':00';
  const max = Math.max(4, Math.ceil(Math.max(...series.flatMap(({ hours }) => hours)) / 4) * 4);
  const label = (index: number) => (index === 0 ? 'Hoy' : calendarDate(series[index].day));
  return (
    <Panel title="Vasos por hora" className="today-chart">
      <ul className="today-chart-legend">
        {series.map(({ day }, index) => (
          <li key={day}>
            <svg width="28" height="10" aria-hidden="true">
              <line
                x1="1"
                x2="27"
                y1="5"
                y2="5"
                stroke={chartColors[index]}
                strokeWidth="3"
                strokeDasharray={chartDashes[index]}
              />
            </svg>
            {label(index)}
          </li>
        ))}
      </ul>
      <div className="today-chart-wrap" role="region" aria-label="Gráfica por hora" tabIndex={0}>
        <svg viewBox="0 0 680 200" role="img" aria-label="Comparación de vasos vendidos por hora">
          {[0, 1, 2, 3, 4].map((step) => (
            <g key={step}>
              <text x="35" y={166 - step * 36} textAnchor="end">
                {number.format((max * step) / 4)}
              </text>
              <line x1="43" y1={162 - step * 36} x2="667" y2={162 - step * 36} />
            </g>
          ))}
          {hours.map(
            (hour, index) =>
              index % 3 === 0 && (
                <text key={hour} x={44 + index * 27} y="188" textAnchor="middle">
                  {hourLabel(hour)}
                </text>
              ),
          )}
          {series
            .map(({ day, hours: counts }, index) => (
              <polyline
                key={day}
                fill="none"
                stroke={chartColors[index]}
                strokeWidth={index === 0 ? 3 : 2}
                strokeDasharray={chartDashes[index]}
                strokeLinejoin="round"
                points={hours
                  .map((hour, i) => [44 + i * 27, 162 - (counts[hour] / max) * 144].join(','))
                  .join(' ')}
              />
            ))
            .reverse()}
        </svg>
      </div>
      {series.length === 1 && <p>Sin registros de este día de la semana para comparar.</p>}
      <details className="dashboard-definitions">
        <summary>Ver cantidades por hora</summary>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Hora de Colombia</th>
                {series.map(({ day }, index) => (
                  <th scope="col" key={day}>
                    {label(index)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {hours.map((hour) => (
                <tr key={hour}>
                  <th scope="row">{hourLabel(hour)}</th>
                  {series.map(({ day, hours }) => (
                    <td key={day}>{number.format(hours[hour])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Panel>
  );
}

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
      <CupsByHour series={cups.series} firstHour={Math.floor(cutoffMinutes(settings) / 60)} />
    </div>
  );
}
