import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import {
  IdentityMigrationRefusal,
  migrateWorkspaceIdentity,
} from '@closure/storage-engine/fs/identityMigration';
import {
  userWorkspaceIdentity,
  workspaceMigrationNeedsRecovery,
} from '@closure/storage-engine/fs/identityMigrationProof';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';

export interface WorkspaceStartupAdmission {
  readonly root: string;
  readonly kind: 'fresh' | 'existing';
}
function directory(parent: string, file: string): boolean {
  assertWithinProject(parent, file);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new IdentityMigrationRefusal(
        'unsafe-path',
        `Workspace is not an ordinary directory: ${file}`,
      );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function paths(parent: string): WorkspaceStartupAdmission {
  const root = path.join(parent, WORKSPACE_DIRECTORY_NAME),
    legacy = path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME);
  const present = directory(parent, root),
    old = directory(parent, legacy);
  if (present && old)
    throw new IdentityMigrationRefusal(
      'conflict',
      'Both workspace roots exist; preserve both for resolution',
    );
  return { root, kind: present || old ? 'existing' : 'fresh' };
}
/** Original single-instance exclusion, before business logger/registry/native
 * imports. Fresh creation remains owned by globalMaterialFirstRelease.
 */
export async function admitOrdinaryIdentityStartup(): Promise<WorkspaceStartupAdmission> {
  const parent = fs.realpathSync.native(homedir()),
    admitted = paths(parent);
  const identity = userWorkspaceIdentity(parent);
  if (!workspaceMigrationNeedsRecovery(parent, 'user', identity)) return admitted;
  const { ordinaryAppInstanceAcquired } = await import('./ordinaryGlobalMaterialStartup');
  if (!ordinaryAppInstanceAcquired)
    throw new IdentityMigrationRefusal('busy', 'identity-migration-secondary-instance');
  const { inspectUserWorkspace } = await import('../fs/identityMigrationOwner');
  await migrateWorkspaceIdentity({
    parent,
    domain: 'user',
    identity,
    withQuiescedWriters: async (operation) => {
      // Before business mount; probes additionally refuse retained WAL/leases.
      if (!ordinaryAppInstanceAcquired)
        throw new IdentityMigrationRefusal('busy', 'identity-migration-secondary-instance');
      const legacy = path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME);
      if (fs.existsSync(legacy)) inspectUserWorkspace(legacy, parent);
      else if (fs.existsSync(admitted.root)) inspectUserWorkspace(admitted.root, parent);
      return operation();
    },
    inspectRoot: async (root) => {
      inspectUserWorkspace(root, parent);
      return { supported: true, identity };
    },
  });
  return { root: admitted.root, kind: 'existing' };
}
/** Path/dual-root checks precede registration/backfill effects; no migration here. */
export function assertProjectWorkspacePathAdmission(
  projectPath: string,
): WorkspaceStartupAdmission {
  assertSafePath(projectPath);
  return paths(path.resolve(projectPath));
}
export async function admitRegisteredProjectIdentity(
  projectPath: string,
): Promise<WorkspaceStartupAdmission> {
  const initialAdmitted = assertProjectWorkspacePathAdmission(projectPath);
  const [
    { assertProjectRestoreAdmissionOpen, withProjectLock },
    { getProject },
    { readNativeChapterProjectDocumentWithSha },
    { projectDocumentSchema },
    { readStrictCachedProjectDocument },
  ] = await Promise.all([
    import('@closure/storage-engine/fs/projectWriteLock'),
    import('@closure/storage-engine/db/projectRepository'),
    import('../runtime/nativeChapterSourceReceipt'),
    import('@closure/shared-contracts'),
    import('../sync'),
  ]);
  // Fast path: already-initialized `.closure` workspace with no pending migration/recovery.
  if (
    initialAdmitted.kind === 'existing' &&
    fs.existsSync(initialAdmitted.root) &&
    !workspaceMigrationNeedsRecovery(projectPath, 'project')
  ) {
    let restoreAdmissionOpen = false;
    try {
      assertProjectRestoreAdmissionOpen(projectPath);
      restoreAdmissionOpen = true;
    } catch {
      restoreAdmissionOpen = false;
    }
    if (restoreAdmissionOpen) {
      const registration = getProject(path.resolve(projectPath));
      if (!registration || registration.deletedAt) {
        throw new IdentityMigrationRefusal(
          'foreign-identity',
          'Project is not currently registered',
        );
      }
      const strictCached = readStrictCachedProjectDocument(projectPath);
      if (strictCached) {
        if (strictCached.document.meta.project_id !== registration.projectId) {
          throw new IdentityMigrationRefusal(
            'foreign-identity',
            'Project document and registration identity differ',
          );
        }
        if (
          workspaceMigrationNeedsRecovery(
            projectPath,
            'project',
            `${strictCached.document.meta.id}:${registration.projectId}`,
          )
        ) {
          throw new IdentityMigrationRefusal(
            'incomplete',
            'identity-migration-state-changed-before-admission',
          );
        }
        return assertProjectWorkspacePathAdmission(projectPath);
      }
    }
  }
  const validateIdentity = () => {
    const registration = getProject(path.resolve(projectPath));
    if (!registration || registration.deletedAt)
      throw new IdentityMigrationRefusal('foreign-identity', 'Project is not currently registered');
    const strictCached = readStrictCachedProjectDocument(projectPath);
    if (strictCached) {
      if (strictCached.document.meta.project_id !== registration.projectId) {
        throw new IdentityMigrationRefusal(
          'foreign-identity',
          'Project document and registration identity differ',
        );
      }
      return { workId: strictCached.document.meta.id, registryId: registration.projectId };
    }
    const parsed = projectDocumentSchema.safeParse(
      readNativeChapterProjectDocumentWithSha(projectPath).doc,
    );
    if (!parsed.success)
      throw new IdentityMigrationRefusal(
        'unsupported-format',
        'Current project document schema required',
      );
    if (parsed.data.meta.project_id !== registration.projectId)
      throw new IdentityMigrationRefusal(
        'foreign-identity',
        'Project document and registration identity differ',
      );
    return { workId: parsed.data.meta.id, registryId: registration.projectId };
  };
  if (!workspaceMigrationNeedsRecovery(projectPath, 'project'))
    return withProjectLock(projectPath, () => {
      const work = validateIdentity();
      const admitted = assertProjectWorkspacePathAdmission(projectPath);
      if (
        workspaceMigrationNeedsRecovery(projectPath, 'project', `${work.workId}:${work.registryId}`)
      ) {
        throw new IdentityMigrationRefusal(
          'incomplete',
          'identity-migration-state-changed-before-admission',
        );
      }
      if (admitted.kind === 'fresh') fs.mkdirSync(admitted.root);
      return admitted;
    });
  const { inspectProjectWorkspace, withProjectMigrationOwners } = await import(
    '../fs/identityMigrationOwner'
  );
  return withProjectMigrationOwners(projectPath, async () => {
    const work = validateIdentity(),
      identity = `${work.workId}:${work.registryId}`;
    const legacy = path.join(projectPath, LEGACY_WORKSPACE_DIRECTORY_NAME),
      current = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
    if (fs.existsSync(legacy))
      inspectProjectWorkspace(legacy, projectPath, work.workId, work.registryId);
    else if (fs.existsSync(current))
      inspectProjectWorkspace(current, projectPath, work.workId, work.registryId);
    const result = await migrateWorkspaceIdentity({
      parent: projectPath,
      domain: 'project',
      identity,
      // Held by the actual FIFO + original persistence/native close owners.
      withQuiescedWriters: (operation) => operation(),
      inspectRoot: async (root) => {
        validateIdentity();
        inspectProjectWorkspace(root, projectPath, work.workId, work.registryId);
        return { supported: true, identity };
      },
    });
    return { root: result.root, kind: 'existing' };
  });
}
