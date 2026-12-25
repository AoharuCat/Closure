import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  globalMaterialOwnerDbPath,
  type GlobalMaterialRoots,
} from '../../main/runtime/piDurable/globalMaterialOwner';

/** Owned representative input only. Caller supplies exclusively owned, new roots.
 * Creates supported schemas, never an owner, binding, authority or receipt. */
export async function initializeSupportedPreBindingNativeJournal(
  roots: GlobalMaterialRoots,
): Promise<string> {
  const file = globalMaterialOwnerDbPath(roots);
  mkdirSync(path.dirname(file), { recursive: true });
  closeSync(openSync(file, 'wx'));
  mkdirSync(roots.materialsRoot);
  const adapter = BetterSqliteAdapter.open(file);
  try {
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1));
    await SqliteStorage.open(adapter);
  } finally {
    await adapter.close();
  }
  return file;
}
