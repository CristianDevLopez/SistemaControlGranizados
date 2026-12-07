import { businessDay } from '../domain/business-date.ts';
import { payrollData, payrollLineTotal } from '../domain/payroll.ts';
import type { Expense, State } from '../domain/types.ts';

export function payrollExportRows(state: State, range?: { from: string; to: string }) {
  const inside = (date: string) => !range || (date >= range.from && date <= range.to);
  const payments = state.expenses.filter((expense) => expense.payroll && expense.status === 'approved');
  const relevant = new Set<string>();
  const days = payments.flatMap((expense) =>
    expense
      .payroll!.days.filter((day) => day.worked && inside(day.date))
      .map((day) => {
        relevant.add(expense.payroll!.liquidationId);
        return {
          fecha: day.date,
          persona: expense.supplier,
          valor: day.amount,
          nota: day.note,
          liquidacion: expense.payroll!.liquidationId,
        };
      }),
  );
  const liquidations = payrollData(state)
    .liquidations.filter(
      (entry) => !range || relevant.has(entry.id) || (entry.from <= range.to && entry.to >= range.from),
    )
    .map((entry) => ({
      liquidacion: entry.id,
      desde: entry.from,
      hasta: entry.to,
      estado: { draft: 'Borrador', pending: 'Por aprobar', approved: 'Aprobada' }[entry.status],
      fecha_pago: entry.paidAt ? businessDay(entry.paidAt) : '',
      origen: entry.source.startsWith('cash:')
        ? 'Caja del turno'
        : (state.locations.find((item) => item.id === entry.source)?.name ?? ''),
      total:
        entry.status === 'approved'
          ? payments
              .filter((expense) => expense.payroll!.liquidationId === entry.id)
              .reduce((sum, expense) => sum + expense.amount, 0)
          : payrollLineTotal(entry.lines),
    }));
  return { nomina_dias: days, nomina_liquidaciones: liquidations };
}

const pesos = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});

export function payrollReceipt(expense: Expense) {
  const payment = expense.payroll!;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Este equipo no pudo generar el comprobante.');
  const width = 720,
    margin = 42;
  ctx.font = '22px sans-serif';
  const wrap = (value: string) => {
    const lines: string[] = [];
    let line = '';
    for (const char of value) {
      if (ctx.measureText(line + char).width > width - 2 * margin) {
        const lastSpace = line.lastIndexOf(' ');
        if (lastSpace > 0) {
          lines.push(line.slice(0, lastSpace));
          line = line.slice(lastSpace + 1);
        } else {
          lines.push(line);
          line = '';
        }
      }
      line += char;
    }
    if (line) lines.push(line);
    return lines;
  };
  const title = wrap(expense.supplier);
  const days = payment.days
    .filter((day) => day.worked)
    .map((day) => ({
      label: day.date + ' · ' + pesos.format(day.amount),
      note: wrap(day.note),
    }));
  canvas.width = width;
  canvas.height = 272 + 31 * title.length + days.reduce((sum, day) => sum + 49 + 29 * day.note.length, 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#1b2635';
  ctx.textBaseline = 'top';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('Dexter’s Granizados', margin, margin);
  ctx.font = '24px sans-serif';
  ctx.fillText('Comprobante de nómina', margin, 90);
  let y = 133;
  ctx.font = 'bold 22px sans-serif';
  for (const line of title) {
    ctx.fillText(line, margin, y);
    y += 31;
  }
  ctx.font = '22px sans-serif';
  ctx.fillText(payment.from + ' al ' + payment.to, margin, y);
  y += 44;
  for (const day of days) {
    ctx.fillText(day.label, margin, y);
    y += 31;
    for (const line of day.note) {
      ctx.fillText(line, margin, y);
      y += 29;
    }
    y += 18;
  }
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText('Total · ' + pesos.format(expense.amount), margin, y);
  ctx.font = '22px sans-serif';
  ctx.fillText('Pagado el ' + businessDay(expense.at), margin, y + 37);
  const data = canvas.toDataURL('image/png').split(',')[1];
  if (!data) throw new Error('Este equipo no pudo generar el comprobante.');
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  return new File([bytes], 'comprobante-nomina-' + payment.from + '.png', { type: 'image/png' });
}
