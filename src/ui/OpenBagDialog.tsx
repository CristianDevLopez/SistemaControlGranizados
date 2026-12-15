import { useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { machines } from '../domain/v5-inventory.ts';
import { tankZones } from '../domain/tank-levels.ts';
import { FieldsForm, Modal, type Field } from './components.tsx';
export function OpenBagDialog({ onClose }: { onClose: () => void }) {
  const app = useApp(),
    { state } = app.data!;
  const [flavorId, setFlavor] = useState(''),
    [machineId, setMachine] = useState('');
  const tanks = machines(state).filter((m) => m.flavorId === flavorId),
    machine = tanks.find((m) => m.id === machineId) ?? tanks[0];
  const zones = machine ? tankZones(machine) : [];
  const fields: Field[] = [
    {
      name: 'flavorId',
      label: 'Sabor',
      type: 'select',
      required: true,
      options: state.flavors.filter((f) => f.active).map((f) => ({ value: f.id, label: f.name })),
    },
  ];
  if (tanks.length > 1)
    fields.push({
      name: 'machineId',
      label: 'Tanque',
      type: 'select',
      required: true,
      options: tanks.map((m) => ({ value: m.id, label: m.name })),
    });
  fields.push({
    name: zones.length ? 'machineZone' : 'levelBefore',
    label: '¿Cómo está el tanque antes de echarla?',
    type: 'select',
    required: true,
    options: zones.length
      ? zones
      : [
          { value: 'below_minimum', label: 'Debajo del mínimo' },
          { value: 'above_minimum', label: 'Encima del mínimo' },
          { value: 'near_half', label: 'Cerca de la mitad' },
        ],
  });
  // E1-06: solo si el interruptor está prendido y el sabor tiene una bolsa en uso.
  const askPrevious =
    state.settings[0].v5?.askPreviousBagEmpty === true &&
    state.bags.some((b) => !b.voidedAt && b.flavorId === flavorId && !b.exhaustedAt);
  if (askPrevious)
    fields.push({
      name: 'previousBagEmpty',
      label: '¿La bolsa anterior quedó vacía?',
      type: 'select',
      required: true,
      options: [
        { value: 'yes', label: 'Sí' },
        { value: 'no', label: 'No' },
      ],
    });
  return (
    <Modal title="Abrir bolsa de líquido" onClose={onClose}>
      <p>
        Marca el nivel antes de echar la bolsa. Al abrir una bolsa se da por terminada la anterior del mismo
        sabor.
      </p>
      <FieldsForm
        fields={fields}
        submit="Registrar"
        onValuesChange={(v) => {
          setFlavor(v.flavorId);
          setMachine(v.machineId ?? '');
        }}
        onSubmit={async (v) => {
          await app.run('open_bag', {
            ...v,
            machineId: machine?.id,
            previousBagEmpty: askPrevious ? v.previousBagEmpty : undefined,
            schemaVersion: 6,
          });
          app.toast('Bolsa abierta registrada.');
          onClose();
        }}
      />
    </Modal>
  );
}
