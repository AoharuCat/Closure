// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssetCard,
  CharacterAssetCard,
  DeepInquiryDetailResult,
  SceneGraph,
  WorldSimDashboardState,
} from '@closure/shared-contracts';
import { CardForm } from '../src/features/setting/CardForm';
import { WritingReferenceDrawer } from '../src/features/writing/referenceDrawer/WritingReferenceDrawer';
import {
  projectAlignedCharacters,
  type HorizonProjectionContext,
} from '../src/features/writing/referenceDrawer/referenceDrawerProjections';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { StoryUnitsSection } from '../src/features/outline/StoryUnitsSection';
import { OutlineSandboxView } from '../src/features/outline/OutlineSandboxView';
import {
  getUndercurrentOverlayEnabled,
  matchSceneUndercurrents,
  resetUndercurrentOverlayState,
  setUndercurrentOverlayEnabled,
} from '../src/features/structure/stream/analysisLensModel';
import { buildStreamModel } from '../src/features/structure/stream/streamModel';
import { StreamToolbar } from '../src/features/structure/stream/StreamToolbar';
import { StreamSceneCard } from '../src/features/structure/stream/StreamSceneCard';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import { DEFAULT_STREAM_FILTERS, useStructureStore } from '../src/shared/store/structureStore';
import { useWorldStateStore } from '../src/shared/store/worldStateStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';
import {
  paintAtlas,
  projectAtlasUndercurrentLayer,
  type AtlasPaintColors,
} from '../src/features/atlas/paintAtlas';
import { ScenarioLauncherSection } from '../src/features/deep-creative/v2/ScenarioLauncherSection';
import {
  DualStyleReportReader,
  extractSandboxBranchPlans,
} from '../src/features/deep-creative/v2/DualStyleReportReader';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = '/proj/w9a-touchpoints';
const PID = 'proj-w9a';
const TS = '2026-11-20T08:00:00Z';
const fillKeys = <T,>(keys: string, make: () => T) =>
  Object.fromEntries(keys.split(' ').map((k) => [k, make()]));
const initialState = useAppStore.getState();

function makeDashboard(overrides: Partial<WorldSimDashboardState> = {}): WorldSimDashboardState {
  return {
    projectId: 'proj-w9a',
    configuredAutonomyMode: 'undercurrent_auto',
    effectiveAutonomyMode: 'undercurrent_auto',
    isLegacySilentFallback: false,
    activeActorClocks: [
      {
        clockId: 'clock-shen',
        projectId: 'proj-w9a',
        actorId: 'char-shen',
        actorName: '沈砚',
        tier: 'A',
        agendaTitle: '暗截黑市私盐账册',
        publicStance: '装作安分守己的书肆账房',
        privateScheme: '借拍卖会混乱掉包北境账册',
        activeSuperiorityChips: ['旧谍网暗桩'],
        flipThreshold: {
          ruleSummary: '若城主答应赦免旧部则倒戈',
          currentPressure: 62,
          triggered: false,
        },
        steps: [
          {
            stepId: 'step-1',
            order: 1,
            title: '买通拍卖行管事',
            defaultUnmannedAction: '私下交接秘钥',
            triggerCondition: { targetEpisodeId: 'ep-5' },
            status: 'in_progress',
          },
        ],
        unmannedOutcome: '账册落入黑市幕后人之手',
        nextCollisionEpisodeId: 'ep-5',
        nextCollisionHint: '拍卖会后门撞见主角截货',
        authorOverride: 'none',
        origin: 'auto_sim_tick',
        recentMoves: [
          {
            moveId: 'mv-1',
            simTickId: 'tick-1',
            interactionKind: 'step_advance',
            summary: '已悄然调动三名旧暗桩封锁北门巷口',
            createdAt: '2026-11-20T08:00:00Z',
          },
        ],
        updatedAt: '2026-11-20T08:00:00Z',
      },
    ],
    factionClocks: [
      {
        clockId: 'fc-salt',
        projectId: 'proj-w9a',
        category: 'market_economy',
        title: '雾港盐价暴涨',
        segmentsTotal: 6,
        segmentsFilled: 4,
        stageLabel: '暗流蓄势',
        affectedAtlasNodeIds: ['obj-harbor'],
        nextStageEffectSummary: '码头商帮停运并抬高路引费',
        estimatedImpactEpisodeId: 'ep-5',
        authorOverride: 'none',
        status: 'active',
      },
    ],
    ripples: [
      {
        rippleId: 'rip-1',
        projectId: 'proj-w9a',
        simTickId: 'tick-1',
        originNodeId: 'obj-harbor',
        targetNodeId: 'obj-citadel',
        originEventSummary: '黑市账册失窃风声传向主城',
        channelKind: 'express_courier',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 4,
        estimatedArrivalEpisodeId: 'ep-5',
        expectedConsequenceKind: 'lagged_antagonist_reaction',
        consequenceSummary: '主城暗卫提前排查北门客栈',
        status: 'in_transit',
        createdAt: '2026-11-20T08:00:00Z',
      },
    ],
    recentPatches: [],
    atlasOverlays: [
      {
        overlayId: 'ov-pressure-1',
        projectId: PID,
        simTickId: 'tick-1',
        kind: 'faction_control',
        atlasNodeId: 'obj-harbor',
        pressureLevel: 78,
        label: '商帮封锁 4/6',
        status: 'active',
        updatedAt: TS,
      },
      {
        overlayId: 'ov-actor-1',
        projectId: PID,
        simTickId: 'tick-1',
        kind: 'actor_presence',
        atlasNodeId: 'obj-citadel',
        actorId: 'char-shen',
        label: 'A · 沈砚',
        status: 'active',
        updatedAt: TS,
      },
    ],
    recentAuditLogs: [],
    promotionRecommendations: [
      {
        characterId: 'char-lin-b',
        characterName: '林掌柜',
        fromTier: 'B',
        toTier: 'A',
        presentChapters: 6,
        totalCoarseMentions: 18,
        stateChangedChapters: 3,
        sTierCausalEdgeCount: 4,
        reasonSummary: '连续 6 章牵动黑市情报网，建议升为 A 级活棋手',
        evidenceEpisodes: ['ep-2', 'ep-4', 'ep-5'],
        suggestedAgendaSeedReady: true,
      },
    ],
    canRollbackLastTick: true,
    updatedAt: '2026-11-20T08:00:00Z',
    ...overrides,
  };
}

function makeCharacterCard(overrides: Partial<CharacterAssetCard> = {}): CharacterAssetCard {
  return {
    id: 'char-shen',
    type: 'character',
    name: '沈砚',
    tier: 'core',
    characterTier: 'A',
    summary: '表面在书肆记账，暗中掌控旧谍网',
    npcAutonomy: {
      independentAgenda: '借拍卖会混乱掉包北境账册',
      localSuperiority: '黑市暗桩与密文鉴真',
      resourceCeiling: '三支旧暗桩小队',
      flipPrerequisites: '城主承诺赦免旧部',
    },
    ...overrides,
  };
}

describe('Wave 9A Batch 9A.3 Five-Surface Touchpoints', () => {
  beforeEach(() => {
    cleanup();
    resetUndercurrentOverlayState();
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-w9a',
        path: PROJECT_PATH,
        name: 'W9ATestNovel',
        createdAt: '2026-11-20T00:00:00Z',
        updatedAt: '2026-11-20T00:00:00Z',
      } as never,
    });
    // Set after currentProject so installProjectSubscription's project-change reset runs first
    useWorldStateStore.setState({
      worldSimDashboard: makeDashboard(),
      worldSimDashboardProjectPath: PROJECT_PATH,
    });
  });

  afterEach(() => {
    cleanup();
    resetUndercurrentOverlayState();
    vi.restoreAllMocks();
  });

  it('Touchpoint 1A: S/A character renders top Active Player Agenda card without bottom duplicate & saves dramaticMisalignment', () => {
    const onSave = vi.fn();
    const card = makeCharacterCard();
    const { container } = render(
      <CardForm card={card} projectPath={PROJECT_PATH} onSave={onSave} />,
    );

    expect(container.querySelector('[data-character-chess-agenda]')).not.toBeNull();
    // Deduplication invariant: npcAutonomy fields appear ONCE (top card only, not duplicated at bottom)
    const agendaInputs = screen.getAllByLabelText('独立诉求与私心议程');
    expect(agendaInputs).toHaveLength(1);
    expect(screen.getByText(/已悄然调动三名旧暗桩封锁北门巷口/)).toBeTruthy();

    fireEvent.change(agendaInputs[0]!, { target: { value: '暗中联合商帮买断北境粮道' } });
    fireEvent.blur(agendaInputs[0]!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved1 = onSave.mock.calls[0]![0] as CharacterAssetCard;
    expect(saved1.npcAutonomy?.independentAgenda).toBe('暗中联合商帮买断北境粮道');

    // Dramatic misalignment configuration
    onSave.mockClear();
    fireEvent.click(container.querySelector('[data-misalignment-open]')!);
    fireEvent.click(container.querySelector('[data-misalignment-kind="forced_persona_contrast"]')!);
    const fillBlur = (label: string, value: string) => {
      const el = screen.getByLabelText(label);
      fireEvent.change(el, { target: { value } });
      fireEvent.blur(el);
    };
    fillBlur('内在特质 / 隐藏本领', '杀伐果断的旧谍王');
    fillBlur('外在身份 / 所处情境', '书肆账房先生');
    const cueInput = screen.getByLabelText('触发线索词');
    fireEvent.change(cueInput, { target: { value: '密文' } });
    fireEvent.keyDown(cueInput, { key: 'Enter' });
    fillBlur('戏剧反转效果', '一眼识破杀手假账并反设死局');

    expect(onSave).toHaveBeenCalled();
    const lastSaved = onSave.mock.calls[onSave.mock.calls.length - 1]![0] as CharacterAssetCard;
    expect(lastSaved.dramaticMisalignment).toEqual({
      kind: 'forced_persona_contrast',
      innerTraitOrSkill: '杀伐果断的旧谍王',
      outerRoleOrContext: '书肆账房先生',
      triggerSceneCues: ['密文'],
      expectedIronyPayoff: '一眼识破杀手假账并反设死局',
    });
  });

  it('Touchpoint 1B: B/C character stays zero-noise unless promoted, respects AuthorLock, and requires explicit confirmation', async () => {
    const promoteMock = vi
      .fn()
      .mockResolvedValue({ ok: true, characterId: 'char-lin-b', newTier: 'A' });
    const getDashMock = vi.fn().mockResolvedValue({ ok: true, state: makeDashboard() });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      worldSimV2: {
        promoteCharacterToActiveActor: promoteMock,
        getDashboardState: getDashMock,
      },
    };

    const renderB = (overrides: Partial<CharacterAssetCard>, onSave = vi.fn()) =>
      render(
        <CardForm
          card={makeCharacterCard({
            characterTier: 'B',
            tier: 'micro',
            npcAutonomy: undefined,
            ...overrides,
          })}
          projectPath={PROJECT_PATH}
          onSave={onSave}
        />,
      );

    // B-tier with NO promotion recommendation -> zero noise
    const { container: quietContainer, unmount } = renderB({ id: 'char-quiet-b', name: '路人甲' });
    expect(quietContainer.querySelector('[data-character-chess-agenda]')).toBeNull();
    expect(quietContainer.querySelector('[data-character-promotion-banner]')).toBeNull();
    unmount();

    // B-tier WITH promotion recommendation & AuthorLock -> button disabled, lock notice shown
    const { container: lockedContainer, unmount: unmountLocked } = renderB({
      id: 'char-lin-b',
      name: '林掌柜',
      locked: true,
      lockScope: 'core_identity',
    });
    expect(lockedContainer.querySelector('[data-character-promotion-banner]')).not.toBeNull();
    expect(lockedContainer.querySelector('[data-promotion-lock-notice]')).not.toBeNull();
    const lockedBtn = lockedContainer.querySelector(
      '[data-character-promote-active-actor]',
    ) as HTMLButtonElement;
    expect(lockedBtn.disabled).toBe(true);
    unmountLocked();

    // Unlocked B-tier -> requires confirmation click before calling promoteCharacterToActiveActor
    const onSave = vi.fn();
    const { container } = renderB(
      { id: 'char-lin-b', name: '林掌柜', locked: false, lockScope: undefined },
      onSave,
    );
    fireEvent.click(container.querySelector('[data-character-promote-active-actor]')!);
    expect(promoteMock).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('[data-character-promote-confirm-btn]')!);
    await waitFor(() => {
      expect(promoteMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          characterId: 'char-lin-b',
          confirmedByAuthor: true,
        }),
      );
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ characterTier: 'A' }));
  });

  it('Touchpoint 2: WritingReferenceDrawer renders default-collapsed S/A scene subtext with blind spots & misalignment cue', () => {
    const horizonCtx: HorizonProjectionContext = {
      chapterInfo: {
        chapterId: 'ch-5',
        mainlineOrdinal: 5,
        timelinePosition: 5,
        displayNumber: '5',
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      },
      positionMap: new Map(),
      episodeIdToOrdinal: new Map([['ep-5', 5]]),
      maxTimelinePosition: 4,
      fullCanonMergeActive: false,
    };

    const alignedChars = projectAlignedCharacters(horizonCtx, {
      activeEpisode: { id: 'ep-5', summary: '沈砚与路人甲现身拍卖会' },
      rawAssetCards: [
        {
          id: 'char-shen',
          type: 'character',
          name: '沈砚',
          characterTier: 'A',
          dramaticMisalignment: {
            kind: 'forced_persona_contrast',
            innerTraitOrSkill: '旧谍王',
            outerRoleOrContext: '书肆账房',
            triggerSceneCues: ['密文'],
            expectedIronyPayoff: '一眼识破假账',
          },
        },
        {
          id: 'char-passerby',
          type: 'character',
          name: '路人甲',
          characterTier: 'B',
        },
      ],
      textEntityHits: new Map([
        ['char-shen', ['沈砚']],
        ['char-passerby', ['路人甲']],
      ]),
      rawEpisodes: [],
      memoryEntries: [],
      ipcStateByCardName: {},
      characterNameById: new Map([
        ['char-shen', '沈砚'],
        ['char-passerby', '路人甲'],
      ]),
      sceneAgendaSubtexts: [
        {
          actorId: 'char-shen',
          actorName: '沈砚',
          tier: 'A',
          publicStance: '装作怯懦账房',
          privateScheme: '暗中调包账册',
          cognitiveBlindSpots: ['不知主角已识破暗桩', '不知北门已被封锁'],
          dramaticMisalignmentCue: '旧谍王 ↔ 书肆账房 · 一眼识破假账',
        },
      ],
    });

    expect(alignedChars.find((c) => c.id === 'char-shen')?.agendaSubtext?.blindSpots).toHaveLength(
      2,
    );
    expect(alignedChars.find((c) => c.id === 'char-passerby')?.agendaSubtext).toBeUndefined();

    const refStub = {
      hasActiveChapter: true,
      chapterInfo: horizonCtx.chapterInfo,
      horizonMode: 'pre_chapter_baseline',
      setHorizonMode: vi.fn(),
      maxChapterOrdinal: 4,
      maxTimelinePosition: 4,
      inSceneCount: 2,
      alignedCharacters: alignedChars,
      writingRules: {} as never,
      chapterOverrides: {},
      ...fillKeys('dualTrackSanitizedActive fullCanonMergeActive', () => false),
      ...fillKeys(
        'alignedRelationships activeSuppressions alignedPropsAndLocations pendingPromises activeGuardrails pinnedCardIds pinnedPromiseIds',
        () => [],
      ),
      ...fillKeys(
        'updateChapterOverrides togglePinnedCard togglePinnedPromise reloadWritingRules',
        () => vi.fn(),
      ),
      effectiveRulesSummary: {
        bookDistributionProfile: 'public_serialized',
        povMode: 'third_limited',
        cameraDistance: 'medium',
        eventSpeed: 'balanced',
        expansion: 'balanced',
        endingDiscipline: 'hook',
        fiveStageStyle: {},
        hasChapterOverrides: false,
        overrideCount: 0,
      },
    } as unknown as ChapterAlignedReferenceResult;

    render(
      <WritingReferenceDrawer open onClose={vi.fn()} reference={refStub} chapterTitle="第5章" />,
    );

    const toggle = screen.getByTestId('char-subtext-toggle-char-shen');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('char-subtext-blindspots-char-shen').textContent).toContain('盲区 2');
    expect(screen.getByTestId('char-subtext-misalignment-char-shen')).toBeTruthy();
    expect(screen.queryByTestId('char-subtext-body-char-shen')).toBeNull();
    expect(screen.queryByTestId('char-subtext-char-passerby')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('char-subtext-body-char-shen').textContent).toContain(
      '不知主角已识破暗桩',
    );
  });

  it('Touchpoint 3: Outline StoryUnits strip & Structure overlay/SceneCard/SceneDetailPane defer/ignore undercurrents', async () => {
    const overrideMock = vi
      .fn()
      .mockResolvedValue({ ok: true, itemKind: 'actor_agenda', itemId: 'clock-shen' });
    const getDashMock = vi.fn().mockResolvedValue({ ok: true, state: makeDashboard() });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      worldSimV2: {
        overrideItem: overrideMock,
        getDashboardState: getDashMock,
      },
    };

    const sceneGraph: SceneGraph = {
      lines: [
        {
          id: 'line-main',
          name: '主线',
          topology: 'converging',
          displacement: 'none',
          visibility: { status: 'open' },
        },
      ],
      nodes: [
        {
          id: 'scene-5',
          title: '黑市拍卖会截货',
          lineTags: ['line-main'],
          role: 'normal',
          episodeId: 'ep-5',
          presentationOrder: { chapter: 5, pos: 1 },
          assetRefs: ['char-shen'],
        },
      ],
      edges: [],
    };

    useAppStore.setState({
      creativeFields: {
        ...initialState.creativeFields,
        scene_graph: sceneGraph,
        episode_outlines: [{ id: 'ep-5', index: 4, title: '黑市风起', story_unit_id: 'u-1' }],
      },
    });
    useStructureStore.setState({ selectedNodeId: 'scene-5' });

    const t = (k: string, vars?: Record<string, string | number>) => translate('zh-CN', k, vars);
    const deferReq = expect.objectContaining({
      projectPath: PROJECT_PATH,
      itemKind: 'actor_agenda',
      itemId: 'clock-shen',
      action: 'defer',
    });

    // 3A. Outline StoryUnitsSection gentle strip + defer menu
    const { unmount: unmountOutline } = render(
      <StoryUnitsSection
        phaseId="phase-1"
        units={[{ id: 'u-1', phase_ref: 'phase-1', title: '黑市夺账单元', estimated_episodes: 3 }]}
        locked={false}
        isSkeletonMode={false}
        onChangeUnits={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByTestId('unit-undercurrent-u-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('unit-undercurrent-override-u-1'));
    fireEvent.click(await screen.findByTestId('unit-undercurrent-defer-u-1'));
    await waitFor(() => expect(overrideMock).toHaveBeenCalledWith(deferReq));
    unmountOutline();

    // 3A-bis. OutlineSandboxView (default Outline view) renders unit undercurrent strip & defer/ignore menu
    overrideMock.mockClear();
    const phase = { id: 'phase-1', title: '第一卷 · 暗流初起' };
    const units = [
      {
        id: 'u-1',
        phase_ref: 'phase-1',
        title: '黑市夺账单元',
        estimated_episodes: 3,
        source: 'explicit' as const,
      },
    ];
    const episodes = [
      { id: 'ep-5', index: 4, phase_ref: 'phase-1', story_unit_id: 'u-1', title: '黑市风起' },
    ];
    const noop = vi.fn();
    const noopNull = vi.fn(() => null);
    const sandboxProps = {
      ...fillKeys(
        'onSelectPhase onOpenPhaseSettings onAddPhase onUpdatePhase onSwitchToGrid onFocusAtlasPhase onFocusAtlasUnitRoute onMoveUnit onRemoveUnit onOpenUnitInspector onJumpStructureUnit onUpdateEpisode onRemoveEpisode onReorderEpisodes onAssignEpisodesToUnit onDiscussEpisode onOpenEpisodeInspector onJumpStructureEpisode',
        () => noop,
      ),
      ...fillKeys(
        'pulseTarget activeInspectorUnitId activeInspectorEpisodeId forceExpandRequest',
        () => null,
      ),
      ...fillKeys('outlineLocked episodesLocked aiDisabled canFocusAtlas', () => false),
      onAddUnit: noopNull,
      onAddEpisode: noopNull,
      phases: [phase],
      activePhase: phase,
      activePhaseIndex: 0,
      phaseUnits: units,
      allStoryUnits: units,
      phaseEpisodes: episodes,
      allEpisodes: episodes,
      episodeCountByPhase: new Map([['phase-1', 1]]),
      sceneGraph,
      t,
    } as unknown as Parameters<typeof OutlineSandboxView>[0];
    const { container: sandboxContainer, unmount: unmountSandbox } = render(
      <OutlineSandboxView {...sandboxProps} />,
    );
    // 默认收起在「战术诊断」折叠区内；展开后可正常延后/忽略暗流
    expect(screen.queryByTestId('unit-tactical-panel-u-1')).toBeNull();
    expect(screen.queryByTestId('sandbox-unit-undercurrent-u-1')).toBeNull();
    fireEvent.click(screen.getByTestId('unit-tactical-toggle-u-1'));
    expect(screen.getByTestId('sandbox-unit-undercurrent-u-1')).toBeTruthy();
    // Preserve .outline-ep-form 0-button invariant
    expect(sandboxContainer.querySelectorAll('.outline-ep-form button')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('sandbox-unit-undercurrent-override-u-1'));
    fireEvent.click(await screen.findByTestId('sandbox-unit-undercurrent-defer-u-1'));
    await waitFor(() => expect(overrideMock).toHaveBeenCalledWith(deferReq));
    unmountSandbox();

    // 3B. StreamToolbar toggles undercurrent overlay + StreamSceneCard badge popover + SceneDetailPane
    overrideMock.mockClear();
    const streamModel = buildStreamModel({
      ...fillKeys(
        'rawOutline rawEmotionCurve rawPacingCurve rawPromiseRegistry rawInfoReleaseMap',
        () => undefined,
      ),
      sceneGraph,
      episodes: [{ id: 'ep-5', index: 4, title: '黑市风起' }] as never[],
      rawAssetCards: [],
      novelChapters: [],
      filters: DEFAULT_STREAM_FILTERS,
      activeVolumeId: null,
    } as Parameters<typeof buildStreamModel>[0]);
    const toolbarProps = {
      model: streamModel,
      streamViewMode: 'tracks',
      activeVolumeId: null,
      filters: DEFAULT_STREAM_FILTERS,
      pendingCount: 0,
      ...fillKeys(
        'showValidation showEmotion showPacing showSpatial showUndercurrent',
        () => false,
      ),
      ...fillKeys(
        'onChangeViewMode onSelectVolume onJumpToWrittenAnchor onUpdateFilters onResetFilters onToggleLineHidden onOpenPendingTray',
        () => vi.fn(),
      ),
      onToggleOverlay: (key: string) => {
        if (key === 'undercurrent') setUndercurrentOverlayEnabled(true);
      },
      tOr: (_k: string, fb: string) => fb,
    } as unknown as Parameters<typeof StreamToolbar>[0];
    const { container: toolbarContainer, unmount: unmountToolbar } = render(
      <StreamToolbar {...toolbarProps} />,
    );
    fireEvent.click(toolbarContainer.querySelector('[data-action="stream-lens-menu"]')!);
    const ucCheckbox = (await screen.findByLabelText(/暗流碰撞/)) as HTMLInputElement;
    expect(ucCheckbox.checked).toBe(false);
    fireEvent.click(ucCheckbox);
    expect(getUndercurrentOverlayEnabled()).toBe(true);
    unmountToolbar();

    setUndercurrentOverlayEnabled(true);
    const matchedUndercurrents = matchSceneUndercurrents(makeDashboard(), {
      episodeId: 'ep-5',
      chapterOrdinal: 5,
      actorIds: ['char-shen'],
    });
    const cardProps = {
      placement: {
        key: 'scene-5@ch4#primary',
        kind: 'primary',
        node: sceneGraph.nodes[0]!,
        chapterIndex: 4,
        startChapterIndex: 4,
        endChapterIndex: 4,
        isCrossChapter: false,
        colIndex: 0,
        colSpan: 1,
        lineId: 'line-main',
        allLineIds: ['line-main'],
        visibleLineIds: ['line-main'],
        hiddenLineCount: 0,
        orderInChapter: 0,
      },
      ...fillKeys(
        'selected isLinkSource linkModeActive isSingleLineMode showEmotion showValidation isSandboxShowcase',
        () => false,
      ),
      ...fillKeys('issues locationNames characterNames', () => []),
      ...fillKeys('onSelect onStartLink onCompleteLink', () => vi.fn()),
      undercurrents: matchedUndercurrents,
      tOr: (_k: string, fb: string) => fb,
    } as unknown as Parameters<typeof StreamSceneCard>[0];
    const { container: cardContainer, unmount: unmountCard } = render(
      <StreamSceneCard {...cardProps} />,
    );
    const badgeBtn = cardContainer.querySelector(
      '[data-scene-undercurrent-badge]',
    ) as HTMLButtonElement;
    expect(badgeBtn).not.toBeNull();
    fireEvent.click(badgeBtn);
    const triggerInPopover = await waitFor(() => {
      const el = document.querySelector(
        '[data-undercurrent-override-trigger="clock-shen"]',
      ) as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(triggerInPopover);
    fireEvent.click(await screen.findByText('忽略此暗流（改写为不再交汇）'));
    await waitFor(() => {
      expect(overrideMock).toHaveBeenCalledWith(
        expect.objectContaining({
          itemId: 'clock-shen',
          action: 'ignore',
        }),
      );
    });
    unmountCard();

    // 3C. SceneDetailPane shows undercurrent block with defer/ignore menu
    render(<SceneDetailPane />);
    const detailBlock = document.querySelector('[data-scene-detail-undercurrent="true"]');
    expect(detailBlock).not.toBeNull();
    expect(
      within(detailBlock as HTMLElement).getAllByText(/延后\/忽略此暗流/).length,
    ).toBeGreaterThan(0);
  });

  it('Touchpoint 4: Atlas projectAtlasUndercurrentLayer & paintAtlas paint read-only rings/actors/ripples without mutating base items', () => {
    const mkAtlasItem = (slug: string, title: string, x: number, y: number) => ({
      feature: {
        featureId: `f-${slug}`,
        mapId: 'm1',
        layerId: 'l1',
        objectId: `obj-${slug}`,
        presentation: {},
      },
      object: {
        objectId: `obj-${slug}`,
        domainId: 'd1',
        kind: 'settlement',
        title,
        adoption: 'adopted',
      },
      geometry: { type: 'point', point: { x, y } },
      label: title,
    });
    const items = [
      mkAtlasItem('harbor', '雾港', 100, 100),
      mkAtlasItem('citadel', '主城', 320, 200),
    ] as unknown as Parameters<typeof projectAtlasUndercurrentLayer>[1];
    const itemsSnapshot = JSON.stringify(items);

    const dashboard = makeDashboard();
    // Default OFF -> returns undefined
    expect(projectAtlasUndercurrentLayer(dashboard, items, { enabled: false })).toBeUndefined();

    // Enabled -> projects pressure ring, actor badge, and delayed ripple arrow
    const layer = projectAtlasUndercurrentLayer(dashboard, items, {
      enabled: true,
      formatEtaChapter: (c) => `第 ${c} 章`,
      colors: {
        undercurrent: 'var(--world-sim-undercurrent)',
        undercurrentBg: 'var(--world-sim-undercurrent-bg)',
        ripple: 'var(--world-sim-ripple)',
        rippleBg: 'var(--world-sim-ripple-bg)',
        actorActive: 'var(--world-sim-actor-active)',
        actorActiveBg: 'var(--world-sim-actor-active-bg)',
      },
    });
    expect(layer).toBeDefined();
    expect(layer!.pressureRings.length).toBeGreaterThanOrEqual(1);
    expect(layer!.actorBadges.length).toBeGreaterThanOrEqual(1);
    expect(layer!.rippleArrows.length).toBe(1);
    expect(layer!.rippleArrows[0]!.etaLabel).toBe('第 5 章');

    // Mock 2D canvas context to verify read-only draw calls, opaque backing plate, pass order, and 0 pill overlap
    const calls: string[] = [];
    const pillDraws: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
    let pendingRect: { x: number; y: number; w: number; h: number } | null = null;
    const ctxNoops = fillKeys(
      'save restore clearRect fillRect closePath moveTo lineTo stroke setLineDash',
      () => vi.fn(),
    );
    const ctx = {
      ...ctxNoops,
      beginPath: vi.fn(() => {
        pendingRect = null;
      }),
      quadraticCurveTo: vi.fn(() => calls.push('quadraticCurveTo')),
      arc: vi.fn(() => calls.push('arc')),
      fill: vi.fn(function (this: { fillStyle: string }) {
        if (pendingRect) {
          pillDraws.push({ ...pendingRect, fillStyle: String(this.fillStyle) });
          pendingRect = null;
        }
      }),
      fillText: vi.fn((text: string) => calls.push(`text:${text}`)),
      measureText: vi.fn((text: string) => ({ width: Math.max(24, Array.from(text).length * 9) })),
      roundRect: vi.fn((x: number, y: number, w: number, h: number) => {
        pendingRect = { x, y, w, h };
      }),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
    } as unknown as CanvasRenderingContext2D;

    const paintColors: AtlasPaintColors = {
      background: 'Canvas',
      line: 'CanvasText',
      text: 'CanvasText',
      fill: 'Canvas',
      accent: 'Highlight',
      water: 'Highlight',
      tokens: { nodeCardBg: 'rgb(28, 33, 40)' },
    };

    paintAtlas(
      ctx,
      items,
      { x: 0, y: 0, zoom: 1, rotation: 0 },
      [],
      {},
      [],
      paintColors,
      640,
      400,
      false,
      undefined,
      {
        connections: [
          {
            connectionId: 'conn-road-1',
            fromObjectId: 'obj-harbor',
            toObjectId: 'obj-citadel',
            status: 'open',
            durationLabel: '6 小时',
          },
        ],
        undercurrentLayer: layer,
      },
    );

    expect(calls).toContain('arc');
    expect(calls).toContain('quadraticCurveTo');
    expect(calls.some((c) => c.includes('A · 沈砚'))).toBe(true);
    expect(calls.some((c) => c.includes('第 5 章'))).toBe(true);
    expect(calls.some((c) => c.includes('6 小时'))).toBe(true);

    // Second-pass invariant: every arc finishes before any fillText
    const lastArcIdx = calls.lastIndexOf('arc');
    const firstTextIdx = calls.findIndex((c) => c.startsWith('text:'));
    expect(firstTextIdx).toBeGreaterThan(lastArcIdx);

    // Dark-theme contrast invariant: opaque nodeCardBg backing plate painted before semantic tint for undercurrent pills
    const backingDraws = pillDraws.filter((p) => p.fillStyle === 'rgb(28, 33, 40)');
    expect(backingDraws.length).toBeGreaterThanOrEqual(3);

    // Collision-avoidance invariant: deduplicate identical backing+tint rects, then assert 0 pairwise overlap across ALL pills
    const eq = (a: number, b: number) => Math.abs(a - b) < 0.5;
    const uniquePills: Array<{ left: number; top: number; right: number; bottom: number }> = [];
    for (const p of pillDraws) {
      const box = { left: p.x, top: p.y, right: p.x + p.w, bottom: p.y + p.h };
      if (
        !uniquePills.some(
          (u) =>
            eq(u.left, box.left) &&
            eq(u.top, box.top) &&
            eq(u.right, box.right) &&
            eq(u.bottom, box.bottom),
        )
      ) {
        uniquePills.push(box);
      }
    }
    expect(uniquePills.length).toBeGreaterThanOrEqual(6);
    for (let i = 0; i < uniquePills.length; i++) {
      for (let j = i + 1; j < uniquePills.length; j++) {
        const a = uniquePills[i]!;
        const b = uniquePills[j]!;
        const overlaps =
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        expect(overlaps, `pill #${i} overlaps pill #${j}`).toBe(false);
      }
    }

    // Zero mutation to author base map objects/items
    expect(JSON.stringify(items)).toBe(itemsSnapshot);
  });

  it('Touchpoint 5: DeepInquiry 7th scenario (world-sandbox) submits 3-5 actors & rounds, and DualStyleReportReader adopts branch to undercurrent', async () => {
    const createRunMock = vi.fn().mockResolvedValue({
      ok: true,
      run: { runId: 'inq-sandbox-1' },
    });
    const adoptSandboxMock = vi.fn().mockResolvedValue({
      ok: true,
      createdClockIds: ['clock-1'],
      createdRippleIds: ['rip-2'],
      dashboard: makeDashboard(),
    });
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: {
        createRun: createRunMock,
        adoptSandboxToUndercurrent: adoptSandboxMock,
        markSeen: vi.fn().mockResolvedValue({ ok: true }),
      },
      worldSimV2: {
        adoptSandboxToUndercurrent: adoptSandboxMock,
        getDashboardState: vi.fn().mockResolvedValue({ ok: true, state: makeDashboard() }),
      },
    };

    const actors: AssetCard[] = [
      makeCharacterCard({ id: 'a1', name: '沈砚', characterTier: 'S' }),
      makeCharacterCard({ id: 'a2', name: '陆长老', characterTier: 'A' }),
      makeCharacterCard({ id: 'a3', name: '苏掌柜', characterTier: 'A' }),
      makeCharacterCard({ id: 'a4', name: '顾暗卫', characterTier: 'A' }),
    ];
    useAppStore.setState({
      creativeFields: {
        ...initialState.creativeFields,
        asset_cards: actors,
      },
    });
    useWorldStateStore.setState({
      worldCustomTables: [
        {
          tableId: 'tbl-economy',
          def: { name: '盐铁物价表', mode: 'multi_row' },
          rowCount: 4,
        } as never,
      ],
    });
    const origDiCreateRun = useDeepInquiryStore.getState().diCreateRun;
    useDeepInquiryStore.setState({
      diCreateRun: createRunMock as never,
    });

    const onRunCreated = vi.fn();
    const { container, unmount } = render(<ScenarioLauncherSection onRunCreated={onRunCreated} />);

    // Select 7th scenario card
    const sandboxCard = container.querySelector(
      '[data-scenario-id="world-sandbox"]',
    ) as HTMLButtonElement;
    expect(sandboxCard).not.toBeNull();
    fireEvent.click(sandboxCard);

    expect(screen.getByTestId('di-world-sandbox-panel')).toBeTruthy();
    // Default 3 rounds selected; switch to 4 rounds
    const round3Btn = container.querySelector('[data-sandbox-rounds="3"]') as HTMLButtonElement;
    expect(round3Btn.getAttribute('aria-pressed')).toBe('true');
    const round4Btn = container.querySelector('[data-sandbox-rounds="4"]') as HTMLButtonElement;
    fireEvent.click(round4Btn);
    expect(round4Btn.getAttribute('aria-pressed')).toBe('true');

    // Fill question and submit
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '拍卖会掀桌后三方势力未来三周如何博弈？' } });
    fireEvent.click(screen.getByTestId('di-start-run-btn'));

    await waitFor(() => {
      expect(createRunMock).toHaveBeenCalledWith(
        expect.objectContaining({
          scenarioId: 'world-sandbox',
          worldSandbox: expect.objectContaining({
            actorIds: expect.arrayContaining(['a1', 'a2', 'a3', 'a4']),
            rounds: 4,
            customTableIds: ['tbl-economy'],
            sandboxPreset: 'multi-actor-sandbox',
          }),
        }),
      );
    });
    expect(onRunCreated).toHaveBeenCalledWith('inq-sandbox-1');
    useDeepInquiryStore.setState({ diCreateRun: origDiCreateRun });
    unmount();

    // DualStyleReportReader breakthrough branch adoption
    const mkBranch = (
      candidateId: string,
      branchId: string,
      title: string,
      summary: string,
      sourceCardId: string,
      payloadExtra: Record<string, unknown>,
    ) => ({
      candidateId,
      targetKind: 'world-undercurrent-plan' as const,
      title,
      targetLabel: '下阶段暗流计划',
      summary,
      markdownBody: '',
      sourceCardIds: [sourceCardId],
      structuredPayload: {
        branchId,
        title,
        summary,
        actorAgendaPlans: [],
        factionClocks: [],
        causalRipples: [],
        ...payloadExtra,
      },
    });
    const detail = {
      ok: true,
      run: {
        runId: 'inq-sandbox-1',
        projectPath: PROJECT_PATH,
        slug: 'sandbox-1',
        mode: 'research',
        title: '拍卖会三方博弈沙盘',
        rootQuestion: '拍卖会掀桌后三方如何博弈？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 3,
        activeSistersCount: 4,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 42000,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/sandbox-1',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_050_000,
      },
      ...fillKeys(
        'nodes edges cards contradictions divergenceOptions consultations steerReceipts sources',
        () => [],
      ),
      narrativeReportMarkdown: '## 多方博弈结论\n\n三方在第三回合形成脆弱均势。',
      applyPlanCandidateCount: 2,
      applyPlanCandidates: [
        mkBranch(
          'cand-br-1',
          'branch-a',
          '破局分支 A：商帮暗度陈仓联手沈砚',
          '商帮与沈砚互换情报，主城暗卫扑空',
          'c1',
          {
            pros: ['信息差张力拉满'],
            cons: ['城主猜忌值上升'],
            recommended: true,
            affectedChaptersHint: '第 6–8 章',
            asOfEpisodeId: 'ep-6',
            actorAgendaPlans: [{ actorId: 'a1' }],
            factionClocks: [{ clockId: 'fc-salt' }],
            causalRipples: [{ rippleId: 'rip-new' }],
          },
        ),
        mkBranch(
          'cand-br-2',
          'branch-b',
          '破局分支 B：陆长老先发制人封港',
          '提前引爆盐荒冲突，迫使主角亮底牌',
          'c2',
          { pros: ['节奏紧凑'], cons: ['消耗中期伏笔'] },
        ),
      ],
    } as unknown as DeepInquiryDetailResult;

    expect(extractSandboxBranchPlans(detail)).toHaveLength(2);

    // P0 #2 regression guard: deepInquirySlice diOpenRun / diRefreshCurrentRun MUST pass includeApplyPlanCandidates: true
    const getRunDetailMock = vi.fn().mockResolvedValue(detail);
    (
      window as unknown as { closureDesktop: { deepInquiry: Record<string, unknown> } }
    ).closureDesktop.deepInquiry.getRunDetail = getRunDetailMock;

    const detailReq = {
      projectPath: PROJECT_PATH,
      runId: 'inq-sandbox-1',
      includeApplyPlanCandidates: true,
    };
    await useDeepInquiryStore.getState().diOpenRun('inq-sandbox-1');
    expect(getRunDetailMock).toHaveBeenCalledWith(detailReq);
    const loadedDetail = useDeepInquiryStore.getState().diCurrentDetail;
    expect(loadedDetail?.applyPlanCandidates).toHaveLength(2);

    getRunDetailMock.mockClear();
    await useDeepInquiryStore.getState().diRefreshCurrentRun();
    expect(getRunDetailMock).toHaveBeenCalledWith(detailReq);

    render(<DualStyleReportReader detail={loadedDetail!} />);
    expect(screen.getByTestId('di-sandbox-outcome-section')).toBeTruthy();
    expect(screen.getByTestId('di-sandbox-branch-branch-a')).toBeTruthy();
    expect(screen.getByTestId('di-sandbox-branch-branch-b')).toBeTruthy();
    expect(screen.getByTestId('di-adopt-sandbox-branch-a').textContent).toContain(
      '采纳为下阶段暗流计划',
    );

    fireEvent.click(screen.getByTestId('di-adopt-sandbox-branch-a'));
    await waitFor(() => {
      expect(adoptSandboxMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          runId: 'inq-sandbox-1',
          branchId: 'branch-a',
          asOfEpisodeId: 'ep-6',
          confirmedByAuthor: true,
        }),
      );
    });
    expect(await screen.findByTestId('di-sandbox-adopted-branch-a')).toBeTruthy();
  });
});
