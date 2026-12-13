import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { captureGlobalMaterialStartup } from '../../../main/bootstrap/globalMaterialFirstRelease';

const [role, root] = process.argv.slice(2);
if (!['creator', 'initializer'].includes(role) || !root || !path.isAbsolute(root))
  throw new Error('owned process fixture input required');
const namespace = path.join(root, 'home', '.closure');
const registry = path.join(namespace, 'data'),
  userData = path.join(root, 'app-user-data');
const release = path.join(root, 'allow-creator-after-real-initializer');
const actualMkdir = fs.mkdirSync;
fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
  const result = actualMkdir(...args);
  if (role === 'creator' && path.resolve(String(args[0])) === namespace) {
    process.send?.({ kind: 'namespace-created', pid: process.pid });
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(release)) {
      if (Date.now() >= deadline) throw new Error('controlled-creator-release-not-observed');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  return result;
}) as typeof fs.mkdirSync;
syncBuiltinESMExports();

process.once('message', async (message) => {
  let closeRegistry: (() => void) | undefined;
  try {
    if (message !== 'go') throw new Error('unexpected process fixture control');
    if (role === 'initializer') {
      const { getDb, closeDb } = await import('../../../main/db');
      closeRegistry = closeDb;
      getDb();
      closeDb();
      process.send?.({ kind: 'ordinary-registry-created', pid: process.pid });
      try {
        await captureGlobalMaterialStartup(registry, userData).openOwner();
        throw new Error('observer-must-not-enroll');
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('expected-journal-missing'))
          throw error;
        process.send?.({ kind: 'observer-refused', reason: error.message, pid: process.pid });
      }
    } else {
      const startup = captureGlobalMaterialStartup(registry, userData);
      const { getDb, closeDb } = await import('../../../main/db');
      closeRegistry = closeDb;
      getDb();
      const owner = await startup.openOwner();
      try {
        process.send?.({ kind: 'creator-enrolled', binding: owner.binding, pid: process.pid });
      } finally {
        await owner.closeForMaintenance();
      }
    }
  } catch (error) {
    process.send?.({
      kind: 'failed',
      error: error instanceof Error ? error.stack : String(error),
      pid: process.pid,
    });
    process.exitCode = 1;
  } finally {
    closeRegistry?.();
    process.disconnect?.();
  }
});
process.send?.({ kind: 'ready', role, pid: process.pid });
