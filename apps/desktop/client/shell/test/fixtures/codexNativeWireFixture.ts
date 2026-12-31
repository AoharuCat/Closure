import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CodexCommand } from '@closure/pi-runtime-host/runtime/cliBridge/codex/process';

/** An owned scripted stdio peer, never the user's installed Codex. Native
 * authority/storage and production adapter/profile/turn code remain real. */
export function createCodexNativeWireCommand(root: string, origin: string): CodexCommand {
  const target = new URL(origin);
  if (
    target.protocol !== 'http:' ||
    target.hostname !== '127.0.0.1' ||
    !target.port ||
    target.username ||
    target.password ||
    target.pathname !== '/' ||
    target.search ||
    target.hash
  )
    throw new Error('Owned wire origin required');
  writeFileSync(
    path.join(root, '.closure-owned-codex-wire'),
    'Controlled native integration; not installed provider qualification',
    { flag: 'wx' },
  );
  const executable = path.join(root, 'codex-native-wire.mjs');
  copyFileSync(path.resolve('test/fixtures/codexNativeWireServer.mjs'), executable);
  copyFileSync(
    path.resolve('test/fixtures/codexContractSchemas.json'),
    path.join(root, 'codexContractSchemas.json'),
  );
  return {
    executable,
    command: process.execPath,
    prefix: [executable, '--closure-owned-origin', origin],
  };
}
