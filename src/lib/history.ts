import type { State } from '../domain/types.ts';
import { api } from './api.ts';

export interface HistoryPage {
  audit: State['audit'];
  parameters: State['parameters'];
  nextBefore?: number;
}

export function loadHistory(before?: number, limit = 100) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) params.set('before', String(before));
  return api<HistoryPage>('history?' + params.toString());
}
