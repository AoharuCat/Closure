import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const environment = vi.hoisted(() => ({ home: process.env.APPDATA ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => environment.home,
    default: { ...actual, homedir: () => environment.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => environment.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));

import { closeDb, getDb, isDbOpen } from '@closure/storage-engine/db';
import {
  clearEphemeralShowcaseProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { installCharacterGraphNativeHost } from '../main/characterGraph/nativeOwner';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';

const runtimes = new Set<ClosurePiDurableRuntime>();
const homes: string[] = [];

afterEach(async () => {
  clearEphemeralShowcaseProject();
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  closeDb();
  resetSqliteVecState();
  for (const home of homes.splice(0)) rmBestEffort(home);
});

it('skips closure_relation index writes and avoids retrieval-db-closed on SHOWCASE_SANDBOX_PROJECT_ID authored bootstrap', async () => {
  environment.home = mkdtempSync(path.join(tmpdir(), 'graph-native-showcase-'));
  homes.push(environment.home);
  mkdirSync(path.join(environment.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(environment.home, 'showcase-'));
  allowPath(root);

  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Showcase demo'),
    episode_outlines: [{ id: 'ep-one', index: 0, title: 'First' }],
    asset_cards: ['a', 'b'].map((id) => ({
      id,
      name: id,
      type: 'character',
      summary: '',
      status: 'active',
    })),
    relationship_graph: {
      version: 1,
      nodes: ['a', 'b'].map((id) => ({
        id: `node-${id}`,
        assetCardId: id,
        label: id,
        type: 'character',
      })),
      edges: [
        { id: 'demo-edge', from: 'node-a', to: 'node-b', relationType: 'alliance', label: 'demo' },
      ],
    },
  });
  saveProject(root, document);

  const now = new Date().toISOString();
  registerEphemeralShowcaseProject({
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    name: document.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
    identityBackfillPending: false,
    createdAt: now,
    updatedAt: now,
  });

  const dbPath = path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath,
    openMode: 'create',
    ownerId: 'graph-showcase-owner',
    actor: 'graph-showcase',
    projectPath: root,
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  });
  runtimes.add(runtime);

  const host = installCharacterGraphNativeHost({
    runtime,
    actor: 'graph-showcase',
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    capture: { projectPath: root, assertCurrent() {} },
  });

  closeDb();
  expect(isDbOpen()).toBe(false);

  const boot = await host.bootstrap('authored', { signal: new AbortController().signal });
  if (boot.status !== 'available') throw new Error(boot.reason);

  const queried = await host.producer.query(
    {
      requestId: 'showcase-query-1',
      context: boot.context,
      focusNodeIds: ['node-a'],
      direction: 'both',
      budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
    },
    { signal: new AbortController().signal },
  );
  expect(queried.completeness).toBe('complete');
  expect(queried.edges.map((e) => e.id)).toEqual(['demo-edge']);

  const rowCount = getDb()
    .prepare('SELECT COUNT(*) AS cnt FROM closure_relation WHERE project_id = ?')
    .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
  expect(rowCount.cnt).toBe(0);
});
