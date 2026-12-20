// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  resetUndercurrentOverlayState,
  setUndercurrentOverlayEnabled,
} from '../src/features/structure/ValidationOverlay';
import { StructureToolbar } from '../src/features/structure/StructureToolbar';
import { SceneCard } from '../src/features/structure/SceneCard';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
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
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhSettingLocksRaw from '../src/shared/i18n/zh-CN/setting.yaml?raw';
import enSettingLocksRaw from '../src/shared/i18n/en-US/setting.yaml?raw';
import zhRefDrawerRaw from '../src/shared/i18n/zh-CN/writing.yaml?raw';
import enRefDrawerRaw from '../src/shared/i18n/en-US/writing.yaml?raw';
import zhOutlineRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enOutlineRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhStructureRaw from '../src/shared/i18n/zh-CN/outline.yaml?raw';
import enStructureRaw from '../src/shared/i18n/en-US/outline.yaml?raw';
import zhAtlasRaw from '../src/shared/i18n/zh-CN/atlas.yaml?raw';
import enAtlasRaw from '../src/shared/i18n/en-US/atlas.yaml?raw';
import zhDeepCreativeRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enDeepCreativeRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';

const structureCssRaw = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/features/structure/structure.css'),
  'utf8',
);

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = '/proj/w9a-touchpoints';
const initialState = useAppStore.getState();

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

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
        projectId: 'proj-w9a',
        simTickId: 'tick-1',
        kind: 'faction_control',
        atlasNodeId: 'obj-harbor',
        pressureLevel: 78,
        label: '商帮封锁 4/6',
        status: 'active',
        updatedAt: '2026-11-20T08:00:00Z',
      },
      {
        overlayId: 'ov-actor-1',
        projectId: 'proj-w9a',
        simTickId: 'tick-1',
        kind: 'actor_presence',
        atlasNodeId: 'obj-citadel',
        actorId: 'char-shen',
        label: 'A · 沈砚',
        status: 'active',
        updatedAt: '2026-11-20T08:00:00Z',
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
    useAppStore.setState({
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

    const innerInput = screen.getByLabelText('内在特质 / 隐藏本领');
    fireEvent.change(innerInput, { target: { value: '杀伐果断的旧谍王' } });
    fireEvent.blur(innerInput);

    const outerInput = screen.getByLabelText('外在身份 / 所处情境');
    fireEvent.change(outerInput, { target: { value: '书肆账房先生' } });
    fireEvent.blur(outerInput);

    const cueInput = screen.getByLabelText('触发线索词');
    fireEvent.change(cueInput, { target: { value: '密文' } });
    fireEvent.keyDown(cueInput, { key: 'Enter' });

    const payoffInput = screen.getByLabelText('戏剧反转效果');
    fireEvent.change(payoffInput, { target: { value: '一眼识破杀手假账并反设死局' } });
    fireEvent.blur(payoffInput);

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

    // B-tier with NO promotion recommendation -> zero noise
    const quietB = makeCharacterCard({
      id: 'char-quiet-b',
      name: '路人甲',
      characterTier: 'B',
      tier: 'micro',
      npcAutonomy: undefined,
    });
    const { container: quietContainer, unmount } = render(
      <CardForm card={quietB} projectPath={PROJECT_PATH} onSave={vi.fn()} />,
    );
    expect(quietContainer.querySelector('[data-character-chess-agenda]')).toBeNull();
    expect(quietContainer.querySelector('[data-character-promotion-banner]')).toBeNull();
    unmount();

    // B-tier WITH promotion recommendation & AuthorLock -> button disabled, lock notice shown
    const lockedB = makeCharacterCard({
      id: 'char-lin-b',
      name: '林掌柜',
      characterTier: 'B',
      tier: 'micro',
      locked: true,
      lockScope: 'core_identity',
      npcAutonomy: undefined,
    });
    const { container: lockedContainer, unmount: unmountLocked } = render(
      <CardForm card={lockedB} projectPath={PROJECT_PATH} onSave={vi.fn()} />,
    );
    expect(lockedContainer.querySelector('[data-character-promotion-banner]')).not.toBeNull();
    expect(lockedContainer.querySelector('[data-promotion-lock-notice]')).not.toBeNull();
    const lockedBtn = lockedContainer.querySelector(
      '[data-character-promote-active-actor]',
    ) as HTMLButtonElement;
    expect(lockedBtn.disabled).toBe(true);
    unmountLocked();

    // Unlocked B-tier -> requires confirmation click before calling promoteCharacterToActiveActor
    const unlockedB = makeCharacterCard({
      id: 'char-lin-b',
      name: '林掌柜',
      characterTier: 'B',
      tier: 'micro',
      locked: false,
      lockScope: undefined,
      npcAutonomy: undefined,
    });
    const onSave = vi.fn();
    const { container } = render(
      <CardForm card={unlockedB} projectPath={PROJECT_PATH} onSave={onSave} />,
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

    const refStub: ChapterAlignedReferenceResult = {
      hasActiveChapter: true,
      chapterInfo: horizonCtx.chapterInfo,
      horizonMode: 'pre_chapter_baseline',
      setHorizonMode: vi.fn(),
      maxChapterOrdinal: 4,
      maxTimelinePosition: 4,
      dualTrackSanitizedActive: false,
      fullCanonMergeActive: false,
      inSceneCount: 2,
      alignedCharacters: alignedChars,
      alignedRelationships: [],
      activeSuppressions: [],
      alignedPropsAndLocations: [],
      pendingPromises: [],
      activeGuardrails: [],
      writingRules: {} as never,
      chapterOverrides: {},
      pinnedCardIds: [],
      pinnedPromiseIds: [],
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
      updateChapterOverrides: vi.fn(),
      togglePinnedCard: vi.fn(),
      togglePinnedPromise: vi.fn(),
      reloadWritingRules: vi.fn(),
    };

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
      selectedNodeId: 'scene-5',
    });

    const t = (k: string, vars?: Record<string, string | number>) => translate('zh-CN', k, vars);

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
    await waitFor(() => {
      expect(overrideMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          itemKind: 'actor_agenda',
          itemId: 'clock-shen',
          action: 'defer',
        }),
      );
    });
    unmountOutline();

    // 3A-bis. OutlineSandboxView (default Outline view) renders unit undercurrent strip & defer/ignore menu
    overrideMock.mockClear();
    const { container: sandboxContainer, unmount: unmountSandbox } = render(
      <OutlineSandboxView
        phases={[{ id: 'phase-1', title: '第一卷 · 暗流初起' }]}
        activePhase={{ id: 'phase-1', title: '第一卷 · 暗流初起' }}
        activePhaseIndex={0}
        phaseUnits={[
          {
            id: 'u-1',
            phase_ref: 'phase-1',
            title: '黑市夺账单元',
            estimated_episodes: 3,
            source: 'explicit',
          },
        ]}
        allStoryUnits={[
          {
            id: 'u-1',
            phase_ref: 'phase-1',
            title: '黑市夺账单元',
            estimated_episodes: 3,
            source: 'explicit',
          },
        ]}
        phaseEpisodes={[
          { id: 'ep-5', index: 4, phase_ref: 'phase-1', story_unit_id: 'u-1', title: '黑市风起' },
        ]}
        allEpisodes={[
          { id: 'ep-5', index: 4, phase_ref: 'phase-1', story_unit_id: 'u-1', title: '黑市风起' },
        ]}
        episodeCountByPhase={new Map([['phase-1', 1]])}
        sceneGraph={sceneGraph}
        pulseTarget={null}
        activeInspectorUnitId={null}
        activeInspectorEpisodeId={null}
        forceExpandRequest={null}
        outlineLocked={false}
        episodesLocked={false}
        aiDisabled={false}
        canFocusAtlas={false}
        onSelectPhase={vi.fn()}
        onOpenPhaseSettings={vi.fn()}
        onAddPhase={vi.fn()}
        onUpdatePhase={vi.fn()}
        onSwitchToGrid={vi.fn()}
        onFocusAtlasPhase={vi.fn()}
        onFocusAtlasUnitRoute={vi.fn()}
        onAddUnit={vi.fn(() => null)}
        onMoveUnit={vi.fn()}
        onRemoveUnit={vi.fn()}
        onOpenUnitInspector={vi.fn()}
        onJumpStructureUnit={vi.fn()}
        onAddEpisode={vi.fn(() => null)}
        onUpdateEpisode={vi.fn()}
        onRemoveEpisode={vi.fn()}
        onReorderEpisodes={vi.fn()}
        onAssignEpisodesToUnit={vi.fn()}
        onDiscussEpisode={vi.fn()}
        onOpenEpisodeInspector={vi.fn()}
        onJumpStructureEpisode={vi.fn()}
        t={t}
      />,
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
    await waitFor(() => {
      expect(overrideMock).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          itemKind: 'actor_agenda',
          itemId: 'clock-shen',
          action: 'defer',
        }),
      );
    });
    unmountSandbox();

    // 3B. StructureToolbar toggles undercurrent overlay + SceneCard badge popover + SceneDetailPane
    overrideMock.mockClear();
    const { container: toolbarContainer, unmount: unmountToolbar } = render(
      <StructureToolbar
        scopeOptions={[]}
        scopeId={null}
        scopeSummary={null}
        onScopeChange={vi.fn()}
        canLocate={false}
        onLocate={vi.fn()}
        onFitWidth={vi.fn()}
        lines={[{ id: 'line-main', name: '主线' }]}
      />,
    );
    fireEvent.click(toolbarContainer.querySelector('[data-toolbar-action="display-options"]')!);
    const ucMenuItem = await screen.findByRole('menuitemcheckbox', { name: '暗流撞车' });
    expect(ucMenuItem.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(ucMenuItem);
    unmountToolbar();

    setUndercurrentOverlayEnabled(true);
    const { container: cardContainer, unmount: unmountCard } = render(
      <SceneCard
        cell={{
          nodeId: 'scene-5',
          lineId: 'line-main',
          title: '黑市拍卖会截货',
          role: 'normal',
          colStart: 4,
          colEnd: 4,
          subIndex: 0,
        }}
        displacement="none"
        visibility={{ status: 'open' }}
        showDisplacement={false}
        showVisibility={false}
      />,
    );
    const badgeBtn = cardContainer.querySelector(
      '[data-scene-undercurrent-badge]',
    ) as HTMLButtonElement;
    expect(badgeBtn).not.toBeNull();
    const sceneCardEl = cardContainer.querySelector('.scene-card');
    expect(sceneCardEl?.classList.contains('scene-card--has-undercurrent')).toBe(true);
    // Strict 0px outer-box & zero inner-flow squeeze invariant: outer corner hang (-7px/-7px), no padding-right or max-width clamp on card body/location
    const ucBadgeMatch = structureCssRaw.match(
      /\.scene-undercurrent-badge\.scene-undercurrent-badge\s*\{([^}]*)\}/,
    );
    expect(ucBadgeMatch, 'scene-undercurrent-badge rule present').not.toBeNull();
    expect(ucBadgeMatch![1]).toContain('right: -7px');
    expect(ucBadgeMatch![1]).toContain('bottom: -7px');
    expect(ucBadgeMatch![1]).toContain('box-shadow: 0 0 0 2px var(--surface-container-lowest)');
    expect(structureCssRaw).not.toContain('.scene-card--has-undercurrent .scene-card-location');
    expect(structureCssRaw).not.toContain(
      '.scene-card--has-undercurrent:not(.scene-card--has-location) .scene-card-body',
    );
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
    const items = [
      {
        feature: {
          featureId: 'f-harbor',
          mapId: 'm1',
          layerId: 'l1',
          objectId: 'obj-harbor',
          presentation: {},
        },
        object: {
          objectId: 'obj-harbor',
          domainId: 'd1',
          kind: 'settlement',
          title: '雾港',
          adoption: 'adopted',
        },
        geometry: { type: 'point', point: { x: 100, y: 100 } },
        label: '雾港',
      },
      {
        feature: {
          featureId: 'f-citadel',
          mapId: 'm1',
          layerId: 'l1',
          objectId: 'obj-citadel',
          presentation: {},
        },
        object: {
          objectId: 'obj-citadel',
          domainId: 'd1',
          kind: 'settlement',
          title: '主城',
          adoption: 'adopted',
        },
        geometry: { type: 'point', point: { x: 320, y: 200 } },
        label: '主城',
      },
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
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(() => {
        pendingRect = null;
      }),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(() => calls.push('quadraticCurveTo')),
      arc: vi.fn(() => calls.push('arc')),
      stroke: vi.fn(),
      fill: vi.fn(function (this: { fillStyle: string }) {
        if (pendingRect) {
          pillDraws.push({ ...pendingRect, fillStyle: String(this.fillStyle) });
          pendingRect = null;
        }
      }),
      setLineDash: vi.fn(),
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
      tokens: {
        nodeCardBg: 'rgb(28, 33, 40)',
      },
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
    const uniquePills: Array<{ left: number; top: number; right: number; bottom: number }> = [];
    for (const p of pillDraws) {
      const box = { left: p.x, top: p.y, right: p.x + p.w, bottom: p.y + p.h };
      const isSameRect = uniquePills.some(
        (u) =>
          Math.abs(u.left - box.left) < 0.5 &&
          Math.abs(u.top - box.top) < 0.5 &&
          Math.abs(u.right - box.right) < 0.5 &&
          Math.abs(u.bottom - box.bottom) < 0.5,
      );
      if (!isSameRect) uniquePills.push(box);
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
      worldCustomTables: [
        {
          tableId: 'tbl-economy',
          def: { name: '盐铁物价表', mode: 'multi_row' },
          rowCount: 4,
        } as never,
      ],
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
    unmount();

    // DualStyleReportReader breakthrough branch adoption
    const detail: DeepInquiryDetailResult = {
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
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
      narrativeReportMarkdown: '## 多方博弈结论\n\n三方在第三回合形成脆弱均势。',
      applyPlanCandidateCount: 2,
      applyPlanCandidates: [
        {
          candidateId: 'cand-br-1',
          targetKind: 'world-undercurrent-plan',
          title: '破局分支 A：商帮暗度陈仓联手沈砚',
          targetLabel: '下阶段暗流计划',
          summary: '商帮与沈砚互换情报，主城暗卫扑空',
          markdownBody: '',
          sourceCardIds: ['c1'],
          structuredPayload: {
            branchId: 'branch-a',
            title: '破局分支 A：商帮暗度陈仓联手沈砚',
            summary: '商帮与沈砚互换情报，主城暗卫扑空',
            pros: ['信息差张力拉满'],
            cons: ['城主猜忌值上升'],
            recommended: true,
            affectedChaptersHint: '第 6–8 章',
            asOfEpisodeId: 'ep-6',
            actorAgendaPlans: [{ actorId: 'a1' }],
            factionClocks: [{ clockId: 'fc-salt' }],
            causalRipples: [{ rippleId: 'rip-new' }],
          },
        },
        {
          candidateId: 'cand-br-2',
          targetKind: 'world-undercurrent-plan',
          title: '破局分支 B：陆长老先发制人封港',
          targetLabel: '下阶段暗流计划',
          summary: '提前引爆盐荒冲突，迫使主角亮底牌',
          markdownBody: '',
          sourceCardIds: ['c2'],
          structuredPayload: {
            branchId: 'branch-b',
            title: '破局分支 B：陆长老先发制人封港',
            summary: '提前引爆盐荒冲突，迫使主角亮底牌',
            pros: ['节奏紧凑'],
            cons: ['消耗中期伏笔'],
            actorAgendaPlans: [],
            factionClocks: [],
            causalRipples: [],
          },
        },
      ],
    };

    expect(extractSandboxBranchPlans(detail)).toHaveLength(2);

    // P0 #2 regression guard: deepInquirySlice diOpenRun / diRefreshCurrentRun MUST pass includeApplyPlanCandidates: true
    const getRunDetailMock = vi.fn().mockResolvedValue(detail);
    (
      window as unknown as { closureDesktop: { deepInquiry: Record<string, unknown> } }
    ).closureDesktop.deepInquiry.getRunDetail = getRunDetailMock;

    await useAppStore.getState().diOpenRun('inq-sandbox-1');
    expect(getRunDetailMock).toHaveBeenCalledWith({
      projectPath: PROJECT_PATH,
      runId: 'inq-sandbox-1',
      includeApplyPlanCandidates: true,
    });
    const loadedDetail = useAppStore.getState().diCurrentDetail;
    expect(loadedDetail?.applyPlanCandidates).toHaveLength(2);

    getRunDetailMock.mockClear();
    await useAppStore.getState().diRefreshCurrentRun();
    expect(getRunDetailMock).toHaveBeenCalledWith({
      projectPath: PROJECT_PATH,
      runId: 'inq-sandbox-1',
      includeApplyPlanCandidates: true,
    });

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

  it('keeps 1:1 zh-CN and en-US YAML key symmetry across all 6 touched i18n namespaces', () => {
    const pairs: Array<[string, string, string]> = [
      ['settingLocksTimeline', zhSettingLocksRaw, enSettingLocksRaw],
      ['writingReferenceDrawer', zhRefDrawerRaw, enRefDrawerRaw],
      ['outlinePage', zhOutlineRaw, enOutlineRaw],
      ['structure', zhStructureRaw, enStructureRaw],
      ['atlas', zhAtlasRaw, enAtlasRaw],
      ['deepCreative', zhDeepCreativeRaw, enDeepCreativeRaw],
    ];
    for (const [name, zhRaw, enRaw] of pairs) {
      const zhKeys = flattenKeys(loadYamlDocument(zhRaw) as Record<string, unknown>);
      const enKeys = flattenKeys(loadYamlDocument(enRaw) as Record<string, unknown>);
      expect(zhKeys, `i18n symmetry mismatch in ${name}.yaml`).toEqual(enKeys);
    }
  });
});
