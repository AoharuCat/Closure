import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GENRE_PLOT_RULER_PRESETS,
  GENRE_PLOT_RULER_PRESET_KEYS,
  PLOT_MODE_VOCAB,
  READER_DESIRE_SUBSTITUTE_PRESETS,
  type DeconExportPlotRulerResult,
  type DeconListPlotRulerSourcesResult,
  type DeconPlotRulerSourceItem,
} from '@closure/shared-contracts';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { normalizePlotRulerBand } from '../src/features/overview/plotRulerHelpers';
import { unmountSafeDeletePortal, useSafeDeleteStore } from '../src/features/safe-delete';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { loadYamlDocument as parseYaml } from '../src/shared/utils/yaml';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

const PROJECT_PATH = '/wave8a-overview-project';
const PROJECT_ID = 'proj-w8a';

function makeDeconSource(
  overrides: Partial<DeconPlotRulerSourceItem> = {},
): DeconPlotRulerSourceItem {
  return {
    jobId: 'decon-111111111111',
    materialId: 'mat-aaaaaaaaaaaa',
    materialRef: 'global:mat-aaaaaaaaaaaa',
    scope: 'global',
    projectId: null,
    title: '神秘复苏·前百章',
    tier: 'coarse',
    status: 'done',
    fresh: true,
    hasP3Metrics: true,
    chapterCount: 100,
    charCount: 320000,
    highlightCount: 28,
    arcCount: 11,
    updatedAt: '2026-11-20T06:00:00.000Z',
    ...overrides,
  };
}

function makeDeconExportSuccess(): DeconExportPlotRulerResult {
  const measuredProfile = {
    compressionToReboundRatioBand: {
      min: 0.6,
      p25: 0.85,
      p75: 1.55,
      max: 2.3,
      variance_note: '诡异规则高压蓄势，破局反转释放强烈',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 9,
      max: 13,
      variance_note: '小灵异事件 4–6 章，大型鬼域副本 9–13 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 6,
      p25: 8,
      p75: 9,
      max: 10,
      variance_note: '每 1–2 章抛出规则异变或新线索钩子',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 2.2,
      p25: 3.4,
      p75: 5.2,
      max: 7.4,
    },
    sourceDeconTitle: '神秘复苏·前百章',
    source: 'decon_derived' as const,
  };

  return {
    ok: true,
    jobId: 'decon-111111111111',
    sourceDeconTitle: '神秘复苏·前百章',
    profile: measuredProfile,
    metricsSummary: {
      chapterCount: 100,
      charCount: 320000,
      arcCount: 11,
      highlightCount: 28,
      hookCount: 84,
      foreshadowPlantedCount: 112,
      foreshadowDensityPer10k: 3.5,
      highlightIntervalAvg: 3.2,
      hookToKernelSpanAvg: 4.1,
      usedChapterSamples: true,
    },
    recommendedPreset: {
      presetKey: 'rule-horror-time-loop',
      label: GENRE_PLOT_RULER_PRESETS['rule-horror-time-loop'].label,
      matchReason: 'metrics_similarity',
      similarityScore: 0.91,
      preset: GENRE_PLOT_RULER_PRESETS['rule-horror-time-loop'],
    },
  };
}

describe('Wave 8A.3 — Overview 总览页商业准星、非均质节奏标尺与分卷地图闭环 V3 UI', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
    });
    useToastStore.setState({ toasts: [] });
    useSafeDeleteStore.getState().reset();

    // 先写入 currentProject 让 installProjectSubscription 完成首次切换 reset，再写入 creativeFields 防止被重置清空
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: PROJECT_ID,
        name: '诡境苟道测试书',
        path: PROJECT_PATH,
        type: 'novel',
      },
    } as any);

    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        creative_brief: {
          rawRequirement: '规则怪谈加稳健发育',
          genre_tags: ['规则怪谈', '悬疑'],
          commitments: [],
        },
        world_setting: {},
        outline: {
          phases: [
            {
              id: 'phase-vol-1',
              title: '第一卷 青牛镇迷雾',
              estimated_chapters: 40,
              map_location_refs: ['loc-qingniu'],
              protagonist_tier_identity: '底层杂役',
            },
            {
              id: 'phase-vol-2',
              title: '第二卷 黑山坊暗战',
              estimated_chapters: 60,
              story_units: [
                {
                  id: 'unit-1',
                  phase_ref: 'phase-vol-2',
                  title: '黑山拍卖会',
                  estimated_episodes: 6,
                },
              ],
            },
            {
              id: 'phase-vol-3',
              title: '第三卷 空白占位卷',
              estimated_chapters: 30,
            },
          ],
        },
        episode_outlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '第1章 雨夜纸条',
            phase_ref: 'phase-vol-1',
            character_progressions: [],
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
            payoffs: [],
            dependsOn: [],
            status: 'planned',
          },
        ],
        asset_cards: [
          {
            id: 'loc-qingniu',
            type: 'location',
            name: '青牛镇',
            tags: [],
            version: 1,
          },
          {
            id: 'loc-heishan',
            type: 'location',
            name: '黑山坊市',
            tags: [],
            version: 1,
          },
        ],
      },
      fieldMetadata: {},
      novelChapters: [],
      projectWordCount: 0,
      openFiles: [],
      activeFilePath: null,
      activePage: 'overview',
      worldMapFocusTarget: null,
      atlasReturnOrigin: null,
      projectWritingRulesByPath: {},
    } as any);

    (window as any).closureDesktop = {
      project: { saveProjectMeta: vi.fn(async () => ({ ok: true })) },
      fs: {
        wordCount: vi.fn(async () => 0),
        previewDeleteImpact: vi.fn(async (input: any) => ({
          target: input.target,
          basisRevision: 'rev-1',
          exists: true,
          autoCleanableRefs: [],
          reassignableRefs: [],
          hardNarrativeConflicts: [],
          summaryZh: '将清理分卷关联引用',
        })),
        executeSafeDelete: vi.fn(async () => ({ ok: true })),
      },
      decon: {
        deconListPlotRulerSources: vi.fn(
          async (): Promise<DeconListPlotRulerSourcesResult> => ({
            ok: true,
            sources: [
              makeDeconSource(),
              makeDeconSource({
                jobId: 'decon-222222222222',
                title: '待补计量样本书',
                hasP3Metrics: false,
                highlightCount: 0,
                arcCount: 0,
              }),
            ],
          }),
        ),
        deconExportPlotRuler: vi.fn(async (input: { jobId: string }) => {
          if (input.jobId === 'decon-222222222222') {
            return {
              ok: false as const,
              error: 'p3-metrics-missing' as const,
              message: 'P3 metrics not found for job decon-222222222222',
              recommendedPreset: {
                presetKey: 'rule-horror-time-loop',
                label: GENRE_PLOT_RULER_PRESETS['rule-horror-time-loop'].label,
                matchReason: 'genre_hint' as const,
                similarityScore: 0.72,
                preset: GENRE_PLOT_RULER_PRESETS['rule-horror-time-loop'],
              },
            };
          }
          return makeDeconExportSuccess();
        }),
      },
    };
  });

  afterEach(() => {
    cleanup();
    unmountSafeDeletePortal();
    useSafeDeleteStore.getState().reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('商业准星三件套：核心卖点 + 线索词 + 结构骨架 + 9 类读者欲望灵感 Popover + 9 类推进模式超 3 项温和软提示不锁死', async () => {
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    // M-P1-27: 立项盘默认折叠，统计条在立项盘之上
    const statStrip = screen.getByTestId('overview-stat-strip');
    const setupDeck = screen.getByTestId('overview-setup-deck');
    expect(
      Boolean(statStrip.compareDocumentPosition(setupDeck) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. 一句话核心卖点与结构骨架（含 Wave 8 五族多线模板）
    const sellingPointInput = screen.getByRole('textbox', {
      name: translate('zh-CN', 'overviewSetup.compassSellingPointLabel'),
    });
    fireEvent.change(sellingPointInput, {
      target: { value: '靠每日规则漏洞情报在诡境中步步为营反杀幕后黑手' },
    });
    expect((useAppStore.getState().creativeFields.creative_brief as any).core_selling_point).toBe(
      '靠每日规则漏洞情报在诡境中步步为营反杀幕后黑手',
    );

    const patternSelect = screen.getByRole('combobox', {
      name: translate('zh-CN', 'overviewSetup.compassStructurePatternLabel'),
    });
    fireEvent.change(patternSelect, {
      target: { value: 'webnovel-mystery-foreshadow-web' },
    });
    expect((useAppStore.getState().creativeFields.creative_brief as any).structure_pattern).toBe(
      'webnovel-mystery-foreshadow-web',
    );

    // 1b. 卖点线索词添加（IME 组合期间不提交，正常 Enter 与按钮去重添加，支持移除）
    const keywordInput = screen.getByRole('textbox', {
      name: translate('zh-CN', 'overviewSetup.compassKeywordsAddAria'),
    });
    fireEvent.change(keywordInput, { target: { value: '每日情报' } });
    fireEvent.keyDown(keywordInput, { key: 'Enter', isComposing: true });
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).selling_point_keywords,
    ).toBeUndefined();

    fireEvent.keyDown(keywordInput, { key: 'Enter', isComposing: false });
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).selling_point_keywords,
    ).toEqual(['每日情报']);

    fireEvent.change(keywordInput, { target: { value: '规则反杀' } });
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.compassKeywordsAddAria'),
      }),
    );
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).selling_point_keywords,
    ).toEqual(['每日情报', '规则反杀']);

    // 2. 读者代入爽感自由输入 + 9 类灵感 Popover 填入/追加
    const desireInput = screen.getByRole('textbox', {
      name: translate('zh-CN', 'overviewSetup.compassDesireLabel'),
    });
    await userEvent.click(screen.getByTestId('desire-presets-trigger'));

    const popover = await screen.findByTestId('desire-presets-popover');
    for (const preset of READER_DESIRE_SUBSTITUTE_PRESETS) {
      expect(
        popover.querySelector(`[data-desire-preset="${preset.value}"]`),
        `缺少欲望灵感项 ${preset.value}`,
      ).toBeTruthy();
    }

    await userEvent.click(
      popover.querySelector('[data-desire-preset="生存欲望"]') as HTMLButtonElement,
    );
    await userEvent.click(
      popover.querySelector('[data-desire-preset="掌控欲"]') as HTMLButtonElement,
    );
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).reader_desire_substitute,
    ).toBe('生存欲望、掌控欲');

    // 自由改写不被绑架
    fireEvent.change(desireInput, { target: { value: '生存欲望、掌控欲 + 绝对安全感' } });
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).reader_desire_substitute,
    ).toBe('生存欲望、掌控欲 + 绝对安全感');

    // 3. 主打推进模式：全部 9 类渲染，选到第 4 项弹温和软提示，且仍可继续选第 5 项（绝不硬锁死）
    for (const entry of PLOT_MODE_VOCAB) {
      expect(
        document.querySelector(`[data-plot-mode="${entry.value}"]`),
        `缺少推进模式 ${entry.value}`,
      ).toBeTruthy();
    }

    const modeValues = PLOT_MODE_VOCAB.slice(0, 5).map((m) => m.value);
    for (let i = 0; i < 3; i++) {
      await userEvent.click(
        document.querySelector(`[data-plot-mode="${modeValues[i]}"]`) as HTMLButtonElement,
      );
    }
    expect(screen.queryByTestId('plot-modes-soft-warning')).toBeNull();

    await userEvent.click(
      document.querySelector(`[data-plot-mode="${modeValues[3]}"]`) as HTMLButtonElement,
    );
    expect(screen.getByTestId('plot-modes-soft-warning')).toBeTruthy();

    // 第 5 个按钮仍未被禁用，可自由点选
    const fifthBtn = document.querySelector(
      `[data-plot-mode="${modeValues[4]}"]`,
    ) as HTMLButtonElement;
    expect(fifthBtn).not.toBeDisabled();
    await userEvent.click(fifthBtn);
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).primary_plot_modes,
    ).toEqual(modeValues);

    // 4. 词表外自定义推进模式渲染为可取消勾选的激活胶囊（所见即所得）
    act(() => {
      const currentFields = useAppStore.getState().creativeFields;
      useAppStore.setState({
        creativeFields: {
          ...currentFields,
          creative_brief: {
            ...(currentFields.creative_brief as any),
            primary_plot_modes: [...modeValues.slice(0, 1), '宗门暗战', '副本破局'],
          },
        },
      });
    });
    const customPill = document.querySelector(
      '[data-plot-mode="宗门暗战"][data-plot-mode-custom="true"]',
    ) as HTMLButtonElement;
    expect(customPill).toBeTruthy();
    expect(customPill).toHaveAttribute('aria-pressed', 'true');
    expect(
      document.querySelector('[data-plot-mode="副本破局"][data-plot-mode-custom="true"]'),
    ).toBeTruthy();

    await userEvent.click(customPill);
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).primary_plot_modes,
    ).toEqual([modeValues[0], '副本破局']);
    expect(document.querySelector('[data-plot-mode="宗门暗战"]')).toBeNull();
  });

  it('全书节奏标尺：展示 4 项非均质分布区间、18 套流派预设（含当前 genre_tags 高亮）、三档松紧度与行内微调', async () => {
    // 归一化纯函数保护 min <= p25 <= p75 <= max
    const normalized = normalizePlotRulerBand(
      { min: 14, p25: 3, p75: 9, max: 5, variance_note: '  允许大副本拉长  ' },
      GENRE_PLOT_RULER_PRESETS.xianxia.unitChapterSpanBand,
      { min: 1, max: 40, step: 1, decimals: 0, integer: true, scaleMin: 1, scaleMax: 20 },
    );
    expect(normalized).toEqual({
      min: 3,
      p25: 5,
      p75: 9,
      max: 14,
      variance_note: '允许大副本拉长',
    });

    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. 4 项非均质指标全部渲染且默认自动按 genre_tags=['规则怪谈'] 对齐参考区间
    const ratioTile = document.querySelector('[data-ruler-metric="compressionToReboundRatioBand"]');
    const unitTile = document.querySelector('[data-ruler-metric="unitChapterSpanBand"]');
    const hookTile = document.querySelector('[data-ruler-metric="hookDensityPer10EpisodesBand"]');
    const starveTile = document.querySelector(
      '[data-ruler-metric="sellingPointMaxStarvationChapters"]',
    );
    expect(ratioTile).toBeTruthy();
    expect(unitTile).toBeTruthy();
    expect(hookTile).toBeTruthy();
    expect(starveTile).toBeTruthy();
    expect(ratioTile?.getAttribute('data-band-p25')).toBe('0.8');
    expect(ratioTile?.getAttribute('data-band-p75')).toBe('1.65');
    expect(ratioTile?.getAttribute('data-band-min')).toBe('0.55');
    expect(ratioTile?.getAttribute('data-band-max')).toBe('2.5');

    // 2. 打开「套用流派预设」Popover：覆盖全部 18 套，且当前题材「规则怪谈」高亮匹配
    await userEvent.click(screen.getByTestId('rhythm-ruler-preset-trigger'));
    const presetPopover = await screen.findByTestId('rhythm-ruler-preset-popover');
    for (const key of GENRE_PLOT_RULER_PRESET_KEYS) {
      const items = presetPopover.querySelectorAll(`[data-preset-key="${key}"]`);
      if (GENRE_PLOT_RULER_PRESETS[key].adultOnly) {
        expect(items.length, `全年龄模式应隐藏成人预设 ${key}`).toBe(0);
      } else {
        expect(items.length, `流派预设 ${key} 缺失`).toBeGreaterThanOrEqual(1);
      }
    }
    const recommendedEl = presetPopover.querySelector(
      '[data-preset-key="rule-horror-time-loop"][data-preset-recommended="true"]',
    );
    expect(recommendedEl).toBeTruthy();

    // 选择「系统流/面板加点/人生模拟器标尺」一键套用
    const sysBtn = presetPopover.querySelector(
      '[data-preset-key="system-panel-life-sim"]',
    ) as HTMLButtonElement;
    await userEvent.click(sysBtn);
    const savedProfile = (useAppStore.getState().creativeFields.creative_brief as any)
      .plot_ruler_profile;
    expect(savedProfile.presetKey).toBe('system-panel-life-sim');
    expect(savedProfile.unitChapterSpanBand).toEqual(
      GENRE_PLOT_RULER_PRESETS['system-panel-life-sim'].unitChapterSpanBand,
    );

    // 3. 三档松紧度（commercial_tight / balanced_organic / literary_freeform）切换与键盘漫游
    const strictnessGroup = screen.getByRole('radiogroup', {
      name: translate('zh-CN', 'overviewSetup.strictnessLabel'),
    });
    const balancedRadio = within(strictnessGroup).getByRole('radio', { name: '均衡连载' });
    const tightRadio = within(strictnessGroup).getByRole('radio', { name: '商业紧凑' });
    const freeformRadio = within(strictnessGroup).getByRole('radio', { name: '自由挥洒' });
    expect(balancedRadio).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(tightRadio);
    expect((useAppStore.getState().creativeFields.creative_brief as any).structure_strictness).toBe(
      'commercial_tight',
    );

    await userEvent.click(freeformRadio);
    expect((useAppStore.getState().creativeFields.creative_brief as any).structure_strictness).toBe(
      'literary_freeform',
    );

    // 4. 行内轻量微调：调改「小故事单元章幅」与「卖点最大断粮上限」
    const unitEditBtn = screen.getByRole('button', {
      name: translate('zh-CN', 'overviewSetup.rulerTweakAria', {
        metric: translate('zh-CN', 'overviewSetup.rulerMetricUnitTitle'),
      }),
    });
    await userEvent.click(unitEditBtn);
    const editor = screen.getByTestId('overview-ruler-tweak-editor');
    fireEvent.change(
      within(editor).getByRole('spinbutton', {
        name: translate('zh-CN', 'overviewSetup.rulerTweakP25Label'),
      }),
      { target: { value: '4' } },
    );
    fireEvent.change(
      within(editor).getByRole('spinbutton', {
        name: translate('zh-CN', 'overviewSetup.rulerTweakP75Label'),
      }),
      { target: { value: '7' } },
    );
    await userEvent.click(screen.getByTestId('ruler-tweak-apply-btn'));
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).plot_ruler_profile
        .unitChapterSpanBand,
    ).toMatchObject({ p25: 4, p75: 7 });
  });

  it('从拆书工坊导入弹窗：展示真实计量摘要与流派对照一键应用；缺 P3 指标时温和引导并应用兜底预设', async () => {
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. 打开导入弹窗，自动拉取源列表并预览首个就绪源
    await userEvent.click(screen.getByTestId('rhythm-ruler-import-btn'));

    await waitFor(() => {
      expect((window as any).closureDesktop.decon.deconListPlotRulerSources).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        projectId: PROJECT_ID,
      });
    });

    await waitFor(() => {
      expect((window as any).closureDesktop.decon.deconExportPlotRuler).toHaveBeenCalledWith({
        jobId: 'decon-111111111111',
        projectPath: PROJECT_PATH,
        projectId: PROJECT_ID,
        genreHint: ['规则怪谈', '悬疑'],
      });
    });

    const previewOk = await screen.findByTestId('decon-ruler-preview-ok');
    expect(previewOk.textContent).toContain('100');
    expect(previewOk.textContent).toContain('91%');

    // 2. 切到缺少 P3 指标的源：温和引导 + 展示兜底预设按钮
    const missingSrcBtn = document.querySelector(
      '[data-decon-source-id="decon-222222222222"]',
    ) as HTMLButtonElement;
    await userEvent.click(missingSrcBtn);

    const missingAlert = await screen.findByTestId('decon-ruler-error-p3-metrics-missing');
    expect(missingAlert.textContent).toContain(
      translate('zh-CN', 'overviewSetup.deconImportMissingMetricsTitle'),
    );
    expect(screen.getByTestId('decon-ruler-apply-fallback-btn')).toBeTruthy();

    // 3. 切回就绪源并一键应用拆书标尺，检查 sourceDeconTitle 来源微章生效
    const readySrcBtn = document.querySelector(
      '[data-decon-source-id="decon-111111111111"]',
    ) as HTMLButtonElement;
    await userEvent.click(readySrcBtn);
    await screen.findByTestId('decon-ruler-preview-ok');

    await userEvent.click(screen.getByTestId('decon-ruler-apply-btn'));
    const importedProfile = (useAppStore.getState().creativeFields.creative_brief as any)
      .plot_ruler_profile;
    expect(importedProfile.sourceDeconTitle).toBe('神秘复苏·前百章');
    expect(importedProfile.compressionToReboundRatioBand).toMatchObject({
      min: 0.6,
      p25: 0.85,
      p75: 1.55,
      max: 2.3,
    });
    expect(screen.getByTestId('ruler-source-badge').textContent).toContain('神秘复苏·前百章');

    // 4. 再测一次 p3-metrics-missing 一键应用兜底预设
    await userEvent.click(screen.getByTestId('rhythm-ruler-import-btn'));
    await screen.findByTestId('decon-ruler-preview-ok');
    await userEvent.click(
      document.querySelector('[data-decon-source-id="decon-222222222222"]') as HTMLButtonElement,
    );
    const fallbackBtn = await screen.findByTestId('decon-ruler-apply-fallback-btn');
    await userEvent.click(fallbackBtn);
    const fallbackProfile = (useAppStore.getState().creativeFields.creative_brief as any)
      .plot_ruler_profile;
    expect(fallbackProfile.presetKey).toBe('rule-horror-time-loop');
    expect(fallbackProfile.sourceDeconTitle).toBeUndefined();
  });

  it('分卷规划行 Atlas 地点卡绑定、阶层身份直改、跳转 phase-stage 版图与安全删除闭环守卫', async () => {
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. 第一卷已展示已绑地点胶囊「青牛镇」，支持点击 ↗ 跳转 Atlas phase-stage
    const vol1Row = document.querySelector('[data-volume-phase-id="phase-vol-1"]') as HTMLElement;
    expect(vol1Row).toBeTruthy();
    expect(vol1Row.querySelector('[data-volume-location-pill="loc-qingniu"]')).toBeTruthy();

    await userEvent.click(screen.getByTestId('volume-atlas-jump-phase-vol-1'));
    const focusReq = useAppStore.getState().worldMapFocusTarget;
    expect(useAppStore.getState().activePage).toBe('world_map');
    expect(focusReq?.projectPath).toBe(PROJECT_PATH);
    expect(focusReq?.focus).toEqual({
      kind: 'phase-stage',
      phaseId: 'phase-vol-1',
      locationRefs: ['loc-qingniu'],
    });
    expect(useAppStore.getState().atlasReturnOrigin).toEqual({
      page: 'overview',
      label: '第一卷 青牛镇迷雾',
      contextId: 'phase-vol-1',
    });

    // 2. 通过 Fluent 多选 Dropdown 为第一卷追加绑定「黑山坊市」
    const locDropdown = within(vol1Row).getByRole('combobox', {
      name: translate('zh-CN', 'overviewSetup.volumeLocationsDropdownAria', {
        title: '第一卷 青牛镇迷雾',
      }),
    });
    await userEvent.click(locDropdown);
    const heishanOpt = await screen.findByRole('menuitemcheckbox', { name: '黑山坊市' });
    await userEvent.click(heishanOpt);

    let phases = (useAppStore.getState().creativeFields.outline as any).phases;
    expect(phases[0].map_location_refs).toEqual(['loc-qingniu', 'loc-heishan']);

    // 3. 主角本卷阶层身份单行输入直接同步 outline.phases[].protagonist_tier_identity
    const tierInput = within(vol1Row).getByRole('textbox', {
      name: translate('zh-CN', 'overviewSetup.volumeTierIdentityAria', {
        title: '第一卷 青牛镇迷雾',
      }),
    });
    fireEvent.change(tierInput, { target: { value: '外门执事 / 炼气圆满' } });
    phases = (useAppStore.getState().creativeFields.outline as any).phases;
    expect(phases[0].protagonist_tier_identity).toBe('外门执事 / 炼气圆满');

    // 4. 安全删除闭环守卫：第一卷有 phase_ref 绑定集纲 -> 打开 SafeDeleteModal（kind: 'volume'），绝不静默删卷
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第一卷 青牛镇迷雾',
        }),
      }),
    );
    expect(useSafeDeleteStore.getState().modalOpen).toBe(true);
    expect(useSafeDeleteStore.getState().modalRequest).toMatchObject({
      mode: 'safe_delete',
      projectPath: PROJECT_PATH,
      target: {
        kind: 'volume',
        id: 'phase-vol-1',
        label: '第一卷 青牛镇迷雾',
      },
    });
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(3);

    // 5. 安全删除闭环守卫：第二卷仅有 story_units（无集纲） -> 同样打开 SafeDeleteModal（kind: 'volume'），绝不静默丢单元
    act(() => {
      useSafeDeleteStore.getState().closeModal();
    });
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第二卷 黑山坊暗战',
        }),
      }),
    );
    expect(useSafeDeleteStore.getState().modalOpen).toBe(true);
    expect(useSafeDeleteStore.getState().modalRequest?.target).toEqual({
      kind: 'volume',
      id: 'phase-vol-2',
      label: '第二卷 黑山坊暗战',
    });
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(3);

    // 6. 第三卷完全为空（无细节/无单元/无绑定集纲/无已写章） -> 可直接干净移除
    act(() => {
      useSafeDeleteStore.getState().closeModal();
    });
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第三卷 空白占位卷',
        }),
      }),
    );
    expect(useSafeDeleteStore.getState().modalOpen).toBe(false);
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(2);
  });

  it('Major #4 回归锁：旧项目仅在根级 outline.story_units 挂有故事单元（无 phase.story_units/详情/集纲）时，删卷必走 SafeDelete 与回退确认框，绝不静默误删', async () => {
    const currentFields = useAppStore.getState().creativeFields;
    useAppStore.setState({
      creativeFields: {
        ...currentFields,
        outline: {
          phases: [
            { id: 'p-root-only', title: '第一卷 仅根级单元卷', estimated_chapters: 30 },
            { id: 'p-empty-sibling', title: '第二卷 纯空白卷', estimated_chapters: 20 },
          ],
          story_units: [
            { id: 'u-root-1', phase_ref: 'p-root-only', title: '开篇试炼', estimated_episodes: 5 },
          ],
        },
        episode_outlines: [],
      },
      novelChapters: [],
    } as any);

    const { unmount } = render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. 有 SafeDelete 桥时：点击删除「第一卷 仅根级单元卷」必走 SafeDeleteModal，不直接删卷
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第一卷 仅根级单元卷',
        }),
      }),
    );
    expect(useSafeDeleteStore.getState().modalOpen).toBe(true);
    expect(useSafeDeleteStore.getState().modalRequest).toMatchObject({
      mode: 'safe_delete',
      projectPath: PROJECT_PATH,
      target: {
        kind: 'volume',
        id: 'p-root-only',
        label: '第一卷 仅根级单元卷',
      },
    });
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(2);

    // 2. 无 SafeDelete 桥（测试/回退路径）时：同样触发 useConfirmStore.requestConfirm，取消则不删
    act(() => {
      useSafeDeleteStore.getState().closeModal();
    });
    delete (window as any).closureDesktop.fs.previewDeleteImpact;
    delete (window as any).closureDesktop.fs.executeSafeDelete;
    const requestConfirmSpy = vi
      .spyOn(useConfirmStore.getState(), 'requestConfirm')
      .mockResolvedValue(false);

    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第一卷 仅根级单元卷',
        }),
      }),
    );
    expect(requestConfirmSpy).toHaveBeenCalledTimes(1);
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(2);

    // 3. 对照：无任何根级单元引用的空白相邻卷仍可直接移除
    await userEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overviewSetup.volumeDeleteAria', {
          title: '第二卷 纯空白卷',
        }),
      }),
    );
    expect(requestConfirmSpy).toHaveBeenCalledTimes(1);
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(1);
    expect((useAppStore.getState().creativeFields.outline as any).phases[0].id).toBe('p-root-only');
    unmount();
  });

  it('i18n 对称与 zh-CN 自然中文母语合规（零英文黑话与零裸 key）', () => {
    const zhRaw = readFileSync(resolve(__dirname, '../src/shared/i18n/zh-CN/outline.yaml'), 'utf8');
    const enRaw = readFileSync(resolve(__dirname, '../src/shared/i18n/en-US/outline.yaml'), 'utf8');
    const zhDoc = parseYaml(zhRaw) as { overviewSetup: Record<string, string> };
    const enDoc = parseYaml(enRaw) as { overviewSetup: Record<string, string> };

    const zhKeys = Object.keys(zhDoc.overviewSetup).sort();
    const enKeys = Object.keys(enDoc.overviewSetup).sort();
    expect(zhKeys).toEqual(enKeys);

    const wave8Keys = zhKeys.filter(
      (k) =>
        k.startsWith('compass') ||
        k.startsWith('pattern_') ||
        k.startsWith('ruler') ||
        k.startsWith('strictness') ||
        k.startsWith('deconImport') ||
        k.startsWith('volumeLocation') ||
        k.startsWith('volumeJumpAtlas') ||
        k.startsWith('volumeTierIdentity') ||
        k === 'volumeIndexBadge',
    );
    expect(wave8Keys.length).toBeGreaterThan(80);

    const forbiddenJargonZh =
      /\b(P25|P75|Rhythm Ruler|PlotRuler|Decon|Atlas|strictness|min–max)\b/i;
    for (const subKey of wave8Keys) {
      const fullKey = `overviewSetup.${subKey}`;
      const zhVal = translate('zh-CN', fullKey);
      const enVal = translate('en-US', fullKey);
      expect(zhVal, `zh-CN 裸键 ${fullKey}`).not.toBe(fullKey);
      expect(enVal, `en-US 裸键 ${fullKey}`).not.toBe(fullKey);
      expect(zhVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      const zhVisibleProse = zhVal.replace(/\{[^}]+\}/g, '');
      expect(zhVisibleProse, `zh-CN 含英文黑话: ${fullKey} = ${zhVal}`).not.toMatch(
        forbiddenJargonZh,
      );
    }

    // 视觉打磨回归锁：精简第 4 卡标题 + 添加线索词按钮不折行 + <1240px / <=880px 标尺 2×2 网格
    expect(zhDoc.overviewSetup.rulerMetricStarveTitle).toBe('卖点断粮上限');
    const cssRaw = readFileSync(
      resolve(__dirname, '../src/features/overview/overviewSetup.css'),
      'utf8',
    );
    expect(cssRaw).toMatch(
      /\.overview-compass__keyword-add-btn\.overview-compass__keyword-add-btn[\s\S]*?flex-shrink:\s*0;[\s\S]*?white-space:\s*nowrap;[\s\S]*?min-width:\s*max-content;/,
    );
    expect(cssRaw).toMatch(
      /@media\s*\(max-width:\s*1240px\)\s*\{[\s\S]*?\.overview-ruler-grid\s*\{[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
    expect(cssRaw).toMatch(
      /@container\s+overview-content\s*\(max-width:\s*880px\)\s*\{[\s\S]*?\.overview-ruler-grid\s*\{[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
  });
});
