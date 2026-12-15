import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { parse as loadYaml } from 'yaml';
import {
  createDefaultWritingRulesConfig,
  type EpisodeBatchReviewReport,
} from '@closure/shared-contracts';
import zhMirrorRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enMirrorRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import { useAppStore } from '../src/shared/store/appStore';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import {
  resetActivePhaseTracking,
  OUTLINE_UNDO_SCOPE,
} from '../src/features/editor/outlinePanelModel';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import { parseSampleTitlesInput } from '../src/features/outline/PhaseTitleRuleQuickCard';

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({ content = '', editable = true }: { content?: string; editable?: boolean }) => (
    <textarea aria-label="Mock Tiptap" value={content} readOnly data-editable={String(editable)} />
  ),
}));

declare global {
  interface Window {
    closureDesktop: any;
  }
}

const DEFAULT_VIEW = {
  selectedPhaseId: null,
  detailOpen: false,
  draftsOpen: { characters: false, arc: false, pacing: false },
  viewMode: 'grid' as const,
};

const makePhase = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  title,
  ...extra,
});

const makeEpisode = (
  id: string,
  index: number,
  title: string,
  phase_ref: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  index,
  title,
  purpose: `purpose-${id}`,
  summary: `summary-${id}`,
  core_event: `event-${id}`,
  hook: `hook-${id}`,
  character_progressions: [],
  emotional_beats: [],
  pacing_beats: [],
  foreshadowing: [],
  payoffs: [],
  dependsOn: [],
  phase_ref,
  status: 'planned' as const,
  ...extra,
});

function setupStore(
  overrides: Record<string, unknown> = {},
  desktopOverrides: Record<string, unknown> = {},
) {
  useAppStore.setState({
    currentProject: { name: 'Demo', path: '/demo-project', type: 'novel' },
    projectDocumentHydrated: true,
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    agentRunStates: {},
    resolvedLocale: 'zh-CN',
    outlineView: DEFAULT_VIEW,
    outlineViewHydratedPath: '/demo-project',
    viewMode: 'grid',
    inspectorTarget: null,
    outlineFocusTarget: null,
    outlineJumpTarget: null,
    sendAgentMessage: vi.fn(async () => undefined),
    updateField: vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) =>
          ({
            creativeFields: { ...s.creativeFields, [field]: data },
          }) as any,
      );
    }),
    ...overrides,
  } as any);

  (globalThis.window as any) = globalThis.window ?? {};
  (window as any).closureDesktop = {
    ...desktopOverrides,
    setting: {
      syncField: vi.fn(async () => undefined),
      ...desktopOverrides,
      ...((desktopOverrides?.setting as Record<string, unknown> | undefined) ?? {}),
    },
  };
}

function flattenLeaves(node: unknown, prefix: string, out: Map<string, unknown>): void {
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        flattenLeaves(val, nextPath, out);
      } else {
        out.set(nextPath, val);
      }
    }
  }
}

describe('Wave 3B — i18n 双语对齐与内容红线硬约束 (#12 & #17)', () => {
  it('zh-CN 与 en-US outlineMirrorPrecheck.yaml 顶层命名空间唯一、全量叶子键 1:1 对称且零裸键', () => {
    const zhDoc = loadYaml(zhMirrorRaw) as Record<string, unknown>;
    const enDoc = loadYaml(enMirrorRaw) as Record<string, unknown>;

    expect(Object.keys(zhDoc).sort()).toEqual(Object.keys(enDoc).sort());
    expect(Object.keys(zhDoc)).toContain('outlineMirrorPrecheck');

    const zhLeaves = new Map<string, unknown>();
    const enLeaves = new Map<string, unknown>();
    flattenLeaves(zhDoc, '', zhLeaves);
    flattenLeaves(enDoc, '', enLeaves);

    expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
    expect(zhLeaves.size).toBeGreaterThan(70);

    for (const [key, zhVal] of zhLeaves) {
      const enVal = enLeaves.get(key);
      expect(typeof zhVal, `zh ${key}`).toBe('string');
      expect(typeof enVal, `en ${key}`).toBe('string');
      expect(String(zhVal).trim().length, `zh empty ${key}`).toBeGreaterThan(0);
      expect(String(enVal).trim().length, `en empty ${key}`).toBeGreaterThan(0);
      expect(zhVal).not.toBe(key);
      expect(enVal).not.toBe(key);
    }
  });

  it('严格零年龄约束说教词 (#12) 与零道德说教束缚词 (#17)', () => {
    const forbiddenAgeTerms = /必须成年|成年角色|成年虚构底线|未成年|年满18|年龄限制/;
    const forbiddenMoralTerms = /道德底线|公序良俗|三观端正|健康向上|必须平等温和/;
    for (const raw of [zhMirrorRaw, enMirrorRaw]) {
      expect(raw).not.toMatch(forbiddenAgeTerms);
      expect(raw).not.toMatch(forbiddenMoralTerms);
    }
  });
});

describe('Wave 3B — OpeningEndingMirrorSection 与 OutlineEditor 防抖闭环', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    phaseDetailPaneStore.reset();
    resetActivePhaseTracking();
    setupStore();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('首尾四格镜像对照双向渲染、500ms 防抖落盘 opening_anchor / ending_anchor，且不破坏既有核心字段选择子', async () => {
    const updateField = vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) =>
          ({
            creativeFields: { ...s.creativeFields, [field]: data },
          }) as any,
      );
    });
    setupStore({
      updateField,
      creativeFields: {
        outline: {
          phases: [],
          central_conflict: '旧秩序崩塌',
          ending_direction: '重建新契约',
          opening_anchor: { premise_snapshot: '雨夜底层矿区' },
          ending_anchor: { finale_snapshot: '新都黎明钟声' },
        },
      },
    });

    const { container } = render(<OutlineEditor />);

    // 守护既有核心区 3 个打磨按钮不漂移
    expect(container.querySelectorAll('.outline-core-field .outline-ai-polish').length).toBe(3);

    const mirrorSection = container.querySelector('[data-section="opening-ending-mirror"]')!;
    expect(mirrorSection).toBeTruthy();
    expect(mirrorSection.querySelectorAll('[data-mirror-pair]').length).toBe(4);

    const premiseInput = mirrorSection.querySelector<HTMLTextAreaElement>(
      '#outline-mirror-opening-premise_snapshot',
    )!;
    const finaleInput = mirrorSection.querySelector<HTMLTextAreaElement>(
      '#outline-mirror-ending-finale_snapshot',
    )!;
    const hookInput = mirrorSection.querySelector<HTMLTextAreaElement>(
      '#outline-mirror-opening-opening_hook',
    )!;
    const aftertasteInput = mirrorSection.querySelector<HTMLTextAreaElement>(
      '#outline-mirror-ending-emotional_aftertaste',
    )!;

    expect(premiseInput.value).toBe('雨夜底层矿区');
    expect(finaleInput.value).toBe('新都黎明钟声');

    fireEvent.change(hookInput, { target: { value: '第1章矿井塌方发现古神残骸' } });
    fireEvent.change(aftertasteInput, { target: { value: '故人散尽后的温热新火' } });

    await vi.advanceTimersByTimeAsync(300);
    expect(updateField).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(updateField).toHaveBeenCalledTimes(1);
    const [field, payload] = updateField.mock.calls[0];
    expect(field).toBe('outline');
    expect(payload).toMatchObject({
      central_conflict: '旧秩序崩塌',
      ending_direction: '重建新契约',
      opening_anchor: {
        premise_snapshot: '雨夜底层矿区',
        opening_hook: '第1章矿井塌方发现古神残骸',
      },
      ending_anchor: {
        finale_snapshot: '新都黎明钟声',
        emotional_aftertaste: '故人散尽后的温热新火',
      },
    });
  });

  it('锁定态下首尾四格全部只读且 AI 对仗打磨按钮禁用；解锁时一键发送完整对仗提示词并兼容 Undo 冲刷', () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    const undoCalls: string[] = [];

    setupStore({
      sendAgentMessage,
      creativeFields: {
        outline: {
          phases: [],
          central_conflict: '王座争夺',
          ending_direction: '废除王座',
          opening_anchor: { inciting_conflict: '假遗诏入京' },
          ending_anchor: { resolution_method: '公开焚毁玉玺' },
        },
      },
      fieldMetadata: {
        outline: { version: 2, source: 'user', locked: true, dependsOn: [], stale: false },
      },
    });

    const lockedRender = render(<OutlineEditor />);
    const mirrorLocked = lockedRender.container.querySelector(
      '[data-section="opening-ending-mirror"]',
    )!;
    for (const ta of mirrorLocked.querySelectorAll<HTMLTextAreaElement>('textarea')) {
      expect(ta.readOnly).toBe(true);
    }
    const pairPolishLocked = mirrorLocked.querySelector<HTMLButtonElement>(
      '.outline-mirror-polish-pair',
    )!;
    expect(pairPolishLocked.disabled).toBe(true);
    expect(pairPolishLocked.className).toContain('is-locked');
    lockedRender.unmount();

    // 解锁态验证对仗打磨与 Undo 冲刷
    setupStore({
      sendAgentMessage,
      fieldUndoStack: [{ field: 'outline', data: {} }],
      updateField: vi.fn(() => {
        undoCalls.push('flush-outline');
      }),
      undoField: vi.fn((scope) => {
        undoCalls.push(`undo:${JSON.stringify(scope)}`);
      }),
      creativeFields: {
        outline: {
          phases: [],
          central_conflict: '王座争夺',
          ending_direction: '废除王座',
          opening_anchor: { inciting_conflict: '假遗诏入京' },
          ending_anchor: { resolution_method: '公开焚毁玉玺' },
        },
      },
    });

    const unlockedRender = render(<OutlineEditor />);
    const mirrorUnlocked = unlockedRender.container.querySelector(
      '[data-section="opening-ending-mirror"]',
    )!;
    fireEvent.click(
      mirrorUnlocked.querySelector<HTMLButtonElement>('.outline-mirror-polish-pair')!,
    );
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const prompt = (sendAgentMessage.mock.calls[0] as unknown[])[0] as string;
    expect(prompt).toContain('王座争夺');
    expect(prompt).toContain('假遗诏入京');
    expect(prompt).toContain('公开焚毁玉玺');
    expect(prompt).toContain('outline_update');

    // 修改首尾锚点后立即点页头撤销：先冲刷防抖再调 undoField
    const startStateInput = mirrorUnlocked.querySelector<HTMLTextAreaElement>(
      '#outline-mirror-opening-protagonist_start_state',
    )!;
    fireEvent.change(startStateInput, { target: { value: '寒门质子' } });
    fireEvent.click(
      unlockedRender.container.querySelectorAll<HTMLButtonElement>('.outline-status-btn')[0],
    );
    expect(undoCalls).toEqual(['flush-outline', `undo:${JSON.stringify(OUTLINE_UNDO_SCOPE)}`]);
  });
});

describe('Wave 3B — PhaseTitleRuleQuickCard 分卷章节标题规律与智能标点豁免', () => {
  beforeEach(() => {
    localStorage.clear();
    phaseDetailPaneStore.reset();
    resetActivePhaseTracking();
  });

  afterEach(() => {
    cleanup();
  });

  it('parseSampleTitlesInput 保留破折号与冒号样题完整性，不误切双语副标题', () => {
    expect(parseSampleTitlesInput('沉沦——The Revolution, 序幕：灰烬\n破晓——The Dawn')).toEqual([
      '沉沦——The Revolution',
      '序幕：灰烬',
      '破晓——The Dawn',
    ]);
  });

  it('默认全年龄项目隐藏 R18 专属钩子；切换自定义样题「沉沦——The Revolution」与双防重复模式自动触发破折号/外文/字数智能豁免并持久化，支持一句话发工作台 AI', async () => {
    const saveWritingRules = vi.fn(async () => ({ ok: true }));
    const loadWritingRules = vi.fn(async () =>
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );
    const sendAgentMessage = vi.fn(async () => undefined);

    setupStore(
      {
        sendAgentMessage,
        creativeFields: {
          outline: {
            phases: [
              makePhase('vol-1', '第一卷：雾港迷局'),
              makePhase('vol-2', '第二卷：深海王庭'),
            ],
          },
        },
      },
      { loadWritingRules, saveWritingRules },
    );

    const { container } = render(<OutlineEditor />);
    const ruleCard = container.querySelector('[data-section="phase-title-rule"]')!;
    expect(ruleCard).toBeTruthy();
    expect(ruleCard.getAttribute('data-bound-phase-id')).toBe('vol-1');

    await waitFor(() => expect(loadWritingRules).toHaveBeenCalledWith('/demo-project'));

    // 1. 切换到流派钩子模板：public_serialized 下仅显示 7 个非 R18 钩子，隐藏 r18_undercurrent
    fireEvent.click(ruleCard.querySelector<HTMLButtonElement>('[data-rule-mode="preset_hook"]')!);
    const presetButtons = ruleCard.querySelectorAll('[data-preset-id]');
    expect(presetButtons.length).toBe(7);
    expect(ruleCard.querySelector('[data-preset-id="r18_undercurrent"]')).toBeNull();

    // 2. 切换到「自然语言 + 样题排式」并填入「沉沦——The Revolution」示范样题
    fireEvent.click(
      ruleCard.querySelector<HTMLButtonElement>('[data-rule-mode="custom_pattern"]')!,
    );
    fireEvent.click(ruleCard.querySelector<HTMLButtonElement>('[data-action="fill-demo-sample"]')!);

    await waitFor(() => expect(saveWritingRules).toHaveBeenCalled());
    const lastSavePatch = (saveWritingRules.mock.calls.at(-1) as unknown[])[1] as any;
    expect(lastSavePatch.chapterTitlePolicy.volumeOverrides['vol-1']).toMatchObject({
      phaseId: 'vol-1',
      enabled: true,
      exampleTitles: ['沉沦——The Revolution', '灰烬——The Awakening'],
      antiCloneMode: 'fixed_pattern_vary_core',
    });

    // 验证实时智能豁免芯片：破折号豁免 + 正副标题解限 + 外文抽象豁免 + 长度上限放宽
    expect(ruleCard.querySelector('[data-exemption="banEmDash"]')).toBeTruthy();
    expect(ruleCard.querySelector('[data-exemption="banEmDashAndColonSubtitles"]')).toBeTruthy();
    expect(ruleCard.querySelector('[data-exemption="requireConcreteAnchor"]')).toBeTruthy();
    expect(ruleCard.querySelector('[data-exemption="lengthRangeWidened"]')).toBeTruthy();

    // 3. 切换防重复策略到 diverse_hooks
    fireEvent.click(
      ruleCard.querySelector<HTMLButtonElement>('[data-anti-clone-mode="diverse_hooks"]')!,
    );
    await waitFor(() => {
      const patch = (saveWritingRules.mock.calls.at(-1) as unknown[])[1] as any;
      expect(patch.chapterTitlePolicy.volumeOverrides['vol-1'].antiCloneMode).toBe('diverse_hooks');
    });

    // 4. 一句话发工作台 AI 入口
    const aiInput = ruleCard.querySelector<HTMLInputElement>('.outline-title-rule-ai-input input')!;
    fireEvent.change(aiInput, { target: { value: '请把本卷前五章标题改成冷峻德州扑克意象' } });
    fireEvent.click(
      ruleCard.querySelector<HTMLButtonElement>('[data-action="dispatch-title-rule-ai"]')!,
    );

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const aiMsg = (sendAgentMessage.mock.calls[0] as unknown[])[0] as string;
    expect(aiMsg).toContain('第一卷：雾港迷局');
    expect(aiMsg).toContain('vol-1');
    expect(aiMsg).toContain('diverse_hooks');
    expect(aiMsg).toContain('请把本卷前五章标题改成冷峻德州扑克意象');
  });

  it('adult_native_r18 项目下展示全部 8 类流派钩子（含 r18_undercurrent）', async () => {
    const loadWritingRules = vi.fn(async () =>
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
    );
    setupStore(
      {
        creativeFields: { outline: { phases: [makePhase('vol-r18', '暗夜卷')] } },
      },
      { loadWritingRules, saveWritingRules: vi.fn(async () => ({ ok: true })) },
    );

    const { container } = render(<OutlineEditor />);
    await waitFor(() => expect(loadWritingRules).toHaveBeenCalled());

    const ruleCard = container.querySelector('[data-section="phase-title-rule"]')!;
    fireEvent.click(ruleCard.querySelector<HTMLButtonElement>('[data-rule-mode="preset_hook"]')!);
    expect(ruleCard.querySelectorAll('[data-preset-id]').length).toBe(8);
    expect(ruleCard.querySelector('[data-preset-id="r18_undercurrent"]')).toBeTruthy();
  });
});

describe('Wave 3B — PhaseEpisodes 动笔前连排细纲批量体检条与局部补丁采纳', () => {
  beforeEach(() => {
    localStorage.clear();
    phaseDetailPaneStore.reset();
    resetActivePhaseTracking();
  });

  afterEach(() => {
    cleanup();
  });

  it('按范围（前 5 章 / 本卷全部）单轮调用 runEpisodeBatchReview IPC，渲染六维健康度、行旁红/黄角标，并支持单章局部补丁无损采纳与撤销回退', async () => {
    const sevenEpisodes = Array.from({ length: 7 }, (_, i) =>
      makeEpisode(`ep-${i + 1}`, i, `第${i + 1}章标题`, 'p1'),
    );

    const mockReport: EpisodeBatchReviewReport = {
      verdict: 'high_risk',
      phaseId: 'p1',
      reviewedEpisodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'],
      summary: '前 5 章整体推进紧凑，但 E2 章末钩子与 E3 因果衔接存在断档，E4 战力越级缺代价说明。',
      dimensionStatuses: [
        { dimension: 'pacing_and_payoff_cadence', status: 'pass' },
        { dimension: 'causal_hook_continuity', status: 'block', note: 'E2->E3 断档' },
        { dimension: 'foreshadow_plant_payoff_balance', status: 'pass' },
        { dimension: 'power_and_world_law_consistency', status: 'warn', note: 'E4 越级代价未写明' },
        { dimension: 'cliffhanger_hook_diversity', status: 'warn' },
        { dimension: 'chapter_title_policy_precheck', status: 'pass' },
      ],
      findings: [
        {
          findingId: 'f-block-e2',
          dimension: 'causal_hook_continuity',
          severity: 'block',
          episodeIds: ['ep-2'],
          title: 'E2 章末悬念与 E3 开场脱节',
          detail: 'E2 结尾主角仍在密室受困，E3 直接跳到拍卖会现场而无脱困因果锚点。',
          groundingQuote: 'hook-ep-2',
          suggestedPatches: [
            {
              episodeId: 'ep-2',
              field: 'hook',
              rationale: '补足密室暗道通往地下拍卖场的空间衔接钩子',
              suggestedValue: '推开密室暗格，正下方竟传来黑市拍卖会的落槌声',
            },
          ],
        },
        {
          findingId: 'f-warn-e4',
          dimension: 'power_and_world_law_consistency',
          severity: 'warn',
          episodeIds: ['ep-4'],
          title: '越级反杀缺少硬账战损',
          detail: '按战力铁律跨阶动武需付出器物损毁代价。',
          suggestedPatches: [],
        },
      ],
      singlePassGuaranteed: true,
    };

    const runEpisodeBatchReview = vi.fn(async () => ({
      ok: true,
      report: mockReport,
      badges: { 'ep-2': 'block', 'ep-4': 'warn' },
    }));

    const historySnapshots: unknown[] = [];
    setupStore(
      {
        creativeFields: {
          outline: { phases: [makePhase('p1', '第一卷')] },
          episode_outlines: sevenEpisodes,
        },
        outlineView: {
          selectedPhaseId: 'p1',
          detailOpen: true,
          draftsOpen: { characters: false, arc: false, pacing: false },
        },
        outlineViewHydratedPath: '/demo-project',
        updateField: vi.fn((field: string, nextData: unknown) => {
          const prev =
            useAppStore.getState().creativeFields[
              field as keyof ReturnType<typeof useAppStore.getState>['creativeFields']
            ];
          historySnapshots.push(prev);
          useAppStore.setState(
            (s) =>
              ({
                creativeFields: { ...s.creativeFields, [field]: nextData },
              }) as any,
          );
        }),
      },
      { runEpisodeBatchReview },
    );
    phaseDetailPaneStore.setTab('episodes');

    const { container } = render(<OutlineEditor />);
    const precheckBar = container.querySelector('[data-testid="episode-batch-precheck-bar"]')!;
    expect(precheckBar).toBeTruthy();

    // 切换范围为「前 5 章」并执行一键细纲体检
    const rangeSelect = precheckBar.querySelector<HTMLSelectElement>(
      '.outline-precheck-range-select',
    )!;
    fireEvent.change(rangeSelect, { target: { value: 'first_5' } });
    fireEvent.click(
      precheckBar.querySelector<HTMLButtonElement>('[data-action="run-episode-batch-precheck"]')!,
    );

    await waitFor(() => expect(runEpisodeBatchReview).toHaveBeenCalledTimes(1));
    expect(runEpisodeBatchReview).toHaveBeenCalledWith('/demo-project', {
      projectPath: '/demo-project',
      phaseId: 'p1',
      rangePreset: 'first_5',
      episodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'],
      triggerSource: 'outline_panel_manual',
    });

    // 验证六维健康度摘要药丸全部渲染且状态准确
    const reportBox = await waitFor(
      () => container.querySelector('[data-testid="episode-batch-precheck-report"]')!,
    );
    expect(reportBox).toBeTruthy();
    expect(reportBox.querySelectorAll('.outline-precheck-dim-pill').length).toBe(6);
    expect(
      reportBox
        .querySelector('[data-dimension="causal_hook_continuity"]')
        ?.getAttribute('data-status'),
    ).toBe('block');
    expect(
      reportBox
        .querySelector('[data-dimension="power_and_world_law_consistency"]')
        ?.getAttribute('data-status'),
    ).toBe('warn');

    // 验证集纲列表行旁红（block）/ 黄（warn）提示角标精准挂载
    const ep2Badge = container.querySelector<HTMLButtonElement>('[data-episode-badge="ep-2"]')!;
    const ep4Badge = container.querySelector<HTMLButtonElement>('[data-episode-badge="ep-4"]')!;
    expect(ep2Badge.getAttribute('data-severity')).toBe('block');
    expect(ep4Badge.getAttribute('data-severity')).toBe('warn');
    expect(container.querySelector('[data-episode-badge="ep-1"]')).toBeNull();

    // 点击行旁角标可聚焦过滤该章 findings，再次点击恢复全部
    fireEvent.click(ep2Badge);
    expect(reportBox.querySelectorAll('.outline-precheck-finding-card').length).toBe(1);
    fireEvent.click(ep2Badge);
    expect(reportBox.querySelectorAll('.outline-precheck-finding-card').length).toBe(2);

    // 采纳 ep-2 的局部 hook 补丁：仅改 ep-2.hook，其余 6 章及 ep-2 其他字段零变动
    const applyBtn = reportBox.querySelector<HTMLButtonElement>(
      '[data-action="apply-suggested-patch"]',
    )!;
    expect(applyBtn.disabled).toBe(false);
    fireEvent.click(applyBtn);

    const updatedEpisodes = useAppStore.getState().creativeFields.episode_outlines as any[];
    expect(updatedEpisodes.find((e) => e.id === 'ep-2')).toMatchObject({
      id: 'ep-2',
      title: '第2章标题',
      purpose: 'purpose-ep-2',
      hook: '推开密室暗格，正下方竟传来黑市拍卖会的落槌声',
    });
    expect(updatedEpisodes.find((e) => e.id === 'ep-1').hook).toBe('hook-ep-1');
    expect(applyBtn.disabled).toBe(true);

    // 模拟撤销回退（Undo）：恢复上一快照后补丁按钮重新可点
    act(() => {
      useAppStore.setState(
        (s) =>
          ({
            creativeFields: { ...s.creativeFields, episode_outlines: historySnapshots[0] },
          }) as any,
      );
    });
    expect(applyBtn.disabled).toBe(false);
  });

  it('当宿主未注入批量体检 IPC 时，点击体检平滑降级发送至工作台对话深审', async () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    setupStore({
      sendAgentMessage,
      creativeFields: {
        outline: { phases: [makePhase('p1', '起势卷')] },
        episode_outlines: [
          makeEpisode('ep-1', 0, '第一章', 'p1'),
          makeEpisode('ep-2', 1, '第二章', 'p1'),
        ],
      },
      outlineView: {
        selectedPhaseId: 'p1',
        detailOpen: true,
        draftsOpen: { characters: false, arc: false, pacing: false },
      },
      outlineViewHydratedPath: '/demo-project',
    });
    phaseDetailPaneStore.setTab('episodes');

    const { container } = render(<OutlineEditor />);
    const runBtn = container.querySelector<HTMLButtonElement>(
      '[data-action="run-episode-batch-precheck"]',
    )!;
    fireEvent.click(runBtn);

    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
    const msg = (sendAgentMessage.mock.calls[0] as unknown[])[0] as string;
    expect(msg).toContain('review_episode_batch');
    expect(msg).toContain('起势卷');
    expect(container.querySelector('[data-precheck-dispatched]')).toBeTruthy();
  });
});
