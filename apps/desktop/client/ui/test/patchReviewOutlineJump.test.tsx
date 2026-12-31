/**
 * OutlineEditor：one-shot outlineFocusTarget 消费（scrollIntoView + pulse）→ clear；
 * 目标 id 数据中不存在 → 丢弃清空（防死等）。W11c：phase 目标还要选中该阶段并打开详情栏。
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { useOutlineViewStore } from '../src/shared/store/outlineViewStore';

vi.mock('../src/features/editor/TiptapEditor', () => ({
  TiptapEditor: ({ content = '' }: { content?: string }) => (
    <textarea aria-label="Mock Tiptap" value={content} readOnly />
  ),
}));

describe('OutlineEditor：outlineFocusTarget one-shot 消费（OE-5 / D1）', () => {
  let scrollSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    localStorage.clear();
    useAppStore.setState({
      currentProject: { name: 'Demo', path: '/demo', type: 'novel' },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'en-US',
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          phases: [
            { id: 'p1', title: 'Volume One' },
            { id: 'p2', title: 'Volume Two' },
          ],
        },
      },
      fieldMetadata: {},
      fieldUndoStack: [],
      fieldRedoStack: [],
      agentRunStates: {},
      sendAgentMessage: vi.fn(async () => undefined),
      updateField: vi.fn(),
    } as any);
    useOutlineViewStore.setState({
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: null,
      viewMode: 'grid',
      inspectorTarget: null,
      outlineJumpTarget: null,
    });
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = { setting: { syncField: vi.fn(async () => undefined) } };
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({
      outlineFocusTarget: null,
      activePage: 'overview',
    } as any);
    scrollSpy.mockRestore();
  });

  it('phase 目标：选中并打开详情栏 + 滚到目标阶段卡 + 2s pulse + store 清空（等待本地态同步后消费，clear-on-success）', () => {
    useAppStore.setState({ outlineFocusTarget: { section: 'phase', id: 'p2' } } as any);
    const { container } = render(<OutlineEditor />);
    const anchor = container.querySelector('#outline-anchor-phase-p2') as HTMLElement;
    expect(anchor).toBeTruthy();
    expect(anchor.className).toContain('outline-pulse');
    expect(anchor.className).toContain('is-selected');
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(anchor);
    expect(useAppStore.getState().outlineFocusTarget).toBeNull();
    expect(useOutlineViewStore.getState().outlineView).toMatchObject({
      selectedPhaseId: 'p2',
      detailOpen: true,
    });
    expect(container.querySelector('[data-phase-detail]')?.getAttribute('data-phase-pane-id')).toBe(
      'p2',
    );
  });

  it('turningPoints 目标：滚到转折点区并清空', () => {
    useAppStore.setState({ outlineFocusTarget: { section: 'turningPoints' } } as any);
    const { container } = render(<OutlineEditor />);
    const section = container.querySelector('#outline-anchor-turning-points') as HTMLElement;
    expect(section).toBeTruthy();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(section.className).toContain('outline-pulse');
    expect(useAppStore.getState().outlineFocusTarget).toBeNull();
  });

  it('core 目标：滚到故事核心并脉冲，不开详情栏', () => {
    useAppStore.setState({ outlineFocusTarget: { section: 'core' } } as any);
    const { container } = render(<OutlineEditor />);
    expect(container.querySelector('#outline-anchor-core')!.className).toContain('outline-pulse');
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-phase-detail]')).toBeNull();
    expect(useAppStore.getState().outlineFocusTarget).toBeNull();
  });

  it('目标卷 id 不在数据中（被并发编辑删掉）→ 丢弃清空，不滚动、不开栏', () => {
    useAppStore.setState({ outlineFocusTarget: { section: 'phase', id: 'p-gone' } } as any);
    const { container } = render(<OutlineEditor />);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().outlineFocusTarget).toBeNull();
    expect(container.querySelector('[data-phase-detail]')).toBeNull();
  });
});
