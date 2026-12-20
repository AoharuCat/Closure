import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLIMAX_BUILD_MODE_VOCAB,
  FUNCTIONAL_CHARACTER_ROLE_VOCAB,
  OBSTACLE_CATEGORY_VOCAB,
  PAYOFF_SETTLEMENT_DIMENSIONS,
  SOLUTION_SOURCE_VOCAB,
  TWIST_MECHANISM_VOCAB,
  type PreWriteReadinessIpcResult,
} from '@closure/shared-contracts';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { resetActivePhaseTracking } from '../src/features/editor/outlinePanelModel';
import { EpisodeTacticalPane } from '../src/features/outline/EpisodeTacticalPane';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import { unmountPreWriteReadinessPortal } from '../src/features/outline/PreWriteReadinessModal';
import { usePreWriteReadinessStore } from '../src/features/outline/preWriteReadinessStore';
import { useAppStore } from '../src/shared/store/appStore';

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

const TEST_HERE = dirname(fileURLToPath(import.meta.url));
const outlineCssRaw = readFileSync(
  resolve(TEST_HERE, '../src/shared/styles/editor/outline.css'),
  'utf8',
);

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
  purpose: `看点-${id}`,
  summary: '',
  core_event: '',
  hook: '',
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

function setupSandboxStore(
  overrides: Record<string, unknown> = {},
  desktopOverrides: Record<string, unknown> = {},
) {
  const project = { projectId: 'proj-v3', name: 'PlotV3', path: '/v3-project', type: 'novel' };
  // 先落定项目路径触发完 runProjectResets，再写入本测试夹具
  useAppStore.setState({ currentProject: project } as any);
  useAppStore.setState({
    currentProject: project,
    projectDocumentHydrated: true,
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    novelChapters: [],
    agentRunStates: {},
    resolvedLocale: 'zh-CN',
    activePage: 'outline',
    outlineView: {
      selectedPhaseId: null,
      detailOpen: false,
      draftsOpen: { characters: false, arc: false, pacing: false },
      viewMode: 'sandbox',
    },
    outlineViewHydratedPath: '/v3-project',
    viewMode: 'sandbox',
    inspectorTarget: null,
    outlineFocusTarget: null,
    outlineJumpTarget: null,
    setActivePage: vi.fn((page: string) => {
      useAppStore.setState({ activePage: page } as any);
    }),
    setFocusIssueTargets: vi.fn(),
    setStructureChapterFocus: vi.fn(),
    focusWorldMap: vi.fn(),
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
      ...(desktopOverrides.syncField ? { syncField: desktopOverrides.syncField } : {}),
      ...((desktopOverrides?.setting as Record<string, unknown> | undefined) ?? {}),
    },
    chapter: {
      ...(desktopOverrides.checkPreWriteReadiness
        ? { checkPreWriteReadiness: desktopOverrides.checkPreWriteReadiness }
        : {}),
      ...((desktopOverrides?.chapter as Record<string, unknown> | undefined) ?? {}),
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  resetActivePhaseTracking();
  phaseDetailPaneStore.reset();
  usePreWriteReadinessStore.getState().reset();
});

afterEach(() => {
  cleanup();
  unmountPreWriteReadinessPortal();
  usePreWriteReadinessStore.getState().reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Wave 8A Batch 8A.3 — Outline 大纲页五级分形中观沙盘与三层渐进披露', () => {
  it('默认直入当前卷中观沙盘（右侧 DetailPane 默认收起），支持 1 键切换全书分卷鸟瞰并切回', () => {
    setupSandboxStore({
      creativeFields: {
        outline: {
          phases: [
            { id: 'p1', title: '第一卷 青牛镇', estimated_chapters: 30 },
            { id: 'p2', title: '第二卷 沧澜宗', estimated_chapters: 45 },
          ],
        },
      },
    });

    const { container } = render(<OutlineEditor />);
    const page = container.querySelector('.outline-page')!;
    expect(page.getAttribute('data-view-mode')).toBe('sandbox');
    expect(screen.getByTestId('outline-sandbox-view')).toBeTruthy();
    expect(screen.getByTestId('outline-phase-strip')).toBeTruthy();
    expect(container.querySelector('#outline-anchor-phase-p1')).toBeTruthy();
    expect(container.querySelector('#outline-anchor-phase-p2')).toBeTruthy();
    // 右侧 DetailPane 默认收起不占屏
    expect(container.querySelector('[data-phase-detail]')).toBeNull();
    expect(container.querySelector('[data-outline-inspector]')).toBeNull();

    // 同屏仅保留页头一处「⊞ 全书分卷鸟瞰」切换入口，无重复按钮
    expect(screen.queryByTestId('sandbox-switch-to-grid-btn')).toBeNull();
    expect(screen.getAllByText(/全书分卷鸟瞰/)).toHaveLength(1);

    // 1 键切到全书分卷鸟瞰
    fireEvent.click(screen.getByTestId('outline-mode-grid-btn'));
    expect(page.getAttribute('data-view-mode')).toBe('grid');
    expect(container.querySelector('.outline-core')).toBeTruthy();
    expect(container.querySelectorAll('.outline-phase').length).toBe(2);

    // 切回沙盘并点击「卷设置」打开卷级 DetailPane
    fireEvent.click(screen.getByTestId('outline-mode-sandbox-btn'));
    expect(page.getAttribute('data-view-mode')).toBe('sandbox');
    fireEvent.click(screen.getByTestId('sandbox-phase-settings-btn'));
    expect(container.querySelector('[data-phase-detail]')?.getAttribute('data-phase-pane-id')).toBe(
      'p1',
    );
  });

  it('「🗺️ 换图与调剂 ▾」默认折叠，展开编辑三前兆/上限/副业并保真根级 story_units 与 V3 键，↗ Atlas 调 focusWorldMap', async () => {
    vi.useFakeTimers();
    const focusWorldMap = vi.fn();
    const rootUnits = [
      { id: 'root-u1', title: '黑市换丹闭环', phase_ref: 'p1', estimated_episodes: 5 },
    ];
    setupSandboxStore({
      focusWorldMap,
      creativeFields: {
        asset_cards: [
          { id: 'org-1', type: 'organization', name: '黑风商会' },
          { id: 'loc-1', type: 'location', name: '青牛镇坊市' },
        ],
        outline: {
          phases: [{ id: 'p1', title: '第一卷 青牛镇', map_location_refs: ['loc-1'] }],
          story_units: rootUnits,
          v3_future_field: 'keep-me-intact',
        },
      },
    });

    render(<OutlineEditor />);
    const bar = screen.getByTestId('phase-map-relief-bar');
    expect(bar.getAttribute('data-expanded')).toBe('false');
    expect(screen.queryByTestId('phase-map-relief-body')).toBeNull();

    // 点击 ↗ Atlas 聚焦本卷舞台
    fireEvent.click(screen.getByTestId('phase-map-relief-atlas-btn'));
    expect(focusWorldMap).toHaveBeenCalledWith(
      '/v3-project',
      expect.objectContaining({
        kind: 'phase-stage',
        phaseId: 'p1',
        locationRefs: ['loc-1'],
      }),
      expect.objectContaining({
        returnOrigin: expect.objectContaining({ page: 'outline', contextId: 'p1' }),
      }),
    );

    // 展开并填写换图三前兆 + 战力上限 + 触发契机 + 副业调剂
    fireEvent.click(screen.getByTestId('phase-map-relief-toggle'));
    expect(screen.getByTestId('phase-map-relief-body')).toBeTruthy();

    fireEvent.change(screen.getByTestId('phase-map-power-ceiling-input'), {
      target: { value: '炼气圆满' },
    });
    fireEvent.change(screen.getByTestId('phase-map-transition-trigger-input'), {
      target: { value: '镇守府被血洗，被迫乘灵舟逃往沧澜宗' },
    });
    fireEvent.change(screen.getByTestId('phase-precursor-next-map-hint'), {
      target: { value: '沧澜宗收徒玉令' },
    });
    fireEvent.change(screen.getByTestId('phase-precursor-exhausted'), {
      target: { value: '镇内灵脉枯竭无可榨取' },
    });
    fireEvent.change(screen.getByTestId('phase-precursor-ready'), {
      target: { value: '筑基丹到手且炼成敛息诀' },
    });
    fireEvent.change(screen.getByTestId('phase-side-profession-relief-input'), {
      target: { value: '坊市炼丹摆摊砍价' },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    const savedOutline = useAppStore.getState().creativeFields.outline as any;
    expect(savedOutline.phases[0]).toMatchObject({
      map_power_ceiling: '炼气圆满',
      map_transition_trigger: '镇守府被血洗，被迫乘灵舟逃往沧澜宗',
      map_change_precursors: {
        next_map_hint: '沧澜宗收徒玉令',
        current_map_exhausted: '镇内灵脉枯竭无可榨取',
        protagonist_ready: '筑基丹到手且炼成敛息诀',
      },
      side_profession_relief: '坊市炼丹摆摊砍价',
    });
    // 根级 story_units 与 V3 扩展键完整保留
    expect(savedOutline.story_units).toEqual(rootUnits);
    expect(savedOutline.v3_future_field).toBe('keep-me-intact');
  });

  it('开篇前三章具名人物超 5 人预算时展示温和不阻断建议胶囊，可手动收起且绝不拦截写作', () => {
    const chars = ['林渊', '苏晚', '赵虎', '钱管事', '孙长老', '周捕头', '吴掌柜'].map(
      (name, i) => ({
        id: `c-${i}`,
        type: 'character',
        name,
        importance: i === 0 ? 'protagonist' : i >= 4 ? 'minor' : 'supporting',
      }),
    );

    setupSandboxStore({
      creativeFields: {
        asset_cards: chars,
        outline: {
          phases: [{ id: 'p1', title: '第一卷 青牛镇' }],
        },
        episode_outlines: [
          makeEpisode('ep1', 0, '雨夜矿井', 'p1', {
            character_progressions: [
              { characterId: 'c-0', change: '潜入矿道' },
              { characterId: 'c-1', change: '传递暗信' },
              { characterId: 'c-2', change: '设伏逼债' },
              { characterId: 'c-3', change: '扣留账册' },
            ],
          }),
          makeEpisode('ep2', 1, '坊市风波', 'p1', {
            character_progressions: [
              { characterId: 'c-4', change: '巡查坊市' },
              { characterId: 'c-5', change: '盘问客栈' },
            ],
          }),
          makeEpisode('ep3', 2, '黑市截胡', 'p1', {
            character_progressions: [{ characterId: 'c-6', change: '抬价竞拍' }],
          }),
        ],
      },
    });

    render(<OutlineEditor />);
    const advisory = screen.getByTestId('golden-opening-cast-advisory');
    expect(advisory.textContent).toContain('7');
    expect(advisory.textContent).toContain('5');
    // 绝不阻断：章纲直写输入仍可正常输入
    const titleInput = screen.getByTestId('sandbox-ep-title-ep1') as HTMLInputElement;
    expect(titleInput.readOnly).toBe(false);
    // 可收起建议胶囊
    fireEvent.click(screen.getByTestId('golden-opening-cast-dismiss'));
    expect(screen.queryByTestId('golden-opening-cast-advisory')).toBeNull();
  });

  it('StoryUnit 泳道合并根级+卷级单元、兼容旧六步键、呈现 4 拍格与 Tier 1 静默信号，且 [↗ 结构泳道] 零场次永不禁用', () => {
    const setStructureChapterFocus = vi.fn();
    const setActivePage = vi.fn();
    setupSandboxStore({
      setStructureChapterFocus,
      setActivePage,
      creativeFields: {
        outline: {
          phases: [
            {
              id: 'p1',
              title: '第一卷 青牛镇',
              story_units: [
                {
                  id: 'u-phase',
                  phase_ref: 'p1',
                  title: '黑市夺丹',
                  estimated_episodes: 4,
                  // 旧 UI 六步键名无损读取
                  six_steps: {
                    setup_desire: '丹药断供，急需换到筑基残方',
                    initial_attempt: '夜入黑市找丹药',
                    escalate_crisis: '执法堂封锁黑市',
                    gain_means: '借暗道反嫁祸宿敌',
                    twist_climax: '掀翻幕后黑手',
                    harvest_hook: '缴获内门秘境残图',
                  },
                  supplies_prerequisite_for: ['u-root'],
                  anti_deflation_renewal: {
                    renewal_type: 'escalate_goal',
                    next_desire_seed: '冲入内门秘境',
                  },
                  freeform_override: true,
                  intentional_variance_reason: '刻意反套路前置大反转',
                },
              ],
            },
          ],
          // 根级 story_units：有阻碍缺解法
          story_units: [
            {
              id: 'u-root',
              phase_ref: 'p1',
              title: '宗门暗试',
              six_steps: {
                obstacle: '测灵碑被长老动了手脚',
              },
            },
          ],
        },
        episode_outlines: [
          makeEpisode('ep1', 0, '夜探黑市', 'p1', { unit_ref: 'u-phase', unit_phase: 'setup' }),
          makeEpisode('ep2', 1, '暗道反杀', 'p1', {
            story_unit_id: 'u-phase',
            unit_phase: 'escalation',
          }), // legacy -> build
          makeEpisode('ep3', 2, '测灵风波', 'p1', { unit_ref: 'u-root', unit_phase: 'climax' }),
        ],
        scene_graph: { nodes: [], lines: [] }, // 零场次！
      },
    });

    const { container } = render(<OutlineEditor />);

    expect(container.querySelector('[data-sandbox-unit-id="u-phase"]')).toBeTruthy();
    expect(container.querySelector('[data-sandbox-unit-id="u-root"]')).toBeTruthy();

    // 4 拍微进度格覆盖：setup、legacy escalation->escalate
    const beatGrid = screen.getByTestId('unit-beat-grid-u-phase');
    expect(beatGrid.querySelector('[data-beat="setup"]')?.getAttribute('data-covered')).toBe(
      'true',
    );
    expect(beatGrid.querySelector('[data-beat="escalate"]')?.getAttribute('data-covered')).toBe(
      'true',
    );
    expect(beatGrid.querySelector('[data-beat="climax"]')?.getAttribute('data-covered')).toBe(
      'false',
    );
    expect(beatGrid.querySelector('[data-beat="harvest"]')?.getAttribute('data-covered')).toBe(
      'false',
    );

    // Tier 1 静默信号默认收纳在「战术诊断」折叠区，紧急缺解法红点留在单元头
    expect(screen.queryByTestId('unit-tactical-panel-u-phase')).toBeNull();
    expect(screen.queryByTestId('unit-signal-supply-u-phase')).toBeNull();
    expect(screen.getByTestId('unit-signal-missing-dot-u-root')).toBeTruthy();
    expect(screen.queryByTestId('unit-tactical-panel-u-root')).toBeNull();

    // 1 次点击展开「战术诊断」后完整呈现全部信号胶囊
    fireEvent.click(screen.getByTestId('unit-tactical-toggle-u-phase'));
    expect(screen.getByTestId('unit-signal-supply-u-phase').textContent).toContain('宗门暗试');
    expect(screen.getByTestId('unit-signal-paired-u-phase')).toBeTruthy();
    expect(screen.getByTestId('unit-signal-renewal-u-phase')).toBeTruthy();
    expect(screen.getByTestId('unit-signal-override-u-phase')).toBeTruthy();
    fireEvent.click(screen.getByTestId('unit-tactical-toggle-u-root'));
    expect(screen.getByTestId('unit-signal-missing-solution-u-root')).toBeTruthy();

    // 零场次下 [↗ 结构泳道] 仍可点并派发 setStructureChapterFocus + setActivePage('structure')
    const laneBtn = screen.getByTestId('unit-jump-structure-u-phase') as HTMLButtonElement;
    expect(laneBtn.disabled).toBe(false);
    fireEvent.click(laneBtn);
    expect(setStructureChapterFocus).toHaveBeenCalledWith(
      expect.objectContaining({
        phaseId: 'p1',
        unitId: 'u-phase',
        chapterFrom: 0,
        chapterTo: 1,
        label: '黑市夺丹',
      }),
    );
    expect(setActivePage).toHaveBeenCalledWith('structure');

    // 折叠泳道隐藏行，再展开恢复
    fireEvent.click(screen.getByTestId('sandbox-unit-collapse-u-phase'));
    expect(screen.queryByTestId('sandbox-ep-title-ep1')).toBeNull();
    fireEvent.click(screen.getByTestId('sandbox-unit-collapse-u-phase'));
    expect(screen.getByTestId('sandbox-ep-title-ep1')).toBeTruthy();
  });

  it('Tier 0 单行直写流：零内联表单墙、拍点循环、Enter 新建、零场次 [↗ 结构]、收栏时 [写正文] 触发就绪阀门、未归组打包成新单元', async () => {
    const setStructureChapterFocus = vi.fn();
    const setActivePage = vi.fn();
    const blockedValve: PreWriteReadinessIpcResult = {
      passed: false,
      nextAction: 'REMEDIATE_BY_LEADER',
      checks: [],
      failedChecks: [
        {
          checkId: 'plot.chapter_brief_goal',
          domain: 'plot_hierarchy',
          passed: false,
          summaryZh: '缺少章末钩子',
          remediationTrack: 'auto_remediable_by_leader',
          suggestedTools: ['episode_outlines_update'],
        },
      ],
      autoRemediableChecks: [
        {
          checkId: 'plot.chapter_brief_goal',
          domain: 'plot_hierarchy',
          passed: false,
          summaryZh: '缺少章末钩子',
          remediationTrack: 'auto_remediable_by_leader',
          suggestedTools: ['episode_outlines_update'],
        },
      ],
      authorInputChecks: [],
      summaryZh: '1 项未就绪',
    };
    const checkPreWriteReadiness = vi.fn(async () => blockedValve);

    setupSandboxStore(
      {
        setStructureChapterFocus,
        setActivePage,
        creativeFields: {
          outline: {
            phases: [
              {
                id: 'p1',
                title: '第一卷 青牛镇',
                story_units: [{ id: 'u1', phase_ref: 'p1', title: '矿井试炼' }],
              },
            ],
          },
          episode_outlines: [
            makeEpisode('ep1', 0, '初入矿洞', 'p1', { unit_ref: 'u1' }),
            makeEpisode('ep-free-1', 1, '散落过渡章', 'p1'),
          ],
          scene_graph: { nodes: [], lines: [] },
        },
      },
      { checkPreWriteReadiness },
    );

    const { container } = render(<OutlineEditor />);
    // Tier 0 严禁默认在列表行内展开重型表单墙
    expect(container.querySelector('.outline-ep-form')).toBeNull();

    // 点击拍点循环：none -> setup -> escalate -> climax
    const beatBtn = screen.getByTestId('sandbox-ep-beat-ep1');
    expect(beatBtn.getAttribute('data-unit-phase')).toBe('none');
    fireEvent.click(beatBtn);
    expect((useAppStore.getState().creativeFields.episode_outlines as any[])[0].unit_phase).toBe(
      'setup',
    );
    fireEvent.click(screen.getByTestId('sandbox-ep-beat-ep1'));
    expect((useAppStore.getState().creativeFields.episode_outlines as any[])[0].unit_phase).toBe(
      'escalate',
    );

    // 无边框直改标题并按 Enter 顺畅新建同单元下一章
    const titleInput = screen.getByTestId('sandbox-ep-title-ep1');
    fireEvent.change(titleInput, { target: { value: '矿井暗战' } });
    fireEvent.keyDown(titleInput, { key: 'Enter' });
    const epsAfterEnter = useAppStore.getState().creativeFields.episode_outlines as any[];
    expect(epsAfterEnter).toHaveLength(3);
    expect(epsAfterEnter.find((e) => e.id === 'ep1').title).toBe('矿井暗战');
    const createdEp = epsAfterEnter.find((e) => e.id !== 'ep1' && e.id !== 'ep-free-1')!;
    expect(createdEp.unit_ref).toBe('u1');

    // 零场次下 [↗ 结构] 永远可点
    fireEvent.click(screen.getByTestId('sandbox-ep-structure-ep1'));
    expect(setStructureChapterFocus).toHaveBeenCalledWith(
      expect.objectContaining({
        phaseId: 'p1',
        unitId: 'u1',
        chapterFrom: 0,
        chapterTo: 0,
        episodeId: 'ep1',
      }),
    );
    expect(setActivePage).toHaveBeenCalledWith('structure');

    // 右侧 DetailPane 收起时点击 [写正文]，仍能弹出 PreWriteReadinessModal 写前就绪阀门
    await act(async () => {
      fireEvent.click(screen.getByTestId('sandbox-ep-write-ep1'));
    });
    expect(checkPreWriteReadiness).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('prewrite-readiness-valve-modal')).toBeTruthy();
    act(() => {
      usePreWriteReadinessStore.getState().reset();
    });

    // 未归组章打包成新单元 Dialog
    fireEvent.click(screen.getByTestId('sandbox-pack-unassigned-btn'));
    expect(await screen.findByTestId('sandbox-pack-unit-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('pack-unit-title-input'), {
      target: { value: '酒馆暗线单元' },
    });
    fireEvent.click(screen.getByTestId('pack-unit-confirm-btn'));

    await waitFor(() => {
      const updatedFree = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
        (e) => e.id === 'ep-free-1',
      );
      expect(typeof updatedFree.unit_ref).toBe('string');
      expect(updatedFree.unit_ref).not.toBe('u1');
    });
  });

  it('右侧单层 DetailPane：StoryUnitInspectorPane 六步对偶锁 + 8 类点将提示 + 破格，切换至 EpisodeTacticalPane 高潮/信息差/爽点精选与期待锚双轨解耦', async () => {
    vi.useFakeTimers();
    setupSandboxStore({
      creativeFields: {
        asset_cards: [{ id: 'char-a', type: 'character', name: '沈清河' }],
        promise_registry: {
          version: 1,
          updatedBy: 'user',
          promises: [
            {
              id: 'pr-1',
              title: '寒玉残片之秘',
              summary: '指向古修洞府',
              status: 'open',
              category: 'mystery',
            },
          ],
          beats: [],
          arrangements: [],
          occurrences: [],
        },
        outline: {
          phases: [
            {
              id: 'p1',
              title: '第一卷 青牛镇',
              story_units: [
                {
                  id: 'u1',
                  phase_ref: 'p1',
                  title: '宗门大比打脸',
                  plot_mode: '博弈谋略',
                  functional_cast: [
                    { characterId: 'char-a', name: '沈清河', functionalRole: '主角' },
                  ],
                  six_steps: {
                    opening_situation: '被内门弟子当众退婚羞辱',
                  },
                },
                {
                  id: 'u2',
                  phase_ref: 'p1',
                  title: '秘境夺宝',
                },
              ],
            },
          ],
        },
        episode_outlines: [
          makeEpisode('ep1', 0, '演武场立威', 'p1', {
            unit_ref: 'u1',
            unit_phase: 'climax',
            foreshadowing: ['暗藏玉佩微热'],
          }),
        ],
      },
    });

    const { container } = render(<OutlineEditor />);

    // 1. 打开 StoryUnitInspectorPane（单层 DetailPane）
    fireEvent.click(screen.getByTestId('unit-open-six-steps-u1'));
    expect(container.querySelector('[data-outline-inspector="storyUnit"]')).toBeTruthy();
    expect(container.querySelector('[data-phase-detail]')).toBeNull();

    // P1 回归锁：六步序号严格按 incident(①) -> desire(②) -> obstacle(③) -> solution(④) -> climax_twist(⑤) -> harvest_hook(⑥) 升序排列
    const sixStepsSection = container.querySelector('[data-section="unit-six-steps"]')!;
    const incidentInput = screen.getByTestId('unit-inspector-step-incident');
    const desireInput = screen.getByTestId('unit-inspector-step-desire');
    const incidentLabel =
      sixStepsSection.querySelector(`label[for="${incidentInput.id}"]`)?.textContent ?? '';
    const desireLabel =
      sixStepsSection.querySelector(`label[for="${desireInput.id}"]`)?.textContent ?? '';
    expect(incidentLabel).toContain('①');
    expect(desireLabel).toContain('②');
    expect(
      incidentInput.compareDocumentPosition(desireInput) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // 无损读取旧六步键
    expect((screen.getByTestId('unit-inspector-step-incident') as HTMLTextAreaElement).value).toBe(
      '被内门弟子当众退婚羞辱',
    );
    // 编辑阻碍与解法 + 词表对偶锁
    fireEvent.change(screen.getByTestId('unit-inspector-obstacle-category'), {
      target: { value: OBSTACLE_CATEGORY_VOCAB[0].value },
    });
    fireEvent.change(screen.getByTestId('unit-inspector-step-obstacle'), {
      target: { value: '对手买通裁判压境' },
    });
    fireEvent.change(screen.getByTestId('unit-inspector-solution-source'), {
      target: { value: SOLUTION_SOURCE_VOCAB[0].value },
    });
    fireEvent.change(screen.getByTestId('unit-inspector-step-solution'), {
      target: { value: '当众亮出长老令牌反杀' },
    });

    // 8 类功能角色缺围观/缺伪装者温和提示（已开始点将但缺背景/围观，且 plot_mode=博弈谋略 缺伪装人物）
    expect(screen.getByTestId('cast-hint-missing-bystander')).toBeTruthy();
    expect(screen.getByTestId('cast-hint-missing-masquerader')).toBeTruthy();

    // 添加「背景人物（围观）」角色后，缺围观提示消失
    const bystanderRole = FUNCTIONAL_CHARACTER_ROLE_VOCAB.find(
      (r) => r.value.includes('背景人物') || r.value.includes('围观'),
    )!.value;
    fireEvent.change(screen.getByTestId('unit-inspector-cast-role-select'), {
      target: { value: bystanderRole },
    });
    fireEvent.change(screen.getByTestId('unit-inspector-cast-name-input'), {
      target: { value: '外门弟子甲' },
    });
    fireEvent.click(screen.getByTestId('unit-inspector-cast-add-btn'));
    expect(screen.queryByTestId('cast-hint-missing-bystander')).toBeNull();

    // 供能目标 + 续命钩 + 刻意破格
    fireEvent.click(
      screen
        .getByTestId('unit-inspector-supplies-group')
        .querySelector('[data-supply-target="u2"]')!,
    );
    fireEvent.change(screen.getByTestId('unit-inspector-renewal-type'), {
      target: { value: 'unlock_higher_map' },
    });
    fireEvent.change(screen.getByTestId('unit-inspector-next-desire-seed'), {
      target: { value: '开启内门秘境' },
    });
    const unitFreeformSwitch = screen.getByTestId('unit-inspector-freeform-switch');
    fireEvent.click(unitFreeformSwitch.querySelector('input') ?? unitFreeformSwitch);
    fireEvent.change(screen.getByTestId('unit-inspector-variance-reason'), {
      target: { value: '刻意慢热铺垫' },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    const savedUnit = (useAppStore.getState().creativeFields.outline as any).phases[0]
      .story_units[0];
    // 落盘使用标准 6 键且无旧键重复污染
    expect(savedUnit.six_steps).toEqual({
      incident: '被内门弟子当众退婚羞辱',
      obstacle: '对手买通裁判压境',
      solution: '当众亮出长老令牌反杀',
    });
    expect(savedUnit.anti_block_lock).toMatchObject({
      obstacle_category: OBSTACLE_CATEGORY_VOCAB[0].value,
      solution_source: SOLUTION_SOURCE_VOCAB[0].value,
    });
    expect(savedUnit.supplies_prerequisite_for).toEqual(['u2']);
    expect(savedUnit.anti_deflation_renewal).toMatchObject({
      renewal_type: 'unlock_higher_map',
      next_desire_seed: '开启内门秘境',
    });
    expect(savedUnit.freeform_override).toBe(true);
    expect(savedUnit.intentional_variance_reason).toBe('刻意慢热铺垫');

    // 2. 切换至单章战术卡 EpisodeTacticalPane（同一单层位置替换）
    fireEvent.click(screen.getByTestId('sandbox-ep-tactical-ep1'));
    expect(container.querySelector('[data-outline-inspector="episode"]')).toBeTruthy();
    expect(container.querySelector('[data-outline-inspector="storyUnit"]')).toBeNull();

    // 卖点节拍 + 高潮筹码卡 + 9 类转折
    const sellingSwitch = screen.getByTestId('ep-inspector-selling-point-switch');
    fireEvent.click(sellingSwitch.querySelector('input') ?? sellingSwitch);
    fireEvent.change(screen.getByTestId('ep-inspector-build-mode'), {
      target: { value: CLIMAX_BUILD_MODE_VOCAB[0].value },
    });
    fireEvent.change(screen.getByTestId('ep-inspector-at-stake'), {
      target: { value: '十年修为与家族名声' },
    });
    fireEvent.change(screen.getByTestId('ep-inspector-target-reward'), {
      target: { value: '筑基灵液与首席名额' },
    });
    fireEvent.change(screen.getByTestId('ep-inspector-twist-select'), {
      target: { value: TWIST_MECHANISM_VOCAB[0].value },
    });

    // 6 类信息差（含 读✓ 主✓ 敌✗ 图例）
    const infoGapGrid = screen.getByTestId('ep-inspector-infogap-grid');
    expect(infoGapGrid.querySelectorAll('[data-infogap-mode]').length).toBe(6);
    expect(infoGapGrid.textContent).toContain('读✓ 主✓ 敌✗');
    fireEvent.click(infoGapGrid.querySelector('[data-infogap-mode="protagonist_advantage"]')!);
    expect(useAppStore.getState().creativeFields.info_release_map).toBeTruthy();

    // 四重爽点精选 1–2 维：点选 3 维触发温和提示但不阻断
    const payoffChips = screen.getByTestId('ep-inspector-payoff-chips');
    for (let i = 0; i < 3; i++) {
      fireEvent.click(
        payoffChips.querySelector(`[data-payoff-dim="${PAYOFF_SETTLEMENT_DIMENSIONS[i].key}"]`)!,
      );
    }
    expect(screen.getByTestId('ep-inspector-payoff-over2-hint')).toBeTruthy();

    // 期待锚挂接 vs 自由文本伏笔严格双轨解耦
    fireEvent.click(
      screen
        .getByTestId('ep-inspector-anchor-chips')
        .querySelector('[data-anchor-tag="人前显圣钩"]')!,
    );
    fireEvent.click(
      screen.getByTestId('ep-inspector-promise-links').querySelector('[data-promise-ref="pr-1"]')!,
    );
    // 添加自由文本伏笔
    fireEvent.change(screen.getByTestId('ep-inspector-foreshadow-input'), {
      target: { value: '长老袖口露出魔宗刺青' },
    });
    fireEvent.click(screen.getByTestId('ep-inspector-foreshadow-add-btn'));
    // 即使在自由文本伏笔框误输入分类枚举词，也绝不污染 ep.foreshadowing，自动分流至 expectation_anchor_refs
    fireEvent.change(screen.getByTestId('ep-inspector-foreshadow-input'), {
      target: { value: '未知悬疑钩' },
    });
    fireEvent.click(screen.getByTestId('ep-inspector-foreshadow-add-btn'));

    const updatedEp = (useAppStore.getState().creativeFields.episode_outlines as any[])[0];
    expect(updatedEp.selling_point_beat).toBe(true);
    expect(updatedEp.climax_stakes_card).toMatchObject({
      build_mode: CLIMAX_BUILD_MODE_VOCAB[0].value,
      protagonist_at_stake: '十年修为与家族名声',
      target_reward: '筑基灵液与首席名额',
    });
    expect(updatedEp.conflict_chain?.twist_type).toBe(TWIST_MECHANISM_VOCAB[0].value);
    expect(updatedEp.expectation_anchor_refs).toEqual(['人前显圣钩', 'promise:pr-1', '未知悬疑钩']);
    expect(updatedEp.foreshadowing).toEqual(['暗藏玉佩微热', '长老袖口露出魔宗刺青']);
    expect(updatedEp.foreshadowing).not.toContain('人前显圣钩');
    expect(updatedEp.foreshadowing).not.toContain('未知悬疑钩');
  });

  it('双向跳转消费 outlineJumpTarget：从全书鸟瞰态跳至第二卷某章/单元，自动切回沙盘、选卷、展开、开检视器、滚动脉冲并清空 target', async () => {
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(() => undefined);

    setupSandboxStore({
      outlineView: {
        selectedPhaseId: 'p1',
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      viewMode: 'grid',
      creativeFields: {
        outline: {
          phases: [
            { id: 'p1', title: '第一卷 青牛镇' },
            {
              id: 'p2',
              title: '第二卷 沧澜宗',
              story_units: [{ id: 'u-p2', phase_ref: 'p2', title: '内门试剑' }],
            },
          ],
        },
        episode_outlines: [
          makeEpisode('ep-p2-1', 10, '剑台惊雷', 'p2', { unit_ref: 'u-p2', unit_phase: 'climax' }),
        ],
      },
      // 模拟结构页仅传 episodeId（未带 phaseId）的跨页跳转
      outlineJumpTarget: { section: 'episode', episodeId: 'ep-p2-1', episodeIndex: 10 },
    });

    const { container } = render(<OutlineEditor />);

    await waitFor(() => {
      expect(useAppStore.getState().outlineJumpTarget).toBeNull();
    });
    expect(container.querySelector('.outline-page')?.getAttribute('data-view-mode')).toBe(
      'sandbox',
    );
    expect(useAppStore.getState().outlineView.selectedPhaseId).toBe('p2');
    expect(
      container
        .querySelector('[data-outline-inspector="episode"]')
        ?.getAttribute('data-episode-pane-id'),
    ).toBe('ep-p2-1');
    expect(scrollSpy).toHaveBeenCalled();

    // 折叠 u-p2 后再通过 outlineJumpTarget 跳转 storyUnit：应自动展开并打开单元检视器
    fireEvent.click(screen.getByTestId('sandbox-unit-collapse-u-p2'));
    expect(screen.queryByTestId('sandbox-ep-title-ep-p2-1')).toBeNull();

    act(() => {
      useAppStore.getState().setOutlineJumpTarget({ section: 'storyUnit', unitId: 'u-p2' });
    });

    await waitFor(() => {
      expect(useAppStore.getState().outlineJumpTarget).toBeNull();
    });
    expect(screen.getByTestId('sandbox-ep-title-ep-p2-1')).toBeTruthy();
    expect(
      container
        .querySelector('[data-outline-inspector="storyUnit"]')
        ?.getAttribute('data-story-unit-pane-id'),
    ).toBe('u-p2');
  });

  it('P1 回归锁：EpisodeTacticalPane 合并读取 climax_stakes_card.payoff_settlement 与 episode.payoffs，仅填 settlement 亦高亮展开且可编辑/取消同步', () => {
    setupSandboxStore({
      creativeFields: {
        outline: {
          phases: [{ id: 'p1', title: '第一卷 青牛镇' }],
        },
        episode_outlines: [
          makeEpisode('ep-payoff-only', 0, '丹成轰动', 'p1', {
            // 故意让 episode.payoffs 为空，仅在 climax_stakes_card.payoff_settlement 中填两维
            payoffs: [],
            climax_stakes_card: {
              payoff_settlement: {
                direct_gain: '夺得筑基灵丹与宗门首席',
                layered_reactions: '外门长老失声惊呼，宿敌面如死灰',
              },
            },
          }),
        ],
      },
    });

    render(<OutlineEditor />);
    fireEvent.click(screen.getByTestId('sandbox-ep-tactical-ep-payoff-only'));

    const payoffChips = screen.getByTestId('ep-inspector-payoff-chips');
    const directChip = payoffChips.querySelector('[data-payoff-dim="direct_gain"]')!;
    const reactionChip = payoffChips.querySelector('[data-payoff-dim="layered_reactions"]')!;
    const otherDimKey = PAYOFF_SETTLEMENT_DIMENSIONS.find(
      (d) => d.key !== 'direct_gain' && d.key !== 'layered_reactions',
    )!.key;
    const otherChip = payoffChips.querySelector(`[data-payoff-dim="${otherDimKey}"]`)!;

    // 仅落在 payoff_settlement 的两维必须亮起并展开对应详情输入框
    expect(directChip.getAttribute('aria-pressed')).toBe('true');
    expect(directChip.className).toContain('is-active');
    expect(reactionChip.getAttribute('aria-pressed')).toBe('true');
    expect(otherChip.getAttribute('aria-pressed')).toBe('false');

    const directInput = screen.getByTestId(
      'ep-inspector-payoff-detail-direct_gain',
    ) as HTMLInputElement;
    const reactionInput = screen.getByTestId(
      'ep-inspector-payoff-detail-layered_reactions',
    ) as HTMLInputElement;
    expect(directInput.value).toBe('夺得筑基灵丹与宗门首席');
    expect(reactionInput.value).toBe('外门长老失声惊呼，宿敌面如死灰');

    // 编辑详情后同步回写 episode.payoffs 与 climax_stakes_card.payoff_settlement
    fireEvent.change(directInput, { target: { value: '夺得极品筑基丹并晋升内门' } });
    let ep = (useAppStore.getState().creativeFields.episode_outlines as any[])[0];
    expect(ep.climax_stakes_card.payoff_settlement.direct_gain).toBe('夺得极品筑基丹并晋升内门');
    expect(ep.payoffs).toContain(
      PAYOFF_SETTLEMENT_DIMENSIONS.find((d) => d.key === 'direct_gain')!.value,
    );

    // 点击已亮起的 layered_reactions 胶囊将其关闭，两端均同步清除
    fireEvent.click(reactionChip);
    ep = (useAppStore.getState().creativeFields.episode_outlines as any[])[0];
    expect(ep.climax_stakes_card?.payoff_settlement?.layered_reactions).toBeUndefined();
    expect(screen.queryByTestId('ep-inspector-payoff-detail-layered_reactions')).toBeNull();
  });

  it('Major #3A 回归锁：EpisodeTacticalPane 逐项清空高潮筹码卡字段（build_mode/compression_episodes/protagonist_at_stake/target_reward）显式传 undefined 键，绝不弹回旧值，全空时清理整卡', () => {
    const buildModeVal = CLIMAX_BUILD_MODE_VOCAB[0].value;
    const ep0 = makeEpisode('ep0', 0, '铺垫受辱', 'p1');
    const ep1 = makeEpisode('ep1', 1, '高潮反杀', 'p1', {
      climax_stakes_card: {
        build_mode: buildModeVal,
        protagonist_at_stake: '家族传承与十年修为',
        target_reward: '筑基灵液与首席名额',
        compression_episodes: ['ep0'],
      },
    });

    setupSandboxStore({
      creativeFields: {
        outline: {
          phases: [{ id: 'p1', title: '第一卷 青牛镇' }],
        },
        episode_outlines: [ep0, ep1],
      },
    });

    const { unmount } = render(<OutlineEditor />);
    fireEvent.click(screen.getByTestId('sandbox-ep-tactical-ep1'));

    const buildModeSelect = screen.getByTestId('ep-inspector-build-mode') as HTMLSelectElement;
    const atStakeInput = screen.getByTestId('ep-inspector-at-stake') as HTMLInputElement;
    const targetRewardInput = screen.getByTestId('ep-inspector-target-reward') as HTMLInputElement;
    const compressionBtn = screen
      .getByTestId('ep-inspector-compression-chips')
      .querySelector('button') as HTMLButtonElement;

    expect(buildModeSelect.value).toBe(buildModeVal);
    expect(atStakeInput.value).toBe('家族传承与十年修为');
    expect(targetRewardInput.value).toBe('筑基灵液与首席名额');
    expect(compressionBtn.getAttribute('aria-pressed')).toBe('true');

    // 1. 清空 build_mode：其余 3 项保留，build_mode 不弹回旧值
    fireEvent.change(buildModeSelect, { target: { value: '' } });
    let saved = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep1',
    );
    expect(saved.climax_stakes_card?.build_mode).toBeUndefined();
    expect(saved.climax_stakes_card?.protagonist_at_stake).toBe('家族传承与十年修为');
    expect(saved.climax_stakes_card?.target_reward).toBe('筑基灵液与首席名额');
    expect(saved.climax_stakes_card?.compression_episodes).toEqual(['ep0']);
    expect((screen.getByTestId('ep-inspector-build-mode') as HTMLSelectElement).value).toBe('');

    // 2. 取消最后一枚 compression_episodes：其余 2 项保留，compression_episodes 不弹回
    fireEvent.click(
      screen
        .getByTestId('ep-inspector-compression-chips')
        .querySelector('button') as HTMLButtonElement,
    );
    saved = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep1',
    );
    expect(saved.climax_stakes_card?.compression_episodes).toBeUndefined();
    expect(saved.climax_stakes_card?.protagonist_at_stake).toBe('家族传承与十年修为');
    expect(saved.climax_stakes_card?.target_reward).toBe('筑基灵液与首席名额');
    expect(
      screen
        .getByTestId('ep-inspector-compression-chips')
        .querySelector('button')!
        .getAttribute('aria-pressed'),
    ).toBe('false');

    // 3. 清空 protagonist_at_stake：仅剩 target_reward 保留
    fireEvent.change(screen.getByTestId('ep-inspector-at-stake'), { target: { value: '' } });
    saved = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep1',
    );
    expect(saved.climax_stakes_card?.protagonist_at_stake).toBeUndefined();
    expect(saved.climax_stakes_card?.target_reward).toBe('筑基灵液与首席名额');
    expect((screen.getByTestId('ep-inspector-at-stake') as HTMLInputElement).value).toBe('');

    // 4. 清空最后一项 target_reward：整卡全空，清除 climax_stakes_card
    fireEvent.change(screen.getByTestId('ep-inspector-target-reward'), { target: { value: '' } });
    saved = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep1',
    );
    expect(saved.climax_stakes_card).toBeUndefined();
    expect((screen.getByTestId('ep-inspector-target-reward') as HTMLInputElement).value).toBe('');

    unmount();

    // 5. 契约负载直检：单项清空必须显式带 { [key]: undefined } 自有键以触发 applyEpisodeActions 删键语义；全空传 null
    const onUpdateEpisode = vi.fn();
    const { rerender } = render(
      <EpisodeTacticalPane
        episode={ep1 as any}
        phaseEpisodes={[ep0 as any, ep1 as any]}
        phaseUnits={[]}
        sceneGraph={null}
        open={true}
        locked={false}
        aiDisabled={false}
        onExited={vi.fn()}
        onClose={vi.fn()}
        onUpdateEpisode={onUpdateEpisode}
        onRemoveEpisode={vi.fn()}
        onDiscussEpisode={vi.fn()}
        onJumpStructureEpisode={vi.fn()}
        t={(k) => k}
      />,
    );

    fireEvent.change(screen.getByTestId('ep-inspector-build-mode'), { target: { value: '' } });
    const buildPatch = onUpdateEpisode.mock.calls[0]?.[1]?.climax_stakes_card;
    expect(buildPatch).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(buildPatch, 'build_mode')).toBe(true);
    expect(buildPatch.build_mode).toBeUndefined();
    expect(buildPatch.protagonist_at_stake).toBe('家族传承与十年修为');

    fireEvent.click(
      screen
        .getByTestId('ep-inspector-compression-chips')
        .querySelector('button') as HTMLButtonElement,
    );
    const compPatch = onUpdateEpisode.mock.calls[1]?.[1]?.climax_stakes_card;
    expect(compPatch).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(compPatch, 'compression_episodes')).toBe(true);
    expect(compPatch.compression_episodes).toBeUndefined();

    // 仅剩一项时清空 -> 整体传 null
    const soleFieldEp = makeEpisode('ep1', 1, '高潮反杀', 'p1', {
      climax_stakes_card: { target_reward: '筑基灵液与首席名额' },
    });
    rerender(
      <EpisodeTacticalPane
        episode={soleFieldEp as any}
        phaseEpisodes={[ep0 as any, soleFieldEp as any]}
        phaseUnits={[]}
        sceneGraph={null}
        open={true}
        locked={false}
        aiDisabled={false}
        onExited={vi.fn()}
        onClose={vi.fn()}
        onUpdateEpisode={onUpdateEpisode}
        onRemoveEpisode={vi.fn()}
        onDiscussEpisode={vi.fn()}
        onJumpStructureEpisode={vi.fn()}
        t={(k) => k}
      />,
    );
    fireEvent.change(screen.getByTestId('ep-inspector-target-reward'), { target: { value: '' } });
    expect(onUpdateEpisode.mock.calls[2]?.[1]).toEqual({ climax_stakes_card: null });
  });

  it('Major #3B 回归锁：旧集纲把 11 类期待锚存在 ep.foreshadowing 时，新增或删除任意自由文本伏笔必须同步迁移写入 expectation_anchor_refs（合并去重），绝不静默丢失', () => {
    setupSandboxStore({
      creativeFields: {
        outline: {
          phases: [{ id: 'p1', title: '第一卷 青牛镇' }],
        },
        episode_outlines: [
          makeEpisode('ep-legacy-add', 0, '旧数据新增伏笔', 'p1', {
            // 历史数据：期待锚在 foreshadowing，尚未写入 expectation_anchor_refs
            foreshadowing: ['被迫压力钩', '人前显圣钩', '暗藏玉佩微热'],
          }),
          makeEpisode('ep-legacy-rm', 1, '旧数据删除伏笔', 'p1', {
            // 历史数据 + 部分已有 expectation_anchor_refs（含重叠项以验证去重）
            expectation_anchor_refs: ['人前显圣钩', 'promise:pr-legacy'],
            foreshadowing: ['被迫压力钩', '人前显圣钩', '袖中残符'],
          }),
        ],
      },
    });

    render(<OutlineEditor />);

    // 场景 1：在旧集纲上新增自由文本伏笔 -> 旧期待锚同步迁移到 expectation_anchor_refs
    fireEvent.click(screen.getByTestId('sandbox-ep-tactical-ep-legacy-add'));
    expect(
      screen
        .getByTestId('ep-inspector-anchor-chips')
        .querySelector('[data-anchor-tag="被迫压力钩"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');

    fireEvent.change(screen.getByTestId('ep-inspector-foreshadow-input'), {
      target: { value: '黑风洞地图残片' },
    });
    fireEvent.click(screen.getByTestId('ep-inspector-foreshadow-add-btn'));

    const epAfterAdd = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep-legacy-add',
    );
    expect(epAfterAdd.foreshadowing).toEqual(['暗藏玉佩微热', '黑风洞地图残片']);
    expect(epAfterAdd.expectation_anchor_refs).toEqual(['被迫压力钩', '人前显圣钩']);
    expect(
      screen
        .getByTestId('ep-inspector-anchor-chips')
        .querySelector('[data-anchor-tag="被迫压力钩"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen
        .getByTestId('ep-inspector-anchor-chips')
        .querySelector('[data-anchor-tag="人前显圣钩"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');

    // 场景 2：在旧集纲上删除自由文本伏笔 -> 旧期待锚与已有 expectation_anchor_refs 合并去重写入
    fireEvent.click(screen.getByTestId('sandbox-ep-tactical-ep-legacy-rm'));
    const removeFreeBtn = screen
      .getByTestId('ep-inspector-free-foreshadow')
      .querySelector('.outline-story-unit-cast-chip__remove') as HTMLButtonElement;
    expect(removeFreeBtn).toBeTruthy();
    fireEvent.click(removeFreeBtn);

    const epAfterRemove = (useAppStore.getState().creativeFields.episode_outlines as any[]).find(
      (e) => e.id === 'ep-legacy-rm',
    );
    expect(epAfterRemove.foreshadowing).toEqual([]);
    expect(epAfterRemove.expectation_anchor_refs).toEqual([
      '人前显圣钩',
      'promise:pr-legacy',
      '被迫压力钩',
    ]);
    expect(
      screen
        .getByTestId('ep-inspector-anchor-chips')
        .querySelector('[data-anchor-tag="被迫压力钩"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('样式设计系统地板：outline.css 字号全部 >= 12px、严格零裸色且截断胶囊与网格顶对齐达标', () => {
    const sub12 = [...outlineCssRaw.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].filter(
      (m) => Number(m[1]) < 12,
    );
    expect(sub12, 'outline.css must not contain font-size < 12px').toEqual([]);
    expect(outlineCssRaw).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(outlineCssRaw).not.toMatch(/\brgba?\s*\(/i);
    // P2 回归锁：胶囊用 inline-block 保证 text-overflow: ellipsis 生效不硬裁半字；换图网格顶对齐
    expect(outlineCssRaw).toMatch(
      /\.outline-signal-pill\s*\{[^}]*display:\s*inline-block;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(outlineCssRaw).toMatch(
      /\.outline-map-relief-bar__pill\s*\{[^}]*display:\s*inline-block;[^}]*text-overflow:\s*ellipsis;/s,
    );
    expect(outlineCssRaw).toMatch(/\.outline-map-relief-grid\s*\{[^}]*align-items:\s*start;/s);
  });
});
