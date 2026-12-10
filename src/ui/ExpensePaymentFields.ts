import type { Actor, Profile, State } from '../domain/types.ts';
import type { Field } from './components.tsx';

export function expensePaymentFields(
  state: State,
  actor: Actor,
  profiles: Profile[],
  mode: string,
  options: {
    canPayCash?: boolean;
    allowUnpaid?: boolean;
    allowPastShift?: boolean;
    initialMode?: string;
  } = {},
): Field[] {
  const { canPayCash, allowUnpaid = true, allowPastShift, initialMode } = options;
  return [
    {
      name: 'paymentMode',
      label: '¿Quién pagó?',
      type: 'select',
      value: initialMode,
      required: true,
      options: [
        { value: 'own', label: 'Lo pagué yo' },
        { value: 'other', label: 'Lo pagó otro socio' },
        ...(allowUnpaid ? [{ value: 'unpaid', label: 'Por pagar' }] : []),
        ...(allowPastShift ? [{ value: 'past', label: 'Gasto de caja de un turno anterior' }] : []),
      ],
    },
    ...(['own', 'other'].includes(mode)
      ? [
          {
            name: 'paymentAccount',
            label: 'Cuenta que pagó',
            type: 'select' as const,
            required: true,
            options: [
              ...(mode === 'own' && canPayCash ? [{ value: 'cash', label: 'Caja de mi turno' }] : []),
              ...state.locations
                .filter(
                  (account) =>
                    account.active &&
                    (mode === 'own' ? account.custodianId === actor.id : account.custodianId !== actor.id),
                )
                .map((account) => ({
                  value: account.id,
                  label:
                    mode === 'own'
                      ? account.name
                      : `${account.name} · ${profiles.find((profile) => profile.id === account.custodianId)?.name ?? 'Custodio'}`,
                })),
            ],
          },
        ]
      : []),
  ];
}

export function expensePaymentPayload(mode: string, account?: string) {
  if (mode === 'past') return { source: 'cash' };
  if (mode === 'unpaid') return { paymentMode: mode, source: 'treasury' };
  return account === 'cash'
    ? { paymentMode: mode, source: 'cash' }
    : { paymentMode: mode, source: 'treasury', locationId: account };
}
