import { ExpenseCorrectionReview } from './ExpenseCorrections.tsx';
import { isExpenseCorrection } from '../domain/expense-correction.ts';
import { pendingSince } from '../domain/requests.ts';
import { useEffect, useState } from 'react';
import { permissionLabels } from '../domain/access.ts';
import { articles, eventId } from '../domain/engine.ts';
import type { ChangeRecord, Request, Settings } from '../domain/types.ts';
import { useApp } from '../lib/store.tsx';
import { loadHistory, type HistoryPage } from '../lib/history.ts';
import { Badge, Empty, Panel, money, stateNames } from './components.tsx';

const labels: Record<string, string> = {
  value: 'Valor',
  recipe: 'Consumo por dulce',
  rows: 'Recetas',
  sizeId: 'Tamaño',
  additionId: 'Adición',
  recipes: 'Recetas por tamaño',
  additions: 'Adiciones',
  base: 'Base de efectivo',
  status: 'Estado',
  items: 'Artículos',
  resolution: 'Resolución',
  categories: 'Categorías',
  category: 'Categoría',
  group: 'Grupo',
  nature: 'Naturaleza',
  behavior: 'Comportamiento',
  adminOnly: 'Solo administradores',
  shipmentIds: 'Compras y envíos vinculados',
  supplier: 'Proveedor',
  amount: 'Importe',
  classification: 'Clasificación',
  minLiters: 'Marca de mínimo',
  maxLiters: 'Llenado máximo',
  effectiveOn: 'Vigente desde',
  source: 'Origen',

  contents: 'Contenido por paquete',
  cost: 'Costo del paquete',
  candyId: 'Dulce',
  perBag: 'Contenido de la bolsa',
  unit: 'Unidad base',
  machines: 'Tanques',
  liters: 'Capacidad en litros',
  flavorId: 'Sabor',
  bagLossOunces: 'Merma por bolsa en onzas',
  deliveryDays: 'Días de entrega',
  safetyDays: 'Días de reserva',
  active: 'Activo',
  bagOunces: 'Onzas por bolsa',
  cashLimit: 'Alerta de efectivo',
  closingResponseDays: 'Días para responder al cierre',
  cupPackageUnits: 'Vasos por paquete',
  checkoutText: 'Texto en caja',
  limitedSchedule: 'Restricción de días u horas',
  maxClosingBase: 'Base máxima de cierre',
  'candy:cintas': 'Precio de cintas',
  'candy:bonbon': 'Precio de bonbon',
  'candy:chicles': 'Precio de chicles',
  'candy:gomitas': 'Precio del par de gomitas',
  'candy:todos': 'Precio de todos los dulces',
  alcohol: 'Tipo de producto',
  alcoholPrice: 'Precio con licor',
  beers: 'Coronitas por unidad',
  cups: 'Vasos por unidad',
  days: 'Días',
  delivery: 'Aplicación',
  effect: 'Beneficio',
  endsAt: 'Fin de vigencia',
  endTime: 'Hora de fin',
  fixedPrice: 'Precio promocional',
  flavorIds: 'Sabores',
  maxRedemptions: 'Cupo',
  name: 'Nombre',
  notes: 'Motivo',
  ounces: 'Onzas efectivas',
  pay: 'Unidades a pagar',
  permissions: 'Permisos individuales',
  plainPrice: 'Precio sin licor',
  primary: 'Equipo principal',
  primaryDevice: 'Equipo principal de caja',
  required: 'Aprobaciones requeridas',
  role: 'Rol',
  sizeIds: 'Tamaños',
  stackable: 'Acumulable',
  startsAt: 'Inicio de vigencia',
  startTime: 'Hora de inicio',
  steps: 'Salto de tamaño',
  take: 'Unidades a llevar',
};
const options: Record<string, string> = {
  admin: 'Administrador',
  encargado: 'Encargado',
  apoyo: 'Apoyo',
  all: 'Con o sin licor',
  yes: 'Con licor',
  no: 'Sin licor',
  schedule: 'Seleccionable en el cobro',
  coupon: 'Con cupón',
  fixed: 'Precio fijo',
  upgrade: 'Tamaño superior',
  nxm: 'Lleva N, paga M',
  free: 'Producto gratis',
  review: 'En revisión',
  reviewed: 'Revisada',
  matched: 'Coincidió',
  recount: 'Por recontar',
  authorized: 'Autorizada',
  audit: 'Arqueo solicitado',
  count_error: 'Dejar el inventario en lo contado, sin pérdidas',
  previous_shortage: 'Crear la pérdida en el turno anterior',
};
const date = (value: string) =>
  new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));

export function Difference({ change }: { change: Pick<ChangeRecord, 'before' | 'after'> }) {
  const { state } = useApp().data!;
  const before = change.before ?? {},
    after = change.after ?? {};
  const beforeItems = before.items as Record<string, number> | undefined;
  const afterItems = after.items as Record<string, number> | undefined;
  const itemKeys = [...new Set([...Object.keys(beforeItems ?? {}), ...Object.keys(afterItems ?? {})])].filter(
    (item) => (beforeItems?.[item] ?? 0) !== (afterItems?.[item] ?? 0),
  );
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) =>
      !['id', 'rank', 'action', 'items', 'expectedAmount'].includes(key) &&
      JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
  const inventory = new Map(articles(state).map((article) => [article.id, article.name]));
  const catalog = new Map([
    ...[...state.sizes, ...state.flavors].map((entry) => [entry.id, entry.name] as const),
    ...state.shipments.map((entry) => [entry.id, entry.supplier + ' · ' + date(entry.at)] as const),
  ]);
  const formatValue = (key: string, value: unknown): string => {
    if (value === undefined) return '—';
    if (value === null)
      return key === 'maxRedemptions' ? 'Sin límite' : key === 'primaryDevice' ? 'Ninguno' : 'Por definir';
    if (typeof value === 'boolean') return value ? 'Sí' : 'No';
    if (typeof value === 'number') {
      if (
        ['alcoholPrice', 'plainPrice', 'fixedPrice', 'cashLimit', 'maxClosingBase'].includes(key) ||
        key.startsWith('candy:')
      )
        return money(value);
      return new Intl.NumberFormat('es-CO', { maximumFractionDigits: 3 }).format(value);
    }
    if (Array.isArray(value)) {
      if (key === 'days')
        return (
          value.map((day) => ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'][day]).join(', ') || 'Todos'
        );
      return value.map((entry) => formatValue(key, entry)).join(', ') || 'Todos';
    }
    if (key === 'permissions' && typeof value === 'object') {
      const overrides = Object.entries(value);
      return (
        overrides
          .map(
            ([permission, allowed]) =>
              `${permissionLabels[permission as keyof typeof permissionLabels]} (${allowed ? 'sí' : 'no'})`,
          )
          .join(' · ') || 'Permisos del rol'
      );
    }
    if (key === 'primaryDevice' && typeof value === 'object' && 'name' in value) return String(value.name);
    if (typeof value === 'string') {
      if (key === 'startsAt' || key === 'endsAt') return date(value);
      return (
        inventory.get(value) ??
        catalog.get(value) ??
        options[value] ??
        stateNames[value] ??
        (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value) ? 'Registro anterior' : value)
      );
    }
    if (typeof value === 'object')
      return Object.entries(value)
        .filter(([name]) => name !== 'id')
        .map(
          ([name, n]) =>
            (labels[name] ?? inventory.get(name) ?? catalog.get(name) ?? name) + ' ' + formatValue(name, n),
        )
        .join(' · ');
    return String(value);
  };
  if (!keys.length && !itemKeys.length) return null;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Campo</th>
            <th>Antes</th>
            <th>Después</th>
            {itemKeys.length > 0 && <th>Diferencia</th>}
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => (
            <tr key={key}>
              <th scope="row">{inventory.get(key) ?? labels[key] ?? key}</th>
              <td>{formatValue(key, before[key])}</td>
              <td>{formatValue(key, after[key])}</td>
              {itemKeys.length > 0 && <td>—</td>}
            </tr>
          ))}
          {itemKeys.map((key) => {
            const was = beforeItems?.[key] ?? 0;
            const now = afterItems?.[key] ?? 0;
            const difference = now - was;
            return (
              <tr key={key}>
                <th scope="row">{inventory.get(key) ?? 'Artículo retirado'}</th>
                <td>{formatValue(key, was)}</td>
                <td>{formatValue(key, now)}</td>
                <td>
                  {difference > 0 ? '+' : ''}
                  {formatValue(key, difference)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ChangeRequestCard({ request }: { request: Request }) {
  return isExpenseCorrection(request) ? (
    <ExpenseCorrectionReview request={request} />
  ) : (
    <StandardChangeRequestCard request={request} />
  );
}

function approvalEffect(change: NonNullable<Request['change']>) {
  if (change.kind === 'review_blind_opening') {
    const createsLoss = change.after?.resolution === 'previous_shortage';
    const stockEffect = createsLoss
      ? 'Aplica el conteo y registra los faltantes en el turno anterior.'
      : 'Ajusta el inventario a lo contado. No crea pérdidas.';
    const cashEffect =
      change.before?.base !== change.after?.base ? ' Actualiza la base registrada.' : ' No mueve plata.';
    return stockEffect + cashEffect;
  }
  if (Object.values(change.inventoryDelta ?? {}).some(Boolean))
    return 'Aplica las cantidades de inventario indicadas en el resumen.';
  if (change.access === 'device') return 'Actualiza el acceso del equipo indicado.';
  if (change.access === 'user') return 'Actualiza los permisos del usuario indicado.';
  return 'Aplica los cambios que figuran en la columna Después cuando se completen las aprobaciones.';
}

function StandardChangeRequestCard({ request }: { request: Request }) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { actor } = app.data!;
  const change = request.change!;
  const own = request.by === actor.id;
  const voted = change.votes.some((vote) => vote.by === actor.id);
  const resolve = async (approve: boolean) => {
    setBusy(true);
    setError('');
    try {
      const result = await app.run('resolve_change', { requestId: request.id, approve });
      if (!result.approvalPending) app.toast(result.message);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="request-card">
      <div className="request-head">
        <div>
          <Badge tone={request.status === 'pending' ? 'orange' : 'neutral'}>
            {stateNames[request.status]}
          </Badge>
          <h3>{change.label}</h3>
        </div>
        <Badge tone="orange">
          {change.votes.length} de {change.requiredApprovals}{' '}
          {change.requiredApprovals === 1 ? 'aprobación' : 'aprobaciones'}
        </Badge>
      </div>
      <p>
        {change.proposedBy.name} ·{' '}
        {(request.status === 'pending' && pendingSince(request.at)) || date(change.proposedBy.at)}
      </p>
      <p>{approvalEffect(change)}</p>
      <Difference change={change} />
      {typeof change.command.payload.notes === 'string' && change.command.payload.notes.trim() && (
        <p>{change.command.payload.notes}</p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {change.votes.length > 0 && <p>Aprobó {change.votes.map((vote) => vote.name).join(', ')}.</p>}
      {request.status === 'pending' && (
        <div className="button-row">
          {!own && !voted && (
            <button disabled={!!busy} className="button primary small" onClick={() => void resolve(true)}>
              Aprobar
            </button>
          )}
          <button disabled={!!busy} className="button secondary small" onClick={() => void resolve(false)}>
            {own ? 'Retirar propuesta' : 'Rechazar'}
          </button>
        </div>
      )}
    </article>
  );
}

export function ChangeLog() {
  const { actor, profiles } = useApp().data!;
  const [historyPage, setHistoryPage] = useState<HistoryPage>({ audit: [], parameters: [] });
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  useEffect(() => {
    let alive = true;
    loadHistory()
      .then((page) => alive && setHistoryPage(page))
      .catch((error) => alive && setHistoryError((error as Error).message))
      .finally(() => alive && setHistoryLoading(false));
    return () => {
      alive = false;
    };
  }, []);
  const loadMore = async () => {
    if (historyPage.nextBefore === undefined) return;
    setHistoryLoading(true);
    try {
      const page = await loadHistory(historyPage.nextBefore);
      setHistoryPage((current) => ({
        audit: [...current.audit, ...page.audit],
        parameters: [...current.parameters, ...page.parameters],
        nextBefore: page.nextBefore,
      }));
    } catch (error) {
      setHistoryError((error as Error).message);
    } finally {
      setHistoryLoading(false);
    }
  };
  if (actor.role !== 'admin') return null;
  const additionalActions: Record<string, string> = {
    configure: 'Configuración',
    save_flavor: 'Sabores',
    save_size: 'Tamaños',
    save_promotion: 'Promociones',
    save_supply: 'Insumos · Unidad y saldo inicial',
    save_location: 'Cuentas y custodia',
    issue_coupon: 'Cupones y cortesías',
    create_user: 'Usuarios · Creación',
    reset_pin: 'Usuarios · Cambio de PIN',
    register_device: 'Dispositivos · Registro',
    invite_device: 'Dispositivos · Invitación',
    superadmin_session: 'Dispositivos · Sesión web',
    approve_closing: 'Inventario · Conciliación de cierre',
  };
  const history = historyPage.audit
    .filter((entry) => entry.change || additionalActions[entry.action])
    .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
  return (
    <div className="page-stack">
      <Panel title="Cambios aplicados">
        {historyLoading && <p className="notice info">Cargando historial…</p>}
        {historyError && <p className="notice warning">{historyError}</p>}
        {!history.length && <Empty title="Aún no hay cambios registrados" />}
        <div className="requests-list">
          {history.map((entry) => {
            const actorName = profiles.find((person) => person.id === entry.by)?.name ?? 'Usuario archivado';
            const parameter =
              entry.action === 'configure'
                ? (historyPage.parameters.find(
                    (item) => item.id === eventId({ id: entry.eventId }, 'parameter'),
                  ) ??
                  historyPage.parameters.find(
                    (item) => item.by === entry.by && item.at === entry.at && item.kind === 'catalog',
                  ))
                : undefined;
            const parameters = (record: unknown) => {
              const settings = (record as { settings?: Settings } | undefined)?.settings;
              if (!settings) return null;
              const { candyPrices, ...values } = settings;
              return {
                ...values,
                ...Object.fromEntries(
                  Object.entries(candyPrices ?? {}).map(([id, value]) => [`candy:${id}`, value]),
                ),
              };
            };
            const change = entry.change ?? {
              kind: entry.action,
              label: additionalActions[entry.action],
              votes: [],
              proposedBy: { by: entry.by, at: entry.at, name: actorName },
              before: parameters(parameter?.before),
              after: parameters(parameter?.after),
            };
            return (
              <details className="request-card" key={entry.id}>
                <summary>
                  <strong>{change.label}</strong> · {date(entry.receivedAt)}
                </summary>
                <p>
                  {change.votes.length ? 'Propuso' : 'Registró'} {change.proposedBy.name}.
                </p>
                {change.votes.map((vote) => (
                  <p key={vote.by}>
                    Aprobó {vote.name} · {date(vote.at)}.
                  </p>
                ))}
                {entry.detail && <p>{entry.detail}</p>}
                <Difference change={change} />
              </details>
            );
          })}
        </div>
        {historyPage.nextBefore !== undefined && (
          <button className="button secondary" disabled={historyLoading} onClick={() => void loadMore()}>
            {historyLoading ? 'Cargando…' : 'Cargar cambios anteriores'}
          </button>
        )}
      </Panel>
    </div>
  );
}
