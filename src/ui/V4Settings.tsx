import { summaryTime } from '../domain/operating-day.ts';
import { RecipeMatrix } from './RecipeMatrix.tsx';
import { RegisterArticle, V5InventorySettings } from './V5InventorySettings.tsx';
import { useState } from 'react';
import {
  candies,
  candyRecipe,
  additionRecipe,
  expenseCategories,
  defaultCategories,
} from '../domain/v4-catalog.ts';
import { candyAdditions } from '../domain/additions.ts';
import { duplicateSupplyIds } from '../domain/article-names.ts';
import type { V4Settings as Config } from '../domain/v4-types.ts';
import { useApp } from '../lib/store.tsx';
import { FieldsForm, Modal, Panel, date, money, type Field } from './components.tsx';
export const telegramTypes = [
  ['sincronizacion', 'Conflictos de sincronización'],
  ['opening_void_requested', 'Solicitud para anular apertura'],
  ['liquid_alert', 'Avisos de líquido por sabor'],
  ['rendimiento_dulces', 'Rendimiento anormal de dulces'],
  ['cierre', 'Cierre enviado'],
  ['turno_vencido', 'Turno del día anterior sin cerrar'],
  ['apertura_diferencias', 'Apertura con diferencias'],
  ['traslado', 'Traslado en camino'],
  ['traslado_diferencias', 'Traslado recibido con diferencia'],
  ['gasto_pendiente', 'Gasto pendiente'],
  ['correccion_gasto', 'Corrección de compra o gasto pendiente'],
  ['daño', 'Daño'],
  ['reported_loss', 'Pérdida reportada'],
  ['anulacion', 'Anulación'],
  ['envio_creado', 'Envío creado'],
  ['recepcion_completa', 'Recepción completa'],
  ['recepcion_diferencias', 'Recepción con novedades'],
  ['recepcion_resuelta', 'Recepción revisada'],
  ['caja_tope', 'Caja sobre el tope'],
  ['poco_inventario', 'Poco inventario'],
  ['merma_conciliada', 'Conciliación de pérdida'],
  ['cierre_resuelto', 'Cierre resuelto'],
  ['resumen', 'Resumen diario'],
  ['prueba', 'Mensaje de prueba'],
];
export const defaultTelegram: NonNullable<Config['telegram']> = {
  groups: [{ id: 'admins', name: 'Dexter’s · Admins', chatId: '-5480458026' }],
  rules: Object.fromEntries(telegramTypes.map(([type]) => [type, { enabled: true, groupId: 'admins' }])),
  dailyTime: '06:00',
  summaryFollowsCutoff: true,
};
export function V4Settings({
  mode = 'catalog',
  section,
}: {
  mode?: 'catalog' | 'telegram';
  section?: string;
}) {
  const app = useApp(),
    { state, profiles } = app.data!,
    settings = state.settings[0];
  // Se calcula una vez por render, no una vez por insumo de la lista.
  const duplicates = duplicateSupplyIds(state);
  const [form, setForm] = useState<{
    title: string;
    fields: Field[];
    save: (v: Record<string, any>) => Promise<unknown>;
  }>();
  const [error, setError] = useState('');
  const [internalTab, setCatalogTab] = useState('sweets');
  const catalogTab = section ?? internalTab;
  const config = settings.v4 ?? {},
    telegram = config.telegram ?? defaultTelegram;
  const save = async (payload: Record<string, unknown>) => {
    setError('');
    try {
      const result = await app.run('v4', payload);
      app.toast(result.message);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const recipeForm = (sizeId?: string, additionId?: string) => {
    const recipe = sizeId ? candyRecipe(state, sizeId) : additionRecipe(state, additionId!);
    setForm({
      title:
        'Receta · ' +
        (state.sizes.find((s) => s.id === sizeId)?.name ??
          candyAdditions.find((a) => a.id === additionId)?.name),
      fields: [
        ...candies(state).map((c) => ({
          name: c.id,
          label: c.name + ' (' + c.unit + ')',
          type: 'number' as const,
          min: 0,
          step: '0.001',
          value: recipe[c.id] ?? 0,
          required: true,
        })),
        { name: 'effectiveOn', label: 'Vigente desde (Colombia, vacío al aprobar)', type: 'date' },
      ],
      save: ({ effectiveOn, ...recipe }) =>
        app.run('v4', { action: 'recipe', sizeId, additionId, recipe, effectiveOn }),
    });
  };
  return (
    <div className="page-stack">
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {mode !== 'telegram' && !section && (
        <div className="tabs" aria-label="Secciones de configuración">
          {[
            ['parameters', 'Tolerancias y avisos'],
            ['sweets', 'Dulces'],
            ['supplies', 'Insumos'],
            ['categories', 'Categorías de gastos'],
            ['inventory', 'Inventario'],
          ].map(([key, label]) => (
            <button
              key={key}
              className={catalogTab === key ? 'active' : ''}
              onClick={() => setCatalogTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {mode === 'telegram' ? (
        <>
          <label className="check-inline">
            <input
              type="checkbox"
              checked={telegram.enabled !== false}
              onChange={(e) =>
                void app
                  .run('v4', {
                    action: 'configure',
                    telegram: { ...telegram, enabled: e.target.checked },
                  })
                  .catch((error: Error) => setError(error.message))
              }
            />
            Telegram encendido
          </label>
          <p>Al apagarlo se detienen los envíos, los reintentos y la consulta programada de este local.</p>
          <Panel title="Usuarios de Telegram para recepciones">
            <p>
              Escribe el usuario de Telegram de cada receptor. Los avisos de envío lo mencionarán para
              recordar el conteo y la confirmación.
            </p>
            <FieldsForm
              fields={profiles
                .filter((p) => p.active && p.role === 'admin')
                .map((p) => ({
                  name: p.id,
                  label: p.name + ' · usuario de Telegram',
                  value: telegram.mentions?.[p.id] ?? '',
                }))}
              onSubmit={(values) =>
                app.run('v4', {
                  action: 'configure',
                  telegram: {
                    ...telegram,
                    mentions: Object.fromEntries(
                      Object.entries(values)
                        .filter(([, v]) => String(v).trim())
                        .map(([key, v]) => [key, String(v).trim()]),
                    ),
                  },
                })
              }
            />
          </Panel>
          <Panel
            title="Grupos de Telegram"
            action={
              <button
                className="button secondary"
                onClick={() =>
                  setForm({
                    title: 'Agregar grupo',
                    fields: [
                      { name: 'name', label: 'Nombre', required: true },
                      { name: 'chatId', label: 'Identificador del grupo (chat_id)', required: true },
                    ],
                    save: (values) =>
                      app.run('v4', {
                        action: 'configure',
                        telegram: {
                          ...telegram,
                          groups: [...telegram.groups, { id: crypto.randomUUID(), ...values }],
                        },
                      }),
                  })
                }
              >
                Agregar grupo
              </button>
            }
          >
            {telegram.groups.map((g) => (
              <div className="list-row" key={g.id}>
                <span>
                  {g.name} · {g.chatId}
                </span>
                <button
                  className="text-button"
                  onClick={() =>
                    setForm({
                      title: 'Editar grupo',
                      fields: [
                        { name: 'name', label: 'Nombre', value: g.name, required: true },
                        { name: 'chatId', label: 'Identificador del grupo', value: g.chatId, required: true },
                      ],
                      save: (values) =>
                        app.run('v4', {
                          action: 'configure',
                          telegram: {
                            ...telegram,
                            groups: telegram.groups.map((old) =>
                              old.id === g.id ? { ...old, ...values } : old,
                            ),
                          },
                        }),
                    })
                  }
                >
                  Editar
                </button>
              </div>
            ))}
          </Panel>
          <Panel title="Tipos de aviso">
            {telegramTypes.map(([type, label]) => {
              const rule = telegram.rules[type] ?? { enabled: true, groupId: telegram.groups[0].id };
              return (
                <div className="list-row" key={type}>
                  <label className="check-inline">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) =>
                        void save({
                          action: 'configure',
                          telegram: {
                            ...telegram,
                            rules: { ...telegram.rules, [type]: { ...rule, enabled: e.target.checked } },
                          },
                        })
                      }
                    />
                    {label}
                  </label>
                  <select
                    aria-label={'Grupo para ' + label}
                    value={rule.groupId}
                    onChange={(e) =>
                      void save({
                        action: 'configure',
                        telegram: {
                          ...telegram,
                          rules: { ...telegram.rules, [type]: { ...rule, groupId: e.target.value } },
                        },
                      })
                    }
                  >
                    {telegram.groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
            <FieldsForm
              key={telegram.dailyTime + String(telegram.summaryFollowsCutoff)}
              fields={[
                {
                  name: 'summaryFollowsCutoff',
                  label: 'Enviar al terminar el día operativo',
                  type: 'checkbox',
                  value: telegram.summaryFollowsCutoff ?? telegram.dailyTime === '22:00',
                  hint: 'Desmarca esta opción para usar otra hora. El resumen siempre corresponde al día operativo anterior.',
                },
                {
                  name: 'dailyTime',
                  label: 'Hora del resumen diario (Colombia)',
                  type: 'time',
                  required: true,
                  value: summaryTime(settings),
                },
              ]}
              onSubmit={(v) =>
                app.run('v4', {
                  action: 'configure',
                  telegram: {
                    ...telegram,
                    summaryFollowsCutoff: v.summaryFollowsCutoff,
                    dailyTime: v.summaryFollowsCutoff ? summaryTime(settings) : v.dailyTime,
                  },
                })
              }
            />
            <button className="button primary" onClick={() => void save({ action: 'test_notice' })}>
              Enviar mensaje de prueba
            </button>
          </Panel>
        </>
      ) : (
        <>
          {catalogTab === 'inventory' && <V5InventorySettings />}
          {catalogTab === 'supplies' && (
            <Panel title="Insumos">
              <p>
                Registra artículos nuevos desde aquí para que puedan incluirse en una compra. La activación y
                el saldo inicial siguen requiriendo revisión administrativa.
              </p>
              <RegisterArticle />
              {(settings.v5?.supplyCatalog ?? []).map((item) => (
                <div className="list-row" key={item.id}>
                  <span>
                    {item.name} · {item.contents} por paquete · {item.active ? 'Activo' : 'Por activar'}
                    {duplicates.has(item.id) && ' · Repetido: ya existe un artículo con ese nombre'}
                  </span>
                  <small>La edición completa está en Inventario.</small>
                </div>
              ))}
            </Panel>
          )}
          {catalogTab === 'recipes' && <RecipeMatrix />}
          {catalogTab === 'sweets' && (
            <Panel
              title="Dulces"
              action={
                <button
                  className="button primary"
                  onClick={() =>
                    setForm({
                      title: 'Agregar dulce',
                      fields: [
                        { name: 'name', label: 'Nombre', required: true },
                        {
                          name: 'unit',
                          label: 'Se maneja en',
                          type: 'select',
                          value: 'unidades',
                          options: [
                            { value: 'unidades', label: 'Unidades' },
                            { value: 'oz', label: 'Onzas' },
                            { value: 'g', label: 'Gramos' },
                          ],
                        },
                        {
                          name: 'perBag',
                          label: 'Cuánto trae una bolsa',
                          type: 'number',
                          min: 0.001,
                          step: '.001',
                          required: true,
                        },
                        {
                          name: 'cost',
                          label: 'Costo de la bolsa',
                          type: 'money',
                          min: 0,
                          value: 0,
                          required: true,
                        },
                      ],
                      save: (v) => app.run('v4', { action: 'candy', ...v }),
                    })
                  }
                >
                  Agregar dulce
                </button>
              }
            >
              {candies(state).map((c) => (
                <div className="list-row" key={c.id}>
                  <span>
                    {c.name} · Bolsa de {c.perBag} {c.unit} · {money(c.cost)}
                  </span>
                  <button
                    className="text-button"
                    onClick={() =>
                      setForm({
                        title: 'Editar ' + c.name,
                        fields: [
                          {
                            name: 'active',
                            label: 'Dulce activo para recetas nuevas',
                            type: 'checkbox',
                            value: c.active !== false,
                          },
                          {
                            name: 'effectiveOn',
                            label: 'Vigente desde (Colombia, vacío al aprobar)',
                            type: 'date',
                          },
                          { name: 'name', label: 'Nombre', value: c.name, required: true },
                          {
                            name: 'unit',
                            label: 'Unidad',
                            type: 'select',
                            value: c.unit,
                            options: ['unidades', 'oz', 'g'].map((value) => ({ value, label: value })),
                          },
                          {
                            name: 'perBag',
                            label: 'Contenido por bolsa',
                            type: 'number',
                            min: 0.001,
                            step: '.001',
                            value: c.perBag,
                            required: true,
                          },
                          {
                            name: 'cost',
                            label: 'Costo por bolsa',
                            type: 'money',
                            min: 0,
                            value: c.cost,
                            required: true,
                          },
                        ],
                        save: (v) => app.run('v4', { action: 'candy', id: c.id, ...v }),
                      })
                    }
                  >
                    Editar
                  </button>
                </div>
              ))}
            </Panel>
          )}

          {catalogTab === 'parameters' && (
            <Panel title="Avisos de inventario y pérdidas">
              <FieldsForm
                fields={[
                  {
                    name: 'candyTolerance',
                    label: 'Tolerancia de dulces (0,10 = 10 %)',
                    type: 'number',
                    min: 0,
                    max: 1,
                    step: '.01',
                    value: config.candyTolerance ?? 0.1,
                    required: true,
                  },
                  {
                    name: 'lowStockDays',
                    label: 'Avisar cuando alcance para menos de estos días',
                    type: 'number',
                    min: 1,
                    value: config.lowStockDays ?? 3,
                    required: true,
                  },
                  {
                    name: 'lossDays',
                    label: 'Cerrar pérdidas abiertas como pérdida después de estos días',
                    type: 'number',
                    min: 1,
                    value: config.lossDays ?? 30,
                    required: true,
                  },
                ]}
                onSubmit={(v) => app.run('v4', { action: 'configure', ...v })}
              />
            </Panel>
          )}
          {catalogTab === 'categories' && (
            <Panel
              title="Grupos y categorías de gastos"
              action={
                <button
                  className="button secondary"
                  onClick={() =>
                    setForm({
                      title: 'Agregar categoría',
                      fields: [
                        { name: 'name', label: 'Categoría', required: true },
                        { name: 'group', label: 'Grupo', required: true },
                        {
                          name: 'nature',
                          label: 'Clasificación',
                          type: 'select',
                          value: 'Costo',
                          options: ['Costo', 'Gasto', 'Inversión'].map((value) => ({ value, label: value })),
                        },
                        {
                          name: 'behavior',
                          label: 'Comportamiento',
                          type: 'select',
                          value: 'Variable',
                          options: ['Fijo', 'Variable'].map((value) => ({ value, label: value })),
                        },
                        { name: 'adminOnly', label: 'Solo administradores', type: 'checkbox' },
                      ],
                      save: (v) =>
                        app.run('v4', { action: 'categories', categories: [...expenseCategories(state), v] }),
                    })
                  }
                >
                  Agregar categoría
                </button>
              }
            >
              {defaultCategories.some(
                (c) =>
                  ['Mobiliario y equipos', 'Decoración y adecuación', 'Comisión de compra'].includes(
                    c.name,
                  ) && !expenseCategories(state).some((old) => old.name === c.name),
              ) && (
                <button
                  className="button secondary"
                  onClick={() =>
                    void save({
                      action: 'categories',
                      categories: [
                        ...expenseCategories(state),
                        ...defaultCategories.filter(
                          (c) =>
                            [
                              'Mobiliario y equipos',
                              'Decoración y adecuación',
                              'Comisión de compra',
                            ].includes(c.name) &&
                            !expenseCategories(state).some((old) => old.name === c.name),
                        ),
                      ],
                      notes: 'Categorías solicitadas para v6.',
                    })
                  }
                >
                  Proponer categorías solicitadas
                </button>
              )}
              {expenseCategories(state).map((c, index) => (
                <div className="list-row" key={c.name}>
                  <span>
                    {c.group} · {c.name} · {c.nature} · {c.behavior} ·{' '}
                    {c.active === false ? 'Inactiva' : 'Activa'}
                  </span>
                  <button
                    className="text-button"
                    onClick={() =>
                      setForm({
                        title: 'Editar categoría',
                        fields: [
                          { name: 'name', label: 'Categoría', value: c.name, required: true },
                          { name: 'group', label: 'Grupo', value: c.group, required: true },
                          {
                            name: 'nature',
                            label: 'Clasificación',
                            type: 'select',
                            value: c.nature,
                            options: ['Costo', 'Gasto', 'Inversión'].map((value) => ({
                              value,
                              label: value,
                            })),
                          },
                          {
                            name: 'behavior',
                            label: 'Comportamiento',
                            type: 'select',
                            value: c.behavior,
                            options: ['Fijo', 'Variable'].map((value) => ({ value, label: value })),
                          },
                          {
                            name: 'adminOnly',
                            label: 'Solo administradores',
                            type: 'checkbox',
                            value: c.adminOnly,
                          },
                          {
                            name: 'active',
                            label: 'Disponible para nuevos gastos',
                            type: 'checkbox',
                            value: c.active !== false,
                          },
                        ],
                        save: (v) =>
                          app.run('v4', {
                            action: 'categories',
                            categories: expenseCategories(state).map((old, i) => (i === index ? v : old)),
                          }),
                      })
                    }
                  >
                    Editar
                  </button>
                  {c.active !== false && (
                    <button
                      className="text-button"
                      onClick={() => {
                        const used = state.expenses.some(
                          (expense) => expense.category === c.name || expense.classification?.name === c.name,
                        );
                        const next = used
                          ? expenseCategories(state).map((old, i) =>
                              i === index ? { ...old, active: false } : old,
                            )
                          : expenseCategories(state).filter((_, i) => i !== index);
                        void save({ action: 'categories', categories: next });
                      }}
                    >
                      {state.expenses.some(
                        (expense) => expense.category === c.name || expense.classification?.name === c.name,
                      )
                        ? 'Desactivar'
                        : 'Eliminar'}
                    </button>
                  )}
                </div>
              ))}
              {!config.expensesMigratedAt && (
                <details>
                  <summary>Revisar y reclasificar gastos anteriores</summary>
                  <p>
                    Revisa las equivalencias antes de confirmar. Insumos pasa a Mercancía e insumos,
                    Transporte a Logística, Aseo y Mantenimiento a Operación.
                  </p>
                  <FieldsForm
                    fields={state.expenses.map((e) => ({
                      name: e.id,
                      label: date(e.at) + ' · ' + e.category + ' · ' + money(e.amount),
                      type: 'select',
                      options: expenseCategories(state).map((c) => ({
                        value: c.name,
                        label: c.group + ' · ' + c.name,
                      })),
                    }))}
                    submit="Confirmar reclasificación"
                    onSubmit={(v) =>
                      app.run('v4', {
                        action: 'migrate_expenses',
                        overrides: Object.fromEntries(Object.entries(v).filter(([, value]) => !!value)),
                      })
                    }
                  />
                </details>
              )}
            </Panel>
          )}
        </>
      )}
      {form && (
        <Modal title={form.title} onClose={() => setForm(undefined)}>
          <FieldsForm
            fields={form.fields}
            onSubmit={async (v) => {
              const result = (await form.save(v)) as { message?: string } | undefined;
              if (result?.message) app.toast(result.message);
              setForm(undefined);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
