/**
 * W10a（design §15.3）：结构页右侧场景详情栏 SceneDetailPane——取代可拖动的场景编辑
 * 浮窗（SceneEditPopover.test 迁移）。
 *
 * 覆盖：
 *  - 纯函数：所属章人读格式 / 边类型本地化 / 呈现序 / 选择器转义 / 幕与节拍解析（自旧
 *    浮窗测试迁移）+ 新增身份行 formatSceneIdentity、空白判定 isBlankCanvasTarget、
 *    会话状态（宽度钳位 320–520、记住标签页）。
 *  - 渲染：无选中不渲染；选中渲染 aside[data-scene-detail]；三个标签页与记住上次所在页；
 *    分节 ⓘ 提示（9 处，键盘可聚焦，取代 9 段说明 + 6 个徽标）；表单状态与写入；校验
 *    关闭态「校验未开启」+「开启校验」；Esc / ✕ 关闭；输入框里的 Esc 只取消输入；标题
 *    防抖在切场景 / 关闭时冲刷；选中节点消失自动关闭。
 *  - 经 StructurePage：点卡打开、点另一张卡只切换内容（同一 DOM 节点）；点画布空白关闭，
 *    点工具条 / 区头不关闭；定位三级兜底（来源区 → 打开方 → 全图第一枚）。
 *  - 窄布局覆盖层：scene-detail-pane.css 容器查询源码锁。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run sceneDetailPane`
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as loadYaml } from 'yaml';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sceneGraphSchema,
  type SceneGraph,
  type CommitSceneGraphStructureInput,
  type SourceRef,
} from '@closure/shared-contracts';
import { useSceneDetailDerived } from '../src/features/structure/useSceneDetailDerived';
import {
  SceneDetailPane,
  EDGE_TYPE_LABEL_KEY,
  edgeTypeLabel,
  escapeSelector,
  formatEpisodeMembership,
  formatPresentationOrder,
  formatSceneIdentity,
  isBlankCanvasTarget,
  resolveSceneActs,
  resolveSceneEpisode,
} from '../src/features/structure/SceneDetailPane';
import {
  SCENE_DETAIL_PANE_WIDTH,
  clampSceneDetailPaneWidth,
  getSceneDetailPaneState,
  resetSceneDetailPaneState,
  resizeSceneDetailPaneBy,
  setSceneDetailPaneTab,
  setSceneDetailPaneWidth,
} from '../src/features/structure/sceneDetailPaneState';
import { PENDING_CHAPTER_SENTINEL } from '../src/features/structure/workbenchLayout';
import { StructurePage } from '../src/features/structure/StructurePage';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

// 文件级单 spy（vitest 4 × zustand 快照血缘纪律，见 spec ui/testing）。
const stageSpy = vi.spyOn(useAppStore.getState(), 'stageSceneGraph');
const fixtureSource: SourceRef = {
  work: { namespace: 'project', workId: 'scene-detail', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: '1'.repeat(64),
};
const commitGraph = vi.fn(async (input: CommitSceneGraphStructureInput) => ({
  ok: true,
  status: 'committed',
  source: { ...fixtureSource, revision: '2', contentHash: '2'.repeat(64) },
  graph: sceneGraphSchema.parse(input.next),
}));

beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  stageSpy.mockClear();
  commitGraph.mockClear();
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { setting: { commitSceneGraphStructure: commitGraph } },
  });
  resetSceneDetailPaneState();
});

// ── fixtures ──

function parseGraph(raw: unknown): SceneGraph {
  return sceneGraphSchema.parse(raw);
}

/**
 *   s1 (l_main, t1) ──CAUSAL──▶ s2 (l_main+l_side, t2, ep1, act-2) ──SUSPENSE──▶ s3 (l_side, t3)
 */
function baseGraph(): SceneGraph {
  return parseGraph({
    lines: [
      { id: 'l_main', name: '主线', topology_role: 'converging', is_main_thread: true },
      { id: 'l_side', name: '副线', topology_role: 'side' },
    ],
    nodes: [
      {
        id: 's1',
        lineTags: ['l_main'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 's2',
        lineTags: ['l_main', 'l_side'],
        storyTime: 2,
        storyTimeLabel: '第二天黄昏',
        role: 'core-anchor',
        presentationOrder: { chapter: 1, pos: 0 },
        episodeId: 'ep1',
        actRef: 'act-2',
      },
      {
        id: 's3',
        lineTags: ['l_side'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 1, pos: 1 },
      },
    ],
    edges: [
      { id: 'e1', from: 's1', to: 's2', type: 'CAUSAL' },
      { id: 'e2', from: 's2', to: 's3', type: 'SUSPENSE' },
    ],
  });
}

/** CAUSAL 环 s1→s2→s1 → 两节点均有 causal-cycle 错误。 */
function cyclicGraph(): SceneGraph {
  return parseGraph({
    lines: [{ id: 'l1', name: '主线', topology_role: 'converging', is_main_thread: true }],
    nodes: [
      {
        id: 's1',
        lineTags: ['l1'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
      },
      {
        id: 's2',
        lineTags: ['l1'],
        storyTime: 2,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 1 },
      },
    ],
    edges: [
      { id: 'e1', from: 's1', to: 's2', type: 'CAUSAL' },
      { id: 'e2', from: 's2', to: 's1', type: 'CAUSAL' },
    ],
  });
}

const EPISODES_TWO = [
  { id: 'e0', index: 0, title: 'Ch0' },
  { id: 'e1', index: 1, title: 'Ch1' },
];

function seed(overrides: Record<string, unknown> = {}) {
  // Project switching resets project-owned state synchronously; seed the qualified pair afterwards.
  useAppStore.setState({
    currentProject: { path: 'C:/fixture/scene-detail', name: 'Scene detail', type: 'novel' },
  });
  useAppStore.setState({
    creativeFields: {
      scene_graph: baseGraph(),
      outline: { phases: [{ id: 'p1', title: '起' }] },
      episode_outlines: [
        {
          id: 'ep1',
          index: 0,
          title: 'EP1',
          emotional_beats: ['期待', '震惊'],
          pacing_beats: ['缓'],
        },
      ],
    },
    overlayToggles: {
      validation: true,
      displacement: true,
      visibility: true,
      emotion: false,
      pacing: false,
    },
    selectedNodeId: 's2',
    focusedLineId: null,
    drawerTitleFocus: false,
    resolvedLocale: 'en-US',
    currentProject: { path: 'C:/fixture/scene-detail', name: 'Scene detail', type: 'novel' },
    sceneGraphCommitted: {
      graph:
        (overrides.creativeFields as { scene_graph?: SceneGraph } | undefined)?.scene_graph ??
        baseGraph(),
      source: fixtureSource,
    },
    ...overrides,
  } as any);
}

const pane = (root: ParentNode = document) =>
  root.querySelector('[data-scene-detail]') as HTMLElement | null;

function clickTab(root: ParentNode, tab: 'summary' | 'relations' | 'reference') {
  const el = root.querySelector(`[role="tab"][data-tab="${tab}"]`) as HTMLElement;
  expect(el, `tab ${tab}`).not.toBeNull();
  fireEvent.click(el);
}

/** 捕获 scrollIntoView 的调用者身份（setup.ts 已把实现 stub 为 no-op）。 */
function stubScrollIntoViewCapture() {
  const captured: { current: HTMLElement | null } = { current: null };
  const spy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function mock(
    this: HTMLElement,
  ) {
    captured.current = this;
  });
  return {
    get: () => captured.current,
    restore: () => spy.mockRestore(),
  };
}

// ── 纯函数 ──

describe('formatEpisodeMembership', () => {
  const zhT = (key: string, vars?: Record<string, string | number>) =>
    key === 'sceneDetail.episodeValue'
      ? `第 ${vars?.n} 章 · ${vars?.title}`
      : `第 ${vars?.n} 章（标题未填）`;

  it('composes 「第 N 章 · title」 with N = index+1', () => {
    expect(
      formatEpisodeMembership({ id: 'ep5', index: 4, title: '雪夜行动' } as any, 'ep5', zhT),
    ).toBe('第 5 章 · 雪夜行动');
  });

  it('falls back to the raw id when the lookup misses or the index is malformed', () => {
    expect(formatEpisodeMembership(null, 'ep-missing', zhT)).toBe('ep-missing');
    expect(
      formatEpisodeMembership({ id: 'eX', index: Number.NaN, title: 'x' } as any, 'eX', zhT),
    ).toBe('eX');
    expect(formatEpisodeMembership({ id: 'eN', index: -1, title: 'x' } as any, 'eN', zhT)).toBe(
      'eN',
    );
    expect(formatEpisodeMembership({ id: 'eF', index: 1.5, title: 'x' } as any, 'eF', zhT)).toBe(
      'eF',
    );
  });

  it('untitled (empty / whitespace) episodes use the no-title key', () => {
    expect(formatEpisodeMembership({ id: 'ep7', index: 6, title: '' } as any, 'ep7', zhT)).toBe(
      '第 7 章（标题未填）',
    );
    expect(formatEpisodeMembership({ id: 'ep8', index: 7, title: '   ' } as any, 'ep8', zhT)).toBe(
      '第 8 章（标题未填）',
    );
  });
});

describe('edgeTypeLabel / EDGE_TYPE_LABEL_KEY', () => {
  it('maps every schema edge type to a sceneDetail key and falls back to the literal', () => {
    expect(EDGE_TYPE_LABEL_KEY.CAUSAL).toBe('sceneDetail.edgeTypeCausal');
    expect(EDGE_TYPE_LABEL_KEY.SUSPENSE).toBe('sceneDetail.edgeTypeSuspense');
    expect(edgeTypeLabel('CAUSAL', () => '因果')).toBe('因果');
    expect(edgeTypeLabel('MYSTERY' as any, () => 'x')).toBe('MYSTERY');
  });
});

describe('formatPresentationOrder / escapeSelector', () => {
  it('formats chapter / pos, the pending sentinel and broken shapes', () => {
    expect(formatPresentationOrder({ chapter: 1, pos: 0 }, '待编排')).toBe('1 / 0');
    expect(formatPresentationOrder({ chapter: PENDING_CHAPTER_SENTINEL, pos: 3 }, '待编排')).toBe(
      '待编排',
    );
    expect(formatPresentationOrder(undefined, '待编排')).toBe('-');
    expect(formatPresentationOrder({ chapter: Number.NaN, pos: 2 }, '-')).toBe('-');
  });

  it('escapes quotes and backslashes so attr selectors stay parseable', () => {
    const escaped = escapeSelector('s"1\\x');
    expect(() => document.querySelector(`[data-node-id="${escaped}"]`)).not.toThrow();
    expect(escapeSelector('s2')).toBe('s2');
  });
});

describe('resolveSceneActs / resolveSceneEpisode', () => {
  it('acts: [] without outline / phase_ref; resolves + dedupes; skips dangling refs', () => {
    expect(resolveSceneActs(baseGraph(), undefined, 's2')).toEqual([]);
    expect(
      resolveSceneActs(baseGraph(), { phases: [{ id: 'p1', title: '起' }] } as any, 's2'),
    ).toEqual([]);
    const g = parseGraph({
      lines: [
        { id: 'a', name: 'A', topology_role: 'converging', is_main_thread: true, phase_ref: 'p1' },
        { id: 'b', name: 'B', topology_role: 'side', phase_ref: 'p1' },
        { id: 'c', name: 'C', topology_role: 'side', phase_ref: 'p-ghost' },
      ],
      nodes: [
        {
          id: 's',
          lineTags: ['a', 'b', 'c'],
          storyTime: 1,
          role: 'normal',
          presentationOrder: { chapter: 0, pos: 0 },
        },
      ],
      edges: [],
    });
    expect(resolveSceneActs(g, { phases: [{ id: 'p1', title: '起' }] } as any, 's')).toEqual([
      { phaseId: 'p1', title: '起' },
    ]);
  });

  it('episode: null when absent / dangling, otherwise the matching episode', () => {
    const g = baseGraph();
    expect(resolveSceneEpisode([{ id: 'ep1', index: 0, title: 'EP1' }] as any, 's1', g)).toBeNull();
    expect(resolveSceneEpisode([{ id: 'other', index: 0, title: 'O' }] as any, 's2', g)).toBeNull();
    expect(
      resolveSceneEpisode([{ id: 'ep1', index: 0, title: 'EP1' }] as any, 's2', g),
    ).toMatchObject({ id: 'ep1' });
  });
});

describe('formatSceneIdentity (header identity line)', () => {
  const t = (key: string, vars?: Record<string, string | number>) => {
    switch (key) {
      case 'sceneDetail.identity':
        return `${vars?.chapter} · ${vars?.lines}`;
      case 'sceneDetail.identityChapter':
        return `第 ${vars?.n} 章`;
      case 'sceneDetail.identityChapterRange':
        return `第 ${vars?.from}–${vars?.to} 章`;
      case 'sceneDetail.identityPending':
        return '待编排';
      case 'sceneDetail.identityNoLines':
        return '未归属任何线';
      case 'sceneDetail.lineSeparator':
        return '、';
      default:
        return key;
    }
  };

  it('chapter (index + 1) and line names', () => {
    const g = baseGraph();
    const s2 = g.nodes.find((n) => n.id === 's2')!;
    expect(formatSceneIdentity(s2, g, [{ id: 'ep1', index: 0, title: 'EP1' }], t)).toBe(
      '第 1 章 · 主线、副线',
    );
  });

  it('cross-chapter span, pending scene, and malformed chapter tables', () => {
    const g = parseGraph({
      lines: [{ id: 'l', name: '主线', topology_role: 'converging', is_main_thread: true }],
      nodes: [
        {
          id: 'span',
          lineTags: ['l'],
          storyTime: 1,
          role: 'normal',
          presentationOrder: { chapter: 0, pos: 0 },
          presentationSpans: [
            { episodeId: 'a', pos: 0 },
            { episodeId: 'c', pos: 0 },
          ],
        },
        {
          id: 'orphan',
          lineTags: [],
          storyTime: 2,
          role: 'normal',
          presentationOrder: { chapter: 9, pos: 0 },
        },
      ],
      edges: [],
    });
    const eps = [{ id: 'a', index: 0, title: 'A' }, null, 42, { id: 'c', index: 2, title: 'C' }];
    expect(formatSceneIdentity(g.nodes[0]!, g, eps, t)).toBe('第 1–3 章 · 主线');
    expect(formatSceneIdentity(g.nodes[1]!, g, eps, t)).toBe('待编排 · 未归属任何线');
    expect(formatSceneIdentity(g.nodes[1]!, g, 'garbage', t)).toBe('待编排 · 未归属任何线');
  });
});

describe('isBlankCanvasTarget', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('only blank areas inside .structure-page count', () => {
    document.body.innerHTML = `
      <div class="structure-header"><div class="structure-zoombar"><button id="zoom">+</button></div></div>
      <div class="structure-page">
        <div class="structure-canvas" id="canvas">
          <section data-skeleton="causal">
            <h3 class="structure-skeleton-title" id="zone">因果骨架</h3>
            <button data-zone-header id="zone-btn"><span id="zone-btn-text">区头</span></button>
            <div class="cell" id="cell"><div data-node-id="s1" id="card"><span id="card-title">t</span></div></div>
            <div data-lane-id="l1" id="lane">lane</div>
            <div data-col-value="1" id="col">col</div>
          </section>
          <div data-skeleton-gap id="gap"></div>
        </div>
      </div>
      <div id="outside"></div>`;
    const el = (id: string) => document.getElementById(id);
    expect(isBlankCanvasTarget(el('canvas'))).toBe(true);
    expect(isBlankCanvasTarget(el('cell'))).toBe(true);
    expect(isBlankCanvasTarget(el('gap'))).toBe(true);
    for (const id of [
      'card',
      'card-title',
      'lane',
      'col',
      'zone',
      'zone-btn',
      'zone-btn-text',
      'zoom',
      'outside',
    ]) {
      expect(isBlankCanvasTarget(el(id)), id).toBe(false);
    }
    // 已脱离文档的目标（点击后立即卸载的菜单项）不算空白。
    const detached = el('cell')!;
    detached.remove();
    expect(isBlankCanvasTarget(detached)).toBe(false);
    expect(isBlankCanvasTarget(null)).toBe(false);
  });
});

describe('sceneDetailPaneState (session width + last tab)', () => {
  it('clamps the width to 320–520 and defaults non-finite input', () => {
    expect(clampSceneDetailPaneWidth(100)).toBe(SCENE_DETAIL_PANE_WIDTH.min);
    expect(clampSceneDetailPaneWidth(9999)).toBe(SCENE_DETAIL_PANE_WIDTH.max);
    expect(clampSceneDetailPaneWidth(Number.NaN)).toBe(SCENE_DETAIL_PANE_WIDTH.default);
    expect(getSceneDetailPaneState().width).toBe(360);
    resizeSceneDetailPaneBy(500);
    expect(getSceneDetailPaneState().width).toBe(520);
    resizeSceneDetailPaneBy(-1000);
    expect(getSceneDetailPaneState().width).toBe(320);
    setSceneDetailPaneWidth(400);
    expect(getSceneDetailPaneState().width).toBe(400);
  });

  it('remembers the tab and ignores unknown values', () => {
    setSceneDetailPaneTab('reference');
    expect(getSceneDetailPaneState().tab).toBe('reference');
    setSceneDetailPaneTab('bogus' as any);
    expect(getSceneDetailPaneState().tab).toBe('reference');
  });
});

// ── 渲染（独立挂载）──

describe('SceneDetailPane render', () => {
  beforeEach(() => seed());
  afterEach(() => cleanup());

  it('renders nothing when nothing is selected', () => {
    seed({ selectedNodeId: null });
    const { container } = render(<SceneDetailPane />);
    expect(pane(container)).toBeNull();
  });

  it('renders the docked pane for the selected scene: aside root, identity line, three tabs', () => {
    const { container } = render(<SceneDetailPane />);
    const root = pane(container)!;
    expect(root).not.toBeNull();
    expect(root.tagName).toBe('ASIDE');
    expect(root.dataset.sceneId).toBe('s2');
    expect(root.getAttribute('aria-label')).toBe('Scene detail');
    // 没有任何指针定位残留（不再是 fixed 浮窗）。
    expect(root.style.left).toBe('');
    expect(root.style.top).toBe('');
    expect(root.style.getPropertyValue('--scene-detail-pane-width')).toBe('360px');
    expect(root.querySelector('.closure-panel.closure-layer')).not.toBeNull();
    expect(root.querySelector('[data-meta="identity"]')?.textContent).toBe('Ch. 1 · 主线, 副线');
    // Fluent Tab 另渲染一份隐藏的加粗占位文字，取第一份内容节点。
    const tabs = [...root.querySelectorAll('[role="tab"]')].map((el) => [
      el.getAttribute('data-tab'),
      el.querySelector('.fui-Tab__content')?.textContent,
    ]);
    expect(tabs).toEqual([
      ['summary', 'Summary'],
      ['time', 'Time plan'],
      ['relations', 'Relations'],
      ['reference', 'Reference'],
      ['craft', 'Craft'],
    ]);
    expect(
      root.querySelector('[role="tab"][data-tab="summary"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(root.querySelector('[role="tabpanel"]')?.getAttribute('data-tab-panel')).toBe('summary');
  });

  it('summary tab: summary + AI, lines, enums side by side, role + story time', () => {
    const { container } = render(<SceneDetailPane />);
    const sections = [...container.querySelectorAll('[data-section]')].map((s) =>
      s.getAttribute('data-section'),
    );
    expect(sections).toEqual(['semantic', 'lines', 'enums', 'state']);
    expect(container.querySelector('[data-field="summary"]')).not.toBeNull();
    expect(container.querySelector('[data-action="ai-summary"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-line-tag]')).toHaveLength(2);
    expect((container.querySelector('[data-field="role"]') as HTMLSelectElement).value).toBe(
      'core-anchor',
    );
    expect((container.querySelector('[data-field="storyTime"]') as HTMLInputElement).value).toBe(
      '2',
    );
    expect(container.querySelector('[data-field="outcomeType"]')).not.toBeNull();
    expect(container.querySelector('[data-field="pacingRole"]')).not.toBeNull();
    // 字段有可访问名（label 关联）。
    const role = container.querySelector('[data-field="role"]') as HTMLSelectElement;
    expect(container.querySelector(`label[for="${role.id}"]`)?.textContent).toBe('Role');
  });

  it('relations tab: edges grouped in / out with endpoint + type; add row', () => {
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'relations');
    expect(
      [...container.querySelectorAll('[data-section]')].map((s) => s.getAttribute('data-section')),
    ).toEqual(['edges', 'issues']);
    const incoming = container.querySelectorAll('[data-edge-group="in"] [data-edge-dir="in"]');
    const outgoing = container.querySelectorAll('[data-edge-group="out"] [data-edge-dir="out"]');
    expect(incoming).toHaveLength(1);
    expect(outgoing).toHaveLength(1);
    expect(incoming[0]!.querySelector('[data-edge-endpoint]')?.textContent).toBe('s1');
    expect(incoming[0]!.getAttribute('data-edge-type')).toBe('CAUSAL');
    expect(outgoing[0]!.querySelector('[data-edge-endpoint]')?.textContent).toBe('s3');
    expect(container.querySelector('[data-field="edge-to"]')).not.toBeNull();
    expect(container.querySelector('[data-action="add-edge"]')).not.toBeNull();
  });

  it('localizes the edge-type literals while the stored values stay raw (zh-CN)', () => {
    seed({ resolvedLocale: 'zh-CN' });
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'relations');
    expect(
      container.querySelector('[data-edge-dir="in"] [data-edge-type-label]')?.textContent,
    ).toBe('因果');
    expect(
      container.querySelector('[data-edge-dir="out"] [data-edge-type-label]')?.textContent,
    ).toBe('悬念');
    const options = [
      ...container.querySelectorAll<HTMLOptionElement>('[data-field="edge-type"] option'),
    ];
    expect(options.map((o) => o.textContent)).toEqual(['因果', '悬念']);
    expect(options.map((o) => o.value)).toEqual(['CAUSAL', 'SUSPENSE']);
  });

  it('reference tab: beats, coordinates and membership (act hidden without phase_ref)', () => {
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'reference');
    expect(
      [...container.querySelectorAll('[data-section]')].map((s) => s.getAttribute('data-section')),
    ).toEqual(['beat', 'retention']);
    expect(
      [...container.querySelectorAll('[data-beat-kind="emotional"] li')].map(
        (li) => li.textContent,
      ),
    ).toEqual(['期待', '震惊']);
    expect(container.querySelectorAll('[data-beat-kind="pacing"] li')).toHaveLength(1);
    expect(container.querySelector('[data-meta="presentationOrder"]')?.textContent).toContain(
      '1 / 0',
    );
    expect(container.querySelector('[data-meta="storyTimeLabel"]')?.textContent).toBe('第二天黄昏');
    expect(container.querySelector('[data-meta="episodeId"]')?.textContent).toBe('Ch. 1 · EP1');
    expect(container.querySelector('[data-meta="actRef"]')?.textContent).toBe('act-2');
  });

  it('reference tab: act section when a line phase_ref resolves; beat hidden when the episode is missing', () => {
    const g = parseGraph({
      lines: [
        {
          id: 'l_main',
          name: '主线',
          topology_role: 'converging',
          is_main_thread: true,
          phase_ref: 'p1',
        },
      ],
      nodes: [
        {
          id: 's2',
          lineTags: ['l_main'],
          storyTime: 2,
          role: 'core-anchor',
          presentationOrder: { chapter: 0, pos: 0 },
          episodeId: 'ghost',
        },
      ],
      edges: [],
    });
    seed({
      creativeFields: {
        scene_graph: g,
        outline: { phases: [{ id: 'p1', title: '起' }] },
        episode_outlines: [],
      },
    });
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'reference');
    expect(container.querySelector('[data-section="act"] [data-phase-id="p1"]')?.textContent).toBe(
      '起',
    );
    expect(container.querySelector('[data-section="beat"]')).toBeNull();
    // 查不到所属章 → 回退原 id。
    expect(container.querySelector('[data-meta="episodeId"]')?.textContent).toBe('ghost');
  });

  it('every section carries one keyboard-focusable ⓘ hint; no paragraph hints or zone badges remain', () => {
    const g = parseGraph({
      ...baseGraph(),
      lines: baseGraph().lines.map((l) => ({ ...l, phase_ref: 'p1' })),
    });
    seed({
      creativeFields: {
        scene_graph: g,
        outline: { phases: [{ id: 'p1', title: '起' }] },
        episode_outlines: [{ id: 'ep1', index: 0, title: 'EP1' }],
      },
    });
    const { container } = render(<SceneDetailPane />);
    const seen: string[] = [];
    for (const tab of ['summary', 'relations', 'reference'] as const) {
      clickTab(container, tab);
      for (const section of container.querySelectorAll('[data-section]')) {
        const hints = section.querySelectorAll('[data-role="section-hint"]');
        expect(hints, `hint in ${section.getAttribute('data-section')}`).toHaveLength(1);
        const hint = hints[0] as HTMLElement;
        expect(hint.closest('.scene-detail-pane__section-title')).not.toBeNull();
        expect(hint.tabIndex).toBe(0);
        expect(hint.getAttribute('aria-label')!.length).toBeGreaterThan(10);
        seen.push(section.getAttribute('data-section')!);
      }
      expect(
        container.querySelector('p[data-role="section-hint"], .scene-detail-zone-badge'),
      ).toBeNull();
    }
    expect(seen).toEqual([
      'semantic',
      'lines',
      'enums',
      'state',
      'edges',
      'issues',
      'act',
      'beat',
      'retention',
    ]);
    // 区域说明并进提示：摘要区提到 AI 只在按下时请求，机械区提到可撤销。
    const semanticHint = () =>
      container.querySelector('[data-section="semantic"] [data-role="section-hint"]');
    clickTab(container, 'summary');
    expect(semanticHint()?.getAttribute('aria-label')).toContain('final fact');
    expect(
      container
        .querySelector('[data-section="lines"] [data-role="section-hint"]')
        ?.getAttribute('aria-label'),
    ).toContain('undone');
  });

  it('remembers the last tab across re-opens (session state)', () => {
    const first = render(<SceneDetailPane />);
    clickTab(first.container, 'relations');
    first.unmount();
    const { container } = render(<SceneDetailPane />);
    expect(
      container.querySelector('[role="tab"][data-tab="relations"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.querySelector('[data-section="edges"]')).not.toBeNull();
    // 换场景也停在同一页。
    act(() => {
      useAppStore.setState({ selectedNodeId: 's1' } as any);
    });
    expect(pane(container)?.dataset.sceneId).toBe('s1');
    expect(container.querySelector('[data-section="edges"]')).not.toBeNull();
  });

  it('validation off: shows 「校验未开启」 + a button that turns the overlay on (no misleading "no issues")', () => {
    seed({
      creativeFields: { scene_graph: cyclicGraph() },
      overlayToggles: {
        validation: false,
        displacement: true,
        visibility: true,
        emotion: false,
        pacing: false,
      },
    });
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'relations');
    const issues = container.querySelector('[data-section="issues"]')!;
    expect(issues.querySelector('[data-issues-state="off"]')?.textContent).toContain(
      'Validation is off',
    );
    expect(issues.querySelector('[data-issue-code]')).toBeNull();
    expect(issues.textContent).not.toContain('No issues on this scene');
    fireEvent.click(issues.querySelector('[data-action="enable-validation"]')!);
    expect(useAppStore.getState().overlayToggles.validation).toBe(true);
    // 其余开关原样保留（只写 validation）。
    expect(useAppStore.getState().overlayToggles.displacement).toBe(true);
    const issue = container.querySelector(
      '[data-section="issues"] [data-issue-code]',
    ) as HTMLElement;
    expect(issue.getAttribute('data-issue-code')).toBe('causal-cycle');
    expect(issue.getAttribute('data-issue-severity')).toBe('error');
    expect(issue.textContent).toContain('因果链');
  });

  it('validation on and clean: says there are no issues', () => {
    const { container } = render(<SceneDetailPane />);
    clickTab(container, 'relations');
    expect(container.querySelector('[data-issues-state="none"]')?.textContent).toBe(
      'No issues on this scene',
    );
  });

  it('✕ closes; Esc on window closes; Esc inside editing inputs only cancels the input', () => {
    const { container } = render(<SceneDetailPane />);
    for (const sel of [
      '[data-field="title"]',
      '[data-field="summary"]',
      '[data-field="storyTime"]',
    ]) {
      fireEvent.keyDown(container.querySelector(sel)!, { key: 'Escape' });
      expect(useAppStore.getState().selectedNodeId, sel).toBe('s2');
    }
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useAppStore.getState().selectedNodeId).toBeNull();
    expect(pane(container)).toBeNull();

    act(() => {
      useAppStore.setState({ selectedNodeId: 's2' } as any);
    });
    fireEvent.click(container.querySelector('[data-action="close"]')!);
    expect(useAppStore.getState().selectedNodeId).toBeNull();
    expect(pane(container)).toBeNull();
  });

  it('an Escape that starts inside a dialog or menu does not close the pane', () => {
    render(<SceneDetailPane />);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'alertdialog');
    const btn = document.createElement('button');
    dialog.appendChild(btn);
    document.body.appendChild(dialog);
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(useAppStore.getState().selectedNodeId).toBe('s2');
    dialog.remove();
  });

  it('clicks outside the structure page never close it (only blank canvas does)', () => {
    render(<SceneDetailPane />);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    fireEvent.click(outside);
    expect(useAppStore.getState().selectedNodeId).toBe('s2');
    outside.remove();
  });

  it('storyTime: strict integers only, negatives clamp to 0', () => {
    const { container } = render(<SceneDetailPane />);
    const input = container.querySelector('[data-field="storyTime"]') as HTMLInputElement;
    for (const bad of ['1e9', '2.7', '', 'abc']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.blur(input);
    }
    expect(stageSpy).not.toHaveBeenCalled();
    expect((container.querySelector('[data-field="storyTime"]') as HTMLInputElement).value).toBe(
      '2',
    );
    fireEvent.change(input, { target: { value: '-4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(stageSpy).toHaveBeenCalledTimes(1);
    expect(
      (stageSpy.mock.calls[0]![0] as SceneGraph).nodes.find((n) => n.id === 's2')!.storyTime,
    ).toBe(0);
  });

  it('role select writes once via update_scene', () => {
    const { container } = render(<SceneDetailPane />);
    fireEvent.change(container.querySelector('[data-field="role"]')!, {
      target: { value: 'secondary-anchor' },
    });
    expect(stageSpy).toHaveBeenCalledTimes(1);
    expect((stageSpy.mock.calls[0]![0] as SceneGraph).nodes.find((n) => n.id === 's2')!.role).toBe(
      'secondary-anchor',
    );
  });

  it('title debounce: pending text is flushed for the OLD scene when switching scenes', async () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<SceneDetailPane />);
      fireEvent.change(container.querySelector('[data-field="title"]')!, {
        target: { value: '新标题' },
      });
      expect(
        useAppStore.getState().sceneGraphDraft?.graph.nodes.find((n) => n.id === 's2')?.title,
      ).toBe('新标题');
      expect(commitGraph).not.toHaveBeenCalled();
      await act(async () => {
        useAppStore.setState({ selectedNodeId: 's1' } as any);
      });
      expect(
        commitGraph,
        JSON.stringify({
          error: useAppStore.getState().sceneGraphSaveError,
          draft: !!useAppStore.getState().sceneGraphDraft,
          pending: useAppStore.getState().sceneGraphWritePending,
        }),
      ).toHaveBeenCalledTimes(1);
      const graph = useAppStore.getState().creativeFields.scene_graph as SceneGraph;
      expect(graph.nodes.find((n) => n.id === 's2')!.title).toBe('新标题');
      expect(graph.nodes.find((n) => n.id === 's1')!.title).toBeUndefined();
      // 新场景领养自己的现值（空标题），不带过上一场的草稿。
      expect((container.querySelector('[data-field="title"]') as HTMLInputElement).value).toBe('');
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(commitGraph).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('title debounce: closing flushes immediately', async () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<SceneDetailPane />);
      fireEvent.change(container.querySelector('[data-field="summary"]')!, {
        target: { value: '新摘要' },
      });
      expect(
        useAppStore.getState().sceneGraphDraft?.graph.nodes.find((n) => n.id === 's2')?.summary,
      ).toBe('新摘要');
      await act(async () => {
        fireEvent.click(container.querySelector('[data-action="close"]')!);
      });
      expect(
        commitGraph,
        JSON.stringify({
          error: useAppStore.getState().sceneGraphSaveError,
          draft: !!useAppStore.getState().sceneGraphDraft,
          pending: useAppStore.getState().sceneGraphWritePending,
        }),
      ).toHaveBeenCalledTimes(1);
      const graph = useAppStore.getState().creativeFields.scene_graph as SceneGraph;
      expect(graph.nodes.find((n) => n.id === 's2')!.summary).toBe('新摘要');
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-clears the selection when the selected node disappears from the graph', () => {
    seed({
      creativeFields: {
        scene_graph: parseGraph({
          lines: [{ id: 'l1', name: '主线', topology_role: 'converging', is_main_thread: true }],
          nodes: [
            {
              id: 'sX',
              lineTags: ['l1'],
              storyTime: 1,
              role: 'normal',
              presentationOrder: { chapter: 0, pos: 0 },
            },
          ],
          edges: [],
        }),
      },
    });
    const { container } = render(<SceneDetailPane />);
    expect(useAppStore.getState().selectedNodeId).toBeNull();
    expect(pane(container)).toBeNull();
  });

  it('「更多」 menu offers copy id and delete (delete opens the confirm dialog)', () => {
    const { container } = render(<SceneDetailPane />);
    fireEvent.click(container.querySelector('[data-action="more"]')!);
    expect(document.querySelector('[data-action="copy-scene-id"]')).not.toBeNull();
    fireEvent.click(document.querySelector('[data-action="copy-scene-id"]')!); // jsdom 无剪贴板：静默
    fireEvent.click(container.querySelector('[data-action="more"]')!);
    fireEvent.click(document.querySelector('[data-action="delete-scene"]')!);
    expect(
      document.querySelector('[role="alertdialog"] .delete-confirm-desc')?.textContent,
    ).toContain('2');
  });

  it('left-edge resize handle: keyboard / drag widen or narrow within 320–520', () => {
    const { container } = render(<SceneDetailPane />);
    const root = pane(container)!;
    const handle = root.querySelector('[role="separator"]') as HTMLElement;
    expect(handle.getAttribute('aria-label')).toBe('Resize the scene detail pane');
    // 把手在左缘：向左 = 变宽。
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(root.style.getPropertyValue('--scene-detail-pane-width')).toBe('364px');
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(root.style.getPropertyValue('--scene-detail-pane-width')).toBe('348px');
    for (let i = 0; i < 20; i += 1)
      fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(root.style.getPropertyValue('--scene-detail-pane-width')).toBe('320px');
    for (let i = 0; i < 30; i += 1) fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(root.style.getPropertyValue('--scene-detail-pane-width')).toBe('520px');
  });

  it('drawerTitleFocus focuses + consumes the one-shot flag', () => {
    seed({ drawerTitleFocus: true });
    render(<SceneDetailPane />);
    expect(useAppStore.getState().drawerTitleFocus).toBe(false);
    expect((document.activeElement as HTMLElement)?.dataset?.field).toBe('title');
  });
});

// ── 经 StructurePage：开 / 切 / 关 + 定位 ──

describe('SceneDetailPane on the Structure page', () => {
  beforeEach(() => {
    seed({
      selectedNodeId: null,
      creativeFields: { scene_graph: baseGraph(), episode_outlines: EPISODES_TWO },
    });
  });
  afterEach(() => cleanup());

  it('clicking a card opens it; clicking another card only switches content (same node)', () => {
    const { container } = render(<StructurePage />);
    expect(pane(container)).toBeNull();
    fireEvent.click(container.querySelector('[data-skeleton="causal"] [data-node-id="s2"]')!);
    const first = pane(container)!;
    expect(first.dataset.sceneId).toBe('s2');
    fireEvent.click(
      container.querySelector('[data-skeleton="workbench"] .workbench-chip[data-node-id="s1"]')!,
    );
    expect(container.querySelectorAll('[data-scene-detail]')).toHaveLength(1);
    expect(pane(container)).toBe(first);
    expect(first.dataset.sceneId).toBe('s1');
  });

  it('a blank canvas click closes it; toolbar / zone header / lane clicks do not', () => {
    const { container } = render(<StructurePage />);
    fireEvent.click(container.querySelector('[data-skeleton="causal"] [data-node-id="s2"]')!);
    expect(useAppStore.getState().selectedNodeId).toBe('s2');

    const keepOpen = [
      container.querySelector('[data-zoom-action="in"]'),
      container.querySelector(
        '[data-zone-header], .structure-zone-header, .structure-skeleton-title',
      ),
      container.querySelector('[data-minimap-track]'),
      container.querySelector('[data-lane-id]'),
      container.querySelector('[data-col-value]'),
    ].filter((el): el is Element => el !== null);
    expect(keepOpen.length).toBeGreaterThanOrEqual(4);
    for (const el of keepOpen) {
      fireEvent.click(el);
      expect(useAppStore.getState().selectedNodeId, el.className || el.tagName).toBe('s2');
    }
    // 窗格自身（标签切换）也不关。
    clickTab(container, 'reference');
    expect(useAppStore.getState().selectedNodeId).toBe('s2');

    fireEvent.click(container.querySelector('[data-structure-canvas]')!);
    expect(useAppStore.getState().selectedNodeId).toBeNull();
    expect(pane(container)).toBeNull();
  });

  it('locate scrolls the WORKBENCH chip when opened from a workbench chip (source-region scope)', () => {
    const scroll = stubScrollIntoViewCapture();
    const { container } = render(<StructurePage />);
    fireEvent.click(
      container.querySelector('[data-skeleton="workbench"] .workbench-chip[data-node-id="s2"]')!,
    );
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    const target = scroll.get();
    expect(target?.getAttribute('data-node-id')).toBe('s2');
    expect(target?.closest('[data-skeleton="workbench"]')).not.toBeNull();
    scroll.restore();
  });

  it("locate on a scoped miss falls back to the OPENER element itself, never the other zone's twin", () => {
    const scroll = stubScrollIntoViewCapture();
    const { container } = render(<StructurePage />);
    const chip = container.querySelector(
      '[data-skeleton="workbench"] .workbench-chip[data-node-id="s2"]',
    ) as HTMLElement;
    fireEvent.click(chip);
    const causalTwin = container.querySelector('[data-skeleton="causal"] [data-node-id="s2"]');
    container
      .querySelectorAll('[data-skeleton="workbench"] .workbench-chip[data-node-id="s2"]')
      .forEach((el) => el.remove());
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    expect(scroll.get()).toBe(chip);
    expect(scroll.get()).not.toBe(causalTwin);
    scroll.restore();
  });

  it('locate: the opener is cleared on close and identity-checked (programmatic re-selection)', () => {
    const scroll = stubScrollIntoViewCapture();
    const { container } = render(<StructurePage />);
    const s1Card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s1"]',
    ) as HTMLElement;
    // ① 打开 s1 → ✕ 关闭 → 程序化选中 s2（无点击）。
    fireEvent.click(s1Card);
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="close"]')!);
    act(() => {
      useAppStore.setState({ selectedNodeId: 's2' } as any);
    });
    container
      .querySelectorAll('[data-skeleton="causal"] [data-node-id="s2"]')
      .forEach((el) => el.remove());
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    expect(scroll.get()).not.toBe(s1Card);
    expect(scroll.get()?.getAttribute('data-node-id')).toBe('s2');
    expect(scroll.get()?.closest('[data-skeleton="workbench"]')).not.toBeNull();
    scroll.restore();
  });

  it('locate: an alive opener belonging to ANOTHER scene is skipped', () => {
    const scroll = stubScrollIntoViewCapture();
    const { container } = render(<StructurePage />);
    const s1Card = container.querySelector(
      '[data-skeleton="causal"] [data-node-id="s1"]',
    ) as HTMLElement;
    fireEvent.click(s1Card);
    act(() => {
      useAppStore.setState({ selectedNodeId: 's2' } as any);
    });
    container
      .querySelectorAll('[data-skeleton="causal"] [data-node-id="s2"]')
      .forEach((el) => el.remove());
    fireEvent.click(container.querySelector('[data-scene-detail] [data-action="locate"]')!);
    expect(scroll.get()).not.toBe(s1Card);
    expect(scroll.get()?.getAttribute('data-node-id')).toBe('s2');
    scroll.restore();
  });
});

// ── i18n：zh-CN / en-US 键集合一致 ──

describe('sceneDetail i18n parity', () => {
  const load = (locale: string) => {
    const p = resolve(
      dirname(fileURLToPath(import.meta.url)),
      `../src/shared/i18n/${locale}/outline.yaml`,
    );
    return loadYaml(readFileSync(p, 'utf8')) as Record<string, unknown>;
  };
  const flatKeys = (obj: unknown, prefix = ''): string[] =>
    obj && typeof obj === 'object'
      ? Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
          flatKeys(v, prefix ? `${prefix}.${k}` : k),
        )
      : [prefix];

  it('both locales define the same keys, all non-empty', () => {
    const zh = load('zh-CN');
    const en = load('en-US');
    expect(flatKeys(zh).sort()).toEqual(flatKeys(en).sort());
    for (const key of flatKeys(zh)) {
      const value = key
        .split('.')
        .reduce<unknown>((acc, k) => (acc as Record<string, unknown>)[k], zh);
      expect(typeof value === 'string' && value.length > 0, key).toBe(true);
    }
  });
});

// ── 窄布局覆盖层 + 行高：样式源码锁（jsdom 不跑容器查询）──

describe('scene-detail-pane.css locks', () => {
  const cssPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../src/features/structure/scene-detail-pane.css',
  );
  const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('narrow layout (< 900px container) overlays the canvas: absolute, opaque acrylic fallback, elevation-16', () => {
    const m = css.match(/@container\s*\(max-width:\s*899\.98px\)\s*\{([\s\S]*)\}\s*$/);
    expect(m, 'container query block').not.toBeNull();
    const block = m![1]!;
    const root = block.match(/\.scene-detail-pane\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(root).toContain('position: absolute');
    expect(root).toContain('right: 0');
    expect(root).toContain('z-index: var(--z-panel-overlay)');
    const shell =
      block.match(/\.scene-detail-pane__shell\.scene-detail-pane__shell\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(shell).toContain('var(--acrylic-fallback)');
    expect(shell).toContain('var(--elevation-16)');
  });

  it('docked root: width from the session variable, prose line-height ≥ 1.5, no fixed positioning', () => {
    const root = css.match(/^\.scene-detail-pane\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(root).toContain('width: var(--scene-detail-pane-width, 360px)');
    expect(root).toContain('line-height: 1.5');
    expect(css).not.toMatch(/position:\s*fixed/);
  });

  it('useSceneDetailDerived memoizes fallback resolvedWriteEpisode when episode is undefined', () => {
    const graph: SceneGraph = {
      version: 2,
      lines: [{ id: 'main', name: '主线', isMainThread: true }],
      nodes: [
        {
          id: 'sc-1',
          title: 'Scene 1',
          lineTags: ['main'],
          presentationOrder: { chapter: 2, pos: 0 },
        },
      ],
      edges: [],
    };
    const input = {
      node: graph.nodes[0]!,
      sceneGraph: graph,
      validationOverlayOn: false,
      spatialValidationEnabled: false,
      episodeOutlines: undefined,
      outline: undefined,
      rawAssetCards: undefined,
      rawPromiseRegistry: undefined,
      atlasContinuityIssues: [],
      atlasSnapshot: null,
      worldSimDashboard: null,
      novelChapters: [],
      t: (k: string) => k,
    };
    const { result, rerender } = renderHook(() => useSceneDetailDerived(input));
    const first = result.current.resolvedWriteEpisode;
    expect(first).toEqual({ id: 'ch-idx-2', index: 2, title: '第 3 章' });
    rerender();
    expect(result.current.resolvedWriteEpisode).toBe(first);
  });
});
