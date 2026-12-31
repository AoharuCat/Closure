import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getParsedProjectDocumentCacheStats,
  invalidateParsedProjectDocumentCache,
  resetParsedProjectDocumentCacheStats,
  createEmptyProjectDocument,
  saveProject,
} from '../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import type { ProjectRecord } from '@closure/storage-engine/db/projectRepository';
import { loadStudioProjectDocument } from '../main/ipc/imageStudioDocLoader';
import { rmBestEffort } from './rmBestEffort';

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    invalidateParsedProjectDocumentCache(path.join(dir, 'project.yaml'));
    revokePath(dir);
    rmBestEffort(dir);
  }
});

function makeRecord(projectId: string, projectPath: string): ProjectRecord {
  const now = new Date().toISOString();
  return {
    projectId,
    name: 'Studio Doc Loader Test',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
    createdAt: now,
    updatedAt: now,
    identityBackfillPending: false,
  };
}

describe('loadStudioProjectDocument', () => {
  it('uses zero-clone stat-cached loadProjectReadonly on read-only actions and rejects mismatched project_id', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'studio-doc-loader-'));
    tempRoots.push(projectDir);
    allowPath(projectDir);

    const doc = createEmptyProjectDocument('Studio Loader');
    doc.meta.project_id = '00777';
    saveProject(projectDir, doc);

    const registration = makeRecord('00777', projectDir);
    resetParsedProjectDocumentCacheStats();

    const first = await loadStudioProjectDocument(projectDir, registration, true);
    expect(first.document?.meta.project_id).toBe('00777');
    expect(Object.isFrozen(first.document)).toBe(true);

    const second = await loadStudioProjectDocument(projectDir, registration, true);
    expect(second.document).toBe(first.document);
    expect(getParsedProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(1);

    const mismatch = await loadStudioProjectDocument(
      projectDir,
      makeRecord('00999', projectDir),
      true,
    );
    expect(mismatch.document).toBeNull();

    const mutable = await withProjectLock(projectDir, () =>
      loadStudioProjectDocument(projectDir, registration, false),
    );
    expect(mutable.document?.meta.project_id).toBe('00777');
    expect(Object.isFrozen(mutable.document)).toBe(false);
  });
});
