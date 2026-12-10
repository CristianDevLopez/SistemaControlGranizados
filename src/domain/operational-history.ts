import type { State } from './types.ts';
/** Preserve every audit dependency used by local reduction, rather than truncating by date. */
export function operationalHistory(
  state: State,
  pendingIds: string[] = [],
  pendingVersions: number[] = [],
): State {
  const needed = new Set([
    ...pendingIds,
    ...state.stock.map((row) => row.eventId),
    ...state.payments.map((row) => row.eventId),
    ...state.deliveries.map((row) => row.eventId),
  ]);
  const latest = new Map<string, State['audit'][number]>();
  for (const row of state.audit) {
    if (row.eventId === row.id) continue;
    const old = latest.get(row.deviceId);
    if (!old || Date.parse(row.at) > Date.parse(old.at)) latest.set(row.deviceId, row);
  }
  const latestIds = new Set([...latest.values()].map((row) => row.id));
  const versions = new Set([state.settings[0].version, ...pendingVersions]);
  return {
    ...state,
    audit: state.audit.filter(
      (row) =>
        needed.has(row.eventId) ||
        latestIds.has(row.id) ||
        !!row.inventoryAdjustment ||
        !!row.receiptReview ||
        !!row.purchaseDownloads,
    ),
    parameters: state.parameters.filter((row) => row.kind === 'catalog' && versions.has(row.version)),
  };
}
