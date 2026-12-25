import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_HYDRATION_CHANNELS,
  createDefaultWritingRulesConfig,
} from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({
  homeDir: '',
  handlers: new Map<string, (...args: any[]) => any>(),
  senderProjectById: new Map<number, string>(),
  selfWrites: [] as string[],
  derivedPublishes: [] as Array<{ projectRoot: string; fullPath: string; content?: string }>,
  uiNotifications: [] as Array<Record<string, unknown>>,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.homeDir || os.tmpdir(),
    isPackaged: false,
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      testState.handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      testState.handlers.delete(channel);
    }),
  },
}));

vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  unwatchProjectForPath: vi.fn(),
  registerSelfWrite: vi.fn((filePath: string) => {
    testState.selfWrites.push(path.resolve(filePath));
  }),
}));

vi.mock('../main/ipc/projectFileIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectFileIpc')>();
  return {
    ...actual,
    publishDerivedSourceFileBestEffort: vi.fn(
      async (projectRoot: string, fullPath: string, content?: string) => {
        testState.derivedPublishes.push({
          projectRoot: path.resolve(projectRoot),
          fullPath: path.resolve(fullPath),
          content,
        });
      },
    ),
  };
});

vi.mock('../main/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/core/toolNotify')>();
  return {
    ...actual,
    notifyUI: vi.fn((event: Record<string, unknown>) => {
      testState.uiNotifications.push(event);
    }),
  };
});

import { closeAllDbs } from '../main/db/index';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import {
  clearSenderProjectBootstrapGrants,
  grantSenderProjectBootstrapDir,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import {
  _setAuditRescueRunnerForTest,
  _setClosureUserHomeForTest,
  _setEpisodeBatchReviewerForTest,
  registerWritingRulesAndBatchIpc,
  runAuditRescueForProject,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';

function makeMainEvent(senderId: number): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false, once: vi.fn() },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function seedBook(dir: string, title: string): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument(title, 'novel') as Record<string, any>;
  doc.novel = {
    chapters: [
      {
        id: 'ch01',
        title: '第一章 初始标题',
        sort_order: 0,
        word_count: 5,
        sections: [
          {
            id: 'sec-1',
            title: '正文',
            sort_order: 0,
            content_file: 'chapters/ch01.md',
            word_count: 5,
          },
        ],
      },
    ],
  };
  saveProject(dir, doc as never);
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }), null, 2)}\n`,
    'utf-8',
  );
  writeFileSync(
    path.join(dir, 'chapters', 'ch01.md'),
    '---\ntitle: 第一章\n---\n前文铺垫。这里是敏感原句内容，需要微创转译处理。后文继续推进。',
    'utf-8',
  );
}

describe('Round 20 — Project IPC Sender Binding, Bootstrap Grant & Audit-Rescue Post-Write Sync', () => {
  let tmpRoot = '';
  let projectA = '';
  let projectB = '';
  let newProjectDir = '';
  let showcaseDir = '';

  beforeAll(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-r20-ipc-'));
    testState.homeDir = path.join(tmpRoot, 'home');
    mkdirSync(testState.homeDir, { recursive: true });
    _setClosureUserHomeForTest(testState.homeDir);

    projectA = path.join(tmpRoot, 'book-a');
    projectB = path.join(tmpRoot, 'book-b');
    newProjectDir = path.join(tmpRoot, 'book-new');
    showcaseDir = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');

    seedBook(projectA, '作品A');
    seedBook(projectB, '作品B');
    seedBook(newProjectDir, '新建作品');
    seedBook(showcaseDir, '示范书');

    allowPath(projectA);
    allowPath(projectB);
    allowPath(newProjectDir);
    allowReadableStaticRoot(showcaseDir);

    registerShowcaseSenderProjectResolver((sid) => testState.senderProjectById.get(sid));
    registerProjectIpc();
    registerWritingRulesAndBatchIpc();
  });

  beforeEach(() => {
    testState.senderProjectById.clear();
    testState.selfWrites.length = 0;
    testState.derivedPublishes.length = 0;
    testState.uiNotifications.length = 0;
    clearSenderProjectBootstrapGrants();
    _setAuditRescueRunnerForTest(null);
    _setEpisodeBatchReviewerForTest(null);
  });

  afterAll(() => {
    _setAuditRescueRunnerForTest(null);
    _setEpisodeBatchReviewerForTest(null);
    _setClosureUserHomeForTest(null);
    registerShowcaseSenderProjectResolver(null);
    clearSenderProjectBootstrapGrants();
    revokePath(projectA);
    revokePath(projectB);
    revokePath(newProjectDir);
    revokePath(showcaseDir);
    closeAllDbs();
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows temp dir.
    }
  });

  it('denies cross-project calls on all 8 writingRulesAndBatchHandlers IPCs and project:reconcile-chapters-meta while allowing bound project', async () => {
    const evA = makeMainEvent(101);
    testState.senderProjectById.set(101, projectA);

    const cases: Array<[string, unknown[]]> = [
      ['writing-rules:load', [projectB]],
      [
        'writing-rules:save',
        [
          projectB,
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
        ],
      ],
      ['writing-rules:init-content-mode', [projectB, 'all_ages']],
      ['leader-persona:load-project', [projectB]],
      ['leader-persona:save-project', [projectB, { mode: 'inherit_global' }]],
      ['leader-persona:resolve-effective', [projectB]],
      ['episode-batch-review:run', [projectB, { episodeIds: [] }]],
      ['audit-rescue:run', [projectB, { chapterId: 'ch01' }]],
      [PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta, [projectB]],
    ];

    for (const [channel, args] of cases) {
      const handler = testState.handlers.get(channel);
      expect(handler, `missing handler for ${channel}`).toBeTypeOf('function');
      await expect(handler!(evA, ...args)).rejects.toThrow(/cross-project access denied/i);
    }

    // Same-project reads/writes and global resolve-effective(undefined) succeed.
    await expect(
      testState.handlers.get('writing-rules:load')!(evA, projectA),
    ).resolves.toBeTruthy();
    await expect(
      testState.handlers.get('leader-persona:load-project')!(evA, projectA),
    ).resolves.toBeTruthy();
    await expect(
      testState.handlers.get('leader-persona:resolve-effective')!(evA, projectA),
    ).resolves.toBeTruthy();
    await expect(
      testState.handlers.get('leader-persona:resolve-effective')!(evA, undefined),
    ).resolves.toBeTruthy();
    await expect(
      testState.handlers.get(PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta)!(evA, projectA),
    ).resolves.toMatchObject({ chapters: expect.any(Array) });
  });

  it('allows writing-rules:init-content-mode during NewProjectDialog bootstrap grant on normal sender, but keeps 00000 showcase blocked', async () => {
    const evA = makeMainEvent(202);
    testState.senderProjectById.set(202, projectA);
    const initHandler = testState.handlers.get('writing-rules:init-content-mode')!;

    // Without bootstrap grant, cross-project init is denied.
    await expect(initHandler(evA, newProjectDir, 'all_ages')).rejects.toThrow(
      /cross-project access denied/i,
    );

    // With bootstrap grant issued by project:create-directory, NewProjectDialog init succeeds before watchProject.
    grantSenderProjectBootstrapDir(evA, newProjectDir);
    await expect(initHandler(evA, newProjectDir, 'all_ages')).resolves.toMatchObject({
      ok: true,
      rules: { bookDistributionProfile: 'public_serialized' },
    });

    // Showcase 00000 sender MUST NEVER be allowed to write even with a bootstrap grant.
    const evShowcase = makeMainEvent(203);
    testState.senderProjectById.set(203, showcaseDir);
    grantSenderProjectBootstrapDir(evShowcase, newProjectDir);
    await expect(initHandler(evShowcase, newProjectDir, 'all_ages')).rejects.toThrow(
      /showcase-sandbox-readonly|cross-project access denied/i,
    );
  });

  it('synchronizes self-write guard, chapter word_count metadata, DerivedIndexBus, and UI chapter:changed when audit-rescue:run writes to disk', async () => {
    const originalAnchor = '这里是敏感原句内容，需要微创转译处理';
    const replacementText = '此处已改为克制含蓄的叙事描写并保持完整节奏与张力';
    _setAuditRescueRunnerForTest(async ({ chapterText }) => {
      const startOffset = chapterText.indexOf(originalAnchor);
      expect(startOffset).toBeGreaterThanOrEqual(0);
      return {
        anchors: [
          {
            spanId: 'span-1',
            startOffset,
            endOffset: startOffset + originalAnchor.length,
            originalText: originalAnchor,
            riskLevel: 'high_redline',
            matchedTerms: ['敏感原句'],
            reason: 'test-anchor',
          },
        ],
        candidates: [
          {
            candidateId: 'cand-1',
            spanId: 'span-1',
            strategy: 'imagery_metaphor',
            replacementText,
            lengthRatio: replacementText.length / originalAnchor.length,
            redlineHitsAfter: 0,
            rationale: 'keep flow',
          },
        ],
      };
    });

    const outcome = await runAuditRescueForProject(projectA, {
      chapterId: 'ch01',
      applyToChapter: true,
      preserveWordCount: false,
      selectedCandidateIds: ['cand-1'],
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.appliedToDisk).toBe(true);

    const chapterPath = path.resolve(projectA, 'chapters', 'ch01.md');
    const writtenText = readFileSync(chapterPath, 'utf-8');
    expect(writtenText).toContain(replacementText);

    // 1. registerSelfWrite registered the chapter file path.
    expect(testState.selfWrites).toContain(chapterPath);

    // 2. syncChapterMetaInProjectDocumentUnlocked updated project.yaml word_count inside the existing lock without deadlocking.
    const updatedDoc = loadProject(projectA) as Record<string, any>;
    const updatedChapter = updatedDoc.novel.chapters.find((c: any) => c.id === 'ch01');
    expect(updatedChapter.word_count).toBeGreaterThan(5);
    expect(updatedChapter.sections[0].word_count).toBe(updatedChapter.word_count);

    // 3. Lazy publishDerivedSourceFileBestEffort ran with the written chapter.
    expect(testState.derivedPublishes).toContainEqual({
      projectRoot: path.resolve(projectA),
      fullPath: chapterPath,
      content: writtenText,
    });

    // 4. notifyUI emitted chapter:changed for ch01.
    expect(testState.uiNotifications).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectA,
      chapterId: 'ch01',
    });
  });
});
