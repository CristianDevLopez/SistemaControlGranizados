import { articles, countHasDifferences } from '../domain/engine.ts';
import type { Shift } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { date, money } from './components.tsx';

const reasons = {
  first: 'Coincidió al primer conteo',
  second: 'Coincidió al segundo conteo',
  differences: 'Conteo con diferencias',
  audit: 'Arqueo de apertura',
  contingency: 'Apertura de contingencia',
};

export function ShiftAuthorization({ shift }: { shift: Shift }) {
  const { state, profiles } = useApp().data!;
  const name = (id: string) => profiles.find((profile) => profile.id === id)?.name ?? 'Administrador';
  const authorization = shift.openingAuthorization;
  const opening = shift.blindOpening;
  const oldOpening = opening?.review;
  const closing = shift.closingReview;
  const closeCount = state.counts.find((item) => item.id === shift.closingCountId);
  const labels = new Map(articles(state).map((item) => [item.id, item.name]));
  const closeReason = closeCount?.blindAttempt
    ? countHasDifferences(closeCount)
      ? reasons.differences
      : closeCount.blindAttempt === 1
        ? reasons.first
        : reasons.second
    : undefined;
  const adjustment = (items: Record<string, number> | undefined) =>
    items &&
    Object.keys(items).length > 0 && (
      <ul>
        {Object.entries(items).map(([id, amount]) => (
          <li key={id}>
            {labels.get(id) ?? 'Artículo archivado'} {amount > 0 && '+'}
            {amount.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
          </li>
        ))}
      </ul>
    );
  return (
    <>
      {authorization?.mode === 'automatic' && (
        <p>
          Apertura automática · {reasons.first} · {date(authorization.at)}
        </p>
      )}
      {authorization?.mode === 'admin' && authorization.by && (
        <>
          <p>
            Apertura autorizada por {name(authorization.by)} · {date(authorization.at)} ·{' '}
            {reasons[authorization.reason]}
            {authorization.notes && ' · ' + authorization.notes}
          </p>
          {adjustment(authorization.inventoryAdjustments)}
        </>
      )}
      {(authorization?.mode === 'contingency' || (!authorization && shift.offlineAuthorizedBy)) && (
        <p>
          Autorizada por contingencia por {name(authorization?.by ?? shift.offlineAuthorizedBy ?? '')}
          {authorization && ' · ' + date(authorization.at)}
          {opening?.status !== 'reviewed' && ' · Pendiente de revisión'}
        </p>
      )}
      {shift.openingInventoryReview && (
        <>
          <p>
            Inventario ajustado por {name(shift.openingInventoryReview.by)} ·{' '}
            {date(shift.openingInventoryReview.at)}
            {shift.openingInventoryReview.notes && ' · ' + shift.openingInventoryReview.notes}
          </p>
          {adjustment(shift.openingInventoryReview.items)}
        </>
      )}
      {authorization?.mode === 'contingency' && opening?.status === 'reviewed' && oldOpening && (
        <p>
          Contingencia revisada por {name(oldOpening.by)} · {date(oldOpening.at)}
          {oldOpening.notes && ' · ' + oldOpening.notes}
        </p>
      )}
      {!authorization && oldOpening && ['authorized', 'reviewed'].includes(opening?.status ?? '') && (
        <p>
          Apertura autorizada por {name(oldOpening.by)} · {date(oldOpening.at)}
          {oldOpening.notes && ' · ' + oldOpening.notes}
        </p>
      )}
      {!authorization &&
        !oldOpening &&
        !shift.offlineAuthorizedBy &&
        shift.authorizedBy &&
        shift.openedAt && (
          <p>
            Autorización de apertura registrada por {name(shift.authorizedBy)} · {date(shift.openedAt)}
          </p>
        )}
      {opening?.status === 'review' && (
        <p>Apertura por autorizar{opening.reviewReason && ' · ' + reasons[opening.reviewReason]}</p>
      )}
      {shift.cashCorrections
        ?.filter((entry) => entry.label)
        .map((entry) => (
          <p key={entry.eventId}>
            {entry.label} · Diferencia {money(entry.difference)} · {name(entry.by)} · {date(entry.at)}
          </p>
        ))}
      {closing?.automatic && (
        <p>
          Cierre automático · {reasons.first}
          {closing.at && ' · ' + date(closing.at)}
        </p>
      )}
      {closing?.status === 'approved' && !closing.automatic && closing.by && (
        <>
          <p>
            Cierre aprobado por {name(closing.by)}
            {closing.at && ' · ' + date(closing.at)}
            {closeReason && ' · ' + closeReason}
            {closing.notes && ' · ' + closing.notes}
          </p>
          {adjustment(closing.inventoryAdjustments)}
        </>
      )}
      {closing?.status === 'pending' && <p>Cierre por aprobar{closeReason && ' · ' + closeReason}</p>}
    </>
  );
}
