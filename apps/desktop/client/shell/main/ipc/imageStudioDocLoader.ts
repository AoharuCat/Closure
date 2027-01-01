import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { ProjectRecord } from '@closure/storage-engine/db/projectRepository';
import { isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import { loadProjectReadonly } from '../sync';
import { loadVerifiedProjectDocument } from './projectIdentity';

export type VerifiedStudioProjectDocument = NonNullable<
  Awaited<ReturnType<typeof loadVerifiedProjectDocument>>['document']
>;

export const SHOWCASE_READONLY_STUDIO_ACTIONS = new Set([
  'import',
  'bind',
  'draft-handoff',
  'operation-prepare',
  'operation-plan',
  'operation',
  'operation-review',
]);

export const SHOWCASE_AI_COMMAND_NAMES = new Set([
  'paragraph.transform',
  'dictionary.translate',
  'dictionary.retranslate',
]);

/**
 * Loads the project document for an Image Studio IPC action.
 * Read-only `open`/`read` actions use the zero-clone stat-cached `loadProjectReadonly`
 * fast path when the project is already narrative-domain upgraded or is a read-only
 * Showcase Sandbox target, avoiding `meta.version` drift before a later mutation
 * upgrades `narrative_domain`. Un-upgraded mutable projects, mutations, and projects
 * with pending identity backfill keep the full verified quarantine path.
 */
export async function loadStudioProjectDocument(
  projectPath: string,
  registration: ProjectRecord,
  readonlyAction: boolean,
): Promise<{ document: VerifiedStudioProjectDocument | null }> {
  if (readonlyAction && !registration.identityBackfillPending) {
    const doc = loadProjectReadonly(projectPath);
    const diskProjectId =
      typeof doc?.meta.project_id === 'string' ? doc.meta.project_id.trim() : '';
    if (!doc || diskProjectId !== registration.projectId) {
      return { document: null };
    }
    if (
      doc.narrative_domain !== undefined ||
      isShowcaseSandboxTarget({ projectId: registration.projectId, projectPath }) ||
      !isProjectLockHeld(projectPath)
    ) {
      return { document: doc as VerifiedStudioProjectDocument };
    }
  }
  return loadVerifiedProjectDocument(projectPath, registration);
}
