import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { getLoadablePath } from '@photostructure/sqlite-vec';
import { CURRENT_SQLITE_SCHEMA_VERSION } from '@earendil-works/pi-durable/storage/sqlite';
import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { IdentityMigrationRefusal } from '@closure/storage-engine/fs/identityMigration';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { nativeGlobalMaterialBindingSchema } from '@closure/shared-contracts';

function refuse(code: 'busy' | 'foreign-identity' | 'unsupported-format', reason: string): never {
  throw new IdentityMigrationRefusal(code, reason);
}
function inspectDatabase<T>(
  root: string,
  relative: string,
  inspect: (db: Database.Database) => T,
): T {
  try {
    const file = path.join(root, relative);
    assertWithinProject(root, file);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
      refuse('unsupported-format', 'identity-migration-database-not-ordinary');
    // Only physically closed stores are supported. Do not checkpoint a live or
    // crashed writer on its behalf or let a probe mutate historical fact bytes.
    for (const suffix of ['-wal', '-journal'])
      if (fs.existsSync(file + suffix) && fs.lstatSync(file + suffix).size > 0)
        refuse('busy', 'identity-migration-database-not-closed');
    const db = openManagedSqliteDatabase(path.toNamespacedPath(file), {
      readonly: true,
      fileMustExist: true,
      queryOnly: true,
    });
    try {
      if (
        relative === 'data/projects.db' &&
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE name IN ('entry_vec','closure_craft_vec') AND lower(sql) LIKE '%using vec0%' LIMIT 1",
          )
          .get()
      ) {
        // Same admitted extension/package resolver as sqliteVecLoader, on this
        // inspection connection only. Do not mutate its shared live-DB cache or
        // import the business logger before private startup admission.
        db.loadExtension(getLoadablePath());
        db.prepare('SELECT vec_version()').get();
      }
      if (db.pragma('quick_check', { simple: true }) !== 'ok')
        refuse('unsupported-format', 'identity-migration-database-integrity');
      return inspect(db);
    } finally {
      db.close();
    }
  } catch (cause) {
    if (cause instanceof IdentityMigrationRefusal) throw cause;
    throw new IdentityMigrationRefusal(
      'unsupported-format',
      `identity-migration-database-inspection-failed:${relative}`,
      { cause },
    );
  }
}
function nativeFormat(db: Database.Database): void {
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((row) => row.name),
  );
  for (const name of [
    'durable_schema',
    'conversations',
    'entries',
    'tasks',
    'submissions',
    'closure_pi_host_schema',
    'closure_pi_owner',
    'closure_pi_authority',
    'closure_pi_session_map',
    'closure_pi_workbench_checkpoints',
  ]) {
    if (!tables.has(name))
      refuse('unsupported-format', `identity-migration-native-table-missing:${name}`);
  }
  const version = db
    .prepare('SELECT version FROM closure_pi_host_schema WHERE singleton=1')
    .get() as { version: number } | undefined;
  if (version?.version !== CLOSURE_PI_HOST_SCHEMA_VERSION)
    refuse('unsupported-format', 'identity-migration-native-format-not-current');
  const durable = db.prepare('SELECT version FROM durable_schema WHERE singleton=1').get() as
    | { version: number }
    | undefined;
  if (durable?.version !== CURRENT_SQLITE_SCHEMA_VERSION)
    refuse('unsupported-format', 'identity-migration-upstream-format-not-current');
  const lease = db
    .prepare('SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1')
    .get() as { lease_expires_at_ms: number } | undefined;
  if (!lease || lease.lease_expires_at_ms !== 0)
    refuse('busy', 'identity-migration-native-owner-not-closed');
  if (
    db
      .prepare(
        "SELECT 1 FROM tasks WHERE json_extract(record,'$.state.status')<>'terminal' LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT 1 FROM submissions WHERE json_extract(record,'$.status') IN ('queued','placed') LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT 1 FROM closure_pi_attempts WHERE status IN ('admitted','dispatching','unknown') LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT 1 FROM closure_pi_occurrences WHERE status IN ('prepared','dispatching','unknown') LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT 1 FROM closure_pi_workbench_checkpoints WHERE json_extract(record_json,'$.kind')='git-restore' AND json_extract(record_json,'$.terminal')=0 LIMIT 1",
      )
      .get()
  )
    refuse('busy', 'identity-migration-native-work-unsettled');
}

export function inspectProjectWorkspace(
  root: string,
  projectPath: string,
  workId: string,
  registryId: string,
): void {
  // Historical MR-1 stores require a different, ungranted architecture importer.
  if (fs.existsSync(path.join(root, 'runtime', 'runs.sqlite')))
    refuse('unsupported-format', 'identity-migration-legacy-runtime-unreleased');
  if (fs.existsSync(path.join(root, 'sessions', 'index.db')))
    inspectDatabase(root, 'sessions/index.db', () => {});
  if (!fs.existsSync(path.join(root, 'runtime', 'pi-durable.sqlite'))) return;
  inspectDatabase(root, 'runtime/pi-durable.sqlite', (db) => {
    nativeFormat(db);
    if (db.prepare('SELECT 1 FROM closure_pi_native_owner_binding WHERE singleton=1').get())
      refuse('foreign-identity', 'identity-migration-global-store-in-project');
    const foreign =
      db
        .prepare('SELECT 1 FROM closure_pi_session_map WHERE project_path<>? LIMIT 1')
        .get(projectPath) ||
      db
        .prepare(
          'SELECT 1 FROM closure_pi_authority WHERE project_path IS NOT NULL AND project_path<>? LIMIT 1',
        )
        .get(projectPath);
    if (foreign) refuse('foreign-identity', 'identity-migration-native-project-mismatch');
    for (const row of db
      .prepare(
        'SELECT owner_scope_json FROM closure_pi_authority WHERE owner_scope_json IS NOT NULL',
      )
      .all() as { owner_scope_json: string }[]) {
      const scope = JSON.parse(row.owner_scope_json);
      if (
        scope.kind !== 'project' ||
        scope.projectPath !== projectPath ||
        scope.workId !== workId ||
        scope.registryId !== registryId
      )
        refuse('foreign-identity', 'identity-migration-native-work-mismatch');
    }
  });
}

/** Cold startup: original single-instance exclusion precedes all business imports.
 * Registry and native probes open existing files only, close their own handles,
 * and never acquire a native owner or replay a task.
 */
export function inspectUserWorkspace(root: string, namespaceParent?: string): void {
  inspectDatabase(root, 'data/projects.db', (db) => {
    const names = new Set(
      (db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]).map(
        (row) => row.name,
      ),
    );
    for (const name of ['project_id', 'local_fingerprint', 'deleted_at'])
      if (!names.has(name))
        refuse('unsupported-format', 'identity-migration-registry-format-not-current');
  });
  if (fs.existsSync(path.join(root, 'data/native/global-materials/pi-durable.sqlite')))
    inspectDatabase(root, 'data/native/global-materials/pi-durable.sqlite', (db) => {
      nativeFormat(db);
      const binding = db
        .prepare('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1')
        .get() as Record<string, unknown> | undefined;
      if (
        !binding ||
        binding.owner_kind !== 'global-materials' ||
        !binding.store_id ||
        !binding.library_id ||
        Number(binding.library_generation) < 1 ||
        Number(binding.root_binding_revision) < 1
      )
        refuse('unsupported-format', 'identity-migration-global-binding-missing');
      nativeGlobalMaterialBindingSchema.parse({
        version: 1,
        scope: {
          kind: binding.owner_kind,
          storeId: binding.store_id,
          libraryId: binding.library_id,
          libraryGeneration: binding.library_generation,
          rootBindingRevision: binding.root_binding_revision,
        },
        canonicalRegistryStateRoot: binding.canonical_registry_state_root,
        canonicalMaterialsRoot: binding.canonical_materials_root,
        rootWitness: JSON.parse(String(binding.root_witness_json)),
        registryRootWitness: JSON.parse(String(binding.registry_root_witness_json)),
        journalWitness: JSON.parse(String(binding.journal_witness_json)),
      });
      // Backups are copies; A1 compares their complete bytes. The renamed original
      // alone must retain the binding's three immutable physical witnesses.
      if (namespaceParent && path.basename(root) !== 'backup') {
        if (binding.canonical_registry_state_root !== path.join(namespaceParent, '.orison', 'data'))
          refuse('foreign-identity', 'identity-migration-global-registry-mismatch');
        const resources = [
          [path.join(root, 'data'), binding.registry_root_witness_json],
          [
            path.join(root, 'data/native/global-materials/pi-durable.sqlite'),
            binding.journal_witness_json,
          ],
          [
            binding.canonical_materials_root === path.join(namespaceParent, '.orison', 'materials')
              ? path.join(root, 'materials')
              : String(binding.canonical_materials_root),
            binding.root_witness_json,
          ],
        ];
        for (const [file, raw] of resources) {
          const stat = fs.lstatSync(String(file), { bigint: true }),
            witness = JSON.parse(String(raw));
          if (
            stat.isSymbolicLink() ||
            witness.device !== String(stat.dev) ||
            witness.inode !== String(stat.ino) ||
            witness.birthtimeNs !== String(stat.birthtimeNs)
          )
            refuse('foreign-identity', 'identity-migration-global-physical-mismatch');
        }
      }
    });
}

export async function withProjectMigrationOwners<T>(
  projectPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const [
    { withProjectIdentityMaintenance },
    { sealProjectPersistence },
    { closeDialogueHostForIdentityMigration },
    { assertIdentityMigrationProjectUnwatched },
  ] = await Promise.all([
    import('@closure/storage-engine/fs/projectWriteLock'),
    import('@closure/desktop-agent'),
    import('../runtime/piDurable/dialogueHostRegistry'),
    import('../ipc/projectIpc'),
  ]);
  return withProjectIdentityMaintenance(projectPath, async () => {
    assertIdentityMigrationProjectUnwatched(projectPath);
    const persistence = sealProjectPersistence(projectPath);
    try {
      await persistence.drain();
      await closeDialogueHostForIdentityMigration(projectPath);
      persistence.assertSealed();
      return await operation();
    } finally {
      persistence.release();
    }
  });
}
