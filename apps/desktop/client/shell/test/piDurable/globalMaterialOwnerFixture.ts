import { mkdtempSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import {
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialBootstrapQualification,
  type GlobalMaterialRoots,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

/** Retained fixtures when NATIVE_OWNER_FOUNDATION_TEST_ROOT is bound; otherwise uses isolated os.tmpdir(). */
export function fixture() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent = configured && path.isAbsolute(configured) ? configured : os.tmpdir();
  const home = mkdtempSync(path.join(parent, 'global-owner-'));
  const dataDir = resolveClosureDataDir({ homedir: home });
  const roots: GlobalMaterialRoots = {
    registryStateRoot: path.join(dataDir, 'data'),
    materialsRoot: path.join(dataDir, 'materials'),
  };
  mkdirSync(roots.registryStateRoot, { recursive: true });
  return { home, roots };
}
export async function boot(roots: GlobalMaterialRoots) {
  const qualification = captureGlobalMaterialBootstrapQualification(
    {
      kind: 'first-native-owner-release',
      releaseId: 'owned-test-first-deployment',
      assertNoPriorNativeOwner() {
        /* This fixture was allocated exclusively above. */
      },
    },
    { roots },
  );
  return bootstrapGlobalMaterialOwner(qualification, { roots });
}
export function mainFrame() {
  let destroyed = false;
  const frame = {};
  const sender = { id: 71, mainFrame: frame, isDestroyed: () => destroyed };
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return {
    event,
    destroy: () => {
      destroyed = true;
    },
  };
}
export function readDb<T>(file: string, read: (db: Database.Database) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
export function mutateDb(file: string, mutate: (db: Database.Database) => void): void {
  const db = new Database(file, { fileMustExist: true });
  try {
    mutate(db);
  } finally {
    db.close();
  }
}
export function unknownOccurrence(file: string): void {
  mutateDb(file, (db) =>
    db
      .prepare(`INSERT INTO closure_pi_occurrences
    (occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,claim_json)
    VALUES('parser-upload-unknown','fixture-parser','fixture-native-occurrence','source-owner','exact-params','fixture-v1','unknown',1,?)`)
      .run(JSON.stringify({ remoteId: 'retained-remote-id', effect: 'unknown' })),
  );
}
