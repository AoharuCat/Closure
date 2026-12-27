import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  invalidateParsedProjectDocumentCache,
  saveProject,
} from '../main/sync';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const os = require('node:os');
  const root = fs.mkdtempSync(p.join(os.tmpdir(), 'closure-test-tmp-observer-shard-'));
  return p.join(root, 'home');
});
const PROJECT_DIR = path.join(TEST_HOME, 'sharded-project');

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
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { observeSourceLive, qualifySource } from '../main/fs/sourceObserver';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function backdateProjectAndShards(projectDir: string, ageMs: number): void {
  const ts = new Date(Date.now() - ageMs);
  const targets = [
    path.join(projectDir, 'project.yaml'),
    path.join(projectDir, 'canon', 'outline.yaml'),
    path.join(projectDir, 'canon', 'scenes.yaml'),
    path.join(projectDir, 'canon', 'cards.yaml'),
    path.join(projectDir, 'canon', 'promises.yaml'),
  ];
  for (const file of targets) {
    utimesSync(file, ts, ts);
  }
}

describe.skipIf(!sqliteUsable)('sourceObserver sharded canon/*.yaml cache invalidation', () => {
  let work: { namespace: 'project'; workId: string; registryId: string };

  beforeAll(() => {
    closeDb();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(PROJECT_DIR, { recursive: true });

    const doc = createEmptyProjectDocument('ShardCache', 'novel');
    doc.scene_graph = {
      nodes: [
        {
          id: 'sc-1',
          title: '初始场次',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: [],
        },
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(PROJECT_DIR, doc);
    ensureProject({
      name: 'ShardCache',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
    const registration = getProject(path.resolve(PROJECT_DIR));
    expect(registration).toBeDefined();
    work = { namespace: 'project', workId: doc.meta.id, registryId: registration!.projectId };
    getDb();
  });

  afterAll(() => {
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  it('invalidates observerRawYamlCache when only canon/scenes.yaml changes while project.yaml stays untouched', async () => {
    // Backdate files well outside the 100ms racy-write guard so observerRawYamlCache actually populates.
    backdateProjectAndShards(PROJECT_DIR, 5_000);
    invalidateParsedProjectDocumentCache(PROJECT_DIR);

    const rootBefore = statSync(path.join(PROJECT_DIR, 'project.yaml'));

    const firstDoc = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(firstDoc.ok).toBe(true);
    if (!firstDoc.ok) return;

    const firstScene = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'creative-field',
      sourceId: 'scene_graph',
    });
    expect(firstScene.ok).toBe(true);
    if (!firstScene.ok) return;

    // Second read hits observerRawYamlCache cleanly and returns identical revisions.
    invalidateParsedProjectDocumentCache(PROJECT_DIR);
    const cachedDoc = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(cachedDoc.ok).toBe(true);
    if (!cachedDoc.ok) return;
    expect(cachedDoc.observation.ref.contentHash).toBe(firstDoc.observation.ref.contentHash);

    // Externally edit ONLY canon/scenes.yaml without touching project.yaml, and backdate outside 100ms guard.
    const scenesPath = path.join(PROJECT_DIR, 'canon', 'scenes.yaml');
    const scenesObj = YAML.parse(readFileSync(scenesPath, 'utf8')) as {
      scene_graph: { nodes: Array<Record<string, unknown>>; version: number };
    };
    scenesObj.scene_graph.nodes.push({
      id: 'sc-2',
      title: '外改新增场次',
      storyTime: 2,
      presentationOrder: { chapter: 0, pos: 1 },
      role: 'normal',
      lineTags: [],
    });
    scenesObj.scene_graph.version = 2;
    writeFileSync(scenesPath, YAML.stringify(scenesObj), 'utf8');
    const updatedTs = new Date(Date.now() - 2_000);
    utimesSync(scenesPath, updatedTs, updatedTs);

    // Confirm project.yaml stat itself did not change.
    const rootAfter = statSync(path.join(PROJECT_DIR, 'project.yaml'));
    expect(rootAfter.mtimeMs).toBe(rootBefore.mtimeMs);
    expect(rootAfter.size).toBe(rootBefore.size);

    invalidateParsedProjectDocumentCache(PROJECT_DIR);
    const afterDoc = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(afterDoc.ok).toBe(true);
    if (!afterDoc.ok) return;
    expect(afterDoc.observation.ref.contentHash).not.toBe(firstDoc.observation.ref.contentHash);

    const afterScene = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'creative-field',
      sourceId: 'scene_graph',
    });
    expect(afterScene.ok).toBe(true);
    if (!afterScene.ok) return;
    expect(afterScene.observation.ref.revision).not.toBe(firstScene.observation.ref.revision);

    const qualifiedOld = await qualifySource({
      projectPath: PROJECT_DIR,
      ref: firstDoc.observation.ref,
    });
    expect(qualifiedOld).toMatchObject({ status: 'stale', reason: 'source-changed' });
  });

  it('handles newly created/deleted shards and legacy monolithic projects without a canon/ directory', () => {
    const monoDir = path.join(TEST_HOME, 'legacy-monolithic-project');
    mkdirSync(monoDir, { recursive: true });
    const monoDoc = createEmptyProjectDocument('LegacyMono', 'novel');
    writeFileSync(path.join(monoDir, 'project.yaml'), YAML.stringify(monoDoc), 'utf8');
    const oldTs = new Date(Date.now() - 5_000);
    utimesSync(path.join(monoDir, 'project.yaml'), oldTs, oldTs);
    ensureProject({
      name: 'LegacyMono',
      type: 'novel',
      localFingerprint: path.resolve(monoDir),
      path: path.resolve(monoDir),
    });
    const monoReg = getProject(path.resolve(monoDir))!;
    const monoWork = {
      namespace: 'project' as const,
      workId: monoDoc.meta.id,
      registryId: monoReg.projectId,
    };

    invalidateParsedProjectDocumentCache(monoDir);
    const monoFirst = observeSourceLive(monoDir, {
      work: monoWork,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(monoFirst.ok).toBe(true);
    if (!monoFirst.ok) return;

    // Modify monolithic project.yaml outside 100ms window -> cache invalidates cleanly.
    monoDoc.creative_brief = { rawRequirement: 'updated mono premise' } as never;
    writeFileSync(path.join(monoDir, 'project.yaml'), YAML.stringify(monoDoc), 'utf8');
    const midTs = new Date(Date.now() - 2_000);
    utimesSync(path.join(monoDir, 'project.yaml'), midTs, midTs);
    invalidateParsedProjectDocumentCache(monoDir);

    const monoAfter = observeSourceLive(monoDir, {
      work: monoWork,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(monoAfter.ok).toBe(true);
    if (!monoAfter.ok) return;
    expect(monoAfter.observation.ref.contentHash).not.toBe(monoFirst.observation.ref.contentHash);

    // Sharded project with optional undeclared shard added then deleted -> cache invalidates on both transitions.
    const shardDir = path.join(TEST_HOME, 'shard-add-delete-project');
    mkdirSync(path.join(shardDir, 'canon'), { recursive: true });
    const baseDoc = createEmptyProjectDocument('ShardAddDel', 'novel');
    writeFileSync(
      path.join(shardDir, 'project.yaml'),
      YAML.stringify({
        canon_layout_version: 2,
        meta: baseDoc.meta,
        canon_shards: {},
      }),
      'utf8',
    );
    utimesSync(path.join(shardDir, 'project.yaml'), oldTs, oldTs);
    ensureProject({
      name: 'ShardAddDel',
      type: 'novel',
      localFingerprint: path.resolve(shardDir),
      path: path.resolve(shardDir),
    });
    const shardReg = getProject(path.resolve(shardDir))!;
    const shardWork = {
      namespace: 'project' as const,
      workId: baseDoc.meta.id,
      registryId: shardReg.projectId,
    };

    invalidateParsedProjectDocumentCache(shardDir);
    const beforeCreate = observeSourceLive(shardDir, {
      work: shardWork,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(beforeCreate.ok).toBe(true);
    if (!beforeCreate.ok) return;

    const promisesShard = path.join(shardDir, 'canon', 'promises.yaml');
    writeFileSync(
      promisesShard,
      YAML.stringify({
        promise_registry: { promises: [], beats: [], version: 1, updatedBy: 'user' },
      }),
      'utf8',
    );
    utimesSync(promisesShard, midTs, midTs);
    invalidateParsedProjectDocumentCache(shardDir);

    const afterCreate = observeSourceLive(shardDir, {
      work: shardWork,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(afterCreate.ok).toBe(true);
    if (!afterCreate.ok) return;
    expect(afterCreate.observation.ref.contentHash).not.toBe(
      beforeCreate.observation.ref.contentHash,
    );

    rmSync(promisesShard);
    invalidateParsedProjectDocumentCache(shardDir);

    const afterDelete = observeSourceLive(shardDir, {
      work: shardWork,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(afterDelete.ok).toBe(true);
    if (!afterDelete.ok) return;
    expect(afterDelete.observation.ref.contentHash).toBe(beforeCreate.observation.ref.contentHash);
  });

  it('evicts non-racy observerRawYamlCache entries when invalidateParsedProjectDocumentCache receives <projectDir>/project.yaml', () => {
    const yamlPath = path.join(PROJECT_DIR, 'project.yaml');
    backdateProjectAndShards(PROJECT_DIR, 5_000);
    invalidateParsedProjectDocumentCache(PROJECT_DIR);

    // Prime observerRawYamlCache (>100ms old, non-racy)
    const before = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    // Modify project.yaml and backdate outside 100ms guard, then invalidate via trailing project.yaml file path
    const parsed = YAML.parse(readFileSync(yamlPath, 'utf8')) as { meta: { version: number } };
    parsed.meta.version = (parsed.meta.version ?? 0) + 1;
    writeFileSync(yamlPath, YAML.stringify(parsed), 'utf8');
    backdateProjectAndShards(PROJECT_DIR, 4_000);

    invalidateParsedProjectDocumentCache(yamlPath);

    const after = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.observation.ref.revision).toBe(String(parsed.meta.version));
    expect(after.observation.ref.contentHash).not.toBe(before.observation.ref.contentHash);

    // Case-insensitive trailing PROJECT.YAML path also normalizes cleanly
    parsed.meta.version += 1;
    writeFileSync(yamlPath, YAML.stringify(parsed), 'utf8');
    backdateProjectAndShards(PROJECT_DIR, 3_000);
    invalidateParsedProjectDocumentCache(path.join(PROJECT_DIR, 'PROJECT.YAML'));

    const afterUpper = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(afterUpper.ok).toBe(true);
    if (!afterUpper.ok) return;
    expect(afterUpper.observation.ref.revision).toBe(String(parsed.meta.version));
    expect(afterUpper.observation.ref.contentHash).not.toBe(after.observation.ref.contentHash);
  });
});
