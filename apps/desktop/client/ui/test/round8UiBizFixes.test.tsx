import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  BUILT_IN_STYLE_SUITES,
  createDefaultWritingRulesConfig,
  type CraftKbDocSummary,
  type VisualGenerationJob,
  type VisualOperationProposal,
  type WorldSimDashboardState,
  type WritingPreset,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { storage } from '../src/shared/store/storage';
import {
  createVisualStudioSlice,
  type VisualStudioSlice,
} from '../src/shared/store/visualStudioSlice';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import {
  applyPersonalWritingPresetToConfig,
  clearCachedWritingRules,
  generateSafePersonalPresetId,
  isAdultRestrictedWritingPreset,
  savePersonalWritingPreset,
} from '../src/features/writing-rules/writingRulesApi';
import { FiveStageStyleSection } from '../src/features/writing-rules/FiveStageStyleSection';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { CraftGuideDetail } from '../src/features/craft/CraftGuideDetail';
import { WorldUndercurrentView } from '../src/features/world-state/WorldUndercurrentView';

const SAFE_PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function createTestDashboard(projectId: string): WorldSimDashboardState {
  return {
    projectId,
    effectiveAutonomyMode: 'undercurrent_auto',
    isLegacySilentFallback: false,
    canRollbackLastTick: false,
    activeActorClocks: [],
    factionClocks: [],
    atlasOverlays: [],
    ripples: [],
    recentPatches: [],
    recentAuditLogs: [],
  };
}

function makeProposal(projectId: string, proposalId: string): VisualOperationProposal {
  const now = '2026-11-26T06:00:00.000Z';
  return {
    proposalId,
    projectId,
    engine: 'novelai',
    operationKind: 'txt2img',
    opStatus: 'awaiting_author_approval',
    authorActionId: null,
    target: { kind: 'character_portrait', entityId: 'char-1' },
    aspectRatio: 'portrait',
    width: 832,
    height: 1216,
    batchCount: 1,
    compiledPrompt: 'hero portrait',
    negativePrompt: '',
    estimatedCostAnlas: 0,
    estimatedFreeOpus: true,
    createdAt: now,
    updatedAt: now,
  } as unknown as VisualOperationProposal;
}

function makeJob(projectId: string, jobId: string): VisualGenerationJob {
  const now = '2026-11-26T06:00:00.000Z';
  return {
    jobId,
    proposalId: `prop-${jobId}`,
    projectId,
    engine: 'novelai',
    operationKind: 'txt2img',
    opStatus: 'running',
    totalItems: 1,
    completedItems: 0,
    failedItems: 0,
    unknownItems: 0,
    spentAnlas: 0,
    createdAt: now,
    updatedAt: now,
  } as unknown as VisualGenerationJob;
}

function seedMessages() {
  const zh = {
    overviewSetup: {
      profile_public_serialized: '公开平台连载',
      profile_dual_track_hybrid: '双轨版',
      profile_adult_native_r18: '纯 R18 原生整书',
      switchToR18Title: '切换为 R18 项目？',
      switchToAllAgesTitle: '切换回全年龄项目？',
      switchLeadToR18: '即将从「{fromLabel}」切换至「{toLabel}」',
      switchLeadToAllAges: '即将从「{fromLabel}」切换至「{toLabel}」',
      switchImpactToR18_1: '影响1',
      switchImpactToR18_2: '影响2',
      switchImpactToR18_3: '保留 {count} 章',
      switchImpactToAllAges_1: '影响1',
      switchImpactToAllAges_2: '影响2',
      switchImpactToAllAges_3: '保留 {count} 章',
      switchChapterSafePromise: '保留 {count} 章',
      switchCancel: '取消',
      switchConfirmToR18: '确认切换为 R18',
      switchConfirmToAllAges: '确认切换回全年龄',
      switchSuccessToast: '已切换至「{label}」',
    },
    writingRulesStudio: {
      navTitle: '文风规则',
      page: {
        title: '文风与规则工作台',
        noProjectTitle: '无项目',
        noProjectDesc: '打开项目',
        distributionLabel: '整书发布轨道',
        distribution: {
          public_serialized: '公开平台连载',
          dual_track_hybrid: '双轨版',
          adult_native_r18: '纯 R18 原生整书',
        },
        saving: '保存中…',
        saveRetryBtn: '重试保存',
        saveNowBtn: '立即保存',
        autoSaved: '已自动保存',
        saveFailedToast: '保存文风规则失败，请点击重试保存',
        modeSwitchFailedToast: '切换整书发布轨道失败：{reason}',
        saveCrossBookPackBtn: '另存跨书文风包',
        wakeAiBtn: '唤醒AI',
        resetDefaultBtn: '恢复默认',
        styleMd: { detected: '检测到', missing: '未检测到', openBtn: '查看' },
        styleMdMissingHint: '未生成',
        tabs: {
          all: '全部',
          fiveStage: '五环节',
          camera: '镜头',
          titles: '起名',
          intimacy: '调控',
        },
      },
      fiveStage: {
        sectionTitle: '五环节',
        sectionDesc: '描述',
        suiteBarTitle: '套装',
        applyFullSuite: '整套套用',
        activeSuiteBadge: '当前整套',
        mixedSuiteBadge: '自由混搭中',
        r18SuiteTag: 'R18 专属',
        generalSuiteTag: '通用流派',
        recommendedSuiteBadge: '契合本书流派',
        r18SuiteLockedHint: '切换轨道后可用',
        slots: {
          opening: '开局',
          arcTree: '卷纲',
          chapterTitle: '起名',
          proseNarrative: '正文',
          polishRevision: '精修',
        },
        slotSwapLabel: '单槽抽卡',
        customizedBadge: '已定制',
        directivesLabel: '正向指令',
        antiPatternsLabel: '反例禁区',
        addDirective: '+ 指令',
        addAntiPattern: '+ 禁区',
        removeLine: '删除此条',
        cardTitleAria: '{slot} 标题',
        directiveItemAria: '{slot} 指令 {index}',
        antiPatternItemAria: '{slot} 禁区 {index}',
        defaultNewDirective: '新指令',
        defaultNewAntiPattern: '新禁区',
        presetsTitle: '个人跨书预设库',
        presetNamePlaceholder: '输入个人预设名称',
        savePresetBtn: '另存为跨书预设',
        applyPresetBtn: '套用预设',
        deletePresetBtn: '删除',
        presetSavedToast: '已保存个人跨书预设：{name}',
        presetAppliedToast: '已载入个人跨书预设：{name}',
        presetSaveFailedToast: '保存个人跨书预设失败：{reason}',
        presetDeleteFailedToast: '删除个人跨书预设失败：{reason}',
        r18PresetBlockedToast: '当前作品未解锁 R18 轨道，无法套用 R18 专属个人预设',
        noPresetsYet: '暂无个人跨书预设',
      },
    },
    craft: {
      list: { loading: '加载中', error: '失败：{message}' },
      action: { refresh: '刷新' },
      hub: {
        docType: { playbook: '指南', scene: '场景' },
        source: { bundled: '内置', user_overlay: '用户覆写', user_research: '研究', decon: '拆书' },
        guides: {
          overlayBadge: '已覆写',
          pinnedBadge: '已置顶',
          pinNeedsProject: '需打开项目',
          pinAction: '置顶',
          unpinAction: '取消置顶',
          editOverlay: '编辑覆写',
          cancelEdit: '取消',
          resetDefault: '还原默认',
          deleteCustom: '删除自定义',
          overlayResetToast: '已还原默认指南',
          customDeletedToast: '已删除自定义指南',
          overlayResetFailed: '还原失败：{message}',
        },
      },
    },
    worldState: {
      retry: '重试',
      sim: {
        autonomyLabel: '自主度',
        modePassive: '被动',
        modeAuto: '自动',
        modeEmergent: '涌现',
        modePassiveTip: '被动提示',
        modeAutoTip: '自动提示',
        modeEmergentTip: '涌现提示',
        runUnitBtn: '推进',
        runningUnitBtn: '推进中',
        rollbackBtn: '回退',
        rollbackTipEmpty: '无回退点',
        starterPackBtn: '起始包',
        starterPackTitle: '起始包选择',
        starterPackDesc: '应用题材起始包',
        starterPackRecommendedBadge: '推荐',
        starterPackMeta: '{clocks} 势力 · {actors} 棋手',
        starterPackAppliedToast: '已应用 {name} ({clocks}/{actors})',
        starterPackAlreadyAppliedToast: '已存在 {name} ({skipped})',
        starterPackFailedToast: '失败：{error}',
        actionFailed: '操作失败',
        sectionActorsTitle: '棋手',
        sectionActorsInfo: '棋手说明',
        actorsEmpty: '暂无棋手',
        sectionMacroTitle: '宏观势力',
        sectionMacroInfo: '宏观说明',
        macroEmpty: '暂无势力',
        sectionFeedTitle: '暗流',
        sectionFeedInfo: '暗流说明',
        feedEmpty: '暂无暗流',
      },
    },
  };
  _seedI18nMessagesForTest('zh-CN', zh);
  _seedI18nMessagesForTest('ja-JP', zh);
  _seedI18nMessagesForTest('en-US', zh);
}

describe('Round 8 UI & frontend business fixes', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    clearCachedWritingRules();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({ ...origAppState, animationEffects: false }, true);
    document.documentElement.dataset.motion = 'reduced';
    seedMessages();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = undefined;
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    delete document.documentElement.dataset.motion;
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = undefined;
  });

  // ── 1. Micro P1-1: Chinese / long English personal preset ID & error feedback ──
  describe('Micro P1-1: personal preset safe ASCII IDs & error handling', () => {
    it('generates valid ASCII <=64 presetId for pure Chinese and very long English names while keeping original display name', async () => {
      const saveWritingPreset = vi.fn(async (preset: WritingPreset) => preset);
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        setting: { saveWritingPreset },
      };

      const allAgesCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const zhPreset = await savePersonalWritingPreset('冷硬悬疑混搭版', allAgesCfg, {
        projectDir: 'C:/books/all-ages',
      });
      expect(zhPreset.presetId).toMatch(SAFE_PRESET_ID_RE);
      expect(zhPreset.presetId.length).toBeLessThanOrEqual(64);
      expect(zhPreset.presetId.startsWith('preset-custom-')).toBe(true);
      expect(zhPreset.name).toBe('冷硬悬疑混搭版');
      expect(zhPreset.isAdultR18Only).toBe(false);
      // All-ages presets MUST omit adultIntimacy so main process Fail-Closed guard accepts them.
      expect(zhPreset.adultIntimacy).toBeUndefined();
      expect(saveWritingPreset).toHaveBeenCalledWith(zhPreset, {
        projectDir: 'C:/books/all-ages',
      });

      const longEnglishName =
        'ultra-long-english-preset-title-exceeding-sixty-four-characters-limit-1234567890';
      const longPreset = await savePersonalWritingPreset(longEnglishName, allAgesCfg);
      expect(longPreset.presetId).toMatch(SAFE_PRESET_ID_RE);
      expect(longPreset.presetId.length).toBeLessThanOrEqual(64);
      expect(longPreset.name).toBe(longEnglishName);

      const adultCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const r18Preset = await savePersonalWritingPreset('暗涌深感官预设', adultCfg, {
        projectDir: 'C:/books/r18-book',
      });
      expect(r18Preset.presetId).toMatch(SAFE_PRESET_ID_RE);
      expect(r18Preset.isAdultR18Only).toBe(true);
      expect(r18Preset.adultIntimacy).toBeDefined();
      expect(saveWritingPreset).toHaveBeenLastCalledWith(r18Preset, {
        projectDir: 'C:/books/r18-book',
      });

      // Pure punctuation / underscores also fall back safely
      const weirdId = generateSafePersonalPresetId('___!!!@@@###___');
      expect(weirdId).toMatch(SAFE_PRESET_ID_RE);
      expect(weirdId.length).toBeLessThanOrEqual(64);
    });

    it('catches rejected save/delete promises in FiveStageStyleSection and shows inline error without clearing input', async () => {
      const cfg = createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' });
      const existingPreset: WritingPreset = {
        presetId: 'preset-ok-1',
        name: '已有预设',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
      };
      const onSavePreset = vi.fn(async () => {
        throw new Error('disk permission denied');
      });
      const onDeletePreset = vi.fn(async () => {
        throw new Error('delete blocked');
      });
      const t = (key: string, vars?: Record<string, string | number>) => {
        if (key === 'writingRulesStudio.fiveStage.presetSaveFailedToast') {
          return `保存个人跨书预设失败：${vars?.reason ?? ''}`;
        }
        if (key === 'writingRulesStudio.fiveStage.presetDeleteFailedToast') {
          return `删除个人跨书预设失败：${vars?.reason ?? ''}`;
        }
        return key;
      };

      render(
        <ClosureFluentProvider>
          <FiveStageStyleSection
            config={cfg}
            onChange={vi.fn()}
            presets={[existingPreset]}
            onSavePreset={onSavePreset}
            onApplyPreset={vi.fn()}
            onDeletePreset={onDeletePreset}
            locale="zh-CN"
            t={t}
          />
        </ClosureFluentProvider>,
      );

      const input = screen.getByLabelText(
        'writingRulesStudio.fiveStage.presetNamePlaceholder',
      ) as HTMLInputElement;
      fireEvent.change(input, { target: { value: '中文新预设' } });
      fireEvent.click(screen.getByTestId('save-personal-preset-btn'));

      const saveErrBanner = await screen.findByTestId('personal-preset-error');
      expect(saveErrBanner.textContent).toContain('disk permission denied');
      // Input must NOT be wiped on failure
      expect(input.value).toBe('中文新预设');

      const deleteBtn = screen.getByLabelText(
        'writingRulesStudio.fiveStage.deletePresetBtn 已有预设',
      );
      fireEvent.click(deleteBtn);
      await waitFor(() => {
        expect(screen.getByTestId('personal-preset-error').textContent).toContain('delete blocked');
      });
    });

    it('catches rejected save/delete preset and mode-switch promises in WritingRulesPage with error toast', async () => {
      const projectPath = 'C:/books/error-handling-book';
      const initialRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const existingPreset: WritingPreset = {
        presetId: 'preset-gen-1',
        name: '通用预设A',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
      };
      const listWritingPresets = vi.fn(async () => [existingPreset]);
      const saveWritingPreset = vi.fn(async () => {
        throw new Error('ADULT_RAIL_RESTRICTED: write denied');
      });
      const deleteWritingPreset = vi.fn(async () => {
        throw new Error('EACCES cannot unlink');
      });
      const saveWritingRules = vi.fn(async () => ({
        ok: false,
        error: 'disk locked during mode switch',
      }));

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: 'proj-err', name: '测试书', path: projectPath, type: 'novel' },
        novelChapters: [],
        creativeFields: {},
      });
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        setting: {
          loadWritingRules: vi.fn(async () => initialRules),
          saveWritingRules,
          listWritingPresets,
          saveWritingPreset,
          deleteWritingPreset,
        },
      };

      render(
        <ClosureFluentProvider>
          <WritingRulesPage />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(listWritingPresets).toHaveBeenCalledWith({ projectDir: projectPath });
      });

      // 1) Save preset rejects -> error toast + inline error, input preserved
      const presetInput = screen.getByLabelText('输入个人预设名称') as HTMLInputElement;
      fireEvent.change(presetInput, { target: { value: '我的中文预设' } });
      fireEvent.click(screen.getByTestId('save-personal-preset-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('personal-preset-error').textContent).toContain(
          'ADULT_RAIL_RESTRICTED',
        );
      });
      expect(presetInput.value).toBe('我的中文预设');
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (toast) => toast.level === 'error' && toast.message.includes('ADULT_RAIL_RESTRICTED'),
          ),
      ).toBe(true);

      // 2) Delete preset rejects -> error toast + inline error
      const delBtn = screen.getByLabelText('删除 通用预设A');
      fireEvent.click(delBtn);
      await waitFor(() => {
        expect(deleteWritingPreset).toHaveBeenCalledWith('preset-gen-1', {
          projectDir: projectPath,
        });
        expect(screen.getByTestId('personal-preset-error').textContent).toContain(
          'EACCES cannot unlink',
        );
      });

      // 3) Mode switch confirm rejects -> error toast, no unhandled rejection
      const select = screen.getByTestId('book-distribution-select');
      fireEvent.change(select, { target: { value: 'adult_native_r18' } });
      const confirmBtn = await screen.findByTestId('confirm-content-mode-switch');
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some(
              (toast) =>
                toast.level === 'error' && toast.message.includes('disk locked during mode switch'),
            ),
        ).toBe(true);
      });
      // Dialog remains interactive (not stuck submitting)
      expect(
        (screen.getByTestId('confirm-content-mode-switch') as HTMLButtonElement).disabled,
      ).toBe(false);
    });
  });

  // ── 2. Micro P1-2: Dual-track filtering & apply guard on personal presets ──
  describe('Micro P1-2: personal preset dual-track filtering and apply guard', () => {
    it('hides adult presets in all-ages mode, shows them when R18 unlocked, and blocks applying adult presets to all-ages config', () => {
      const allAgesCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const adultCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const r18Suite = BUILT_IN_STYLE_SUITES.find((s) => s.isAdultR18Only)!;

      const generalPreset: WritingPreset = {
        presetId: 'preset-gen',
        name: '通用白描预设',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
      };
      const adultPreset: WritingPreset = {
        presetId: 'preset-r18',
        name: 'R18 浓墨预设',
        builtIn: false,
        isAdultR18Only: true,
        tags: [],
        adultIntimacy: {
          ...adultCfg.adultIntimacy,
          arousalGatePolicy: 'unrestricted_erotica',
          whiteBoxPreferencePrompt: 'explicit r18 preference',
        },
      };
      const adultCardOnlyPreset: WritingPreset = {
        presetId: 'preset-r18-card',
        name: '混入 R18 卡片预设',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
        fiveStageStyle: {
          opening: r18Suite.cards.opening,
        },
      };

      expect(isAdultRestrictedWritingPreset(generalPreset)).toBe(false);
      expect(isAdultRestrictedWritingPreset(adultPreset)).toBe(true);
      expect(isAdultRestrictedWritingPreset(adultCardOnlyPreset)).toBe(true);

      // Guard refuses applying adult preset to all-ages config (never overwrites adultIntimacy)
      const blocked = applyPersonalWritingPresetToConfig(allAgesCfg, adultPreset, false);
      expect(blocked).toEqual({ applied: false, reason: 'r18-locked' });

      const allowed = applyPersonalWritingPresetToConfig(adultCfg, adultPreset, true);
      expect(allowed.applied).toBe(true);
      if (allowed.applied) {
        expect(allowed.config.adultIntimacy.arousalGatePolicy).toBe('unrestricted_erotica');
      }

      const t = (k: string) => k;
      const { rerender } = render(
        <ClosureFluentProvider>
          <FiveStageStyleSection
            config={allAgesCfg}
            onChange={vi.fn()}
            presets={[generalPreset, adultPreset, adultCardOnlyPreset]}
            onSavePreset={vi.fn(async () => {})}
            onApplyPreset={vi.fn()}
            onDeletePreset={vi.fn(async () => {})}
            locale="zh-CN"
            t={t}
          />
        </ClosureFluentProvider>,
      );

      // All-ages: only general preset is visible
      expect(screen.getByText('通用白描预设')).toBeTruthy();
      expect(screen.queryByText('R18 浓墨预设')).toBeNull();
      expect(screen.queryByText('混入 R18 卡片预设')).toBeNull();

      // R18 unlocked: adult presets become visible
      rerender(
        <ClosureFluentProvider>
          <FiveStageStyleSection
            config={adultCfg}
            onChange={vi.fn()}
            presets={[generalPreset, adultPreset, adultCardOnlyPreset]}
            onSavePreset={vi.fn(async () => {})}
            onApplyPreset={vi.fn()}
            onDeletePreset={vi.fn(async () => {})}
            locale="zh-CN"
            t={t}
          />
        </ClosureFluentProvider>,
      );
      expect(screen.getByText('通用白描预设')).toBeTruthy();
      expect(screen.getByText('R18 浓墨预设')).toBeTruthy();
      expect(screen.getByText('混入 R18 卡片预设')).toBeTruthy();
    });

    it('detects and blocks custom card.isAdultR18Only=true and legacy alias suite-12-adult-r18-sensory in both filtering and save', async () => {
      const allAgesCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const adultCfg = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });

      const customR18CardPreset: WritingPreset = {
        presetId: 'preset-custom-r18-card',
        name: '自定义成人卡预设',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
        fiveStageStyle: {
          proseNarrative: {
            cardId: 'card-custom-r18',
            slot: 'proseNarrative',
            label: '自定义成人文笔卡',
            isAdultR18Only: true,
            actionDirectives: ['强化亲密感官细节'],
            antiPatterns: ['禁止机械敷衍'],
            userCustomized: true,
          },
        },
      };
      const legacyAliasR18Preset: WritingPreset = {
        presetId: 'preset-legacy-alias-r18',
        name: '旧别名 R18 预设',
        builtIn: false,
        isAdultR18Only: false,
        tags: [],
        fiveStageStyle: {
          opening: {
            cardId: 'card-legacy-alias-r18',
            slot: 'opening',
            label: '旧版感官开局卡',
            sourceSuiteId: 'suite-12-adult-r18-sensory',
            isAdultR18Only: false,
            actionDirectives: ['感官氛围切入'],
            antiPatterns: ['禁止平淡流水账'],
            userCustomized: false,
          },
        },
      };

      expect(isAdultRestrictedWritingPreset(customR18CardPreset)).toBe(true);
      expect(isAdultRestrictedWritingPreset(legacyAliasR18Preset)).toBe(true);
      expect(applyPersonalWritingPresetToConfig(allAgesCfg, customR18CardPreset, false)).toEqual({
        applied: false,
        reason: 'r18-locked',
      });
      expect(applyPersonalWritingPresetToConfig(allAgesCfg, legacyAliasR18Preset, false)).toEqual({
        applied: false,
        reason: 'r18-locked',
      });

      // UI filtering hides both in all-ages mode and exposes both when R18 unlocked
      const t = (k: string) => k;
      const { rerender } = render(
        <ClosureFluentProvider>
          <FiveStageStyleSection
            config={allAgesCfg}
            onChange={vi.fn()}
            presets={[customR18CardPreset, legacyAliasR18Preset]}
            onSavePreset={vi.fn(async () => {})}
            onApplyPreset={vi.fn()}
            onDeletePreset={vi.fn(async () => {})}
            locale="zh-CN"
            t={t}
          />
        </ClosureFluentProvider>,
      );
      expect(screen.queryByText('自定义成人卡预设')).toBeNull();
      expect(screen.queryByText('旧别名 R18 预设')).toBeNull();

      rerender(
        <ClosureFluentProvider>
          <FiveStageStyleSection
            config={adultCfg}
            onChange={vi.fn()}
            presets={[customR18CardPreset, legacyAliasR18Preset]}
            onSavePreset={vi.fn(async () => {})}
            onApplyPreset={vi.fn()}
            onDeletePreset={vi.fn(async () => {})}
            locale="zh-CN"
            t={t}
          />
        </ClosureFluentProvider>,
      );
      expect(screen.getByText('自定义成人卡预设')).toBeTruthy();
      expect(screen.getByText('旧别名 R18 预设')).toBeTruthy();

      // savePersonalWritingPreset also flags both as isAdultR18Only=true even from dual_track_hybrid
      const saveWritingPreset = vi.fn(async (preset: WritingPreset) => preset);
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        setting: { saveWritingPreset },
      };
      const dualWithCustomR18 = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'dual_track_hybrid',
        fiveStageStyle: customR18CardPreset.fiveStageStyle,
      });
      const savedCustom = await savePersonalWritingPreset('双轨自定义成人卡', dualWithCustomR18);
      expect(savedCustom.isAdultR18Only).toBe(true);
      expect(savedCustom.adultIntimacy).toBeDefined();

      const dualWithLegacyAlias = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'dual_track_hybrid',
        fiveStageStyle: legacyAliasR18Preset.fiveStageStyle,
      });
      const savedLegacy = await savePersonalWritingPreset('双轨旧别名成人卡', dualWithLegacyAlias);
      expect(savedLegacy.isAdultR18Only).toBe(true);
      expect(savedLegacy.adultIntimacy).toBeDefined();
    });
  });

  // ── 3. Micro P1-6: visualStudioSlice cross-project push contamination ──
  describe('Micro P1-6: visualStudioSlice ignores push events when activeProjectId is null or mismatched', () => {
    it('drops proposal_created and job_progress events when visualStudioProjectId is null or different', () => {
      const store = create<VisualStudioSlice>()((...a) => createVisualStudioSlice(...a));
      expect(store.getState().visualStudioProjectId).toBeNull();

      // When activeProjectId is null (e.g. during project switch), push events MUST be dropped
      store.getState().applyVisualJobProgressEvent({
        kind: 'proposal_created',
        proposal: makeProposal('proj-A', 'prop-1'),
      });
      store.getState().applyVisualJobProgressEvent({
        kind: 'job_progress',
        job: makeJob('proj-A', 'job-1'),
      });
      expect(store.getState().visualProposals).toHaveLength(0);
      expect(store.getState().visualJobs).toHaveLength(0);

      // Set active project to proj-B: proj-A events still dropped, proj-B events applied
      store.setState({ visualStudioProjectId: 'proj-B' });
      store.getState().applyVisualJobProgressEvent({
        kind: 'proposal_created',
        proposal: makeProposal('proj-A', 'prop-stale'),
      });
      store.getState().applyVisualJobProgressEvent({
        kind: 'job_progress',
        job: makeJob('proj-A', 'job-stale'),
      });
      expect(store.getState().visualProposals).toHaveLength(0);
      expect(store.getState().visualJobs).toHaveLength(0);

      store.getState().applyVisualJobProgressEvent({
        kind: 'proposal_created',
        proposal: makeProposal('proj-B', 'prop-b1'),
      });
      store.getState().applyVisualJobProgressEvent({
        kind: 'job_progress',
        job: makeJob('proj-B', 'job-b1'),
      });
      expect(store.getState().visualProposals.map((p) => p.proposalId)).toEqual(['prop-b1']);
      expect(store.getState().visualJobs.map((j) => j.jobId)).toEqual(['job-b1']);
    });
  });

  // ── 4. Micro P1-7: CraftGuideDetail resetOverlay passes allowAdult, locale, and optional projectDir ──
  describe('Micro P1-7: CraftGuideDetail forwards allowAdult, locale, and projectDir to resetOverlay', () => {
    it('passes allowAdult=true and active locale in global adult mode so bundled adult doc returns without closing detail', async () => {
      const adultDoc: CraftKbDocSummary = {
        id: 'r18/sensory-guide',
        title: 'R18 感官指南',
        craftType: 'scene',
        ratingScope: 'adult_only',
        source: 'user_overlay',
        hasUserOverlay: true,
        tags: [],
        genreTags: [],
        relativePath: 'scene/sensory-guide.md',
      };
      const restoredDoc: CraftKbDocSummary = {
        ...adultDoc,
        source: 'bundled',
        hasUserOverlay: false,
      };
      const readDoc = vi.fn(async () => ({
        found: true,
        doc: adultDoc,
        markdown: '# Custom overlay',
        bundledMarkdown: '# Bundled adult guide',
      }));
      const resetOverlay = vi.fn(async () => ({
        ok: true,
        removedOverlay: true,
        doc: restoredDoc,
      }));
      const onDocMutated = vi.fn();

      useAppStore.setState({
        resolvedLocale: 'ja-JP',
        currentProject: null,
      });
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        craft: { readDoc, resetOverlay },
      };

      const { container } = render(
        <ClosureFluentProvider>
          <CraftGuideDetail
            docId={adultDoc.id}
            allowAdult={true}
            isPinned={false}
            hasProject={false}
            onTogglePin={vi.fn()}
            onDocMutated={onDocMutated}
          />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-craft-guide-action="reset-overlay"]')).toBeTruthy();
      });
      fireEvent.click(container.querySelector('[data-craft-guide-action="reset-overlay"]')!);

      await waitFor(() => {
        expect(resetOverlay).toHaveBeenCalledWith({
          id: 'r18/sensory-guide',
          allowAdult: true,
          locale: 'ja-JP',
        });
      });
      // Because res.doc is returned, detail pane stays open (`onDocMutated(false)`, NOT `true`)
      await waitFor(() => {
        expect(onDocMutated).toHaveBeenCalledWith(false);
      });
    });

    it('includes projectDir when resetting an overlay inside an open project', async () => {
      const generalDoc: CraftKbDocSummary = {
        id: 'scene/pacing-guide',
        title: '节奏指南',
        craftType: 'playbook',
        ratingScope: 'general',
        source: 'user_overlay',
        hasUserOverlay: true,
        tags: [],
        genreTags: [],
        relativePath: 'scene/pacing-guide.md',
      };
      const resetOverlay = vi.fn(async () => ({
        ok: true,
        removedOverlay: true,
        doc: { ...generalDoc, source: 'bundled', hasUserOverlay: false },
      }));

      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          projectId: 'proj-craft',
          name: 'Book A',
          path: 'C:/books/book-a',
          type: 'novel',
        },
      });
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        craft: {
          readDoc: vi.fn(async () => ({
            found: true,
            doc: generalDoc,
            markdown: '# Edited',
            bundledMarkdown: '# Original',
          })),
          resetOverlay,
        },
      };

      const { container } = render(
        <ClosureFluentProvider>
          <CraftGuideDetail
            docId={generalDoc.id}
            allowAdult={false}
            isPinned={false}
            hasProject={true}
            onTogglePin={vi.fn()}
            onDocMutated={vi.fn()}
          />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('[data-craft-guide-action="reset-overlay"]')).toBeTruthy();
      });
      fireEvent.click(container.querySelector('[data-craft-guide-action="reset-overlay"]')!);

      await waitFor(() => {
        expect(resetOverlay).toHaveBeenCalledWith({
          id: 'scene/pacing-guide',
          allowAdult: false,
          locale: 'en-US',
          projectDir: 'C:/books/book-a',
        });
      });
    });
  });

  // ── 5. Micro P2-3: WorldUndercurrentView loadedPackId resets on project switch ──
  describe('Micro P2-3: WorldUndercurrentView resets loadedPackId when switching projects', () => {
    it('clears previous project starter pack highlight on switch and loads target project stored pack', async () => {
      const packA = BUILTIN_WORLD_SIM_PRESET_PACKS[0]!;
      const packC = BUILTIN_WORLD_SIM_PRESET_PACKS[1]!;
      const projectA = 'C:/books/undercurrent-a';
      const projectB = 'C:/books/undercurrent-b';
      const projectC = 'C:/books/undercurrent-c';

      storage.set('wave10.worldSimGenrePack:c:/books/undercurrent-a', packA.presetId);
      storage.set('wave10.worldSimGenrePack:c:/books/undercurrent-c', packC.presetId);

      const baseProps = {
        loading: false,
        error: null,
        tickRunning: false,
        mutating: false,
        blockedAuditLogs: [],
        customTablesRadar: null,
        lockedActorIds: new Set<string>(),
        deprecatedActorIds: new Set<string>(),
        resolveEpisodeLabel: () => null,
        resolveSubjectName: () => undefined,
        onRetry: vi.fn(),
        onSetAutonomyMode: vi.fn(async () => ({ ok: true })),
        onRunManualTick: vi.fn(async () => ({ ok: true })),
        onRollbackLastTick: vi.fn(async () => ({ ok: true })),
        onOverrideItem: vi.fn(async () => ({ ok: true })),
        onFocusActorOnGraph: vi.fn(),
        onOpenActorCard: vi.fn(),
        onJumpToOutline: vi.fn(),
        onOpenSystemTable: vi.fn(),
        onOpenAtlasNode: vi.fn(),
        t: (k: string) => k,
        panelId: 'world-undercurrent-panel',
        labelledBy: 'world-undercurrent-tab',
      };

      const { rerender } = render(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            {...baseProps}
            dashboard={createTestDashboard('proj-a')}
            projectPath={projectA}
          />
        </ClosureFluentProvider>,
      );

      // Project A has packA highlighted
      expect(screen.getByTestId('world-sim-active-starter-pack').textContent).toContain(packA.name);

      // Switch to Project B (no stored pack) -> highlight must NOT leak from Project A
      rerender(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            {...baseProps}
            dashboard={createTestDashboard('proj-b')}
            projectPath={projectB}
          />
        </ClosureFluentProvider>,
      );
      await waitFor(() => {
        expect(screen.queryByTestId('world-sim-active-starter-pack')).toBeNull();
      });

      // Switch to Project C (stored packC) -> switches cleanly to packC
      rerender(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            {...baseProps}
            dashboard={createTestDashboard('proj-c')}
            projectPath={projectC}
          />
        </ClosureFluentProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId('world-sim-active-starter-pack').textContent).toContain(
          packC.name,
        );
      });
    });

    it('does not pollute newly switched project loadedPackId when an in-flight starter pack apply finishes late', async () => {
      const packA = BUILTIN_WORLD_SIM_PRESET_PACKS[0]!;
      let resolveApply!: (val: {
        ok: true;
        createdFactionClockCount: number;
        createdActorClockCount: number;
      }) => void;
      const pendingApply = new Promise<{
        ok: true;
        createdFactionClockCount: number;
        createdActorClockCount: number;
      }>((resolve) => {
        resolveApply = resolve;
      });
      const onApplyStarterPack = vi.fn(() => pendingApply);

      const baseProps = {
        loading: false,
        error: null,
        tickRunning: false,
        mutating: false,
        blockedAuditLogs: [],
        customTablesRadar: null,
        lockedActorIds: new Set<string>(),
        deprecatedActorIds: new Set<string>(),
        resolveEpisodeLabel: () => null,
        resolveSubjectName: () => undefined,
        onRetry: vi.fn(),
        onSetAutonomyMode: vi.fn(async () => ({ ok: true })),
        onApplyStarterPack,
        onRunManualTick: vi.fn(async () => ({ ok: true })),
        onRollbackLastTick: vi.fn(async () => ({ ok: true })),
        onOverrideItem: vi.fn(async () => ({ ok: true })),
        onFocusActorOnGraph: vi.fn(),
        onOpenActorCard: vi.fn(),
        onJumpToOutline: vi.fn(),
        onOpenSystemTable: vi.fn(),
        onOpenAtlasNode: vi.fn(),
        t: (k: string) => k,
        panelId: 'world-undercurrent-panel',
        labelledBy: 'world-undercurrent-tab',
      };

      const { rerender } = render(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            {...baseProps}
            dashboard={createTestDashboard('proj-a')}
            projectPath="C:/books/late-a"
          />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('world-sim-starter-pack-trigger'));
      const popover = await screen.findByTestId('world-sim-starter-pack-popover');
      fireEvent.click(popover.querySelector(`[data-world-sim-pack-id="${packA.presetId}"]`)!);

      // Switch to Project B before the apply promise settles
      rerender(
        <ClosureFluentProvider>
          <WorldUndercurrentView
            {...baseProps}
            dashboard={createTestDashboard('proj-b')}
            projectPath="C:/books/late-b"
          />
        </ClosureFluentProvider>,
      );

      await act(async () => {
        resolveApply({ ok: true, createdFactionClockCount: 1, createdActorClockCount: 1 });
        await pendingApply;
      });

      // Project A's storage was saved, Project B's UI and storage remain clean
      expect(storage.getRaw('wave10.worldSimGenrePack:c:/books/late-a')).toBe(packA.presetId);
      expect(storage.getRaw('wave10.worldSimGenrePack:c:/books/late-b')).toBeNull();
      expect(screen.queryByTestId('world-sim-active-starter-pack')).toBeNull();
    });
  });
});
