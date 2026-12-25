/**
 * Wave B Review P0 regression suite (CR-wave-b-1 & CR-wave-b-2):
 *  - CR-wave-b-1: searchWriterVectors Pass 2 (`hydrateCurrent`) must re-verify live
 *    SQLite owner `content_hash` and live disk source AFTER `await storeFor` / `await store.search`
 *    (even in warm store state and across multiple `binding_json` groups), never reusing
 *    pre-await `hydrateMemo.ownerRows`.
 *  - CR-wave-b-2:
 *    * `sourceObserver` (`chapterBytesStatCache` & `observerRawYamlCache`) must NOT suffer
 *      permanent racy-write poisoning after >100ms on same-tick, same-length overwrites.
 *    * `vectorIntegration` (`originalFileStatCache`) must NOT suffer permanent racy-write
 *      poisoning AND must reject intermediate-directory symlink/junction escapes even after
 *      warm-caching a backdated file.
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  invalidateParsedProjectDocumentCache,
  readCachedRawProjectYamlWithSha,
  saveProject,
} from '../main/sync';
import type { ResolvedModel } from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const wrapped = { ...actual, homedir: () => testState.home || actual.homedir() };
  return { ...wrapped, default: wrapped };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.home,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { chapterEntryId, reindexChapter } from '../main/db/chapterChunkIndexer';
import { reindexSettingMd, settingEntryId } from '../main/db/settingMdIndexer';
import { SqliteVecVectorStore } from '../main/db/sqliteVecVectorStore';
import {
  captureVectorSource,
  closeVectorIntegration,
  qualifyWriterEntries,
  searchWriterVectors,
} from '../main/db/vectorIntegration';
import { vectorDigest } from '../main/db/vectorStore';
import { createObserveSourceLivePassCache, observeSourceLive } from '../main/fs/sourceObserver';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { installSyntheticVectorOwner } from './helpers/syntheticVectorOwner';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const dummyEmbedModel: ResolvedModel = {
  keyId: 'wave-b-test',
  modelId: 'synthetic-embed',
  protocol: 'openai-compatible',
  baseUrl: 'http://owned.invalid',
  apiKey: 'test-only',
  capability: 'embedding',
};

describe.skipIf(!sqliteUsable)('Wave B P0 regressions (CR-wave-b-1 & CR-wave-b-2)', () => {
  let rootDir = '';
  let projectDir = '';
  let vectorDir = '';
  let registryId = '';
  let workId = '';

  beforeEach(() => {
    closeDb();
    invalidateParsedProjectDocumentCache();
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-wave-b-p0-'));
    testState.home = path.join(rootDir, 'home');
    projectDir = path.join(rootDir, 'novel');
    vectorDir = path.join(rootDir, 'vectors');
    mkdirSync(testState.home, { recursive: true });
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    allowPath(rootDir);

    const doc = createEmptyProjectDocument('WaveB Regression', 'novel');
    doc.novel = {
      chapters: [
        {
          id: 'ch01',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          sections: [
            { id: 'ch01_s1', sort_order: 0, content_file: 'chapters/ch01.md', word_count: 20 },
          ],
        },
      ],
    };
    saveProject(projectDir, doc);
    ensureProject({
      name: 'WaveB Regression',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    const reg = getProject(path.resolve(projectDir));
    expect(reg).toBeDefined();
    registryId = reg!.projectId;
    workId = doc.meta.id;
    getDb();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeVectorIntegration();
    invalidateParsedProjectDocumentCache();
    closeDb();
    if (rootDir) {
      revokePath(rootDir);
      rmBestEffort(rootDir);
      rootDir = '';
    }
  });

  it('CR-wave-b-1: warm-store searchWriterVectors Pass 2 rejects entry whose content_hash changes during await store.search', async () => {
    installSyntheticVectorOwner(vectorDir, { dimension: 128 });
    const chapterPath = path.join(projectDir, 'chapters', 'ch01.md');
    writeFileSync(chapterPath, '# 第一章\n\n青铜灯笼在旧钟楼下亮起，密信藏在石砖后。', 'utf8');

    await reindexChapter(registryId, projectDir, 'ch01', {
      resolveModel: () => dummyEmbedModel,
      embedBatch: async (_m, texts) => texts.map(() => [1, ...Array(127).fill(0)]),
    });
    const entryId = chapterEntryId(registryId, 'ch01', 0);

    // Warm the vector store so `captured.stores.has(key) === true` on the next call.
    const warmHits = await searchWriterVectors('青铜灯笼', 'entry', [entryId], 5, {
      projectId: registryId,
    });
    expect(warmHits.map((h) => h.entryId)).toEqual([entryId]);

    // Inject concurrent SQLite owner content_hash withdrawal DURING `await store.search(...)`
    // (strictly after Pass 1 and `await storeFor`, strictly before Pass 2 `hydrateCurrent`).
    const originalSearch = SqliteVecVectorStore.prototype.search;
    let injected = false;
    const spy = vi
      .spyOn(SqliteVecVectorStore.prototype, 'search')
      .mockImplementation(async function (this: SqliteVecVectorStore, ...args) {
        const res = await originalSearch.apply(this, args);
        if (!injected) {
          injected = true;
          getDb()
            .prepare('UPDATE closure_entry SET content_hash = NULL WHERE entry_id = ?')
            .run(entryId);
        }
        return res;
      });

    try {
      const afterWithdrawal = await searchWriterVectors('青铜灯笼', 'entry', [entryId], 5, {
        projectId: registryId,
      });
      expect(injected).toBe(true);
      expect(afterWithdrawal).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('CR-wave-b-1: warm-store searchWriterVectors Pass 2 rejects entry whose disk chapter file changes during await store.search', async () => {
    installSyntheticVectorOwner(vectorDir, { dimension: 128 });
    const chapterPath = path.join(projectDir, 'chapters', 'ch01.md');
    writeFileSync(chapterPath, '# 第一章\n\n青铜灯笼在旧钟楼下亮起，密信藏在石砖后。', 'utf8');

    await reindexChapter(registryId, projectDir, 'ch01', {
      resolveModel: () => dummyEmbedModel,
      embedBatch: async (_m, texts) => texts.map(() => [1, ...Array(127).fill(0)]),
    });
    const entryId = chapterEntryId(registryId, 'ch01', 0);

    // Warm the store first
    const warmHits = await searchWriterVectors('青铜灯笼', 'entry', [entryId], 5, {
      projectId: registryId,
    });
    expect(warmHits.map((h) => h.entryId)).toEqual([entryId]);

    const originalSearch = SqliteVecVectorStore.prototype.search;
    let edited = false;
    const spy = vi
      .spyOn(SqliteVecVectorStore.prototype, 'search')
      .mockImplementation(async function (this: SqliteVecVectorStore, ...args) {
        const res = await originalSearch.apply(this, args);
        if (!edited) {
          edited = true;
          writeFileSync(chapterPath, '# 第一章\n\n内容已在异步检索窗口内被并发覆写。', 'utf8');
        }
        return res;
      });

    try {
      const afterEdit = await searchWriterVectors('青铜灯笼', 'entry', [entryId], 5, {
        projectId: registryId,
      });
      expect(edited).toBe(true);
      expect(afterEdit).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('CR-wave-b-1: searchWriterVectors isolates Pass 2 hydrateMemo across multiple binding_json groups', async () => {
    installSyntheticVectorOwner(vectorDir, { dimension: 128 });
    const chapterPath = path.join(projectDir, 'chapters', 'ch01.md');
    const settingPath = path.join(projectDir, 'settings', 'belltower.md');
    writeFileSync(chapterPath, '# 第一章\n\n钟楼顶层的星盘刻着密语。', 'utf8');
    writeFileSync(
      settingPath,
      '---\nid: belltower\ntitle: 旧钟楼\ntype: location\n---\n\n旧钟楼地窖藏着青铜钥匙。',
      'utf8',
    );

    await reindexChapter(registryId, projectDir, 'ch01', {
      resolveModel: () => dummyEmbedModel,
      embedBatch: async (_m, texts) => texts.map(() => [1, ...Array(127).fill(0)]),
    });
    await reindexSettingMd(projectDir, settingPath, {
      resolveModel: () => dummyEmbedModel,
      embed: async () => [1, ...Array(127).fill(0)],
      resolveSummaryModel: () => null,
    });

    const chEntry = chapterEntryId(registryId, 'ch01', 0);
    const setEntry = settingEntryId(registryId, 'belltower');

    // Confirm two distinct binding_json groups are present and both match when warm.
    const bindings = getDb()
      .prepare(
        'SELECT DISTINCT binding_json FROM closure_vector_payload WHERE entry_id IN (?, ?) AND retired = 0',
      )
      .all(chEntry, setEntry) as Array<{ binding_json: string }>;
    expect(bindings.length).toBeGreaterThanOrEqual(2);

    const warmHits = await searchWriterVectors('旧钟楼', 'entry', [chEntry, setEntry], 5, {
      projectId: registryId,
    });
    expect(new Set(warmHits.map((h) => h.entryId))).toEqual(new Set([chEntry, setEntry]));

    // During the 2nd binding group's `store.search`, mutate the 2nd group's owner content_hash.
    const originalSearch = SqliteVecVectorStore.prototype.search;
    let searchCalls = 0;
    let mutatedEntryId = '';
    const spy = vi
      .spyOn(SqliteVecVectorStore.prototype, 'search')
      .mockImplementation(async function (this: SqliteVecVectorStore, ...args) {
        searchCalls += 1;
        const res = await originalSearch.apply(this, args);
        if (searchCalls === 2 && res.candidates.length > 0) {
          mutatedEntryId = res.candidates[0]!.entryId;
          getDb()
            .prepare('UPDATE closure_entry SET content_hash = ? WHERE entry_id = ?')
            .run('drifted-hash-after-group-1', mutatedEntryId);
        }
        return res;
      });

    try {
      const hits = await searchWriterVectors('旧钟楼', 'entry', [chEntry, setEntry], 5, {
        projectId: registryId,
      });
      expect(searchCalls).toBe(2);
      expect(mutatedEntryId).toBeTruthy();
      // Group 2's mutated entry MUST be rejected; only the untouched group's entry survives.
      expect(hits.map((h) => h.entryId)).not.toContain(mutatedEntryId);
      expect(hits).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('CR-wave-b-2: sourceObserver chapterBytesStatCache and observerRawYamlCache never poison after 50ms+ on racy same-tick overwrites', async () => {
    const work = { namespace: 'project' as const, workId, registryId };
    const chFile = path.join(projectDir, 'chapters', 'racy01.md');
    const bodyA = 'RACY_BODY_AAAA_001';
    const bodyB = 'RACY_BODY_BBBB_001';
    expect(Buffer.byteLength(bodyA, 'utf8')).toBe(Buffer.byteLength(bodyB, 'utf8'));

    writeFileSync(chFile, bodyA, 'utf8');
    const chStatA = statSync(chFile);
    const firstObs = observeSourceLive(projectDir, {
      work,
      domain: 'chapter-file',
      sourceId: 'racy01',
    });
    expect(firstObs.ok).toBe(true);
    if (!firstObs.ok) return;
    expect(firstObs.observation.ref.revision).toBe(sha256(bodyA));

    // Same-tick overwrite: identical length and identical mtime/atime
    writeFileSync(chFile, bodyB, 'utf8');
    utimesSync(chFile, chStatA.atime, chStatA.mtime);

    // Same racy overwrite on project.yaml (updating meta.name with equal byte length)
    const yamlFile = path.join(projectDir, 'project.yaml');
    const yamlA = createEmptyProjectDocument('ObsRacy-AAAA', 'novel');
    yamlA.meta.id = workId;
    saveProject(projectDir, yamlA);
    const yamlStatA = statSync(yamlFile);
    const firstDocObs = observeSourceLive(projectDir, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(firstDocObs.ok).toBe(true);

    const rawYamlA = require('node:fs').readFileSync(yamlFile, 'utf8') as string;
    const rawYamlB = rawYamlA.replace('ObsRacy-AAAA', 'ObsRacy-BBBB');
    expect(Buffer.byteLength(rawYamlB, 'utf8')).toBe(Buffer.byteLength(rawYamlA, 'utf8'));
    writeFileSync(yamlFile, rawYamlB, 'utf8');
    utimesSync(yamlFile, yamlStatA.atime, yamlStatA.mtime);

    // Wait >100ms past both old 50ms and new 100ms racy windows
    await new Promise((resolve) => setTimeout(resolve, 130));

    // Pass an explicit `passCache` so `chapterBytesStatCache` read path is genuinely exercised.
    const secondChObs = observeSourceLive(
      projectDir,
      { work, domain: 'chapter-file', sourceId: 'racy01' },
      undefined,
      createObserveSourceLivePassCache(),
    );
    expect(secondChObs.ok).toBe(true);
    if (!secondChObs.ok) return;
    expect(secondChObs.observation.ref.revision).toBe(sha256(bodyB));

    // Also confirm raw project.yaml cache reflects ObsRacy-BBBB (never poisoned ObsRacy-AAAA)
    const afterYamlRaw = readCachedRawProjectYamlWithSha(projectDir);
    if (afterYamlRaw) {
      expect((afterYamlRaw.doc.meta as { name?: string }).name).toBe('ObsRacy-BBBB');
    }
    const secondDocObs = observeSourceLive(projectDir, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(secondDocObs.ok).toBe(true);
    if (!secondDocObs.ok) return;
    expect(secondDocObs.observation.ref.contentHash).toBe(sha256(rawYamlB));
  });

  it('CR-wave-b-2: vectorIntegration originalFileStatCache prevents racy poisoning and rejects intermediate-directory symlink escape', async () => {
    const subDir = path.join(projectDir, 'settings', 'nested');
    mkdirSync(subDir, { recursive: true });
    const origFile = path.join(subDir, 'lore.md');
    const contentA = 'LORE_CONTENT_AAAA';
    const contentB = 'LORE_CONTENT_BBBB';
    expect(Buffer.byteLength(contentA, 'utf8')).toBe(Buffer.byteLength(contentB, 'utf8'));

    // 1. Racy-write test on originalFileStatCache
    writeFileSync(origFile, contentA, 'utf8');
    const stA = statSync(origFile);
    const sourceA = await captureVectorSource(
      registryId,
      [],
      {
        kind: 'file',
        root: projectDir,
        relative: path.join('settings', 'nested', 'lore.md'),
        digest: vectorDigest(contentA),
      },
      { includeProjectDocument: false },
    );
    expect(sourceA.current()).toBe(true);

    writeFileSync(origFile, contentB, 'utf8');
    utimesSync(origFile, stA.atime, stA.mtime);
    await new Promise((resolve) => setTimeout(resolve, 130));

    // Must observe contentB on disk -> sourceA (expecting contentA) MUST become false!
    expect(sourceA.current()).toBe(false);

    // 2. Intermediate-directory symlink/junction escape test after warm-caching a backdated file
    const past = new Date(Date.now() - 10_000);
    utimesSync(origFile, past, past);
    const sourceB = await captureVectorSource(
      registryId,
      [],
      {
        kind: 'file',
        root: projectDir,
        relative: path.join('settings', 'nested', 'lore.md'),
        digest: vectorDigest(contentB),
      },
      { includeProjectDocument: false },
    );
    // Warm originalFileStatCache on backdated valid file
    expect(sourceB.current()).toBe(true);
    expect(sourceB.current()).toBe(true);

    // Move `settings/nested` outside projectDir (same volume -> same file inode!) and replace
    // `settings/nested` with a directory symlink/junction pointing outside projectDir.
    const outsideDir = path.join(rootDir, 'outside-escaped-nested');
    renameSync(subDir, outsideDir);
    symlinkSync(outsideDir, subDir, process.platform === 'win32' ? 'junction' : 'dir');

    // Must NOT hit originalFileStatCache and bypass realpath containment; must return false!
    expect(sourceB.current()).toBe(false);

    // Double-check qualifyWriterEntries also rejects an entry referencing this escaped proof
    getDb()
      .prepare(
        `INSERT INTO closure_entry
          (entry_id, project_id, source_kind, entry_type, name, body_text, index_text, content_hash, source_proof_json)
         VALUES (?, ?, 'setting_md', 'lore', 'lore', ?, ?, ?, ?)`,
      )
      .run(
        `${registryId}:escaped-lore`,
        registryId,
        contentB,
        contentB,
        'hash-b',
        JSON.stringify({
          work: sourceB.work,
          projectPath: sourceB.projectPath,
          refs: sourceB.refs,
          original: sourceB.original,
          derived: sourceB.derived,
        }),
      );
    const qualified = await qualifyWriterEntries('entry', [`${registryId}:escaped-lore`]);
    expect(qualified).toEqual([]);
  });
});
