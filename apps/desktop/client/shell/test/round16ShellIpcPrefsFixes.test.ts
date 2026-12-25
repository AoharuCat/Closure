import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LintApplyFixResult,
  LintClassifyResult,
  LintFullReport,
  LintScanFullResult,
  UserPreferencesConfig,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '../main/bootstrap/closureUserDirs';
import { rmBestEffort } from './rmBestEffort';

const {
  handle,
  safeStorage,
  getLintEngine,
  aggregateFullReport,
  writeLintChapterLedger,
  projectLintReportForL2,
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
  runRoutedNativeOneShot,
  runOptionalDecision,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  getLintEngine: vi.fn(),
  aggregateFullReport: vi.fn(),
  writeLintChapterLedger: vi.fn(async () => true),
  projectLintReportForL2: vi.fn(),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
  assignmentFallbackChain: vi.fn(() => undefined),
  runRoutedNativeOneShot: vi.fn(),
  runOptionalDecision: vi.fn(),
}));

const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'closure-r16-shell-ipc-'));
const TEST_HOME = path.join(TEST_ROOT, 'home');
const USER_DATA_DIR = path.join(TEST_ROOT, 'userData');
mkdirSync(TEST_HOME, { recursive: true });
mkdirSync(USER_DATA_DIR, { recursive: true });

vi.spyOn(os, 'homedir').mockReturnValue(TEST_HOME);

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => USER_DATA_DIR),
  },
  ipcMain: { handle },
  safeStorage,
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  getLintEngine,
  aggregateFullReport,
  writeLintChapterLedger,
  projectLintReportForL2,
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
}));

vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot,
  deriveOneShotRequestId: (input: { source: string; invocationKey: string; attempt: number }) =>
    `oneshot:${input.source}:${input.invocationKey}#${input.attempt}`,
  mapThinkingControlToNative: (thinking?: { level: string }) =>
    thinking?.level === 'custom' ? undefined : thinking?.level,
  oneShotResultToTextResponse: (result: unknown) => result,
}));

vi.mock('../main/model/optionalDecisionRunner', () => ({
  runOptionalDecision,
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>()),
  resolveOrdinaryRunPlan: () => ({ planId: 'r16-plan' }),
}));

vi.mock('../main/ipc/gitIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/gitIpc')>()),
  commitProjectCreateNode: vi.fn(),
}));

import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { persistCandidateTitlesForChapter } from '../main/ipc/closureChainIpc';
import { registerImportedChapterUnderLock } from '../main/ipc/projectMetaIpc';
import { registerLintIpc } from '../main/ipc/lintIpc';
import { registerConfigIpc } from '../main/ipc/configIpc';

function makeMainFrameEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    mainFrame,
    isDestroyed: () => false,
  });
  return { sender, senderFrame: mainFrame };
}

function createFakeLintEngine() {
  return {
    upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
    scanText: vi.fn((text: string, opts: { chapterId: string }) => ({
      chapterId: opts.chapterId,
      issues: [],
      densityIssues: [],
      summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: text.length },
      upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
    })),
    filterByReview: vi.fn((report: unknown) => report),
    projectAutoFixes: vi.fn(({ text }: { text: string }) => ({
      patches: [],
      fixedText: text,
      changed: false,
    })),
  };
}

describe('Round 16 Shell IPC / CAS / Preferences fixes', () => {
  const allowedDirs: string[] = [];
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

  beforeAll(() => {
    handle.mockReset();
    registerLintIpc();
    registerConfigIpc();
    for (const [channel, fn] of handle.mock.calls) {
      handlers.set(
        channel as string,
        fn as (event: unknown, ...args: unknown[]) => Promise<unknown>,
      );
    }
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    for (const dir of allowedDirs.splice(0)) {
      revokePath(dir);
    }
  });

  afterAll(() => {
    rmBestEffort(TEST_ROOT);
  });

  function makeProjectDir(
    name: string,
    options?: { version?: number; updatedAt?: string },
  ): string {
    const dir = path.join(TEST_ROOT, name);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    const doc = createEmptyProjectDocument(name, 'novel') as unknown as Record<string, unknown>;
    doc.novel = {
      chapters: [
        {
          id: 'ch_001',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          word_count: 10,
          sections: [
            {
              id: 'ch_001_s1',
              title: '第一章',
              sort_order: 0,
              content_file: 'chapters/ch_001.md',
              word_count: 10,
            },
          ],
        },
      ],
    };
    const meta = (doc.meta && typeof doc.meta === 'object' ? doc.meta : {}) as Record<
      string,
      unknown
    >;
    if (typeof options?.version === 'number') meta.version = options.version;
    if (typeof options?.updatedAt === 'string') meta.updated_at = options.updatedAt;
    doc.meta = meta;
    saveProject(dir, doc as never);
    writeFileSync(path.join(dir, 'chapters', 'ch_001.md'), '# 第一章\n\n正文内容。\n', 'utf-8');
    allowPath(dir);
    allowedDirs.push(dir);
    return dir;
  }

  describe('Macro P2-1: project.yaml write-back increments doc.meta.version & updated_at', () => {
    it('persistCandidateTitlesForChapter increments existing meta.version and refreshes updated_at', async () => {
      const oldTs = '2025-01-01T00:00:00.000Z';
      const dir = makeProjectDir('p2-1-candidate-existing', { version: 5, updatedAt: oldTs });

      await persistCandidateTitlesForChapter(dir, 'ch_001', ['雾港回声', '灯塔残响']);

      const after = loadProject(dir) as unknown as {
        meta?: { version?: number; updated_at?: string };
        novel?: { chapters?: Array<{ id: string; candidate_titles?: string[] }> };
      };
      expect(after.novel?.chapters?.[0]?.candidate_titles).toEqual(['雾港回声', '灯塔残响']);
      expect(after.meta?.version).toBe(6);
      expect(typeof after.meta?.updated_at).toBe('string');
      expect(after.meta?.updated_at).not.toBe(oldTs);
      expect(Number.isNaN(Date.parse(after.meta!.updated_at!))).toBe(false);
    });

    it('persistCandidateTitlesForChapter monotonically increments from version 0 across consecutive writes', async () => {
      const dir = makeProjectDir('p2-1-candidate-zero-meta', {
        version: 0,
        updatedAt: '2025-01-01T00:00:00.000Z',
      });

      await persistCandidateTitlesForChapter(dir, 'ch_001', ['新标题一']);
      const mid = loadProject(dir) as unknown as {
        meta?: { version?: number; updated_at?: string };
        novel?: { chapters?: Array<{ id: string; candidate_titles?: string[] }> };
      };
      expect(mid.novel?.chapters?.[0]?.candidate_titles).toEqual(['新标题一']);
      expect(mid.meta?.version).toBe(1);

      await persistCandidateTitlesForChapter(dir, 'ch_001', ['新标题二']);
      const after = loadProject(dir) as unknown as {
        meta?: { version?: number; updated_at?: string };
        novel?: { chapters?: Array<{ id: string; candidate_titles?: string[] }> };
      };
      expect(after.novel?.chapters?.[0]?.candidate_titles).toEqual(['新标题二']);
      expect(after.meta?.version).toBe(2);
      expect(Number.isNaN(Date.parse(after.meta?.updated_at ?? ''))).toBe(false);
    });

    it('registerImportedChapterUnderLock increments existing meta.version and refreshes updated_at', async () => {
      const oldTs = '2025-02-02T00:00:00.000Z';
      const dir = makeProjectDir('p2-1-import-existing', { version: 3, updatedAt: oldTs });
      const importedPath = path.join(dir, 'chapters', 'ch_002.md');
      const md = '# 第二章 风起\n\n风从港口吹来。';
      writeFileSync(importedPath, md, 'utf-8');

      const res = await registerImportedChapterUnderLock(dir, importedPath, md, '第二章 风起');
      expect(res).toEqual({ chapterId: 'ch_002', registered: true });

      const after = loadProject(dir) as unknown as {
        meta?: { version?: number; updated_at?: string };
        novel?: { chapters?: Array<{ id: string }> };
      };
      expect(after.novel?.chapters?.map((c) => c.id)).toContain('ch_002');
      expect(after.meta?.version).toBe(4);
      expect(after.meta?.updated_at).not.toBe(oldTs);
      expect(Number.isNaN(Date.parse(after.meta!.updated_at!))).toBe(false);
    });

    it('registerImportedChapterUnderLock monotonically increments from version 0 across consecutive imports', async () => {
      const dir = makeProjectDir('p2-1-import-zero-meta', {
        version: 0,
        updatedAt: '2025-01-01T00:00:00.000Z',
      });
      const imported2 = path.join(dir, 'chapters', 'ch_002.md');
      const imported3 = path.join(dir, 'chapters', 'ch_003.md');
      writeFileSync(imported2, '# 第二章\n\n正文二。', 'utf-8');
      writeFileSync(imported3, '# 第三章\n\n正文三。', 'utf-8');

      expect(
        (await registerImportedChapterUnderLock(dir, imported2, '# 第二章\n\n正文二。', '第二章'))
          .registered,
      ).toBe(true);
      expect((loadProject(dir) as unknown as { meta?: { version?: number } }).meta?.version).toBe(
        1,
      );

      expect(
        (await registerImportedChapterUnderLock(dir, imported3, '# 第三章\n\n正文三。', '第三章'))
          .registered,
      ).toBe(true);
      const after = loadProject(dir) as unknown as {
        meta?: { version?: number; updated_at?: string };
      };
      expect(after.meta?.version).toBe(2);
      expect(Number.isNaN(Date.parse(after.meta?.updated_at ?? ''))).toBe(false);
    });
  });

  describe('Macro P2-2: lint:scan-full / lint:classify / lint:apply-fix enforce sender project binding', () => {
    let projectA: string;
    let projectB: string;
    let showcaseDir: string;

    const samplePatch = (filePath: string) => ({
      chapterId: 'ch_001',
      filePath,
      ruleId: 'mechanical-zero-width',
      span: { line: 1, column: 1, endLine: 1, endColumn: 2 },
      replacements: [''],
    });

    beforeEach(() => {
      vi.clearAllMocks();
      projectA = makeProjectDir(
        `p2-2-proj-a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      projectB = makeProjectDir(
        `p2-2-proj-b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );
      showcaseDir = makeProjectDir(SHOWCASE_SANDBOX_SUBDIR);

      const engine = createFakeLintEngine();
      getLintEngine.mockResolvedValue(engine);
      aggregateFullReport.mockImplementation(
        (chapters: unknown[]): LintFullReport => ({
          chapters: chapters as LintFullReport['chapters'],
          generatedAt: '2026-11-27T00:00:00.000Z',
          stats: {
            chapters: chapters.length,
            total: 0,
            high: 0,
            medium: 0,
            low: 0,
            densityIssues: 0,
          },
        }),
      );
    });

    it('rejects cross-project access across all 3 lint channels and allows same-project calls', async () => {
      const scanFull = handlers.get('lint:scan-full')!;
      const classify = handlers.get('lint:classify')!;
      const applyFix = handlers.get('lint:apply-fix')!;

      registerShowcaseSenderProjectResolver((sid) => (sid === 201 ? projectA : undefined));
      const eventA = makeMainFrameEvent(201);

      // Cross-project (sender bound to projectA -> targeting projectB) must be denied on all 3 channels.
      await expect(scanFull(eventA, { projectPath: projectB })).rejects.toThrow(
        'lint:scan-full: cross-project access denied',
      );
      await expect(classify(eventA, { projectPath: projectB })).rejects.toThrow(
        'lint:classify: cross-project access denied',
      );
      await expect(
        applyFix(eventA, {
          projectPath: projectB,
          patches: [samplePatch(path.join(projectB, 'chapters', 'ch_001.md'))],
        }),
      ).rejects.toThrow('lint:apply-fix: cross-project access denied');
      // NIT-3: sender binding runs before patches schema validation so invalid/empty patches cannot bypass it.
      await expect(
        applyFix(eventA, {
          projectPath: projectB,
          patches: [],
        }),
      ).rejects.toThrow('lint:apply-fix: cross-project access denied');
      expect(getLintEngine).not.toHaveBeenCalled();

      // Same-project (sender bound to projectA -> targeting projectA) must succeed.
      const scanRes = (await scanFull(eventA, { projectPath: projectA })) as LintScanFullResult;
      expect(scanRes.ok).toBe(true);

      // lint:classify with no findings still proceeds past binding guard without cross-project rejection.
      projectLintReportForL2.mockReturnValue({ findings: [], densityIssues: [], truncated: false });
      const classifyRes = (await classify(eventA, { projectPath: projectA })) as LintClassifyResult;
      expect(classifyRes).toEqual({ verdicts: [], degraded: false });

      // lint:apply-fix proceeds past binding guard on same project.
      const applyRes = (await applyFix(eventA, {
        projectPath: projectA,
        patches: [samplePatch(path.join(projectA, 'chapters', 'ch_001.md'))],
      })) as LintApplyFixResult;
      expect(applyRes.ok).toBe(true);
    });

    it('preserves 00000 showcase sandbox semantics while blocking cross-project escape from showcase window', async () => {
      const scanFull = handlers.get('lint:scan-full')!;
      const classify = handlers.get('lint:classify')!;
      const applyFix = handlers.get('lint:apply-fix')!;

      registerShowcaseSenderProjectResolver((sid) => (sid === 301 ? showcaseDir : undefined));
      const showcaseEvent = makeMainFrameEvent(301);

      // Showcase window scanning 00000 itself is allowed (read-only, no full-report persisted).
      const ownScan = (await scanFull(showcaseEvent, {
        projectPath: showcaseDir,
      })) as LintScanFullResult;
      expect(ownScan.ok).toBe(true);
      expect(
        existsSync(path.join(showcaseDir, WORKSPACE_DIRECTORY_NAME, 'lint', 'full-report.json')),
      ).toBe(false);

      // Showcase window attempting to scan another project is rejected.
      await expect(scanFull(showcaseEvent, { projectPath: projectA })).rejects.toThrow(
        'lint:scan-full: cross-project access denied',
      );

      // Showcase window billing / write channels still hit showcase sandbox error first.
      await expect(classify(showcaseEvent, { projectPath: showcaseDir })).rejects.toThrow(
        /showcase-sandbox-readonly/,
      );
      await expect(
        applyFix(showcaseEvent, {
          projectPath: showcaseDir,
          patches: [samplePatch(path.join(showcaseDir, 'chapters', 'ch_001.md'))],
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
    });
  });

  describe('Micro P1-2: configIpc writeUserPreferences retains disk usageRetentionDays & onboarding', () => {
    const getPrefsFile = () =>
      path.join(resolveClosureConfigDir({ homedir: TEST_HOME }), 'user', 'preferences.yaml');
    const initialOnboarding = {
      contentVersion: 'v1',
      status: 'in-progress' as const,
      sections: { resources: 'deferred' as const },
    };
    const updatedOnboarding = {
      contentVersion: 'v1',
      status: 'completed' as const,
      sections: { resources: 'seen' as const },
    };

    beforeEach(() => {
      rmBestEffort(TEST_HOME);
      mkdirSync(TEST_HOME, { recursive: true });
    });

    it('preserves on-disk usageRetentionDays and onboarding when omitted or explicitly undefined, and overwrites when provided', async () => {
      const savePrefs = handlers.get('config:save-user-preferences')!;
      const loadPrefs = handlers.get('config:load-user-preferences')!;
      const ev = makeMainFrameEvent(401);

      // 1. Persist non-default usageRetentionDays (365) and onboarding.
      await savePrefs(ev, {
        theme: 'dark',
        locale: 'zh-CN',
        usageRetentionDays: 365,
        onboarding: initialOnboarding,
      } satisfies UserPreferencesConfig);
      expect(await loadPrefs(ev)).toMatchObject({
        theme: 'dark',
        usageRetentionDays: 365,
        onboarding: initialOnboarding,
      });

      // 2. Subsequent save omitting both keys must retain 365 and onboarding on disk.
      await savePrefs(ev, {
        theme: 'light',
        locale: 'zh-CN',
      } satisfies UserPreferencesConfig);
      expect(await loadPrefs(ev)).toMatchObject({
        theme: 'light',
        usageRetentionDays: 365,
        onboarding: initialOnboarding,
      });

      // 3. Subsequent save passing explicit `undefined` (unhydrated renderer state) must STILL retain both.
      await savePrefs(ev, {
        theme: 'system',
        locale: 'en-US',
        usageRetentionDays: undefined,
        onboarding: undefined,
      } as UserPreferencesConfig);
      expect(await loadPrefs(ev)).toMatchObject({
        theme: 'system',
        locale: 'en-US',
        usageRetentionDays: 365,
        onboarding: initialOnboarding,
      });

      // 4. Explicit new values overwrite disk as expected.
      await savePrefs(ev, {
        theme: 'dark',
        locale: 'zh-CN',
        usageRetentionDays: 730,
        onboarding: updatedOnboarding,
      } satisfies UserPreferencesConfig);
      expect(await loadPrefs(ev)).toMatchObject({
        theme: 'dark',
        usageRetentionDays: 730,
        onboarding: updatedOnboarding,
      });

      // 5. Corrupt non-numeric on-disk usageRetentionDays is not perpetuated when omitted (falls back to 90).
      const prefsFile = getPrefsFile();
      mkdirSync(path.dirname(prefsFile), { recursive: true });
      writeFileSync(
        prefsFile,
        'theme: dark\nlocale: zh-CN\nusageRetentionDays: "corrupt"\n',
        'utf-8',
      );
      await savePrefs(ev, { theme: 'light', locale: 'zh-CN' } satisfies UserPreferencesConfig);
      expect(readFileSync(prefsFile, 'utf-8')).not.toContain('usageRetentionDays');
      expect(((await loadPrefs(ev)) as UserPreferencesConfig).usageRetentionDays).toBe(90);
    });
  });
});
