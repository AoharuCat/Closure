// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SceneGraph } from '@closure/shared-contracts/renderer';
import { useAppStore } from '../src/shared/store/appStore';
import { useMacroReviewStore } from '../src/shared/store/macroReviewStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { FlowWorkbenchTab } from '../src/features/structure/tabs/FlowWorkbenchTab';
import { formatEmotionChipLabel } from '../src/features/structure/tabs/EmotionRowEditor';
import { LiteraryTimeTab } from '../src/features/structure/tabs/LiteraryTimeTab';

const makeGraph = (): SceneGraph => ({
  lines: [
    {
      id: 'line-main',
      name: '主线',
      color: '#4466aa',
      topology: 'main',
    } as SceneGraph['lines'][number],
  ],
  nodes: [
    {
      id: 'sc-1',
      title: '夜雨初遇',
      lineTags: ['line-main'],
      episodeId: 'ep-1',
      placement: { status: 'scheduled', episodeIds: ['ep-1'] },
      assetRefs: ['char-lin'],
      literaryTime: {
        tier: 1,
        anchorEvent: '火夜脱逃',
        dayOffset: 2,
        timeOfDay: '深夜',
        rawLabel: '火夜脱逃后第2日深夜',
        orderKey: 290,
        lockedByAuthor: false,
      },
    } as SceneGraph['nodes'][number],
    {
      id: 'sc-2',
      title: '旧港秘语',
      lineTags: ['line-main'],
      episodeId: 'ep-2',
      placement: { status: 'scheduled', episodeIds: ['ep-2'] },
      storyTimeLabel: '深秋薄暮',
    } as SceneGraph['nodes'][number],
    {
      id: 'sc-3',
      title: '拂晓立约',
      lineTags: ['line-main'],
      episodeId: 'ep-3',
      placement: { status: 'scheduled', episodeIds: ['ep-3'] },
      timePlanRef: { planId: 'plan-1' },
      storyTimeLabel: '纪元元年春分',
    } as SceneGraph['nodes'][number],
  ],
  edges: [],
});

const makeEpisodes = (count = 6) =>
  Array.from({ length: count }, (_, idx) => ({
    id: `ep-${idx + 1}`,
    index: idx,
    title: `章节 ${idx + 1}`,
  }));

const seedStore = (overrides?: {
  sceneGraph?: SceneGraph;
  episodes?: ReturnType<typeof makeEpisodes>;
}) => {
  const graph = overrides?.sceneGraph ?? makeGraph();
  const episodes = overrides?.episodes ?? makeEpisodes(6);
  const saveSceneGraph = vi.fn(async (next: SceneGraph) => {
    useAppStore.setState((s) => ({
      sceneGraphCommitted: s.sceneGraphCommitted ? { ...s.sceneGraphCommitted, graph: next } : null,
      creativeFields: { ...s.creativeFields, scene_graph: next },
    }));
    return true;
  });
  const updateField = vi.fn((field: string, value: unknown) => {
    useAppStore.setState((s) => ({
      creativeFields: { ...s.creativeFields, [field]: value },
    }));
  });

  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-flow-test',
      name: 'Flow Test',
      path: 'C:/tmp/flow-test',
      createdAt: '',
      updatedAt: '',
    } as ReturnType<typeof useAppStore.getState>['currentProject'],
  });
  useAppStore.setState({
    sceneGraphWritePending: false,
    sceneGraphCommitted: {
      source: {
        work: { namespace: 'project', workId: 'proj-flow-test' },
        revision: '1',
        contentHash: 'hash-1',
      },
      graph,
    } as ReturnType<typeof useAppStore.getState>['sceneGraphCommitted'],
    creativeFields: {
      scene_graph: graph,
      episode_outlines: episodes,
      asset_cards: [{ id: 'char-lin', name: '林青', type: 'character' }],
      creative_brief: { author_taste_profile: { writingOrientation: 'living_human_default' } },
      emotion_curve: {
        unit: 'scene',
        points: [
          {
            refId: 'sc-1',
            sceneMood: '冷峻蓄压',
            sceneVad: { v: -0.6, a: 0.5, d: -0.2 },
            characters: [],
            authorPulse: 'craft',
          },
          ...Array.from({ length: 5 }, (_, idx) => ({
            refId: `ep-${idx + 2}`,
            sceneMood: '稳步推进',
            characters: [],
            authorPulse: 'craft',
          })),
        ],
        emotional_promises: ['先抑后扬'],
        catharsis_points: ['ep-2', 'ep-4'],
      },
      pacing_curve: {
        unit: 'episode',
        points: [
          {
            refId: 'ep-1',
            intensity: 8,
            informationDensity: 6,
            actionLevel: 7,
            recoveryLevel: 3,
          },
        ],
        risks: [],
      },
      info_release_map: {
        entries: [
          {
            id: 'info-legacy',
            sceneRef: 'episode:ep-1',
            episodeId: 'ep-1',
            reveal: ['雨夜信物'],
            withhold: ['真名'],
            directive: {
              mode: 'sustain_unknown',
              actions: ['withhold'],
              forbiddenMoves: ['不得揭晓幕后'],
              target: '信物来源',
            },
          },
        ],
        version: 1,
        updatedBy: 'user',
      },
    },
    saveSceneGraph,
    updateField,
  });

  useMacroReviewStore.setState({
    items: [],
    pulsePreview: {
      persisted: false,
      backfillProgress: { done: 1, total: 1 },
      report: {
        reviewId: 'rev-1',
        projectId: 'proj-flow-test',
        scopeLevel: 'unit',
        targetId: 'u-1',
        milestoneIncluded: false,
        startChapterOrder: 0,
        endChapterOrder: 5,
        chapterSetSha256: 'abc',
        ratingScope: 'general',
        status: 'completed',
        stale: false,
        layer1: {
          chapterCount: 6,
          craftRatio: 1,
          indulgentRatio: 0,
          coldCraftStreak: 6,
          findings: [],
          metrics: {},
        },
        layer2: {
          readingPullSummary: 'good',
          chapterPulses: [{ chapterId: 'ep-1', order: 0, pullScore: 4.5, note: '悬念钩子足' }],
          coreTasteFulfillment: 'ok',
          livingHumanVsCraftAssessment: 'ok',
          dualEmotionFlowAssessment: 'ok',
          highlights: [],
          skipRiskRanges: [],
        },
        conflicts: [],
        handoff: { autoFacts: [], proposedMandates: [] },
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    } as ReturnType<typeof useMacroReviewStore.getState>['pulsePreview'],
  });
  useStructureStore.setState({ selectedNodeId: null });
  return { saveSceneGraph, updateField };
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('FlowWorkbenchTab (Tab 2)', () => {
  it('resolves mixed scene-unit emotion & episode-unit pacing without dropping points, flags cold streak, and edits authorPulse', () => {
    const { updateField } = seedStore();
    const onSelectScene = vi.fn();
    render(<FlowWorkbenchTab onSelectScene={onSelectScene} />);

    // Both sc-1 emotion point (under unit:'scene') and ep-1 pacing point render on chapter 1
    expect(screen.getByText('冷峻蓄压')).toBeTruthy();
    expect(screen.getByText(/强 8/)).toBeTruthy();
    expect(screen.getByText(/追读 4\.5/)).toBeTruthy();
    expect(screen.getByTestId('cold-craft-alert')).toBeTruthy();
    // Catharsis points map internal episode IDs to localized chapter labels & bar value sits outside bar track
    expect(screen.queryByText('ep-2')).toBeNull();
    expect(screen.queryByText('ep-4')).toBeNull();
    expect(screen.getByText('第 2 章 · 章节 2')).toBeTruthy();
    expect(formatEmotionChipLabel('ep-0', [], (_, f) => f)).toBe('ep-0');
    const barVal = document.querySelector('.ep-bar-val');
    expect(barVal?.parentElement?.classList.contains('ep-bar-row')).toBe(true);
    expect(barVal?.closest('.ep-bar-outer')).toBeNull();

    fireEvent.click(screen.getByTestId('emotion-edit-ep-1'));
    fireEvent.click(screen.getByTestId('emotion-pulse-ep-1-obsessed'));

    expect(updateField).toHaveBeenCalledWith(
      'emotion_curve',
      expect.objectContaining({
        unit: 'scene',
        points: expect.arrayContaining([
          expect.objectContaining({ refId: 'sc-1', authorPulse: 'obsessed' }),
        ]),
      }),
    );
  });

  it('switches to InfoReleaseMatrixPanel, sanitizes legacy episode: anchor to chapter-plan:, adds & edits entries', async () => {
    const { updateField, saveSceneGraph } = seedStore();
    const onSelectScene = vi.fn();
    render(<FlowWorkbenchTab onSelectScene={onSelectScene} />);

    fireEvent.click(screen.getByTestId('flow-subtab-infogap'));
    expect(screen.getByTestId('info-release-matrix-panel')).toBeTruthy();
    expect(screen.getByText('chapter-plan:ep-1')).toBeTruthy();
    expect(screen.queryByText('episode:ep-1')).toBeNull();
    expect(screen.queryByText('sustain_unknown')).toBeNull();
    expect(screen.getAllByText('悬疑未知').length).toBeGreaterThan(0);
    expect(screen.getByTestId('cognitive-evidence-rail')).toBeTruthy();

    fireEvent.click(screen.getByTestId('infogap-add-btn'));
    expect(updateField).toHaveBeenCalledWith(
      'info_release_map',
      expect.objectContaining({
        entries: expect.arrayContaining([expect.objectContaining({ sceneRef: 'sc-1' })]),
      }),
    );
    await waitFor(() => expect(saveSceneGraph).toHaveBeenCalled());

    // Typing comma-separated entries preserves full draft until blur
    fireEvent.click(screen.getByTestId('infogap-edit-info-legacy'));
    const revealInput = screen.getByTestId('infogap-reveal-info-legacy') as HTMLInputElement;
    fireEvent.change(revealInput, { target: { value: '线索A， 线索B, 线索C' } });
    expect(revealInput.value).toBe('线索A， 线索B, 线索C');
    fireEvent.blur(revealInput);
    expect(updateField).toHaveBeenLastCalledWith(
      'info_release_map',
      expect.objectContaining({
        entries: expect.arrayContaining([
          expect.objectContaining({
            id: 'info-legacy',
            reveal: ['线索A', '线索B', '线索C'],
          }),
        ]),
      }),
    );
  });
  it('filters adult-restricted characters out of emotion point character lists under public_only', () => {
    seedStore();
    useAppStore.setState((s) => ({
      creativeFields: {
        ...s.creativeFields,
        asset_cards: [
          { id: 'char-lin', name: '林青', type: 'character', ratingScope: 'general' },
          { id: 'char-secret', name: '隐秘角色', type: 'character', ratingScope: 'adult_only' },
        ],
        emotion_curve: {
          unit: 'episode',
          points: [
            {
              refId: 'ep-1',
              sceneMood: '试探',
              characters: [
                { characterId: 'char-lin', emotion: '警觉' },
                { characterId: 'char-secret', emotion: '越界' },
              ],
            },
          ],
          emotional_promises: [],
          catharsis_points: [],
        },
      },
    }));

    render(<FlowWorkbenchTab onSelectScene={vi.fn()} />);
    expect(screen.getByText('1 角色情绪')).toBeTruthy();
    fireEvent.click(screen.getByTestId('emotion-edit-ep-1'));
    expect(screen.getByText(/char-lin: 警觉/)).toBeTruthy();
    expect(screen.queryByText(/char-secret/)).toBeNull();
  });
});

describe('LiteraryTimeTab (Tab 3)', () => {
  it('groups all scenes across three tiers, toggles lockedByAuthor without literaryTime.timePlanRef, and opens CalendarRulesDialog', async () => {
    const { saveSceneGraph } = seedStore();
    const onSelectScene = vi.fn();
    render(<LiteraryTimeTab onSelectScene={onSelectScene} />);

    expect(screen.getByTestId('literary-time-tab')).toBeTruthy();
    expect(screen.getByText('夜雨初遇')).toBeTruthy();
    expect(screen.getByText('旧港秘语')).toBeTruthy();
    expect(screen.getByText('拂晓立约')).toBeTruthy();
    expect(document.querySelector('[data-time-group="t1-2"]')).toBeTruthy();
    expect(document.querySelector('[data-time-group="tier-2"]')).toBeTruthy();
    expect(document.querySelector('[data-time-group="tier-3"]')).toBeTruthy();
    // External spine column sits outside the bordered card
    const firstCard = document.querySelector('[data-lit-scene="sc-1"]');
    expect(firstCard?.parentElement?.querySelector('.lit-time-spine')).toBeTruthy();
    expect(firstCard?.querySelector('.lit-time-spine')).toBeNull();

    fireEvent.click(screen.getByText('夜雨初遇'));
    expect(onSelectScene).toHaveBeenCalledWith('sc-1');

    const lockSwitch = screen.getByTestId('time-lock-sc-3');
    fireEvent.click(lockSwitch);
    await waitFor(() => expect(saveSceneGraph).toHaveBeenCalled());
    const savedGraph = saveSceneGraph.mock.calls.at(-1)?.[0] as SceneGraph;
    const sc3 = savedGraph.nodes.find((n) => n.id === 'sc-3');
    expect(sc3?.literaryTime?.lockedByAuthor).toBe(true);
    expect(Object.hasOwn(sc3?.literaryTime ?? {}, 'timePlanRef')).toBe(false);

    fireEvent.click(screen.getByTestId('open-calendar-rules-btn'));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
  });
});
