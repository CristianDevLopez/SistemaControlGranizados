import { useState } from 'react';
import { isExpenseCorrection } from '../domain/expense-correction.ts';
import { canLinkLogistics } from '../domain/expense-parts.ts';
import { logistics, logisticsLabels } from '../domain/logistics-report.ts';
import { recordBusinessDate } from '../domain/operating-day.ts';
import { useApp } from '../lib/store.tsx';
import { Badge, Empty, FieldsForm, Modal, Panel, Stat, date, money, stateNames } from './components.tsx';

const percent = (part: number, total: number) =>
  total > 0
    ? new Intl.NumberFormat('es-CO', { style: 'percent', maximumFractionDigits: 1 }).format(part / total)
    : '—';

export function LogisticsPanel({ month }: { month: string }) {
  const app = useApp();
  const { state } = app.data!;
  const [link, setLink] = useState<{ expenseId: string; category: string }>();
  const report = logistics(state, month);
  const rows = report.shipments.filter(({ shipment }) =>
    recordBusinessDate(state, shipment).startsWith(month),
  );
  const hasOtherCosts = rows.some((row) => row.costs.other > 0);
  const received = rows.reduce((sum, row) => sum + row.received, 0);
  const losses = rows.reduce((sum, row) => sum + row.losses, 0);
  const { freight, commission, other } = report.totals;
  const total = freight + commission + other;
  const pending = new Set(
    state.requests
      .filter((request) => request.status === 'pending' && isExpenseCorrection(request))
      .map((request) => request.referenceId),
  );
  const selected = report.expenses.find(
    ({ expense, part }) => expense.id === link?.expenseId && part.classification.name === link?.category,
  );

  return (
    <>
      <Panel title="Costos de logística">
        <div className="stats-grid">
          <Stat label="Flete y transporte" value={money(freight)} />
          <Stat label="Comisiones" value={money(commission)} />
          <Stat
            label="Logística sobre mercancía recibida"
            value={percent(total, received)}
            note={money(total) + ' en logística aprobada'}
          />
          <Stat label="Pérdidas de envíos del mes" value={money(losses)} />
        </div>
        {!!other && <p>Otros de logística · {money(other)}</p>}
        {!!report.undistributed && (
          <p className="notice warning">{money(report.undistributed)} pendientes de asignar a envíos.</p>
        )}
      </Panel>
      <Panel title="Gastos de logística">
        {report.expenses.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fecha pagada</th>
                  <th>Detalle</th>
                  <th>Tipo</th>
                  <th>Importe</th>
                  <th>Distribución por envío</th>
                </tr>
              </thead>
              <tbody>
                {report.expenses
                  .toSorted((a, b) => b.expense.at.localeCompare(a.expense.at))
                  .map(({ expense, part, kind, shares }) => (
                    <tr key={expense.id + ':' + part.classification.name}>
                      <td>{date(expense.at)}</td>
                      <td>
                        <strong>{part.classification.name}</strong>
                        <small>{expense.supplier}</small>
                        <small>{part.notes || expense.notes}</small>
                      </td>
                      <td>{logisticsLabels[kind]}</td>
                      <td>
                        {money(part.amount)}
                        <small>
                          <Badge tone={expense.status === 'approved' ? 'green' : 'orange'}>
                            {stateNames[expense.status]}
                          </Badge>
                        </small>
                      </td>
                      <td>
                        {shares.map(({ shipment, amount }) => (
                          <small key={shipment.id}>
                            {shipment.supplier} · {date(shipment.at)} ·{' '}
                            {amount ? money(amount) : 'Pendiente de asignar'}
                          </small>
                        ))}
                        {!shares.length && <small>Sin envíos vinculados</small>}
                        {canLinkLogistics(part) &&
                          (pending.has(expense.id) ? (
                            <small>Corrección pendiente</small>
                          ) : (
                            <button
                              className="text-button"
                              disabled={!app.online}
                              onClick={() =>
                                setLink({ expenseId: expense.id, category: part.classification.name })
                              }
                            >
                              Vincular envíos
                            </button>
                          ))}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Sin gastos de logística en el mes" />
        )}
      </Panel>
      <Panel title="Logística por envío">
        {rows.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Envío</th>
                  <th>Mercancía enviada</th>
                  <th>Recibida</th>
                  <th>Perdida</th>
                  <th>Flete</th>
                  <th>Comisión</th>
                  {hasOtherCosts && <th>Otros</th>}
                  <th>% recibido</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {rows
                  .toSorted((a, b) => b.shipment.at.localeCompare(a.shipment.at))
                  .map(({ shipment, sent, received, losses, costs }) => (
                    <tr key={shipment.id}>
                      <th>
                        {shipment.supplier}
                        <small>
                          {date(shipment.at)} · {shipment.from}
                        </small>
                      </th>
                      <td>{money(sent)}</td>
                      <td>{money(received)}</td>
                      <td>{money(losses)}</td>
                      <td>{money(costs.freight)}</td>
                      <td>{money(costs.commission)}</td>
                      {hasOtherCosts && <td>{money(costs.other)}</td>}
                      <td>{percent(received, sent)}</td>
                      <td>{money(received + losses + costs.freight + costs.commission + costs.other)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Sin envíos en el mes" />
        )}
      </Panel>
      {selected && (
        <Modal title="Vincular logística a envíos" onClose={() => setLink(undefined)}>
          <p>
            {selected.part.classification.name} · {money(selected.part.amount)}
          </p>
          <FieldsForm
            fields={[
              {
                name: 'shipmentIds',
                label: 'Envíos',
                type: 'multiselect',
                value: selected.part.shipmentIds ?? [],
                options: report.shipments
                  .toSorted((a, b) => b.shipment.at.localeCompare(a.shipment.at))
                  .map(({ shipment }) => ({
                    value: shipment.id,
                    label: shipment.supplier + ' · ' + date(shipment.at) + ' · ' + shipment.from,
                  })),
              },
              { name: 'reason', label: 'Motivo de la vinculación', type: 'textarea', required: true },
            ]}
            submit="Enviar a revisión"
            onSubmit={async (values) => {
              const result = await app.run(
                'v4',
                {
                  ...values,
                  action: 'correct_expense',
                  operation: 'link_shipments',
                  expenseId: selected.expense.id,
                  category: selected.part.classification.name,
                  version: selected.expense.correctionVersion ?? 0,
                },
                { onlineOnly: true },
              );
              app.toast(result.message);
              setLink(undefined);
            }}
          />
        </Modal>
      )}
    </>
  );
}
