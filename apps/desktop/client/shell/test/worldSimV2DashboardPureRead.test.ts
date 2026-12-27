import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const env = vi.hoisted(() => ({ home: process.env.APPDATA ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => env.home,
    default: { ...actual, homedir: () => env.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => env.home, isPackaged: false, getVersion: () => '0.5.0' },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import { commitSimTick } from '../main/db/worldSimV2Repository';
import { buildWorldSimDashboardState } from '../main/ipc/worldSimV2Ipc';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

afterEach(() => {
  closeDb();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

describe('buildWorldSimDashboardState pure-read guarantee', () => {
  it('performs zero SQLite writes on default dashboard reads and only syncs undercurrents when syncAmendments is true', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'ws-dash-ro-'));
    tempDirs.push(home);
    env.home = home;
    mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });

    const root = mkdtempSync(path.join(home, 'proj-'));
    allowPath(root);
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Dashboard Pure Read'),
      world_sim_v2: { autonomyMode: 'undercurrent_auto', enabled: true },
    });
    saveProject(root, doc);
    const { projectId } = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      path: root,
      localFingerprint: root,
    });

    // Seed an active undercurrent sim patch + an overlapping amendment directly in SQLite.
    commitSimTick({
      projectId,
      tickId: 'tick-pure-ro',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      patches: [
        {
          simPatchId: 'sp-pure-ro',
          projectId,
          simTickId: 'tick-pure-ro',
          subjectId: 'char-1',
          axis: 'physical',
          fieldKey: '/status',
          value: '暗流受伤',
          storyTime: 1,
          status: 'active',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1-amend' },
      [
        {
          subjectId: 'char-1',
          axis: 'physical',
          path: '/status',
          op: 'replace',
          value: '作者改判完好',
        },
      ],
      [{ id: 'char-1', type: 'character', name: 'Hero', firstSeenStoryTime: 1 }],
      'amendment',
    );

    // 1. Default dashboard read MUST NOT mutate SQLite `closure_world_sim_patch`,
    //    AND MUST still accurately overlay `superseded_by_amendment` in memory.
    const dashRead = buildWorldSimDashboardState(projectId, root);
    expect(dashRead.projectId).toBe(projectId);
    const overlaid = dashRead.recentPatches.find((p) => p.simPatchId === 'sp-pure-ro');
    expect(overlaid?.status).toBe('superseded_by_amendment');
    expect(overlaid?.supersededByPatchId).toBeTruthy();
    const statusAfterRead = (
      getDb()
        .prepare(
          'SELECT status FROM closure_world_sim_patch WHERE project_id = ? AND sim_patch_id = ?',
        )
        .get(projectId, 'sp-pure-ro') as { status: string }
    ).status;
    expect(statusAfterRead).toBe('active');

    // 2. Explicit write-path refresh (`syncAmendments: true`) persists supersession in SQLite.
    buildWorldSimDashboardState(projectId, root, { syncAmendments: true });
    const statusAfterSync = (
      getDb()
        .prepare(
          'SELECT status FROM closure_world_sim_patch WHERE project_id = ? AND sim_patch_id = ?',
        )
        .get(projectId, 'sp-pure-ro') as { status: string }
    ).status;
    expect(statusAfterSync).toBe('superseded_by_amendment');
  });
});
