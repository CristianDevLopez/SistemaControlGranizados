import { useEffect, useState } from 'react';
import { useApp } from '../lib/store.tsx';
import { operatingShift } from '../domain/employee-view.ts';
import {
  cutoffMinutes,
  cutoffTime,
  expiredShiftMessage,
  operatingDay,
  shiftBusinessDate,
  shiftExpired,
} from '../domain/operating-day.ts';
import { businessDay } from '../domain/business-date.ts';
import { FieldsForm, Panel } from './components.tsx';

export function useOperatingClock() {
  const [, refresh] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => refresh((n) => n + 1), 30000);
    return () => clearInterval(timer);
  }, []);
}
export function OperatingDayNotice() {
  const { state } = useApp().data!;
  const shift = operatingShift(state);
  const expired = shift && shiftExpired(state, shift);
  return (
    <p className={'notice ' + (expired ? 'warning' : 'info')} role={expired ? 'alert' : 'status'}>
      {expired
        ? expiredShiftMessage(state, shift)
        : `Día operativo: ${operatingDay(state.settings[0])}${shift ? ' · Turno del ' + shiftBusinessDate(state, shift) : ''}`}
    </p>
  );
}
export function OperatingDaySettings() {
  const app = useApp(),
    settings = app.data!.state.settings[0];
  return (
    <Panel title="Día operativo">
      <p>
        El turno de la noche cuenta para el día en que abrió. Cambiar el corte requiere otro administrador y
        no mueve los turnos anteriores ni su vencimiento.
      </p>
      <FieldsForm
        fields={[
          {
            name: 'operatingCutoff',
            label: 'Hora de corte del día operativo',
            type: 'time',
            value: cutoffTime(cutoffMinutes(settings)),
            required: true,
          },
          {
            name: 'operatingCutoffFrom',
            label: 'Vigente desde (fecha de Colombia)',
            type: 'date',
            value: businessDay(),
            required: true,
          },
        ]}
        submit="Enviar propuesta"
        onSubmit={async (values) => {
          const result = await app.run('configure', { ...values, reviewParameters: true });
          app.toast(result.message);
        }}
      />
      {settings.operatingCutoffs?.map((c) => (
        <p key={c.id}>
          Corte {cutoffTime(c.minutes)} · desde {c.effectiveDate}
        </p>
      ))}
    </Panel>
  );
}
