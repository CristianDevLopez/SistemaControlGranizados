import { useApp } from '../lib/store.tsx';
import { machines, machineFractions, openBagFractions } from '../domain/v5-inventory.ts';
import { tankZones } from '../domain/tank-levels.ts';
export const legacyLevelLabels = ['Vacío', 'Casi vacío', '¼', '⅓', '½', 'Más de la mitad'];
export const bagRemainderLabels = [
  'Sin resto',
  'Un poco (⅛)',
  'Un tercio',
  'La mitad',
  'Tres cuartos',
  'Casi toda (⅞)',
];
export function morningReadingsFromForm(data: FormData) {
  const machineLevels: Record<string, string> = {},
    machineZones: Record<string, string> = {},
    openBagLevels: Record<string, string> = {};
  for (const [key, value] of data.entries()) {
    if (key.startsWith('morningLevel:')) machineLevels[key.slice(13)] = String(value);
    if (key.startsWith('morningZone:')) machineZones[key.slice(12)] = String(value);
    if (key.startsWith('morningBag:')) openBagLevels[key.slice(11)] = String(value);
  }
  return { machineLevels, machineZones, openBagLevels };
}
export function MorningReadings() {
  const { state } = useApp().data!;
  if (state.settings[0].v5?.morningReadingsEnabled === false) return null;
  return (
    <fieldset>
      <legend>Lectura de la mañana</legend>
      <p>
        Lee el tanque antes de encender la máquina. Solo es una medición y puedes omitirla si no logras
        leerlo.
      </p>
      {machines(state).map((m) => {
        const zones = tankZones(m);
        return (
          <label className="field" key={m.id}>
            Nivel · {m.name}
            <select name={(zones.length ? 'morningZone:' : 'morningLevel:') + m.id} defaultValue="">
              <option value="">Sin lectura</option>
              {(zones.length
                ? zones
                : machineFractions.map((f, i) => ({ value: String(f), label: legacyLevelLabels[i] }))
              ).map((z) => (
                <option key={z.value} value={z.value}>
                  {z.label}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      {state.flavors
        .filter((f) => f.active)
        .map((f) => (
          <label className="field" key={f.id}>
            Bolsa abierta con resto · {f.name}
            <select name={'morningBag:' + f.id} defaultValue="">
              <option value="">Sin lectura</option>
              {openBagFractions.map((n, i) => (
                <option key={n} value={n}>
                  {bagRemainderLabels[i]}
                </option>
              ))}
            </select>
          </label>
        ))}
    </fieldset>
  );
}
