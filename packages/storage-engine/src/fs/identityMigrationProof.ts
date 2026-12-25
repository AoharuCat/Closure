import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  type WorkspaceDomain,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { IdentityMigrationRefusal } from './identityMigration';

// This reads A1's existing completed record. It neither issues authority nor
// adds a second relocation record. Original owner physical witnesses still apply.
const recordSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.uuid(),
  domain: z.enum(['project', 'user']),
  identity: z.string().min(1),
  parent: z.string(),
  createdAt: z.iso.datetime(),
  phase: z.literal('complete'),
  entries: z.array(
    z.strictObject({
      relative: z.string(),
      kind: z.enum(['file', 'directory']),
      bytes: z.number().int().nonnegative(),
      sha256: z.string(),
    }),
  ),
});
const recoveryRecordSchema = recordSchema.extend({
  phase: z.enum(['backed-up', 'staged', 'published', 'complete']),
});
export const userWorkspaceIdentity = (parent: string): string =>
  `user:${path.normalize(fs.realpathSync.native(parent))}`;

/** Bounded A1 metadata only. Completed roots belong to ordinary lifecycle and
 * recovery, not to the legacy migration quiescence/format probes. */
export function workspaceMigrationNeedsRecovery(
  parent: string,
  domain: WorkspaceDomain,
  identity?: string,
): boolean {
  const journal = path.join(parent, '.closure-identity-migration.json');
  let info: fs.Stats;
  try {
    info = fs.lstatSync(journal);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
      return fs.existsSync(path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME));
    throw new IdentityMigrationRefusal('unsupported-format', 'identity-migration-proof-invalid', {
      cause,
    });
  }
  let record: z.infer<typeof recoveryRecordSchema>;
  try {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 16 * 1024 * 1024)
      throw new Error('identity-migration-proof-file-invalid');
    record = recoveryRecordSchema.parse(JSON.parse(fs.readFileSync(journal, 'utf8')));
  } catch (cause) {
    throw new IdentityMigrationRefusal('unsupported-format', 'identity-migration-proof-invalid', {
      cause,
    });
  }
  if (
    record.parent !== path.normalize(fs.realpathSync.native(parent)) ||
    record.domain !== domain ||
    (identity !== undefined && record.identity !== identity)
  )
    throw new IdentityMigrationRefusal(
      'foreign-identity',
      'identity-migration-proof-identity-mismatch',
    );
  if (record.phase !== 'complete') return true;
  try {
    completedWorkspaceMigration(parent, domain, identity);
  } catch (cause) {
    throw new IdentityMigrationRefusal('unsupported-format', 'identity-migration-proof-invalid', {
      cause,
    });
  }
  return false;
}

export function completedWorkspaceMigration(
  parent: string,
  domain: WorkspaceDomain,
  identity?: string,
) {
  parent = path.normalize(fs.realpathSync.native(parent));
  const journal = path.join(parent, '.closure-identity-migration.json');
  const stat = fs.lstatSync(journal);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)
    throw new Error('identity-migration-proof-file-invalid');
  const record = recordSchema.parse(JSON.parse(fs.readFileSync(journal, 'utf8')));
  if (
    record.parent !== parent ||
    record.domain !== domain ||
    (identity !== undefined && record.identity !== identity)
  )
    throw new Error('identity-migration-proof-identity-mismatch');
  const oldRoot = path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME),
    root = path.join(parent, WORKSPACE_DIRECTORY_NAME);
  if (
    fs.existsSync(oldRoot) ||
    !fs.lstatSync(root).isDirectory() ||
    fs.lstatSync(root).isSymbolicLink()
  )
    throw new Error('identity-migration-proof-root-conflict');
  const backup = path.join(
    parent,
    `.closure-migration-${record.createdAt.replaceAll(':', '-')}-${record.operationId}`,
    'backup',
  );
  assertWithinProject(parent, backup);
  return {
    record,
    root,
    oldRoot,
    backup,
    assertOriginalFile(relative: string) {
      const original = record.entries.find(
        (entry) =>
          path.normalize(entry.relative) === path.normalize(relative) && entry.kind === 'file',
      );
      if (!original) throw new Error('identity-migration-proof-original-missing');
      const file = path.join(backup, relative);
      assertWithinProject(backup, file);
      const info = fs.lstatSync(file);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.nlink !== 1 ||
        info.size !== original.bytes ||
        createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== original.sha256
      )
        throw new Error('identity-migration-proof-backup-changed');
    },
  };
}

/** Qualified locators only; callers retain their immutable expected fingerprints,
 * hashes, cancellation and authority checks. An unrelocatable operation refuses.
 */
export function migratedProjectOperand(file: string, project: string): string {
  const oldRoot = path.join(project, LEGACY_WORKSPACE_DIRECTORY_NAME);
  const relative = path.relative(oldRoot, file);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    fs.existsSync(file) ||
    !fs.existsSync(path.join(project, '.closure-identity-migration.json'))
  )
    return file;
  const proof = completedWorkspaceMigration(project, 'project');
  proof.assertOriginalFile(relative.split(path.sep).join('/'));
  const relocated = path.join(proof.root, relative);
  assertWithinProject(project, relocated);
  return relocated;
}
