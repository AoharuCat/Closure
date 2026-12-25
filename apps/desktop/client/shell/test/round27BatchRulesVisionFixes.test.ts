/**
 * Round 27 (Convergence #23) Regression Suite:
 * - [Macro P1-1] `review_episode_batch` / `episode-batch-review:run`: dual-track filtering,
 *   `readContext` POV + chapter-bounded horizon gating, and `00000` showcase billing guard.
 * - [Macro P1-2] `configure_writing_style_and_rules`: Fail-Closed refusal of LLM self-confirmed
 *   `confirmedByUser: true` cross-mode (`all_ages <-> r18`) switches; human `writing-rules:save`
 *   secondary confirmation preserved + `reportProjectDocumentSaved` notification on `project.yaml` sync.
 * - [Macro P2-1] `render_page` / `renderCapture` & `analyze_image` / `visionAnalysis`: `00000`
 *   sandbox billing/write guards, `assertWritableSafePath`, and zero-disk/zero-clipboard degradation
 *   in `readonly` / `discussion` sessions.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig, type NativeReadContext } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => {
  class ClipboardItem {
    public readonly data: Map<string, Blob>;
    constructor(data: Record<string, Blob>) {
      this.data = new Map(Object.entries(data));
    }
  }
  return {
    ipcHandlers: new Map<string, (...args: any[]) => any>(),
    senderProjectById: new Map<number, string>(),
    reportProjectDocumentSaved: vi.fn(),
    runRoutedNativeVisionOneShot: vi.fn(),
    runRoutedNativeOneShot: vi.fn(),
    clipboardWrite: vi.fn((_items: unknown[]) => Promise.resolve()),
    ClipboardItem,
    nativeImageCreateFromBuffer: vi.fn(),
    readNativeReadContext: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: any[]) => any) => {
      mocks.ipcHandlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      mocks.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
  },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
  contextBridge: { exposeInMainWorld: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  nativeImage: { createFromBuffer: mocks.nativeImageCreateFromBuffer },
  clipboard: { write: mocks.clipboardWrite },
  ClipboardItem: mocks.ClipboardItem,
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  session: { defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) } },
  net: { fetch: vi.fn() },
}));

vi.mock('../main/db/index', () => ({
  closeDb: vi.fn(),
  getDb: () => {
    throw new Error('Round 27 isolated test uses filesystem without SQLite');
  },
}));

vi.mock('../main/ipc/gitIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/gitIpc')>();
  return { ...actual, commitProjectCreateNode: vi.fn() };
});

vi.mock('../main/fs/sourceObserver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/sourceObserver')>();
  return {
    ...actual,
    reportProjectDocumentSaved: mocks.reportProjectDocumentSaved,
  };
});

vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot: mocks.runRoutedNativeOneShot,
  runRoutedNativeVisionOneShot: mocks.runRoutedNativeVisionOneShot,
}));

import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import {
  _setClosureUserHomeForTest,
  _setEpisodeBatchReviewerForTest,
  configureWritingStyleAndRulesHandler,
  loadProjectWritingRules,
  registerWritingRulesAndBatchIpc,
  reviewEpisodeBatchHandler,
  runEpisodeBatchReviewForProject,
  type EpisodeBatchReviewContext,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { createRenderPageHandler } from '../main/ipc/toolHandlers/fetchHandlers';
import {
  RENDER_OBSERVER_SCRIPT,
  RENDER_READ_MUTATIONS_SCRIPT,
  RENDER_SCROLL_HEIGHT_SCRIPT,
  RENDER_TEXT_CONTENT_SCRIPT,
  captureRenderedPage,
  type RenderCaptureFs,
  type RenderWindow,
} from '../main/research/renderCapture';
import { createAnalyzeImageHandler } from '../main/ipc/toolHandlers/analyzeImageHandlers';
import { runVisionAnalysis } from '../main/research/visionAnalysis';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_SAMPLE = Buffer.concat([PNG_MAGIC, Buffer.alloc(64, 7)]);

function makeMainEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: senderId, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function makeReadContext(overrides: {
  pov?: NativeReadContext['pov'];
  h?: NativeReadContext['h'];
  orderedEpisodeIds?: string[];
}): NativeReadContext {
  return {
    workId: 'work-r27',
    h: overrides.h ?? { kind: 'whole-book-author-plan' },
    t: { kind: 'whole-book' },
    pov: overrides.pov ?? { kind: 'author' },
    presentationOrder: {
      orderedEpisodeIds: overrides.orderedEpisodeIds ?? ['ep-1', 'ep-2', 'ep-3'],
    },
    contextSha256: 'sha256-r27-fixture',
  } as unknown as NativeReadContext;
}

function makeFakeWindow(text = '渲染正文内容'): RenderWindow {
  return {
    webContents: {
      loadURL: async () => {},
      getURL: () => 'https://example.com/page',
      executeJavaScript: async (code: string) => {
        if (code === RENDER_OBSERVER_SCRIPT || code === RENDER_READ_MUTATIONS_SCRIPT) return 0;
        if (code === RENDER_TEXT_CONTENT_SCRIPT) return text;
        if (code === RENDER_SCROLL_HEIGHT_SCRIPT) return 800;
        return true;
      },
      capturePage: async () => ({ toPNG: () => PNG_SAMPLE }),
      stop: () => {},
      setWindowOpenHandler: () => {},
      session: {
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        on: () => {},
        removeListener: () => {},
      },
      on: (() => {}) as RenderWindow['webContents']['on'],
    },
    destroy: () => {},
  };
}

function seedProject(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  extraDoc?: Record<string, unknown>,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const doc = { ...createEmptyProjectDocument('R27测试书', 'novel'), ...(extraDoc ?? {}) };
  saveProject(dir, doc as never);
  const rules = createDefaultWritingRulesConfig({ bookDistributionProfile: profile });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(rules, null, 2)}\n`,
    'utf-8',
  );
}

describe('Round 27 (Convergence #23): Batch Review, Writing Rules Gate & Vision/Render Guards', () => {
  let rootTempDir: string;
  let normalDir: string;
  let r18Dir: string;
  let readonlyStaticDir: string;
  let showcaseDir: string;
  let fakeHomeDir: string;
  let prevReadNativeReadContext: typeof nativeDialoguePorts.readNativeReadContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ipcHandlers.clear();
    mocks.senderProjectById.clear();
    mocks.nativeImageCreateFromBuffer.mockReturnValue({
      isEmpty: () => false,
      getSize: () => ({ width: 64, height: 64 }),
      resize: vi.fn(),
      toPNG: () => PNG_SAMPLE,
    });

    rootTempDir = mkdtempSync(path.join(tmpdir(), 'closure-r27-batch-vision-'));
    normalDir = path.join(rootTempDir, 'book-normal');
    r18Dir = path.join(rootTempDir, 'book-r18');
    readonlyStaticDir = path.join(rootTempDir, 'readonly-static');
    showcaseDir = path.join(rootTempDir, SHOWCASE_SANDBOX_SUBDIR);
    fakeHomeDir = path.join(rootTempDir, 'fake-home');
    mkdirSync(fakeHomeDir, { recursive: true });

    seedProject(normalDir, 'public_serialized');
    seedProject(r18Dir, 'adult_native_r18');
    seedProject(readonlyStaticDir, 'public_serialized');
    seedProject(showcaseDir, 'public_serialized');

    allowPath(normalDir);
    allowPath(r18Dir);
    revokePath(readonlyStaticDir);
    allowReadableStaticRoot(readonlyStaticDir);
    allowReadableStaticRoot(showcaseDir);

    _setClosureUserHomeForTest(fakeHomeDir);
    _setEpisodeBatchReviewerForTest(null);
    registerShowcaseSenderProjectResolver((sid) => mocks.senderProjectById.get(sid));
    registerWritingRulesAndBatchIpc();
    prevReadNativeReadContext = nativeDialoguePorts.readNativeReadContext;
  });

  afterEach(() => {
    nativeDialoguePorts.readNativeReadContext = prevReadNativeReadContext;
    registerShowcaseSenderProjectResolver(null);
    _setClosureUserHomeForTest(null);
    _setEpisodeBatchReviewerForTest(null);
    revokePath(normalDir);
    revokePath(r18Dir);
    revokePath(readonlyStaticDir);
    revokePath(showcaseDir);
    rmBestEffort(rootTempDir);
  });

  // ── [Macro P1-1] review_episode_batch / episode-batch-review:run ──

  describe('1. [Macro P1-1] review_episode_batch dual-track, readContext horizon/POV & 00000 billing guard', () => {
    it('blocks 00000 showcase sandbox at service, IPC, and toolExecution entry points', async () => {
      await expect(
        runEpisodeBatchReviewForProject(showcaseDir, { rangePreset: 'first_5' }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);

      const ipcRun = mocks.ipcHandlers.get('episode-batch-review:run')!;
      await expect(
        ipcRun(makeMainEvent(1), showcaseDir, { rangePreset: 'first_5' }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);

      // Showcase-bound sender passing a normal projectDir is also blocked via sender binding/sandbox
      mocks.senderProjectById.set(99, showcaseDir);
      await expect(
        ipcRun(makeMainEvent(99), normalDir, { rangePreset: 'first_5' }),
      ).rejects.toThrow(/cross-project access denied|showcase-sandbox-readonly/);

      // toolExecution rejects review_episode_batch on 00000 showcase before execution
      nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
        status: 'qualified',
        context: makeReadContext({}),
      })) as never;
      await expect(
        handleToolExecute({
          toolId: 'review_episode_batch',
          params: { rangePreset: 'first_5' },
          projectDir: showcaseDir,
          sessionId: 'sess-r27',
          abort: new AbortController().signal,
          nativeTurnReference: { originalRequestId: 'req-showcase-1' },
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
    });

    it('enforces narrativeRead + author-only POV + chapter-bounded horizon clipping', async () => {
      seedProject(normalDir, 'public_serialized', {
        episode_outlines: [
          {
            id: 'ep-1',
            index: 1,
            phase_ref: 'vol-1',
            title: '第一章起点',
            summary: '公开起点剧情',
          },
          {
            id: 'ep-2',
            index: 2,
            phase_ref: 'vol-1',
            title: '第二章未来剧透',
            summary: '未来伏笔揭示',
          },
          {
            id: 'ep-3',
            index: 3,
            phase_ref: 'vol-2',
            title: '第三章终局秘密',
            summary: '终局真相',
          },
        ],
        outline_v2: {
          phases: [
            { id: 'vol-1', title: '第一卷', episodeRefs: ['ep-1', 'ep-2'], start_episode: 1 },
            { id: 'vol-2', title: '第二卷', episodeRefs: ['ep-3'], start_episode: 3 },
          ],
        },
        promise_registry: {
          promises: [
            { id: 'p-1', title: '早期伏笔', summary: '早期伏笔摘要', deadlineEpisodeId: 'ep-3' },
            {
              id: 'p-future',
              title: '未来专属伏笔',
              summary: '未来伏笔摘要',
              deadlineEpisodeId: 'ep-3',
            },
          ],
          beats: [
            {
              id: 'b-1',
              promiseId: 'p-1',
              episodeId: 'ep-1',
              sceneRef: 'sc-1',
              kind: 'plant',
              state: 'planned',
            },
            {
              id: 'b-2',
              promiseId: 'p-future',
              episodeId: 'ep-2',
              sceneRef: 'sc-2',
              kind: 'plant',
              state: 'planned',
            },
          ],
          arrangements: [],
        },
        growth_curve: [
          {
            character_id: 'char-hero',
            start_state: '普通学徒',
            milestones: [
              { episode_id: 'ep-1', state: '初醒', trigger: '起点觉醒' },
              { episode_id: 'ep-2', state: '未来蜕变', trigger: '未来事件' },
            ],
          },
        ],
      });

      // Missing readContext -> refused by toolExecution narrativeRead gate
      const noScopeRes = await handleToolExecute({
        toolId: 'review_episode_batch',
        params: { rangePreset: 'first_5' },
        projectDir: normalDir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
      });
      expect(noScopeRes.metadata).toMatchObject({ ok: false, readContextStatus: 'unavailable' });

      // Character POV -> refused at both service and handler
      const charPovCtx = makeReadContext({
        pov: { kind: 'character', characterId: 'char-hero' } as any,
      });
      const charServiceRes = await runEpisodeBatchReviewForProject(
        normalDir,
        { rangePreset: 'first_5' },
        { readContext: charPovCtx },
      );
      expect(charServiceRes.ok).toBe(false);
      if (!charServiceRes.ok) expect(charServiceRes.error).toContain('author-plan-scope-required');

      // Chapter-bounded horizon (targetOrdinal: 0 -> only ep-1 allowed)
      const captured: EpisodeBatchReviewContext[] = [];
      _setEpisodeBatchReviewerForTest(async (ctx) => {
        captured.push(ctx);
        return {
          verdict: 'pass',
          reviewedEpisodeIds: ctx.request.episodeIds,
          summary: '有界体检通过',
          dimensionStatuses: [],
          findings: [],
          singlePassGuaranteed: true,
          reviewedAt: new Date().toISOString(),
        };
      });

      const boundedCtx = makeReadContext({
        h: { kind: 'chapter-bounded', targetOrdinal: 0 } as any,
        orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
      });
      const boundedRes = await reviewEpisodeBatchHandler({
        params: { rangePreset: 'first_10' },
        projectDir: normalDir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
        readContext: boundedCtx,
      });
      expect(boundedRes.metadata?.ok).toBe(true);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.episodes.map((e) => e.id)).toEqual(['ep-1']);
      const docText = JSON.stringify(captured[0]!.projectDoc);
      expect(docText).not.toContain('第二章未来剧透');
      expect(docText).not.toContain('终局真相');
      expect(docText).not.toContain('未来专属伏笔');
      expect(docText).not.toContain('未来蜕变');

      // Explicitly requesting future episode ep-2 in bounded horizon fails closed
      const futureReqRes = await runEpisodeBatchReviewForProject(
        normalDir,
        { episodeIds: ['ep-2'] },
        { readContext: boundedCtx },
      );
      expect(futureReqRes.ok).toBe(false);
    });

    it('strips adult episodes, adult asset cards (incl. custom schema category), and restricted text blocks when !allowAdult', async () => {
      mkdirSync(path.join(normalDir, '.closure', 'setting'), { recursive: true });
      writeFileSync(
        path.join(normalDir, '.closure', 'setting', 'card-schema.yaml'),
        'customCategories:\n  - id: r18_secret_lore\n    label: 成人密档\n    baseType: lore\n    adultOnly: true\n',
        'utf-8',
      );
      writeFileSync(
        path.join(normalDir, 'settings', 'chapter-rule-overrides.json'),
        JSON.stringify(
          { overrides: { 'ch-3': { distributionMode: 'internal_unlocked' } } },
          null,
          2,
        ),
        'utf-8',
      );
      seedProject(normalDir, 'dual_track_hybrid', {
        novel: {
          chapters: [
            { id: 'ch-1', title: '公开章', sort_order: 1, episodeRefs: ['ep-public'] },
            {
              id: 'ch-12-5',
              title: '成人番外',
              sort_order: 2,
              episodeRefs: ['ep-adult-linked'],
              distribution_mode: 'internal_unlocked',
            },
            { id: 'ch-3', title: '覆盖轨成人章', sort_order: 3 },
          ],
        },
        episode_outlines: [
          {
            id: 'ep-public',
            index: 1,
            phase_ref: 'vol-1',
            title: '公开主线',
            summary:
              '安全正文\n<!-- ADULT_ONLY -->HTML成人秘密<!-- /ADULT_ONLY -->\n<adult_only>XML成人秘密</adult_only>',
          },
          {
            id: 'ep-adult-linked',
            index: 2,
            phase_ref: 'vol-1',
            title: '关联成人集纲',
            summary: '绝不可泄漏的成人集纲内容',
          },
          {
            id: 'ep-adult-override',
            index: 3,
            phase_ref: 'vol-1',
            title: '覆盖轨成人集纲',
            summary: '绝不可泄漏的标记成人内容',
          },
        ],
        asset_cards: [
          {
            id: 'card-hero',
            type: 'character',
            name: '公开主角',
            summary: '正常简介 <adult_only>隐藏成人字段</adult_only>',
          },
          {
            id: 'card-adult-explicit',
            type: 'character',
            name: '成人限定卡',
            ratingScope: 'adult_only',
            summary: '成人卡密文',
          },
          {
            id: 'card-adult-schema-cat',
            type: 'lore',
            customCategory: 'r18_secret_lore',
            name: '自定义成人分类卡',
            summary: '自定义分类成人密文',
          },
        ],
        outline_v2: {
          premise: '公开前提\n<adult_only>大纲成人暗线</adult_only>',
          phases: [
            { id: 'vol-1', title: '第一卷', episodeRefs: ['ep-public', 'ep-adult-linked'] },
            { id: 'vol-r18', title: '成人卷', adult_only: true, summary: '成人卷秘密' },
          ],
        },
        world_setting: {
          rules: ['公开铁律', '<!-- ADULT_ONLY -->世界观成人密文<!-- /ADULT_ONLY -->'],
        },
        promise_registry: {
          promises: [
            {
              id: 'p-public',
              title: '公开承诺 <adult_only>隐藏承诺</adult_only>',
              summary: '公开承诺摘要',
            },
            {
              id: 'p-adult',
              title: '成人承诺',
              summary: '成人承诺摘要',
              deadlineEpisodeId: 'ep-adult-linked',
            },
          ],
          beats: [
            {
              id: 'b-pub',
              promiseId: 'p-public',
              episodeId: 'ep-public',
              sceneRef: 'sc-1',
              kind: 'plant',
              state: 'planned',
            },
            {
              id: 'b-r18',
              promiseId: 'p-adult',
              episodeId: 'ep-adult-linked',
              sceneRef: 'sc-r18',
              kind: 'plant',
              state: 'planned',
            },
          ],
          arrangements: [],
        },
        growth_curve: [
          {
            character_id: 'card-hero',
            start_state: '起点',
            milestones: [
              { episode_id: 'ep-public', state: '成长正常', trigger: '公开经历' },
              { episode_id: 'ep-adult-linked', state: '成人成长秘密', trigger: '成人事件' },
            ],
          },
          {
            character_id: 'card-adult-explicit',
            start_state: '隐藏',
            milestones: [{ episode_id: 'ep-public', state: '成人角色成长秘密', trigger: '秘密' }],
          },
        ],
      });

      const captured: EpisodeBatchReviewContext[] = [];
      _setEpisodeBatchReviewerForTest(async (ctx) => {
        captured.push(ctx);
        return {
          verdict: 'pass',
          reviewedEpisodeIds: ctx.request.episodeIds,
          summary: '主线体检完成',
          dimensionStatuses: [],
          findings: [],
          singlePassGuaranteed: true,
          reviewedAt: new Date().toISOString(),
        };
      });

      const res = await runEpisodeBatchReviewForProject(normalDir, { rangePreset: 'first_10' });
      expect(res.ok).toBe(true);
      expect(captured).toHaveLength(1);
      expect(captured[0]!.episodes.map((e) => e.id)).toEqual(['ep-public']);
      const serialized = JSON.stringify({
        episodes: captured[0]!.episodes,
        doc: captured[0]!.projectDoc,
      });
      for (const secret of [
        'HTML成人秘密',
        'XML成人秘密',
        '绝不可泄漏的成人集纲内容',
        '绝不可泄漏的标记成人内容',
        '隐藏成人字段',
        '成人卡密文',
        '自定义分类成人密文',
        '大纲成人暗线',
        '成人卷秘密',
        '世界观成人密文',
        '隐藏承诺',
        '成人承诺',
        '成人成长秘密',
        '成人角色成长秘密',
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).toContain('公开主角');
      expect(serialized).toContain('公开铁律');
    });
  });

  // ── [Macro P1-2] configure_writing_style_and_rules Fail-Closed cross-mode ──

  describe('2. [Macro P1-2] configure_writing_style_and_rules ignores LLM confirmedByUser: true & UI save notifies sourceObserver', () => {
    it('rejects all_ages <-> r18 switches from Agent tool even when confirmedByUser: true, while keeping UI writing-rules:save + reportProjectDocumentSaved working', async () => {
      // (a) Agent tool all_ages -> r18 with confirmedByUser: true MUST fail closed
      const agentUpgrade = await configureWritingStyleAndRulesHandler({
        params: {
          projectContentMode: 'r18',
          confirmedByUser: true,
          saveAsPreset: { presetId: 'smuggled-r18', name: '偷渡成人预设' },
        },
        projectDir: normalDir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
      });
      expect(agentUpgrade.metadata).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED',
        fromMode: 'all_ages',
        toMode: 'r18',
        manualConfirmationOnly: true,
        humanConfirmationRoute: 'WritingRulesPage',
        humanConfirmationChannel: 'writing-rules:save',
        ignoredAgentSelfConfirmation: true,
      });
      expect(agentUpgrade.output).toContain('WritingRulesPage');
      expect((await loadProjectWritingRules(normalDir)).bookDistributionProfile).toBe(
        'public_serialized',
      );
      expect(
        existsSync(path.join(fakeHomeDir, '.closure', 'writing-presets', 'smuggled-r18.json')),
      ).toBe(false);
      expect(mocks.reportProjectDocumentSaved).not.toHaveBeenCalled();

      // (b) Agent tool r18 -> all_ages with confirmedByUser: true ALSO fails closed
      const agentDowngrade = await configureWritingStyleAndRulesHandler({
        params: {
          bookDistributionProfile: 'public_serialized',
          confirmedByUser: true,
        },
        projectDir: r18Dir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
      });
      expect(agentDowngrade.metadata).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED',
        fromMode: 'r18',
        toMode: 'all_ages',
        manualConfirmationOnly: true,
        ignoredAgentSelfConfirmation: true,
      });
      expect((await loadProjectWritingRules(r18Dir)).bookDistributionProfile).toBe(
        'adult_native_r18',
      );

      // (c) Same-mode rule update via Agent tool still succeeds & aligns with workbenchEffects target
      expect(workbenchEffectTargets('configure_writing_style_and_rules', {})).toEqual([
        { domain: 'file', id: 'settings/writing-rules.json' },
      ]);
      const sameModeRes = await configureWritingStyleAndRulesHandler({
        params: { instruction: '第2卷章名统一用《暮雨——The Oath》格式' },
        projectDir: normalDir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
      });
      expect(sameModeRes.metadata?.ok).toBe(true);

      // (d) Human UI IPC `writing-rules:save` still requires confirmedByUser, and on confirmed switch updates project.yaml + calls reportProjectDocumentSaved
      const saveRulesIpc = mocks.ipcHandlers.get('writing-rules:save')!;
      const unconfirmedUi = await saveRulesIpc(makeMainEvent(1), normalDir, {
        bookDistributionProfile: 'adult_native_r18',
      });
      expect(unconfirmedUi.ok).toBe(false);
      expect(mocks.reportProjectDocumentSaved).not.toHaveBeenCalled();

      const confirmedUi = await saveRulesIpc(
        makeMainEvent(1),
        normalDir,
        { bookDistributionProfile: 'adult_native_r18' },
        { confirmedByUser: true },
      );
      expect(confirmedUi.ok).toBe(true);
      expect((await loadProjectWritingRules(normalDir)).bookDistributionProfile).toBe(
        'adult_native_r18',
      );
      const updatedDoc = loadProject(normalDir) as Record<string, any>;
      expect(updatedDoc.meta?.content_rating?.r18).toBe(true);
      expect(mocks.reportProjectDocumentSaved).toHaveBeenCalledWith(normalDir);
    });
  });

  // ── [Macro P2-1] render_page / renderCapture & analyze_image / visionAnalysis ──

  describe('3. [Macro P2-1] render_page & analyze_image 00000 guards + readonly/discussion zero-disk/zero-clipboard', () => {
    it('blocks visionAnalysis paid model & exportManualVision disk/clipboard on 00000, non-writable paths, and readonly/discussion mode', async () => {
      // (a) 00000 showcase billing guard fires BEFORE calling paid vision model or writing disk/clipboard
      await expect(
        runVisionAnalysis({
          imageB64: PNG_SAMPLE.toString('base64'),
          mimeType: 'image/png',
          prompt: '描述图片',
          projectDir: showcaseDir,
          nativeContext: {
            origin: { sessionId: 's', originalRequestId: 'r', requireNativeParent: true },
            abortSignal: new AbortController().signal,
          },
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);
      expect(mocks.runRoutedNativeVisionOneShot).not.toHaveBeenCalled();
      expect(mocks.clipboardWrite).not.toHaveBeenCalled();
      expect(existsSync(path.join(showcaseDir, '.closure', 'research-media'))).toBe(false);

      // (b) Readonly/discussion mode degrades exportManualVision to zero disk write & zero clipboard overwrite
      const roRes = await runVisionAnalysis({
        imageB64: PNG_SAMPLE.toString('base64'),
        mimeType: 'image/png',
        prompt: '只读看图',
        projectDir: normalDir,
        allowDiskWrite: false,
        allowClipboardWrite: false,
      });
      expect(roRes).toEqual({
        mode: 'manual',
        images: [],
        suggestedPrompt: '只读看图',
        readOnlySkipped: true,
      });
      expect(mocks.clipboardWrite).not.toHaveBeenCalled();
      expect(existsSync(path.join(normalDir, '.closure', 'research-media'))).toBe(false);

      // (c) Non-writable path (readableStaticRoot) refuses disk/clipboard write in exportManualVision
      const nonWritableRes = await runVisionAnalysis({
        imageB64: PNG_SAMPLE.toString('base64'),
        mimeType: 'image/png',
        prompt: '静态只读目录',
        projectDir: readonlyStaticDir,
      });
      expect(nonWritableRes.mode).toBe('vision');
      expect(mocks.clipboardWrite).not.toHaveBeenCalled();
      expect(existsSync(path.join(readonlyStaticDir, '.closure', 'research-media'))).toBe(false);

      // (d) Wave 6B: analyzeImageHandler allows manual vision handoff in discussion/readonly for normal user projects,
      // while keeping 00000 showcase sandbox strictly zero-disk-write & zero-billing.
      writeFileSync(path.join(normalDir, 'sample.png'), PNG_SAMPLE);
      const analyzeSpy = vi.fn(async (_opts: Record<string, unknown>) => ({
        mode: 'manual' as const,
        images: [path.join(normalDir, '.closure', 'research-media', 'manual.png')],
        suggestedPrompt: '识图',
      }));
      const roAnalyzeHandler = createAnalyzeImageHandler({
        analyze: analyzeSpy,
        resolveSessionPermissionMode: () => 'discussion',
      });
      const roHandlerRes = await roAnalyzeHandler({
        params: { imagePath: 'sample.png', prompt: '识图' },
        projectDir: normalDir,
        sessionId: 'sess-disc',
        abort: new AbortController().signal,
      });
      const analyzeCall = analyzeSpy.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(analyzeCall?.allowDiskWrite).toBeUndefined();
      expect(analyzeCall?.allowClipboardWrite).toBeUndefined();
      expect(roHandlerRes.metadata).toMatchObject({
        mode: 'manual',
        images: [path.join(normalDir, '.closure', 'research-media', 'manual.png')],
        suggestedPrompt: '识图',
      });

      await expect(
        roAnalyzeHandler({
          params: { imagePath: 'sample.png', prompt: '识图' },
          projectDir: showcaseDir,
          sessionId: 'sess-showcase',
          abort: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(ShowcaseSandboxReadonlyError);

      await expect(
        handleToolExecute({
          toolId: 'analyze_image',
          params: { imagePath: 'sample.png', prompt: '识图' },
          projectDir: showcaseDir,
          sessionId: 'sess-showcase',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
    });

    it('blocks renderCapture & render_page disk writes on 00000 showcase, non-writable roots, and readonly/discussion sessions', async () => {
      const makeSpyFs = (): {
        fs: RenderCaptureFs;
        ensureDir: ReturnType<typeof vi.fn>;
        writeFile: ReturnType<typeof vi.fn>;
      } => {
        const ensureDir = vi.fn();
        const writeFile = vi.fn();
        return {
          ensureDir,
          writeFile,
          fs: { ensureDir, writeFile, listFiles: () => [], mtimeMs: () => 0, removeFile: vi.fn() },
        };
      };
      const fakeDeps = (fs: RenderCaptureFs) => ({
        createWindow: () => makeFakeWindow('内存正文'),
        sleep: (ms: number) => (ms >= 8_000 ? new Promise<void>(() => {}) : Promise.resolve()),
        fs,
        now: () => 1_700_000_000_000,
        guard: async () => {},
      });

      // (a) 00000 showcase -> text-only memory return, zero fs writes
      const showcaseFs = makeSpyFs();
      const showcaseCap = await captureRenderedPage(
        'https://example.com',
        { projectDir: showcaseDir },
        fakeDeps(showcaseFs.fs),
      );
      expect(showcaseCap.ok).toBe(true);
      if (showcaseCap.ok) {
        expect(showcaseCap.text).toBe('内存正文');
        expect(showcaseCap.images).toEqual([]);
      }
      expect(showcaseFs.ensureDir).not.toHaveBeenCalled();
      expect(showcaseFs.writeFile).not.toHaveBeenCalled();

      // (b) allowDiskWrite: false -> text-only memory return, zero fs writes
      const roFs = makeSpyFs();
      const roCap = await captureRenderedPage(
        'https://example.com',
        { projectDir: normalDir, allowDiskWrite: false },
        fakeDeps(roFs.fs),
      );
      expect(roCap.ok).toBe(true);
      if (roCap.ok) expect(roCap.images).toEqual([]);
      expect(roFs.ensureDir).not.toHaveBeenCalled();
      expect(roFs.writeFile).not.toHaveBeenCalled();

      // (c) Non-writable path (readableStaticRoot) -> assertWritableSafePath blocks disk write cleanly
      const staticFs = makeSpyFs();
      const staticCap = await captureRenderedPage(
        'https://example.com',
        { projectDir: readonlyStaticDir },
        fakeDeps(staticFs.fs),
      );
      expect(staticCap.ok).toBe(true);
      if (staticCap.ok) {
        expect(staticCap.images).toEqual([]);
        expect(staticCap.notes.some((n) => n.includes('Path outside writable scope'))).toBe(true);
      }
      expect(staticFs.ensureDir).not.toHaveBeenCalled();
      expect(staticFs.writeFile).not.toHaveBeenCalled();

      // (d) renderPageHandler in readonly session routes screenshots to readonlyTempCache (OS temp dir, zero project writes),
      //     while 00000 showcase sandbox stays strictly zero-disk-write for both includeText:true and includeText:false.
      const tempShotPath = path.join(tmpdir(), 'closure-render-readonly-cache', 'render-ro-0.png');
      const captureSpy = vi.fn(async () => ({
        ok: true as const,
        text: '只读渲染正文',
        images: [tempShotPath],
        notes: [],
      }));
      const roRenderHandler = createRenderPageHandler({
        capture: captureSpy,
        loadConfig: () => ({ jinaFallbackEnabled: false }),
        loadDocParserConfig: () => ({}),
        resolveSessionPermissionMode: () => 'readonly',
      });
      const roWithTextRes = await roRenderHandler({
        params: { url: 'https://example.com/a', includeText: true },
        projectDir: normalDir,
        sessionId: 'sess-ro',
        abort: new AbortController().signal,
      });
      expect(captureSpy).toHaveBeenCalledWith(
        'https://example.com/a',
        expect.objectContaining({ allowDiskWrite: false, readonlyTempCache: true }),
      );
      expect(roWithTextRes.metadata).toMatchObject({
        images: [tempShotPath],
        readonlyTempCache: true,
        diskBlockReason: 'readonly',
      });

      const roImageOnlyRes = await roRenderHandler({
        params: { url: 'https://example.com/a', includeText: false },
        projectDir: normalDir,
        sessionId: 'sess-ro',
        abort: new AbortController().signal,
      });
      expect(roImageOnlyRes.metadata).toMatchObject({
        images: [tempShotPath],
        readonlyTempCache: true,
        diskBlockReason: 'readonly',
      });

      // (e) 00000 showcase sandbox still strictly forbids disk writes & blocks includeText:false
      captureSpy.mockClear();
      const showcaseTextOnlyRes = await roRenderHandler({
        params: { url: 'https://example.com/a', includeText: true },
        projectDir: showcaseDir,
        sessionId: 'sess-ro',
        abort: new AbortController().signal,
      });
      expect(captureSpy).toHaveBeenCalledWith(
        'https://example.com/a',
        expect.objectContaining({ captureImages: false, allowDiskWrite: false }),
      );
      expect(showcaseTextOnlyRes.metadata).toMatchObject({
        images: [],
        diskWriteBlocked: true,
        diskBlockReason: 'showcase-sandbox',
      });

      const showcaseNoTextRes = await roRenderHandler({
        params: { url: 'https://example.com/a', includeText: false },
        projectDir: showcaseDir,
        sessionId: 'sess-ro',
        abort: new AbortController().signal,
      });
      expect(showcaseNoTextRes.metadata).toMatchObject({
        blocked: true,
        reason: 'readonly-disk-write-forbidden',
        diskBlockReason: 'showcase-sandbox',
        images: [],
      });
    });
  });
});
