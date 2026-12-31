import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent, act, cleanup } from '@testing-library/react';
import { useAppStore } from '../src/shared/store/appStore';
import {
  useOutlineViewStore,
  type OutlineInspectorTarget,
  type OutlineJumpTarget,
  type OutlineViewMode,
  type OutlineViewState,
} from '../src/shared/store/outlineViewStore';
import { useStructureStore, type StructureState } from '../src/shared/store/structureStore';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import {
  countPhaseScenes,
  episodesForPhase,
  projectEpisodeUpdate,
  projectEpisodeAdd,
  projectEpisodeRemove,
  anchorScenesForTurningPoints,
  latestChangedPhaseId,
  latestChangedEpisodePhase,
  recordActivePhase,
  getRecordedActivePhase,
  resetActivePhaseTracking,
  scenesByLineForPhase,
  episodeStatusCounts,
  turningPointIndexesForPhase,
  OUTLINE_UNDO_SCOPE,
} from '../src/features/editor/outlinePanelModel';
import { isOutlineBlankTarget } from '../src/features/outline/PhaseDetailPane';
import {
  buildExpectationAnchorPatch,
  resolveEpisodeExpectationAnchors,
} from '../src/features/outline/PhaseEpisodes';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';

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

/** 大纲页（W11c：阶段概览 + 右侧停靠详情栏）组件与模型层覆盖。Fluent Menu 驱动路径见 outlineMoveAlternatives.test.tsx。 */

const makePhase = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  title,
  ...extra,
});

const makeEpisode = (
  id: string,
  index: number,
  title: string,
  phase_ref?: string,
  status = 'planned',
) => ({
  id,
  index,
  title,
  purpose: `purpose-${id}`,
  character_progressions: [],
  emotional_beats: [],
  pacing_beats: [],
  foreshadowing: [],
  payoffs: [],
  dependsOn: [],
  status,
  ...(phase_ref ? { phase_ref } : {}),
});

const DEFAULT_VIEW = {
  selectedPhaseId: null,
  detailOpen: false,
  draftsOpen: { characters: false, arc: false, pacing: false },
  viewMode: 'grid' as const,
};

function setupStore(overrides: Record<string, unknown> = {}) {
  const {
    outlineView,
    outlineViewHydratedPath,
    viewMode,
    inspectorTarget,
    outlineJumpTarget,
    setFocusIssueTargets,
    setStructureChapterFocus,
    ...appOverrides
  } = overrides;
  useAppStore.setState({
    currentProject: { name: 'Demo', path: '/demo', type: 'novel' },
    projectDocumentHydrated: true,
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    agentRunStates: {},
    resolvedLocale: 'en-US',
    outlineFocusTarget: null,
    sendAgentMessage: vi.fn(async () => undefined),
    updateField: vi.fn(),
    ...appOverrides,
  } as any);
  useOutlineViewStore.setState({
    outlineView: (outlineView as OutlineViewState | undefined) ?? DEFAULT_VIEW,
    outlineViewHydratedPath:
      outlineViewHydratedPath !== undefined ? (outlineViewHydratedPath as string | null) : '/demo',
    viewMode: (viewMode as OutlineViewMode | undefined) ?? 'grid',
    inspectorTarget: (inspectorTarget as OutlineInspectorTarget | undefined) ?? null,
    outlineJumpTarget: (outlineJumpTarget as OutlineJumpTarget | undefined) ?? null,
  });
  useStructureStore.setState({
    ...(setFocusIssueTargets
      ? { setFocusIssueTargets: setFocusIssueTargets as StructureState['setFocusIssueTargets'] }
      : {}),
    ...(setStructureChapterFocus
      ? {
          setStructureChapterFocus:
            setStructureChapterFocus as StructureState['setStructureChapterFocus'],
        }
      : {}),
  });
  (globalThis.window as any) = globalThis.window ?? {};
  (window as any).closureDesktop = { setting: { syncField: vi.fn(async () => undefined) } };
}

const rOutline = (overrides?: Record<string, unknown>) => {
  if (overrides) setupStore(overrides);
  return render(<OutlineEditor />).container;
};
const pane = (root: ParentNode = document) =>
  root.querySelector('[data-phase-detail]') as HTMLElement | null;
const card = (root: ParentNode, id: string) =>
  root.querySelector(`[data-phase-id="${id}"]`) as HTMLElement;

function clickTab(root: ParentNode, tab: 'summary' | 'episodes' | 'links') {
  const el = root.querySelector(`[role="tab"][data-tab="${tab}"]`) as HTMLElement;
  expect(el, `tab ${tab}`).not.toBeNull();
  fireEvent.click(el);
}

function openPhase(root: ParentNode, id: string, tab?: 'summary' | 'episodes' | 'links') {
  fireEvent.click(card(root, id));
  expect(pane(root), 'pane opens on card click').not.toBeNull();
  if (tab) clickTab(root, tab);
}

describe('outlinePanelModel pure helpers', () => {
  it('countPhaseScenes：按 line.phase_ref 计数 + 多线场景去重 + 无命中 0', () => {
    const graph = {
      nodes: [
        { id: 'S-1', lineTags: ['L1'] },
        { id: 'S-2', lineTags: ['L1', 'L-other'] }, // 多线场景只数一次
        { id: 'S-3', lineTags: ['Lx'] },
      ],
      lines: [
        { id: 'L1', phase_ref: 'p1' },
        { id: 'L-other', phase_ref: 'p1' },
        { id: 'Lx', phase_ref: 'p2' },
      ],
    };
    expect(countPhaseScenes(graph, 'p1')).toBe(2);
    expect(countPhaseScenes(graph, 'p2')).toBe(1);
    expect(countPhaseScenes(graph, 'p9')).toBe(0);
    expect(countPhaseScenes(undefined, 'p1')).toBe(0);
    expect(countPhaseScenes({ nodes: [] }, 'p1')).toBe(0);
  });

  it('episodesForPhase：phase_ref 过滤 + 按 index 升序；非数组 → []', () => {
    const eps = [
      { id: 'b', index: 3, phase_ref: 'p1' },
      { id: 'a', index: 1, phase_ref: 'p1' },
      { id: 'c', index: 2, phase_ref: 'p2' },
    ];
    expect(episodesForPhase(eps, 'p1').map((e) => e.id)).toEqual(['a', 'b']);
    expect(episodesForPhase(null, 'p1')).toEqual([]);
    expect(episodesForPhase('nope', 'p1')).toEqual([]);
  });

  it('projectEpisodeUpdate：update_episode 浅合并投影 / 未知 id 幂等跳过', () => {
    const current = [
      { id: 'ep1', index: 0, title: 'T1', purpose: 'old', foreshadowing: ['自由伏笔备注'] },
      { id: 'ep2', index: 1, title: 'T2', purpose: 'keep' },
    ];
    const next = projectEpisodeUpdate(current, 'ep1', {
      purpose: 'new',
      hook: 'h',
      expectation_anchor_refs: ['被迫压力钩', 'promise:pr-1'],
    });
    expect(next!.find((e) => e.id === 'ep1')).toMatchObject({
      title: 'T1',
      purpose: 'new',
      hook: 'h',
      foreshadowing: ['自由伏笔备注'],
      expectation_anchor_refs: ['被迫压力钩', 'promise:pr-1'],
    });
    expect(next!.find((e) => e.id === 'ep2')?.purpose).toBe('keep');
    expect(projectEpisodeUpdate(current, 'zz', { purpose: 'x' })).toHaveLength(2);
  });

  it('Wave 8 P0-10a：resolveEpisodeExpectationAnchors / buildExpectationAnchorPatch 独立读写且自然迁移历史伏笔枚举', () => {
    const cleanEp = { foreshadowing: ['暗藏玉佩'], expectation_anchor_refs: undefined };
    expect(resolveEpisodeExpectationAnchors(cleanEp)).toEqual([]);
    const addPatch = buildExpectationAnchorPatch(cleanEp, '人前显圣钩');
    expect(addPatch).toEqual({ expectation_anchor_refs: ['人前显圣钩'] });
    expect('foreshadowing' in addPatch).toBe(false);

    const legacyEp = {
      foreshadowing: ['暗藏玉佩', '人前显圣钩'],
      expectation_anchor_refs: undefined,
    };
    expect(resolveEpisodeExpectationAnchors(legacyEp)).toEqual(['人前显圣钩']);
    const removeLegacyPatch = buildExpectationAnchorPatch(legacyEp, '人前显圣钩');
    expect(removeLegacyPatch).toEqual({
      expectation_anchor_refs: [],
      foreshadowing: ['暗藏玉佩'],
    });
  });

  it('CR-15：null/undefined 容忍 coerce 成 []；真畸形非数组 → null（no-op 信号，不静默清空在库数据）', () => {
    expect(projectEpisodeUpdate(null, 'epX', { purpose: 'first write' })).toEqual([]);
    expect(projectEpisodeAdd(undefined, 'p1', 'New')).toHaveLength(1);
    expect(projectEpisodeUpdate('garbage', 'epX', { purpose: 'x' })).toBeNull();
    expect(projectEpisodeUpdate({ not: 'an array' }, 'epX', { purpose: 'x' })).toBeNull();
    expect(projectEpisodeUpdate(42, 'epX', { purpose: 'x' })).toBeNull();
    expect(projectEpisodeAdd('garbage', 'p1', 'New')).toBeNull();
    expect(projectEpisodeRemove(null, 'epX')).toEqual([]);
    expect(projectEpisodeRemove({ bad: 1 }, 'epX')).toBeNull();
  });

  it('CR-27：projectEpisodeAdd 产 schema 形状的整集（phase_ref 挂卷 / index 全局 max+1 / status planned）；remove 删集', () => {
    const current = [makeEpisode('ep1', 0, 'T1', 'p1'), makeEpisode('ep5', 4, 'T5', 'p2')];
    const next = projectEpisodeAdd(current, 'p1', '新集')!;
    expect(next).toHaveLength(3);
    const added = next.find((e) => e.id !== 'ep1' && e.id !== 'ep5')!;
    expect(added).toMatchObject({ title: '新集', index: 5, phase_ref: 'p1', status: 'planned' });
    expect(added.character_progressions).toEqual([]);
    expect(added.dependsOn).toEqual([]);
    expect(projectEpisodeRemove(current, 'ep1')!.map((e) => e.id)).toEqual(['ep5']);
    expect(projectEpisodeRemove(current, 'zz')).toHaveLength(2);
  });

  it('CR-26：anchorScenesForTurningPoints 确定性配对——同类第 n 个转折点配 storyTime 升序第 n 个同类场景；fork-point 不参与', () => {
    const graph = {
      nodes: [
        { id: 'S-10', role: 'core-anchor', storyTime: 3, lineTags: [] },
        { id: 'S-14', role: 'core-anchor', storyTime: 1, title: '决战', lineTags: [] },
        { id: 'S-2', role: 'secondary-anchor', storyTime: 0, lineTags: [] },
        { id: 'S-9', role: 'normal', storyTime: 2, lineTags: [] },
      ],
    };
    const anchors = anchorScenesForTurningPoints(
      ['core-anchor', 'core-anchor', 'secondary-anchor', 'secondary-anchor', 'fork-point'],
      graph,
    );
    expect(anchors[0]).toMatchObject({ id: 'S-14', title: '决战' });
    expect(anchors[1]).toMatchObject({ id: 'S-10' });
    expect(anchors[2]).toMatchObject({ id: 'S-2' });
    expect(anchors[3]).toBeNull();
    expect(anchors[4]).toBeNull();
    expect(anchorScenesForTurningPoints(['core-anchor'], 'garbage')[0]).toBeNull();
    expect(anchorScenesForTurningPoints(['core-anchor'], { nodes: 'x' })[0]).toBeNull();
  });

  it('CR-29：latestChangedPhaseId / latestChangedEpisodePhase——变更/新增取末个、无差异 null、删除的集回溯 prev 卷', () => {
    const p1 = { id: 'p1', title: 'A' };
    const p2 = { id: 'p2', title: 'B' };
    expect(latestChangedPhaseId([p1, p2], [p1, p2])).toBeNull();
    expect(latestChangedPhaseId([p1, p2], [p1, { id: 'p2', title: 'B2' }])).toBe('p2');
    expect(latestChangedPhaseId([p1, p2], [p1, p2, { id: 'p3', title: 'C' }])).toBe('p3');
    expect(
      latestChangedPhaseId([p1], [p1, { id: 'p2', title: 'X' }, { id: 'p3', title: 'Y' }]),
    ).toBe('p3');
    expect(latestChangedPhaseId('bad', [p1])).toBeNull();

    const e1 = makeEpisode('ep1', 0, 'T1', 'p1');
    const e2 = makeEpisode('ep2', 1, 'T2', 'p3');
    expect(latestChangedEpisodePhase([e1], [e1, e2])).toBe('p3');
    expect(latestChangedEpisodePhase([e1], [{ ...e1, purpose: 'edited' }])).toBe('p1');
    expect(latestChangedEpisodePhase([e1, e2], [e1])).toBe('p3');
    expect(
      latestChangedEpisodePhase([e1], [{ ...e1, purpose: 'x', phase_ref: undefined }]),
    ).toBeNull();
    expect(latestChangedEpisodePhase(null, [e1])).toBeNull();

    recordActivePhase('p9');
    expect(getRecordedActivePhase()).toBe('p9');
    resetActivePhaseTracking();
    expect(getRecordedActivePhase()).toBeNull();
  });

  it('W11c：scenesByLineForPhase——按本阶段的线列场景（storyTime 升序）；坏元素跳过', () => {
    const graph = {
      lines: [
        { id: 'L1', name: 'Main', phase_ref: 'p1' },
        { id: 'L2', phase_ref: 'p1' }, // 无名 → 回退 id
        { id: 'Lx', name: 'Other', phase_ref: 'p2' },
        null,
      ],
      nodes: [
        { id: 'S-2', title: 'Second', storyTime: 5, lineTags: ['L1'] },
        { id: 'S-1', storyTime: 1, lineTags: ['L1', 'L2'] },
        { id: 'S-x', storyTime: 0, lineTags: ['Lx'] },
        'garbage',
      ],
    };
    const lines = scenesByLineForPhase(graph, 'p1');
    expect(lines.map((l) => [l.lineId, l.lineName])).toEqual([
      ['L1', 'Main'],
      ['L2', 'L2'],
    ]);
    expect(lines[0].scenes).toEqual([{ id: 'S-1' }, { id: 'S-2', title: 'Second' }]);
    expect(lines[1].scenes.map((s) => s.id)).toEqual(['S-1']);
    expect(scenesByLineForPhase(undefined, 'p1')).toEqual([]);
    expect(scenesByLineForPhase({ lines: 'x' }, 'p1')).toEqual([]);
  });

  it('W11c：episodeStatusCounts 计各状态；turningPointIndexesForPhase 按锚点场景所在线判相关', () => {
    expect(
      episodeStatusCounts([
        makeEpisode('a', 0, 'A', 'p1', 'planned'),
        makeEpisode('b', 1, 'B', 'p1', 'drafted'),
        makeEpisode('c', 2, 'C', 'p1', 'planned'),
        { ...makeEpisode('d', 3, 'D', 'p1'), status: 'bogus' },
      ] as any),
    ).toEqual({ planned: 2, drafted: 1, revised: 0, locked: 0 });

    const graph = {
      lines: [
        { id: 'L1', phase_ref: 'p1' },
        { id: 'L2', phase_ref: 'p2' },
      ],
      nodes: [
        { id: 'S-a', lineTags: ['L1'] },
        { id: 'S-b', lineTags: ['L2'] },
      ],
    };
    const anchors = [{ id: 'S-a' }, null, { id: 'S-b' }, { id: 'S-gone' }];
    expect(turningPointIndexesForPhase(anchors, graph, 'p1')).toEqual([0]);
    expect(turningPointIndexesForPhase(anchors, graph, 'p2')).toEqual([2]);
    expect(turningPointIndexesForPhase(anchors, graph, 'p9')).toEqual([]);
    expect(turningPointIndexesForPhase(anchors, 'garbage', 'p1')).toEqual([]);
  });

  it('W11c：OUTLINE_UNDO_SCOPE 只含大纲两字段', () => {
    expect([...OUTLINE_UNDO_SCOPE]).toEqual(['outline', 'episode_outlines']);
  });
});

function installOutlineHooks() {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    phaseDetailPaneStore.reset();
    setupStore();
    resetActivePhaseTracking();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });
}

describe('OutlineEditor W11c page shell + field status', () => {
  installOutlineHooks();

  it('页头：标题「Outline」+ 字段状态命令区（version / 来源 / stale / 撤销重做）', () => {
    const container = rOutline({
      creativeFields: { outline: { phases: [] } },
      fieldMetadata: {
        outline: { version: 3, source: 'agent', locked: false, dependsOn: [], stale: true },
      },
      fieldUndoStack: [{ field: 'outline', data: { phases: [] } }],
      fieldRedoStack: [],
    });
    const header = container.querySelector('.outline-page-header')!;
    expect(header.querySelector('h1')?.textContent).toBe('Outline');
    const bar = header.querySelector('.outline-field-toolbar');
    expect(bar).toBeTruthy();
    expect(bar!.textContent).toContain('v3');
    expect(bar!.textContent).toContain('AI saved');
    expect(bar!.querySelector('.outline-stale-badge')).toBeTruthy();
    const [undoBtn, redoBtn] = container.querySelectorAll<HTMLButtonElement>('.outline-status-btn');
    expect(undoBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(true);
    // 滚动口在页面主区（不是窄版心列）
    expect(
      container.querySelector(
        '.outline-page.closure-detail-host > .outline-main > .outline-scroll > .outline-content',
      ),
    ).toBeTruthy();
  });

  it('无 metadata 不显 v/来源，stale=false 无徽章；撤销点击 → undoField(大纲两字段)', () => {
    const undoField = vi.fn();
    const container = rOutline({ undoField, fieldUndoStack: [{ field: 'outline', data: {} }] });
    expect(container.querySelector('.outline-stale-badge')).toBeNull();
    expect(container.querySelector('.outline-status-version')).toBeNull();
    expect(container.querySelector('.outline-status-source')).toBeNull();
    const [undoBtn] = container.querySelectorAll<HTMLButtonElement>('.outline-status-btn');
    expect(undoBtn.disabled).toBe(false);
    fireEvent.click(undoBtn);
    expect(undoField).toHaveBeenCalledTimes(1);
    expect(undoField).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);
  });

  it('撤销只看大纲字段：栈里只有别的页（设定卡）的记录时撤销 / 重做禁用', () => {
    const container = rOutline({
      creativeFields: { outline: { phases: [] } },
      fieldUndoStack: [{ field: 'asset_cards', data: [] }],
      fieldRedoStack: [{ field: 'scene_graph', data: {} }],
    });
    const [undoBtn, redoBtn] = container.querySelectorAll<HTMLButtonElement>('.outline-status-btn');
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);
  });

  it('撤销前先冲刷挂起输入：撤的就是这次编辑，晚到的防抖不会再写回', async () => {
    const calls: string[] = [];
    const container = rOutline({
      creativeFields: { outline: { phases: [], central_conflict: 'old' } },
      fieldUndoStack: [{ field: 'outline', data: {} }],
      updateField: vi.fn((field: string) => calls.push(`update:${field}`)),
      undoField: vi.fn(() => calls.push('undo')),
    });
    const textarea = container.querySelector('.outline-core-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'typed' } });
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('.outline-status-btn')[0]);
    expect(calls).toEqual(['update:outline', 'undo']);
    await vi.advanceTimersByTimeAsync(700);
    expect(calls).toEqual(['update:outline', 'undo']); // 防抖已作废
  });

  it('OE-2.3：故事核心三处「让 AI 打磨」常显，点击 → sendAgentMessage 预填字段名与当前值', () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    const container = rOutline({
      sendAgentMessage,
      creativeFields: { outline: { phases: [], central_conflict: 'the conflict text' } },
    });
    const polishButtons = container.querySelectorAll('.outline-core-field .outline-ai-polish');
    expect(polishButtons.length).toBe(3);
    fireEvent.click(polishButtons[0]);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const msg = (sendAgentMessage as any).mock.calls[0][0] as string;
    expect(msg).toContain('Central Conflict');
    expect(msg).toContain('the conflict text');
    expect(msg).toContain('save it');
  });

  it('锁定 = 全部只读：核心输入只读、打磨禁用（锁因 title）、无添加阶段卡、转折点 / 约束添加禁用、草稿不可编辑、横幅给解锁', async () => {
    const toggleFieldLock = vi.fn();
    const container = rOutline({
      toggleFieldLock,
      creativeFields: {
        outline: {
          phases: [makePhase('p1', 'V1')],
          central_conflict: 'c',
          major_turning_points: [{ type: 'core-anchor', label: 'A' }],
          constraints: ['k'],
        },
      },
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
      },
      outlineView: { ...DEFAULT_VIEW, draftsOpen: { characters: true, arc: false, pacing: false } },
      outlineViewHydratedPath: '/demo',
    });
    for (const btn of container.querySelectorAll<HTMLButtonElement>(
      '.outline-core-field .outline-ai-polish',
    )) {
      expect(btn.disabled).toBe(true);
      expect(btn.className).toContain('is-locked');
      expect(btn.title).toContain('locked');
    }
    for (const el of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      '.outline-core input, .outline-core textarea, .outline-list-input',
    )) {
      expect(el.readOnly, el.className).toBe(true);
    }
    expect(container.querySelector('.outline-phase-add')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('.outline-tp-add')!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('.outline-constraint-add')!.disabled).toBe(
      true,
    );
    expect(container.querySelector('.outline-turning-point .outline-list-drag')).toBeNull();
    expect(card(container, 'p1').getAttribute('draggable')).toBe('false');
    const mockTiptap = await vi.waitFor(() => {
      const el = container.querySelector('[aria-label="Mock Tiptap"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(mockTiptap.getAttribute('data-editable')).toBe('false');
    const banner = container.querySelector('[data-outline-locked]')!;
    expect(banner).toBeTruthy();
    fireEvent.click(banner.querySelector('button')!);
    expect(toggleFieldLock).toHaveBeenCalledWith('outline');
  });

  it('解锁：打磨可用、无 is-locked、无横幅', () => {
    const container = rOutline({
      creativeFields: { outline: { phases: [], central_conflict: 'c' } },
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      },
    });
    const unlocked = container.querySelectorAll<HTMLButtonElement>(
      '.outline-core-field .outline-ai-polish',
    );
    expect(unlocked[0].disabled).toBe(false);
    expect(unlocked[0].className).not.toContain('is-locked');
    expect(container.querySelector('[data-outline-locked]')).toBeNull();
  });
});

describe('OutlineEditor W11c phase cards + detail pane', () => {
  installOutlineHooks();

  const graph = {
    nodes: [
      { id: 'S-1', title: 'Arrival', storyTime: 1, lineTags: ['L1'] },
      { id: 'S-2', storyTime: 2, lineTags: ['L1', 'L-other'] },
      { id: 'S-3', storyTime: 3, lineTags: ['L2'] },
    ],
    lines: [
      { id: 'L1', name: 'Main', phase_ref: 'p1' },
      { id: 'L-other', name: 'Side', phase_ref: 'p1' },
      { id: 'L2', name: 'Late', phase_ref: 'p2' },
    ],
  };
  const twoPhaseFixture = () => ({
    outline: {
      phases: [
        makePhase('p1', 'Volume One', { goal: 'Reach the academy', estimated_chapters: 6 }),
        makePhase('p2', 'Volume Two'),
      ],
    },
    scene_graph: graph,
    episode_outlines: [
      makeEpisode('ep2', 1, 'Second', 'p1', 'drafted'),
      makeEpisode('ep1', 0, 'First', 'p1'),
      makeEpisode('ep3', 2, 'Other volume', 'p2'),
    ],
  });

  it('阶段卡：序号 / 标题 / 目标 / 预估章 · 实际场 / 集纲状态汇总；软选中首卡但不自动开栏', () => {
    const container = rOutline({ creativeFields: twoPhaseFixture() });
    const cards = container.querySelectorAll('.outline-phase');
    expect(cards.length).toBe(2);
    expect(cards[0].id).toBe('outline-anchor-phase-p1');
    expect(cards[0].querySelector('.outline-phase-title')!.textContent).toBe('Volume One');
    expect(cards[0].querySelector('.outline-phase-goal')!.textContent).toBe('Reach the academy');
    expect(cards[1].querySelector('.outline-phase-goal')!.className).toContain('is-empty');
    expect(cards[0].querySelector('.outline-phase-chapters')!.textContent).toBe('~6 chapters');
    // 实际场数：p1 → S-1/S-2 去重 2；p2 → S-3 1
    expect(cards[0].querySelector('.outline-phase-scenes')?.textContent).toContain('2 scenes');
    expect(cards[1].querySelector('.outline-phase-scenes')?.textContent).toContain('1 scenes');
    const summary = cards[0].querySelector('.outline-phase-ep-summary')!;
    expect(summary.textContent).toContain('2 eps');
    expect([...summary.querySelectorAll('[data-status]')].map((s) => s.textContent)).toEqual([
      'Planned 1',
      'Drafted 1',
    ]);
    // 软选中：无持久化选中时首卡有选中描边，但详情栏不开
    expect(cards[0].className).toContain('is-selected');
    expect(cards[1].className).not.toContain('is-selected');
    expect(pane(container)).toBeNull();
    // 无 >3 卷导航（卡片网格取代）
    expect(container.querySelector('.outline-nav')).toBeNull();
  });

  it('点卡片 = 选中 + 打开详情栏（持久化选中）；头部标题 / 身份行；点另一张卡只切换内容（同一 aside）', () => {
    const container = rOutline({ creativeFields: twoPhaseFixture() });
    openPhase(container, 'p2');
    const first = pane(container)!;
    expect(first.getAttribute('data-phase-pane-id')).toBe('p2');
    expect((first.querySelector('.outline-phase-title-input') as HTMLInputElement).value).toBe(
      'Volume Two',
    );
    expect(first.querySelector('[data-meta="identity"]')!.textContent).toBe('Phase 2 · 1 scenes');
    expect(card(container, 'p2').className).toContain('is-selected');
    expect(useOutlineViewStore.getState().outlineView).toMatchObject({
      selectedPhaseId: 'p2',
      detailOpen: true,
    });
    expect(container.querySelector('.outline-page')!.getAttribute('data-detail-open')).toBe('true');

    fireEvent.click(card(container, 'p1'));
    const second = pane(container)!;
    expect(second).toBe(first);
    expect(second.getAttribute('data-phase-pane-id')).toBe('p1');
    expect(second.querySelector('[data-meta="identity"]')!.textContent).toBe(
      'Phase 1 · ~6 chapters · 2 scenes',
    );
  });

  it('关闭：✕ / Esc（输入框里的 Esc 不关）/ 点空白处；关闭只收栏，选中保留', () => {
    const container = rOutline({ creativeFields: twoPhaseFixture() });

    openPhase(container, 'p1');
    fireEvent.click(pane(container)!.querySelector('[data-action="close"]')!);
    expect(pane(container)).toBeNull();
    expect(useOutlineViewStore.getState().outlineView).toMatchObject({
      selectedPhaseId: 'p1',
      detailOpen: false,
    });
    expect(card(container, 'p1').className).toContain('is-selected');

    openPhase(container, 'p1');
    fireEvent.keyDown(pane(container)!.querySelector('.outline-phase-title-input')!, {
      key: 'Escape',
    });
    expect(pane(container)).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(pane(container)).toBeNull();

    openPhase(container, 'p1');
    // 分区标题 / 网格间隙 = 空白；卡片 / 输入 = 非空白
    expect(isOutlineBlankTarget(container.querySelector('.outline-core textarea'))).toBe(false);
    expect(isOutlineBlankTarget(card(container, 'p2'))).toBe(false);
    expect(isOutlineBlankTarget(container.querySelector('.outline-phase-grid'))).toBe(true);
    expect(isOutlineBlankTarget(pane(container))).toBe(false);
    fireEvent.click(container.querySelector('.outline-phases .outline-heading')!);
    expect(pane(container)).toBeNull();
  });

  it('选中阶段持久化：重挂载后详情栏恢复；阶段被删（外部写入）→ 栏自然关闭', () => {
    setupStore({ creativeFields: twoPhaseFixture() });
    const first = render(<OutlineEditor />);
    openPhase(first.container, 'p2');
    first.unmount();

    const second = render(<OutlineEditor />);
    expect(pane(second.container)?.getAttribute('data-phase-pane-id')).toBe('p2');
    act(() => {
      useAppStore.setState({
        creativeFields: {
          ...twoPhaseFixture(),
          outline: { phases: [makePhase('p1', 'Volume One')] },
        },
      } as any);
    });
    expect(pane(second.container)).toBeNull();
  });

  it('概要页：标题 / 目标改动走大纲防抖写入；四个语义字段各带 AI 打磨', async () => {
    const updateField = vi.fn();
    const sendAgentMessage = vi.fn(async () => undefined);
    const container = rOutline({
      updateField,
      sendAgentMessage,
      creativeFields: twoPhaseFixture(),
    });
    openPhase(container, 'p1');
    const p = pane(container)!;
    expect(p.querySelector('[role="tabpanel"]')!.getAttribute('data-tab-panel')).toBe('summary');
    fireEvent.change(p.querySelector('.outline-phase-title-input')!, {
      target: { value: 'Renamed' },
    });
    fireEvent.change(p.querySelector('[data-field="goal"] textarea')!, {
      target: { value: 'New goal' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    // 卡片即时跟随本地态
    expect(card(container, 'p1').querySelector('.outline-phase-title')!.textContent).toBe(
      'Renamed',
    );
    expect(updateField).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(updateField).toHaveBeenCalledTimes(1);
    const [field, next] = (updateField as any).mock.calls[0];
    expect(field).toBe('outline');
    expect(next.phases[0]).toMatchObject({
      id: 'p1',
      title: 'Renamed',
      goal: 'New goal',
      estimated_chapters: 6,
    });

    const polish = p.querySelectorAll('.outline-pane-field .outline-ai-polish');
    expect(polish.length).toBe(4);
    fireEvent.click(polish[0]);
    expect((sendAgentMessage as any).mock.calls[0][0]).toContain('New goal');
  });

  it('标签页记住上次所在页（会话记忆）', () => {
    const container = rOutline({ creativeFields: twoPhaseFixture() });
    openPhase(container, 'p1', 'links');
    fireEvent.click(pane(container)!.querySelector('[data-action="close"]')!);
    openPhase(container, 'p2');
    expect(
      pane(container)!.querySelector('[role="tabpanel"]')!.getAttribute('data-tab-panel'),
    ).toBe('links');
  });

  it('集纲页：列表（phase_ref 过滤 + index 升序 + E 号）+ 编辑 / 收起单一开关；表单防抖投影 → updateField(episode_outlines)', async () => {
    const updateField = vi.fn();
    const container = rOutline({ updateField, creativeFields: twoPhaseFixture() });
    openPhase(container, 'p1', 'episodes');
    const items = container.querySelectorAll('.outline-ep-item');
    expect(items.length).toBe(2);
    expect(items[0].textContent).toContain('E1');
    expect(items[0].textContent).toContain('First');
    expect(items[1].textContent).toContain('E2');
    expect(items[1].textContent).toContain('Second');

    const edit = container.querySelector<HTMLButtonElement>('.outline-ep-edit')!;
    fireEvent.click(edit);
    expect(edit.getAttribute('aria-expanded')).toBe('true');
    const form = container.querySelector('.outline-ep-form')!;
    expect(form).toBeTruthy();
    // 只有一个收起入口（行上的开关）
    expect(form.querySelector('button')).toBeNull();
    const purposeArea = form.querySelector('textarea')!;
    fireEvent.change(purposeArea, { target: { value: 'polished purpose' } });
    await vi.advanceTimersByTimeAsync(300);
    expect(updateField).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(updateField).toHaveBeenCalledTimes(1);
    const [field, next] = (updateField as any).mock.calls[0];
    expect(field).toBe('episode_outlines');
    const arr = next as Array<Record<string, unknown>>;
    expect(arr.find((e) => e.id === 'ep1')).toMatchObject({
      title: 'First',
      purpose: 'polished purpose',
    });
    expect(arr.find((e) => e.id === 'ep3')?.purpose).toBe('purpose-ep3');
    fireEvent.click(edit);
    expect(container.querySelector('.outline-ep-form')).toBeNull();
  });

  it('集纲表单：关闭详情栏时立刻冲刷挂起输入（不等防抖）', () => {
    const updateField = vi.fn();
    const container = rOutline({ updateField, creativeFields: twoPhaseFixture() });
    openPhase(container, 'p1', 'episodes');
    fireEvent.click(container.querySelector('.outline-ep-edit')!);
    fireEvent.change(container.querySelector('.outline-ep-form textarea')!, {
      target: { value: 'flush me' },
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(updateField).toHaveBeenCalledTimes(1);
    expect((updateField as any).mock.calls[0][1].find((e: any) => e.id === 'ep1').purpose).toBe(
      'flush me',
    );
  });

  it('空集纲：空态 +「让 AI 细化本卷集纲」→ sendAgentMessage；添加一集 → add_episode 投影', () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    const updateField = vi.fn();
    const container = rOutline({
      sendAgentMessage,
      updateField,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')] },
        episode_outlines: [makeEpisode('ep1', 3, 'Existing', 'p2')],
      },
    });
    openPhase(container, 'p1', 'episodes');
    expect(container.querySelector('.outline-ep-empty')).toBeTruthy();
    fireEvent.click(container.querySelector('.outline-ep-refine')!);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect((sendAgentMessage as any).mock.calls[0][0]).toContain('Volume One');

    fireEvent.click(container.querySelector('.outline-ep-add')!);
    expect(updateField).toHaveBeenCalledTimes(1);
    const [field, next] = (updateField as any).mock.calls[0];
    expect(field).toBe('episode_outlines');
    const added = (next as Array<Record<string, unknown>>).find((e) => e.id !== 'ep1')!;
    expect(added).toMatchObject({
      title: 'New episode',
      phase_ref: 'p1',
      index: 4,
      status: 'planned',
    });
  });

  it('CR-9：episode_outlines 锁定 → 编辑 / 添加 / AI 细化禁用 + 锁因 title + 横幅', () => {
    const container = rOutline({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'V1')] },
        episode_outlines: [makeEpisode('ep1', 0, 'First', 'p1')],
      },
      fieldMetadata: {
        episode_outlines: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
      },
    });
    openPhase(container, 'p1', 'episodes');
    expect(container.querySelector('.outline-ep-lockbar')).toBeTruthy();
    for (const sel of ['.outline-ep-edit', '.outline-ep-add', '.outline-ep-refine']) {
      const btn = container.querySelector<HTMLButtonElement>(sel)!;
      expect(btn, sel).toBeTruthy();
      expect(btn.disabled, sel).toBe(true);
      expect(btn.title, sel).toContain('locked');
    }
  });

  it('CR-22：集 index 缺失 → E1 兜底而非 ENaN', () => {
    const container = rOutline({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'V1')] },
        episode_outlines: [{ ...makeEpisode('ep1', 0, 'NoIndex', 'p1'), index: undefined }],
      },
    });
    openPhase(container, 'p1', 'episodes');
    const id = container.querySelector('.outline-ep-id')!;
    expect(id.textContent).toBe('E1');
  });

  it('关联页：按叙事线列本阶段场景（点击到结构页定位）+ 本阶段相关转折点；无线时给到结构页入口', () => {
    const setActivePage = vi.fn();
    const setFocusIssueTargets = vi.fn();
    const fixture = twoPhaseFixture();
    const container = rOutline({
      setActivePage,
      setFocusIssueTargets,
      creativeFields: {
        ...fixture,
        outline: {
          ...fixture.outline,
          major_turning_points: [{ type: 'core-anchor', label: 'Gate' }],
        },
        scene_graph: {
          ...fixture.scene_graph,
          nodes: [
            ...fixture.scene_graph.nodes,
            { id: 'S-9', role: 'core-anchor', storyTime: 9, lineTags: ['L1'], title: 'Gate scene' },
          ],
        },
      },
    });
    openPhase(container, 'p1', 'links');
    const p = pane(container)!;
    const lines = p.querySelectorAll('.outline-pane-line');
    expect([...lines].map((l) => l.getAttribute('data-line-id'))).toEqual(['L1', 'L-other']);
    const scenes = [...lines[0].querySelectorAll<HTMLButtonElement>('.outline-pane-scene')].map(
      (b) => b.textContent,
    );
    expect(scenes).toEqual(['Arrival', 'S-2', 'Gate scene']);
    fireEvent.click(lines[0].querySelector('.outline-pane-scene')!);
    expect(setFocusIssueTargets).toHaveBeenCalledWith([{ kind: 'node', id: 'S-1' }]);
    expect(setActivePage).toHaveBeenCalledWith('structure');
    const tps = p.querySelectorAll('.outline-pane-tp');
    expect(tps.length).toBe(1);
    expect(tps[0].textContent).toContain('Gate');
    expect(tps[0].textContent).toContain('Gate scene');

    fireEvent.click(card(container, 'p2'));
    // p2 只有 L2（含 S-3）
    expect(
      [...pane(container)!.querySelectorAll('.outline-pane-line')].map((l) =>
        l.getAttribute('data-line-id'),
      ),
    ).toEqual(['L2']);
    expect(pane(container)!.querySelector('.outline-pane-tp')).toBeNull();
  });

  it('添加阶段：追加「New Phase」并选中 + 打开详情栏', () => {
    const container = rOutline({
      creativeFields: { outline: { phases: [makePhase('p1', 'V1')] } },
    });
    fireEvent.click(container.querySelector('.outline-phase-add')!);
    const cards = container.querySelectorAll('.outline-phase');
    expect(cards.length).toBe(2);
    expect(cards[1].querySelector('.outline-phase-title')!.textContent).toBe('New Phase');
    expect(cards[1].className).toContain('is-selected');
    expect(pane(container)!.getAttribute('data-phase-pane-id')).toBe(
      cards[1].getAttribute('data-phase-id'),
    );
  });

  it('CR-29：活跃卷追踪——外部（agent/undo）改 p2 后重挂载 p2 软选中（不开栏）；无记录回退首卷', () => {
    const base = { phases: [makePhase('p1', 'V1'), makePhase('p2', 'V2'), makePhase('p3', 'V3')] };
    setupStore({ creativeFields: { outline: base } });
    const first = render(<OutlineEditor />);
    expect(card(first.container, 'p1').className).toContain('is-selected');
    act(() =>
      useAppStore.setState({
        creativeFields: {
          outline: {
            phases: [makePhase('p1', 'V1'), makePhase('p2', 'V2 edited'), makePhase('p3', 'V3')],
          },
        },
      }),
    );
    first.unmount();
    const second = render(<OutlineEditor />);
    expect(card(second.container, 'p2').className).toContain('is-selected');
    expect(card(second.container, 'p1').className).not.toContain('is-selected');
    expect(pane(second.container)).toBeNull();
  });

  it('CR-29：episode_outlines 外部变更 → 被改集所在卷成软选中', () => {
    const phases = [makePhase('p1', 'V1'), makePhase('p3', 'V3')];
    const ep1 = makeEpisode('ep1', 0, 'First', 'p1');
    setupStore({ creativeFields: { outline: { phases }, episode_outlines: [ep1] } });
    const first = render(<OutlineEditor />);
    act(() =>
      useAppStore.setState({
        creativeFields: {
          outline: { phases },
          episode_outlines: [ep1, makeEpisode('ep9', 9, 'New', 'p3')],
        },
      }),
    );
    first.unmount();
    const second = render(<OutlineEditor />);
    expect(card(second.container, 'p3').className).toContain('is-selected');
    expect(card(second.container, 'p1').className).not.toContain('is-selected');
  });
});

describe('OutlineEditor W11c sections: turning points / constraints / drafts', () => {
  installOutlineHooks();

  it('CR-26：转折点一级分区（默认展开）——已挂 chip / 未挂 ghost / fork 无关联；chip 切结构页 + 聚焦', () => {
    const setActivePage = vi.fn();
    const setFocusIssueTargets = vi.fn();
    setupStore({
      setActivePage,
      setFocusIssueTargets,
      creativeFields: {
        outline: {
          phases: [],
          major_turning_points: [
            { type: 'core-anchor', label: 'A' },
            { type: 'core-anchor', label: 'B' },
            { type: 'secondary-anchor', label: 'C' },
            { type: 'fork-point', label: 'D' },
          ],
        },
        scene_graph: {
          nodes: [
            { id: 'S-10', role: 'core-anchor', storyTime: 3, lineTags: [] },
            { id: 'S-14', role: 'core-anchor', storyTime: 1, lineTags: [] },
          ],
          lines: [],
        },
      },
    });
    const { container } = render(<OutlineEditor />);
    const section = container.querySelector('#outline-anchor-turning-points')!;
    expect(section.querySelector('h2')!.textContent).toBe('Turning points');
    const rows = section.querySelectorAll('.outline-turning-point');
    expect(rows.length).toBe(4);
    const chips = section.querySelectorAll<HTMLButtonElement>('.outline-tp-anchor-chip');
    expect(chips.length).toBe(2);
    expect(chips[0].textContent).toContain('S-14');
    expect(chips[1].textContent).toContain('S-10');
    const ghost = section.querySelector('.outline-tp-anchor-ghost')!;
    expect(ghost.textContent).toContain('No anchor scene');
    expect(rows[3].querySelector('.outline-tp-anchor-chip, .outline-tp-anchor-ghost')).toBeNull();
    fireEvent.click(chips[0]);
    expect(setActivePage).toHaveBeenCalledWith('structure');
    expect(setFocusIssueTargets).toHaveBeenCalledWith([{ kind: 'node', id: 'S-14' }]);
    setActivePage.mockClear();
    setFocusIssueTargets.mockClear();
    fireEvent.click(ghost.querySelector('.outline-tp-go-timeline')!);
    expect(setActivePage).toHaveBeenCalledWith('structure');
    expect(setFocusIssueTargets).not.toHaveBeenCalled();
    // 每行「⋯」常显
    expect(rows[0].querySelector('.outline-move-btn')).toBeTruthy();
  });

  it('转折点 / 约束：添加空行、编辑走大纲防抖写入；空行删除不确认（经「⋯」见 move 测试）', async () => {
    const updateField = vi.fn();
    const container = rOutline({ updateField, creativeFields: { outline: { phases: [] } } });
    expect(
      container.querySelector('#outline-anchor-turning-points .outline-section-empty'),
    ).toBeTruthy();
    fireEvent.click(container.querySelector('.outline-tp-add')!);
    fireEvent.click(container.querySelector('.outline-constraint-add')!);
    const [tpLabel] = container.querySelectorAll<HTMLInputElement>(
      '.outline-turning-point .outline-list-input',
    );
    fireEvent.change(tpLabel, { target: { value: 'Siege' } });
    fireEvent.change(container.querySelector('.outline-constraint .outline-list-input')!, {
      target: { value: 'No deaths' },
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(updateField).toHaveBeenCalledTimes(1);
    const next = (updateField as any).mock.calls[0][1];
    expect(next.major_turning_points).toEqual([{ type: 'core-anchor', label: 'Siege' }]);
    expect(next.constraints).toEqual(['No deaths']);
  });

  it('草稿：三个折叠块默认收起，展开态按项目持久化；提示文案常显', () => {
    setupStore({ creativeFields: { outline: { phases: [], characters: 'Alice' } } });
    const first = render(<OutlineEditor />);
    const section = first.container.querySelector('#outline-anchor-notes')!;
    expect(section.querySelector('.outline-drafts-hint')!.textContent).toContain(
      'quick draft notes',
    );
    const headers = section.querySelectorAll<HTMLButtonElement>('.outline-toggle-header');
    expect(headers.length).toBe(3);
    expect([...headers].map((h) => h.getAttribute('aria-expanded'))).toEqual([
      'false',
      'false',
      'false',
    ]);
    fireEvent.click(headers[0]);
    expect(section.querySelector<HTMLTextAreaElement>('[aria-label="Mock Tiptap"]')!.value).toBe(
      'Alice',
    );
    expect(useOutlineViewStore.getState().outlineView.draftsOpen.characters).toBe(true);
    first.unmount();

    // 内存态清掉、只靠 storage 水合
    useOutlineViewStore.setState({
      outlineView: DEFAULT_VIEW,
      outlineViewHydratedPath: null,
    });
    const second = render(<OutlineEditor />);
    const headers2 = second.container.querySelectorAll(
      '#outline-anchor-notes .outline-toggle-header',
    );
    expect([...headers2].map((h) => h.getAttribute('aria-expanded'))).toEqual([
      'true',
      'false',
      'false',
    ]);
  });
});
