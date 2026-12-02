import type { MachineConfig } from './v5-inventory.ts';
export const OUNCES_PER_LITER = 33.8140227;
export interface TankReading {
  machineId: string;
  flavorId: string;
  zoneId: string;
  liters: number;
  ounces: number;
  uncertaintyOunces: number;
  marksVersion: string;
  capacityLiters: number;
  belowMinimum: boolean;
}
export function tankZones(machine: MachineConfig) {
  const marks = machine.marks ?? [];
  if (!marks.length) return [];
  const zone = (id: string, label: string, liters: number, width: number, belowMinimum = false) => ({
    value: id,
    label,
    reading: {
      machineId: machine.id,
      flavorId: machine.flavorId,
      zoneId: id,
      liters,
      ounces: liters * OUNCES_PER_LITER,
      uncertaintyOunces: (width / 2) * OUNCES_PER_LITER,
      marksVersion: machine.marksVersion ?? JSON.stringify(marks),
      capacityLiters: machine.liters,
      belowMinimum,
    } satisfies TankReading,
  });
  return [
    zone('empty', 'Vacío (no cubre el fondo)', 0, 0),
    zone('below_minimum', 'Debajo de la raya 1 (mínimo)', marks[0] / 2, marks[0], true),
    ...marks
      .slice(1)
      .map((n, i) =>
        zone('between:' + i, `Entre raya ${i + 1} y ${i + 2}`, (marks[i] + n) / 2, n - marks[i]),
      ),
    zone(
      'above_last',
      'Encima de la última raya · revisar',
      marks.at(-1)! + (marks.length > 1 ? marks.at(-1)! - marks.at(-2)! : marks[0]) / 2,
      marks.length > 1 ? marks.at(-1)! - marks.at(-2)! : marks[0],
    ),
  ];
}
export function tankReading(machine: MachineConfig, zoneId: unknown): TankReading | undefined {
  return tankZones(machine).find((z) => z.value === zoneId)?.reading;
}
export function legacyTankReading(machine: MachineConfig, fraction: number): TankReading {
  const fractions = [0, 1 / 8, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1];
  const i = fractions.indexOf(fraction),
    left = fractions[Math.max(0, i - 1)],
    right = fractions[Math.min(fractions.length - 1, i + 1)];
  return {
    machineId: machine.id,
    flavorId: machine.flavorId,
    zoneId: 'legacy:' + fraction,
    liters: machine.liters * fraction,
    ounces: machine.liters * fraction * OUNCES_PER_LITER,
    uncertaintyOunces: ((right - left) * machine.liters * OUNCES_PER_LITER) / 4,
    marksVersion: 'legacy',
    capacityLiters: machine.liters,
    belowMinimum: false,
  };
}
