import { OperatingDayNotice, useOperatingClock } from './ui/OperatingDay.tsx';
import { ScheduledAudit } from './ui/ScheduledAudit.tsx';
import { useEffect, useState } from 'react';
import {
  ShoppingBag,
  ClipboardList,
  Package,
  Wallet,
  Truck,
  Ticket,
  ShieldCheck,
  Settings as SettingsIcon,
  RefreshCw,
  Wifi,
  WifiOff,
  Menu,
  X,
  LogOut,
  ChevronRight,
  ArrowUpRight,
  Download,
  Building2,
  LayoutDashboard,
} from 'lucide-react';
import { useApp } from './lib/store.tsx';
import { useAppUpdate } from './lib/app-update.ts';
import { supabase } from './lib/api.ts';
import { recoveryPath } from './lib/recovery.ts';
import { Login, PinChange } from './ui/Login.tsx';
import { PasswordRecovery } from './ui/PasswordRecovery.tsx';
import { Pos } from './ui/Pos.tsx';
import { Orders } from './ui/Orders.tsx';
import { Cash } from './ui/Cash.tsx';
import { Inventory } from './ui/Inventory.tsx';
import { Purchasing } from './ui/Purchasing.tsx';
import { Promotions } from './ui/Promotions.tsx';
import { Settings } from './ui/Settings.tsx';
import { Control } from './ui/Control.tsx';
import { Dashboard } from './ui/Dashboard.tsx';
import { TurnReview } from './ui/TurnReview.tsx';
import { MySchedule, PayrollPage } from './ui/Payroll.tsx';
import { EmployeeRequests, employeeRequestCount } from './ui/EmployeeRequests.tsx';
import { ChangeLog } from './ui/ChangeLog.tsx';
import { Today } from './ui/Today.tsx';
import { Money } from './ui/Money.tsx';
import { Platform } from './ui/Platform.tsx';
import { branchStatusLabels } from './domain/platform.ts';
import { adminRequests, requestCategories } from './domain/requests.ts';
import { reviewInbox } from './domain/review-inbox.ts';
import { Badge, Modal, FieldsForm, date, money } from './ui/components.tsx';
import { downloadFile } from './lib/export.ts';
import { outboxBlockers, type OutboxEntry } from './lib/db.ts';
import { syncOrderId } from './domain/engine.ts';
import { roleLabels } from './domain/views.ts';
import { hasPermission, isOrderAssistant } from './domain/access.ts';
import type { Role } from './domain/types.ts';
const pages = [
  { id: 'pos', label: 'Mostrador', icon: ShoppingBag, group: 'OPERACIÓN' },
  { id: 'orders', label: 'Pedidos', icon: ClipboardList },
  { id: 'today', label: 'Hoy', icon: LayoutDashboard },
  { id: 'inventory', label: 'Inventario', icon: Package },
  { id: 'cash', label: 'Turno y caja', icon: Wallet },
  { id: 'control', label: 'Solicitudes', icon: ClipboardList },
  { id: 'purchases', label: 'Compras y gastos', icon: Truck },
  { id: 'money', label: 'Dinero', icon: Wallet, admin: true, group: 'ADMINISTRACIÓN' },
  { id: 'dashboard', label: 'Ventas', icon: LayoutDashboard, admin: true },
  { id: 'promotions', label: 'Promociones', icon: Ticket, admin: true },
  { id: 'review', label: 'Turnos', icon: ClipboardList, admin: true },
  { id: 'payroll', label: 'Nómina', icon: Wallet, admin: true },
  { id: 'schedule', label: 'Mi horario', icon: ClipboardList },
  { id: 'changes', label: 'Registro de cambios', icon: ShieldCheck, admin: true },
  { id: 'settings', label: 'Configuración', icon: SettingsIcon, admin: true },
  { id: 'locals', label: 'Locales y mensualidades', icon: Building2, admin: true },
];
export function App() {
  useOperatingClock();
  const app = useApp(),
    [page, setPage] = useState(() =>
      pages.some((p) => p.id === window.location.hash.slice(1).split('?')[0])
        ? window.location.hash.slice(1).split('?')[0]
        : 'pos',
    ),
    [mobile, setMobile] = useState(false),
    [syncOpen, setSyncOpen] = useState(false),
    [exit, setExit] = useState(false);
  const [exitError, setExitError] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [purchaseFilters, setPurchaseFilters] = useState<{
    month: string;
    origin: string;
    branchId?: string;
  }>();
  const [updating, setUpdating] = useState(false),
    [openSyncReviews, setOpenSyncReviews] = useState(false),
    [openRequestCategory, setOpenRequestCategory] = useState<keyof typeof requestCategories | null>(null),
    [updateError, setUpdateError] = useState('');
  const [recovery, setRecovery] = useState<'request' | 'reset' | null>(() =>
    window.location.pathname === recoveryPath ? 'reset' : null,
  );
  const { available: needRefresh, activate: activateUpdate } = useAppUpdate();
  useEffect(() => {
    const navigateFromLink = () => {
      const id = window.location.hash.slice(1).split('?')[0];
      if (pages.some((p) => p.id === id)) setPage(id);
    };
    window.addEventListener('hashchange', navigateFromLink);
    return () => window.removeEventListener('hashchange', navigateFromLink);
  }, []);
  useEffect(() => {
    const subscription = supabase?.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY') setRecovery('reset');
    });
    return () => subscription?.data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    if (!app.data) return;
    const activate = () => {
      if (new URLSearchParams(window.location.hash.slice(1)).get('activar-superadmin')) app.reset();
    };
    activate();
    window.addEventListener('hashchange', activate);
    return () => window.removeEventListener('hashchange', activate);
  }, [app.data, app.reset]);
  if (recovery)
    return (
      <PasswordRecovery
        key={recovery}
        reset={recovery === 'reset'}
        onChanged={app.reset}
        onClose={() => {
          if (recovery === 'reset') app.reset();
          window.history.replaceState(null, '', '/');
          setRecovery(null);
        }}
      />
    );
  if (!app.data) return <Login onRecover={() => setRecovery('request')} />;
  if (app.data.actor.requiresPinChange) return <PinChange />;
  const { state, actor } = app.data,
    orderAssistant = !app.viewRole && isOrderAssistant(actor, state),
    nav = pages
      .filter(
        (p) =>
          (!p.admin || actor.role === 'admin') &&
          (p.id !== 'schedule' || actor.role !== 'admin') &&
          (!orderAssistant ||
            p.id === 'pos' ||
            p.id === 'today' ||
            p.id === 'schedule' ||
            (p.id === 'purchases' && state.settings[0].v4Enabled && hasPermission(actor, 'inventory'))) &&
          (p.id !== 'purchases' ||
            actor.role === 'admin' ||
            (state.settings[0].v4Enabled && hasPermission(actor, 'inventory')) ||
            (actor.role === 'encargado' &&
              state.shifts.some((shift) => shift.status === 'open') &&
              (hasPermission(actor, 'inventory') || hasPermission(actor, 'expenses')))) &&
          (p.id !== 'locals' || app.data?.branch?.isOwner || (app.sessionActor?.superAdmin && !app.viewRole)),
      )
      .map((item) => {
        if (item.id === 'cash' && actor.role !== 'admin') return { ...item, label: 'Mi turno' };
        if (item.id === 'control' && actor.role === 'admin') return { ...item, label: 'Revisiones' };
        return item;
      }),
    active = nav.find((p) => p.id === page) ?? pages[0],
    pending = app.pending.filter((p) => p.status === 'pending').length + app.photosPending,
    conflicts = app.pending.filter((p) => p.status === 'conflict').length,
    blockers = outboxBlockers(app.pending);
  const adminPending = actor.role === 'admin' ? adminRequests(state).filter((entry) => entry.pending) : [];
  const requestCount =
    actor.role === 'admin'
      ? reviewInbox(state, actor, app.data.profiles, adminPending).actionable.length
      : employeeRequestCount(state);
  const pendingByCategory = adminPending.reduce<Partial<Record<keyof typeof requestCategories, number>>>(
    (counts, entry) => {
      counts[entry.category] = (counts[entry.category] ?? 0) + 1;
      return counts;
    },
    {},
  );
  const sessionActor = app.sessionActor ?? actor;
  const changeView = (role: Role | null) => {
    if (app.changeView(role)) {
      setPage('pos');
      setMobile(false);
      setSyncOpen(false);
    }
  };
  const navigate = (id: string, requestCategory?: keyof typeof requestCategories) => {
    setPurchaseFilters(undefined);
    setOpenSyncReviews(false);
    setOpenRequestCategory(requestCategory ?? null);
    setPage(id);
    setMobile(false);
  };
  const leave = async () => {
    setExitError('');
    setLeaving(true);
    try {
      await app.leave();
      setExit(false);
    } catch (error) {
      setExitError((error as Error).message);
    } finally {
      setLeaving(false);
    }
  };
  return (
    <div className="app-shell" inert={updating}>
      {mobile && (
        <button className="nav-backdrop" aria-label="Cerrar menú" onClick={() => setMobile(false)} />
      )}
      <aside className={`sidebar ${mobile ? 'mobile-open' : ''}`}>
        <a
          className="brand"
          href="#mostrador"
          onClick={(e) => {
            e.preventDefault();
            navigate('pos');
          }}
        >
          <img src="/LogoDexterTaraza.jpeg" alt="" />
          <span>
            <strong>
              DEXTER’S<span>GRANIZADOS</span>
            </strong>
            <small>El mostrador</small>
          </span>
        </a>
        <button
          className="icon-button mobile-close"
          aria-label="Cerrar menú"
          onClick={() => setMobile(false)}
        >
          <X size={21} />
        </button>
        <div className="business-location branch-selector">
          <label>
            Local de trabajo
            <select
              aria-label="Local de trabajo"
              value={app.data.branch?.id ?? ''}
              disabled={!app.online || app.syncing || !!app.viewRole}
              onChange={(e) =>
                void app
                  .switchBranch(e.target.value)
                  .then(() => {
                    setMobile(false);
                  })
                  .catch((e) => app.toast((e as Error).message))
              }
            >
              {(app.data.access?.branches ?? (app.data.branch ? [app.data.branch] : [])).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.businessName} · {b.name}
                </option>
              ))}
            </select>
          </label>
          <small>{app.data.branch?.city || 'Ubicación por configurar'} · Una caja por local</small>
        </div>
        <nav aria-label="Menú principal">
          {nav.map((p) => (
            <div key={p.id}>
              {p.group && <span className="nav-group">{p.group}</span>}
              <button
                aria-label={p.label}
                onClick={() => navigate(p.id)}
                className={`nav-item ${active.id === p.id ? 'active' : ''}`}
                aria-current={active.id === p.id ? 'page' : undefined}
              >
                <p.icon size={19} />
                <span>{p.label}</span>
                {p.id === 'orders' && state.orders.filter((o) => o.status === 'open').length > 0 && (
                  <span className="nav-number">{state.orders.filter((o) => o.status === 'open').length}</span>
                )}
                {p.id === 'control' && requestCount > 0 && <span className="nav-number">{requestCount}</span>}
                {p.id === active.id && <ChevronRight size={15} />}
              </button>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="connection-mini">
            <span className={`status-dot ${app.online ? 'green' : 'orange'}`} />
            <span>
              {app.online ? 'Conectado al negocio' : 'Operando sin conexión'}
              <small>
                {pending
                  ? `${pending} por sincronizar`
                  : app.lastSync
                    ? `Última conexión ${date(app.lastSync)}`
                    : 'Sincronización lista'}
              </small>
            </span>
          </div>
          <button className="profile-button" onClick={() => setExit(true)}>
            <span className="avatar">{sessionActor.name.slice(0, 2).toUpperCase()}</span>
            <span>
              <strong>{sessionActor.name}</strong>
              <small>
                {sessionActor.superAdmin
                  ? 'Superadministrador'
                  : sessionActor.role === 'admin'
                    ? 'Administrador'
                    : sessionActor.role === 'encargado'
                      ? 'Encargado de caja'
                      : 'Apoyo de mostrador'}
              </small>
            </span>
            <LogOut size={17} />
          </button>
          <small className="version">DEXTER’S · VERSIÓN 1.0</small>
        </div>
      </aside>
      <main className="main-content">
        <ScheduledAudit />
        <OperatingDayNotice />
        <header className="app-header">
          <div className="topbar">
            <div className="breadcrumb">
              <button
                className="icon-button mobile-menu"
                aria-label="Abrir menú"
                onClick={() => setMobile(true)}
              >
                <Menu size={23} />
              </button>
              <span>{app.data.branch?.name ?? 'Mi negocio'}</span>
              <ChevronRight size={14} />
              <strong>{active.label}</strong>
            </div>
            <div className="topbar-actions">
              <span className="today">
                {new Intl.DateTimeFormat('es-CO', {
                  timeZone: 'America/Bogota',
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric',
                }).format(new Date())}
              </span>
              <button
                className={`sync-button ${conflicts ? 'has-conflict' : ''}`}
                onClick={() => setSyncOpen(true)}
                aria-label="Estado de sincronización"
              >
                {app.syncing || app.reconnecting ? (
                  <RefreshCw size={16} className="spin" />
                ) : app.online ? (
                  <Wifi size={16} />
                ) : (
                  <WifiOff size={16} />
                )}
                <span>
                  {conflicts
                    ? `${conflicts} por revisar`
                    : pending
                      ? `${pending} pendientes`
                      : app.reconnecting
                        ? 'Reconectando…'
                        : app.online
                          ? 'Sincronizado'
                          : 'Sin conexión'}
                </span>
              </button>
              <button className="button secondary small session-button" onClick={() => setExit(true)}>
                <LogOut size={16} />
                <span>Cerrar sesión / Cambiar de usuario</span>
              </button>
            </div>
          </div>
          {needRefresh && (
            <div className="notice info app-update">
              <span role="status">
                Hay una actualización disponible. Tus registros guardados se conservan.
              </span>
              <button
                className="button small primary"
                disabled={updating}
                onClick={async () => {
                  setUpdating(true);
                  setUpdateError('');
                  try {
                    await app.installUpdate(activateUpdate);
                  } catch (error) {
                    setUpdateError((error as Error).message);
                  } finally {
                    setUpdating(false);
                  }
                }}
              >
                {updating ? 'Actualizando…' : 'Actualizar app'}
              </button>
            </div>
          )}
          {updateError && (
            <div className="notice warning app-update" role="alert">
              {updateError}
            </div>
          )}
          {!orderAssistant && requestCount > 0 && (
            <div
              className="pending-requests-strip"
              role="status"
              aria-label="Solicitudes pendientes"
              style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              {actor.role === 'admin' ? (
                (Object.entries(requestCategories) as [keyof typeof requestCategories, string][]).map(
                  ([category, label]) => {
                    const count = pendingByCategory[category] ?? 0;
                    return count ? (
                      <button
                        className="button secondary small"
                        key={category}
                        onClick={() => navigate('control', category)}
                      >
                        {label} · {count}
                      </button>
                    ) : null;
                  },
                )
              ) : (
                <button className="button secondary small" onClick={() => navigate('control')}>
                  Solicitudes pendientes · {requestCount}
                </button>
              )}
            </div>
          )}
        </header>
        <div className="page-content">
          {conflicts > 0 && (
            <div className="form-error" role="alert">
              <strong>
                {conflicts === 1 ? 'Hay 1 operación por revisar' : `Hay ${conflicts} operaciones por revisar`}
              </strong>
              {app.pending
                .filter((entry) => entry.status === 'conflict')
                .map((entry) => {
                  const orderId = syncOrderId(entry.command);
                  const order = orderId ? state.orders.find((o) => o.id === orderId) : undefined;
                  return (
                    <p key={entry.id}>
                      {orderId ? `Pedido #${order?.number ?? 'sin confirmar'}` : syncOperationLabel(entry)}
                      {typeof entry.command.payload.expectedTotal === 'number'
                        ? ' · ' + money(entry.command.payload.expectedTotal)
                        : order
                          ? ' · ' + money(order.total)
                          : ''}
                      {' · '}
                      {entry.message}
                    </p>
                  );
                })}
              <button className="button secondary" onClick={() => setSyncOpen(true)}>
                Consultar operaciones
              </button>
            </div>
          )}
          {sessionActor.superAdmin && (
            <section className="superadmin-bar" aria-label="Vistas de superadministrador">
              <div className="superadmin-title">
                <ShieldCheck size={22} aria-hidden="true" />
                <div>
                  <strong>Superadministrador</strong>
                  <small>
                    {app.viewRole === 'admin'
                      ? 'Vista de administrador · Edición habilitada'
                      : app.previewing
                        ? 'Explora la experiencia de cada rol'
                        : 'Tu acceso exclusivo al negocio'}
                  </small>
                </div>
              </div>
              <label className="superadmin-select">
                Vista de la aplicación
                <select
                  value={app.viewRole ?? 'superadmin'}
                  onChange={(e) =>
                    changeView(e.target.value === 'superadmin' ? null : (e.target.value as Role))
                  }
                >
                  <option value="superadmin">Superadministrador</option>
                  {Object.entries(roleLabels).map(([role, label]) => (
                    <option key={role} value={role}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {app.viewRole && (
                <button className="button secondary small" onClick={() => changeView(null)}>
                  Volver a superadministrador
                </button>
              )}
              {app.viewRole === 'admin' && (
                <p className="preview-explanation" role="status">
                  <strong>Administrador · Edición habilitada.</strong> Puedes agregar productos y cambiar
                  precios, promociones y parámetros sin esperar a otro administrador. Los cambios quedan
                  registrados con tu usuario.
                </p>
              )}
              {app.previewing && (
                <p className="preview-explanation" role="status">
                  <strong>Solo consulta · {roleLabels[app.viewRole!]}</strong>.{' '}
                  {actor.name !== roleLabels[actor.role] ? `Vista de ${actor.name}. ` : ''}Puedes recorrer las
                  pantallas y abrir formularios. Para guardar cambios, cambia a Administrador o
                  Superadministrador.
                </p>
              )}
            </section>
          )}
          <div className="page-heading">
            <div>
              <span className="eyebrow">
                {active.id === 'pos' ? 'CADA PEDIDO CUENTA' : 'DEXTER’S · OPERACIÓN'}
              </span>
              <h1>{active.id === 'pos' ? 'Hagamos un gran día.' : active.label}</h1>
              {active.id !== 'today' && (
                <p>
                  {active.id === 'pos'
                    ? 'Todo lo que necesitas, a un toque de distancia.'
                    : active.id === 'dashboard'
                      ? 'Ventas, tendencias y resultados para decidir con claridad.'
                      : active.id === 'cash'
                        ? 'Un turno claro. Cada peso con su destino.'
                        : active.id === 'inventory'
                          ? 'De la primera bolsa al último vaso.'
                          : 'La información del negocio, siempre a la mano.'}
                </p>
              )}
            </div>
            {active.id === 'pos' && (
              <span className="heading-note">
                <span className="status-dot green" />
                Mostrador listo
                <ArrowUpRight size={16} />
              </span>
            )}
          </div>
          {app.error && (
            <div className="notice warning" role="status">
              {app.error}
            </div>
          )}
          {!app.online && actor.role === 'apoyo' && (
            <div className="notice warning">
              La consulta sigue disponible. Las modificaciones del apoyo requieren conexión.
            </div>
          )}
          {app.data.branch && app.data.branch.status !== 'active' && (
            <div className="notice warning" role="status">
              {branchStatusLabels[app.data.branch.status]}. La operación está deshabilitada; puedes consultar
              los registros y gestionar el local en Locales y mensualidades.
            </div>
          )}
          <div key={`${app.data.branch?.id}-${app.viewRole ?? 'session'}-${active.id}`}>
            {active.id === 'pos' ? (
              <Pos />
            ) : active.id === 'orders' ? (
              <Orders />
            ) : active.id === 'inventory' ? (
              <Inventory />
            ) : active.id === 'cash' ? (
              <Cash onRequests={() => navigate('control')} />
            ) : active.id === 'purchases' ? (
              <Purchasing
                initial={purchaseFilters?.branchId === app.data.branch?.id ? purchaseFilters : undefined}
              />
            ) : active.id === 'dashboard' ? (
              <Dashboard />
            ) : active.id === 'today' ? (
              <Today
                onOrder={() => {
                  try {
                    localStorage.setItem(
                      'dexter:inventory:' + (actor.branchId ?? 'principal') + ':' + actor.id,
                      'order',
                    );
                  } catch {}
                  navigate('inventory');
                }}
              />
            ) : active.id === 'money' ? (
              <Money
                onOrigin={(month, origin) => {
                  navigate('purchases');
                  setPurchaseFilters({ month, origin, branchId: app.data?.branch?.id });
                }}
              />
            ) : active.id === 'promotions' ? (
              <Promotions />
            ) : active.id === 'control' ? (
              actor.role === 'admin' ? (
                <Control
                  key={openSyncReviews ? 'sync' : (openRequestCategory ?? 'shifts')}
                  initialCategory={openSyncReviews ? 'sync' : (openRequestCategory ?? undefined)}
                  onHistory={() => navigate('review')}
                />
              ) : (
                <EmployeeRequests onShift={() => navigate('cash')} />
              )
            ) : active.id === 'review' ? (
              <TurnReview />
            ) : active.id === 'payroll' ? (
              <PayrollPage />
            ) : active.id === 'schedule' ? (
              <MySchedule />
            ) : active.id === 'changes' ? (
              <ChangeLog />
            ) : active.id === 'locals' ? (
              <Platform />
            ) : (
              <Settings />
            )}
          </div>
        </div>
        <footer className="main-footer">
          <span>
            {state.settings[0].businessName} · {app.data.branch?.name}
          </span>
          <span>Hecho para que todo cuadre.</span>
        </footer>
      </main>
      {syncOpen && (
        <Modal title="Estado de sincronización" onClose={() => setSyncOpen(false)}>
          <div className="detail-content">
            <p>
              {app.reconnecting
                ? 'Reintentando la conexión con el servidor. Los registros guardados se conservan.'
                : app.online
                  ? 'Conexión disponible.'
                  : 'Sin conexión con el servidor. Los registros guardados se conservan.'}
            </p>
            <p>
              Último contacto con el servidor: <strong>{date(app.lastSync ?? undefined)}</strong>
            </p>
            <div className="button-row">
              <button className="button primary" disabled={app.syncing} onClick={() => void app.sync()}>
                <RefreshCw size={17} />
                Sincronizar ahora
              </button>
              {(app.pending.length > 0 || app.rejected.length > 0) && (
                <button
                  className="button secondary"
                  onClick={() => {
                    const entries = [...app.pending, ...app.rejected]
                      .sort((a, b) => a.sequence - b.sequence)
                      .map((e) => ({
                        ...e,
                        command: {
                          ...e.command,
                          payload: { ...e.command.payload, offlinePermit: undefined },
                        },
                      }));
                    downloadFile(
                      new Blob(
                        [
                          JSON.stringify(
                            { exportedAt: new Date().toISOString(), operations: entries },
                            null,
                            2,
                          ),
                        ],
                        { type: 'application/json' },
                      ),
                      `dexter-pendientes-${Date.now()}.json`,
                    );
                  }}
                >
                  <Download size={16} />
                  Exportar respaldo local
                </button>
              )}
            </div>
            {app.pending.some((entry) => entry.status === 'conflict' && entry.reviewRecorded) && (
              <div className="notice warning">
                <span>
                  El servidor recibió las operaciones marcadas para revisión. Verifica el pedido, el cobro y
                  la entrega antes de volver a registrarlos. Los casos de turnos cerrados los revisa un
                  administrador.
                </span>
                {actor.role === 'admin' && (
                  <button
                    className="button small secondary"
                    onClick={() => {
                      setSyncOpen(false);
                      navigate('control');
                      setOpenSyncReviews(true);
                    }}
                  >
                    Ir a Revisiones
                  </button>
                )}
              </div>
            )}
            {app.photosPending > 0 && (
              <div className="notice warning">
                {app.photosPending} fotografías esperan subir. Se reintentarán al recuperar conexión.
              </div>
            )}
            {app.pending.length ? (
              <div className="sync-list">
                {app.pending.map((p) => (
                  <div key={p.id}>
                    <SyncRow entry={p} blockedBy={blockers.get(p.id)} />
                    {state.settings[0].v4Enabled &&
                      p.status === 'conflict' &&
                      p.reviewRecorded &&
                      [
                        'create_order',
                        'update_order',
                        'pay',
                        'deliver',
                        'cancel_order',
                        'send_order',
                      ].includes(p.command.type) &&
                      (actor.role === 'admin' || actor.primary) && (
                        <details>
                          <summary>Volver a registrar operación {p.sequence}</summary>
                          <p>
                            Se verifica si ya existe para evitar duplicarla. Debe pertenecer a un turno que
                            siga abierto.
                          </p>
                          <FieldsForm
                            fields={[
                              {
                                name: 'verified',
                                label: 'Verifiqué los productos, el cobro y la entrega',
                                type: 'checkbox',
                                required: true,
                              },
                              {
                                name: 'notes',
                                label: 'Motivo para volver a registrar',
                                type: 'textarea',
                                required: true,
                              },
                            ]}
                            submit="Volver a registrar"
                            onSubmit={async (values) => {
                              const result = await app.run('v4', {
                                action: 'sync_reregister',
                                requestId: p.id,
                                ...values,
                              });
                              app.toast(result.message);
                            }}
                          />
                        </details>
                      )}
                  </div>
                ))}
              </div>
            ) : app.photosPending === 0 ? (
              <div className="notice success">
                {app.rejected.length
                  ? 'No quedan operaciones pendientes.'
                  : 'Todas tus operaciones están sincronizadas.'}
              </div>
            ) : null}
            {app.rejected.length > 0 && (
              <details>
                <summary>Operaciones no aplicadas ({app.rejected.length})</summary>
                <div className="sync-list">
                  {[...app.rejected].reverse().map((entry) => (
                    <SyncRow key={entry.id} entry={entry} />
                  ))}
                </div>
              </details>
            )}
          </div>
        </Modal>
      )}
      {exit && (
        <Modal title="Cambiar de usuario" onClose={() => setExit(false)}>
          <div className="detail-content">
            <p>
              {sessionActor.registerAuthorizedBy
                ? 'Para entregar la caja, termina y sincroniza tu cierre. El siguiente cajero ingresará con su PIN y contará la apertura.'
                : app.pending.length
                  ? 'Hay registros pendientes. Permanecerán en este navegador y deberán sincronizarse al volver con el mismo usuario.'
                  : 'Tu actividad sincronizada queda guardada en el negocio.'}
            </p>
            {sessionActor.role === 'admin' && (
              <button
                className="text-button"
                onClick={() => {
                  app.changeView(null);
                  setExit(false);
                  setRecovery('request');
                }}
              >
                Recuperar mi contraseña
              </button>
            )}
            {exitError && (
              <p className="form-error" role="alert">
                {exitError}
              </p>
            )}
            <div className="form-actions">
              <button
                className="button secondary"
                onClick={() => {
                  setExitError('');
                  setExit(false);
                }}
              >
                Continuar aquí
              </button>
              <button className="button primary" disabled={leaving} onClick={() => void leave()}>
                Cerrar sesión
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function syncOperationLabel(entry: OutboxEntry) {
  return entry.command.type === 'request_shift' ? 'Solicitud de turno' : `Operación ${entry.sequence}`;
}

function SyncRow({ entry, blockedBy }: { entry: OutboxEntry; blockedBy?: OutboxEntry }) {
  const rejected = entry.status === 'rejected';
  const waiting = entry.status === 'pending' && blockedBy && blockedBy.sequence < entry.sequence;
  const message =
    rejected && entry.command.type === 'request_shift' && entry.result?.code === '23505'
      ? 'Esta solicitud quedó sin guardar en la versión anterior. Consulta Mi turno para ver el estado actual.'
      : entry.message;
  return (
    <div className="list-row">
      <div>
        <strong>
          {syncOperationLabel(entry)}
          {rejected && entry.command.type === 'issue_coupon' ? ' · Código no emitido' : ''}
        </strong>
        <small>
          {date(entry.command.at)} ·{' '}
          {waiting
            ? `Espera la conciliación de la operación ${blockedBy.sequence}.`
            : (message ?? 'Esperando confirmación del servidor')}
        </small>
        <small>Referencia: {entry.id}</small>
      </div>
      <Badge tone={entry.status === 'conflict' ? 'orange' : 'neutral'}>
        {rejected
          ? 'Rechazada'
          : entry.status === 'conflict'
            ? entry.reviewRecorded
              ? 'En revisión'
              : 'Por conciliar'
            : 'Pendiente'}
      </Badge>
    </div>
  );
}
