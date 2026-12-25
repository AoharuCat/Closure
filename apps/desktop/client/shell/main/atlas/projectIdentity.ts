import path from 'node:path';
import { projectDocumentSchema } from '@closure/shared-contracts';
import {
  ProjectDocumentReadError,
  readProjectDocumentRecordSync,
} from '@closure/storage-engine/sync/projectShardedReader';
import { AtlasRepositoryError } from './repository';

/** Host project identity established by the actual project document schema. */
export interface ProjectIdentity {
  readonly workId: string;
  readonly registryId?: string;
}

/**
 * Nonmutating identity read for `<projectDir>/project.yaml` (and `canon/*.yaml` shards).
 *
 * Uses the actual frozen project document schema and YAML parser only — never
 * loadProjectWithQuarantine (it can rename a corrupt project.yaml), and no
 * bootstrap or migration behavior of any kind. A missing, unreadable, corrupt,
 * schema-invalid document refuses with a precise code; the caller compares
 * the validated identity with its expected project. In every
 * failure case the bytes on disk are preserved untouched. The caller owns
 * locking: this runs inside the shared project lock.
 */
export function readProjectIdentity(projectDir: string): ProjectIdentity {
  const filePath = path.join(projectDir, 'project.yaml');
  let parsed: unknown;
  try {
    parsed = readProjectDocumentRecordSync(projectDir, {
      throwOnError: true,
      throwOnMissing: true,
    });
  } catch (error) {
    if (error instanceof ProjectDocumentReadError) {
      if (error.code === 'invalid-root') {
        parsed = null;
      } else {
        throw new AtlasRepositoryError(
          'project-identity-corrupt',
          `project.yaml is not valid YAML (${error.message}); it is preserved untouched: ${filePath}`,
        );
      }
    } else if (typeof (error as NodeJS.ErrnoException)?.code === 'string') {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      throw new AtlasRepositoryError(
        'project-identity-unreadable',
        `project.yaml cannot be read (${code}); the directory has no established project identity: ${filePath}`,
      );
    } else {
      throw new AtlasRepositoryError(
        'project-identity-corrupt',
        `project.yaml is not valid YAML (${error instanceof Error ? error.message : String(error)}); it is preserved untouched: ${filePath}`,
      );
    }
  }
  const document = projectDocumentSchema.safeParse(parsed);
  if (!document.success) {
    const first = document.error.issues[0];
    const where = first ? first.path.join('.') : 'unknown';
    throw new AtlasRepositoryError(
      'project-identity-invalid',
      `project.yaml does not satisfy the actual project document schema (${where}: ${first?.message ?? 'invalid document'}); it is preserved untouched: ${filePath}`,
    );
  }
  return { workId: document.data.meta.id, registryId: document.data.meta.project_id };
}
