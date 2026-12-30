import { promises as fsPromises, type Stats } from 'node:fs';
import path from 'node:path';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import {
  archiveProject,
  getProject,
  type ProjectRecord,
} from '@closure/storage-engine/db/projectRepository';
import { IdentityMigrationRefusal } from '@closure/storage-engine/fs/identityMigration';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';

const FRESH_DIR_ALLOWED_NAMES = new Set([
  '.git',
  '.gitignore',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);
const COVER_FILE_PATTERN = /^cover\.[^.]+$/i;

function isFreshDirectoryAllowedEntry(name: string): boolean {
  return FRESH_DIR_ALLOWED_NAMES.has(name.toLowerCase()) || COVER_FILE_PATTERN.test(name);
}

function hasEntry(targetPath: string): Promise<boolean> {
  return fsPromises.lstat(targetPath).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );
}

async function assertOrdinaryExistingDirectory(projectDir: string): Promise<void> {
  let stat: Stats;
  try {
    stat = await fsPromises.lstat(projectDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new IdentityMigrationRefusal('missing', 'project-registration-directory-missing', {
        cause: err,
      });
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new IdentityMigrationRefusal('unsafe-path', 'project-registration-directory-invalid');
  }
}

async function hasProjectManifest(projectDir: string): Promise<boolean> {
  const results = await Promise.all([
    hasEntry(path.join(projectDir, 'project.yaml')),
    hasEntry(path.join(projectDir, 'project.json')),
  ]);
  return results.some(Boolean);
}

async function assertNoPartialWorkspace(projectDir: string): Promise<void> {
  const markers = await Promise.all([
    hasEntry(path.join(projectDir, WORKSPACE_DIRECTORY_NAME)),
    hasEntry(path.join(projectDir, LEGACY_WORKSPACE_DIRECTORY_NAME)),
    hasEntry(path.join(projectDir, '.closure-identity-migration.json')),
  ]);
  if (markers.some(Boolean)) {
    throw new IdentityMigrationRefusal('missing', 'project-registration-manifest-missing');
  }
  const entries = await fsPromises.readdir(projectDir);
  if (entries.some((entry) => !isFreshDirectoryAllowedEntry(entry))) {
    throw new IdentityMigrationRefusal('missing', 'project-registration-manifest-missing');
  }
}

export type EnsureProjectRegistrationInput = {
  projectId?: string;
  name: string;
  type: 'novel' | 'script';
  localFingerprint: string;
  path?: string;
  coverImage?: string;
};

export type EnsureProjectRegistrationResult = {
  projectId: string;
  name: string;
  type: 'novel' | 'script';
};

export type ExistingRegistrationResolution =
  | { kind: 'verify'; existing: ProjectRecord }
  | { kind: 'ensured'; result: EnsureProjectRegistrationResult }
  | { kind: 'passthrough' };

function toRegistrationResult(record: ProjectRecord): EnsureProjectRegistrationResult {
  return { projectId: record.projectId, name: record.name, type: record.type };
}

/**
 * When an active registry row exists for `projectPath` without `project.yaml`/`project.json`,
 * refuse missing/symlink/non-directory paths and any directory containing non-fresh entries;
 * otherwise retire the stale orphan row and mint the replacement inside one `withProjectLock`.
 */
export async function resolveExistingRegistrationOrRetireOrphan(
  projectPath: string,
  initialExisting: ProjectRecord | undefined,
  ensureFresh: () => ProjectRecord,
): Promise<ExistingRegistrationResolution> {
  if (!initialExisting || initialExisting.deletedAt) {
    return { kind: 'passthrough' };
  }
  if (await hasProjectManifest(projectPath)) {
    return { kind: 'verify', existing: initialExisting };
  }
  // Check directory validity and partial markers before withProjectLock so missing/symlink
  // paths and `.orison` without a manifest throw clear refusals immediately.
  await assertOrdinaryExistingDirectory(projectPath);
  await assertNoPartialWorkspace(projectPath);
  return withProjectLock(projectPath, async () => {
    await assertOrdinaryExistingDirectory(projectPath);
    if (await hasProjectManifest(projectPath)) {
      const current = getProject(projectPath);
      return current && !current.deletedAt
        ? { kind: 'verify', existing: current }
        : { kind: 'passthrough' };
    }
    await assertNoPartialWorkspace(projectPath);
    const current = getProject(projectPath);
    if (current && !current.deletedAt) {
      if (current.projectId !== initialExisting.projectId) {
        return { kind: 'ensured', result: toRegistrationResult(current) };
      }
      if (!archiveProject(projectPath)) {
        throw new Error('project-registration-orphan-retire-failed');
      }
    }
    return { kind: 'ensured', result: toRegistrationResult(ensureFresh()) };
  });
}
