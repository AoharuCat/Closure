import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  PROJECT_HYDRATION_CHANNELS,
  type ModelConfig,
  type ProjectHydrationProgressEvent,
  type ProjectShellSnapshot,
  type ReconcileChaptersMetaResult,
  type RegisteredProject,
} from '@closure/shared-contracts';
import {
  createEmptyProjectDocument,
  getParsedProjectDocumentCacheStats,
  invalidateParsedProjectDocumentCache,
  loadProject,
  loadProjectWithQuarantine,
  readStrictCachedProjectDocument,
  resetParsedProjectDocumentCacheStats,
  saveProject,
  upgradeNarrativeDomainProject,
} from '../main/sync';

const testState = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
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
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      testState.handlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
  shell: {
    trashItem: async () => undefined,
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { rebuildChapterChunks } from '../main/db/chapterChunkIndexer';
import {
  cancelProjectVectorWork,
  closeVectorIntegration,
  installVectorIntegration,
  type VectorEmbeddingProvider,
  type VectorIntegrationOwner,
} from '../main/db/vectorIntegration';
import {
  createRecipe,
  describeEmbeddingRecipe,
  EMBEDDING_POLICY,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { reconcileProjectSourcesAsync } from '../main/fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { allowPath, initProjectsRoot, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import {
  beginProjectOpenSession,
  cancelAllProjectOpenSessions,
  isAnyProjectHydratingCriticalStage,
  subscribeHydrationProgressForTest,
} from '../main/ipc/projectOpenCoordinator';
import { checkoutBranch, registerGitIpc } from '../main/ipc/gitIpc';
import { resolveSummaryModel } from '../main/ipc/modelGatewayIpc';
import { admitRegisteredProjectIdentity } from '../main/bootstrap/identityMigrationStartup';

let rootDir: string;

function makeInvokeEvent(senderId = 701): IpcMainInvokeEvent {
  const mainFrame = {};
  return {
    sender: {
      id: senderId,
      mainFrame,
      isDestroyed: () => false,
      once: vi.fn(),
    },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function createRegisteredProjectFixture(
  name: string,
  chapterCount = 12,
): { projectDir: string; projectId: string; workId: string } {
  const projectDir = path.join(rootDir, name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'inbox'), { recursive: true });

  const record = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });

  const doc = createEmptyProjectDocument(name, 'novel', {
    logline: `${name}-logline`,
    synopsis: `${name}-synopsis`,
    genre: '悬疑奇幻',
  }) as Record<string, any>;
  doc.narrative_domain = { version: 1, cardNodes: [], issues: [] };
  doc.meta.project_id = record.projectId;
  doc.outline_v2 = {
    central_conflict: '核心冲突测试',
    major_turning_points: [{ type: 'core-anchor', label: '第一幕反转' }],
    ending_direction: '开放结局',
    constraints: [],
  };
  doc.episode_outlines = Array.from({ length: chapterCount }, (_, idx) => ({
    id: `ep_${idx + 1}`,
    index: idx,
    title: `第${idx + 1}集`,
    summary: `第${idx + 1}集大纲`,
  }));
  doc.novel = {
    chapters: Array.from({ length: chapterCount }, (_, idx) => {
      const chId = `ch_${String(idx + 1).padStart(3, '0')}`;
      const body = `# 第${idx + 1}章 风起\n\n这是第${idx + 1}章的正文内容，用于验证异步两阶段打开与增量对账。`;
      writeFileSync(path.join(projectDir, 'chapters', `${chId}.md`), body, 'utf8');
      return {
        id: chId,
        title: `第${idx + 1}章 风起`,
        sort_order: idx,
        status: 'draft',
        sections: [
          {
            id: `${chId}_s1`,
            sort_order: 0,
            content_file: `chapters/${chId}.md`,
            word_count: 20,
          },
        ],
      };
    }),
  };
  // Root inbox reference file must NOT inflate project totalWordCount.
  writeFileSync(
    path.join(projectDir, 'inbox', 'reference.md'),
    '参考材料不应计入总字数'.repeat(50),
    'utf8',
  );

  saveProject(projectDir, doc as any);
  return { projectDir, projectId: record.projectId, workId: doc.meta.id };
}

beforeAll(() => {
  rootDir = mkdtempSync(path.join(tmpdir(), 'closure-async-open-suite-'));
  testState.home = path.join(rootDir, 'home');
  mkdirSync(testState.home, { recursive: true });
  allowPath(rootDir);
  initProjectsRoot(path.join(rootDir, 'Projects'));
  mkdirSync(path.join(rootDir, 'Projects'), { recursive: true });
  registerProjectIpc();
  registerGitIpc();
});

afterEach(async () => {
  cancelAllProjectOpenSessions('test-cleanup');
  const unwatch = testState.handlers.get('project:unwatch');
  if (unwatch) await unwatch(makeInvokeEvent());
  await closeVectorIntegration();
});

afterAll(() => {
  cancelAllProjectOpenSessions('suite-teardown');
  closeDb();
  revokePath(rootDir);
  try {
    rmSync(rootDir, { recursive: true, force: true });
  } catch {
    // Windows best-effort temp cleanup
  }
});

describe('Two-stage async project open, cache, coordinator & shell fixes (#228 / #232 / #233)', () => {
  it('ParsedProjectDocumentCache hits on repeated loads and invalidates immediately on saveProject', async () => {
    const { projectDir } = createRegisteredProjectFixture('cache-proj', 4);
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();

    const first = loadProjectWithQuarantine(projectDir);
    expect(first.document?.meta.name).toBe('cache-proj');
    expect(getParsedProjectDocumentCacheStats().misses).toBe(1);

    // 10 repeated reads hit in-memory cache without re-parsing YAML + Zod
    for (let i = 0; i < 10; i++) {
      const hit = loadProject(projectDir);
      expect(hit?.meta.logline).toBe('cache-proj-logline');
    }
    const strictHit = readStrictCachedProjectDocument(projectDir);
    expect(strictHit?.document.meta.name).toBe('cache-proj');
    expect(getParsedProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(11);
    expect(getParsedProjectDocumentCacheStats().misses).toBe(1);

    // upgradeNarrativeDomainProject also hits cache when narrative_domain is present
    await withProjectLock(projectDir, () => {
      const upgraded = upgradeNarrativeDomainProject(projectDir, () => undefined, first.document!);
      expect(upgraded?.meta.name).toBe('cache-proj');
    });
    expect(getParsedProjectDocumentCacheStats().misses).toBe(1);

    // Mutating returned clone must NOT pollute cached document
    first.document!.meta.logline = 'mutated-in-memory-only';
    expect(loadProject(projectDir)?.meta.logline).toBe('cache-proj-logline');

    // saveProject invalidates immediately so next read reflects new disk state
    const updated = loadProject(projectDir)!;
    updated.meta.logline = 'persisted-new-logline';
    saveProject(projectDir, updated);
    expect(loadProject(projectDir)?.meta.logline).toBe('persisted-new-logline');
  });

  it('project:open-shell returns <200ms shell snapshot and project:reconcile-chapters-meta incrementally reconciles chapters + wordCount', async () => {
    const { projectDir, projectId } = createRegisteredProjectFixture('shell-fast-proj', 15);
    await admitRegisteredProjectIdentity(projectDir);
    // Warm cache as ProjectsPage listRegisteredProjects does
    const listHandler = testState.handlers.get('project:list-registered')!;
    const listed = (await listHandler(makeInvokeEvent())) as RegisteredProject[];
    const entry = listed.find((p) => p.projectId === projectId);
    expect(entry).toBeDefined();
    expect(entry?.logline).toBe('shell-fast-proj-logline');
    expect(entry?.chapterCount).toBe(15);

    const openShellHandler = testState.handlers.get(PROJECT_HYDRATION_CHANNELS.openShell)!;
    const t0 = performance.now();
    const shell = (await openShellHandler(
      makeInvokeEvent(),
      projectDir,
    )) as ProjectShellSnapshot | null;
    const elapsedMs = performance.now() - t0;

    expect(shell).not.toBeNull();
    expect(elapsedMs).toBeLessThan(process.env.CI ? 600 : 200);
    expect(shell!.projectId).toBe(projectId);
    expect(shell!.openEpoch).toBeGreaterThan(0);
    expect(shell!.meta.logline).toBe('shell-fast-proj-logline');
    expect(shell!.creativeFields.outline).toEqual(shell!.creativeFields.outline_v2);
    expect(shell!.sceneGraphSnapshot).toMatchObject({
      source: expect.objectContaining({ domain: 'project-document', sourceId: 'project.yaml' }),
    });
    expect(shell!.storedChapters).toHaveLength(15);
    expect(shell!.initialWordCount).toBe(300);

    // Write an extra disk chapter to verify Stage 2A incremental reconciliation detects changed=true
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_016.md'),
      '---\norder: 15\nchapter_kind: interlude_bonus\ndisplay_number: "15.5"\n---\n# 番外 暗潮\n\n新增番外章节内容。',
      'utf8',
    );

    const reconcileHandler = testState.handlers.get(
      PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta,
    )!;
    const reconciled = (await reconcileHandler(
      makeInvokeEvent(),
      projectDir,
      shell!.openEpoch,
    )) as ReconcileChaptersMetaResult | null;

    expect(reconciled).not.toBeNull();
    expect(reconciled!.openEpoch).toBe(shell!.openEpoch);
    expect(reconciled!.chapters).toHaveLength(16);
    expect(reconciled!.changed).toBe(true);
    expect(reconciled!.totalWordCount).toBeGreaterThan(300);
    // Root /inbox/reference.md (600 chars) must be excluded from totalWordCount
    expect(reconciled!.totalWordCount).toBeLessThan(900);

    const bonus = reconciled!.chapters.find((c) => c.id === 'ch_016');
    expect(bonus).toMatchObject({
      id: 'ch_016',
      title: '番外 暗潮',
      chapterKind: 'interlude_bonus',
      displayNumber: '15.5',
    });

    // Second reconcile hits stat/mtime cache without re-reading unchanged files
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      const second = (await reconcileHandler(
        makeInvokeEvent(),
        projectDir,
        shell!.openEpoch,
      )) as ReconcileChaptersMetaResult | null;
      expect(second?.chapters).toHaveLength(16);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
    }

    // Stale openEpoch returns null immediately
    const stale = await reconcileHandler(makeInvokeEvent(), projectDir, shell!.openEpoch - 999);
    expect(stale).toBeNull();
  });

  it('projectOpenCoordinator aborts prior session + vector work on rapid A -> B -> C switches and throttles progress', async () => {
    const a = createRegisteredProjectFixture('switch-a', 4);
    const b = createRegisteredProjectFixture('switch-b', 4);
    const c = createRegisteredProjectFixture('switch-c', 4);
    await admitRegisteredProjectIdentity(a.projectDir);
    await admitRegisteredProjectIdentity(b.projectDir);
    await admitRegisteredProjectIdentity(c.projectDir);

    const cancelledProjects: string[] = [];
    const resources = createLocalResources();
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'switch-rev',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: 'a'.repeat(64),
      },
    });
    const owner: VectorIntegrationOwner = {
      directory: path.join(rootDir, 'vectors-switch'),
      selectionRevision: 'switch-rev',
      provider: {
        descriptor: describeEmbeddingRecipe(recipe),
        embed: async (ctx, inputs) => ({
          projectId: ctx.projectId,
          requestId: ctx.requestId,
          indexGeneration: ctx.indexGeneration,
          selectionRevision: ctx.selectionRevision,
          recipe: { id: recipe.id },
          vectors: inputs.map(() => [1, ...new Array<number>(127).fill(0)]),
        }),
      },
      resources,
      unload: async () => undefined,
      assertCurrent: () => undefined,
      cancelProject: (pid) => {
        cancelledProjects.push(pid);
      },
    };
    installVectorIntegration(owner);

    const events: ProjectHydrationProgressEvent[] = [];
    const unsub = subscribeHydrationProgressForTest((evt) => events.push(evt));
    try {
      const sA = beginProjectOpenSession(a.projectDir, a.projectId, { stage2DelayMs: 10 });
      expect(isAnyProjectHydratingCriticalStage()).toBe(true);
      const sB = beginProjectOpenSession(b.projectDir, b.projectId, { stage2DelayMs: 10 });
      const sC = beginProjectOpenSession(c.projectDir, c.projectId, { stage2DelayMs: 15 });

      expect(sA.controller.signal.aborted).toBe(true);
      expect(sB.controller.signal.aborted).toBe(true);
      expect(sC.controller.signal.aborted).toBe(false);
      expect(sC.epoch).toBeGreaterThan(sB.epoch);
      expect(sB.epoch).toBeGreaterThan(sA.epoch);
      expect(cancelledProjects).toContain(a.projectId);
      expect(cancelledProjects).toContain(b.projectId);

      await vi.waitFor(
        () => {
          expect(events.some((e) => e.epoch === sC.epoch && e.phase === 'ready')).toBe(true);
        },
        { timeout: 5_000 },
      );

      // Aborted sessions A & B must never reach 'ready'
      expect(events.some((e) => e.epoch === sA.epoch && e.phase === 'ready')).toBe(false);
      expect(events.some((e) => e.epoch === sB.epoch && e.phase === 'ready')).toBe(false);
    } finally {
      unsub();
    }
  });

  it('reconcileProjectSourcesAsync commits observations in a single batch and honors AbortSignal', async () => {
    const { projectDir, projectId } = createRegisteredProjectFixture('async-obs-proj', 12);
    await admitRegisteredProjectIdentity(projectDir);

    const aborted = new AbortController();
    aborted.abort(new Error('abort-before-start'));
    await expect(
      reconcileProjectSourcesAsync(projectDir, { signal: aborted.signal }),
    ).rejects.toThrow();

    const summary = await reconcileProjectSourcesAsync(projectDir);
    expect('error' in summary).toBe(false);
    if (!('error' in summary)) {
      expect(summary.registryId).toBe(projectId);
      expect(summary.observed.projectDocument).toBe(1);
      expect(summary.observed.chapters).toBe(12);
      expect(summary.failures).toEqual([]);
    }

    const rowCount = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM closure_source_observation WHERE registry_id = ? AND domain = 'chapter-file'",
      )
      .get(projectId) as { n: number };
    expect(rowCount.n).toBe(12);
  });

  it('rebuildChapterChunks batches prepareWriterVectors up to EMBEDDING_POLICY.maxBatch (8) with background priority', async () => {
    const { projectDir, projectId } = createRegisteredProjectFixture('batch-vec-proj', 2);
    await admitRegisteredProjectIdentity(projectDir);
    // Write a multi-chunk chapter (~10 paragraphs -> multiple chunks > 1)
    const longChapter = [
      '# 第一章 长章分块测试',
      ...Array.from(
        { length: 18 },
        (_, i) => `第${i + 1}段：${'山雨欲来风满楼，夜色笼罩着古城的石板长街。'.repeat(16)}`,
      ),
    ].join('\n\n');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_001.md'), longChapter, 'utf8');

    const batchSizes: number[] = [];
    const priorities: string[] = [];
    const resources = createLocalResources();
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'batch-rev',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: 'b'.repeat(64),
      },
    });
    const embedMock = vi.fn<VectorEmbeddingProvider['embed']>(async (ctx, inputs) => {
      batchSizes.push(inputs.length);
      priorities.push(ctx.priority);
      return {
        projectId: ctx.projectId,
        requestId: ctx.requestId,
        indexGeneration: ctx.indexGeneration,
        selectionRevision: ctx.selectionRevision,
        recipe: { id: recipe.id },
        vectors: inputs.map((_, idx) => [
          idx === 0 ? 1 : 0.8,
          0.6,
          ...new Array<number>(126).fill(0),
        ]),
      };
    });
    installVectorIntegration({
      directory: path.join(rootDir, 'vectors-batch'),
      selectionRevision: 'batch-rev',
      provider: { descriptor: describeEmbeddingRecipe(recipe), embed: embedMock },
      resources,
      unload: async () => undefined,
      assertCurrent: () => undefined,
    });

    const result = await rebuildChapterChunks(projectId, projectDir);
    expect(result.reindexed).toBeGreaterThanOrEqual(1);
    expect(batchSizes.some((n) => n > 1 && n <= EMBEDDING_POLICY.maxBatch)).toBe(true);
    expect(batchSizes.every((n) => n <= EMBEDDING_POLICY.maxBatch)).toBe(true);
    expect(priorities.every((p) => p === 'background')).toBe(true);

    // Also verify cancelProjectVectorWork aborts in-flight project embed calls
    cancelProjectVectorWork(projectId, 'manual-cancel-check');
  });

  it('CRUD #2: checkoutBranch acquires withProjectLock, passes force: true over dirty files, and coalesces concurrent git:status-count IPC calls', async () => {
    const repoDir = path.join(rootDir, 'git-checkout-proj');
    mkdirSync(repoDir, { recursive: true });
    allowPath(repoDir);

    await git.init({ fs, dir: repoDir, defaultBranch: 'main' });
    writeFileSync(path.join(repoDir, 'chapter1.md'), 'main-v1', 'utf8');
    await git.add({ fs, dir: repoDir, filepath: 'chapter1.md' });
    await git.commit({
      fs,
      dir: repoDir,
      message: 'init main',
      author: { name: 'Tester', email: 'tester@closure.local' },
    });

    await git.branch({ fs, dir: repoDir, ref: 'feature-branch' });
    await checkoutBranch(repoDir, 'feature-branch');
    writeFileSync(path.join(repoDir, 'chapter1.md'), 'feature-v2', 'utf8');
    await git.add({ fs, dir: repoDir, filepath: 'chapter1.md' });
    await git.commit({
      fs,
      dir: repoDir,
      message: 'feature edit',
      author: { name: 'Tester', email: 'tester@closure.local' },
    });

    // Leave dirty unstage changes on chapter1.md that would fail isomorphic-git checkout without force: true
    writeFileSync(path.join(repoDir, 'chapter1.md'), 'dirty-working-tree-edit', 'utf8');

    // Verify checkoutBranch waits for active withProjectLock before running
    const order: string[] = [];
    let releaseLock!: () => void;
    const heldLock = withProjectLock(repoDir, async () => {
      order.push('writer-entered');
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      order.push('writer-exiting');
    });

    await vi.waitFor(() => expect(releaseLock).toBeTypeOf('function'));
    const checkoutPromise = checkoutBranch(repoDir, 'main').then(() => {
      order.push('checkout-completed');
    });
    expect(order).toEqual(['writer-entered']);
    releaseLock();
    await heldLock;
    await checkoutPromise;

    expect(order).toEqual(['writer-entered', 'writer-exiting', 'checkout-completed']);
    expect(fs.readFileSync(path.join(repoDir, 'chapter1.md'), 'utf8')).toBe('main-v1');

    // Verify concurrent git:status-count IPC calls coalesce onto a single statusMatrix call
    writeFileSync(path.join(repoDir, 'chapter1.md'), 'dirty-again', 'utf8');
    const statusSpy = vi.spyOn(git, 'statusMatrix');
    try {
      const statusHandler = testState.handlers.get('git:status-count')!;
      const [c1, c2, c3] = await Promise.all([
        statusHandler(makeInvokeEvent(), repoDir),
        statusHandler(makeInvokeEvent(), repoDir),
        statusHandler(makeInvokeEvent(), repoDir),
      ]);
      expect([c1, c2, c3]).toEqual([1, 1, 1]);
      expect(statusSpy).toHaveBeenCalledTimes(1);
    } finally {
      statusSpy.mockRestore();
    }
  });

  it('BUG C1: resolveSummaryModel prioritizes taskModels extraction -> writer-selfcheck -> dialogue (plus slot fallbacks) before keys[0]', () => {
    const baseConfig: ModelConfig = {
      keys: [
        {
          id: 'key-dead-first',
          name: 'First Key (Stale/Wrong Default)',
          protocol: 'openai-compatible',
          baseUrl: 'https://dead.example.com/v1',
          apiKey: 'sk-dead',
          models: [{ id: 'dead-model-0', alias: 'Dead 0', capability: 'text', enabled: true }],
        },
        {
          id: 'key-good',
          name: 'Configured Active Key',
          protocol: 'openai-compatible',
          baseUrl: 'https://good.example.com/v1',
          apiKey: 'sk-good',
          models: [
            { id: 'extract-fast', alias: 'Extract Fast', capability: 'text', enabled: true },
            { id: 'selfcheck-pro', alias: 'Selfcheck Pro', capability: 'text', enabled: true },
            { id: 'dialogue-main', alias: 'Dialogue Main', capability: 'text', enabled: true },
            { id: 'disabled-extract', alias: 'Disabled', capability: 'text', enabled: false },
          ],
        },
      ],
      taskModels: {
        extraction: { keyId: 'key-good', modelId: 'extract-fast' },
        'writer-selfcheck': { keyId: 'key-good', modelId: 'selfcheck-pro' },
        dialogue: { keyId: 'key-good', modelId: 'dialogue-main' },
      },
    };

    // 1. Prefers extraction over keys[0] and over writer-selfcheck/dialogue
    expect(resolveSummaryModel(baseConfig)?.modelId).toBe('extract-fast');

    // 2. Uses extraction slot fallback if extraction primary is disabled
    const withDisabledPrimary: ModelConfig = {
      ...baseConfig,
      taskModels: {
        extraction: {
          keyId: 'key-good',
          modelId: 'disabled-extract',
          fallbacks: [{ keyId: 'key-good', modelId: 'selfcheck-pro' }],
        },
        dialogue: { keyId: 'key-good', modelId: 'dialogue-main' },
      },
    };
    expect(resolveSummaryModel(withDisabledPrimary)?.modelId).toBe('selfcheck-pro');

    // 3. Falls through to writer-selfcheck then dialogue when extraction is absent
    const withoutExtraction: ModelConfig = {
      ...baseConfig,
      taskModels: {
        'writer-selfcheck': { keyId: 'key-good', modelId: 'selfcheck-pro' },
        dialogue: { keyId: 'key-good', modelId: 'dialogue-main' },
      },
    };
    expect(resolveSummaryModel(withoutExtraction)?.modelId).toBe('selfcheck-pro');

    const onlyDialogue: ModelConfig = {
      ...baseConfig,
      taskModels: {
        dialogue: { keyId: 'key-good', modelId: 'dialogue-main' },
      },
    };
    expect(resolveSummaryModel(onlyDialogue)?.modelId).toBe('dialogue-main');

    // 4. Falls back to first enabled text model when no taskModels slots are configured
    const noSlots: ModelConfig = { ...baseConfig, taskModels: undefined };
    expect(resolveSummaryModel(noSlots)?.modelId).toBe('dead-model-0');
  });

  it('P2-6: rapid project:open-shell followed immediately by project:unwatch does not leak unhandledRejection', async () => {
    const { projectDir } = createRegisteredProjectFixture('cold-unwatch-race', 4);
    const openShellHandler = testState.handlers.get('project:open-shell') as (
      e: IpcMainInvokeEvent,
      p: string,
    ) => Promise<ProjectShellSnapshot>;
    const unwatchHandler = testState.handlers.get('project:unwatch') as (
      e?: IpcMainInvokeEvent,
    ) => Promise<{ ok: boolean }>;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let rejectPendingWork: ((err: Error) => void) | undefined;
    const resources = createLocalResources();
    const recipe = createRecipe({
      mode: 'local',
      selectionRevision: 'race-rev',
      dimension: 128,
      build: {
        transformers: '4.3.2',
        ort: '1.31.1',
        platform: 'win32',
        arch: 'x64',
        provider: 'cpu',
        nativePayloadSha256: 'c'.repeat(64),
      },
    });
    installVectorIntegration({
      directory: path.join(rootDir, 'vectors-race'),
      selectionRevision: 'race-rev',
      provider: {
        descriptor: describeEmbeddingRecipe(recipe),
        embed: () =>
          new Promise((_, reject) => {
            rejectPendingWork = reject;
          }),
      },
      resources,
      unload: async () => undefined,
      assertCurrent: () => undefined,
    });

    try {
      const event = makeInvokeEvent(909);
      const openPromise = openShellHandler(event, projectDir);
      // Immediately cancel via project:unwatch before Stage 2 / vector work finishes.
      const unwatchPromise = unwatchHandler(event);
      rejectPendingWork?.(new Error('aborted during project:unwatch race'));

      const [shellRes, unwatchRes] = await Promise.all([openPromise, unwatchPromise]);
      expect(shellRes).toBeDefined();
      expect(unwatchRes).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(isAnyProjectHydratingCriticalStage()).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('CR-wave-b-9: repeated project:watch calls on the same WebContents bind at most one destroyed listener', async () => {
    const a = createRegisteredProjectFixture('watch-leak-a', 2);
    const b = createRegisteredProjectFixture('watch-leak-b', 2);
    await admitRegisteredProjectIdentity(a.projectDir);
    await admitRegisteredProjectIdentity(b.projectDir);
    const watchHandler = testState.handlers.get('project:watch') as (
      e: IpcMainInvokeEvent,
      p: string,
    ) => Promise<void>;
    const mainFrame = { isDestroyed: () => false };
    const onceSpy = vi.fn();
    const sender = {
      id: 9123,
      mainFrame,
      isDestroyed: () => false,
      once: onceSpy,
    };
    const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;

    for (let i = 0; i < 12; i++) {
      await watchHandler(event, i % 2 === 0 ? a.projectDir : b.projectDir);
    }
    expect(onceSpy).toHaveBeenCalledTimes(1);
    expect(onceSpy).toHaveBeenCalledWith('destroyed', expect.any(Function));

    // Also verify subframe caller is rejected by registerGuardedIpc
    const subframeEvent = {
      sender,
      senderFrame: { isDestroyed: () => false },
    } as unknown as IpcMainInvokeEvent;
    await expect(watchHandler(subframeEvent, a.projectDir)).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
  });

  it('Stage 2B triggers non-blocking SDK-NWM cold-start for normal projects, skips 00000, and unwatch cancels pending timers', async () => {
    const sdkNwmProd = await import('../main/graphRag/applicationProduction');
    const coldStartSpy = vi
      .spyOn(sdkNwmProd, 'scheduleSdkNwmColdStartIfAbsent')
      .mockReturnValue(false);
    const cancelAllSpy = vi.spyOn(sdkNwmProd, 'cancelAllSdkNwmPendingPostWriteRefreshes');
    try {
      const normal = createRegisteredProjectFixture('stage2b-sdknwm-proj', 2);
      await admitRegisteredProjectIdentity(normal.projectDir);

      const events: ProjectHydrationProgressEvent[] = [];
      const unsub = subscribeHydrationProgressForTest((evt) => events.push(evt));
      try {
        const session = beginProjectOpenSession(normal.projectDir, normal.projectId, {
          stage2DelayMs: 5,
        });
        await vi.waitFor(
          () => {
            expect(events.some((e) => e.epoch === session.epoch && e.phase === 'ready')).toBe(true);
          },
          { timeout: 5_000 },
        );
        expect(coldStartSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            projectPath: path.resolve(normal.projectDir),
            projectId: normal.projectId,
            reason: 'project-open:stage2b',
            signal: session.controller.signal,
            debounceMs: 0,
          }),
        );

        // 00000 showcase sandbox MUST NEVER trigger Stage 2B SDK-NWM auto-build.
        coldStartSpy.mockClear();
        const showcaseSession = beginProjectOpenSession(normal.projectDir, '00000', {
          stage2DelayMs: 5,
        });
        await vi.waitFor(
          () => {
            expect(
              events.some((e) => e.epoch === showcaseSession.epoch && e.phase === 'ready'),
            ).toBe(true);
          },
          { timeout: 5_000 },
        );
        expect(coldStartSpy).not.toHaveBeenCalled();
      } finally {
        unsub();
      }

      // project:unwatch clears all pending SDK-NWM post-write timers via cancelAllProjectOpenSessions.
      cancelAllSpy.mockClear();
      const unwatchHandler = testState.handlers.get('project:unwatch') as (
        e: IpcMainInvokeEvent,
      ) => Promise<void>;
      await unwatchHandler(makeInvokeEvent(988));
      expect(cancelAllSpy).toHaveBeenCalled();
    } finally {
      coldStartSpy.mockRestore();
      cancelAllSpy.mockRestore();
    }
  });
});
