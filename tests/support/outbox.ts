import type { Page } from '@playwright/test';
import type { OutboxEntry } from '../../src/lib/db.ts';

export async function seedOutbox(page: Page, entries: OutboxEntry[]) {
  await page.evaluate(async (entries) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('dexter-v1');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(['outbox', 'meta'], 'readwrite');
        for (const entry of entries) tx.objectStore('outbox').add(entry);
        tx.objectStore('meta').put({ key: 'sequence', value: entries[entries.length - 1].sequence });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      database.close();
    }
  }, entries);
}
export function pending(command: OutboxEntry['command']): OutboxEntry {
  return {
    id: command.id,
    actorId: command.actorId,
    branchId: command.branchId,
    sequence: command.sequence,
    command,
    optimistic: false,
    status: 'pending',
  };
}
