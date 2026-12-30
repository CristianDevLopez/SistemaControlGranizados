import { CashActions } from './CashActions.tsx';
import { CashProfitDeliveries } from './ProfitDistributions.tsx';
import { operatingDay, shiftBusinessDate } from '../domain/operating-day.ts';
import { MorningReadings, morningReadingsFromForm } from './TankReadings.tsx';
import { GlobalCountDialog } from './V5Inventory.tsx';
import { turnMoneyCards } from '../domain/employee-view.ts';
import { ShiftAuthorization } from './ShiftAuthorization.tsx';
import { businessDay } from '../domain/business-date.ts';
import { openingContext } from '../domain/payroll.ts';
import { scheduledAt } from '../domain/payroll-week.ts';
import { useEffect, useRef, useState } from 'react';
import { Plus, ClipboardCheck, ShieldCheck, Wallet } from 'lucide-react';
import { useApp } from '../lib/store.tsx';
import { CancelShiftButton } from './CancelShift.tsx';
import { AbsentClosingButton, AbsentClosingNotice } from './AbsentClosing.tsx';
import { parseMoney } from '../lib/money.ts';
import { api } from '../lib/api.ts';
import {
  blindCountArticles,
  shiftCountArticles,
  countArticles,
  countPaymentMethods,
  paymentsByMethod,
  cashExpected,
  closingSupplyOptions,
  closingNeedsRecount,
} from '../domain/engine.ts';
import { isSale } from '../domain/payment-methods.ts';
import { hasPermission, isShiftCashier, shiftBlocksSales } from '../domain/access.ts';
import { hasPosteriorClosingReview, inRehearsalPeriod } from '../domain/closing-archive.ts';
import { transferAccountName } from './payment-labels.ts';
import type { ClosingCountMode, ClosingPreview, CommandType, Shift } from '../domain/types.ts';
import { openingItemsField } from './CashAudit.tsx';
import { OperationalCountDialog, RemoveAuditButton } from './OperationalAudit.tsx';
import { auditCanCount } from '../domain/operational-audit.ts';
import { VisibleClosing } from './VisibleClosing.tsx';
import { OwnClosing } from './OwnClosing.tsx';
import { RegisterCashExpense } from './RegisterCashExpense.tsx';
import { MerchandiseArrivals, useMerchandiseBeforeCount } from './Merchandise.tsx';
import { ClosingComparison, closingHasDifferences, type ClosingValues } from './ClosingReview.tsx';
import {
  Badge,
  Empty,
  FieldsForm,
  Modal,
  MoneyInput,
  Panel,
  Stat,
  date,
  money,
  stateNames,
  type Field,
} from './components.tsx';

const closingModes: Record<ClosingCountMode, string> = {
  cash: 'Cierre básico',
  simple: 'Cierre básico',
  full: 'Cierre básico',
};

function closingModeLabel(shift: Shift) {
  return closingModes[
    shift.closingCountMode ?? (shift.blindOpening && !shift.blindOpening.depth ? 'full' : 'simple')
  ];
}

export function CountDialog({
  kind,
  shift,
  onClose,
}: {
  kind: 'opening' | 'closing' | 'audit';
  shift: Shift;
  onClose: () => void;
}) {
  const app = useApp(),
    { state, actor } = app.data!;
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [skip, setSkip] = useState(false),
    [draft, setDraft] = useState<ClosingValues | null>(null),
    [preview, setPreview] = useState<ClosingPreview | null>(null);
  const changes = useRef(0);
  const differences = !!draft && !!preview && closingHasDifferences(draft, preview);
  const list = countArticles(state, kind, shift);
  const paymentMethods = countPaymentMethods(state, shift.id, kind);
  const request = kind === 'audit' ? state.settings[0].auditRequest : undefined;
  const openingAudit = request?.opening === true;
  const countsCash = request?.cash ?? true;
  const checklist =
    kind === 'opening' && shift.blindOpening?.depth
      ? (state.settings[0].openingChecklist ?? [])
      : kind === 'closing' && shift.blindOpening?.depth
        ? (state.settings[0].closingChecklist ?? [])
        : kind === 'audit' && !openingAudit
          ? []
          : ((kind === 'closing' ? state.settings[0].closingChecklist : state.settings[0].openingChecklist) ??
            []);
  return (
    <Modal
      title={
        openingAudit
          ? 'Arqueo de apertura'
          : kind === 'opening'
            ? 'Conteo de apertura'
            : kind === 'closing'
              ? 'Cierre de caja'
              : 'Arqueo sorpresa'
      }
      onClose={onClose}
    >
      <p className="modal-intro">
        {kind === 'closing'
          ? 'Ingresa el conteo y revisa la comparación antes de enviarlo al administrador.'
          : 'Cuenta antes de ver lo esperado. Se conservará este registro original y cualquier revisión posterior.'}
        {kind === 'closing' && ` ${closingModeLabel(shift)}. Verifica los cobros del turno por cada cuenta.`}
      </p>
      <form
        className="fields-form"
        onChange={(e) => {
          if ((e.target as unknown as HTMLInputElement).name === 'confirmDifferences') return;
          changes.current++;
          setDraft(null);
          setPreview(null);
        }}
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          const form = new FormData(e.currentTarget);
          try {
            const items = Object.fromEntries(list.map((x) => [x.id, Number(form.get(x.id))]));
            if (kind === 'closing' && !draft) {
              const values = {
                cash: parseMoney(form.get('cash')) ?? 0,
                items,
                payments: Object.fromEntries(
                  paymentMethods.map(({ id }) => [id, parseMoney(form.get(id), true) ?? 0]),
                ),
              };
              const version = changes.current;
              if (app.online) {
                await app.sync();
                const expected = await api<ClosingPreview>('closing-preview', { shiftId: shift.id });
                if (changes.current !== version) return;
                setPreview(expected);
              }
              setDraft(values);
              return;
            }
            await app.run(kind === 'audit' ? 'finish_audit' : 'count', {
              kind,
              ...(kind === 'opening' ? { morningReadings: morningReadingsFromForm(form) } : {}),
              shiftId: shift.id,
              ...(kind === 'closing' ? { closingCountMode: shift.closingCountMode } : {}),
              ...(kind === 'audit' ? { auditId: state.settings[0].auditId } : {}),
              cash: skip || !countsCash ? undefined : parseMoney(form.get('cash')),
              items,
              ...(kind === 'closing' || kind === 'audit'
                ? {
                    payments: Object.fromEntries(
                      paymentMethods.map(({ id }) => [id, parseMoney(form.get(id), true)]),
                    ),
                  }
                : {}),
              skip,
              retained: parseMoney(form.get('retained')) ?? 0,
              locationId: form.get('locationId') || undefined,
              notes: form.get('notes'),
              checklist: Object.fromEntries(
                checklist.map((_, index) => [index, form.get(`check:${index}`) === 'on']),
              ),
              ...(kind === 'closing' && preview ? { preview } : {}),
            });
            app.toast(
              kind === 'closing'
                ? 'Cuadre enviado. Pendiente de aprobación administrativa.'
                : 'Conteo registrado. Las diferencias quedan para revisión.',
            );
            onClose();
          } catch (e) {
            setError((e as Error).message);
            setDraft(null);
            setPreview(null);
          } finally {
            setBusy(false);
          }
        }}
      >
        {checklist.map((task, index) => (
          <label className="check-inline" key={index}>
            <input name={`check:${index}`} type="checkbox" required={!skip} />
            {task}
          </label>
        ))}
        {kind === 'opening' && state.settings[0].skipOpeningCount && (
          <label className="check-inline">
            <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} />
            Omitir por contingencia y dejar pendiente
          </label>
        )}
        {!skip && (
          <>
            {countsCash && (
              <label className="field">
                <span>Efectivo contado *</span>
                <MoneyInput name="cash" required placeholder="Cuenta el efectivo real" />
              </label>
            )}
            {paymentMethods.map(({ id, account }) => {
              const label = `${openingAudit ? 'Saldo de apertura' : 'Transferencias verificadas'} · ${transferAccountName(account)} *`;
              return (
                <label className="field" key={id}>
                  <span>{label}</span>
                  <MoneyInput name={id} ariaLabel={label} required allowNegative />
                  <small>
                    {openingAudit
                      ? 'Verifica el saldo de la cuenta al abrir la caja.'
                      : 'Resta las devoluciones a los cobros del turno en esta cuenta. Si no hubo movimientos, registra 0.'}
                  </small>
                </label>
              );
            })}
            {kind === 'opening' && !shift.blindOpening?.selection && <MorningReadings />}
            <div className="count-list">
              {list.map((x) => (
                <label key={x.id}>
                  <span>
                    {x.name}
                    <small>
                      {kind === 'closing' && x.id.startsWith('cup:')
                        ? 'Vasos sueltos del paquete abierto'
                        : x.unit}
                    </small>
                  </span>
                  <input
                    aria-label={x.name}
                    name={x.id}
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    required
                    placeholder="Contado"
                  />
                </label>
              ))}
            </div>
          </>
        )}
        {kind === 'closing' && (
          <>
            <label className="field">
              <span>Efectivo reservado para la siguiente apertura *</span>
              <MoneyInput name="retained" required />
              <small>
                El remanente se solicita entregar o consignar. Solicitarlo no confirma que haya salido.
              </small>
            </label>
            <label className="field">
              <span>Destino del remanente</span>
              <select name="locationId">
                <option value="">Seleccionar si hay remanente…</option>
                {state.locations
                  .filter((x) => x.active && x.custodianId !== actor.id)
                  .map((x) => (
                    <option value={x.id} key={x.id}>
                      {x.name} · {x.type === 'bank' ? 'Consignación' : 'Efectivo'}
                    </option>
                  ))}
              </select>
            </label>
          </>
        )}
        <label className="field">
          <span>Novedades</span>
          <textarea name="notes" maxLength={1500} placeholder="Explica cualquier contingencia del conteo" />
        </label>
        {draft && kind === 'closing' && (
          <div className="closing-review wide">
            <h3>Revisión previa del cuadre</h3>
            {preview ? (
              <>
                <ClosingComparison
                  values={draft}
                  preview={preview}
                  labels={Object.fromEntries(list.map((a) => [a.id, a.name]))}
                />
                <p>
                  {differences
                    ? 'Revisa los valores y corrige los campos si hace falta. Puedes enviarlo provisionalmente si las diferencias continúan.'
                    : 'Todo coincide. El administrador debe verificar y aprobar el cierre.'}
                </p>
              </>
            ) : (
              <p className="notice warning">
                Sin conexión: no se pueden verificar los saldos del sistema. El cierre será provisional y se
                revisará al sincronizar.
              </p>
            )}
            {(differences || !preview) && (
              <label className="check-inline">
                <input type="checkbox" name="confirmDifferences" required />
                Revisé el conteo y deseo enviarlo provisionalmente al administrador
              </label>
            )}
          </div>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="form-actions">
          <button className="button secondary" type="button" onClick={onClose}>
            Cancelar
          </button>
          <button className="button primary" disabled={busy}>
            {busy
              ? 'Procesando…'
              : kind !== 'closing'
                ? 'Registrar conteo'
                : !draft
                  ? 'Revisar cuadre'
                  : differences || !preview
                    ? 'Enviar provisional a revisión'
                    : 'Enviar cuadre a revisión'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
type EmployeeCountKind = 'opening' | 'closing' | 'opening_audit' | 'audit';

function BlindCountDialog({
  kind,
  shift,
  onClose,
}: {
  kind: EmployeeCountKind;
  shift: Shift;
  onClose: () => void;
}) {
  if (kind === 'closing') return <VisibleClosing shift={shift} onClose={onClose} />;
  return <OpeningCountDialog kind={kind} shift={shift} onClose={onClose} />;
}

function OpeningCountDialog({
  kind,
  shift,
  onClose,
}: {
  kind: Exclude<EmployeeCountKind, 'closing'>;
  shift: Shift;
  onClose: () => void;
}) {
  const app = useApp();
  const { state } = app.data!;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request =
    kind === 'opening_audit'
      ? shift.blindOpening?.audit
      : kind === 'audit'
        ? state.settings[0].auditRequest
        : null;
  const list = (
    kind === 'opening'
      ? shiftCountArticles(state, shift, kind)
      : kind === 'audit'
        ? countArticles(state, kind, shift)
        : blindCountArticles(state)
  ).filter((a) => !request || request.items.includes(a.id));
  const cash =
    kind === 'opening' && shift.blindOpening?.selection
      ? shift.blindOpening.selection.cash
      : request?.cash !== false || (kind === 'audit' && !list.length);
  const attempt = kind === 'opening' && shift.blindOpening?.status === 'recount' ? 2 : 1;
  const [expectedOpening, setExpectedOpening] = useState<{ cash: number; items: Record<string, number> }>();
  const firstOpening = state.counts.find((c) => c.id === shift.blindOpening?.countIds?.[0]);
  const [openingDraft, setOpeningDraft] = useState<Record<string, number>>(() => ({
    ...firstOpening?.items,
    cash: firstOpening?.cash ?? 0,
  }));
  useEffect(() => {
    if (attempt !== 2 || shift.blindOpening?.selection) return;
    let active = true;
    api<{ cash: number; items: Record<string, number> }>('opening-preview', { shiftId: shift.id })
      .then((value) => {
        if (active) setExpectedOpening(value);
      })
      .catch((error: Error) => {
        if (active) setError(error.message);
      });
    return () => {
      active = false;
    };
  }, [attempt, shift.id]);
  const title =
    kind === 'opening_audit' || (kind === 'audit' && state.settings[0].auditRequest?.opening)
      ? 'Arqueo de apertura'
      : kind === 'audit'
        ? 'Arqueo sorpresa'
        : kind === 'opening'
          ? shift.reconcileClosingId
            ? 'Arqueo completo de apertura'
            : 'Conteo de apertura'
          : 'Conteo de apertura';
  const checklist =
    (kind === 'opening' && shift.blindOpening?.depth) ||
    (kind === 'audit' && state.settings[0].auditRequest?.opening && !shift.openingCountId)
      ? (state.settings[0].openingChecklist ?? [])
      : [];
  if (kind === 'opening' && ['counting', 'due'].includes(shift.v5GlobalStatus ?? ''))
    return <GlobalCountDialog shift={shift} onClose={onClose} />;
  return (
    <Modal title={attempt === 2 ? `${title} · Recuento` : title} onClose={onClose}>
      {kind === 'opening' && shift.blindOpening?.depth && (
        <p>{shift.blindOpening.depth === 'deep' ? 'Arqueo configurado' : 'Conteo de apertura'}</p>
      )}
      <form
        className="fields-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          const data = new FormData(event.currentTarget);
          const payload = {
            shiftId: shift.id,
            ...(kind === 'opening' ? { morningReadings: morningReadingsFromForm(data) } : {}),
            cash: cash ? parseMoney(data.get('cash')) : undefined,
            items: Object.fromEntries(list.map((a) => [a.id, Number(data.get(a.id))])),
          };
          try {
            const result = await app.run(
              kind === 'opening_audit'
                ? 'submit_blind_opening_audit'
                : kind === 'audit'
                  ? 'finish_audit'
                  : 'submit_blind_count',
              {
                ...payload,
                ...(kind === 'opening_audit'
                  ? { auditId: request?.id }
                  : kind === 'audit'
                    ? {
                        auditId: state.settings[0].auditId,
                        checklist: Object.fromEntries(
                          checklist.map((_, index) => [index, data.get(`check:${index}`) === 'on']),
                        ),
                      }
                    : {
                        kind,
                        attempt,
                        checklist: Object.fromEntries(
                          checklist.map((_, index) => [index, data.get(`check:${index}`) === 'on']),
                        ),
                      }),
              },
              { onlineOnly: true },
            );
            app.toast(kind === 'audit' ? 'Arqueo registrado.' : result.message);
            onClose();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {kind === 'opening' && !shift.blindOpening?.selection && <MorningReadings />}
        {checklist.map((task, index) => (
          <label className="check-inline" key={index}>
            <input name={`check:${index}`} type="checkbox" required />
            {task}
          </label>
        ))}
        {cash && (
          <label
            className={
              expectedOpening && openingDraft.cash !== expectedOpening.cash ? 'field count-mismatch' : 'field'
            }
          >
            <span>Efectivo contado *</span>
            <MoneyInput
              onChange={(_, amount) => setOpeningDraft((v) => ({ ...v, cash: amount ?? 0 }))}
              name="cash"
              defaultValue={
                attempt === 2
                  ? state.counts.find((c) => c.id === shift.blindOpening?.countIds?.[0])?.cash
                  : undefined
              }
              required
            />
            {expectedOpening && <small>Debería haber {money(expectedOpening.cash)}</small>}
          </label>
        )}
        <div className="count-list">
          {list.map((article) => (
            <label
              key={article.id}
              className={
                expectedOpening && openingDraft[article.id] !== (expectedOpening.items[article.id] ?? 0)
                  ? 'count-mismatch'
                  : undefined
              }
            >
              <span>
                {article.name}
                {expectedOpening && <small>Debería haber {expectedOpening.items[article.id] ?? 0}</small>}
                <small>
                  {article.id.startsWith('cup:')
                    ? 'Vasos sueltos'
                    : article.id.startsWith('package:')
                      ? 'Paquetes cerrados'
                      : article.id.startsWith('sealed_bag:')
                        ? 'Bolsas selladas'
                        : article.unit}
                </small>
              </span>
              <input
                aria-label={article.name}
                onChange={(e) => setOpeningDraft((v) => ({ ...v, [article.id]: Number(e.target.value) }))}
                defaultValue={
                  attempt === 2
                    ? state.counts.find((c) => c.id === shift.blindOpening?.countIds?.[0])?.items[article.id]
                    : undefined
                }
                name={article.id}
                type="number"
                min="0"
                max="1000000"
                step="1"
                inputMode="numeric"
                required
              />
            </label>
          ))}
        </div>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="form-actions">
          <button className="button secondary" type="button" onClick={onClose} disabled={busy}>
            Cancelar
          </button>
          <button className="button primary" disabled={busy || !app.online}>
            {busy ? 'Enviando…' : 'Enviar conteo'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function employeeShiftStatus(shift: Shift) {
  if (hasPosteriorClosingReview(shift)) return 'Con revisión posterior';
  if (shift.closingReview?.automatic)
    return shift.blindOpening?.status === 'authorized'
      ? 'Cierre automático · Apertura con diferencia en revisión'
      : 'Cierre automático';
  if (shift.closingReview?.status === 'pending') return 'Cierre por aprobar';
  if (shift.blindOpening?.status === 'review') return 'Apertura por autorizar';
  if (shift.blindOpening?.status === 'recount' || shift.blindClosing?.status === 'recount')
    return 'En recuento';
  const opening = shift.blindOpening?.status;
  if (
    opening === 'audit' ||
    opening === 'authorized' ||
    (shift.closingReview?.status !== 'approved' && shift.blindClosing?.status === 'review')
  )
    return 'En revisión';
  if (opening === 'reviewed' || shift.closingReview?.status === 'approved') return 'Revisado';
  if (shift.blindClosing?.status === 'matched' || opening === 'matched') return 'Coincidió';
  return shift.status === 'closed' || shift.status === 'provisional' ? 'En revisión' : undefined;
}

function TurnMoney({ cards }: { cards: ReturnType<typeof turnMoneyCards> | undefined }) {
  if (!cards?.length) return null;
  return (
    <Panel title="Ventas y movimientos del turno">
      <div className="stats-grid">
        {cards.map((card) => (
          <Stat
            key={card.id}
            label={card.name}
            value={money(card.amount)}
            note={`${card.count} ${card.id.startsWith('expenses') || card.id.startsWith('handoffs') ? 'movimientos' : 'pagos'} · ${card.confirmed} confirmados`}
          />
        ))}
      </div>
    </Panel>
  );
}

function EmployeeCash() {
  const app = useApp();
  const { state, actor } = app.data!;
  const shifts = state.shifts.filter((s) => s.cashierId === actor.id);
  const today = operatingDay(state.settings[0]);
  const todayShifts = shifts.filter((shift) => shiftBusinessDate(state, shift) === today);
  const active = shifts.find((s) => ['open', 'requested', 'provisional'].includes(s.status));
  const opening = active?.blindOpening?.status;
  const recount = !!active && closingNeedsRecount(active);
  const { auditId, auditRequest } = state.settings[0];
  const operationalAudit = auditRequest?.scope ? auditRequest : undefined;
  const owns = hasPermission(actor, 'shifts') && isShiftCashier(actor, active);
  // Cualquier cajero con permiso pide turno desde su equipo. Con el turno de otro cajero abierto, solo envía a caja.
  const canStart = actor.role !== 'apoyo' && hasPermission(actor, 'shifts') && !state.sharedShift;
  const sharedRegister = !!actor.registerAuthorizedBy;
  // Con la semana publicada, quien está programado a esta hora abre sin esperar a un admin.
  const myTurn = scheduledAt(state.ownPayrollSchedule?.weeks, new Date().toISOString()).find(
    (item) => item.personId === actor.id,
  );
  const [count, setCount] = useState<EmployeeCountKind | null>(null);
  const { beforeCount, merchandisePrompt } = useMerchandiseBeforeCount();
  const [employeeTab, setEmployeeTab] = useState<'current' | 'history'>('current');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [handoff, setHandoff] = useState<string | null>(null);
  const [handoffDestination, setHandoffDestination] = useState('');
  const destinations = state.transferDestinations ?? [];
  const pendingHandoff = state.cashHandoffs?.find((item) => item.id === handoff);
  const canHandoff =
    active?.status === 'open' &&
    isShiftCashier(actor, active) &&
    hasPermission(actor, 'transfers') &&
    !shiftBlocksSales(active) &&
    !auditId;
  return (
    <div className="page-stack">
      {merchandisePrompt}
      {state.settings[0].v4Enabled && <MerchandiseArrivals />}
      <div className="page-toolbar">
        <h2>{sharedRegister ? 'Caja del local' : 'Mi turno'}</h2>
        {!active && canStart && (
          <button
            className="button primary"
            disabled={
              starting ||
              !app.online ||
              !!auditId ||
              !!state.registerClosingPending ||
              (sharedRegister && !!state.sharedShift)
            }
            onClick={() => {
              const request = async () => {
                setStarting(true);
                setError('');
                try {
                  const result = await app.run('request_shift', {}, { onlineOnly: true });
                  // El servidor dice si abrió (programado o caja del local) o si quedó la solicitud.
                  // Si no trae un mensaje propio (servidor anterior), es una solicitud pendiente.
                  app.toast(
                    result.message && result.message !== 'Registro guardado.'
                      ? result.message
                      : 'Solicitud enviada. Un administrador debe autorizar el turno.',
                  );
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setStarting(false);
                }
              };
              if (state.settings[0].nextOpeningAudit?.scope) beforeCount(request);
              else void request();
            }}
          >
            <Plus size={17} />
            {starting ? (sharedRegister || myTurn ? 'Abriendo…' : 'Solicitando…') : 'Abrir turno'}
          </button>
        )}
      </div>
      {!active && canStart && myTurn && !sharedRegister && (
        <p className="notice info" role="status">
          Te toca {myTurn.plan}. Abres sin esperar autorización.
        </p>
      )}
      {sharedRegister && !active && state.registerClosingPending && (
        <p className="notice info" role="status">
          Un administrador debe confirmar el cierre anterior. Después podrás abrir y contar tu turno.
        </p>
      )}
      {!app.online && canStart && (
        <div className="notice info">Conéctate para abrir, contar o cerrar el turno.</div>
      )}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {opening === 'recount' && (
        <p className="notice warning" role="status">
          Algo no coincide. Este será tu segundo conteo.
        </p>
      )}
      {opening === 'matched' && (
        <p className="notice success" role="status">
          Apertura automática · coincidió al primer conteo. Ya puedes vender.
        </p>
      )}
      {opening === 'review' && (
        <p className="notice warning" role="status">
          Apertura por autorizar.
        </p>
      )}
      <div className="tabs" aria-label="Secciones de mi turno">
        <button
          className={employeeTab === 'current' ? 'active' : ''}
          onClick={() => setEmployeeTab('current')}
        >
          Turno actual
        </button>
        <button
          className={employeeTab === 'history' ? 'active' : ''}
          onClick={() => setEmployeeTab('history')}
        >
          Mis turnos
        </button>
      </div>
      {employeeTab === 'current' && (
        <>
          <OwnClosing day={today} />
          {active && (
            <Panel title="Turno actual" action={<RegisterCashExpense key={active.id} shift={active} />}>
              <div className="shift-summary">
                <div className="large-icon">
                  <Wallet size={26} />
                </div>
                <div>
                  <h3>{actor.name}</h3>
                  <p>{date(active.openedAt ?? active.requestedAt)}</p>
                </div>
                <Badge
                  tone={
                    active.status === 'open' && !shiftBlocksSales(active) && !auditId ? 'green' : 'orange'
                  }
                >
                  {opening === 'review'
                    ? 'En revisión'
                    : shiftBlocksSales(active) || auditId
                      ? opening === 'recount' || active.blindClosing?.status === 'recount'
                        ? 'En recuento'
                        : 'Conteo pendiente'
                      : stateNames[active.status]}
                </Badge>
              </div>
              {active.absentClosing && (
                <p className="notice warning">
                  Un administrador está cerrando este turno en tu ausencia. Ya no puedes vender ni cerrar en
                  él.
                </p>
              )}
              {active.status === 'requested' && (
                <p className="notice info">Apertura pendiente de autorización de un administrador.</p>
              )}
              {active.status === 'open' && opening === 'pending' && (
                <p className="notice info">
                  {active.previousRegisterShiftId
                    ? 'Relevo de caja. Cuenta la apertura de tu turno antes de cobrar.'
                    : active.scheduledOpening && !active.authorizedBy
                      ? 'Abriste tu turno programado. Presenta el conteo para empezar a vender.'
                      : 'Apertura autorizada. Presenta el conteo para empezar a vender.'}
                </p>
              )}
              {opening === 'matched' && (
                <p className="notice success">Tu conteo coincidió. Ya puedes vender.</p>
              )}
              {opening === 'recount' && (
                <p className="notice warning">Hubo diferencias con lo que debería haber. Vuelve a contar.</p>
              )}
              {opening === 'review' && (
                <p className="notice warning">
                  Las ventas están en pausa mientras un administrador revisa la apertura.
                </p>
              )}
              {opening === 'authorized' && active.blindOpening?.audit && (
                <p className="notice warning">
                  Puedes seguir vendiendo. Presenta el arqueo de apertura antes de cerrar.
                </p>
              )}

              {active.status === 'open' && owns && (
                <div className="button-row">
                  {opening === 'audit' || active.blindOpening?.audit ? (
                    <button
                      className="button primary"
                      disabled={!app.online}
                      onClick={() => setCount(operationalAudit ? 'audit' : 'opening_audit')}
                    >
                      Presentar arqueo de apertura
                    </button>
                  ) : auditId ? (
                    <button
                      className="button primary"
                      disabled={!app.online}
                      onClick={() => setCount('audit')}
                    >
                      {operationalAudit?.opening && opening === 'pending'
                        ? 'Contar apertura'
                        : 'Presentar arqueo'}
                    </button>
                  ) : (
                    <>
                      {(opening === 'pending' ||
                        opening === 'recount' ||
                        (!opening && !active.openingCountId && !recount)) && (
                        <button
                          className="button primary"
                          disabled={!app.online}
                          onClick={() => beforeCount(() => setCount('opening'))}
                        >
                          {opening === 'recount' ? 'Volver a contar la apertura' : 'Contar apertura'}
                        </button>
                      )}
                      {(!shiftBlocksSales(active) || recount || active.v4ClosingStarted) && (
                        <button
                          className="button primary"
                          disabled={!app.online}
                          onClick={() =>
                            beforeCount(async () => {
                              setError('');
                              try {
                                if (state.settings[0].v4Enabled && !active.v4ClosingStarted)
                                  await app.run('v4', { action: 'start_closing', shiftId: active.id });
                                setCount('closing');
                              } catch (error) {
                                setError((error as Error).message);
                              }
                            })
                          }
                        >
                          {recount
                            ? 'Este será tu segundo conteo'
                            : sharedRegister
                              ? 'Cerrar para relevo'
                              : 'Cerrar turno'}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </Panel>
          )}
          {active?.status === 'open' && !auditId && (
            <TurnMoney cards={state.ownTurnSummary?.find((item) => item.shiftId === active.id)?.cards} />
          )}
          <CashProfitDeliveries blocked={!canHandoff} />
          {canHandoff && (destinations.length > 0 || !!state.cashHandoffs?.length) && (
            <Panel
              title="Entregas de efectivo desde caja"
              action={
                destinations.length > 0 && (
                  <button
                    className="button small secondary"
                    disabled={!app.online}
                    onClick={() => {
                      setHandoffDestination('');
                      setHandoff('new');
                    }}
                  >
                    Registrar traslado
                  </button>
                )
              }
            >
              {state.cashHandoffs?.map((item) => (
                <div className="notice info" key={item.id}>
                  <span>
                    {destinations.find((destination) => destination.id === item.to)?.name ??
                      'Destino registrado'}{' '}
                    · {money(item.amount)} ·{' '}
                    {item.status === 'in_transit'
                      ? 'Ejecutado · pendiente de recepción'
                      : stateNames[item.status]}
                  </span>
                  {item.status === 'requested' && (
                    <button
                      className="button small secondary"
                      disabled={!app.online}
                      onClick={() => {
                        setHandoffDestination(item.to);
                        setHandoff(item.id);
                      }}
                    >
                      Registrar entrega
                    </button>
                  )}
                </div>
              ))}
            </Panel>
          )}
          {handoff && canHandoff && (
            <Modal title="Registrar entrega de efectivo" onClose={() => setHandoff(null)}>
              <FieldsForm
                fields={[
                  ...(handoff === 'new'
                    ? ([
                        {
                          name: 'to',
                          label: 'Destino',
                          type: 'select',
                          required: true,
                          options: destinations.map(({ id, name }) => ({ value: id, label: name })),
                        },
                        { name: 'amount', label: 'Monto', type: 'money', required: true },
                        { name: 'notes', label: 'Concepto', required: true },
                      ] satisfies Field[])
                    : []),
                  {
                    name: 'delivered',
                    label: 'Confirmo que entregué el efectivo',
                    type: 'checkbox',
                    required: true,
                  },
                  {
                    name: 'evidenceId',
                    label: 'Comprobante',
                    type: 'photo',
                    required: destinations.some(
                      (item) => item.id === (pendingHandoff?.to ?? handoffDestination) && item.needsEvidence,
                    ),
                  },
                ]}
                submit="Registrar entrega"
                onCancel={() => setHandoff(null)}
                onValuesChange={(values) => {
                  if (handoff === 'new') setHandoffDestination(values.to);
                }}
                onSubmit={async ({ delivered, ...values }) => {
                  const result = await app.run(
                    'execute_transfer',
                    handoff === 'new'
                      ? { ...values, shiftId: active.id }
                      : { transferId: handoff, evidenceId: values.evidenceId },
                  );
                  app.toast(result.message);
                  setHandoff(null);
                }}
              />
            </Modal>
          )}
        </>
      )}
      {employeeTab === 'history' && (
        <Panel title="Mis turnos">
          {shifts.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Inicio</th>
                    <th>Cierre</th>
                    <th>Estado</th>
                    <th>Ventas del turno</th>
                    <th>Notas y correcciones</th>
                  </tr>
                </thead>
                <tbody>
                  {[...shifts]
                    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
                    .map((shift) => {
                      const summary = state.ownTurnSummary?.find((row) => row.shiftId === shift.id);
                      return (
                        <tr key={shift.id}>
                          <td>{date(shift.openedAt ?? shift.requestedAt)}</td>
                          <td>{date(shift.closedAt)}</td>
                          <td>
                            {shift.status === 'rejected'
                              ? 'Solicitud rechazada'
                              : (employeeShiftStatus(shift) ?? stateNames[shift.status])}
                          </td>
                          <td>
                            {shift.status === 'closed' && summary
                              ? money(summary.payments.reduce((sum, p) => sum + p.amount, 0))
                              : 'Sin resumen cerrado'}
                          </td>
                          <td>
                            {shift.rejectionNotes}
                            <ShiftAuthorization shift={shift} />
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="Aún no hay turnos registrados" />
          )}
        </Panel>
      )}
      {count &&
        active?.status === 'open' &&
        owns &&
        (operationalAudit && (count === 'audit' || count === 'closing') ? (
          <OperationalCountDialog
            key={operationalAudit.id}
            request={operationalAudit}
            onClose={() => setCount(null)}
          />
        ) : (
          <BlindCountDialog
            key={`${count}:${opening}:${active.blindClosing?.status}:${active.closingCountMode}`}
            kind={count}
            shift={active}
            onClose={() => setCount(null)}
          />
        ))}
    </div>
  );
}

export function Cash({ onRequests }: { onRequests: () => void }) {
  const { actor, state } = useApp().data!;
  const [globalOpen, setGlobalOpen] = useState(false);
  const active = state.shifts.find((shift) => shift.status === 'open');
  const pendingPaymentChange =
    !!active &&
    (actor.role === 'admin'
      ? state.requests.some(
          (request) =>
            request.type === 'payment_change' &&
            request.status === 'pending' &&
            state.orders.some((order) => order.shiftId === active.id && order.id === request.referenceId),
        )
      : !!state.paymentChangeOrderIds?.length);
  return (
    <div className="page-stack">
      {(active?.v5GlobalStatus === 'counting' || active?.v5GlobalStatus === 'due') && (
        <button className="button primary" onClick={() => setGlobalOpen(true)}>
          Contar arqueo global
        </button>
      )}
      {globalOpen && active && <GlobalCountDialog shift={active} onClose={() => setGlobalOpen(false)} />}

      {pendingPaymentChange && (
        <div className="notice warning">
          <span>Hay cambios de medio de pago pendientes en este turno. Revísalos antes de cuadrar.</span>
          <button className="button secondary small" onClick={onRequests}>
            Ver solicitudes
          </button>
        </div>
      )}
      {actor.role === 'admin' ? <AdminCash /> : <EmployeeCash />}
    </div>
  );
}

function AdminCash() {
  const app = useApp(),
    { state, actor, profiles } = app.data!;
  const active = state.shifts.find((x) => ['open', 'requested', 'provisional'].includes(x.status)),
    admin = actor.role === 'admin',
    owns = hasPermission(actor, 'shifts') && isShiftCashier({ ...actor, online: app.online }, active),
    directOpening = admin && app.online;
  const authorizeContext =
    active?.status === 'requested' && admin
      ? openingContext(state, active, profiles, new Date().toISOString())
      : undefined;
  const { auditId, auditRequest, nextOpeningAudit } = state.settings[0];
  const { beforeCount, merchandisePrompt } = useMerchandiseBeforeCount();
  const operationalAudit =
    auditRequest?.scope && auditCanCount({ ...actor, online: app.online }, auditRequest, active)
      ? auditRequest
      : undefined;
  const openingAudit = auditRequest?.opening === true;
  const recount = !!active && closingNeedsRecount(active);
  const showTotals =
    admin &&
    !auditId &&
    active?.status === 'open' &&
    (!active.blindOpening || ['matched', 'authorized', 'reviewed'].includes(active.blindOpening.status));
  const [count, setCount] = useState<EmployeeCountKind | null>(null),
    [cashTab, setCashTab] = useState<'current' | 'actions' | 'history'>('current'),
    [form, setForm] = useState<{
      title: string;
      fields: Field[];
      type: CommandType;
      extra?: Record<string, unknown>;
    } | null>(null),
    [error, setError] = useState('');
  const act = async (type: CommandType, payload: Record<string, unknown> = {}) => {
    try {
      await app.run(type, payload);
      app.toast('Registro guardado.');
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="page-stack">
      {merchandisePrompt}
      {state.settings[0].v4Enabled && <MerchandiseArrivals />}
      <div className="page-toolbar">
        <div>
          <h2>Turno y efectivo</h2>
          <p>Una caja, un responsable y cada entrega confirmada.</p>
        </div>
        {!active && (admin || actor.role !== 'apoyo') && (
          <button
            className="button primary"
            disabled={
              !!auditId || !hasPermission(actor, 'shifts') || (admin && !app.online && !actor.primary)
            }
            onClick={() => {
              const request = () =>
                directOpening
                  ? setForm({
                      title: 'Iniciar caja',
                      type: 'request_shift',
                      fields: [
                        {
                          name: 'base',
                          label: 'Base inicial (se utilizará el saldo físico anterior cuando exista)',
                          type: 'money',
                          value: 0,
                          min: 0,
                          required: true,
                        },
                        openingItemsField(state),
                      ],
                    })
                  : void act('request_shift');
              if (nextOpeningAudit?.scope) beforeCount(request);
              else request();
            }}
          >
            <Plus size={17} />
            {directOpening || (admin && !actor.primary) ? 'Iniciar caja' : 'Solicitar turno'}
          </button>
        )}
      </div>
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      <div className="tabs" aria-label="Secciones de turno y caja">
        {[
          ['current', 'Turno actual'],
          ['actions', 'Acciones'],
          ['history', 'Historial de turnos'],
        ]
          .filter(([key]) => admin || key !== 'actions')
          .map(([key, label]) => (
            <button
              key={key}
              className={cashTab === key ? 'active' : ''}
              onClick={() => setCashTab(key as 'current' | 'actions' | 'history')}
            >
              {label}
            </button>
          ))}
      </div>
      {cashTab === 'actions' && admin && <CashActions />}
      {cashTab === 'current' && (
        <Panel title="Turno actual">
          {admin && nextOpeningAudit && <p className="notice info">Arqueo programado para apertura</p>}
          {!active && operationalAudit && (
            <button className="button primary" disabled={!app.online} onClick={() => setCount('audit')}>
              Presentar arqueo
            </button>
          )}
          {active ? (
            <>
              {cashTab === 'current' && (
                <div className="shift-summary">
                  <div className="large-icon">
                    <Wallet size={26} />
                  </div>
                  <div>
                    <h3>{profiles.find((x) => x.id === active.cashierId)?.name}</h3>
                    <p>{date(active.openedAt ?? active.requestedAt)}</p>
                  </div>
                  <Badge tone={active.status === 'open' ? 'green' : 'orange'}>
                    {stateNames[active.status]}
                  </Badge>
                </div>
              )}
              {cashTab === 'current' && <AbsentClosingNotice shift={active} profiles={profiles} />}
              {cashTab === 'current' && active.status === 'requested' && admin && authorizeContext && (
                <p className="notice info">{authorizeContext}</p>
              )}
              <div className="button-row">
                {cashTab === 'current' && active.status === 'requested' && admin && (
                  <button
                    className="button primary"
                    onClick={() =>
                      setForm({
                        title: 'Autorizar turno',
                        type: 'authorize_shift',
                        extra: { shiftId: active.id },
                        fields: [
                          {
                            name: 'base',
                            label: 'Base inicial (se utilizará el saldo físico anterior cuando exista)',
                            type: 'money',
                            value: 0,
                            min: 0,
                            required: true,
                          },
                          openingItemsField(state),
                        ],
                      })
                    }
                  >
                    <ShieldCheck size={17} />
                    Autorizar turno
                  </button>
                )}
                {cashTab === 'current' && admin && <CancelShiftButton state={state} shift={active} />}
                {cashTab === 'current' && admin && <AbsentClosingButton state={state} shift={active} />}
                {active.status === 'requested' && !active.blindOpening?.depth && !app.online && owns && (
                  <OfflineOpening shiftId={active.id} />
                )}
                {cashTab === 'current' &&
                  active.status === 'open' &&
                  owns &&
                  !auditId &&
                  (active.blindOpening?.status === 'audit' || active.blindOpening?.audit) && (
                    <button className="button primary" onClick={() => setCount('opening_audit')}>
                      Presentar arqueo de apertura
                    </button>
                  )}
                {cashTab === 'current' && active.status === 'open' && owns && !auditId && (
                  <>
                    {!active.openingCountId &&
                      !['review', 'audit'].includes(active.blindOpening?.status ?? '') && (
                        <button
                          className="button secondary"
                          onClick={() => beforeCount(() => setCount('opening'))}
                        >
                          <ClipboardCheck size={17} />
                          {active.blindOpening?.status === 'recount'
                            ? 'Volver a contar la apertura'
                            : 'Contar apertura'}
                        </button>
                      )}
                    {(!shiftBlocksSales(active) || recount || active.v4ClosingStarted) && (
                      <button
                        className="button primary"
                        onClick={() =>
                          beforeCount(async () => {
                            try {
                              if (state.settings[0].v4Enabled)
                                await app.run('v4', { action: 'start_closing', shiftId: active.id });
                              setCount('closing');
                            } catch (failure) {
                              setError((failure as Error).message);
                            }
                          })
                        }
                      >
                        {recount || active.blindClosing?.countIds?.length
                          ? 'Este será tu segundo conteo'
                          : 'Cerrar y contar caja'}
                      </button>
                    )}
                  </>
                )}
                {cashTab === 'current' && auditId && (operationalAudit || (!auditRequest?.scope && owns)) && (
                  <button className="button primary" disabled={!app.online} onClick={() => setCount('audit')}>
                    {operationalAudit?.opening && active.blindOpening?.status === 'pending'
                      ? 'Contar apertura'
                      : openingAudit
                        ? 'Presentar arqueo de apertura'
                        : 'Presentar arqueo y reanudar'}
                  </button>
                )}
              </div>

              {cashTab === 'current' && auditId && (
                <div className="notice warning">
                  {openingAudit ? 'Arqueo de apertura pendiente.' : 'Arqueo en curso.'}{' '}
                  {owns || operationalAudit
                    ? 'Ingresa los conteos solicitados por el administrador.'
                    : 'El responsable del turno debe presentar el conteo solicitado.'}
                  {admin && <RemoveAuditButton />}
                </div>
              )}
              {active.blindOpening?.status === 'authorized' && active.blindOpening.audit && (
                <p className="notice warning">
                  Puedes seguir vendiendo. Presenta el arqueo de apertura antes de cerrar.
                </p>
              )}
              {cashTab === 'current' &&
                active.status === 'open' &&
                !active.openingCountId &&
                !openingAudit &&
                !active.blindOpening?.audit &&
                active.blindOpening?.status !== 'authorized' && (
                  <div className="notice warning">
                    {active.blindOpening?.status === 'recount'
                      ? 'Hubo diferencias con lo que debería haber. Vuelve a contar.'
                      : 'Conteo de apertura pendiente.'}
                  </div>
                )}
              {cashTab === 'current' && showTotals && (
                <>
                  <div className="stats-grid">
                    <Stat label="Efectivo esperado" value={money(cashExpected(state, active.id))} />
                    <Stat label="Base del turno" value={money(active.base)} />
                  </div>
                </>
              )}
            </>
          ) : (
            <Empty
              title="Sin turno abierto"
              description={
                admin
                  ? 'Puedes iniciar tu propia caja directamente, sin autorización de otro admin. Después registra el conteo de apertura.'
                  : 'El encargado solicita la apertura y un admin la autoriza.'
              }
            />
          )}
        </Panel>
      )}
      {cashTab === 'history' && <AdminCashHistory />}
      {cashTab === 'current' && <OwnClosing />}
      {cashTab === 'current' && admin && active?.status === 'open' && !auditId && (
        <TurnMoney cards={turnMoneyCards(state, active)} />
      )}
      {operationalAudit && (count === 'audit' || count === 'closing') && (
        <OperationalCountDialog
          key={operationalAudit.id}
          request={operationalAudit}
          onClose={() => setCount(null)}
        />
      )}
      {count &&
        !operationalAudit &&
        active &&
        (count === 'audit' ? auditId && owns : !auditId) &&
        (count === 'opening_audit' ||
        (count === 'closing' && app.online) ||
        (active.blindOpening && count !== 'audit') ? (
          <BlindCountDialog
            key={`${count}:${active.closingCountMode}`}
            kind={count}
            shift={active}
            onClose={() => setCount(null)}
          />
        ) : (
          <CountDialog
            key={count === 'audit' ? auditId : `${count}:${active.closingCountMode}`}
            kind={count}
            shift={active}
            onClose={() => setCount(null)}
          />
        ))}
      {form && (
        <Modal title={form.title} onClose={() => setForm(null)}>
          {form.extra?.action === 'set_closing_supplies' && (
            <p>Marca los insumos que quieres contar junto con los vasos sueltos y los paquetes cerrados.</p>
          )}
          <FieldsForm
            fields={form.fields}
            onCancel={() => setForm(null)}
            onSubmit={async (values) => {
              const result = await app.run(form.type, {
                ...form.extra,
                ...values,
                ...(values.scheduledAt
                  ? { scheduledAt: new Date(values.scheduledAt + '-05:00').toISOString() }
                  : {}),
              });
              app.toast(form.type === 'review_shift' ? result.message : 'Registro guardado.');
              setForm(null);
              if (form.type === 'request_shift' && admin)
                setCount(nextOpeningAudit?.scope ? 'audit' : 'opening');
            }}
          />
        </Modal>
      )}
    </div>
  );
}
function AdminCashHistory() {
  const { state, profiles } = useApp().data!;
  const [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [status, setStatus] = useState('all');
  const shifts = state.shifts
    .filter((shift) => !['open', 'requested'].includes(shift.status))
    .filter((shift) => {
      const day = shiftBusinessDate(state, shift);
      return (
        (!from || day >= from) &&
        (!to || day <= to) &&
        (status === 'all' ||
          (status === 'pending' && ['pending', 'returned'].includes(shift.closingReview?.status ?? '')) ||
          (status === 'approved' && shift.closingReview?.status === 'approved') ||
          (status === 'rejected' && shift.status === 'rejected'))
      );
    })
    .sort((a, b) => (b.closedAt ?? b.requestedAt).localeCompare(a.closedAt ?? a.requestedAt));
  return (
    <>
      <Panel title="Historial de turnos">
        <div className="form-grid">
          <label className="field">
            Desde
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="field">
            Hasta
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label className="field">
            Estado
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="all">Todos</option>
              <option value="pending">Pendientes de revisión</option>
              <option value="approved">Confirmados</option>
              <option value="rejected">Solicitudes rechazadas</option>
            </select>
          </label>
        </div>
        {shifts.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Turno</th>
                  <th>Ventas</th>
                  <th>Efectivo</th>
                  <th>Diferencias</th>
                  <th>Correcciones y notas</th>
                </tr>
              </thead>
              <tbody>
                {shifts.map((shift) => {
                  const count = state.counts.find(
                    (item) => item.id === (shift.closingReview?.countId ?? shift.closingCountId),
                  );
                  const sales = state.orders
                    .filter((order) => order.shiftId === shift.id && isSale(order))
                    .reduce((total, order) => total + order.total, 0);
                  const payments = paymentsByMethod(state, shift.id);
                  const correction = shift.cashCorrections?.at(-1);
                  const cashDifference =
                    correction && correction.at > (count?.at ?? '')
                      ? correction.difference
                      : (count?.difference ?? 0);
                  const itemDifferences = Object.entries(count?.differences ?? {}).filter(
                    ([, value]) => value !== 0,
                  );
                  const paymentDifferences = Object.entries(count?.paymentDifferences ?? {}).filter(
                    ([, value]) => value !== 0,
                  );
                  return (
                    <tr key={shift.id}>
                      <td>
                        <strong>{profiles.find((profile) => profile.id === shift.cashierId)?.name}</strong>
                        <small>
                          {date(shift.closedAt ?? shift.requestedAt)} · {stateNames[shift.status]}
                        </small>
                      </td>
                      <td>{money(sales)}</td>
                      <td>{money(payments.cash)}</td>
                      <td>
                        {cashDifference !== 0 && <div>Efectivo: {money(cashDifference)}</div>}
                        {itemDifferences.map(([key, value]) => (
                          <div key={key}>
                            {count?.itemLabels?.[key] ?? 'Artículo'}:{' '}
                            {value.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                          </div>
                        ))}
                        {paymentDifferences.map(([key, value]) => (
                          <div key={key}>
                            {count?.paymentLabels?.[key] ?? 'Cuenta'}: {money(value)}
                          </div>
                        ))}
                        {!cashDifference &&
                          !itemDifferences.length &&
                          !paymentDifferences.length &&
                          (count ? 'Cuadró' : 'Sin conteo')}
                      </td>
                      <td>
                        {shift.rejectionNotes ??
                          shift.closingReview?.notes ??
                          shift.operationsReview?.resolution?.notes ??
                          '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Aún no hay turnos cerrados" />
        )}
      </Panel>
      <Panel title="Inventario en revisiones de cierre">
        {shifts.flatMap((shift) =>
          (shift.v4Reviews ?? []).map((review) => (
            <details key={review.id}>
              <summary>
                {date(review.at)} · {profiles.find((profile) => profile.id === review.by)?.name ?? 'Admin'} ·{' '}
                {review.status === 'approved'
                  ? 'Aprobada'
                  : review.status === 'rejected'
                    ? 'Rechazada'
                    : 'Pendiente'}
              </summary>
              <p>{review.notes}</p>
              <a href={'#review?registro=' + shift.id}>Consultar revisión completa del turno</a>
            </details>
          )),
        )}
      </Panel>
    </>
  );
}

function OfflineOpening({ shiftId }: { shiftId: string }) {
  const app = useApp(),
    [open, setOpen] = useState(false),
    [permits, setPermits] = useState<import('../lib/db.ts').OfflineAuthorizer[]>([]);
  return (
    <>
      <button
        className="button secondary"
        onClick={async () => {
          const { getMeta } = await import('../lib/db.ts');
          const all = (await getMeta<import('../lib/db.ts').OfflineAuthorizer[]>('offline-permits')) ?? [];
          setPermits(
            all.filter(
              (p) => p.branchId === app.data?.actor.branchId || (!p.branchId && app.data?.branch?.legacy),
            ),
          );
          setOpen(true);
        }}
      >
        Autorizar con admin presente
      </button>
      {open && (
        <Modal title="Apertura de contingencia" onClose={() => setOpen(false)}>
          <FieldsForm
            fields={[
              {
                name: 'permitId',
                label: 'Administrador presente',
                type: 'select',
                required: true,
                options: permits.map((p) => ({ value: p.id, label: p.name })),
              },
              { name: 'pin', label: 'PIN de contingencia', type: 'password', required: true },
            ]}
            onSubmit={async (v) => {
              await app.authorizeOffline(shiftId, v.pin, v.permitId);
              setOpen(false);
            }}
          />
        </Modal>
      )}
    </>
  );
}
