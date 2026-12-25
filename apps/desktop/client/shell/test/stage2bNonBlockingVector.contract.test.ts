import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ProjectHydrationProgressEvent } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const testState = vi.hoisted(() => ({
  home: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const wrapped = { ...actual, homedir: () => testState.home || actual.homedir() };
  return { ...wrapped, default: wrapped };
});

vi.mock('@closure/storage-engine/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () => path.join(testState.home, '.closure', 'data'),
}));

vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getPath: (key: string) => path.join(testState.home, key),
    on: vi.fn(),
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  closeVectorIntegration,
  hasCurrentVectorProjection,
  installVectorIntegration,
  runWithoutVectorColdStartWait,
  setVectorIntegrationColdStartHook,
  VECTOR_POLICIES,
  vectorIntegrationAvailable,
  type VectorEmbeddingProvider,
} from '../main/db/vectorIntegration';
import {
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { runWithEmbeddingSweepGate } from '@closure/storage-engine/db/embeddingSweepGate';
import {
  beginProjectOpenSession,
  cancelAllProjectOpenSessions,
  subscribeHydrationProgressForTest,
} from '../main/ipc/projectOpenCoordinator';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { admitRegisteredProjectIdentity } from '../main/bootstrap/identityMigrationStartup';
import { rmBestEffort } from './rmBestEffort';

let rootDir: string;

function makeProjectFixture(name: string): { projectDir: string; projectId: string } {
  const projectDir = path.join(rootDir, name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  const record = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  const doc = createEmptyProjectDocument(name, 'novel');
  doc.meta.project_id = record.projectId;
  writeFileSync(
    path.join(projectDir, 'settings', 'world.md'),
    '---\nid: world\ntype: setting\n---\n# 世界观\n\n群星坠落后的海岸城邦。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch_001.md'),
    '# 第一章 初临\n\n夜风穿过石桥，灯塔点亮了迷雾。\n',
    'utf8',
  );
  saveProject(projectDir, doc);
  return { projectDir, projectId: record.projectId };
}

beforeAll(() => {
  rootDir = mkdtempSync(path.join(tmpdir(), 'closure-stage2b-contract-'));
  testState.home = path.join(rootDir, 'home');
  mkdirSync(testState.home, { recursive: true });
  allowPath(rootDir);
});

afterEach(async () => {
  setVectorIntegrationColdStartHook(undefined);
  cancelAllProjectOpenSessions('test-cleanup');
  await closeVectorIntegration();
});

afterAll(() => {
  setVectorIntegrationColdStartHook(undefined);
  cancelAllProjectOpenSessions('suite-teardown');
  closeDb();
  revokePath(rootDir);
  rmBestEffort(rootDir);
});

describe('Group 5: Stage 2B non-blocking ONNX cold-start & SQLite metadata hash-skip', () => {
  it('converges to ready in <2s without invoking localColdStartHook when ONNX is not loaded', async () => {
    const { projectDir, projectId } = makeProjectFixture('cold-onnx-fast-ready');
    await admitRegisteredProjectIdentity(projectDir);
    expect(vectorIntegrationAvailable()).toBe(false);

    const coldStartHook = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 21_000));
      return true;
    });
    setVectorIntegrationColdStartHook(coldStartHook);

    const events: ProjectHydrationProgressEvent[] = [];
    const unsub = subscribeHydrationProgressForTest((evt) => events.push(evt));
    const t0 = performance.now();
    try {
      const session = beginProjectOpenSession(projectDir, projectId, { stage2DelayMs: 5 });
      await vi.waitFor(
        () => {
          expect(events.some((e) => e.epoch === session.epoch && e.phase === 'ready')).toBe(true);
        },
        { timeout: 2_000 },
      );
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(2_000);
      expect(coldStartHook).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it('preserves strict SQLite metadata hash-skip inside runWithoutVectorColdStartWait and rejects stale/orphan/corrupt rows', async () => {
    expect(vectorIntegrationAvailable()).toBe(false);
    const { projectId } = makeProjectFixture('hash-skip-metadata-proj');
    const db = getDb();
    const entryId = `${projectId}:setting:world`;
    const ownerHash = 'owner-hash-1';
    db.prepare(
      `INSERT OR REPLACE INTO closure_entry
        (entry_id, project_id, entry_type, source_kind, name, body_text, content_hash, updated_at)
       VALUES (?, ?, 'setting', 'setting_md', 'World', 'Body', ?, datetime('now'))`,
    ).run(entryId, projectId, ownerHash);

    const binding: VectorBinding = {
      work: { namespace: 'project', workId: 'w1', registryId: projectId },
      lane: 'entry',
      generation: 'gen-1',
      spaceId: 's'.repeat(64),
      dimension: 128,
    };
    const makePayload = (vectorKind: string, vectorId: string): VectorPayload => ({
      entryId,
      vectorId,
      vectorKind,
      originKey: 'a'.repeat(64),
      occurrenceId: `occ-${vectorKind}`,
      embeddingInputHash: 'b'.repeat(64),
      sourceFingerprint: 'c'.repeat(64),
      sourceRefs: [],
      provenance: { source: 'test' },
    });
    const bodyPayload = makePayload('body', 'vec-body');
    const identityPayload = makePayload('identity', 'vec-identity');
    const bodyKey = vectorPayloadKey(binding, bodyPayload);
    const identityKey = vectorPayloadKey(binding, identityPayload);

    const insert = db.prepare(`INSERT OR REPLACE INTO closure_vector_payload
      (payload_key, lane, owner_kind, entry_id, vector_id, binding_json, payload_json, source_json, policy, owner_hash, retired, effect_error)
      VALUES (?, 'entry', 'entry', ?, ?, ?, ?, '{}', ?, ?, 0, NULL)`);
    insert.run(
      bodyKey,
      entryId,
      'vec-body',
      JSON.stringify(binding),
      JSON.stringify(bodyPayload),
      VECTOR_POLICIES.settings,
      ownerHash,
    );
    insert.run(
      identityKey,
      entryId,
      'vec-identity',
      JSON.stringify(binding),
      JSON.stringify(identityPayload),
      VECTOR_POLICIES.settings,
      ownerHash,
    );

    // Outside non-blocking Stage 2B context: strict false when writerHost is absent.
    expect(await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings)).toBe(
      false,
    );

    // Inside runWithoutVectorColdStartWait: matching owner content_hash + valid binding + exact payload_key -> true.
    expect(
      await runWithoutVectorColdStartWait(() =>
        hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings),
      ),
    ).toBe(true);

    // Negative control 1: stale closure_entry.content_hash !== owner_hash -> false.
    db.prepare('UPDATE closure_entry SET content_hash = ? WHERE entry_id = ?').run(
      'owner-hash-newer',
      entryId,
    );
    expect(
      await runWithoutVectorColdStartWait(() =>
        hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings),
      ),
    ).toBe(false);
    db.prepare('UPDATE closure_entry SET content_hash = ? WHERE entry_id = ?').run(
      ownerHash,
      entryId,
    );

    // Negative control 2: mismatched payload_key -> false.
    db.prepare('UPDATE closure_vector_payload SET payload_key = ? WHERE payload_key = ?').run(
      'tampered-key',
      bodyKey,
    );
    expect(
      await runWithoutVectorColdStartWait(() =>
        hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings),
      ),
    ).toBe(false);
    db.prepare('UPDATE closure_vector_payload SET payload_key = ? WHERE payload_key = ?').run(
      bodyKey,
      'tampered-key',
    );

    // Negative control 3: orphan payload with no closure_entry row -> false.
    db.prepare('DELETE FROM closure_entry WHERE entry_id = ?').run(entryId);
    expect(
      await runWithoutVectorColdStartWait(() =>
        hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings),
      ),
    ).toBe(false);
  });

  it('keeps non-vector FTS/entry backfill running during an in-flight global sweep while skipping vector embedding contention', async () => {
    const { projectDir, projectId } = makeProjectFixture('skip-embed-during-sweep');
    await admitRegisteredProjectIdentity(projectDir);

    const embedSpy = vi.fn<VectorEmbeddingProvider['embed']>(async () => {
      throw new Error('must not invoke embed during active global sweep');
    });
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'sweep-rev',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: 'd'.repeat(64),
      },
    });
    installVectorIntegration({
      directory: path.join(rootDir, 'vectors-sweep'),
      selectionRevision: 'sweep-rev',
      provider: { descriptor: describeEmbeddingRecipe(recipe), embed: embedSpy },
      resources: createLocalResources(),
      unload: async () => undefined,
      assertCurrent: () => undefined,
    });
    expect(vectorIntegrationAvailable()).toBe(true);

    const events: ProjectHydrationProgressEvent[] = [];
    const unsub = subscribeHydrationProgressForTest((evt) => events.push(evt));
    try {
      await runWithEmbeddingSweepGate(async () => {
        const session = beginProjectOpenSession(projectDir, projectId, { stage2DelayMs: 5 });
        await vi.waitFor(
          () => {
            expect(events.some((e) => e.epoch === session.epoch && e.phase === 'ready')).toBe(true);
          },
          { timeout: 2_000 },
        );
        // Non-vector derived entries (setting_md + FTS) must still be populated for the newly opened project.
        const indexed = getDb()
          .prepare('SELECT COUNT(*) AS n FROM closure_entry WHERE project_id = ?')
          .get(projectId) as { n: number };
        expect(indexed.n).toBeGreaterThan(0);
        // Vector embedding must be skipped during the in-flight global sweep (zero ONNX contention).
        expect(embedSpy).not.toHaveBeenCalled();
      });
    } finally {
      unsub();
    }
  });
});
