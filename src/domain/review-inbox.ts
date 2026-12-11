import { expenseCustodianId } from './access.ts';
import { expensePaymentAssignee } from './expense-payment.ts';
import {
  isExpenseCorrection,
  planExpenseCorrection,
  expenseCorrectionCanApprove,
} from './expense-correction.ts';
import { auditCanReview } from './operational-audit.ts';
import { canApproveTurnCorrection } from './turn-correction.ts';
import { payrollReviewAllowed } from './payroll.ts';
import { canResolveProfitClaim, isProfitLine, profitLocation, profitSource } from './profit-distributions.ts';
import { requestLabels, shiftRequestLabel, type InboxEntry } from './requests.ts';
import type { Actor, Profile, State } from './types.ts';

export function reviewInbox(state: State, actor: Actor, profiles: Profile[], entries: InboxEntry[]) {
  const admins = [
    ...new Set([actor.id, ...profiles.filter((p) => p.role === 'admin' && p.active).map((p) => p.id)]),
  ];
  const task = (
    entry: InboxEntry,
    title: string,
    effect: string,
    assignees: string[],
    key = entry.item.id,
  ) => ({ entry, title, effect, assignees, key });
  const tasks = new Map<string, ReturnType<typeof task>>();
  for (const entry of entries) {
    if (!entry.pending) continue;
    const next = reviewTask(entry);
    if (!tasks.has(next.key)) tasks.set(next.key, next);
  }
  const actionable = [...tasks.values()].filter((item) => item.assignees.includes(actor.id));
  const waiting = [...tasks.values()].filter((item) => !item.assignees.includes(actor.id));
  return { actionable, waiting };

  function reviewTask(entry: InboxEntry) {
    if (entry.source === 'transfer') {
      const line = entry.item;
      if (isProfitLine(line)) {
        const title = line.profitShare.returnsFunds ? 'Devolución de utilidades' : 'Reparto de utilidades';
        if (line.status === 'disputed')
          return task(
            entry,
            title,
            'Resolver el reclamo',
            admins.filter((id) => canResolveProfitClaim(line, id)),
          );
        if (line.profitShare.approvals.length < 2)
          return task(
            entry,
            title,
            'Revisar y aprobar el reparto',
            admins.filter((id) => !line.profitShare.approvals.some((vote) => vote.by === id)),
            line.profitShare.requestId,
          );
        const origin = profitLocation(line);
        const source = profitSource(state, origin);
        const where = state.locations.find((location) => location.id === origin)?.name ?? 'la caja del turno';
        return task(
          entry,
          title,
          line.profitShare.returnsFunds
            ? 'Registrar la devolución a ' + where
            : 'Registrar la entrega desde ' + where,
          source?.custodianId ? [source.custodianId] : [],
        );
      }
      return line.status === 'requested'
        ? task(
            entry,
            'Salida de dinero',
            'Aprobar el movimiento',
            admins.filter((id) => !line.votes.includes(id)),
          )
        : task(
            entry,
            'Recepción de dinero',
            line.status === 'disputed' ? 'Corregir la recepción' : 'Confirmar la recepción',
            [line.recipientId].filter((id) => id !== line.by && id !== line.executedBy),
          );
    }
    if (entry.source === 'shift') {
      const shift = entry.item;
      const proposal = shift.v4Reviews?.at(-1);
      if (proposal?.status === 'pending')
        return task(
          entry,
          proposal.posterior ? 'Revisión posterior del turno' : 'Corrección del cierre',
          'Aprobar la propuesta y aplicar sus ajustes',
          admins.filter((id) => canApproveTurnCorrection(state, shift, proposal, id)),
        );
      const waitsForCashier =
        shift.closingReview?.status === 'returned' ||
        shift.blindClosing?.status === 'recount' ||
        shift.blindOpening?.status === 'recount' ||
        shift.blindOpening?.status === 'audit' ||
        (shift.status === 'open' && !!shift.closingCountId && shift.closingReview?.status !== 'pending');
      return task(
        entry,
        shiftRequestLabel(shift),
        waitsForCashier
          ? 'Completar el conteo o enviarlo a revisión'
          : shift.status === 'requested'
            ? 'Autorizar la apertura del turno'
            : 'Revisar el conteo y resolver sus diferencias',
        waitsForCashier
          ? [shift.cashierId]
          : admins.filter(
              (id) =>
                id !== shift.cashierId &&
                (shift.openingAuthorization?.mode !== 'contingency' || id !== shift.openingAuthorization.by),
            ),
      );
    }
    if (entry.source === 'payroll')
      return task(
        entry,
        'Liquidación de nómina',
        'Aprobar la liquidación y registrar su pago',
        admins.filter((id) => payrollReviewAllowed(state, entry.item, id)),
      );
    if (entry.source === 'expense') {
      const assignee = expensePaymentAssignee(entry.item);
      const reviewsCost =
        entry.item.status === 'pending'
          ? admins.filter((id) => id !== expenseCustodianId(state, entry.item))
          : [];
      const confirm = entry.item.payment?.status === 'pending_confirmation';
      return task(
        entry,
        assignee === actor.id
          ? confirm
            ? 'Confirmar pago'
            : 'Registrar pago'
          : 'Gasto · ' + entry.item.category,
        assignee === actor.id
          ? confirm
            ? 'Confirmar si salió de tu cuenta'
            : 'Elegir cómo se pagó'
          : 'Revisar y aprobar el costo',
        [...new Set([...reviewsCost, ...(assignee ? [assignee] : [])])],
      );
    }
    if (entry.source === 'shipment')
      return task(entry, 'Recibir mercancía', 'Registrar lo que llegó', admins);
    if (entry.source === 'receipt')
      return task(
        entry,
        'Recepción con novedades',
        'Revisar el daño o la entrega pendiente',
        admins.filter((id) => id !== entry.item.by),
      );
    if (entry.source === 'sale_transfer')
      return task(
        entry,
        'Transferencias del turno',
        'Confirmar que los pagos llegaron',
        admins,
        'sale-transfers:' + entry.shift.id,
      );
    if (entry.source === 'inventory_count')
      return task(entry, 'Conteo de inventario', 'Revisar el conteo y cerrar la diferencia', admins);

    const request = entry.item;
    if (request.supplySurplus)
      return task(entry, request.notes, 'Confirmar, corregir o pedir un recuento', admins);
    const change = request.change;
    if (change) {
      let reviewers = admins.filter(
        (id) => id !== request.by && !change.votes.some((vote) => vote.by === id),
      );
      if (isExpenseCorrection(request)) {
        try {
          const plan = planExpenseCorrection(state, change.command.payload, new Date().toISOString());
          reviewers = reviewers.filter((id) => expenseCorrectionCanApprove(state, id, plan));
        } catch {
          reviewers = [];
        }
      }
      return task(entry, change.label, 'Aprobar los cambios del resumen', reviewers);
    }
    const count =
      request.type === 'difference'
        ? state.counts.find((item) => item.id === request.referenceId)
        : undefined;
    const order = ['payment_change', 'void'].includes(request.type)
      ? state.orders.find((item) => item.id === request.referenceId)
      : undefined;
    const reviewers = admins.filter((id) => {
      if (count?.auditScope) return auditCanReview(state, id, count);
      if (count?.global || request.openingVoid || request.type === 'courtesy_excess' || request.reportedLoss)
        return id !== request.by;
      if (request.type === 'void')
        return (
          id !== request.by &&
          id !== order?.sellerId &&
          id !== order?.cashierId &&
          !state.payments.some((item) => item.orderId === order?.id && item.cashierId === id)
        );
      return true;
    });
    if (count?.global)
      return task(
        entry,
        'Arqueo global por aprobar',
        'Revisar el conteo y decidir si se ajusta el inventario',
        reviewers,
      );
    const effect =
      request.type === 'sync'
        ? 'Comprobar y resolver el registro'
        : request.type === 'payment_change'
          ? 'Aplicar o rechazar el cambio de pago'
          : request.type === 'difference'
            ? 'Resolver la diferencia registrada'
            : 'Revisar y decidir la solicitud';
    return task(
      entry,
      requestLabels[request.type],
      effect,
      request.type === 'shift_explanation' && !request.response ? [request.by] : reviewers,
    );
  }
}
