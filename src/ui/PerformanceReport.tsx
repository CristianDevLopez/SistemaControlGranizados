import { operatingDay, OPERATING_DAY_LABEL } from '../domain/operating-day.ts';
import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { businessDay, periodStart } from '../domain/business-date.ts';
import { liquidPerformanceReport, candyPerformance } from '../domain/performance-report.ts';
import { Panel, date } from './components.tsx';
const n = (v: number | null) =>
  v === null ? 'Sin datos' : v.toLocaleString('es-CO', { maximumFractionDigits: 2 });
export function PerformanceReport() {
  const { state, actor } = useApp().data!;
  const [day, setDay] = useState(operatingDay(state.settings[0])),
    [period, setPeriod] = useState('week');
  if (actor.role !== 'admin') return null;
  const rows = liquidPerformanceReport(state, day, period),
    candies = candyPerformance(state).map((c) => ({
      ...c,
      intervals: c.intervals.filter((i) => periodStart(i.businessDate, period) === periodStart(day, period)),
    }));
  return (
    <Panel title="Merma sin explicación">
      <p>{OPERATING_DAY_LABEL}</p>
      <div className="table-toolbar">
        <label>
          Período
          <select value={period} onChange={(e) => setPeriod(e.target.value)}>
            <option value="week">Semana</option>
            <option value="month">Mes</option>
          </select>
        </label>
        <input
          aria-label="Fecha del rendimiento"
          type="date"
          value={day}
          onChange={(e) => setDay(e.target.value)}
        />
      </div>
      <p>
        Solo se incluyen intervalos completos según su lectura final. No se estiman semanas sin lecturas. Los
        valores negativos son sobrantes. El porcentaje usa el líquido retirado físicamente.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Sabor</th>
              <th>Vendidas (oz)</th>
              <th>Bolsas</th>
              <th>Sin explicación (oz)</th>
              <th>oz por bolsa</th>
              <th>%</th>
              <th>Margen de error (± oz)</th>
              <th>Vasos: faltan/sobran</th>
              <th>Cobertura medida</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.flavorId}>
                <th>{r.name}</th>
                <td>{n(r.sold)}</td>
                <td>{r.bags}</td>
                <td>{r.intervals.length ? n(r.unexplained) : 'Sin mediciones suficientes'}</td>
                <td>{n(r.perBag)}</td>
                <td>{n(r.percent)}</td>
                <td>{n(r.error)}</td>
                <td>{n(r.cups)}</td>
                <td>
                  {r.intervals.length
                    ? r.intervals.map((i) => date(i.from) + '–' + date(i.to)).join('; ')
                    : 'Sin cobertura'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Rendimiento de dulces por paquete</h3>
      <p>
        Se mide entre aperturas manuales consecutivas. Se excluyen paquetes simultáneos, aperturas de conteo,
        anulaciones y correcciones.
      </p>
      {candies.length ? (
        candies.map((c) => (
          <div key={c.presentationId}>
            <h4>{c.name}</h4>
            {c.intervals.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Intervalo</th>
                      <th>Contenido</th>
                      <th>Consumo en recetas</th>
                      <th>Porciones vendidas</th>
                      <th>Pérdida explicada</th>
                      <th>Diferencia</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.intervals.map((i) => (
                      <tr key={i.to}>
                        <td>
                          {date(i.from)}–{date(i.to)}
                        </td>
                        <td>{n(i.contents)}</td>
                        <td>{n(i.sold)}</td>
                        <td>{i.portions ?? 'Sin porciones históricas'}</td>
                        <td>{n(i.explained)}</td>
                        <td>{n(i.difference)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>Sin intervalos limpios suficientes.</p>
            )}
          </div>
        ))
      ) : (
        <p>Sin aperturas suficientes.</p>
      )}
    </Panel>
  );
}
