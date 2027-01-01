import { useMemo, useState, type ReactNode } from 'react';
import {
  mermaMonthReport,
  type MermaCostNote,
  type MermaMeasures,
  type MermaReportRow,
} from '../domain/merma-report.ts';
import { operatingDay, OPERATING_DAY_LABEL } from '../domain/operating-day.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, Panel, Stat, money } from './components.tsx';
import { turnLabel } from './V4Mermas.tsx';

type Measure = keyof MermaMeasures;

const measures: [Measure, string][] = [
  ['sale', 'A precio de venta'],
  ['cost', 'A costo'],
];
const number = (value: number, digits = 0) =>
  value.toLocaleString('es-CO', { maximumFractionDigits: digits });
function plural(count: number, one: string, many: string, digits = 0) {
  const shown = number(count, digits);
  return `${shown} ${shown === '1' ? one : many}`;
}
const validMonth = (value: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const monthName = new Intl.DateTimeFormat('es-CO', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDay = new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayText = (day: string) => shortDay.format(new Date(day + 'T12:00:00Z'));
const dayList = (days: string[]) =>
  days.length > 1 ? `${days.slice(0, -1).join(', ')} y ${days[days.length - 1]}` : days[0];
const both = (value: MermaMeasures) => `${money(value.sale)} en venta · ${money(value.cost)} a costo`;
const quantityText = (row: MermaReportRow) =>
  row.unit === 'oz' || row.unit === 'g' ? `${number(row.quantity)} ${row.unit}` : number(row.quantity, 1);

function costNoteText(note: MermaCostNote) {
  if (note.source === 'missing') return `Falta el costo ${note.of}`;
  if (!note.purchaseDays.length) return note.own ? 'Costo estimado' : `${note.component} a costo estimado`;
  const purchases = note.purchaseDays.length === 1 ? 'compra' : 'compras';
  return `${note.component} a costo estimado: ${purchases} del ${dayList(note.purchaseDays.map(dayText))}`;
}

function MeasureTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-wrap">
      <table className="merma-report-table">
        <thead>
          <tr>
            <th scope="col">{label}</th>
            <th scope="col" className="v">
              Venta
            </th>
            <th scope="col" className="v">
              Costo
            </th>
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function LossRow({
  row,
  detail,
  chip,
  costNote,
}: {
  row: MermaReportRow;
  detail: string;
  chip?: ReactNode;
  /** En el cuadre se avisa en la fila cuando algo no lleva precio de venta. En los daños es la regla. */
  costNote?: boolean;
}) {
  return (
    <tr>
      <td>
        <strong>
          {row.name} · {quantityText(row)}
        </strong>
        <small>
          {detail}
          {chip && <> {chip}</>}
        </small>
        {row.costNotes.map((note) => (
          <small key={note.source + note.component}>{costNoteText(note)}</small>
        ))}
        {row.saleCups && (
          <small>
            En venta: {plural(row.saleCups.cups, 'vaso', 'vasos', 1)} de {row.saleCups.size}
          </small>
        )}
        {costNote && row.saleAtCost && <small>En venta vale su costo de mercancía</small>}
      </td>
      <td className="v">{row.sale ? money(row.sale) : '—'}</td>
      <td className="v">{row.costMissing ? 'Falta' : money(row.cost)}</td>
    </tr>
  );
}

/**
 * Informe de mermas del mes operativo. Solo consulta: cada merma se muestra con las dos medidas, a
 * precio de venta y a costo, por artículo, tipo, día y turno. Aquí no se decide ni se cambia nada.
 */
export function MermaMonthReport() {
  const { state, actor } = useApp().data!;
  const current = operatingDay(state.settings[0]).slice(0, 7);
  // Donde el navegador no trae selector de mes, el campo es texto: mientras no sea un mes, vale el actual.
  const [typed, setTyped] = useState(current);
  const month = validMonth(typed) ? typed : current;
  const [measure, setMeasure] = useState<Measure>('sale');
  const report = useMemo(() => mermaMonthReport(state, month), [state, month]);
  const shifts = useMemo(() => new Map(state.shifts.map((shift) => [shift.id, shift])), [state.shifts]);
  if (actor.role !== 'admin') return null;
  const { cuadre, damages, total, sales } = report;
  const label = monthName.format(new Date(month + '-01T12:00:00Z'));
  const share = (value: number) =>
    sales > 0 ? `${number((value / sales) * 100, 1)} % de las ventas` : 'Sin ventas en el mes';
  const dayTotals = report.days.map((day) => ({
    ...day,
    sale: day.cuadre.sale + day.damages.sale,
    cost: day.cuadre.cost + day.damages.cost,
  }));
  const activeDays = dayTotals.filter((day) => day.sale || day.cost);
  const peak = dayTotals.reduce((top, day) => (day[measure] > top[measure] ? day : top), dayTotals[0]);
  const measureLabel = measure === 'sale' ? 'a precio de venta' : 'a costo';
  const peakText =
    peak && peak[measure] > 0
      ? `El día más alto fue el ${dayText(peak.day)}: ${money(peak[measure])} ${measureLabel}.`
      : `Sin valores ${measureLabel} en este mes.`;
  const height = (value: number) => ({ height: `${(value / peak[measure]) * 100}%` });
  return (
    <Panel title="Mermas" className="merma-report-panel">
      <div className="merma-report">
        <label className="field merma-report-month">
          Mes operativo
          <input
            type="month"
            max={current}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
          <small>{OPERATING_DAY_LABEL}</small>
        </label>
        {cuadre.rows.length + damages.rows.length === 0 ? (
          <Empty title={`Sin mermas en ${label}`} />
        ) : (
          <>
            <p className="merma-report-headline">
              En {label} las mermas fueron {money(total.sale)} a precio de venta y {money(total.cost)} a
              costo.
            </p>
            <p className="merma-report-note">
              Merma es lo que se pierde: lo que faltó en el cuadre de un turno y los daños reportados con su
              causa. Las dos medidas van siempre juntas: lo que faltó se mide a precio de venta y a costo; un
              daño vale su costo de mercancía en las dos. Aquí solo se consulta.
            </p>
            <div className="stats-grid">
              <Stat label="A precio de venta" value={money(total.sale)} note={share(total.sale)} />
              <Stat label="A costo" value={money(total.cost)} note={share(total.cost)} />
              <Stat
                label={cuadre.cups === 1 ? 'Vaso que faltó en el cuadre' : 'Vasos que faltaron en el cuadre'}
                value={number(cuadre.cups, 1)}
                note={
                  both(cuadre) +
                  (cuadre.others
                    ? ` · incluye ${plural(cuadre.others, 'faltante de otro artículo', 'faltantes de otros artículos')}`
                    : '')
                }
              />
              <Stat
                label={damages.cases === 1 ? 'Daño reportado' : 'Daños reportados'}
                value={number(damages.cases)}
                note={both(damages)}
              />
            </div>
            {(report.missing > 0 || report.estimated > 0) && (
              <p className="merma-report-note">
                {report.missing > 0 &&
                  `A ${plural(report.missing, 'merma le', 'mermas les')} falta algún costo: el total a costo queda corto. `}
                {report.estimated > 0 &&
                  `${plural(report.estimated, 'merma lleva', 'mermas llevan')} algún costo estimado.`}
              </p>
            )}
            <section className="merma-report-block">
              <div className="section-heading merma-report-heading">
                <h3>Por día</h3>
                <div className="segmented" role="group" aria-label="Medida">
                  {measures.map(([key, text]) => (
                    <button
                      key={key}
                      type="button"
                      className={measure === key ? 'active' : ''}
                      aria-pressed={measure === key}
                      onClick={() => setMeasure(key)}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              </div>
              <p className="merma-report-legend">
                <span>
                  <i aria-hidden="true" />
                  Faltó en el cuadre
                </span>
                <span>
                  <i aria-hidden="true" className="damage" />
                  Daños reportados
                </span>
              </p>
              <div className="merma-report-bars" role="img" aria-label={`Mermas por día. ${peakText}`}>
                {dayTotals.map((day) => (
                  <div
                    key={day.day}
                    title={day.sale || day.cost ? `${dayText(day.day)}: ${both(day)}` : undefined}
                  >
                    {day.damages[measure] > 0 && (
                      <i className="damage" style={height(day.damages[measure])} />
                    )}
                    {day.cuadre[measure] > 0 && <i style={height(day.cuadre[measure])} />}
                  </div>
                ))}
              </div>
              <div className="merma-report-days" aria-hidden="true">
                {dayTotals.map((day, index) => (
                  <span key={day.day}>{index % 3 === 0 ? Number(day.day.slice(8)) : ''}</span>
                ))}
              </div>
              <p className="merma-report-note">{peakText}</p>
              <details>
                <summary>Ver los días en lista</summary>
                <MeasureTable label="Día">
                  {activeDays.map((day) => (
                    <tr key={day.day}>
                      <td>
                        <strong>{dayText(day.day)}</strong>
                      </td>
                      <td className="v">{day.sale ? money(day.sale) : '—'}</td>
                      <td className="v">{money(day.cost)}</td>
                    </tr>
                  ))}
                </MeasureTable>
              </details>
            </section>
            <div className="merma-report-lists">
              <section className="merma-report-block">
                <h3>Faltó en el cuadre</h3>
                <p className="merma-report-note">Va ligado al turno y al día.</p>
                {cuadre.rows.length ? (
                  <MeasureTable label="Artículo">
                    {cuadre.rows.map((row) => {
                      const shift = row.shiftId ? shifts.get(row.shiftId) : undefined;
                      return (
                        <LossRow
                          key={row.id}
                          row={row}
                          detail={shift ? 'Turno ' + turnLabel(shift) : dayText(row.day)}
                          costNote
                          chip={
                            <Badge tone={row.open ? 'orange' : 'neutral'}>
                              {row.open ? 'Sin decidir' : 'Perdido'}
                            </Badge>
                          }
                        />
                      );
                    })}
                  </MeasureTable>
                ) : (
                  <p className="merma-report-note">Nada faltó en el cuadre este mes.</p>
                )}
                <p className="merma-report-note">
                  En venta, un vaso que no aparece vale lo de un granizado con licor de ese tamaño; una bolsa
                  sellada, los vasos que habría dado. Su costo es el vaso, el líquido y los dulces.
                </p>
              </section>
              <section className="merma-report-block">
                <h3>Daños reportados</h3>
                <p className="merma-report-note">
                  Con su causa. Un daño vale su costo de mercancía en las dos medidas: vaso, líquido y dulces.
                </p>
                {damages.rows.length ? (
                  <MeasureTable label="Artículo">
                    {damages.rows.map((row) => (
                      <LossRow
                        key={row.id}
                        row={row}
                        detail={`${dayText(row.day)} · ${row.reason || 'Sin motivo'}`}
                      />
                    ))}
                  </MeasureTable>
                ) : (
                  <p className="merma-report-note">Sin daños reportados este mes.</p>
                )}
              </section>
            </div>
          </>
        )}
        {report.types.length > 0 && (
          <section className="merma-report-block">
            <h3>Por tipo</h3>
            <MeasureTable label="Tipo">
              {report.types.map((type) => (
                <tr key={type.origin}>
                  <td>
                    <strong>{type.origin}</strong>
                    <small>{plural(type.cases, 'caso', 'casos')}</small>
                  </td>
                  <td className="v">{type.sale ? money(type.sale) : '—'}</td>
                  <td className="v">{money(type.cost)}</td>
                </tr>
              ))}
            </MeasureTable>
            {report.types.some((type) => type.cash) && (
              <p className="merma-report-note">
                El faltante de efectivo va aparte: vale lo mismo en las dos medidas y no suma en el total de
                mermas.
              </p>
            )}
          </section>
        )}
      </div>
    </Panel>
  );
}
