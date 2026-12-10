import { hasPermission, isShiftCashier, shiftBlocksSales } from './access.ts';
import { assert, cashExpected, colombiaMonth, eventId, id, locationBalance, money } from './engine.ts';
import type { Actor, Command, Profile, State, Transfer } from './types.ts';

export type ProfitLine = Transfer & { profitShare: NonNullable<Transfer['profitShare']> };

export function isProfitLine(transfer: Transfer): transfer is ProfitLine {
  return !!transfer.profitShare;
}

export function profitPeriodName(period: string) {
  if (!period) return 'Sin período';
  const label = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  }).format(new Date(period + '-01T12:00:00Z'));
  return label[0].toUpperCase() + label.slice(1).replace(' de ', ' ');
}

export function previousProfitPeriod(at: string) {
  const month = new Date(colombiaMonth(at) + '-01T12:00:00Z');
  month.setUTCMonth(month.getUTCMonth() - 1);
  return month.toISOString().slice(0, 7);
}

export function profitAmount(transfer: Transfer) {
  return transfer.profitShare?.returnsFunds ? -transfer.amount : (transfer.receivedAmount ?? transfer.amount);
}

export function profitSettlements(transfers: Transfer[]) {
  return transfers.filter(
    (line) =>
      line.type === 'profit' &&
      line.status !== 'cancelled' &&
      (!!line.executedAt || line.status === 'confirmed') &&
      !(
        line.profitShare?.returnsFunds &&
        transfers.some(
          (delivery) => delivery.id === line.profitShare?.correctsId && delivery.status === 'cancelled',
        )
      ),
  );
}

export function canClaimProfit(state: State, line: ProfitLine, partner: string, at: string) {
  if (
    line.recipientId !== partner ||
    !line.executedAt ||
    line.profitShare.claim ||
    !['confirmed', 'in_transit'].includes(line.status)
  )
    return false;
  const from =
    line.profitShare.claimFrom ??
    (line.profitShare.legacyClaim || line.status === 'in_transit'
      ? state.settings[0].profitClaimsPublishedAt
      : undefined);
  return !!from && at >= from && Date.parse(at) < Date.parse(from) + 7 * 86400000;
}

export function canResolveProfitClaim(line: ProfitLine, adminId: string) {
  return (
    line.status === 'disputed' &&
    !!line.profitShare.claim &&
    !line.profitShare.claim.resolution &&
    line.executedBy !== adminId &&
    line.profitShare.claim.by !== adminId
  );
}

export function profitLocation(line: ProfitLine) {
  return line.profitShare.returnsFunds ? line.to : line.from;
}

function cancelledProfitDelivery(state: State, line: ProfitLine) {
  if (!line.profitShare.returnsFunds || !line.profitShare.correctsId) return;
  return state.transfers.find(
    (item): item is ProfitLine =>
      item.id === line.profitShare.correctsId && isProfitLine(item) && item.status === 'cancelled',
  );
}

export function isPendingProfitAttempt(state: State, line: ProfitLine) {
  return line.status === 'requested' && !cancelledProfitDelivery(state, line);
}

export function profitReversalNeedsDestination(state: State, line: ProfitLine) {
  const place = profitLocation(line);
  const delivery = cancelledProfitDelivery(state, line);
  if (delivery && linkedReversalDestination(state, delivery) === place) return false;
  return state.shifts.some((shift) => 'cash:' + shift.id === place && shift.status === 'closed');
}

function linkedReversalDestination(state: State, delivery: ProfitLine) {
  const resolution = delivery.profitShare.claim?.resolution;
  if (!resolution?.cancelled) return;
  return (
    resolution.destinationId ??
    state.transfers.find((item) => item.id === resolution.reversalId)?.to ??
    state.transfers.find((item) => item.profitShare?.replacesAttemptId === delivery.id)?.from
  );
}

export function profitSource(state: State, source: unknown) {
  if (typeof source !== 'string' || !source) return;
  if (source.startsWith('cash:')) {
    const shift = state.shifts.find((item) => item.status === 'open' && source === 'cash:' + item.id);
    if (shift && !shiftBlocksSales(shift) && !state.settings[0].auditId)
      return {
        id: source,
        name: 'Caja del turno',
        custodianId: shift.cashierId,
        shift,
        balance: cashExpected(state, shift.id),
      };
    return;
  }
  const account = state.locations.find((item) => item.id === source && item.active);
  if (account)
    return {
      id: account.id,
      name: account.name,
      custodianId: account.custodianId,
      shift: undefined,
      balance: locationBalance(state, account.id),
    };
}

export function applyProfitDistribution(
  state: State,
  command: Command,
  actor: Actor,
  at: string,
  profiles: Profile[],
  evidence: (value: unknown) => string,
) {
  const { action, from, period, lines, note, requestId, transferId } = command.payload;
  assert(actor.online, 'Conéctate para registrar el reparto.', 'ONLINE_REQUIRED');
  assert(
    actor.role === 'admin' || action === 'deliver',
    'Esta acción requiere un administrador.',
    'FORBIDDEN',
  );

  if (action === 'request') {
    assert(
      typeof period === 'string' && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(period),
      'Selecciona el período.',
    );
    const source = profitSource(state, from);
    assert(source, 'Selecciona una cuenta o caja disponible.');
    const custodian = profiles.find((person) => person.id === source.custodianId && person.active);
    assert(
      custodian && (source.shift ? hasPermission(custodian, 'transfers') : custodian.role === 'admin'),
      'Selecciona una cuenta o caja con un custodio habilitado.',
    );
    const admins = new Set(
      profiles.filter((person) => person.active && person.role === 'admin').map((person) => person.id),
    );
    const corrections = command.payload.correctsId !== undefined;
    const returnsFunds = command.payload.returnsFunds === true;
    assert(!returnsFunds || corrections, 'Selecciona la entrega que se va a devolver.');
    assert(
      Array.isArray(lines) && lines.length > 0 && lines.length <= admins.size,
      'Agrega al menos un socio con monto.',
    );
    const participants = new Set<string>();
    const shares = lines.map((line: unknown) => {
      assert(line && typeof line === 'object', 'Revisa los montos por socio.');
      const raw = line as Record<string, unknown>;
      const recipientId = id(raw.recipientId, 'Socio');
      assert(
        admins.has(recipientId) && !participants.has(recipientId),
        'Selecciona socios activos distintos.',
      );
      participants.add(recipientId);
      return { recipientId, amount: money(raw.amount) };
    });
    const total = shares.reduce((sum, share) => sum + share.amount, 0);
    const correction = corrections
      ? state.transfers.find(
          (line) =>
            line.id === command.payload.correctsId &&
            isProfitLine(line) &&
            !line.profitShare.returnsFunds &&
            line.executedAt &&
            line.status !== 'cancelled',
        )
      : undefined;
    assert(
      note === undefined || (typeof note === 'string' && note.length <= 1000),
      'La nota admite hasta 1000 caracteres.',
    );
    const notes = typeof note === 'string' ? note.trim() : '';
    if (corrections) {
      assert(
        correction &&
          isProfitLine(correction) &&
          correction.profitShare.period === period &&
          shares.length === 1 &&
          shares[0].recipientId === correction.recipientId,
        'Conserva el período y el socio de la entrega original.',
      );
      assert(notes, 'Escribe el motivo de la corrección.');
      if (returnsFunds) {
        const returned = state.transfers.reduce(
          (sum, line) =>
            line.profitShare?.correctsId === correction.id &&
            line.profitShare.returnsFunds &&
            line.status !== 'cancelled'
              ? sum + line.amount
              : sum,
          0,
        );
        assert(
          total <= correction.amount - returned,
          'La devolución supera el monto disponible de esa entrega.',
        );
      }
    }
    if (!returnsFunds) assert(total <= source.balance, 'El total supera el saldo del origen.');

    const key = eventId(command, 'profit-distribution');
    for (const share of shares) {
      state.transfers.push({
        id: eventId(command, 'profit-share:' + share.recipientId),
        by: actor.id,
        at,
        from: returnsFunds ? 'partner' : source.id,
        to: returnsFunds ? source.id : 'partner',
        type: 'profit',
        status: 'requested',
        notes,
        votes: [],
        ...share,
        profitShare: {
          requestId: key,
          period,
          approvals: [],
          correctsId: correction?.id,
          returnsFunds: returnsFunds || undefined,
        },
      });
    }
    const amount = new Intl.NumberFormat('es-CO', {
      style: 'currency',
      currency: 'COP',
      maximumFractionDigits: 0,
    }).format(total);
    state.notifications.push({
      id: eventId(command, 'notify:profit-distribution'),
      type: 'traslado',
      channel: 'transferencias',
      referenceId: key,
      text: 'Reparto de utilidades por aprobar: ' + profitPeriodName(period) + ' · ' + amount + '.',
      at,
      status: 'pending',
      attempts: 0,
    });
    return { ref: key, message: 'Solicitud enviada para aprobación.' };
  }

  if (action === 'approve' || action === 'cancel') {
    const pending = state.transfers.filter(
      (line): line is ProfitLine =>
        isProfitLine(line) && line.profitShare.requestId === requestId && isPendingProfitAttempt(state, line),
    );
    assert(pending.length, 'El reparto ya no tiene partes pendientes.');
    if (action === 'cancel') {
      assert(
        typeof note === 'string' && note.trim() && note.length <= 1000,
        'Escribe el motivo de la anulación.',
      );
      for (const line of pending) {
        line.status = 'cancelled';
        line.cancellation = { by: actor.id, at, notes: note.trim() };
      }
      return { ref: pending[0].profitShare.requestId, message: 'Partes pendientes anuladas.' };
    }
    const { approvals } = pending[0].profitShare;
    assert(!approvals.some((vote) => vote.by === actor.id), 'Ya aprobaste este reparto.');
    assert(approvals.length < 2, 'El reparto ya está aprobado.');
    for (const line of pending) line.profitShare.approvals.push({ by: actor.id, at });
    return {
      ref: pending[0].profitShare.requestId,
      message: approvals.length === 2 ? 'Reparto aprobado.' : 'Aprobación registrada.',
    };
  }

  const line = state.transfers.find(
    (item): item is ProfitLine => item.id === transferId && isProfitLine(item),
  );
  assert(line, 'La parte del reparto no existe.');
  if (action === 'claim') {
    assert(
      canClaimProfit(state, line, actor.id, at),
      'El plazo de reclamo terminó o el movimiento ya fue revisado.',
    );
    assert(
      typeof note === 'string' && note.trim() && note.length <= 1000,
      'Escribe una nota para el reclamo.',
    );
    line.status = 'disputed';
    line.profitShare.claim = { by: actor.id, at, notes: note.trim() };
    return { ref: line.id, message: 'Reclamo enviado para revisión.' };
  }
  if (action === 'resolve_claim') {
    assert(
      canResolveProfitClaim(line, actor.id),
      'El reclamo debe resolverlo otro administrador.',
      'FORBIDDEN',
    );
    const claim = line.profitShare.claim!;
    const cancelled = command.payload.cancelled;
    assert(typeof cancelled === 'boolean', 'Selecciona si se entregó o si se anula.');
    assert(
      typeof note === 'string' && note.trim() && note.length <= 1000,
      'Escribe una nota para resolver el reclamo.',
    );
    if (!cancelled) {
      line.status = 'confirmed';
      claim.resolution = { by: actor.id, at, cancelled, notes: note.trim() };
      return { ref: line.id, message: 'Movimiento confirmado por otro administrador.' };
    }
    const original = profitLocation(line);
    const selected = command.payload.destination;
    const cancelledDelivery = cancelledProfitDelivery(state, line);
    const deliveryResolution = cancelledDelivery?.profitShare.claim?.resolution;
    const recordedDestination = cancelledDelivery && linkedReversalDestination(state, cancelledDelivery);
    const alreadyBalanced = !!deliveryResolution?.cancelled && recordedDestination === original;
    const closedCash = profitReversalNeedsDestination(state, line);
    assert(
      closedCash || selected === undefined || selected === original,
      'El reverso se registra en la caja o cuenta del movimiento original.',
    );
    // A linked same-account cancellation needs no new movement, even after that drawer closes.
    const destination = alreadyBalanced
      ? { id: original }
      : profitSource(state, closedCash ? selected : original);
    assert(destination, 'Selecciona la caja abierta o cuenta activa donde se registra el reverso.');
    const returnsFunds = line.profitShare.returnsFunds === true;
    const reversalFrom = returnsFunds ? destination.id : 'partner';
    let reversalTo = alreadyBalanced ? original : returnsFunds ? 'partner' : destination.id;
    if (deliveryResolution?.cancelled && cancelledDelivery && !alreadyBalanced) {
      // Finish the linked reversal at the original destination. A blocked drawer cannot be
      // treated as a same-account cancellation because that would leave its balance short.
      const reconciliation = profitSource(state, recordedDestination);
      const shift = state.shifts.find((item) => 'cash:' + item.id === recordedDestination);
      const auditActive =
        shift?.status === 'open' &&
        (!!state.settings[0].auditId ||
          shift.v5GlobalStatus === 'counting' ||
          shift.v5GlobalStatus === 'review');
      assert(
        reconciliation,
        auditActive
          ? 'Completa el arqueo de la caja de destino para anular la devolución. El reclamo sigue pendiente.'
          : 'La caja o cuenta de destino del reverso no está disponible. El reclamo sigue pendiente.',
      );
      reversalTo = reconciliation.id;
    }
    const linked = returnsFunds
      ? []
      : state.transfers.filter(
          (row) =>
            row.profitShare?.returnsFunds &&
            row.profitShare.correctsId === line.id &&
            row.status !== 'cancelled',
        );
    const net =
      line.amount - linked.filter((row) => row.executedAt).reduce((sum, row) => sum + row.amount, 0);
    assert(net >= 0, 'Las devoluciones superan el saldo de la entrega.');
    const reversalId =
      net && reversalFrom !== reversalTo ? eventId(command, 'profit-claim-reversal') : undefined;
    if (reversalId) {
      state.transfers.push({
        id: reversalId,
        from: reversalFrom,
        to: reversalTo,
        amount: net,
        notes: returnsFunds ? 'Devolución anulada' : 'Entrega anulada',
        type: 'transfer',
        status: 'confirmed',
        by: actor.id,
        recipientId: line.recipientId,
        executedBy: actor.id,
        confirmedBy: actor.id,
        executedAt: at,
        confirmedAt: at,
        at,
        votes: [],
        profitReversal: { transferId: line.id, returnsFunds },
      });
    }
    line.status = 'cancelled';
    claim.resolution = {
      by: actor.id,
      at,
      cancelled,
      notes: note.trim(),
      reversalId,
      destinationId: destination.id,
      ...(deliveryResolution?.cancelled &&
        cancelledDelivery && { reconcilesDeliveryId: cancelledDelivery.id }),
    };
    for (const pending of linked.filter((row) => !row.executedAt)) {
      pending.status = 'cancelled';
      pending.cancellation = { by: actor.id, at, notes: 'La entrega original fue anulada.' };
    }
    if (cancelledDelivery)
      return { ref: line.id, message: 'Devolución anulada. La entrega vinculada ya está anulada.' };
    state.transfers.push({
      id: eventId(command, 'profit-retry'),
      from: returnsFunds ? 'partner' : destination.id,
      to: returnsFunds ? destination.id : 'partner',
      amount: line.amount,
      notes: line.notes,
      type: 'profit',
      status: 'requested',
      by: line.by,
      recipientId: line.recipientId,
      at,
      votes: [],
      profitShare: {
        requestId: line.profitShare.requestId,
        period: line.profitShare.period,
        approvals: structuredClone(line.profitShare.approvals),
        correctsId: line.profitShare.correctsId,
        returnsFunds: line.profitShare.returnsFunds,
        replacesAttemptId: line.id,
      },
    });
    return {
      ref: line.id,
      message: returnsFunds
        ? 'Devolución anulada. Queda por devolver.'
        : 'Entrega anulada. Queda por entregar.',
    };
  }
  if (action === 'deliver') {
    assert(
      isPendingProfitAttempt(state, line) && line.profitShare.approvals.length === 2,
      'La parte debe estar pendiente y tener dos aprobaciones.',
    );
    const source = profitSource(state, command.payload.source ?? profitLocation(line));
    assert(source, 'La cuenta o caja ya no está disponible.');
    assert(source.id === profitLocation(line), 'Conserva la cuenta o caja aprobada.');
    assert(
      source.custodianId === actor.id &&
        (source.shift
          ? hasPermission(actor, 'transfers') && isShiftCashier(actor, source.shift)
          : actor.role === 'admin'),
      'Solo el custodio puede registrar la entrega.',
      'FORBIDDEN',
    );
    if (!line.profitShare.returnsFunds)
      assert(line.amount <= source.balance, 'El monto supera el saldo actual del origen.');
    assert(
      note === undefined || (typeof note === 'string' && note.length <= 1000),
      'La nota admite hasta 1000 caracteres.',
    );
    if (command.payload.evidenceId !== undefined && command.payload.evidenceId !== '') {
      const proof = evidence(command.payload.evidenceId);
      assert(
        state.attachments.some(
          (photo) => photo.id === proof && photo.by === actor.id && photo.status === 'uploaded',
        ),
        'Sube el comprobante antes de registrar el movimiento.',
      );
      line.evidenceId = proof;
    }
    if (typeof note === 'string' && note.trim()) line.profitShare.deliveryNote = note.trim();
    line.executedAt = at;
    line.executedBy = actor.id;
    if (line.profitShare.returnsFunds) line.to = source.id;
    else line.from = source.id;
    if (source.shift && !line.profitShare.returnsFunds) line.executionShiftId = source.shift.id;
    line.profitShare.claimFrom = at;
  } else {
    assert(line.recipientId === actor.id, 'Solo el socio de esta parte puede confirmar.', 'FORBIDDEN');
    if (action === 'confirm' && line.status === 'confirmed' && line.recipientId === actor.id)
      return { ref: line.id, message: 'El movimiento ya está listo.' };
    assert(
      action === 'confirm' && line.status === 'in_transit',
      'La parte no está pendiente de confirmación.',
    );
  }
  line.status = 'confirmed';
  line.receivedAmount = line.amount;
  line.confirmedBy = actor.id;
  line.confirmedAt = at;
  return { ref: line.id, message: line.profitShare.returnsFunds ? 'Devuelta · Listo' : 'Entregada · Listo' };
}
