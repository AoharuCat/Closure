// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  sceneGraphSchema,
  type SceneGraph,
} from '@closure/shared-contracts';
import { StructurePage } from '../src/features/structure/StructurePage';
import { useTourStore } from '../src/features/tour/tourStore';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const EPISODES = () =>
  episodeOutlinesSchema.parse(
    Array.from({ length: 8 }, (_, i) => ({
      id: `e${i}`,
      index: i,
      title: `第${i + 1}章`,
      phase_ref: i < 4 ? 'ph1' : 'ph2',
    })),
  );

function graph(): SceneGraph {
  return sceneGraphSchema.parse({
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
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's3',
        lineTags: ['l1'],
        storyTime: 3,
        role: 'normal',
        presentationOrder: { chapter: 5, pos: 0 },
      },
    ],
    edges: [],
  });
}

const OUTLINE = {
  phases: [
    { id: 'ph1', title: 'Volume 1' },
    { id: 'ph2', title: 'Volume 2' },
  ],
};

function seed() {
  runProjectResets();
  useTourStore.setState({ active: false, stepIndex: 0 });
  useAppStore.setState({
    creativeFields: {
      scene_graph: graph(),
      episode_outlines: EPISODES(),
      outline: OUTLINE,
    },
    resolvedLocale: 'zh-CN',
  } as never);
}

describe('StructureToolbar v3 (4-Tab header + StreamToolbar)', () => {
  beforeEach(() => seed());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders a single 4-Tab header TabList and opens MacroReviewDrawer on click', () => {
    const { container } = render(<StructurePage />);
    const headerTabLists = container.querySelectorAll(
      '[data-testid="structure-v3-header"] [role="tablist"]',
    );
    expect(headerTabLists).toHaveLength(1);
    expect(container.querySelector('[data-structure-tab="stream"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="flow"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="time"]')).not.toBeNull();
    expect(container.querySelector('[data-structure-tab="promises"]')).not.toBeNull();

    const macroBtn = container.querySelector(
      '[data-action="open-macro-review"]',
    ) as HTMLButtonElement;
    expect(macroBtn).not.toBeNull();
    fireEvent.click(macroBtn);
    expect(useStructureStore.getState().macroReviewOpen).toBe(true);
  });

  it('filters StreamScoreView by volume scope via StreamToolbar', () => {
    const { container } = render(<StructurePage />);
    const volSelect = container.querySelector(
      '[data-testid="stream-subbar"] select',
    ) as HTMLSelectElement;
    expect(volSelect).not.toBeNull();
    expect(Array.from(volSelect.options).map((o) => o.textContent)).toContain('Volume 1');
    expect(Array.from(volSelect.options).map((o) => o.textContent)).toContain('Volume 2');

    fireEvent.change(volSelect, { target: { value: 'ph2' } });
    expect(container.querySelector('[data-stream-volume="ph2"]')).not.toBeNull();
    expect(container.querySelector('[data-stream-volume="ph1"]')).toBeNull();
  });

  it('switches between multi-track score and birds-eye ribbon mode', () => {
    const { container } = render(<StructurePage />);
    expect(screen.getByTestId('stream-score-view')).toBeTruthy();

    fireEvent.click(container.querySelector('[data-stream-mode="ribbon"]')!);
    expect(screen.getByTestId('stream-ribbon-view')).toBeTruthy();
    expect(useStructureStore.getState().streamViewMode).toBe('ribbon');
  });

  it('opens pending staging tray drawer from StreamToolbar', () => {
    const { container } = render(<StructurePage />);
    fireEvent.click(container.querySelector('[data-action="stream-pending-tray"]')!);
    expect(useStructureStore.getState().pendingTrayOpen).toBe(true);
  });
});
