import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterAssetCard } from '@closure/shared-contracts';
import { buildCharacterLoreIndex } from '../src/features/editor/characterLoreHoverExtension';
import { EditorHoverLoreTooltip } from '../src/features/editor/EditorHoverLoreTooltip';
import { EightChapterPacingChart } from '../src/features/writing/referenceDrawer/EightChapterPacingChart';
import { InfoReleaseForbiddenCard } from '../src/features/writing/referenceDrawer/InfoReleaseForbiddenCard';
import { StyleExemplarAndPreferencesCard } from '../src/features/writing/referenceDrawer/StyleExemplarAndPreferencesCard';
import { DirectorReferenceTab } from '../src/features/writing/referenceDrawer/DirectorReferenceTab';
import { useAppStore } from '../src/shared/store/appStore';
import type { ExtendedNovelChapterMeta } from '../src/features/writing/referenceDrawer/referenceDrawerProjections';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

const { loadStyleMock, hindsightListMock } = vi.hoisted(() => ({
  loadStyleMock: vi.fn(),
  hindsightListMock: vi.fn(),
}));

vi.mock('../src/shared/api/styleExemplarsApi', () => ({
  hasStyleExemplarsBridge: () => true,
  loadProjectStyleExemplarLibrary: loadStyleMock,
}));
vi.mock('../src/shared/api/hindsightApi', () => ({
  hasHindsightBridge: () => true,
  hindsightApi: { list: hindsightListMock },
}));

const tEcho = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

const makeChapter = (idx: number, wordCount = 2400): ExtendedNovelChapterMeta => ({
  id: `ch-${idx}`,
  title: `Chapter ${idx}`,
  sortOrder: idx - 1,
  status: 'draft',
  displayNumber: String(idx),
  episodeId: `ep-${idx}`,
  sections: [{ id: `s-${idx}`, sortOrder: 0, contentFile: `ch-${idx}.md`, wordCount }],
});

const makeReference = (overrides: Partial<ChapterAlignedReferenceResult> = {}) =>
  ({
    hasActiveChapter: true,
    chapterInfo: {
      chapterId: 'ch-2',
      mainlineOrdinal: 2,
      timelinePosition: 2,
      displayNumber: '2',
      chapterKind: 'mainline',
      distributionMode: 'public_platform',
      canonMemoryPolicy: 'facts_only_sanitized',
    },
    horizonMode: 'pre_chapter_baseline',
    setHorizonMode: vi.fn(),
    maxChapterOrdinal: 1,
    maxTimelinePosition: 1,
    dualTrackSanitizedActive: false,
    fullCanonMergeActive: false,
    inSceneCount: 1,
    alignedCharacters: [
      {
        id: 'char-a',
        name: '林远',
        lockMode: 'unlocked',
        inText: true,
        inOutline: true,
        matchedTerms: ['林远'],
        stateAtHorizon: '尚在疑虑中',
        isSanitizedFromInterlude: false,
        masquerades: [],
        agendaSubtext: {
          tier: 'S',
          publicStance: '维持表面平静',
          privateScheme: '暗中核对旧信',
          blindSpots: ['不知密室已被开启'],
          localSuperiorityCards: [],
        },
      },
    ],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [],
    pendingPromises: [{ id: 'p-1', content: '旧钥匙的来源', kind: 'planted' }],
    activeGuardrails: [],
    writingRules: {},
    chapterOverrides: {},
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    effectiveRulesSummary: {
      bookDistributionProfile: 'public_serialized',
      povMode: 'limited_single',
      cameraDistance: 'close',
      eventSpeed: 'balanced',
      expansion: 'normal',
      endingDiscipline: 'hook_forward',
      fiveStageStyle: {},
      hasChapterOverrides: false,
      overrideCount: 0,
    },
    updateChapterOverrides: vi.fn(),
    togglePinnedCard: vi.fn(),
    togglePinnedPromise: vi.fn(),
    reloadWritingRules: vi.fn(),
    ...overrides,
  }) as unknown as ChapterAlignedReferenceResult;

describe('Director reference visualizations', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('highlights only the current chapter bar and triggers onSelectChapter on click', () => {
    const onSelectChapter = vi.fn();
    const chapters = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => makeChapter(i, i * 300));
    render(
      <EightChapterPacingChart
        chapters={chapters}
        activeChapterId="ch-5"
        pacingCurve={{ points: [{ refId: 'ch-5', intensity: 8 }] }}
        emotionCurve={{ points: [{ refId: 'ch-5', sceneMood: '紧张对峙' }] }}
        onSelectChapter={onSelectChapter}
        t={tEcho}
      />,
    );
    expect(screen.getByTestId('pacing-bar-ch-5')).toHaveAttribute('data-current', 'true');
    expect(screen.getByTestId('pacing-bar-ch-4')).toHaveAttribute('data-current', 'false');
    expect(screen.getByTestId('director-pacing-current-meta')).toHaveTextContent('紧张对峙');
    fireEvent.click(screen.getByTestId('pacing-bar-ch-4'));
    expect(onSelectChapter).toHaveBeenCalledWith('ch-4');
  });

  it('filters adult-only info release entries on public track and stays silent when empty', () => {
    const ch = makeChapter(2);
    const entries = [
      {
        id: 'pub-1',
        sceneRef: 'ch-2',
        episodeId: 'ep-2',
        withhold: ['幕后主使真名'],
        dramaticIrony: ['信封已被调包'],
      },
      {
        id: 'r18-1',
        sceneRef: 'ch-2',
        episodeId: 'ep-2',
        ratingScope: 'adult_only',
        withhold: ['PRIVATE_ADULT_SECRET'],
      },
      { id: 'other-ep', sceneRef: 'ch-9', episodeId: 'ep-9', withhold: ['FUTURE_SPOILER'] },
    ];
    const { rerender, container } = render(
      <InfoReleaseForbiddenCard
        activeChapter={ch}
        activeSuppressions={[]}
        allowAdult={false}
        infoReleaseMap={{ entries }}
        t={tEcho}
      />,
    );
    const card = screen.getByTestId('director-info-release-card');
    expect(card).toHaveTextContent('幕后主使真名');
    expect(card).toHaveTextContent('信封已被调包');
    expect(card).not.toHaveTextContent('PRIVATE_ADULT_SECRET');
    expect(card).not.toHaveTextContent('FUTURE_SPOILER');
    rerender(
      <InfoReleaseForbiddenCard
        activeChapter={ch}
        activeSuppressions={[]}
        allowAdult={false}
        infoReleaseMap={{ entries: [] }}
        t={tEcho}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('makes zero external reads in 00000 sandbox mode and filters adult_only items on public track', async () => {
    const { rerender } = render(
      <StyleExemplarAndPreferencesCard
        projectPath="C:/demo/00000"
        isSandbox
        allowAdult={false}
        t={tEcho}
      />,
    );
    expect(screen.getByTestId('director-style-sandbox-notice')).toBeInTheDocument();
    expect(loadStyleMock).not.toHaveBeenCalled();
    expect(hindsightListMock).not.toHaveBeenCalled();
    const baseEx = {
      excerptText: 'x'.repeat(120),
      pinned: true,
      excluded: false,
      charCount: 120,
      sceneType: 'dialogue',
      secondarySceneTypes: [],
      moodTags: [],
      origin: 'manual',
    };
    loadStyleMock.mockResolvedValue({
      ok: true,
      hiddenByTrack: false,
      library: {
        exemplars: [
          {
            ...baseEx,
            id: 'ex-pub',
            title: '冷雨对谈',
            craftNote: '克制对话节奏',
            score: 90,
            ratingScope: 'general',
          },
          {
            ...baseEx,
            id: 'ex-r18',
            title: 'ADULT_EXEMPLAR_HIDDEN',
            score: 99,
            ratingScope: 'adult_only',
          },
        ],
      },
    });
    hindsightListMock.mockResolvedValue({
      sandboxShortCircuited: false,
      effectiveAllowAdult: true,
      directives: [
        { directiveId: 'd1', status: 'active', content: '多用短句', ratingScope: 'general' },
        {
          directiveId: 'd2',
          status: 'active',
          content: 'ADULT_DIR_HIDDEN',
          ratingScope: 'adult_only',
        },
      ],
      activeUnits: [],
      supersededUnits: [],
      mentalModels: [],
      selfEvolutionLedger: [],
      timeline: [],
    });
    rerender(
      <StyleExemplarAndPreferencesCard
        projectPath="C:/books/real"
        isSandbox={false}
        allowAdult={false}
        t={tEcho}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('director-exemplars-list')).toHaveTextContent('冷雨对谈'),
    );
    expect(screen.getByTestId('director-style-prefs-card')).not.toHaveTextContent(
      'ADULT_EXEMPLAR_HIDDEN',
    );
    expect(screen.getByTestId('director-preferences-list')).toHaveTextContent('多用短句');
    expect(screen.getByTestId('director-preferences-list')).not.toHaveTextContent(
      'ADULT_DIR_HIDDEN',
    );
  });

  it('renders DirectorReferenceTab slots and overlays cognition blindspots in hover tooltip', () => {
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    render(
      <DirectorReferenceTab
        reference={makeReference()}
        chapterId="ch-2"
        chapters={[makeChapter(1), makeChapter(2)]}
        spatialRadarSlot={<div data-testid="slot-radar">radar</div>}
        worldSimSlot={<div data-testid="slot-sim">sim</div>}
        visualAnchorSlot={<div data-testid="slot-visual">visual</div>}
        t={tEcho}
      />,
    );
    expect(screen.getByTestId('slot-radar')).toBeInTheDocument();
    expect(screen.getByTestId('slot-sim')).toBeInTheDocument();
    expect(screen.getByTestId('slot-visual')).toBeInTheDocument();
    expect(screen.getByTestId('director-cast-list')).toHaveTextContent('不知密室已被开启');
    fireEvent.click(screen.getByTestId('director-nav-pacing'));
    expect(scrollSpy).toHaveBeenCalled();

    const cards: CharacterAssetCard[] = [
      {
        id: 'char-a',
        type: 'character',
        name: '林远',
        status: 'active',
        tags: [],
        relationships: [],
        sourceRefs: [],
        summary: '城西档案员',
      },
    ];
    const index = buildCharacterLoreIndex(cards, {
      cognitionByCardId: {
        'char-a': { blindspots: ['不知来信已被调包'], subtextTension: '嘴上客气，实则在套话' },
      },
    });
    render(
      <EditorHoverLoreTooltip
        entry={index.entries[0]!}
        x={100}
        y={100}
        onClose={vi.fn()}
        t={tEcho}
      />,
    );
    expect(screen.getByTestId('editor-character-lore-tooltip')).toHaveAttribute('role', 'region');
    expect(screen.getByTestId('editor-character-lore-cognition')).toHaveTextContent(
      '不知来信已被调包',
    );
    expect(screen.getByTestId('editor-character-lore-cognition')).toHaveTextContent(
      '嘴上客气，实则在套话',
    );
  });

  it('short-circuits allowAdult to false in 00000 sandbox even when adult track flags are set', () => {
    const prevState = useAppStore.getState();
    try {
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: 'Sandbox Demo',
          path: 'C:/demo/00000',
          isSandboxShowcase: true,
        } as typeof prevState.currentProject,
        creativeFields: {
          ...prevState.creativeFields,
          info_release_map: {
            entries: [
              {
                id: 'r18-sandbox',
                sceneRef: 'ch-2',
                episodeId: 'ep-2',
                ratingScope: 'adult_only',
                withhold: ['SANDBOX_ADULT_FORBIDDEN_LEAK'],
              },
            ],
          },
        },
      });
      render(
        <DirectorReferenceTab
          reference={makeReference({
            fullCanonMergeActive: true,
            effectiveRulesSummary: {
              ...makeReference().effectiveRulesSummary,
              bookDistributionProfile: 'adult_native_r18',
            },
          })}
          effectiveRatingTrack="adult_only"
          chapterId="ch-2"
          chapters={[makeChapter(1), makeChapter(2)]}
          t={tEcho}
        />,
      );
      expect(screen.queryByTestId('director-info-release-card')).not.toBeInTheDocument();
      expect(screen.getByTestId('director-reference-tab')).not.toHaveTextContent(
        'SANDBOX_ADULT_FORBIDDEN_LEAK',
      );
      expect(screen.getByTestId('director-style-sandbox-notice')).toBeInTheDocument();
      expect(loadStyleMock).not.toHaveBeenCalled();
      expect(hindsightListMock).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({
        currentProject: prevState.currentProject,
        creativeFields: prevState.creativeFields,
      });
    }
  });
});
