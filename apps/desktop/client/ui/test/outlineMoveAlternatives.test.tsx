import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as loadYaml } from 'yaml';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { moveItem } from '../src/features/editor/outlinePanelModel';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { translate } from '../src/shared/i18n/useI18n';

declare global {
  interface Window {
    closureDesktop: any;
  }
}

/**
 * F6-sliceA（09-27-fluent2-outline-structure 片A）+ W11c（design §16.6）行为锁定：
 *
 * 1. §7.3「拖拽提供菜单/键盘移动替代」——每个可拖拽条目（阶段卡 / 转折点 / 约束）有常显的
 *    「⋯」Fluent Menu，移动项带邻项目标文案；键盘路径 = 原生 button 可聚焦 + Fluent Menu 内建
 *    方向键导航。移动与拖拽走同一状态流（moveItem 纯投影 → setItems → markEdited → debounce
 *    updateField）。W11c：同一菜单尾部给「删除」，阶段与有内容的行删除前确认。
 * 2. §7.3 状态区分——集纲生命周期徽章（planned/drafted/revised/locked）按 data-status 分色。
 * 3. §9 首次空白——无卷时渲染真实空态（为什么空 + 第一步），有卷时不渲染。
 * 4. 集纲行「⋯」：查看对应结构 / 交给工作台讨论 / 删除此集（确认）。
 * 5. outline.* 与 outlinePage.* i18n 键在 zh-CN/en-US 双语完备。
 *
 * 本文件用真实 timers（Fluent Menu 开合 + findByRole 轮询与 fake timers 相克）；
 * debounce 落盘断言用真实 600ms 等待。
 */

const makePhase = (id: string, title: string) => ({ id, title });

const makeEpisode = (
  id: string,
  index: number,
  title: string,
  phase_ref: string,
  status = 'planned',
) => ({
  id,
  index,
  title,
  character_progressions: [],
  emotional_beats: [],
  pacing_beats: [],
  foreshadowing: [],
  payoffs: [],
  dependsOn: [],
  status,
  phase_ref,
});

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({ content = '' }: { content?: string }) => (
    <textarea aria-label="Mock Tiptap" value={content} readOnly />
  ),
}));

// jsdom 无布局：Fluent/Tabster 需要非零 body 矩形与 offsetParent（fluentOverlays 先例）。
const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');

function setupStore(overrides: Record<string, unknown> = {}) {
  // 先落定项目：首帧 setState（currentProject null→/demo）触发切换订阅 →
  // runProjectResets 会把同一帧写入的项目级数据清掉；第二帧同 path 不再切换，
  // 数据得以保留（mirror projectSubscription 的 path 比较）。
  useAppStore.setState({ currentProject: { name: 'Demo', path: '/demo', type: 'novel' } } as any);
  useAppStore.setState({
    currentProject: { name: 'Demo', path: '/demo', type: 'novel' },
    projectDocumentHydrated: true,
    creativeFields: {},
    fieldMetadata: {},
    fieldUndoStack: [],
    fieldRedoStack: [],
    agentRunStates: {},
    resolvedLocale: 'en-US',
    outlineView: {
      selectedPhaseId: null,
      detailOpen: false,
      draftsOpen: { characters: false, arc: false, pacing: false },
      viewMode: 'grid',
    },
    outlineViewHydratedPath: '/demo',
    viewMode: 'grid',
    inspectorTarget: null,
    outlineJumpTarget: null,
    sendAgentMessage: vi.fn(async () => undefined),
    updateField: vi.fn(),
    ...overrides,
  } as any);
  (globalThis.window as any) = globalThis.window ?? {};
  (window as any).closureDesktop = { setting: { syncField: vi.fn(async () => undefined) } };
}

// 原生事件路径（避开 user-event 的只读 focus 描述符与 Keyborg 的冲突）。
const click = async (element: HTMLElement) => {
  act(() => element.focus());
  await act(async () => {
    fireEvent.click(element);
  });
};

const flushDebounce = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 600));
  });

const resolveConfirm = (value: boolean) =>
  act(async () => {
    useConfirmStore.getState().resolveConfirm(value);
  });

function installFluentLayoutStubs() {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
    offsetParent.mockImplementation(function (this: HTMLElement) {
      return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
    });
    localStorage.clear();
    phaseDetailPaneStore.reset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  });
}

const cardTitles = (root: ParentNode = document) =>
  [...root.querySelectorAll('.outline-phase .outline-phase-title')].map((el) => el.textContent);

async function openPaneTab(id: string, tab: 'summary' | 'episodes' | 'links') {
  await click(
    document.querySelector(`[data-phase-id="${id}"] .outline-phase-select`) as HTMLElement,
  );
  await click(
    document.querySelector(`[data-phase-detail] [role="tab"][data-tab="${tab}"]`) as HTMLElement,
  );
}

describe('moveItem pure projection', () => {
  it('moves an element between positions with splice semantics (middle elements give way)', () => {
    expect(moveItem(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
  });

  it('is a no-op (same reference) for equal/out-of-range indices — callers skip markEdited', () => {
    const list = ['a', 'b', 'c'];
    expect(moveItem(list, 1, 1)).toBe(list);
    expect(moveItem(list, -1, 0)).toBe(list);
    expect(moveItem(list, 0, 3)).toBe(list);
  });
});

describe('OutlineEditor row menus: move alternatives + delete', () => {
  installFluentLayoutStubs();

  it('moves a phase card via its always-visible menu, target phase named in the item, through the same debounced write path', async () => {
    const updateField = vi.fn();
    setupStore({
      updateField,
      creativeFields: {
        outline: {
          phases: [
            makePhase('p1', 'Volume One'),
            makePhase('p2', 'Volume Two'),
            makePhase('p3', 'Volume Three'),
          ],
        },
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    expect(cardTitles()).toEqual(['Volume One', 'Volume Two', 'Volume Three']);

    await click(screen.getByRole('button', { name: 'More actions for "Volume One"' }));
    await click(await screen.findByRole('menuitem', { name: 'Move below "Volume Two"' }));

    expect(cardTitles()).toEqual(['Volume Two', 'Volume One', 'Volume Three']);
    // 菜单不会顺带选中卡片（触发钮 stopPropagation）
    expect(useAppStore.getState().outlineView.detailOpen).toBe(false);

    await flushDebounce();
    const write = (updateField as any).mock.calls.find(([field]: any[]) => field === 'outline');
    expect(write).toBeTruthy();
    expect((write![1] as { phases: Array<{ id: string }> }).phases.map((p) => p.id)).toEqual([
      'p2',
      'p1',
      'p3',
    ]);
  });

  it('disables boundary items honestly (first phase: "above" disabled and labeled already-first)', async () => {
    setupStore({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One'), makePhase('p2', 'Volume Two')] },
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );

    await click(screen.getByRole('button', { name: 'More actions for "Volume One"' }));
    const above = await screen.findByRole('menuitem', { name: 'Already first' });
    expect(above).toHaveAttribute('aria-disabled', 'true');
    await click(above);
    expect(cardTitles()).toEqual(['Volume One', 'Volume Two']);
  });

  it('deleting a phase asks for confirmation; cancel keeps it, confirm removes it and closes its open pane', async () => {
    const updateField = vi.fn();
    setupStore({
      updateField,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One'), makePhase('p2', 'Volume Two')] },
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await click(
      document.querySelector('[data-phase-id="p1"] .outline-phase-select') as HTMLElement,
    );
    expect(document.querySelector('[data-phase-detail]')).not.toBeNull();

    await click(screen.getByRole('button', { name: 'More actions for "Volume One"' }));
    await click(await screen.findByRole('menuitem', { name: 'Remove phase' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    expect(useConfirmStore.getState().confirmOptions?.message).toContain('Volume One');
    await resolveConfirm(false);
    expect(cardTitles()).toEqual(['Volume One', 'Volume Two']);

    await click(screen.getByRole('button', { name: 'More actions for "Volume One"' }));
    await click(await screen.findByRole('menuitem', { name: 'Remove phase' }));
    await resolveConfirm(true);
    expect(cardTitles()).toEqual(['Volume Two']);
    expect(useAppStore.getState().outlineView).toMatchObject({
      selectedPhaseId: null,
      detailOpen: false,
    });
    expect(document.querySelector('[data-phase-detail]')).toBeNull();
    await flushDebounce();
    const write = (updateField as any).mock.calls.find(([field]: any[]) => field === 'outline');
    expect((write![1] as { phases: Array<{ id: string }> }).phases.map((p) => p.id)).toEqual([
      'p2',
    ]);
  });

  it('the detail pane header menu moves the selected phase too', async () => {
    setupStore({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One'), makePhase('p2', 'Volume Two')] },
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await click(
      document.querySelector('[data-phase-id="p2"] .outline-phase-select') as HTMLElement,
    );
    await click(screen.getByRole('button', { name: 'More actions' }));
    await click(await screen.findByRole('menuitem', { name: 'Move above "Volume One"' }));
    expect(cardTitles()).toEqual(['Volume Two', 'Volume One']);
    expect(
      document.querySelector('[data-phase-detail] [data-meta="identity"]')!.textContent,
    ).toContain('Phase 1');
  });

  it('reorders turning points through the row menu (same update flow as native drag)', async () => {
    const updateField = vi.fn();
    setupStore({
      updateField,
      creativeFields: {
        outline: {
          phases: [makePhase('p1', 'Volume One')],
          major_turning_points: [
            { type: 'core-anchor', label: 'First Anchor' },
            { type: 'secondary-anchor', label: 'Second Anchor' },
          ],
        },
      },
    });
    const { container } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    // W11c：转折点是一级分区，不再收在默认收起的折叠块里。
    const rows = () =>
      [
        ...(container.querySelectorAll(
          '.outline-turning-point .outline-list-input',
        ) as NodeListOf<HTMLInputElement>),
      ]
        .filter((el) => !el.classList.contains('outline-turning-point-desc'))
        .map((el) => el.value);
    expect(rows()).toEqual(['First Anchor', 'Second Anchor']);

    await click(screen.getByRole('button', { name: 'More actions for "First Anchor"' }));
    await click(await screen.findByRole('menuitem', { name: 'Move below "Second Anchor"' }));

    expect(rows()).toEqual(['Second Anchor', 'First Anchor']);
    await flushDebounce();
    const write = (updateField as any).mock.calls.find(([field]: any[]) => field === 'outline');
    expect(write).toBeTruthy();
    expect(
      (write![1] as { major_turning_points: Array<{ label: string }> }).major_turning_points.map(
        (tp) => tp.label,
      ),
    ).toEqual(['Second Anchor', 'First Anchor']);
  });

  it('deleting a filled turning point / constraint confirms; an empty row is removed directly', async () => {
    setupStore({
      creativeFields: {
        outline: {
          phases: [],
          major_turning_points: [{ type: 'core-anchor', label: 'Keep me' }],
          constraints: ['Rule one', ''],
        },
      },
    });
    const { container } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});

    await click(screen.getByRole('button', { name: 'More actions for "Keep me"' }));
    await click(await screen.findByRole('menuitem', { name: 'Delete' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await resolveConfirm(true);
    expect(container.querySelectorAll('.outline-turning-point').length).toBe(0);

    // 空约束行：无确认直接删
    await click(screen.getByRole('button', { name: 'More actions for "Untitled"' }));
    await click(await screen.findByRole('menuitem', { name: 'Delete' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(false);
    expect(
      [
        ...container.querySelectorAll<HTMLInputElement>('.outline-constraint .outline-list-input'),
      ].map((i) => i.value),
    ).toEqual(['Rule one']);
  });

  it('keeps the move trigger a native focusable button (keyboard path entry)', async () => {
    setupStore({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One'), makePhase('p2', 'Volume Two')] },
      },
    });
    const { container } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    const trigger = container.querySelector(
      '.outline-phase .outline-move-btn',
    ) as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.tagName).toBe('BUTTON');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
  });

  it('locked outline: row menus are disabled (read-only)', async () => {
    setupStore({
      fieldMetadata: {
        outline: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
      },
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')], constraints: ['Rule'] },
      },
    });
    const { container } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    for (const btn of container.querySelectorAll<HTMLButtonElement>('.outline-move-btn')) {
      expect(btn.disabled).toBe(true);
    }
  });
});

describe('F6-sliceA state distinctions and empty states', () => {
  installFluentLayoutStubs();

  it('episode lifecycle badges render per schema status with data-status hooks (locked ≠ planned)', async () => {
    setupStore({
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')] },
        episode_outlines: [
          makeEpisode('ep1', 0, 'Planned ep', 'p1', 'planned'),
          makeEpisode('ep2', 1, 'Locked ep', 'p1', 'locked'),
        ],
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');
    const badges = [
      ...(document.querySelectorAll('.outline-ep-status') as unknown as HTMLElement[]),
    ];
    expect(badges.map((b) => b.dataset.status)).toEqual(['planned', 'locked']);
    expect(badges[1].textContent).toBe('Locked');
  });

  it('zero phases render the real empty state (why-empty + first step); any phase suppresses it', () => {
    setupStore({ creativeFields: { outline: { phases: [] } } });
    const { container, unmount } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    const empty = container.querySelector('.outline-phases-empty');
    expect(empty).toBeTruthy();
    expect(empty!.textContent).toContain('No phase plan yet');
    expect(container.querySelector('.outline-phase')).toBeNull();
    expect(container.querySelector('.outline-add-block')).toBeTruthy();
    unmount();

    setupStore({ creativeFields: { outline: { phases: [makePhase('p1', 'Volume One')] } } });
    const second = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    expect(second.container.querySelector('.outline-phases-empty')).toBeNull();
    expect(second.container.querySelector('.outline-phase')).toBeTruthy();
  });
});

describe('F6 CR-9 (three-layer CR 2026-09-28, §7.3): episode-row context actions', () => {
  installFluentLayoutStubs();

  /** 章 0 有一个场景（sc1）；其余章无场景。 */
  const graphWithCh0Scene = {
    lines: [{ id: 'l1', name: 'Main', topology_role: 'converging', is_main_thread: true }],
    nodes: [
      {
        id: 'sc1',
        lineTags: ['l1'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 0 },
        title: 'Scene One',
      },
    ],
    edges: [],
  };

  it('"View in structure" locates the chapter column via the existing one-shot focus channel', async () => {
    const setActivePage = vi.fn();
    const setFocusIssueTargets = vi.fn();
    setupStore({
      setActivePage,
      setFocusIssueTargets,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')] },
        episode_outlines: [makeEpisode('ep1', 0, 'Planned ep', 'p1')],
        scene_graph: graphWithCh0Scene,
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');

    await click(screen.getByRole('button', { name: 'Actions for "Planned ep"' }));
    await click(await screen.findByRole('menuitem', { name: 'View in structure' }));

    expect(setFocusIssueTargets).toHaveBeenCalledTimes(1);
    expect(setFocusIssueTargets).toHaveBeenCalledWith([{ kind: 'node', id: 'sc1' }]);
    expect(setActivePage).toHaveBeenCalledWith('structure');
  });

  it('Wave 8A: chapter without scenes still allows jumping to structure via setStructureChapterFocus (no SceneNode restriction)', async () => {
    const setActivePage = vi.fn();
    const setFocusIssueTargets = vi.fn();
    const setStructureChapterFocus = vi.fn();
    setupStore({
      setActivePage,
      setFocusIssueTargets,
      setStructureChapterFocus,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')] },
        episode_outlines: [makeEpisode('ep2', 5, 'Remote ep', 'p1')],
        scene_graph: graphWithCh0Scene,
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');

    await click(screen.getByRole('button', { name: 'Actions for "Remote ep"' }));
    const item = await screen.findByRole('menuitem', { name: 'View in structure' });
    expect(item).not.toHaveAttribute('aria-disabled', 'true');
    await click(item);
    expect(setStructureChapterFocus).toHaveBeenCalledTimes(1);
    expect(setStructureChapterFocus).toHaveBeenCalledWith(
      expect.objectContaining({
        phaseId: 'p1',
        chapterFrom: 5,
        chapterTo: 5,
        episodeId: 'ep2',
        label: 'Remote ep',
      }),
    );
    expect(setActivePage).toHaveBeenCalledWith('structure');
    expect(setFocusIssueTargets).not.toHaveBeenCalled();
  });

  it('"Discuss in workbench" prefills the agent discussion through sendAgentMessage (empty-chip precedent)', async () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    setupStore({
      sendAgentMessage,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'Volume One')] },
        episode_outlines: [makeEpisode('ep1', 0, 'Planned ep', 'p1')],
        scene_graph: graphWithCh0Scene,
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');

    await click(screen.getByRole('button', { name: 'Actions for "Planned ep"' }));
    await click(await screen.findByRole('menuitem', { name: 'Discuss in workbench' }));

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const prefill = (sendAgentMessage as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prefill).toContain('chapter 1');
    expect(prefill).toContain('"Planned ep"');
  });

  it('CR-27: deleting an episode confirms first — cancel is a no-op, confirm projects remove_episode', async () => {
    const updateField = vi.fn();
    setupStore({
      updateField,
      creativeFields: {
        outline: { phases: [makePhase('p1', 'V1')] },
        episode_outlines: [
          makeEpisode('ep1', 0, 'First', 'p1'),
          makeEpisode('ep2', 1, 'Second', 'p1'),
        ],
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');

    await click(screen.getByRole('button', { name: 'Actions for "First"' }));
    await click(await screen.findByRole('menuitem', { name: 'Remove episode' }));
    expect(updateField).not.toHaveBeenCalled();
    await resolveConfirm(false);
    expect(updateField).not.toHaveBeenCalled();

    await click(screen.getByRole('button', { name: 'Actions for "First"' }));
    await click(await screen.findByRole('menuitem', { name: 'Remove episode' }));
    await resolveConfirm(true);
    expect(updateField).toHaveBeenCalledTimes(1);
    const [field, next] = (updateField as any).mock.calls[0];
    expect(field).toBe('episode_outlines');
    expect((next as Array<Record<string, unknown>>).map((e) => e.id)).toEqual(['ep2']);
  });

  it('CR-9: locked episodes disable the delete and discuss items', async () => {
    setupStore({
      fieldMetadata: {
        episode_outlines: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
      },
      creativeFields: {
        outline: { phases: [makePhase('p1', 'V1')] },
        episode_outlines: [makeEpisode('ep1', 0, 'First', 'p1')],
      },
    });
    render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );
    await act(async () => {});
    await openPaneTab('p1', 'episodes');
    await click(screen.getByRole('button', { name: 'Actions for "First"' }));
    expect(await screen.findByRole('menuitem', { name: 'Remove episode' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(await screen.findByRole('menuitem', { name: 'Discuss in workbench' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('F6-sliceA / W11c i18n completeness (outline.* and outlinePage.* keys in both locales)', () => {
  const NEW_KEYS = [
    'outline.moveAbove',
    'outline.moveBelow',
    'outline.moveUpOne',
    'outline.moveDownOne',
    'outline.moveAtTop',
    'outline.moveAtEnd',
    'outline.moveItemAria',
    'outline.addItemAria',
    'outline.emptyPhasesTitle',
    'outline.emptyPhasesBody',
    'outline.episodeStatusPlanned',
    'outline.episodeStatusDrafted',
    'outline.episodeStatusRevised',
    'outline.episodeStatusLocked',
    // CR-9（F6 三层 CR）：集纲行上下文动作（查看对应结构 / 交给工作台讨论）。
    'outline.epContextAria',
    'outline.epViewStructure',
    'outline.epViewStructureUnavailable',
    'outline.epDiscuss',
    'outline.discussEpisodeMessage',
  ];

  for (const locale of ['zh-CN', 'en-US'] as const) {
    it(`${locale}: every listed outline.* key has a label (translate fallback-to-key would expose a bare key name)`, () => {
      for (const key of NEW_KEYS) {
        const label = translate(locale, key);
        expect(label, `${locale} 缺 ${key}`).not.toBe(key);
        expect(label.trim().length).toBeGreaterThan(0);
      }
    });
  }

  it('outlinePage.yaml: zh-CN and en-US have the same key set and the same {placeholders}', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const load = (locale: string) =>
      loadYaml(
        readFileSync(resolve(here, `../src/shared/i18n/${locale}/outline.yaml`), 'utf8'),
      ) as Record<string, unknown>;
    const flatten = (obj: unknown, prefix = ''): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object') Object.assign(out, flatten(v, key));
        else out[key] = String(v);
      }
      return out;
    };
    const zh = flatten(load('zh-CN'));
    const en = flatten(load('en-US'));
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(zh)) {
      expect(vars(zh[key]), key).toEqual(vars(en[key]));
      expect(translate('zh-CN', key), key).not.toBe(key);
    }
  });
});
