import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { materialSchema } from '@closure/shared-contracts';
import { materialIdFor } from '../ipc/toolHandlers/materialIngest';
import type { GlobalMaterialRoots } from '../runtime/piDurable/globalMaterialOwner';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An entry of any kind, including dangling links and incomplete sidecars, denies creation. */
export function assertNoGlobalMaterialJournal(roots: GlobalMaterialRoots): void {
  const directory = path.join(roots.registryStateRoot, 'native', 'global-materials');
  try {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || readdirSync(directory).length !== 0) {
      throw new Error('global-material-legacy-native-journal-present');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function registryWitness(file: string): string {
  for (let current = file; ; ) {
    const info = lstatSync(current, { bigint: true });
    if (info.isSymbolicLink()) throw new Error('global-material-legacy-registry-link');
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.ino <= 0n || info.birthtimeNs <= 0n)
    throw new Error('global-material-legacy-registry-identity');
  return `${realpathSync.native(file)}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function registrySidecars(file: string): (string | undefined)[] {
  return ['-wal', '-shm', '-journal'].map((suffix) => {
    try {
      return registryWitness(file + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  });
}
function assertSidecarsCurrent(file: string, before: (string | undefined)[]): void {
  const after = registrySidecars(file);
  // SQLite can create/remove ordinary sidecars during normal connection life.
  // A retained entry changing identity is observable replacement, not lifecycle.
  for (let i = 0; i < before.length; i++)
    if (before[i] !== undefined && after[i] !== undefined && before[i] !== after[i]) {
      throw new Error('global-material-legacy-registry-sidecar-replaced');
    }
}

/** Read the retained format directly. Never invoke getDb's migrations or tolerant row dropping. */
export function readGlobalMaterialLegacySnapshot(roots: GlobalMaterialRoots) {
  const file = path.join(roots.registryStateRoot, 'projects.db');
  const witness = registryWitness(file),
    sidecars = registrySidecars(file);
  const db = openManagedSqliteDatabase(file, { readonly: true, fileMustExist: true });
  try {
    const snapshot = db.transaction(() => {
      const columns = db.pragma('table_info(closure_material)') as { name: string }[];
      const names = new Set(columns.map((column) => column.name));
      for (const column of [
        'material_id',
        'scope',
        'project_id',
        'kind',
        'name',
        'source_path',
        'format',
        'provenance_json',
        'quality_json',
        'chapters_json',
        'chunk_spans_json',
        'content_hash',
        'char_count',
        'status',
      ]) {
        if (!names.has(column))
          throw new Error(`global-material-legacy-registry-column-missing:${column}`);
      }
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_native_owner_binding'",
          )
          .get() &&
        db.prepare('SELECT 1 FROM closure_pi_native_owner_binding LIMIT 1').get()
      )
        throw new Error('global-material-legacy-native-binding-reference');
      const all = db.prepare('SELECT * FROM closure_material ORDER BY material_id').all() as Record<
        string,
        unknown
      >[];
      const rows = all.filter((row) => {
        if (row.scope !== 'project' && row.scope !== 'global')
          throw new Error(
            `global-material-legacy-registry-ambiguous-scope:${String(row.material_id)}`,
          );
        return row.scope === 'global';
      });
      const identities = new Set<string>(),
        paths = new Set<string>();
      for (const row of rows) {
        if (row.native_publication_request_id != null)
          throw new Error(
            `global-material-legacy-native-publication-reference:${String(row.material_id)}`,
          );
        try {
          const json = (key: string): unknown => {
            if (typeof row[key] !== 'string') throw new Error(`${key} is not JSON text`);
            return JSON.parse(row[key]);
          };
          const material = materialSchema.parse({
            materialId: row.material_id,
            scope: row.scope,
            projectId: row.project_id,
            kind: row.kind,
            name: row.name,
            format: row.format,
            provenance: json('provenance_json'),
            quality: json('quality_json'),
            chapters: json('chapters_json'),
            chunkSpans: json('chunk_spans_json'),
            contentHash: row.content_hash,
            ...(row.source_byte_hash != null ? { sourceByteHash: row.source_byte_hash } : {}),
            status: row.status,
          });
          if (
            material.projectId !== null ||
            typeof row.source_path !== 'string' ||
            !row.source_path ||
            row.source_path !== material.provenance.sourcePath ||
            material.materialId !== materialIdFor('global', row.source_path)
          )
            throw new Error('material identity/path mismatch');
          const resolved = path.resolve(roots.materialsRoot, row.source_path);
          const relative = path.relative(roots.materialsRoot, resolved);
          if (
            !relative ||
            path.isAbsolute(row.source_path) ||
            path.win32.isAbsolute(row.source_path) ||
            /^[A-Za-z]:/.test(row.source_path) ||
            path.isAbsolute(relative) ||
            relative === '..' ||
            relative.startsWith(`..${path.sep}`)
          )
            throw new Error('material path escapes root');
          if (identities.has(material.materialId) || paths.has(resolved))
            throw new Error('ambiguous material identity/path');
          identities.add(material.materialId);
          paths.add(resolved);
        } catch (error) {
          throw new Error(
            `global-material-legacy-registry-row:${String(row.material_id)}:${message(error)}`,
            { cause: error },
          );
        }
      }
      return { columns, rows };
    })();
    assertSidecarsCurrent(file, sidecars);
    if (registryWitness(file) !== witness)
      throw new Error('global-material-legacy-registry-replaced');
    // Comparison of current displayed state, never an authorization or historical proof.
    const snapshotKey = createHash('sha256')
      .update(JSON.stringify({ roots, witness, ...snapshot }))
      .digest('hex');
    return { snapshotKey, materialCount: snapshot.rows.length };
  } finally {
    db.close();
  }
}

export function globalMaterialLegacyStatus(
  read: () => ReturnType<typeof readGlobalMaterialLegacySnapshot>,
) {
  try {
    return { state: 'initializable' as const, ...read() };
  } catch (error) {
    return { state: 'recovery-required' as const, message: message(error) };
  }
}
