// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  episodeOutlinesSchema,
  sceneGraphSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { act } from 'react';
import { StructurePage } from '../src/features/structure/StructurePage';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

function parseGraph(raw: unknown): SceneGraph {
  return sceneGraphSchema.parse(raw);
}

function syncGraph(): SceneGraph {
  return parseGraph({
    lines: [
      { id: 'l_main', name: '主线', topology_role: 'converging', is_main_thread: true },
      { id: 'l_side', name: '副线', topology_role: 'side' },
    ],
    nodes: [
      {
        id: 's_multi',
        lineTags: ['l_main', 'l_side'],
        storyTime: 2,
        role: 'core-anchor',
        presentationOrder: { chapter: 0, pos: 0 },
        title: '双线交汇场景',
      },
      {
        id: 's_plain',
        lineTags: ['l_main'],
        storyTime: 1,
        role: 'normal',
        presentationOrder: { chapter: 0, pos: 1 },
        title: '单线场景',
      },
      {
        id: 's_cross',
        lineTags: ['l_main'],
        storyTime: 3,
        role: 'normal',
        presentationSpans: [
          { episodeId: 'e0', pos: 2 },
          { episodeId: 'e1', pos: 0 },
        ],
        presentationOrder: { chapter: 0, pos: 2 },
        title: '跨章续卡场景',
      },
    ],
    edges: [],
  });
}

describe('selectedNodeId cross-instance sync (StructurePage v3 stream)', () => {
  beforeEach(() => {
    runProjectResets();
    useAppStore.setState({
      creativeFields: {
        scene_graph: syncGraph(),
        episode_outlines: episodeOutlinesSchema.parse([
          { id: 'e0', index: 0, title: '第一章' },
          { id: 'e1', index: 1, title: '第二章' },
        ]),
      },
      resolvedLocale: 'zh-CN',
    } as never);
    useStructureStore.setState({
      activeTab: 'stream',
      streamViewMode: 'tracks',
      selectedNodeId: null,
    });
  });
  afterEach(() => cleanup());

  it('programmatic selection highlights primary + continuation cards and opens SceneDetailPane', () => {
    const { container } = render(<StructurePage />);
    act(() => {
      useStructureStore.getState().setSelectedNodeId('s_cross');
    });
    expect(
      container.querySelectorAll('.stream-card--selected[data-node-id="s_cross"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('.stream-cont-card--selected[data-node-id="s_cross"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-scene-detail="pane"]')?.getAttribute('data-scene-id'),
    ).toBe('s_cross');
    expect(
      container
        .querySelector('[data-node-id="s_plain"]')
        ?.classList.contains('stream-card--selected'),
    ).toBe(false);
  });

  it('clicking cards switches selectedNodeId cleanly between convergence and plain scenes', () => {
    const { container } = render(<StructurePage />);
    fireEvent.click(container.querySelector('[data-node-id="s_plain"]')!);
    expect(useStructureStore.getState().selectedNodeId).toBe('s_plain');
    expect(container.querySelectorAll('.stream-card--selected')).toHaveLength(1);

    fireEvent.click(container.querySelector('[data-node-id="s_multi"]')!);
    expect(useStructureStore.getState().selectedNodeId).toBe('s_multi');
    expect(
      container.querySelectorAll('.stream-card--selected[data-node-id="s_multi"]'),
    ).toHaveLength(1);
  });

  it('deselect clears card selection and closes SceneDetailPane', () => {
    const { container } = render(<StructurePage />);
    act(() => {
      useStructureStore.getState().setSelectedNodeId('s_cross');
    });
    expect(container.querySelector('[data-scene-detail="pane"]')).not.toBeNull();
    act(() => {
      useStructureStore.getState().setSelectedNodeId(null);
    });
    expect(container.querySelectorAll('.stream-card--selected')).toHaveLength(0);
    expect(container.querySelectorAll('.stream-cont-card--selected')).toHaveLength(0);
    expect(container.querySelector('[data-scene-detail="pane"]')).toBeNull();
  });
});
