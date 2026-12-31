import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-research-source-bridge',
);
const PROJECT_DIR = path.join(TEST_HOME, 'proj-research');

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
}));

import { closeAllDbs, closeDb, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { observeResearchSourceRevision } from '@closure/storage-engine/fs/researchSourceBridge';
import { buildSourceRecoveryInventory } from '../main/fs/sourceObserver';
import { rmBestEffort } from './rmBestEffort';

function seedResearchStore(
  fileName: 'pi-durable.sqlite' | 'runs.sqlite',
  activity: { activityId: string; projectPath: string },
  refs: Array<{ consumerKey: string; sourceKey: string; revision: string }>,
): string {
  const runtimeDir = path.join(PROJECT_DIR, '.closure', 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const dbPath = path.join(runtimeDir, fileName);
  const db = openManagedSqliteDatabase(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS closure_research_activities (
        activity_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS closure_research_domain_version_refs (
        activity_id TEXT NOT NULL,
        consumer_key TEXT NOT NULL,
        ref_kind TEXT NOT NULL,
        ref_key TEXT NOT NULL,
        ref_revision TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        PRIMARY KEY (activity_id, consumer_key, ref_kind, ref_key, ref_revision)
      );
    `);
    db.prepare(
      'INSERT OR REPLACE INTO closure_research_activities (activity_id, project_path, status) VALUES (?, ?, ?)',
    ).run(activity.activityId, activity.projectPath, 'completed');
    const insertRef = db.prepare(
      "INSERT OR REPLACE INTO closure_research_domain_version_refs (activity_id, consumer_key, ref_kind, ref_key, ref_revision, recorded_at_ms) VALUES (?, ?, 'source', ?, ?, 0)",
    );
    for (const ref of refs) {
      insertRef.run(activity.activityId, ref.consumerKey, ref.sourceKey, ref.revision);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe('researchSourceBridge & sourceObserver pi-durable.sqlite primary path', () => {
  beforeEach(() => {
    closeAllDbs();
    closeDb();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PROJECT_DIR, { recursive: true });
    const doc = createEmptyProjectDocument('ResearchBridgeProj', 'novel');
    saveProject(PROJECT_DIR, doc);
    ensureProject({
      name: 'ResearchBridgeProj',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
  });

  afterEach(() => {
    closeAllDbs();
    closeDb();
  });

  afterAll(() => {
    closeAllDbs();
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  it('reads .closure/runtime/pi-durable.sqlite as the primary store and picks max counter', () => {
    seedResearchStore(
      'pi-durable.sqlite',
      { activityId: 'act-pi', projectPath: path.resolve(PROJECT_DIR) },
      [
        { consumerKey: 'c1', sourceKey: 'material:outline', revision: 'r1-11111111' },
        { consumerKey: 'c2', sourceKey: 'material:outline', revision: 'r4-44444444' },
      ],
    );

    expect(observeResearchSourceRevision(PROJECT_DIR, 'act-pi/material:outline')).toEqual({
      ok: true,
      revision: 'r4-44444444',
    });
  });

  it('prefers pi-durable.sqlite over legacy runs.sqlite when both exist', () => {
    seedResearchStore(
      'runs.sqlite',
      { activityId: 'act-both', projectPath: path.resolve(PROJECT_DIR) },
      [{ consumerKey: 'c1', sourceKey: 'material:notes', revision: 'r9-99999999' }],
    );
    seedResearchStore(
      'pi-durable.sqlite',
      { activityId: 'act-both', projectPath: path.resolve(PROJECT_DIR) },
      [{ consumerKey: 'c1', sourceKey: 'material:notes', revision: 'r2-22222222' }],
    );

    expect(observeResearchSourceRevision(PROJECT_DIR, 'act-both/material:notes')).toEqual({
      ok: true,
      revision: 'r2-22222222',
    });
  });

  it('falls back read-only to legacy runs.sqlite only when pi-durable.sqlite is absent', () => {
    seedResearchStore(
      'runs.sqlite',
      { activityId: 'act-legacy', projectPath: path.resolve(PROJECT_DIR) },
      [{ consumerKey: 'c1', sourceKey: 'material:legacy', revision: 'r5-55555555' }],
    );

    expect(observeResearchSourceRevision(PROJECT_DIR, 'act-legacy/material:legacy')).toEqual({
      ok: true,
      revision: 'r5-55555555',
    });
  });

  it('returns read-failed mentioning pi-durable.sqlite when neither store exists', () => {
    rmSync(path.join(PROJECT_DIR, '.closure', 'runtime'), { recursive: true, force: true });
    const res = observeResearchSourceRevision(PROJECT_DIR, 'act-1/material:missing');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errorKind).toBe('read-failed');
      expect(res.message).toContain('pi-durable.sqlite');
    }
  });

  it('buildSourceRecoveryInventory reports native-runtime presence from pi-durable.sqlite', () => {
    const before = buildSourceRecoveryInventory(PROJECT_DIR);
    expect('error' in before).toBe(false);
    if (!('error' in before)) {
      const runtimeBefore = before.assets.find((a) => a.assetClass === 'native-runtime');
      expect(runtimeBefore?.present).toBe(false);
      expect(runtimeBefore?.counts.piDurableSqlite).toBe(0);
    }

    seedResearchStore(
      'pi-durable.sqlite',
      { activityId: 'act-inv', projectPath: path.resolve(PROJECT_DIR) },
      [{ consumerKey: 'c1', sourceKey: 'material:inv', revision: 'r1-aaaaaaaa' }],
    );

    const after = buildSourceRecoveryInventory(PROJECT_DIR);
    expect('error' in after).toBe(false);
    if (!('error' in after)) {
      const runtimeAfter = after.assets.find((a) => a.assetClass === 'native-runtime');
      expect(runtimeAfter?.present).toBe(true);
      expect(runtimeAfter?.counts.piDurableSqlite).toBe(1);
      expect(runtimeAfter?.note).toContain('pi-durable.sqlite');
    }
  });
});
