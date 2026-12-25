import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { requireCurrentMainFrame } from '../ipc/nativeMainFrame';
import {
  canonicalDirectory,
  noLinks,
  physicalWitness,
} from '../runtime/piDurable/globalMaterialRelocation';
import {
  assertGlobalMaterialJournalQuiescentForRecovery,
  globalMaterialOwnerDbPath,
  type GlobalMaterialOwnerRuntime,
  type GlobalMaterialRoots,
} from '../runtime/piDurable/globalMaterialOwner';

export type GlobalMaterialRecoveryNative = Pick<
  typeof import('../runtime/piDurable/globalMaterialOwner'),
  | 'captureGlobalMaterialAuthorInitializationQualification'
  | 'initializeGlobalMaterialOwnerForAuthor'
  | 'openGlobalMaterialOwner'
  | 'readGlobalMaterialOwnerBinding'
>;

export interface RecoverGlobalMaterialLibraryInput {
  readonly event: IpcMainInvokeEvent;
  readonly roots: GlobalMaterialRoots;
  readonly userDataRoot: string;
  readonly hintPath: string;
  readonly native: GlobalMaterialRecoveryNative;
  readonly assertAuthorCurrent: () => void;
  readonly persistExpectation: (preserveExisting: boolean) => string;
  readonly assertHintWitness: (expected: string) => void;
  readonly now?: () => number;
}

export interface RecoverGlobalMaterialLibraryResult {
  readonly owner: GlobalMaterialOwnerRuntime;
  readonly hintWitness: string;
  readonly mode: 'backup-reinitialize' | 'rebind-witnesses';
  readonly backupDir: string;
}

const hasTable = (db: Database.Database, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
function withReadonlyDb<T>(file: string, code: string, fn: (db: Database.Database) => T): T {
  let db: Database.Database | undefined;
  try {
    db = openManagedSqliteDatabase(file, { readonly: true, fileMustExist: true });
    return fn(db);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('global-material-')) throw error;
    throw new Error(code, { cause: error });
  } finally {
    db?.close();
  }
}
function assertProjectsRegistrySafe(registryStateRoot: string): void {
  const file = path.join(registryStateRoot, 'projects.db');
  if (!existsSync(file)) return;
  physicalWitness(file, false);
  withReadonlyDb(file, 'global-material-recovery-registry-corrupt', (db) => {
    if (
      hasTable(db, 'closure_pi_native_owner_binding') &&
      db.prepare('SELECT 1 FROM closure_pi_native_owner_binding LIMIT 1').get() !== undefined
    )
      throw new Error('global-material-recovery-legacy-binding-reference');
    const cols = hasTable(db, 'closure_material')
      ? (db.pragma('table_info(closure_material)') as { name: string }[])
      : [];
    const sql =
      "SELECT count(*) AS count FROM closure_material WHERE scope='global' AND native_publication_request_id IS NOT NULL";
    if (
      cols.some((c) => c.name === 'native_publication_request_id') &&
      Number((db.prepare(sql).get() as { count: number }).count) > 0
    )
      throw new Error('global-material-recovery-unfinished-publication-receipt');
  });
}
function classifyJournal(dbPath: string): 'missing-or-inert' | 'rebindable-bound' {
  if (!existsSync(dbPath)) return 'missing-or-inert';
  const stat = lstatSync(dbPath);
  if (stat.isSymbolicLink()) throw new Error('global-material-recovery-link-refused');
  if (!stat.isFile()) throw new Error('global-material-recovery-journal-not-file');
  if (stat.size === 0) return 'missing-or-inert';
  return withReadonlyDb(dbPath, 'global-material-recovery-journal-corrupt', (db) =>
    assertGlobalMaterialJournalQuiescentForRecovery(db) === 'rebindable-bound'
      ? 'rebindable-bound'
      : 'missing-or-inert',
  );
}
function moveToBackup(src: string, dst: string): void {
  try {
    renameSync(src, dst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(src, dst);
    if (!readFileSync(src).equals(readFileSync(dst)))
      throw new Error('global-material-recovery-backup-copy-mismatch');
    unlinkSync(src);
  }
}
async function verifyRecoveredOwner(
  owner: GlobalMaterialOwnerRuntime,
  check: () => void,
): Promise<GlobalMaterialOwnerRuntime> {
  try {
    check();
    owner.captureReadWitness().assertCurrent();
    return owner;
  } catch (error) {
    await owner.closeForMaintenance().catch(() => undefined);
    throw error;
  }
}

export async function recoverGlobalMaterialLibrary(
  input: RecoverGlobalMaterialLibraryInput,
): Promise<RecoverGlobalMaterialLibraryResult> {
  const { event, roots, userDataRoot, hintPath, native, assertAuthorCurrent } = input;
  const now = input.now ?? Date.now;
  requireCurrentMainFrame(event);
  assertAuthorCurrent();
  for (const p of [roots.registryStateRoot, roots.materialsRoot, userDataRoot, hintPath])
    noLinks(p);
  const dbPath = globalMaterialOwnerDbPath(roots),
    nativeDir = path.dirname(dbPath);
  if (existsSync(nativeDir) && lstatSync(nativeDir).isSymbolicLink())
    throw new Error('global-material-recovery-link-refused');
  assertProjectsRegistrySafe(roots.registryStateRoot);
  const kind = classifyJournal(dbPath);
  const hasMatDir = existsSync(roots.materialsRoot) && lstatSync(roots.materialsRoot).isDirectory();
  if (kind === 'rebindable-bound' && !hasMatDir)
    throw new Error('global-material-recovery-materials-missing');
  const backupName = `global-materials-recovery-backup-${now()}-${randomUUID().slice(0, 8)}`;
  const backupDir = path.join(roots.registryStateRoot, 'native', backupName);
  noLinks(backupDir);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  if (kind === 'rebindable-bound') {
    for (const s of ['', '-wal', '-shm'])
      if (existsSync(`${dbPath}${s}`))
        copyFileSync(`${dbPath}${s}`, path.join(backupDir, `pi-durable.sqlite${s}`));
    assertAuthorCurrent();
    const args = [
      canonicalDirectory(roots.registryStateRoot),
      canonicalDirectory(roots.materialsRoot),
      JSON.stringify(physicalWitness(roots.materialsRoot, true)),
      JSON.stringify(physicalWitness(roots.registryStateRoot, true)),
      JSON.stringify(physicalWitness(dbPath, false)),
      now(),
    ];
    const db = openManagedSqliteDatabase(dbPath);
    try {
      db.transaction(() => {
        if (assertGlobalMaterialJournalQuiescentForRecovery(db) !== 'rebindable-bound')
          throw new Error('global-material-binding-missing');
        db.prepare(
          'UPDATE closure_pi_native_owner_binding SET canonical_registry_state_root=?,canonical_materials_root=?,root_witness_json=?,registry_root_witness_json=?,journal_witness_json=?,updated_at_ms=? WHERE singleton=1',
        ).run(...args);
      })();
    } finally {
      db.close();
    }
    assertAuthorCurrent();
    const hintWitness = input.persistExpectation(true);
    const owner = await native.openGlobalMaterialOwner(
      native.readGlobalMaterialOwnerBinding(roots),
      { roots },
    );
    await verifyRecoveredOwner(owner, () => {
      assertAuthorCurrent();
      input.assertHintWitness(hintWitness);
    });
    return { owner, hintWitness, mode: 'rebind-witnesses', backupDir };
  }
  const entries = existsSync(nativeDir) ? readdirSync(nativeDir) : [];
  if (entries.length > 0) {
    const archived = path.join(backupDir, 'global-materials');
    mkdirSync(archived, { recursive: true, mode: 0o700 });
    for (const entry of entries)
      renameSync(path.join(nativeDir, entry), path.join(archived, entry));
  }
  if (existsSync(hintPath)) moveToBackup(hintPath, path.join(backupDir, path.basename(hintPath)));
  if (!existsSync(roots.materialsRoot))
    mkdirSync(roots.materialsRoot, { recursive: true, mode: 0o700 });
  assertAuthorCurrent();
  const state: { hintWitness: string | undefined } = { hintWitness: undefined };
  const assertCurrent = () => {
    assertAuthorCurrent();
    if (state.hintWitness !== undefined) input.assertHintWitness(state.hintWitness);
  };
  const q = native.captureGlobalMaterialAuthorInitializationQualification(event, {
    roots,
    assertInitialBindingCurrent: assertCurrent,
  });
  state.hintWitness = input.persistExpectation(false);
  const owner = await native.initializeGlobalMaterialOwnerForAuthor(q, {
    roots,
    assertInitialBindingCurrent: assertCurrent,
  });
  await verifyRecoveredOwner(owner, assertCurrent);
  return { owner, hintWitness: state.hintWitness, mode: 'backup-reinitialize', backupDir };
}
