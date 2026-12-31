import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  setImmediate as yieldImmediate,
  setTimeout as delayWithSignal,
} from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, initProjectsRoot, revokePath } from '@closure/shell-core/core/pathGuard';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import {
  _resetSdkNwmBackgroundRefreshStateForTests,
  hasPendingSdkNwmPostWriteRefresh,
  scheduleSdkNwmColdStartIfAbsent,
} from '../main/graphRag/applicationProduction';
import {
  beginProjectOpenSession,
  cancelAllProjectOpenSessions,
} from '../main/ipc/projectOpenCoordinator';
import type { SdkNwmApplication } from '../main/graphRag/application';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';

let rootDir = '';
let unhandledRejections: unknown[] = [];

const onUnhandledRejection = (reason: unknown) => {
  unhandledRejections.push(reason);
};

async function flushEventLoopTicks(count = 4, delayMs = 15): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
}

function createFixtureProject(
  name: string,
  cardCount = 8,
  chapterCount = 4,
): { projectDir: string; projectId: string } {
  const projectDir = path.join(rootDir, name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  const record = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });

  const doc = createEmptyProjectDocument(name, 'novel', {
    logline: `${name}-logline`,
    synopsis: `${name}-synopsis`,
  }) as Record<string, unknown>;
  (doc.meta as Record<string, unknown>).project_id = record.projectId;
  doc.asset_cards = Array.from({ length: cardCount }, (_, idx) => ({
    id: `card_${idx + 1}`,
    type: 'character',
    name: `角色${idx + 1}`,
    status: 'active',
    visibility: 'known',
    summary: `测试人物设定卡 ${idx + 1}`,
  }));
  doc.novel = {
    chapters: Array.from({ length: chapterCount }, (_, idx) => {
      const chId = `ch_${String(idx + 1).padStart(3, '0')}`;
      writeFileSync(
        path.join(projectDir, 'chapters', `${chId}.md`),
        `# 第${idx + 1}章\n\n测试正文内容，用于验证取消打开会话时无未捕获 AbortError。`,
        'utf8',
      );
      return {
        id: chId,
        title: `第${idx + 1}章`,
        sort_order: idx,
        status: 'draft',
        sections: [
          {
            id: `${chId}_s1`,
            sort_order: 0,
            content_file: `chapters/${chId}.md`,
            word_count: 32,
          },
        ],
      };
    }),
  };
  saveProject(projectDir, doc as Parameters<typeof saveProject>[1]);
  return { projectDir, projectId: record.projectId };
}

beforeAll(() => {
  rootDir = mkdtempSync(path.join(tmpdir(), 'closure-open-abort-safety-'));
  testState.home = path.join(rootDir, 'home');
  mkdirSync(testState.home, { recursive: true });
  allowPath(rootDir);
  initProjectsRoot(path.join(rootDir, 'Projects'));
  mkdirSync(path.join(rootDir, 'Projects'), { recursive: true });
});

beforeEach(() => {
  unhandledRejections = [];
  process.on('unhandledRejection', onUnhandledRejection);
});

afterEach(async () => {
  cancelAllProjectOpenSessions('test-cleanup');
  _resetSdkNwmBackgroundRefreshStateForTests();
  await flushEventLoopTicks(2, 10);
  process.off('unhandledRejection', onUnhandledRejection);
});

afterAll(() => {
  cancelAllProjectOpenSessions('suite-teardown');
  _resetSdkNwmBackgroundRefreshStateForTests();
  closeDb();
  revokePath(rootDir);
  try {
    rmSync(rootDir, { recursive: true, force: true });
  } catch {
    // Windows best-effort temp cleanup
  }
});

describe('project open abort safety (zero unhandled AbortError rejections)', () => {
  it('aborting reindexAssetCards mid-yield rejects caller cleanly with zero unhandledRejection', async () => {
    const { projectDir } = createFixtureProject('asset-abort-proj', 10, 1);
    const controller = new AbortController();

    const promise = reindexAssetCards(projectDir, { signal: controller.signal });
    // Abort synchronously before the first node:timers/promises setImmediate resolves.
    controller.abort(new Error('project-unwatch'));

    await expect(promise).rejects.toThrow();
    await flushEventLoopTicks(4, 15);
    expect(unhandledRejections).toEqual([]);

    // Queue state must be cleanly released so a subsequent non-aborted reindex succeeds.
    const recovered = await reindexAssetCards(projectDir);
    expect(recovered.orphaned).toBe(0);
    expect(unhandledRejections).toEqual([]);
  });

  it('aborting beginProjectOpenSession via cancelAllProjectOpenSessions mid-Stage-2B emits zero unhandledRejection', async () => {
    const { projectDir, projectId } = createFixtureProject('stage2b-abort-proj', 12, 6);

    for (const abortDelayMs of [0, 1, 5, 15, 30]) {
      const session = beginProjectOpenSession(projectDir, projectId, { stage2DelayMs: 0 });
      if (abortDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, abortDelayMs));
      }
      cancelAllProjectOpenSessions('project-unwatch');
      if (session.stage2Promise) {
        await session.stage2Promise;
      }
      await flushEventLoopTicks(3, 15);
      expect(unhandledRejections).toEqual([]);
    }
  });

  it('aborting scheduleSdkNwmColdStartIfAbsent mid-timers/promises build via cancelAllProjectOpenSessions emits zero unhandledRejection', async () => {
    const { projectDir, projectId } = createFixtureProject('sdknwm-abort-proj', 2, 2);
    const session = beginProjectOpenSession(projectDir, projectId, { stage2DelayMs: 10_000 });

    let buildStartedResolve!: () => void;
    const buildStarted = new Promise<void>((resolve) => {
      buildStartedResolve = resolve;
    });
    let observedAbort = false;

    const fakeApp = {
      read: () => ({
        enabled: true,
        closing: false,
        projects: [{ projectId, phase: 'ready' as const }],
      }),
      ensureProjectReady: async () => undefined,
    } as unknown as SdkNwmApplication;

    const fakeLocalOwner = {
      provider: {
        descriptor: {
          mode: 'local' as const,
          recipeId: 'local-test-recipe-v1',
        },
      },
      assertCurrent: () => undefined,
    } as unknown as VectorIntegrationOwner;

    const scheduled = scheduleSdkNwmColdStartIfAbsent({
      projectPath: projectDir,
      projectId,
      reason: 'project-open:stage2b',
      signal: session.controller.signal,
      debounceMs: 0,
      application: fakeApp,
      publishedEmbeddingOwner: () => fakeLocalOwner,
      hasActiveGeneration: () => false,
      triggerBuild: async ({ signal }) => {
        buildStartedResolve();
        try {
          await yieldImmediate(undefined, signal ? { signal } : undefined);
          await delayWithSignal(500, undefined, signal ? { signal } : undefined);
        } catch (err) {
          if (signal?.aborted) observedAbort = true;
          throw err;
        }
      },
    });

    expect(scheduled).toBe(true);
    await buildStarted;

    cancelAllProjectOpenSessions('renderer-crash-auto-reload');
    await flushEventLoopTicks(4, 15);

    expect(observedAbort).toBe(true);
    expect(hasPendingSdkNwmPostWriteRefresh(projectDir)).toBe(false);
    expect(unhandledRejections).toEqual([]);
  });
});
