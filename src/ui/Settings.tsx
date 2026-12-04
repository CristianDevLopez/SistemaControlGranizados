import { inOperatingGoal, operatingDay } from '../domain/operating-day.ts';
import { addDays } from '../domain/business-date.ts';
import { OperatingDaySettings } from './OperatingDay.tsx';
import { V5InventorySettings } from './V5InventorySettings.tsx';
import { ParameterHistory } from './ParameterHistory.tsx';
import { AdminRecords } from './AdminRecords.tsx';
import { V4Settings } from './V4Settings.tsx';
import { orderedFlavors } from '../domain/flavors.ts';
import { supplies } from '../domain/supplies.ts';
import { configuredAdditions } from '../domain/additions.ts';
import { useEffect, useState } from 'react';
import {
  Plus,
  SlidersHorizontal,
  Users,
  Smartphone,
  Landmark,
  Target,
  Clock3,
  ShieldCheck,
} from 'lucide-react';
import { useApp } from '../lib/store.tsx';
import { api, localRegister, registerLocalCash } from '../lib/api.ts';
import { getMeta, setMeta, type OfflineAuthorizer } from '../lib/db.ts';
import type { CommandType, Result } from '../domain/types.ts';
import { DEFAULT_LIQUID_BAG_WINDOW } from '../domain/initial.ts';
import { hasPermission, permissionLabels, roleGuide } from '../domain/access.ts';
import { FlavorImage } from './FlavorImage.tsx';
import {
  Badge,
  Empty,
  FieldsForm,
  Modal,
  Panel,
  date,
  localDateTime,
  money,
  utc,
  type Field,
} from './components.tsx';
export function Settings() {
  const app = useApp(),
    { state, actor, profiles, devices } = app.data!,
    settings = state.settings[0];
  const [sub, setSub] = useState('flavors');
  const [register, setRegister] = useState<Awaited<ReturnType<typeof localRegister>>>();
  useEffect(() => {
    void localRegister().then(setRegister);
  }, []);
  const [tab, setTab] = useState('catalog'),
    [form, setForm] = useState<{
      title: string;
      fields: Field[];
      submit?: string;
      initial?: Record<string, unknown>;
      save: (values: Record<string, any>) => Promise<unknown>;
    } | null>(null),
    [code, setCode] = useState<string | null>(null),
    [error, setError] = useState('');
  const businessForm = (
    title: string,
    type: CommandType,
    fields: Field[],
    initial?: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) =>
    setForm({
      title,
      fields,
      initial,
      submit: type === 'save_size' ? 'Enviar propuesta' : undefined,
      save: async (v) => {
        await app.run(type, { ...extra, ...v, ...(type === 'configure' ? { reviewParameters: true } : {}) });
      },
    });
  /** Campos de una caja o cuenta. Al editar, el saldo inicial ya no cambia. */
  const locationFields = (edit: boolean): Field[] => [
    { name: 'name', label: 'Nombre del destino', required: true },
    {
      name: 'type',
      label: 'Tipo',
      type: 'select',
      required: true,
      value: 'bank',
      options: [
        { value: 'bank', label: 'Cuenta bancaria de un admin' },
        { value: 'treasury', label: 'Caja principal en custodia' },
      ],
    },
    {
      name: 'custodianId',
      label: 'Administrador que recibe y custodia',
      type: 'select',
      required: true,
      options: profiles
        .filter((x) => x.active && x.role === 'admin')
        .map((x) => ({ value: x.id, label: x.name })),
    },
    { name: 'bank', label: 'Banco (si es cuenta)' },
    { name: 'account', label: 'Cuenta o referencia para consignar' },
    ...(edit
      ? []
      : [
          {
            name: 'openingBalance',
            label: 'Saldo inicial del negocio bajo esta custodia',
            type: 'money',
            value: 0,
            min: 0,
            required: true,
          } satisfies Field,
        ]),
    {
      name: 'receivesSales',
      label: 'Recibe transferencias de clientes (Nequi, Daviplata, Bre-B)',
      type: 'checkbox',
      hint: 'Aparece como opción al cobrar. Solo aplica a cuentas bancarias.',
    },
    { name: 'active', label: 'Destino activo', type: 'checkbox', value: true },
  ];
  const invoke = async (path: string, body: unknown) => {
    try {
      const { result } = await api<{ result?: Result }>(path, body);
      await app.load();
      app.toast(result?.message ?? 'Cambio guardado.');
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const sections: Record<string, [string, string][]> = {
    catalog: [
      ['flavors', 'Sabores'],
      ['sizes', 'Tamaños y precios'],
      ['recipes', 'Dulces por vaso'],
    ],
    inventory: [
      ['tanks', 'Tanques'],
      ['reference', 'Referencia de inventario'],
      ['presentations', 'Dulces (presentaciones)'],
      ['supplies', 'Insumos'],
      ['forecast', 'Pedido'],
      ['tolerances', 'Tolerancias y avisos'],
    ],
    purchases: [
      ['categories', 'Categorías de gastos'],
      ['limits', 'Límites de gasto'],
    ],
    cash: [
      ['cashLimit', 'Alerta de efectivo'],
      ['base', 'Base máxima'],
      ['checklists', 'Checklists de apertura y cierre'],
      ['morning', 'Lectura de la mañana'],
      ['operatingDay', 'Día operativo'],
    ],
    accounts: [['custody', 'Cuentas y custodia']],
    team: [
      ['users', 'Usuarios y PIN'],
      ['permissions', 'Permisos'],
      ['devices', 'Dispositivos'],
    ],
    goals: [['sales', 'Metas de ventas']],
    telegram: [['telegram', 'Telegram']],
    records: [
      ['approvals', 'Aprobaciones de cambios'],
      ['history', 'Histórico'],
      ['export', 'Exportación'],
      ['audit', 'Auditoría'],
    ],
  };
  const tabs = [
    ['catalog', 'Productos'],
    ['inventory', 'Inventario'],
    ['purchases', 'Compras y gastos'],
    ['cash', 'Turno y caja'],
    ['accounts', 'Dinero'],
    ['team', 'Equipo'],
    ['goals', 'Metas'],
    ['telegram', 'Avisos'],
    ['records', 'Registros'],
  ];
  const operationFields = (name: string) => {
    if (tab === 'catalog')
      return sub === 'flavors'
        ? name === 'businessName'
        : sub === 'sizes'
          ? name === 'courtesyQuota'
          : name.startsWith('candy:');
    if (tab === 'inventory')
      return sub === 'supplies'
        ? name === 'cupPackageUnits'
        : sub === 'tolerances'
          ? ['liquidTolerance', 'liquidBagWindow', 'baseline'].includes(name)
          : false;
    if (tab === 'purchases')
      return sub === 'limits' ? name === 'expenseLimit' : !settings.v4Enabled && name === 'expenseCategories';
    if (tab === 'cash')
      return sub === 'cashLimit'
        ? name === 'cashLimit'
        : sub === 'base'
          ? name === 'maxClosingBase'
          : sub === 'checklists'
            ? ['openingChecklist', 'closingChecklist'].includes(name)
            : false;
    return tab === 'team' && sub === 'devices' && name === 'syncWarningMinutes';
  };
  return (
    <div className="page-stack">
      <div className="page-toolbar">
        <div>
          <h2>El negocio, a tu medida</h2>
          <p>Las propuestas de precios y permisos se revisan en Solicitudes.</p>
        </div>
      </div>
      <div className="tabs">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            className={tab === key ? 'active' : ''}
            onClick={() => {
              setTab(key);
              setSub(sections[key][0][0]);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="tabs" aria-label="Ajustes del área">
        {sections[tab].map(([id, label]) => (
          <button key={id} className={sub === id ? 'active' : ''} onClick={() => setSub(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'inventory' &&
        ['tanks', 'reference', 'presentations', 'forecast', 'tolerances'].includes(sub) && (
          <V5InventorySettings
            key={sub}
            section={sub as 'tanks' | 'reference' | 'presentations' | 'forecast' | 'tolerances'}
          />
        )}
      {tab === 'inventory' && sub === 'presentations' && <V4Settings section="sweets" />}
      {tab === 'inventory' && sub === 'supplies' && <V4Settings section="supplies" />}
      {tab === 'inventory' && sub === 'tolerances' && <V4Settings section="parameters" />}
      {tab === 'purchases' && sub === 'categories' && <V4Settings section="categories" />}
      {tab === 'catalog' && sub === 'recipes' && <V4Settings section="recipes" />}
      {tab === 'cash' && sub === 'morning' && <V5InventorySettings section="morning" />}
      {tab === 'cash' && sub === 'operatingDay' && <OperatingDaySettings />}
      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {tab === 'records' && ['export', 'audit'].includes(sub) && (
        <AdminRecords section={sub as 'export' | 'audit'} />
      )}

      {tab === 'telegram' && <V4Settings mode="telegram" />}
      {tab === 'catalog' && (
        <>
          {sub === 'flavors' && (
            <Panel
              title="Sabores reales"
              action={
                <button
                  className="button primary small"
                  onClick={() =>
                    businessForm('Agregar sabor', 'save_flavor', [
                      { name: 'name', label: 'Nombre del sabor', required: true },
                      { name: 'imageId', label: 'Imagen del sabor', type: 'photo' },
                      { name: 'alcohol', label: 'Contiene licor', type: 'checkbox' },
                      { name: 'active', label: 'Disponible para vender', type: 'checkbox', value: true },
                    ])
                  }
                >
                  <Plus size={16} />
                  Agregar sabor
                </button>
              }
            >
              {state.flavors.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Sabor</th>
                        <th>Tipo</th>
                        <th>Estado</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {orderedFlavors(state.flavors).map((f) => (
                        <tr key={f.id}>
                          <td>
                            <FlavorImage imageId={f.imageId} name={f.name} />
                            <strong>{f.name}</strong>
                          </td>
                          <td>{f.alcohol ? 'Con licor' : 'Sin licor'}</td>
                          <td>
                            <Badge tone={f.active ? 'green' : 'neutral'}>
                              {f.active ? 'Activo' : 'Inactivo'}
                            </Badge>
                          </td>
                          <td>
                            <button
                              className="text-button"
                              onClick={() =>
                                businessForm(
                                  'Editar sabor',
                                  'save_flavor',
                                  [
                                    { name: 'name', label: 'Nombre', required: true },
                                    { name: 'imageId', label: 'Reemplazar imagen (opcional)', type: 'photo' },
                                    { name: 'removeImage', label: 'Quitar imagen actual', type: 'checkbox' },
                                    { name: 'alcohol', label: 'Contiene licor', type: 'checkbox' },
                                    { name: 'active', label: 'Activo', type: 'checkbox' },
                                  ],
                                  { ...f },
                                  { id: f.id },
                                )
                              }
                            >
                              Editar
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="Agrega los sabores de Dexter’s"
                  description="Cada sabor define si contiene licor. No se han creado productos ficticios."
                />
              )}
            </Panel>
          )}
          {sub === 'sizes' && (
            <Panel title="Tamaños, precios y composición">
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Tamaño</th>
                      <th>Con licor</th>
                      <th>Sin licor</th>
                      <th>Consumo</th>
                      <th>Estado</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {state.sizes.map((s) => (
                      <tr key={s.id}>
                        <td>
                          <strong>{s.name}</strong>
                        </td>
                        <td>{s.alcoholPrice === null ? 'Por definir' : money(s.alcoholPrice)}</td>
                        <td>{s.plainPrice === null ? 'Por definir' : money(s.plainPrice)}</td>
                        <td>
                          {s.ounces} oz · {s.cups} vaso(s) · {s.beers} coronita(s)
                        </td>
                        <td>
                          <Badge tone={s.active ? 'green' : 'orange'}>
                            {s.active ? 'Activo' : 'Pendiente / inactivo'}
                          </Badge>
                        </td>
                        <td>
                          <button
                            className="text-button"
                            onClick={() =>
                              businessForm(
                                `Proponer cambio de ${s.name}`,
                                'save_size',
                                [
                                  { name: 'alcoholPrice', label: 'Precio con licor', type: 'money', min: 1 },
                                  { name: 'plainPrice', label: 'Precio sin licor', type: 'money', min: 1 },
                                  {
                                    name: 'ounces',
                                    label: 'Onzas efectivas de granizado',
                                    type: 'number',
                                    step: '0.001',
                                    min: 0,
                                    required: true,
                                  },
                                  {
                                    name: 'cups',
                                    label: 'Vasos por unidad',
                                    type: 'number',
                                    min: 0,
                                    required: true,
                                  },
                                  {
                                    name: 'beers',
                                    label: 'Coronitas por unidad',
                                    type: 'number',
                                    min: 0,
                                    required: true,
                                  },
                                  { name: 'active', label: 'Disponible para vender', type: 'checkbox' },
                                ],
                                { ...s },
                                { id: s.id },
                              )
                            }
                          >
                            Proponer cambio
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}
        </>
      )}
      {tab === 'records' && sub === 'approvals' && (
        <Panel title="Aprobaciones de cambios">
          <FieldsForm
            key={settings.requiredChangeApprovals ?? 1}
            fields={[
              {
                name: 'required',
                label: 'Aprobaciones de otros administradores',
                type: 'select',
                required: true,
                options: [
                  { value: '1', label: '1 aprobación' },
                  { value: '2', label: '2 aprobaciones' },
                ],
              },
            ]}
            initial={{ required: String(settings.requiredChangeApprovals ?? 1) }}
            submit="Proponer nuevo requisito"
            onSubmit={async ({ required }) => {
              await app.run('set_approval_requirement', { required: Number(required) });
            }}
          />
        </Panel>
      )}
      {['catalog', 'inventory', 'purchases', 'cash', 'team'].includes(tab) &&
        !(tab === 'cash' && ['morning', 'operatingDay'].includes(sub)) &&
        !(tab === 'inventory' && !['supplies', 'tolerances'].includes(sub)) &&
        !(tab === 'purchases' && sub === 'categories' && settings.v4Enabled) &&
        !(tab === 'team' && sub !== 'devices') && (
          <Panel title={sections[tab].find(([id]) => id === sub)?.[1] ?? 'Configuración'}>
            <FieldsForm
              key={tab + sub + settings.version}
              fields={
                [
                  { name: 'businessName', label: 'Nombre del negocio', required: true },
                  {
                    name: 'cashLimit',
                    label: 'Tope de efectivo por caja',
                    type: 'money',
                    min: 0,
                    required: true,
                  },
                  {
                    name: 'expenseLimit',
                    label: 'Tope de un gasto pagado desde caja',
                    type: 'money',
                    min: 0,
                    required: true,
                  },
                  {
                    name: 'expenseCategories',
                    label: 'Categorías permitidas desde caja (separadas por coma)',
                    type: 'textarea',
                    required: true,
                  },
                  {
                    name: 'courtesyQuota',
                    label: 'Cortesías por admin al mes',
                    type: 'number',
                    min: 0,
                    required: true,
                  },
                  {
                    name: 'cupPackageUnits',
                    label: 'Vasos por paquete',
                    type: 'number',
                    min: 1,
                    required: true,
                  },
                  {
                    name: 'bagOunces',
                    label: 'Onzas de referencia por bolsa',
                    type: 'number',
                    min: 0.001,
                    step: '0.000001',
                    required: true,
                  },
                  {
                    name: 'liquidTolerance',
                    label: 'Tolerancia de líquido (%)',
                    type: 'number',
                    min: 0,
                    max: 100,
                    step: '0.1',
                    hint: 'Se aplica a las bolsas terminadas para señalar sobrantes sin explicar.',
                  },
                  {
                    name: 'liquidBagWindow',
                    label: 'Bolsas terminadas por sabor para calcular la diferencia',
                    type: 'number',
                    min: 1,
                    max: 100,
                    required: true,
                  },
                  {
                    name: 'syncWarningMinutes',
                    label: 'Aviso tras minutos sin sincronizar',
                    type: 'number',
                    min: 1,
                    max: 1440,
                    required: true,
                  },
                  {
                    name: 'maxClosingBase',
                    label: 'Base máxima que se puede dejar al cerrar',
                    type: 'money',
                    min: 0,
                    required: true,
                  },
                  ...configuredAdditions(settings.candyPrices, settings.v4Enabled).map((item) => ({
                    name: `candy:${item.id}`,
                    label: `Adición · ${item.name}`,
                    type: 'money' as const,
                    min: 0,
                    required: true,
                  })),
                  { name: 'baseline', label: 'Período de medición de línea base', type: 'checkbox' },
                  {
                    name: 'openingChecklist',
                    label: 'Checklist de apertura',
                    type: 'textarea',
                    hint: 'Una tarea por línea, según el procedimiento del negocio.',
                  },
                  {
                    name: 'closingChecklist',
                    label: 'Checklist de cierre',
                    type: 'textarea',
                    hint: 'Una tarea por línea. Se conserva la versión presentada en cada conteo.',
                  },
                ].filter((f) => operationFields(f.name)) as Field[]
              }
              initial={{
                ...settings,
                maxClosingBase: settings.maxClosingBase ?? settings.cashLimit,
                ...Object.fromEntries(
                  configuredAdditions(settings.candyPrices, settings.v4Enabled).map((item) => [
                    `candy:${item.id}`,
                    item.unitPrice,
                  ]),
                ),
                expenseCategories: settings.expenseCategories.join(', '),
                openingChecklist: (settings.openingChecklist ?? []).join('\n'),
                closingChecklist: (settings.closingChecklist ?? []).join('\n'),
                liquidTolerance: settings.liquidTolerance === null ? '' : settings.liquidTolerance * 100,
                liquidBagWindow: settings.liquidBagWindow ?? DEFAULT_LIQUID_BAG_WINDOW,
              }}
              submit="Publicar configuración"
              onSubmit={async (v) => {
                await app.run('configure', {
                  ...v,
                  reviewParameters: true,
                  ...(v.openingChecklist !== undefined
                    ? {
                        openingChecklist: v.openingChecklist
                          .split('\n')
                          .map((s: string) => s.trim())
                          .filter(Boolean),
                      }
                    : {}),
                  ...(v.closingChecklist !== undefined
                    ? {
                        closingChecklist: v.closingChecklist
                          .split('\n')
                          .map((s: string) => s.trim())
                          .filter(Boolean),
                      }
                    : {}),
                  ...(v.expenseCategories !== undefined
                    ? {
                        expenseCategories: v.expenseCategories
                          .split(',')
                          .map((x: string) => x.trim())
                          .filter(Boolean),
                      }
                    : {}),
                  ...(v.liquidTolerance !== undefined
                    ? { liquidTolerance: v.liquidTolerance === null ? null : v.liquidTolerance / 100 }
                    : {}),
                });
                app.toast(
                  'Configuración publicada. Los cierres anteriores conservan sus valores originales.',
                );
              }}
            />
          </Panel>
        )}
      {tab === 'inventory' && sub === 'supplies' && (
        <Panel title="Unidades cerradas de insumos">
          {supplies(state).map((item) => (
            <div className="list-row" key={item.id}>
              <span>
                {item.name} · {item.unit}
              </span>
              <button
                className="button small secondary"
                onClick={() =>
                  businessForm(
                    item.name,
                    'save_supply',
                    [
                      {
                        name: 'unit',
                        label: 'Unidad cerrada',
                        type: 'text',
                        value: item.unit,
                        required: true,
                      },
                      ...(!item.initialized
                        ? [
                            {
                              name: 'initial',
                              label: 'Cantidad inicial',
                              type: 'number' as const,
                              min: 0,
                              step: '1',
                            },
                          ]
                        : []),
                    ],
                    {},
                    { article: item.id },
                  )
                }
              >
                {item.initialized ? 'Editar unidad' : 'Configurar unidad y saldo inicial'}
              </button>
            </div>
          ))}
        </Panel>
      )}
      {tab === 'team' && (
        <>
          {sub === 'permissions' && (
            <Panel title="Guía de perfiles y permisos">
              {Object.entries(roleGuide).map(([role, guide]) => (
                <p key={role}>
                  <strong>
                    {role === 'admin' ? 'Administrador' : role === 'encargado' ? 'Caja principal' : 'Apoyo'}:
                  </strong>{' '}
                  {guide}
                </p>
              ))}
              <p>
                Los permisos individuales pueden restringir las funciones de cada trabajador. El apoyo nunca
                cobra. Los administradores conservan sus facultades; solo ellos corrigen turnos cerrados.
              </p>
            </Panel>
          )}
          {['users', 'permissions'].includes(sub) && (
            <Panel
              title="Usuarios"
              action={
                sub === 'users' && (
                  <button
                    className="button primary small"
                    onClick={() =>
                      setForm({
                        title: 'Crear usuario',
                        fields: [
                          { name: 'name', label: 'Nombre', required: true },
                          { name: 'username', label: 'Usuario (minúsculas, sin espacios)', required: true },
                          {
                            name: 'role',
                            label: 'Rol',
                            type: 'select',
                            required: true,
                            value: 'apoyo',
                            options: [
                              { value: 'apoyo', label: 'Apoyo: pedidos y entregas' },
                              { value: 'encargado', label: 'Encargado de caja' },
                              { value: 'admin', label: 'Administrador' },
                            ],
                          },
                          { name: 'pin', label: 'PIN de seis dígitos (empleados)', type: 'password' },
                          { name: 'email', label: 'Correo (solo admin)', type: 'email' },
                          {
                            name: 'password',
                            label: 'Contraseña de al menos 14 caracteres (solo admin)',
                            type: 'password',
                          },
                        ],
                        save: async (v) => {
                          const { result } = await api<{ result?: Result }>('users', v);
                          await app.load();
                          app.toast(result?.message ?? 'Usuario creado.');
                        },
                      })
                    }
                  >
                    <Plus size={16} />
                    Crear usuario
                  </button>
                )
              }
            >
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Usuario</th>
                      <th>Rol</th>
                      <th>Estado</th>
                      <th>Acciones</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profiles.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.name}</strong>
                          <small>{p.username ?? 'Administrador inicial'}</small>
                        </td>
                        <td>
                          {p.role === 'encargado'
                            ? 'Encargado'
                            : p.role === 'apoyo'
                              ? 'Apoyo'
                              : 'Administrador'}
                        </td>
                        <td>
                          <Badge tone={p.active ? 'green' : 'neutral'}>
                            {p.active ? 'Activo' : 'Desactivado'}
                          </Badge>
                        </td>
                        <td>
                          <div className="table-actions">
                            {sub === 'permissions' && p.role !== 'admin' && (
                              <button
                                className="button small secondary"
                                onClick={() =>
                                  setForm({
                                    title: `Permisos de ${p.name}`,
                                    submit: 'Enviar propuesta',
                                    fields: Object.entries(permissionLabels)
                                      .filter(
                                        ([key]) =>
                                          p.role !== 'apoyo' ||
                                          ['orders', 'deliveries', 'inventory'].includes(key),
                                      )
                                      .map(([key, label]) => ({
                                        name: key,
                                        label,
                                        type: 'checkbox' as const,
                                      })),
                                    initial: Object.fromEntries(
                                      Object.keys(permissionLabels)
                                        .filter(
                                          (key) =>
                                            p.role !== 'apoyo' ||
                                            ['orders', 'deliveries', 'inventory'].includes(key),
                                        )
                                        .map((key) => [
                                          key,
                                          hasPermission(p, key as keyof typeof permissionLabels),
                                        ]),
                                    ),
                                    save: async (values) => {
                                      const { result } = await api<{ result: Result }>('users/update', {
                                        userId: p.id,
                                        permissions: values,
                                      });
                                      await app.load();
                                      app.toast(result.message);
                                    },
                                  })
                                }
                              >
                                Proponer permisos
                              </button>
                            )}
                            {sub === 'users' && p.role !== 'admin' && p.active && (
                              <button
                                className="button small secondary"
                                onClick={async () => {
                                  try {
                                    const result = await api<{ code: string }>('devices/invite', {
                                      userId: p.id,
                                    });
                                    setCode(result.code);
                                  } catch (error) {
                                    setError((error as Error).message);
                                  }
                                }}
                              >
                                Registrar dispositivo
                              </button>
                            )}
                            {sub === 'users' && p.role !== 'admin' && p.active && (
                              <button
                                className="button small secondary"
                                onClick={() =>
                                  setForm({
                                    title: `Asignar PIN a ${p.name}`,
                                    submit: 'Guardar PIN',
                                    fields: [
                                      {
                                        name: 'pin',
                                        label: 'Nuevo PIN de seis dígitos',
                                        type: 'password',
                                        required: true,
                                        hint: 'El empleado usará este PIN para entrar desde la tableta.',
                                      },
                                    ],
                                    save: async ({ pin }) => {
                                      const { result } = await api<{ result: Result }>('users/update', {
                                        userId: p.id,
                                        pin,
                                      });
                                      await app.load();
                                      app.toast(result?.message ?? 'PIN actualizado.');
                                    },
                                  })
                                }
                              >
                                Asignar PIN
                              </button>
                            )}
                            <button
                              hidden={sub !== 'users'}
                              className="text-button"
                              disabled={p.id === actor.id}
                              onClick={() => void invoke('users/update', { userId: p.id, active: !p.active })}
                            >
                              {p.active ? 'Desactivar' : 'Proponer activación'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}
          {sub === 'devices' && (
            <Panel
              title="Dispositivos registrados"
              action={
                actor.branchId &&
                !register?.confirmed && (
                  <button
                    className="button secondary"
                    disabled={!app.online || app.previewing}
                    onClick={() =>
                      setForm({
                        title: 'Registrar esta tablet como Caja del local',
                        submit: 'Registrar Caja del local',
                        fields: [
                          {
                            name: 'confirm',
                            label:
                              'Esta tablet se queda en el local. Los cajeros autorizados usarán su propio PIN.',
                            type: 'checkbox',
                            required: true,
                          },
                        ],
                        save: async () => {
                          await registerLocalCash(actor.branchId!);
                          setRegister(await localRegister());
                          await app.load();
                          app.toast('Caja del local registrada. El cajero puede ingresar con su PIN.');
                        },
                      })
                    }
                  >
                    Registrar Caja del local
                  </button>
                )
              }
            >
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Equipo</th>
                      <th>Usuario</th>
                      <th>Acceso</th>
                      <th>Última actividad</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {devices.map((d) => (
                      <tr key={d.id}>
                        <td>
                          <Smartphone size={16} /> {d.name}
                        </td>
                        <td>
                          {d.registerAuthorizedBy ? 'Local' : profiles.find((x) => x.id === d.userId)?.name}
                        </td>
                        <td>
                          <Badge tone={d.primary ? 'green' : d.active ? 'blue' : 'neutral'}>
                            {d.active
                              ? d.registerAuthorizedBy
                                ? 'Caja del local'
                                : d.primary
                                  ? 'Caja principal'
                                  : 'Equipo conectado'
                              : 'Desactivado'}
                          </Badge>
                        </td>
                        <td>{date(d.lastSeen)}</td>
                        <td>
                          <div className="table-actions">
                            {d.active && !d.primary && !d.registerAuthorizedBy && (
                              <button
                                className="text-button"
                                onClick={() =>
                                  void invoke('devices/update', { deviceId: d.id, primary: true })
                                }
                              >
                                Proponer como principal
                              </button>
                            )}
                            <button
                              className="text-button"
                              disabled={d.id === actor.deviceId}
                              onClick={() =>
                                void invoke('devices/update', { deviceId: d.id, active: !d.active })
                              }
                            >
                              {d.active ? 'Desactivar' : 'Proponer activación'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}
          {actor.primary && sub === 'devices' && (
            <Panel title="Apertura de contingencia">
              <p className="panel-copy">
                Habilita un permiso de un solo uso para autorizar presencialmente una apertura cuando fallen
                wifi y datos. Vence a los siete días.
              </p>
              <button
                className="button secondary"
                onClick={() =>
                  setForm({
                    title: 'Habilitar mi autorización offline en esta caja',
                    fields: [
                      {
                        name: 'pin',
                        label: 'PIN de contingencia de seis dígitos',
                        type: 'password',
                        required: true,
                      },
                    ],
                    save: async (v) => {
                      const permit = await api('offline-authorizer', v),
                        all = (await getMeta<OfflineAuthorizer[]>('offline-permits')) ?? [];
                      await setMeta('offline-permits', [
                        ...all.filter((x) => x.adminId !== actor.id || x.branchId !== actor.branchId),
                        permit,
                      ]);
                    },
                  })
                }
              >
                <ShieldCheck size={17} />
                Habilitar autorización presencial
              </button>
            </Panel>
          )}
        </>
      )}
      {tab === 'accounts' && (
        <Panel
          title="Destinos de dinero registrados"
          action={
            <div className="button-row">
              <button
                className="button primary small"
                onClick={() =>
                  businessForm(
                    'Configurar Nequi',
                    'save_location',
                    locationFields(false)
                      .filter((field) => !['type', 'bank', 'receivesSales'].includes(field.name))
                      .map((field) =>
                        field.name === 'account'
                          ? { ...field, label: 'Número de Nequi', required: true }
                          : field,
                      ),
                    {
                      name: 'Nequi',
                      custodianId: profiles.find(
                        (profile) => profile.id === actor.id && profile.role === 'admin',
                      )?.id,
                    },
                    { type: 'bank', bank: 'Nequi', receivesSales: true },
                  )
                }
              >
                <Plus size={16} />
                Configurar Nequi
              </button>
              <button
                className="button secondary small"
                onClick={() =>
                  businessForm('Registrar caja o cuenta', 'save_location', locationFields(false))
                }
              >
                <Plus size={16} />
                Registrar destino
              </button>
            </div>
          }
        >
          <div className="notice info">
            Las cuentas de admins registran únicamente dinero del negocio bajo su custodia. Una consignación
            no es un retiro de utilidad.
          </div>
          {state.locations.map((l) => (
            <div className="list-row" key={l.id}>
              <div>
                <strong>{l.name}</strong>
                <small>
                  {l.type === 'bank' ? `${l.bank} · ${l.account}` : 'Caja principal'} ·{' '}
                  {profiles.find((x) => x.id === l.custodianId)?.name}
                  {l.receivesSales ? ' · Recibe transferencias de clientes' : ''}
                </small>
              </div>
              <Badge tone={l.active ? 'green' : 'neutral'}>{l.active ? 'Activo' : 'Inactivo'}</Badge>
              <button
                className="text-button"
                aria-label={`Editar ${l.name}`}
                onClick={() =>
                  businessForm(
                    'Editar caja o cuenta',
                    'save_location',
                    locationFields(true),
                    { ...l },
                    { id: l.id },
                  )
                }
              >
                Editar
              </button>
            </div>
          ))}
          {!state.locations.length && <Empty title="Registra quién recibirá los remanentes" />}
        </Panel>
      )}
      {tab === 'goals' && (
        <Panel
          title="Metas de ventas"
          action={
            <button
              className="button primary small"
              onClick={() =>
                setForm({
                  title: 'Crear meta',
                  fields: [
                    {
                      name: 'period',
                      label: 'Período',
                      type: 'select',
                      required: true,
                      value: 'week',
                      options: [
                        { value: 'week', label: 'Semanal' },
                        { value: 'month', label: 'Mensual' },
                      ],
                    },
                    {
                      name: 'startsAt',
                      label: 'Desde (día operativo)',
                      type: 'date',
                      required: true,
                      value: operatingDay(settings),
                    },
                    {
                      name: 'endsAt',
                      label: 'Hasta (día operativo, incluido)',
                      type: 'date',
                      required: true,
                      value: addDays(operatingDay(settings), 6),
                    },
                    { name: 'cups', label: 'Meta en vasos', type: 'number', min: 0, required: true },
                    { name: 'amount', label: 'Meta en pesos', type: 'money', min: 0, required: true },
                  ],
                  save: async (v) => {
                    await app.run('save_goal', {
                      ...v,
                      startsAt: v.startsAt + 'T00:00:00-05:00',
                      endsAt: addDays(v.endsAt, 1) + 'T00:00:00-05:00',
                    });
                  },
                })
              }
            >
              <Plus size={16} />
              Crear meta
            </button>
          }
        >
          {state.goals.map((g) => {
            const orders = state.orders.filter((o) => o.status === 'paid' && inOperatingGoal(state, o, g)),
              amount = orders.reduce((n, o) => n + o.total, 0),
              cups = orders.flatMap((o) => o.lines).reduce((n, l) => n + l.quantity, 0);
            return (
              <div className="goal-card" key={g.id}>
                <h3>{g.period === 'week' ? 'Meta semanal' : 'Meta mensual'}</h3>
                <small>
                  {date(g.startsAt)} — {date(g.endsAt)}
                </small>
                <p>
                  {money(amount)} de {money(g.amount)} · {cups} de {g.cups} vasos
                </p>
                <progress value={amount} max={g.amount || 1} />
              </div>
            );
          })}
          {!state.goals.length && <Empty title="Configura la primera meta" />}
        </Panel>
      )}
      {tab === 'records' && sub === 'history' && <ParameterHistory />}
      {form && (
        <Modal title={form.title} onClose={() => setForm(null)}>
          <FieldsForm
            fields={form.fields}
            submit={form.submit}
            initial={form.initial}
            onCancel={() => setForm(null)}
            onSubmit={async (v) => {
              await form.save(v);
              setForm(null);
              app.toast('Cambio guardado.');
            }}
          />
        </Modal>
      )}
      {code && (
        <Modal title="Código de registro de dispositivo" onClose={() => setCode(null)}>
          <div className="detail-content">
            <p>
              El empleado debe escribir este código junto con su usuario y PIN en «Registrar un dispositivo
              nuevo». Vence en 15 minutos y se utiliza una vez.
            </p>
            <code className="large-code">{code}</code>
            <button
              className="button primary"
              onClick={async () => {
                await navigator.clipboard.writeText(code);
                app.toast('Código copiado.');
              }}
            >
              Copiar código
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
