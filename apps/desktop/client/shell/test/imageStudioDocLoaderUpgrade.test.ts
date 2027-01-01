import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEmptyProjectDocument,
  invalidateParsedProjectDocumentCache,
  saveProject,
} from '../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  type ProjectRecord,
} from '@closure/storage-engine/db/projectRepository';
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

const makeRecord = (projectId: string, projectPath: string): ProjectRecord => {
  const now = new Date().toISOString();
  return {
    projectId,
    name: 'Studio Doc Upgrade Test',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
    createdAt: now,
    updatedAt: now,
    identityBackfillPending: false,
  };
};

describe('loadStudioProjectDocument narrative_domain upgrade guard', () => {
  it('upgrades an un-upgraded mutable project once on read so subsequent preparation keeps meta.version stable', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'studio-doc-upgrade-'));
    tempRoots.push(dir);
    allowPath(dir);
    const doc = createEmptyProjectDocument('Legacy Studio Project');
    doc.meta.project_id = '00888';
    delete doc.narrative_domain;
    saveProject(dir, doc);
    const reg = makeRecord('00888', dir);

    const opened = await withProjectLock(dir, () => loadStudioProjectDocument(dir, reg, true));
    expect(opened.document?.narrative_domain).toBeDefined();
    const versionAfterOpen = opened.document?.meta.version;

    const prepared = await withProjectLock(dir, () => loadStudioProjectDocument(dir, reg, false));
    expect(prepared.document?.meta.version).toBe(versionAfterOpen);
    expect(prepared.document?.narrative_domain).toBeDefined();
  });

  it('keeps 00000 Showcase Sandbox strictly read-only when narrative_domain is undefined', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'studio-doc-showcase-ro-'));
    tempRoots.push(dir);
    allowPath(dir);
    const doc = createEmptyProjectDocument('Showcase Sandbox');
    doc.meta.project_id = SHOWCASE_SANDBOX_PROJECT_ID;
    delete doc.narrative_domain;
    saveProject(dir, doc);
    const yamlPath = path.join(dir, 'project.yaml');
    const beforeRaw = readFileSync(yamlPath, 'utf8');

    const loaded = await loadStudioProjectDocument(
      dir,
      makeRecord(SHOWCASE_SANDBOX_PROJECT_ID, dir),
      true,
    );
    expect(Object.isFrozen(loaded.document)).toBe(true);
    expect(loaded.document?.narrative_domain).toBeUndefined();
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeRaw);
  });
});
