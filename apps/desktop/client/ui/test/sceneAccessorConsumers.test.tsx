import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  findFirstSceneIdForChapter,
  projectEpisodeInfoGapUpdate,
  resolveEpisodeInfoGapEntry,
} from '../src/features/editor/outlinePanelModel';
import {
  EpisodeLocationChip,
  getEffectiveEpisodeLocationRef,
} from '../src/features/outline/PhaseEpisodes';
import { ForeshadowFooterBar } from '../src/features/cocreation/ForeshadowFooterBar';
import { useAppStore } from '../src/shared/store/appStore';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('outlinePanelModel single-source anchors', () => {
  it('writes canonical chapter-plan:<epId> and reads/upgrades legacy episode:<epId>', () => {
    const legacy = {
      version: 1,
      updatedBy: 'user' as const,
      entries: [
        {
          id: 'info-ep-ep1',
          sceneRef: 'episode:ep1',
          episodeId: 'ep1',
          directive: { mode: 'sustain_unknown' as const, actions: ['withhold' as const] },
        },
      ],
    };
    expect(resolveEpisodeInfoGapEntry(legacy, 'ep1')?.id).toBe('info-ep-ep1');

    const upgraded = projectEpisodeInfoGapUpdate(legacy, 'ep1', 'protagonist_advantage');
    expect(upgraded.entries[0]?.sceneRef).toBe('chapter-plan:ep1');
    expect(upgraded.entries[0]?.episodeId).toBe('ep1');

    const created = projectEpisodeInfoGapUpdate(undefined, 'ep2', 'sustain_unknown');
    expect(created.entries[0]?.sceneRef).toBe('chapter-plan:ep2');
    expect(created.entries[0]?.episodeId).toBe('ep2');
  });

  it('finds first scene using placement and ignores unscheduled/sentinel nodes', () => {
    const graph = {
      nodes: [
        {
          id: 's-unsched',
          placement: { status: 'unscheduled' },
          presentationOrder: { chapter: 0, pos: 0 },
        },
        { id: 's-sentinel', presentationOrder: { chapter: 999_999, pos: 0 } },
        {
          id: 's-placed',
          placement: { status: 'scheduled', episodeIds: ['ep-0'] },
          presentationOrder: { chapter: 5, pos: 2 },
        },
      ],
    };
    const episodes = [
      {
        id: 'ep-0',
        index: 0,
        title: 'Ch1',
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        dependsOn: [],
        status: 'planned' as const,
      },
    ];
    expect(findFirstSceneIdForChapter(graph, 0, episodes)).toBe('s-placed');
    expect(findFirstSceneIdForChapter(graph, 999_999, episodes)).toBeNull();
  });
});

describe('PhaseEpisodes location CAS and single-source resolution', () => {
  beforeEach(() => {
    useAppStore.setState({
      currentProject: { name: 'Demo', path: '/demo', type: 'novel' },
      resolvedLocale: 'zh-CN',
      fieldMetadata: {},
      creativeFields: {},
      sceneGraphCommitted: null,
    } as never);
  });

  it('prefers locationIds over legacy location_refs and saves via saveSceneGraph preserving narrativeTime', () => {
    const graphWithPlan = {
      version: 2,
      narrativeTime: { version: 1, calendar: { unit: 'day' }, plans: [] },
      lines: [],
      edges: [],
      nodes: [
        {
          id: 's1',
          title: 'Scene 1',
          placement: { status: 'scheduled', episodeIds: ['ep-1'] },
          locationIds: ['loc-primary'],
          location_refs: ['loc-legacy'],
          lineTags: [],
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: [],
        },
      ],
    };
    const episodes = [
      {
        id: 'ep-1',
        index: 0,
        title: 'Ch1',
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        dependsOn: [],
        status: 'planned' as const,
      },
    ];
    expect(getEffectiveEpisodeLocationRef(episodes[0]!, graphWithPlan, '/demo', episodes)).toBe(
      'loc-primary',
    );

    const saveSceneGraph = vi.fn(async () => true);
    const updateField = vi.fn();
    useAppStore.setState({
      creativeFields: {
        scene_graph: graphWithPlan,
        episode_outlines: episodes,
        asset_cards: [{ id: 'loc-new', type: 'location', name: 'New Hall' }],
      },
      sceneGraphCommitted: {
        graph: graphWithPlan,
        source: { kind: 'project-yaml', revision: '1', contentHash: 'a'.repeat(64) },
      },
      saveSceneGraph,
      updateField,
    } as never);

    render(<EpisodeLocationChip episode={episodes[0]!} projectPath="/demo" locked={false} t={t} />);
    fireEvent.click(screen.getByTestId('ep-location-chip-ep-1'));
    fireEvent.change(screen.getByTestId('ep-location-select-ep-1'), {
      target: { value: 'loc-new' },
    });

    expect(updateField).not.toHaveBeenCalled();
    expect(saveSceneGraph).toHaveBeenCalledTimes(1);
    const saved = saveSceneGraph.mock.calls[0]?.[0] as typeof graphWithPlan;
    expect(saved.narrativeTime).toEqual(graphWithPlan.narrativeTime);
    expect(saved.nodes[0]?.locationIds).toEqual(['loc-new']);
    expect(saved.nodes[0]?.location_refs).toEqual(['loc-new']);
  });
});

describe('ForeshadowFooterBar refresh on promise_registry update', () => {
  it('re-queries reminder and clears overdue alert when promise_registry updates', async () => {
    const getForeshadowFooterReminder = vi
      .fn()
      .mockResolvedValueOnce({
        overdueCount: 1,
        dueSoonCount: 0,
        activeInfoGapCount: 0,
        topItemId: 'p1',
        topItemTitle: 'Blade',
        topItemKind: 'foreshadow',
        line: '',
      })
      .mockResolvedValueOnce({
        overdueCount: 0,
        dueSoonCount: 0,
        activeInfoGapCount: 0,
        topItemId: null,
        topItemTitle: null,
        topItemKind: null,
        line: '',
      });
    const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      world: {
        getForeshadowFooterReminder,
        getForeshadowGantt: vi.fn(),
        upsertForeshadowItem: vi.fn(),
        buildVolumeRetrospective: vi.fn(),
        getNextVolumeOpeningContext: vi.fn(),
        auditChapterPov: vi.fn(),
      },
    };
    try {
      useAppStore.setState({
        currentProject: { name: 'Demo', path: '/demo', projectId: 'proj-1', type: 'novel' },
        resolvedLocale: 'zh-CN',
        creativeFields: { promise_registry: { promises: [{ id: 'p1', status: 'open' }] } },
      } as never);

      render(<ForeshadowFooterBar currentChapterOrder={3} onOpenGantt={vi.fn()} />);
      await waitFor(() => expect(getForeshadowFooterReminder).toHaveBeenCalledTimes(1));

      useAppStore.setState({
        creativeFields: { promise_registry: { promises: [{ id: 'p1', status: 'fulfilled' }] } },
      } as never);
      await waitFor(() => expect(getForeshadowFooterReminder).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('foreshadow-footer-text').textContent).not.toContain('Blade');
    } finally {
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
    }
  });
});
