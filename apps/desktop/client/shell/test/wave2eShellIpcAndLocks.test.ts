/**
 * Wave 2E — Shell IPC, Card Locks, AI Supplement Provenance, Writing Rules / Presets /
 * Leader Persona Persistence, Cross-Mode Confirmation Gate, Episode Batch Review & Audit-Rescue Tests.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const ipcHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
const makeMainFrameEvent = vi.hoisted(() => () => {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
});
const invokeSpy = vi.hoisted(() =>
  vi.fn(async (channel: string, ...args: any[]) => {
    const fn = ipcHandlers.get(channel);
    if (!fn) throw new Error(`Unregistered IPC channel: ${channel}`);
    return fn(makeMainFrameEvent(), ...args);
  }),
);

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: any[]) => any) => {
      ipcHandlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
  },
  ipcRenderer: {
    invoke: invokeSpy,
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: vi.fn(),
  },
  webUtils: {
    getPathForFile: vi.fn(),
  },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/db/index', () => ({
  closeDb: vi.fn(),
  getDb: () => {
    throw new Error('Wave 2E unit suite uses isolated temp filesystem without SQLite');
  },
}));

vi.mock('../main/ipc/gitIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/gitIpc')>();
  return {
    ...actual,
    commitProjectCreateNode: vi.fn(),
  };
});

import { allowPath } from '../main/core/pathGuard';
import { registerLintIpc } from '../main/ipc/lintIpc';
import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';
import { projectStructuredReadHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { storySyncApplyHandler } from '../main/ipc/toolHandlers/storySyncHandlers';
import {
  _setAuditRescueRunnerForTest,
  _setClosureUserHomeForTest,
  _setEpisodeBatchReviewerForTest,
  configureWritingStyleAndRulesHandler,
  registerWritingRulesAndBatchIpc,
  reviewEpisodeBatchHandler,
  runAuditRescueHandler,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { exposedDesktopApi } from '../preload/index';
import {
  auditRescueResultSchema,
  EPISODE_BATCH_REVIEW_DIMENSIONS,
} from '@closure/shared-contracts';
import {
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  classifyTool,
  readLeaderPersonaConfig,
  registerBuiltinTools,
  registry,
  renderLeaderPersonaSegment,
  setGenerateTextFn,
} from '@closure/desktop-agent';

function makeToolCtx(projectDir: string, params: Record<string, unknown>) {
  return {
    params,
    projectDir,
    sessionId: 'sess-wave2e',
    abort: new AbortController().signal,
  };
}

describe('Wave 2E: Shell IPC, Card Locks, Provenance, Rules/Persona Persistence & Batch/Rescue', () => {
  let rootTempDir: string;
  let projectDir: string;
  let fakeHomeDir: string;

  beforeEach(() => {
    rootTempDir = mkdtempSync(path.join(tmpdir(), 'closure-wave2e-'));
    projectDir = path.join(rootTempDir, 'book-project');
    fakeHomeDir = path.join(rootTempDir, 'user-home');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(fakeHomeDir, { recursive: true });
    allowPath(rootTempDir);
    allowPath(projectDir);

    _setClosureUserHomeForTest(fakeHomeDir);
    _setEpisodeBatchReviewerForTest(null);
    _setAuditRescueRunnerForTest(null);

    ipcHandlers.clear();
    invokeSpy.mockClear();
    registerProjectMetaIpc();
    registerWritingRulesAndBatchIpc();
    registerLintIpc();
  });

  afterEach(() => {
    _setClosureUserHomeForTest(null);
    _setEpisodeBatchReviewerForTest(null);
    _setAuditRescueRunnerForTest(null);
    rmBestEffort(rootTempDir);
  });

  // ── 1. assetCardsHandlers (`actor: 'agent_tool'`) hard guard + AI supplement ops ──

  describe('1. assetCardsHandlers 单卡锁硬拦截与 [AI 补充] 生命周期', () => {
    it('stamps aiSupplement (source: agent_tool) on add_card and rejects locked remove_card / protected update_card with LOCKED_CARD_PROTECTED', async () => {
      const doc = createEmptyProjectDocument('铁律书', 'novel') as Record<string, any>;
      doc.asset_cards = [
        {
          id: 'char-hero',
          type: 'character',
          name: '沈青竹',
          personality: {
            coreTraits: ['外冷内敛', '极重契约'],
            surface: '冷淡寡言',
            innerTruth: '重情守诺',
          },
          locked: true,
          lockScope: 'core_identity',
          masqueradeIdentities: [
            {
              personaId: 'alias-1',
              codename: '夜鸦',
              layer: 'mid_alias',
              publicMask: '巡夜散修',
              status: 'tightly_hidden',
              knownByCharacterIds: [],
            },
          ],
          details: { weapon: '断霜刃' },
        },
        {
          id: 'gf-system',
          type: 'golden_finger',
          name: '天衍残盘',
          locked: true,
          lockScope: 'full_card',
          suppressionArcs: [
            {
              arcId: 'sup-1',
              title: '界壁反噬休眠',
              suppressionMode: 'full_seal',
              forbiddenCapabilities: ['全图推演'],
              protagonistFallbackMeans: '纯靠阵纹手算破局',
            },
          ],
        },
      ];
      saveProject(projectDir, doc as any);

      // (a) Deleting a locked card is hard-blocked with LOCKED_CARD_PROTECTED (both suggest & autoApply)
      const delRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          actions: [{ op: 'remove_card', cardId: 'char-hero' }],
        }),
      );
      expect(delRes.output).toContain('LOCKED_CARD_PROTECTED');
      expect(delRes.metadata).toMatchObject({
        ok: false,
        isError: true,
        applied: false,
        code: 'LOCKED_CARD_PROTECTED',
      });

      const delAutoRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          autoApply: true,
          actions: [{ op: 'remove_card', cardId: 'char-hero' }],
        }),
      );
      expect(delAutoRes.metadata).toMatchObject({
        ok: false,
        isError: true,
        applied: false,
        code: 'LOCKED_CARD_PROTECTED',
      });

      // (b) Modifying protected core fields (`personality` / `masqueradeIdentities`) on `core_identity` is hard-blocked
      const coreBlockRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          actions: [
            {
              op: 'update_card',
              cardId: 'char-hero',
              patch: {
                personality: { coreTraits: ['轻浮冲动'] },
                masqueradeIdentities: [],
              },
            },
          ],
        }),
      );
      expect(coreBlockRes.metadata).toMatchObject({
        ok: false,
        isError: true,
        code: 'LOCKED_CARD_PROTECTED',
      });
      expect((coreBlockRes.metadata?.blocked as any[])[0].blockedPaths).toEqual(
        expect.arrayContaining(['personality.coreTraits', 'masqueradeIdentities']),
      );

      // (c) Modifying `details` on `full_card` is ALSO hard-blocked
      const fullBlockRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          actions: [
            {
              op: 'update_card',
              cardId: 'gf-system',
              patch: { details: { note: '试图偷改冻结卡' } },
            },
          ],
        }),
      );
      expect(fullBlockRes.metadata?.isError).toBe(true);
      expect(fullBlockRes.metadata?.code).toBe('LOCKED_CARD_PROTECTED');

      // (d) Safe `details` / `tags` update on `core_identity` + `add_card` succeeds and stamps `aiSupplement`
      const okRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          actions: [
            {
              op: 'update_card',
              cardId: 'char-hero',
              patch: {
                details: { weapon: '断霜刃', recentInjury: '左肩寒毒未清' },
                tags: ['守夜人'],
              },
            },
            {
              op: 'add_card',
              card: {
                id: 'char-npc-1',
                type: 'character',
                name: '苏晚萤',
                summary: '药庐掌灯人',
                npcAutonomy: {
                  independentAgenda: '查清药王谷旧案',
                  localSuperiority: '精通南境古毒理',
                },
              },
            },
          ],
        }),
      );
      expect(okRes.metadata).toMatchObject({
        type: 'field_patch',
        field: 'asset_cards',
        action: 'set',
      });
      const stagedCards = okRes.metadata?.data as any[];
      expect(stagedCards).toHaveLength(3);
      doc.asset_cards = stagedCards;
      saveProject(projectDir, doc as any);

      const reloaded = loadProject(projectDir) as Record<string, any>;
      const hero = reloaded.asset_cards.find((c: any) => c.id === 'char-hero');
      expect(hero.personality.coreTraits).toEqual(['外冷内敛', '极重契约']);
      expect(hero.details).toEqual({ weapon: '断霜刃', recentInjury: '左肩寒毒未清' });
      expect(hero.aiSupplement).toMatchObject({
        pendingReview: true,
        kind: 'field_update',
        source: 'agent_tool',
      });

      const npc = reloaded.asset_cards.find((c: any) => c.id === 'char-npc-1');
      expect(npc.aiSupplement).toMatchObject({
        pendingReview: true,
        kind: 'new_card',
        source: 'agent_tool',
      });

      // (e) Support `set_card_lock`, `accept_ai_supplement`, and `revert_ai_supplement` via workbench tool
      const lifecycleRes = await assetCardsUpdateHandler(
        makeToolCtx(projectDir, {
          actions: [
            { op: 'revert_ai_supplement', cardId: 'char-hero' },
            { op: 'accept_ai_supplement', cardId: 'char-npc-1' },
            { op: 'set_card_lock', cardId: 'char-npc-1', locked: true, lockScope: 'core_identity' },
          ],
        }),
      );
      expect(lifecycleRes.metadata).toMatchObject({
        type: 'field_patch',
        field: 'asset_cards',
        action: 'set',
      });
      doc.asset_cards = lifecycleRes.metadata?.data as any[];
      saveProject(projectDir, doc as any);

      const afterLifecycle = loadProject(projectDir) as Record<string, any>;
      const revertedHero = afterLifecycle.asset_cards.find((c: any) => c.id === 'char-hero');
      expect(revertedHero.details).toEqual({ weapon: '断霜刃' });
      expect(revertedHero.aiSupplement).toBeUndefined();

      const acceptedNpc = afterLifecycle.asset_cards.find((c: any) => c.id === 'char-npc-1');
      expect(acceptedNpc.aiSupplement?.pendingReview).toBe(false);
      expect(acceptedNpc.locked).toBe(true);
      expect(acceptedNpc.lockScope).toBe('core_identity');
    });
  });

  // ── 2. storySyncHandlers (`actor: 'story_sync'`) partial strip + chapter provenance ──

  describe('2. storySyncHandlers 自动剥离核心锁字段与章节来源打标', () => {
    it('strips protected core fields on core_identity, skips full_card, and stamps source: story_sync + chapter provenance (incl. 12.5)', async () => {
      const doc = createEmptyProjectDocument('反哺测试书', 'novel') as Record<string, any>;
      doc.novel = {
        chapters: [{ id: 'ch-0012-bonus', title: '雨夜暗室', sort_order: 12, status: 'final' }],
      };
      doc.asset_cards = [
        {
          id: 'char-locked-core',
          type: 'character',
          name: '顾长渊',
          personality: { coreTraits: ['沉稳多谋'] },
          locked: true,
          lockScope: 'core_identity',
          details: { rank: '镇抚使' },
        },
        {
          id: 'char-locked-full',
          type: 'character',
          name: '白鸦先生',
          personality: { coreTraits: ['神秘莫测'] },
          locked: true,
          lockScope: 'full_card',
        },
      ];
      saveProject(projectDir, doc as any);

      const res = await storySyncApplyHandler(
        makeToolCtx(projectDir, {
          runId: 'run-ch12-5',
          chapterId: 'ch-0012-bonus',
          sourceChapterDisplayNumber: '12.5',
          chapterNote: '第 12.5 章 反哺提取',
          patches: [
            {
              field: 'asset_cards',
              action: 'merge',
              fieldVersion: 0,
              generatedBy: 'story-sync-agent',
              data: {
                id: 'char-locked-core',
                type: 'character',
                name: '被篡改名字',
                personality: { coreTraits: ['被篡改性格'] },
                details: { currentClue: '取得玄铁密卷' },
                tags: ['知情人'],
              },
            },
            {
              field: 'asset_cards',
              action: 'merge',
              fieldVersion: 0,
              generatedBy: 'story-sync-agent',
              data: {
                id: 'char-locked-full',
                type: 'character',
                details: { leak: '不应写入' },
              },
            },
            {
              field: 'asset_cards',
              action: 'merge',
              fieldVersion: 0,
              generatedBy: 'story-sync-agent',
              data: {
                id: 'loc-new-pavilion',
                type: 'location',
                name: '听雨暗阁',
                summary: '城南密会据点',
              },
            },
          ],
        }),
      );

      expect(res.metadata?.ok).toBe(true);
      const skipped = res.metadata?.skipped as Array<{ field: string; reason: string }>;
      expect(skipped.some((s) => s.reason.includes('LOCKED_CARD_PROTECTED:PARTIAL_STRIP'))).toBe(
        true,
      );
      expect(skipped.some((s) => s.reason.includes('[LOCKED_CARD_PROTECTED]'))).toBe(true);

      const envelopes = res.metadata?.patches as Array<{ field: string; data: any[] }>;
      expect(envelopes).toHaveLength(1);
      const projectedCards = envelopes[0]!.data;

      // Protected fields (`name`, `personality`) stayed intact while `details` & `tags` landed!
      const coreCard = projectedCards.find((c) => c.id === 'char-locked-core');
      expect(coreCard.name).toBe('顾长渊');
      expect(coreCard.personality.coreTraits).toEqual(['沉稳多谋']);
      expect(coreCard.details).toEqual({ rank: '镇抚使', currentClue: '取得玄铁密卷' });
      expect(coreCard.tags).toEqual(['知情人']);
      expect(coreCard.aiSupplement).toMatchObject({
        pendingReview: true,
        kind: 'field_update',
        source: 'story_sync',
        sourceChapterRef: 'ch-0012-bonus',
        sourceChapterDisplayNumber: '12.5',
      });

      // Full-card locked character remained completely untouched
      const fullCard = projectedCards.find((c) => c.id === 'char-locked-full');
      expect(fullCard.details).toBeUndefined();
      expect(fullCard.aiSupplement).toBeUndefined();

      // Newly discovered location card carries `new_card` + `12.5` provenance
      const newLoc = projectedCards.find((c) => c.id === 'loc-new-pavilion');
      expect(newLoc).toBeDefined();
      expect(newLoc.aiSupplement).toMatchObject({
        pendingReview: true,
        kind: 'new_card',
        source: 'story_sync',
        sourceChapterRef: 'ch-0012-bonus',
        sourceChapterDisplayNumber: '12.5',
      });
    });
  });

  // ── 3. New project initialization (`projectContentMode`) + Presets + LeaderPersona ──

  describe('3. 新建项目模式初始化、全局预设库 (~/.closure/writing-presets/) 与主 Agent 人设持久化', () => {
    it('initializes r18 vs all_ages project via project:save-meta and exposes preload methods', async () => {
      const r18ProjectDir = path.join(rootTempDir, 'r18-novel');
      mkdirSync(r18ProjectDir, { recursive: true });
      allowPath(r18ProjectDir);

      const mainFrame = { isDestroyed: () => false };
      const mainEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };
      const saveMetaFn = ipcHandlers.get('project:save-meta')!;
      const metaRes = await saveMetaFn(mainEvent, r18ProjectDir, {
        name: '绯色迷宫',
        type: 'novel',
        projectContentMode: 'r18',
      });
      expect(metaRes).toEqual({ ok: true });

      const rulesOnDisk = await exposedDesktopApi.setting.loadWritingRules(r18ProjectDir);
      expect(rulesOnDisk.bookDistributionProfile).toBe('adult_native_r18');

      const savedDoc = loadProject(r18ProjectDir) as Record<string, any>;
      expect(savedDoc.meta.content_rating).toMatchObject({
        r18: true,
        sex: 'S4',
        origin: 'manual',
      });
      expect(savedDoc.meta.tags).toContain('R18');

      // Also verify all_ages initialization via `initProjectContentMode` preload call
      const allAgesDir = path.join(rootTempDir, 'public-novel');
      mkdirSync(allAgesDir, { recursive: true });
      allowPath(allAgesDir);
      saveProject(allAgesDir, createEmptyProjectDocument('青云志', 'novel'));

      const initRes = await exposedDesktopApi.setting.initProjectContentMode(
        allAgesDir,
        'all_ages',
      );
      expect(initRes.ok).toBe(true);
      expect(initRes.rules.bookDistributionProfile).toBe('public_serialized');
    });

    it('persists ~/.closure/writing-presets/*.json and global/project LeaderPersonaConfig cleanly while blocking path traversal', async () => {
      // Save global preset via preload -> IPC -> `~/.closure/writing-presets/noir-pack.json`
      const savedPreset = await exposedDesktopApi.setting.saveWritingPreset({
        presetId: 'noir-pack',
        name: '冷峻悬疑混搭包',
        description: '冷白描开篇 + 刀锋精修',
        isAdultR18Only: false,
      });
      expect(savedPreset.presetId).toBe('noir-pack');

      const expectedPresetFile = path.join(
        fakeHomeDir,
        '.closure',
        'preset-hub',
        'packs',
        'noir-pack.json',
      );
      expect(existsSync(expectedPresetFile)).toBe(true);

      const list = await exposedDesktopApi.setting.listWritingPresets();
      expect(list.map((p) => p.presetId)).toEqual(['noir-pack']);

      // Reject path traversal presetId
      await expect(exposedDesktopApi.setting.loadWritingPreset('../escape')).rejects.toThrow(
        /Invalid presetId/,
      );

      const del = await exposedDesktopApi.setting.deleteWritingPreset('noir-pack');
      expect(del).toEqual({ deleted: true });
      expect(await exposedDesktopApi.setting.listWritingPresets()).toEqual([]);

      // LeaderPersonaConfig default = closure_engineer ('可露希尔')
      const defaultPersona = await exposedDesktopApi.setting.loadGlobalLeaderPersona();
      expect(defaultPersona.presetId).toBe('closure_engineer');

      await exposedDesktopApi.setting.saveGlobalLeaderPersona({
        presetId: 'professional_editor',
        userHonorific: '老师',
        quirkIntensity: 'subtle',
      });
      expect((await exposedDesktopApi.setting.loadGlobalLeaderPersona()).presetId).toBe(
        'professional_editor',
      );

      // Project-level override takes precedence when enabled
      await exposedDesktopApi.setting.saveProjectLeaderPersona(projectDir, {
        mode: 'override',
        overrideConfig: {
          enabled: true,
          presetId: 'closure_engineer',
          authorTitle: '博士',
          quirkLevel: 'lively',
        },
      });
      const effective = await exposedDesktopApi.setting.resolveEffectiveLeaderPersona(projectDir);
      expect(effective.presetId).toBe('closure_engineer');
      expect(effective.authorTitle).toBe('博士');
      expect(effective.quirkLevel).toBe('lively');
    });
  });

  // ── 4. `configure_writing_style_and_rules` + Cross-mode `confirmedByUser: true` hard gate ──

  describe('4. configure_writing_style_and_rules 一句话配风、按卷章名豁免与全年龄<->R18 二次确认硬门禁', () => {
    it('blocks silent all_ages <-> r18 mode switch without confirmedByUser: true, preserves existing chapters byte-for-byte, and configures volume title rules + R18 subtone', async () => {
      const doc = createEmptyProjectDocument('双形态长篇', 'novel') as Record<string, any>;
      doc.novel = {
        chapters: [{ id: 'ch-0001', title: '雪夜来客', sort_order: 1, status: 'final' }],
      };
      saveProject(projectDir, doc as any);

      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      const ch1Path = path.join(chaptersDir, 'ch-0001.md');
      const originalChapterContent =
        '# 第一章 雪夜来客\n\n风雪拍打着残破的驿站木门，檐下铁马叮当乱响。\n';
      writeFileSync(ch1Path, originalChapterContent, 'utf-8');

      // 1) Configure per-volume title pattern via natural-language one-sentence instruction (same mode -> no confirmation needed)
      const volTitleRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          instruction: '第2卷所有章名统一用中文短词破折号加英文命题，比如《沉沦——The Revolution》',
        }),
      );
      expect(volTitleRes.metadata?.ok).toBe(true);
      expect(volTitleRes.output).toContain('banEmDash');
      const rulesAfterVol = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(rulesAfterVol.chapterTitlePolicy.volumeOverrides['vol-2']?.exampleTitles).toContain(
        '沉沦——The Revolution',
      );
      expect(rulesAfterVol.chapterTitlePolicy.volumeOverrides['vol-2']?.antiCloneMode).toBe(
        'fixed_pattern_vary_core',
      );

      // 2) Attempt switching to R18 WITHOUT `confirmedByUser: true` -> MUST return confirmation payload and NOT modify disk
      const unconfirmedSwitch = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          instruction: '把本书切换为原生R18模式，采用强弱博弈支配臣服 D/s 张力与直白坦诚用词',
        }),
      );
      expect(unconfirmedSwitch.output).toContain('CONTENT_MODE_SWITCH_CONFIRM_REQUIRED');
      expect(unconfirmedSwitch.metadata).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED',
        fromMode: 'all_ages',
        toMode: 'r18',
        existingChapterCount: 1,
      });

      // Verify on-disk profile is STILL `public_serialized`!
      expect(
        (await exposedDesktopApi.setting.loadWritingRules(projectDir)).bookDistributionProfile,
      ).toBe('public_serialized');

      // 3) Re-run Agent tool WITH `confirmedByUser: true` -> MUST STILL fail closed (Macro P1-2: LLM cannot self-approve cross-mode switch)
      const selfConfirmedSwitch = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          instruction: '把本书切换为原生R18模式，采用强弱博弈支配臣服 D/s 张力与直白坦诚用词',
          confirmedByUser: true,
        }),
      );
      expect(selfConfirmedSwitch.metadata).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED',
        fromMode: 'all_ages',
        toMode: 'r18',
        manualConfirmationOnly: true,
        ignoredAgentSelfConfirmation: true,
      });
      expect(
        (await exposedDesktopApi.setting.loadWritingRules(projectDir)).bookDistributionProfile,
      ).toBe('public_serialized');

      // Human UI IPC (`writing-rules:save`) WITH `confirmedByUser: true` performs the cross-mode switch cleanly
      const humanConfirmedSwitch = await exposedDesktopApi.setting.saveWritingRules(
        projectDir,
        { bookDistributionProfile: 'adult_native_r18' },
        { confirmedByUser: true },
      );
      expect(humanConfirmedSwitch).toMatchObject({
        ok: true,
        contentMode: 'r18',
        modeSwitched: true,
      });

      // Same-mode R18 subtone configuration via Agent tool then succeeds and keeps `ch-0001.md` untouched!
      const r18SubtoneRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          instruction: '采用强弱博弈支配臣服 D/s 张力与直白坦诚用词',
        }),
      );
      expect(r18SubtoneRes.metadata).toMatchObject({
        ok: true,
        applied: true,
        contentMode: 'r18',
        modeSwitched: false,
      });

      const r18Rules = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(r18Rules.bookDistributionProfile).toBe('adult_native_r18');
      expect(r18Rules.adultIntimacy.intimacyTone).toBe('power_tension_yielding');
      expect(r18Rules.adultIntimacy.arousalGatePolicy).toBe('unrestricted_erotica');
      expect(r18Rules.adultIntimacy.dictionTier).toBe('direct_candid');

      // Chapter 1 bytes are 100% preserved!
      expect(readFileSync(ch1Path, 'utf-8')).toBe(originalChapterContent);

      // 4) Switching back `r18 -> all_ages` via renderer IPC without `confirmedByUser: true` ALSO gates!
      const ipcGateBack = await exposedDesktopApi.setting.saveWritingRules(projectDir, {
        bookDistributionProfile: 'public_serialized',
      });
      expect(ipcGateBack.ok).toBe(false);
      if (!ipcGateBack.ok) {
        expect(ipcGateBack.code).toBe('CONTENT_MODE_SWITCH_CONFIRM_REQUIRED');
        expect(ipcGateBack.fromMode).toBe('r18');
        expect(ipcGateBack.toMode).toBe('all_ages');
      }

      const ipcConfirmedBack = await exposedDesktopApi.setting.saveWritingRules(
        projectDir,
        { bookDistributionProfile: 'dual_track_hybrid' },
        { confirmedByUser: true },
      );
      expect(ipcConfirmedBack.ok).toBe(true);
      expect(readFileSync(ch1Path, 'utf-8')).toBe(originalChapterContent);
    });
  });

  // ── 5. `review_episode_batch` & `run_audit_rescue` + tool registry / workbenchEffects ──

  describe('5. review_episode_batch 连排体检与 run_audit_rescue 过审急救 L1 门禁', () => {
    it('registers all 3 Wave 2E tools in toolExecution + workbenchEffects and runs episode batch review cleanly', async () => {
      const tools = listRegisteredTools();
      expect(tools).toEqual(
        expect.arrayContaining([
          'configure_writing_style_and_rules',
          'review_episode_batch',
          'run_audit_rescue',
        ]),
      );

      expect(workbenchEffectTargets('configure_writing_style_and_rules', {})).toEqual([
        { domain: 'file', id: 'settings/writing-rules.json' },
      ]);
      expect(workbenchEffectTargets('run_audit_rescue', { chapterId: 'ch-0005' })).toEqual([
        { domain: 'chapter', id: 'ch-0005' },
      ]);

      const doc = createEmptyProjectDocument('体检测试书', 'novel') as Record<string, any>;
      doc.world_setting = {
        world_guardrails: {
          antiDeusExMachinaAndSanderson: {
            enabled: true,
            forbidUnplantedSaviorOrPower: true,
            enforceThreeLegalEntrances: true,
            preferDepthOverNewSystems: true,
          },
        },
      };
      doc.episode_outlines = [
        {
          id: 'ep-1',
          index: 1,
          phase_ref: 'vol-1',
          title: '命运的齿轮开始转动',
          summary: '主角在绝境中临时顿悟秒杀强敌',
          hook: '门外传来脚步声',
        },
        {
          id: 'ep-2',
          index: 2,
          phase_ref: 'vol-1',
          title: '雨夜潜入暗巷追查密信',
          summary: '追踪密信线索并付出左臂轻伤代价',
          hook: '门外传来脚步声',
        },
      ];
      saveProject(projectDir, doc as any);

      // Renderer IPC invocation via preload bridge
      const ipcReview = await exposedDesktopApi.setting.runEpisodeBatchReview(projectDir, {
        phaseId: 'vol-1',
        rangePreset: 'first_5',
      });
      expect(ipcReview.ok).toBe(true);
      if (ipcReview.ok) {
        expect(ipcReview.report.singlePassGuaranteed).toBe(true);
        expect(ipcReview.report.dimensionStatuses).toHaveLength(11);
        expect(ipcReview.badges['ep-1']).toBe('block');
        expect(ipcReview.badges['ep-2']).toBe('warn');
      }

      // Workbench tool invocation with injected agent reviewer runner
      _setEpisodeBatchReviewerForTest(async ({ request }) => ({
        verdict: 'pass',
        phaseId: request.phaseId,
        reviewedEpisodeIds: request.episodeIds,
        summary: '自定义 Agent 节点单轮复核通过',
        dimensionStatuses: ipcReview.ok
          ? ipcReview.report.dimensionStatuses.map((d) => ({ ...d, status: 'pass' as const }))
          : [],
        findings: [],
        singlePassGuaranteed: true,
        reviewedAt: new Date().toISOString(),
      }));

      const toolReview = await reviewEpisodeBatchHandler(
        makeToolCtx(projectDir, { phaseId: 'vol-1', rangePreset: 'first_10' }),
      );
      expect(toolReview.metadata).toMatchObject({ ok: true });
      expect(toolReview.output).toContain('自定义 Agent 节点单轮复核通过');
    });

    it('runs audit_rescue with lossless pre_audit_uncut snapshot, passes L1 0-byte outside-anchor diff + [0.85, 1.15] ratio, and rejects out-of-ratio candidate', async () => {
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      const chPath = path.join(chaptersDir, 'ch-0008.md');
      const rawChapter =
        '---\ntitle: 夜雨孤灯\n---\n' +
        '前文铺垫段落完全合法，窗外雨声渐急，桌上的茶盏早已冷透。\n\n' +
        '帐中春光靡丽，两人赤裸缠绵，低沉的喘息在狭小暗室里回荡不休。\n\n' +
        '后文收束段落同样逐字锁定，远处更鼓敲过三声，天色将明。\n';
      writeFileSync(chPath, rawChapter, 'utf-8');

      // 1) Read-only preview scan (`applyToChapter: false`, `saveSnapshot` omitted) MUST NOT write snapshot files
      const previewOutcome = await exposedDesktopApi.setting.runAuditRescue(projectDir, {
        chapterId: 'ch-0008',
        platformHitKeywords: ['春光', '赤裸', '缠绵', '喘息'],
        preserveWordCount: true,
        preferredStrategy: 'imagery_metaphor',
        applyToChapter: false,
      });

      expect(previewOutcome.ok).toBe(true);
      if (previewOutcome.ok) {
        expect(previewOutcome.appliedToDisk).toBe(false);
        expect(previewOutcome.guardReport.passed).toBe(true);
        expect(previewOutcome.guardReport.outsideAnchorByteDiff).toBe(0);
        expect(previewOutcome.guardReport.anchorLengthRatio).toBeGreaterThanOrEqual(0.85);
        expect(previewOutcome.guardReport.anchorLengthRatio).toBeLessThanOrEqual(1.15);
        expect(previewOutcome.result.preAuditUncutSnapshotSaved).toBe(false);
        expect(previewOutcome.result.snapshotRef).toBeUndefined();
        expect(existsSync(path.join(projectDir, '.closure', 'snapshots', 'pre_audit_uncut'))).toBe(
          false,
        );
        // Chapter file untouched in preview mode
        expect(readFileSync(chPath, 'utf-8')).toBe(rawChapter);
      }

      // 2) Dirty in-memory `manuscriptText` buffer is used as scan & L1 guard baseline without touching disk or snapshots
      const dirtyBuffer =
        '---\ntitle: 夜雨孤灯（未保存草稿）\n---\n' +
        '编辑器内存新增导语：檐角铁马叮当，夜色如墨。\n\n' +
        '帐中春光靡丽，两人赤裸缠绵，低沉的喘息在狭小暗室里回荡不休。\n\n' +
        '内存未落盘尾段：鸡鸣初起，船帆渐远。\n';
      const dirtyPreview = await exposedDesktopApi.setting.runAuditRescue(projectDir, {
        chapterId: 'ch-0008',
        manuscriptText: dirtyBuffer,
        platformHitKeywords: ['春光', '赤裸', '缠绵', '喘息'],
        preserveWordCount: true,
        preferredStrategy: 'imagery_metaphor',
        applyToChapter: false,
      });
      expect(dirtyPreview.ok).toBe(true);
      if (dirtyPreview.ok) {
        expect(dirtyPreview.guardReport.passed).toBe(true);
        expect(dirtyPreview.guardReport.outsideAnchorByteDiff).toBe(0);
        expect(dirtyPreview.rescuedPreviewText).toContain('编辑器内存新增导语：檐角铁马叮当');
        expect(dirtyPreview.rescuedPreviewText).toContain('内存未落盘尾段：鸡鸣初起');
        expect(dirtyPreview.result.preAuditUncutSnapshotSaved).toBe(false);
        expect(readFileSync(chPath, 'utf-8')).toBe(rawChapter);
      }

      // 3) Explicit `saveSnapshot: true` saves lossless uncut snapshot
      const snapshotOutcome = await exposedDesktopApi.setting.runAuditRescue(projectDir, {
        chapterId: 'ch-0008',
        platformHitKeywords: ['春光', '赤裸', '缠绵', '喘息'],
        preserveWordCount: true,
        preferredStrategy: 'imagery_metaphor',
        applyToChapter: false,
        saveSnapshot: true,
      });
      expect(snapshotOutcome.ok).toBe(true);
      if (snapshotOutcome.ok) {
        expect(snapshotOutcome.result.preAuditUncutSnapshotSaved).toBe(true);
        const snapFullPath = path.join(projectDir, snapshotOutcome.result.snapshotRef!);
        expect(existsSync(snapFullPath)).toBe(true);
        expect(readFileSync(snapFullPath, 'utf-8')).toBe(rawChapter);
      }

      // Inject an out-of-bounds candidate that shrinks length to 10% -> L1 guard MUST reject!
      _setAuditRescueRunnerForTest(async ({ chapterText }) => {
        const idx = chapterText.indexOf('帐中春光靡丽');
        return {
          anchors: [
            {
              spanId: 'span-bad',
              startOffset: idx,
              endOffset: idx + 30,
              originalText: chapterText.slice(idx, idx + 30),
              riskLevel: 'high_redline',
              matchedTerms: ['赤裸'],
              reason: '测试超界缩写拦截',
            },
          ],
          candidates: [
            {
              candidateId: 'cand-too-short',
              spanId: 'span-bad',
              strategy: 'curtain_montage',
              replacementText: '略。',
              lengthRatio: 0.06,
              redlineHitsAfter: 0,
              rationale: '违规大幅删减',
            },
          ],
        };
      });

      const rejectedRes = await runAuditRescueHandler(
        makeToolCtx(projectDir, {
          chapterId: 'ch-0008',
          preserveWordCount: true,
          applyToChapter: true,
        }),
      );
      expect(rejectedRes.metadata?.isError).toBe(true);
      expect(rejectedRes.metadata?.ok).toBe(false);
      expect(rejectedRes.metadata?.code).toBe('L1_GUARD_REJECTED');
      expect(readFileSync(chPath, 'utf-8')).toBe(rawChapter);

      // Reset override and verify clean 0-sensitive-word chapter returns anchors: [] without secondary rescan
      _setAuditRescueRunnerForTest(null);
      const cleanChPath = path.join(chaptersDir, 'ch-clean-0009.md');
      const cleanChapterText =
        '---\ntitle: 清晨茶叙\n---\n清晨书房风平浪静，檐下雀鸟轻鸣，沈砚翻开旧卷宗逐页核对粮草账目。\n';
      writeFileSync(cleanChPath, cleanChapterText, 'utf-8');
      const cleanOutcome = await exposedDesktopApi.setting.runAuditRescue(projectDir, {
        chapterId: 'ch-clean-0009',
        preserveWordCount: true,
        applyToChapter: true,
      });
      expect(cleanOutcome.ok).toBe(true);
      if (cleanOutcome.ok) {
        expect(cleanOutcome.result.anchors).toEqual([]);
        expect(cleanOutcome.result.candidates).toEqual([]);
        expect(cleanOutcome.guardReport.passed).toBe(true);
        expect(cleanOutcome.appliedToDisk).toBe(false);
        expect(cleanOutcome.rescuedPreviewText).toBe(cleanChapterText);
      }
    });
  });

  // ── 6. Content Redline Guard (#12 Zero Age Preaching + #17 Zero Moral Preaching) ──

  describe('6. 全局红线扫描（#12 零年龄说教词 + #17 零道德说教束缚词）', () => {
    it('contains zero age-constraint or moral-preaching terms across all Wave 2E authored shell & glue files', () => {
      const shellRoot = path.resolve(__dirname, '..');
      const agentRoot = path.resolve(shellRoot, '../../agent');
      const wave2eFiles = [
        path.join(shellRoot, 'main/ipc/toolHandlers/assetCardsHandlers.ts'),
        path.join(shellRoot, 'main/ipc/toolHandlers/storySyncHandlers.ts'),
        path.join(shellRoot, 'main/ipc/toolHandlers/writingRulesAndBatchHandlers.ts'),
        path.join(shellRoot, 'main/ipc/agentIpc.ts'),
        path.join(shellRoot, 'main/ipc/toolExecution.ts'),
        path.join(shellRoot, 'main/core/workbenchEffects.ts'),
        path.join(shellRoot, 'main/ipc/projectIpc.ts'),
        path.join(shellRoot, 'main/ipc/projectMetaIpc.ts'),
        path.join(shellRoot, 'main/ipc/lintIpc.ts'),
        path.join(shellRoot, 'preload/index.ts'),
        path.join(agentRoot, 'src/index.ts'),
        path.join(agentRoot, 'src/tool/builtin.ts'),
        path.join(agentRoot, 'src/tool/write-chapter.ts'),
        path.join(agentRoot, 'src/runtime/toolPolicy.ts'),
        path.join(agentRoot, 'src/agent/bridgeExecutor.ts'),
        path.join(agentRoot, 'src/lint/lintEngine.ts'),
        path.join(agentRoot, 'src/lint/lintLedger.ts'),
        path.join(agentRoot, 'src/nodes/lint-node.ts'),
        path.join(agentRoot, 'src/nodes/writing-memory.ts'),
        path.join(agentRoot, 'src/nodes/multi-review-node.ts'),
        path.join(agentRoot, 'src/writing-rules/dualTrackCanonIsolation.ts'),
        path.join(agentRoot, 'src/writing-rules/episodeBatchReviewGuardrails.ts'),
        path.join(agentRoot, 'src/writing-rules/projectRulesLoader.ts'),
        path.resolve(shellRoot, '../../../../packages/shared-contracts/src/contracts/project.ts'),
      ];

      const bannedAgeTerms =
        /必须成年|成年角色|成年虚构底线|未成年|年满\s*18|年龄限制|年龄底线|角色年龄/;
      const bannedMoralTerms =
        /道德底线|公序良俗|三观端正|健康向上|平等温和|禁止调教|禁止施虐|不良导向|低俗色情/;

      for (const filePath of wave2eFiles) {
        const content = readFileSync(filePath, 'utf-8');
        expect(content, `Age constraint term leaked in ${filePath}`).not.toMatch(bannedAgeTerms);
        expect(content, `Moral preaching term leaked in ${filePath}`).not.toMatch(bannedMoralTerms);
      }
    });
  });

  // ── 7. Cross-Package Glue & Preload UI Alias Compatibility (#51 + #52) ──

  describe('7. desktop-agent ↔ desktop-shell 跨包接线与 Preload 别名兼容', () => {
    it('wires LeaderPersonaConfig provider into desktop-agent runtime (global + project override live resolution)', async () => {
      await exposedDesktopApi.setting.saveGlobalLeaderPersona({
        presetId: 'closure_engineer',
        authorTitle: '博士',
        quirkLevel: 'lively',
      });
      const globalResolved = await readLeaderPersonaConfig({ projectPath: projectDir });
      expect(globalResolved.authorTitle).toBe('博士');
      expect(renderLeaderPersonaSegment(globalResolved)).toContain('博士');

      await exposedDesktopApi.setting.saveProjectLeaderPersona(projectDir, {
        mode: 'override',
        overrideConfig: {
          presetId: 'professional_editor',
          authorTitle: '总编大人',
          quirkLevel: 'subtle',
        },
      });
      const resolvedForProject = await readLeaderPersonaConfig({ projectPath: projectDir });
      expect(resolvedForProject.presetId).toBe('professional_editor');
      expect(resolvedForProject.authorTitle).toBe('总编大人');
      expect((await readLeaderPersonaConfig()).authorTitle).toBe('博士');
    });

    it('registers 3 new workbench tools in builtin.ts, classifies write/read policy, allows preview via handleToolExecute, and attaches effectEvidence on disk writes', async () => {
      registerBuiltinTools();
      expect(registry.get('configure_writing_style_and_rules')).toBeDefined();
      expect(registry.get('review_episode_batch')).toBeDefined();
      expect(registry.get('run_audit_rescue')).toBeDefined();
      expect(registry.get('asset_cards_update')?.description).toContain('set_card_lock');

      expect(classifyTool('configure_writing_style_and_rules')).toBe('write');
      expect(classifyTool('run_audit_rescue')).toBe('write');
      expect(classifyTool('review_episode_batch')).toBe('read');

      // Preview mode (`applyToChapter: false`) and `list_presets` pass handleToolExecute without native write occurrence
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      const chPath = path.join(chaptersDir, 'ch-glue-01.md');
      const rawText = '前文安全叙事。\n\n帐中春光靡丽，两人赤裸缠绵。\n\n后文安全收束。\n';
      writeFileSync(chPath, rawText, 'utf-8');

      const previewViaExec = await handleToolExecute({
        toolId: 'run_audit_rescue',
        params: {
          chapterId: 'ch-glue-01',
          platformHitKeywords: ['春光', '赤裸', '缠绵'],
          applyToChapter: false,
        },
        projectDir,
        sessionId: 'sess-glue',
        abort: new AbortController().signal,
      });
      expect(previewViaExec.metadata).toMatchObject({ ok: true, appliedToDisk: false });
      expect(previewViaExec.effectEvidence?.applied).toBe(false);
      expect(readFileSync(chPath, 'utf-8')).toBe(rawText);

      const listPresetsExec = await handleToolExecute({
        toolId: 'configure_writing_style_and_rules',
        params: { action: 'list_presets' },
        projectDir,
        sessionId: 'sess-glue',
        abort: new AbortController().signal,
      });
      expect(listPresetsExec.metadata).toMatchObject({ ok: true });
      expect(listPresetsExec.effectEvidence).toBeUndefined();

      // Disk-writing handler branches attach first-party effectEvidence
      const ruleWriteRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, { instruction: '开篇切入干脆利落' }),
      );
      expect(ruleWriteRes.effectEvidence).toMatchObject({
        adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
        verifiedBy: 'configure_writing_style_and_rules',
        applied: true,
      });

      // Without LLM configured (WS-3), runAuditRescue returns empty candidates and never fabricates offline templates
      const noLlmRescueRes = await runAuditRescueHandler(
        makeToolCtx(projectDir, {
          chapterId: 'ch-glue-01',
          platformHitKeywords: ['春光', '赤裸', '缠绵'],
          applyToChapter: true,
        }),
      );
      expect(noLlmRescueRes.metadata).toMatchObject({ ok: true, appliedToDisk: false });
      expect(readFileSync(chPath, 'utf-8')).toBe(rawText);

      // With LLM / mock candidate injected, disk-writing handler branch applies L1-valid rewrite & attaches effectEvidence
      _setAuditRescueRunnerForTest(async ({ chapterText }) => {
        const target = '帐中春光靡丽，两人赤裸缠绵。';
        const idx = chapterText.indexOf(target);
        return {
          anchors: [
            {
              spanId: 'span-glue-1',
              startOffset: idx,
              endOffset: idx + target.length,
              originalText: target,
              riskLevel: 'high_redline',
              matchedTerms: ['春光', '赤裸', '缠绵'],
              reason: '敏感词命中测试',
            },
          ],
          candidates: [
            {
              candidateId: 'cand-glue-1',
              spanId: 'span-glue-1',
              strategy: 'imagery_metaphor',
              replacementText: '烛影摇红未歇，窗外夜雨渐密。',
              lengthRatio: 1,
              redlineHitsAfter: 0,
              rationale: '意象留白改写',
            },
          ],
        };
      });
      try {
        const rescueWriteRes = await runAuditRescueHandler(
          makeToolCtx(projectDir, {
            chapterId: 'ch-glue-01',
            platformHitKeywords: ['春光', '赤裸', '缠绵'],
            applyToChapter: true,
          }),
        );
        expect(rescueWriteRes.metadata).toMatchObject({ ok: true, appliedToDisk: true });
        expect(rescueWriteRes.effectEvidence).toMatchObject({
          adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
          verifiedBy: 'run_audit_rescue',
          applied: true,
        });
      } finally {
        _setAuditRescueRunnerForTest(null);
      }
    });

    it('invokes desktop-agent runEpisodeBatchReview dual-arg signature when generate is active and falls back cleanly on LLM error', async () => {
      const doc = createEmptyProjectDocument('跨包体检书', 'novel') as Record<string, any>;
      doc.episode_outlines = [
        {
          id: 'ep-a1',
          index: 1,
          phase_ref: 'vol-1',
          title: '夜探古祠',
          summary: '主角潜入古祠查探旧碑线索',
          hook: '石碑背后浮现暗格',
        },
      ];
      saveProject(projectDir, doc as any);

      try {
        setGenerateTextFn(async () => ({
          content: JSON.stringify({
            verdict: 'pass',
            summary: '真实 desktop-agent 节点单轮体检完成',
            dimensionStatuses: EPISODE_BATCH_REVIEW_DIMENSIONS.map((dimension) => ({
              dimension,
              status: 'pass',
              note: '通过',
            })),
            findings: [],
          }),
        }));

        const llmRes = await exposedDesktopApi.setting.runEpisodeBatchReview(projectDir, {
          phaseId: 'vol-1',
          rangePreset: 'first_5',
        });
        expect(llmRes.ok).toBe(true);
        if (llmRes.ok) {
          expect(llmRes.report.summary).toBe('真实 desktop-agent 节点单轮体检完成');
          expect(llmRes.report.singlePassGuaranteed).toBe(true);
        }

        // Now simulate offline/throwing generate -> must fall back to local report cleanly
        setGenerateTextFn(async () => {
          throw new Error('offline-no-model');
        });
        const fallbackRes = await exposedDesktopApi.setting.runEpisodeBatchReview(projectDir, {
          phaseId: 'vol-1',
          rangePreset: 'first_5',
        });
        expect(fallbackRes.ok).toBe(true);
        if (fallbackRes.ok) {
          expect(fallbackRes.report.dimensionStatuses).toHaveLength(11);
          expect(
            fallbackRes.report.dimensionStatuses.some(
              (d) => d.note === '本次模型回执异常，暂未完成该维判定',
            ),
          ).toBe(false);
        }
      } finally {
        setGenerateTextFn(null as any);
      }
    });

    it('supports all Wave 3 UI Preload aliases including single-object AuditRescueDrawer call shape', async () => {
      const initRes = await exposedDesktopApi.setting.initProjectContentMode(projectDir, 'r18');
      expect(initRes.ok).toBe(true);
      expect(initRes.rules.bookDistributionProfile).toBe('adult_native_r18');

      const rulesA = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      const rulesB = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(rulesA.bookDistributionProfile).toBe('adult_native_r18');
      expect(rulesB.bookDistributionProfile).toBe('adult_native_r18');
      expect('readWritingRules' in exposedDesktopApi.setting).toBe(false);
      expect('getWritingRules' in exposedDesktopApi.setting).toBe(false);
      expect('writeWritingRules' in exposedDesktopApi.setting).toBe(false);
      expect('auditRescue' in exposedDesktopApi.setting).toBe(false);

      const saveAliasRes = await exposedDesktopApi.setting.saveWritingRules(projectDir, {
        chapterTitlePolicy: {
          ...rulesA.chapterTitlePolicy,
          generalChecks: {
            ...rulesA.chapterTitlePolicy.generalChecks,
            minChars: 4,
            maxChars: 12,
          },
        },
      });
      expect(saveAliasRes.ok).toBe(true);

      const loadedOverride = await exposedDesktopApi.setting.loadProjectLeaderPersona(projectDir);
      expect(loadedOverride.mode).toBe('inherit_global');

      // AuditRescueDrawer.tsx 1-arg payload returning AuditRescueResult directly
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      writeFileSync(
        path.join(chaptersDir, 'ch-drawer-01.md'),
        '安全段落一。\n\n帐中春光靡丽，两人赤裸缠绵。\n\n安全段落二。\n',
        'utf-8',
      );
      const drawerResult = await exposedDesktopApi.setting.runAuditRescue({
        projectPath: projectDir,
        chapterId: 'ch-drawer-01',
        platformHitKeywords: ['春光', '赤裸', '缠绵'],
        manualRanges: [],
        preferredStrategy: 'imagery_metaphor',
        strictnessLevel: 'standard_platform',
        preserveWordCount: true,
      });
      const parsed = auditRescueResultSchema.safeParse(drawerResult);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.chapterId).toBe('ch-drawer-01');
        expect(parsed.data.anchors.length).toBeGreaterThanOrEqual(1);
        // WS-3: Without LLM configured, offline romance templates were removed -> empty candidates & no disk snapshot/write
        expect(parsed.data.candidates).toEqual([]);
        expect(parsed.data.preAuditUncutSnapshotSaved).toBe(false);
      }
    });
  });

  // ── 8. Final-Reviewer Backend Regression Suite (BLOCKER-2 + IMPORTANT-3/4/5) ──

  describe('8. 终审后端修复回归测试（双轨契约同步、Lint 尺度/专名路由、分卷章名删除、outline_v2 字段对齐）', () => {
    it('BLOCKER-2: project:sync-chapters-meta persists all 8 dual-track chapter fields and retains them across subsequent partial syncs', async () => {
      const doc = createEmptyProjectDocument('双轨持久化测试书', 'novel') as Record<string, any>;
      saveProject(projectDir, doc as any);

      const syncRes = await exposedDesktopApi.project.syncChaptersMeta(projectDir, [
        {
          id: 'ch-0012',
          title: '第十二章 雨夜来客',
          sort_order: 120,
          word_count: 3500,
          status: 'final',
          chapter_kind: 'mainline',
          display_number: '12',
          distribution_mode: 'public_platform',
          canon_memory_policy: 'full_canon_merge',
        },
        {
          id: 'ch-0012-5',
          title: '番外 屏风红烛',
          sort_order: 125,
          word_count: 2800,
          status: 'draft',
          chapter_kind: 'interlude_bonus',
          display_number: '12.5',
          distribution_mode: 'internal_unlocked',
          canon_memory_policy: 'facts_only_sanitized',
          unlocked_rating_ceiling: { sex: 'S3', violence: 'V1' },
          source_mainline_chapter_id: 'ch-0012',
          candidate_titles: ['屏风红烛', '暗香夜雨'],
          sanitized_fact_summary: '两人在客栈密室交换玉佩信物并敲定北上路线。',
        },
      ]);
      expect(syncRes).toEqual({ ok: true });

      const reloaded1 = loadProject(projectDir) as Record<string, any>;
      const ch125 = reloaded1.novel.chapters.find((c: any) => c.id === 'ch-0012-5');
      expect(ch125).toMatchObject({
        id: 'ch-0012-5',
        chapter_kind: 'interlude_bonus',
        display_number: '12.5',
        distribution_mode: 'internal_unlocked',
        canon_memory_policy: 'facts_only_sanitized',
        unlocked_rating_ceiling: { sex: 'S3', violence: 'V1' },
        source_mainline_chapter_id: 'ch-0012',
        candidate_titles: ['屏风红烛', '暗香夜雨'],
        sanitized_fact_summary: '两人在客栈密室交换玉佩信物并敲定北上路线。',
      });

      // Subsequent partial 6-field sync (e.g. legacy caller updating word_count/title) MUST NOT strip dual-track fields!
      const partialSyncRes = await exposedDesktopApi.project.syncChaptersMeta(projectDir, [
        {
          id: 'ch-0012',
          title: '第十二章 雨夜来客',
          sort_order: 120,
          word_count: 3550,
          status: 'final',
        },
        {
          id: 'ch-0012-5',
          title: '番外 屏风红烛（修订）',
          sort_order: 125,
          word_count: 2950,
          status: 'revised',
        },
      ]);
      expect(partialSyncRes).toEqual({ ok: true });

      const reloaded2 = loadProject(projectDir) as Record<string, any>;
      const ch125After = reloaded2.novel.chapters.find((c: any) => c.id === 'ch-0012-5');
      expect(ch125After.title).toBe('番外 屏风红烛（修订）');
      expect(ch125After.word_count).toBe(2950);
      expect(ch125After.chapter_kind).toBe('interlude_bonus');
      expect(ch125After.display_number).toBe('12.5');
      expect(ch125After.distribution_mode).toBe('internal_unlocked');
      expect(ch125After.canon_memory_policy).toBe('facts_only_sanitized');
      expect(ch125After.unlocked_rating_ceiling).toEqual({ sex: 'S3', violence: 'V1' });
      expect(ch125After.source_mainline_chapter_id).toBe('ch-0012');
      expect(ch125After.candidate_titles).toEqual(['屏风红烛', '暗香夜雨']);
      expect(ch125After.sanitized_fact_summary).toBe('两人在客栈密室交换玉佩信物并敲定北上路线。');
    });

    it('IMPORTANT-3: lint:scan-full & lint:apply-fix route writing-rules.json bookDistributionProfile, chapter distributionMode & asset_cards exemptions', async () => {
      await exposedDesktopApi.setting.saveWritingRules(projectDir, {
        bookDistributionProfile: 'dual_track_hybrid',
      });
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });

      const sharedProse =
        '代号咬碎了一口银牙的探子与瞳孔地震穿过庭院,夜风微凉。帷幕后一丝不挂的身影轻轻颤动。苏醒的巨龙在夜色中蠢蠢欲动，探向神秘的桃源。';
      writeFileSync(path.join(chaptersDir, 'ch-pub.md'), sharedProse, 'utf-8');
      writeFileSync(path.join(chaptersDir, 'ch-12-5.md'), `\u200B${sharedProse}`, 'utf-8');

      const doc = createEmptyProjectDocument('Lint双轨测试书', 'novel') as Record<string, any>;
      doc.asset_cards = [
        {
          id: 'char-1',
          type: 'character',
          name: '瞳孔地震',
          personality: { coreTraits: ['冷静'], surface: '温和', innerTruth: '果决' },
          masqueradeIdentities: [
            {
              personaId: 'm-1',
              codename: '咬碎了一口银牙',
              layer: 'mid_alias',
              status: 'tightly_hidden',
            },
          ],
        },
      ];
      doc.novel ??= { chapters: [] };
      doc.novel.chapters = [
        {
          id: 'ch-pub',
          title: '公开主线章',
          sort_order: 1,
          chapter_kind: 'mainline',
          display_number: '12',
          distribution_mode: 'public_platform',
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-pub.md' }],
        },
        {
          id: 'ch-12-5',
          title: '私密番外章',
          sort_order: 2,
          chapter_kind: 'interlude_bonus',
          display_number: '12.5',
          distribution_mode: 'internal_unlocked',
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
        },
      ];
      saveProject(projectDir, doc as any);

      const mainFrame = { isDestroyed: () => false };
      const mainEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };
      const scanFullFn = ipcHandlers.get('lint:scan-full')!;
      const scanRes = await scanFullFn(mainEvent, { projectPath: projectDir });
      expect(scanRes.ok).toBe(true);

      const pubRep = scanRes.report.chapters.find((c: any) => c.chapterId === 'ch-pub');
      const privRep = scanRes.report.chapters.find((c: any) => c.chapterId === 'ch-12-5');
      expect(pubRep).toBeDefined();
      expect(privRep).toBeDefined();

      // Character name & masquerade codename exempted in both chapters
      expect(pubRep.issues.some((i: any) => i.match.includes('咬碎了一口银牙'))).toBe(false);
      expect(pubRep.issues.some((i: any) => i.match.includes('瞳孔地震'))).toBe(false);
      expect(privRep.issues.some((i: any) => i.match.includes('咬碎了一口银牙'))).toBe(false);
      expect(privRep.issues.some((i: any) => i.match.includes('瞳孔地震'))).toBe(false);

      // Public chapter runs platform-audit-redline; 12.5 internal_unlocked disables it & activates adult-anti-greasy-slop
      expect(
        pubRep.issues.some(
          (i: any) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
        ),
      ).toBe(true);
      expect(
        privRep.issues.some(
          (i: any) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
        ),
      ).toBe(false);
      expect(
        privRep.issues.some(
          (i: any) => i.ruleId.includes('greasy') || i.namespace.includes('adult'),
        ),
      ).toBe(true);

      // Also exercise lint:apply-fix on 12.5 chapter and verify rescan preserves 12.5 internal_unlocked & asset_cards exemptions!
      expect(scanRes.fixPatches.some((p: any) => p.chapterId === 'ch-12-5')).toBe(true);
      const applyFixFn = ipcHandlers.get('lint:apply-fix')!;
      const fixRes = await applyFixFn(mainEvent, {
        projectPath: projectDir,
        patches: scanRes.fixPatches,
      });
      expect(fixRes.ok).toBe(true);
      const refreshedFull = JSON.parse(
        readFileSync(path.join(projectDir, '.closure', 'lint', 'full-report.json'), 'utf-8'),
      );
      const refreshedPriv = refreshedFull.chapters.find((c: any) => c.chapterId === 'ch-12-5');
      expect(
        refreshedPriv.issues.some(
          (i: any) => i.namespace.includes('redline') || i.ruleId.includes('redline'),
        ),
      ).toBe(false);
      expect(refreshedPriv.issues.some((i: any) => i.match.includes('咬碎了一口银牙'))).toBe(false);
      expect(refreshedPriv.issues.some((i: any) => i.match.includes('瞳孔地震'))).toBe(false);
    });

    it('IMPORTANT-2: runAuditRescue uses in-memory manuscriptText baseline and skips pre_audit_uncut snapshot on read-only preview', async () => {
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      // On-disk file has clean text, while editor buffer (`manuscriptText`) has unsaved sensitive text
      const cleanDiskText =
        '第一段：清晨书房风平浪静，茶香袅袅。\n\n第二段：沈砚翻开旧卷宗核对名单。\n';
      const unsavedEditorText =
        '第一段：清晨书房风平浪静，茶香袅袅。\n\n第二段：帐中春光靡丽，两人赤裸缠绵喘息。\n\n第三段：窗外更鼓敲过三声。\n';
      writeFileSync(path.join(chaptersDir, 'ch-mem-01.md'), cleanDiskText, 'utf-8');

      const snapshotDir = path.join(projectDir, '.closure', 'snapshots', 'pre_audit_uncut');

      // 1) Read-only preview scan (`applyToChapter` omitted/false, `saveSnapshot` omitted/false)
      const previewRes = await exposedDesktopApi.setting.runAuditRescue({
        projectPath: projectDir,
        chapterId: 'ch-mem-01',
        manuscriptText: unsavedEditorText,
        platformHitKeywords: ['春光', '赤裸', '缠绵'],
        manualRanges: [],
        preferredStrategy: 'imagery_metaphor',
        strictnessLevel: 'standard_platform',
        preserveWordCount: true,
      });
      expect(previewRes.anchors.length).toBeGreaterThanOrEqual(1);
      expect(previewRes.anchors[0]!.originalText).toContain('赤裸');
      expect(previewRes.preAuditUncutSnapshotSaved).toBe(false);
      expect(previewRes.snapshotRef).toBeUndefined();
      expect(existsSync(snapshotDir)).toBe(false);
      // On-disk chapter file remains untouched during preview
      expect(readFileSync(path.join(chaptersDir, 'ch-mem-01.md'), 'utf-8')).toBe(cleanDiskText);

      // 2) Applying rescue (`applyToChapter: true`) MUST verify outsideAnchorByteDiff against on-disk original
      //    and MUST reject stale/dirty unanchored differences instead of overwriting disk blindly!
      await expect(
        exposedDesktopApi.setting.runAuditRescue({
          projectPath: projectDir,
          chapterId: 'ch-mem-01',
          manuscriptText: unsavedEditorText,
          platformHitKeywords: ['春光', '赤裸', '缠绵'],
          manualRanges: [],
          preferredStrategy: 'imagery_metaphor',
          strictnessLevel: 'standard_platform',
          preserveWordCount: true,
          applyToChapter: true,
        }),
      ).rejects.toThrow(/非锚点|外越界|字节改动/);
      expect(readFileSync(path.join(chaptersDir, 'ch-mem-01.md'), 'utf-8')).toBe(cleanDiskText);

      // 3) When disk chapter holds uncut sensitive text with frontmatter and caller passes matching body-only `manuscriptText`
      //    with `applyToChapter: true` and a valid LLM/mock rescue candidate, snapshot MUST preserve the actual pre-overwrite
      //    disk file (with frontmatter) and L1 guard MUST pass with outsideAnchorByteDiff === 0 against disk!
      const diskWithFm = `---\norder: 1\n---\n${unsavedEditorText}`;
      writeFileSync(path.join(chaptersDir, 'ch-mem-02.md'), diskWithFm, 'utf-8');
      _setAuditRescueRunnerForTest(async ({ chapterText }) => {
        const target = '第二段：帐中春光靡丽，两人赤裸缠绵喘息。';
        const idx = chapterText.indexOf(target);
        return {
          anchors: [
            {
              spanId: 'span-mem-2',
              startOffset: idx,
              endOffset: idx + target.length,
              originalText: target,
              riskLevel: 'high_redline',
              matchedTerms: ['春光', '赤裸', '缠绵'],
              reason: '敏感词命中测试',
            },
          ],
          candidates: [
            {
              candidateId: 'cand-mem-2',
              spanId: 'span-mem-2',
              strategy: 'imagery_metaphor',
              replacementText: '第二段：烛火轻晃映窗纱，雨声绵密落青瓦。',
              lengthRatio: 1,
              redlineHitsAfter: 0,
              rationale: '意象留白改写',
            },
          ],
        };
      });
      try {
        const applyRes = await exposedDesktopApi.setting.runAuditRescue({
          projectPath: projectDir,
          chapterId: 'ch-mem-02',
          manuscriptText: unsavedEditorText,
          platformHitKeywords: ['春光', '赤裸', '缠绵'],
          manualRanges: [],
          preferredStrategy: 'imagery_metaphor',
          strictnessLevel: 'standard_platform',
          preserveWordCount: true,
          applyToChapter: true,
        });
        expect(applyRes.preAuditUncutSnapshotSaved).toBe(true);
        expect(typeof applyRes.snapshotRef).toBe('string');
        expect(existsSync(snapshotDir)).toBe(true);
        const snapshotFull = path.join(projectDir, applyRes.snapshotRef!);
        expect(readFileSync(snapshotFull, 'utf-8')).toBe(diskWithFm);
        const updatedDiskChapter = readFileSync(path.join(chaptersDir, 'ch-mem-02.md'), 'utf-8');
        expect(updatedDiskChapter).not.toBe(diskWithFm);
        expect(updatedDiskChapter).toContain('order: 1');
        expect(updatedDiskChapter).toContain('第一段：清晨书房风平浪静，茶香袅袅。');
        expect(updatedDiskChapter).toContain('第三段：窗外更鼓敲过三声。');
      } finally {
        _setAuditRescueRunnerForTest(null);
      }
    });

    it('IMPORTANT-4: saveProjectWritingRules removes deleted phaseId keys from chapterTitlePolicy.volumeOverrides without deepMergePlain resurrection', async () => {
      const initial = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      const withTwoVolumes = await exposedDesktopApi.setting.saveWritingRules(projectDir, {
        chapterTitlePolicy: {
          ...initial.chapterTitlePolicy,
          volumeOverrides: {
            'vol-1': { patternId: 'classical_antithesis', customInstruction: '第一卷工整对仗' },
            'vol-2': { patternId: 'suspense_hook_phrase', customInstruction: '第二卷悬念短句' },
          },
        },
      });
      expect(withTwoVolumes.ok).toBe(true);
      if (!withTwoVolumes.ok) return;
      expect(Object.keys(withTwoVolumes.rules.chapterTitlePolicy.volumeOverrides)).toEqual([
        'vol-1',
        'vol-2',
      ]);

      // User switches `vol-1` back to "follow global default" (`delete nextOverrides['vol-1']`)
      const afterDeleteVol1 = await exposedDesktopApi.setting.saveWritingRules(projectDir, {
        chapterTitlePolicy: {
          ...withTwoVolumes.rules.chapterTitlePolicy,
          volumeOverrides: {
            'vol-2': { patternId: 'suspense_hook_phrase', customInstruction: '第二卷悬念短句' },
          },
        },
      });
      expect(afterDeleteVol1.ok).toBe(true);
      if (!afterDeleteVol1.ok) return;
      expect(afterDeleteVol1.rules.chapterTitlePolicy.volumeOverrides['vol-1']).toBeUndefined();
      expect(Object.keys(afterDeleteVol1.rules.chapterTitlePolicy.volumeOverrides)).toEqual([
        'vol-2',
      ]);

      const reloadedFromDisk = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(reloadedFromDisk.chapterTitlePolicy.volumeOverrides['vol-1']).toBeUndefined();
      expect(Object.keys(reloadedFromDisk.chapterTitlePolicy.volumeOverrides)).toEqual(['vol-2']);
    });

    it('IMPORTANT-5: reviewEpisodeBatch reads projectDoc.outline_v2.phases and EpisodeOutline purpose + core_event', async () => {
      const doc = createEmptyProjectDocument('大纲V2体检书', 'novel') as Record<string, any>;
      doc.outline_v2 = {
        main_goal: '孤城潜伏反击战',
        phases: [
          {
            id: 'vol-v2-1',
            title: '第一卷·暗流涌动',
            goal: '查清漕运账册失踪真相',
          },
        ],
      };
      doc.world_setting = {
        premise: '架空乱世',
        world_guardrails: {
          romanceAndPersonaGuard: {
            enabled: true,
            forbidArtificialMisunderstanding: true,
          },
        },
      };
      doc.episode_outlines = [
        {
          id: 'ep-v2-1',
          index: 1,
          phase_ref: 'vol-v2-1',
          title: '夜查鬼市',
          summary: '', // empty summary -> relies on `purpose` so pacing-thin is NOT falsely triggered
          purpose: '锁定暗账买家的联络暗号',
          core_event: '在拍卖席识破假账册并截获信鸽，但两人明明一句话能解释却不说',
          hook: '信鸽脚环刻着督军府私印',
        },
        {
          id: 'ep-v2-2',
          index: 2,
          phase_ref: 'vol-v2-1',
          title: '顺藤摸瓜',
          summary: '', // empty summary -> relies on `purpose`
          purpose: '追查信鸽飞往的私宅据点',
          core_event: '夜探城南别院截获账本残页',
          hook: '别院地窖惊现旧部徽记',
        },
      ];
      saveProject(projectDir, doc as any);

      // 1) Verify LLM path receives `outline_v2.phases` + `purpose` + `core_event` in prompt
      let capturedPrompt = '';
      try {
        setGenerateTextFn(async (body) => {
          capturedPrompt = JSON.stringify(body.request.messages);
          return {
            content: JSON.stringify({
              verdict: 'pass',
              summary: 'outline_v2 与 purpose/core_event 已完整注入',
              dimensionStatuses: EPISODE_BATCH_REVIEW_DIMENSIONS.map((dimension) => ({
                dimension,
                status: 'pass',
              })),
              findings: [],
            }),
          };
        });

        const llmRes = await exposedDesktopApi.setting.runEpisodeBatchReview(projectDir, {
          phaseId: 'vol-v2-1',
          rangePreset: 'first_5',
        });
        expect(llmRes.ok).toBe(true);
        expect(capturedPrompt).toContain('第一卷·暗流涌动');
        expect(capturedPrompt).toContain('锁定暗账买家的联络暗号');
        expect(capturedPrompt).toContain('在拍卖席识破假账册并截获信鸽');
      } finally {
        setGenerateTextFn(null as any);
      }

      // 2) Verify local fallback report reads `purpose` (no false thin-summary streak) & `core_event` (catches misunderstanding guard)
      const localRes = await exposedDesktopApi.setting.runEpisodeBatchReview(projectDir, {
        phaseId: 'vol-v2-1',
        rangePreset: 'first_5',
      });
      expect(localRes.ok).toBe(true);
      if (localRes.ok) {
        expect(localRes.report.findings.some((f) => f.findingId.startsWith('pacing-thin-'))).toBe(
          false,
        );
        expect(
          localRes.report.findings.some(
            (f) =>
              f.dimension === 'artificial_misunderstanding_guard' &&
              f.episodeIds.includes('ep-v2-1'),
          ),
        ).toBe(true);
      }
    });

    it('Wave 1A: applyBuiltInSuiteId sets styleConfirmed=true, fails closed on R18 suite for all-ages, maps aliases & NL tones, and inspect_world(writing_rules) exposes guardrails/overrides/styleConfirmed', async () => {
      const doc = createEmptyProjectDocument('文风全通测试书', 'novel') as Record<string, any>;
      doc.world_setting = {
        premise: '都市怪谈调查',
        world_guardrails: {
          presetPackId: 'rule-horror',
          canonAndRuleGuard: {
            enabled: true,
            immutableMacroEvents: [],
            immutableCoreRules: ['规则不可篡改'],
          },
        },
      };
      saveProject(projectDir, doc as any);
      await exposedDesktopApi.setting.initProjectContentMode(projectDir, 'all_ages');

      // 1. All-ages project rejects R18 built-in suite Fail-Closed
      const blockedR18Suite = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, { applyBuiltInSuiteId: 'suite-11-r18-taboo-power-tension' }),
      );
      expect(blockedR18Suite.metadata).toMatchObject({
        ok: false,
        isError: true,
        code: 'ADULT_STYLE_SUITE_FORBIDDEN',
      });

      // 2. All-ages project applies non-R18 suite + patternInstruction alias + publicPlatformCeiling
      const appliedRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          applyBuiltInSuiteId: 'suite-02-weird-rules-taboo',
          publicPlatformCeiling: { sex: 'S1', violence: 'V2' },
          volumeTitleOverride: {
            phaseId: 'vol-1',
            patternInstruction: '以异常时刻与门牌号入题',
            exampleTitles: ['零点十三分停表'],
          },
        }),
      );
      expect(appliedRes.metadata).toMatchObject({
        ok: true,
        applied: true,
        styleConfirmed: true,
        appliedBuiltInSuiteId: 'suite-02-weird-rules-taboo',
      });
      const loadedAllAges = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(loadedAllAges.styleConfirmed).toBe(true);
      expect(loadedAllAges.fiveStageStyle.proseNarrative?.sourceSuiteId).toBe(
        'suite-02-weird-rules-taboo',
      );
      expect(loadedAllAges.publicPlatformCeiling).toEqual({ sex: 'S1', violence: 'V2' });
      expect(loadedAllAges.chapterTitlePolicy.volumeOverrides['vol-1']?.customRulePrompt).toBe(
        '以异常时刻与门牌号入题',
      );

      // 3. R18 project: customPreferencePrompt alias + NL gentle_mutual / lush_sensory_gaze
      await exposedDesktopApi.setting.saveWritingRules(
        projectDir,
        { bookDistributionProfile: 'adult_native_r18' },
        { confirmedByUser: true },
      );
      const lushRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, {
          instruction: '亲密戏采用浓艳感官美学',
          adultIntimacy: { customPreferencePrompt: '侧重呼吸停顿与温差触感' },
        }),
      );
      expect(lushRes.metadata?.ok).toBe(true);
      let loadedR18 = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(loadedR18.adultIntimacy.intimacyTone).toBe('lush_sensory_gaze');
      expect(loadedR18.adultIntimacy.whiteBoxPreferencePrompt).toBe('侧重呼吸停顿与温差触感');

      const gentleRes = await configureWritingStyleAndRulesHandler(
        makeToolCtx(projectDir, { instruction: '改为温柔交融细腻缠绵节奏' }),
      );
      expect(gentleRes.metadata?.ok).toBe(true);
      loadedR18 = await exposedDesktopApi.setting.loadWritingRules(projectDir);
      expect(loadedR18.adultIntimacy.intimacyTone).toBe('gentle_mutual');

      // 4. inspect_world(mode="writing_rules") returns styleConfirmed, world_guardrails & chapter_rule_overrides
      writeFileSync(
        path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
        JSON.stringify({ 'ch-0001': { customChapterNotes: '首章雨夜切入' } }, null, 2),
        'utf-8',
      );
      const inspectRes = await projectStructuredReadHandler({
        params: { section: 'writing_rules' },
        projectDir,
        sessionId: 'sess-inspect',
        abort: new AbortController().signal,
        readContext: {
          version: 1,
          workId: 'w-inspect',
          h: { kind: 'whole-book' },
          t: { kind: 'latest' },
          pov: { kind: 'author' },
          presentationOrder: { orderedEpisodeIds: [] },
          contextSha256: 'a'.repeat(64),
        } as any,
      });
      expect(inspectRes.metadata?.ok).toBe(true);
      expect(inspectRes.metadata?.styleConfirmed).toBe(true);
      expect(inspectRes.metadata?.writingStyleEstablished).toBe(true);
      expect((inspectRes.metadata?.world_guardrails as any)?.presetPackId).toBe('rule-horror');
      expect(
        (inspectRes.metadata?.chapter_rule_overrides as any)?.['ch-0001']?.customChapterNotes,
      ).toBe('首章雨夜切入');
      expect(inspectRes.output).toContain('world_guardrails');
      expect(inspectRes.output).toContain('chapter_rule_overrides');
      expect(inspectRes.output).toContain('styleConfirmed=true');

      // 5. P1-12: 00000 showcase sandbox (even with dual_track_hybrid) Fail-Closed rejects R18 built-in suite
      const showcaseDir = path.join(rootTempDir, 'showcase-sandbox', 'magical-girl-rice-shower');
      mkdirSync(path.join(showcaseDir, 'settings'), { recursive: true });
      allowPath(showcaseDir);
      writeFileSync(
        path.join(showcaseDir, 'settings', 'writing-rules.json'),
        JSON.stringify(
          { bookDistributionProfile: 'dual_track_hybrid', styleConfirmed: true },
          null,
          2,
        ),
        'utf-8',
      );
      const showcaseBlocked = await configureWritingStyleAndRulesHandler(
        makeToolCtx(showcaseDir, { applyBuiltInSuiteId: 'suite-11-r18-taboo-power-tension' }),
      );
      expect(showcaseBlocked.metadata).toMatchObject({
        ok: false,
        isError: true,
        code: 'ADULT_STYLE_SUITE_FORBIDDEN',
      });
    });
  });
});
