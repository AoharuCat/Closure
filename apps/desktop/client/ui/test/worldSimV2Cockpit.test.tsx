import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cytoscape, { type Core, type CytoscapeOptions } from 'cytoscape';
import { parse as loadYaml } from 'yaml';
import {
  DRAMATIC_DISCREPANCY_LABELS,
  type ActorAgendaClock,
  type CausalRipple,
  type DualTrackCharacterGraphSnapshot,
  type FactionWorldClock,
  type WorldOverview,
  type WorldPatch,
  type WorldSimDashboardState,
  type WorldSimPatch,
  type WorldSliceDetail,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
  CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type {
  GraphContext,
  GraphControllerRecovery,
  GraphLayout,
  GraphRequest,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import {
  getDashboardState,
  setAutonomyMode as apiSetAutonomyMode,
  runManualTick as apiRunManualTick,
  rollbackLastTick as apiRollbackLastTick,
  overrideItem as apiOverrideItem,
  getChapterSubtextPacket,
  promoteCharacterToActiveActor,
  hasWorldSimV2Bridge,
} from '../src/shared/api/worldSim';
import {
  getDualTrackSnapshot,
  hasDualTrackCharacterGraphApi,
} from '../src/shared/api/characterGraph';
import { adoptSandboxToUndercurrent } from '../src/shared/api/deepInquiryApi';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import { projectDualBoardGraph } from '../src/features/characterGraph/GraphViewState';
import {
  mountCytoscape,
  type CytoscapeFactory,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';
import type { GraphCanvasProps } from '../src/features/characterGraph/GraphCanvas';
import zhCharGraphRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enCharGraphRaw from '../src/shared/i18n/en-US/world.yaml?raw';
import zhWorldStateRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enWorldStateRaw from '../src/shared/i18n/en-US/world.yaml?raw';

// ── Mock GraphCanvas for jsdom CharacterGraphWorkspace tests ──
let latestCanvasProps: GraphCanvasProps | null = null;
vi.mock('../src/features/characterGraph/GraphCanvas', () => ({
  GraphCanvas: (props: GraphCanvasProps) => {
    latestCanvasProps = props;
    return (
      <div data-testid="mock-graph-canvas" data-edge-count={props.graph.edges.length}>
        {props.graph.nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            data-canvas-node={node.id}
            onClick={() => props.callbacks.selectNode(node.id)}
          >
            canvas-node:{node.label}
          </button>
        ))}
        {props.graph.edges.map((edge) => (
          <button
            key={edge.id}
            type="button"
            data-canvas-edge={edge.id}
            data-track-style={edge.trackStyle ?? ''}
            data-discrepancy-badge={edge.discrepancyBadge ?? ''}
            onClick={() => props.callbacks.selectEdge(edge.selectDomainId ?? edge.id)}
          >
            canvas-edge:{edge.label}
          </button>
        ))}
      </div>
    );
  },
}));

// ── Shared Fixtures ──

const PROJECT = {
  projectId: 'proj-w9a',
  name: '暗流棋局',
  path: 'C:/private/w9a-cockpit',
  type: 'novel' as const,
};

const ACTOR_CLOCK_S: ActorAgendaClock = {
  clockId: 'clock-lin',
  projectId: PROJECT.projectId,
  actorId: 'char-lin',
  actorName: '林墨',
  tier: 'S',
  agendaTitle: '夺取北境盐道暗权',
  publicStance: '表面力主与主角同盟守城',
  privateScheme: '暗中向西境放风换取旧账册',
  activeSuperiorityChips: ['掌握城防暗桩', '熟知粮道潮汐'],
  flipThreshold: {
    ruleSummary: '若北境粮饷三日内未补齐且秘密暴露则倒戈',
    currentPressure: 86,
    triggered: false,
  },
  steps: [
    {
      stepId: 'step-1',
      order: 1,
      title: '截留第二批密信',
      defaultUnmannedAction: '买通驿卒调换蜡封',
      triggerCondition: { targetEpisodeId: 'ep-12' },
      status: 'completed_offstage',
    },
    {
      stepId: 'step-2',
      order: 2,
      title: '密会盐帮长老',
      defaultUnmannedAction: '夜渡黑水码头敲定密约',
      triggerCondition: { targetEpisodeId: 'ep-14' },
      status: 'in_progress',
    },
  ],
  unmannedOutcome: '北境补给被暗中改道，主角陷入孤城',
  nextCollisionEpisodeId: 'ep-14',
  nextCollisionHint: '第14章夜渡码头可能与主角侦查队正面撞见',
  authorOverride: 'none',
  origin: 'auto_sim_tick',
  recentMoves: [
    {
      moveId: 'move-1',
      simTickId: 'tick-01',
      interactionKind: 'alliance_formed',
      summary: '派亲信携黑玉牌夜访西境商队',
      involvedActorIds: ['char-lin', 'char-gu'],
      asOfEpisodeId: 'ep-12',
      createdAt: '2026-11-20T09:00:00Z',
    },
  ],
  lastSimTickId: 'tick-01',
  updatedAt: '2026-11-20T09:10:00Z',
};

const ACTOR_CLOCK_A: ActorAgendaClock = {
  clockId: 'clock-gu',
  projectId: PROJECT.projectId,
  actorId: 'char-gu',
  actorName: '顾清寒',
  tier: 'A',
  agendaTitle: '追查旧案真凶',
  publicStance: '维持中立观察',
  privateScheme: '借林墨试探主角底牌',
  activeSuperiorityChips: ['掌握宗门密档'],
  flipThreshold: {
    ruleSummary: '若同门遇害则彻底站队',
    currentPressure: 42,
    triggered: false,
  },
  steps: [
    {
      stepId: 'step-gu-1',
      order: 1,
      title: '核对旧城户籍',
      defaultUnmannedAction: '调阅十年前失火案卷',
      triggerCondition: { targetEpisodeId: 'ep-13' },
      status: 'in_progress',
    },
  ],
  unmannedOutcome: '查出林墨伪造证词',
  authorOverride: 'none',
  origin: 'seed_from_card',
  updatedAt: '2026-11-20T09:05:00Z',
};

const FACTION_CLOCK: FactionWorldClock = {
  clockId: 'fclock-siege',
  projectId: PROJECT.projectId,
  category: 'siege_attrition',
  title: '北境粮草围城消耗',
  ownerFactionId: 'faction-north',
  segmentsTotal: 6,
  segmentsFilled: 4,
  stageLabel: '粮价翻倍',
  customTableBindings: [{ tableId: 'tbl-logistics', rowKey: 'north-granary', columnKey: 'stock' }],
  affectedAtlasNodeIds: ['atlas-north-gate'],
  nextStageEffectSummary: '城内守军士气跌破临界值',
  estimatedImpactEpisodeId: 'ep-15',
  authorOverride: 'none',
  status: 'active',
  lastSimTickId: 'tick-01',
  updatedAt: '2026-11-20T09:10:00Z',
};

const RIPPLE_ITEM: CausalRipple = {
  rippleId: 'ripple-salt',
  projectId: PROJECT.projectId,
  simTickId: 'tick-01',
  originNodeId: 'atlas-harbor',
  targetNodeId: 'atlas-north-gate',
  originEventSummary: '黑水码头私盐失窃引发三城盘查',
  magnitude: 'faction_wide',
  channelKind: 'express_courier',
  departStoryTimeDays: 10,
  etaStoryTimeDays: 13,
  estimatedArrivalEpisodeId: 'ep-14',
  targetActorIds: ['char-lin'],
  expectedConsequenceKind: 'price_spike',
  consequenceSummary: '药材与军粮转运受阻三日',
  status: 'in_transit',
  createdAt: '2026-11-20T09:10:00Z',
};

const SIM_PATCH: WorldSimPatch = {
  simPatchId: 'sp-1',
  projectId: PROJECT.projectId,
  simTickId: 'tick-01',
  subjectId: 'character:char-lin',
  axis: 'relational',
  fieldKey: '/stance/west_faction',
  value: '已私下交换密信',
  summary: '林墨私下向西境递交盐道密图',
  storyTime: 1,
  asOfEpisodeId: 'ep-12',
  status: 'active',
  createdAt: '2026-11-20T09:10:00Z',
};

function makeDashboard(overrides: Partial<WorldSimDashboardState> = {}): WorldSimDashboardState {
  return {
    projectId: PROJECT.projectId,
    configuredAutonomyMode: 'undercurrent_auto',
    effectiveAutonomyMode: 'undercurrent_auto',
    isLegacySilentFallback: false,
    activeActorClocks: [ACTOR_CLOCK_S, ACTOR_CLOCK_A],
    factionClocks: [FACTION_CLOCK],
    ripples: [RIPPLE_ITEM],
    recentPatches: [SIM_PATCH],
    atlasOverlays: [
      {
        overlayId: 'ov-1',
        projectId: PROJECT.projectId,
        simTickId: 'tick-01',
        kind: 'route_blockade',
        atlasNodeId: 'atlas-north-gate',
        routeCondition: 'besieged_closed',
        pressureLevel: 82,
        label: '北门粮道戒严',
        status: 'active',
        updatedAt: '2026-11-20T09:10:00Z',
      },
    ],
    recentAuditLogs: [],
    promotionRecommendations: [],
    latestTick: {
      tickId: 'tick-01',
      projectId: PROJECT.projectId,
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-12',
      storyTimeDeltaDays: 3,
      gitAnchorSha: 'a1b2c3d4e5f6',
      customDeltaIds: [],
      auditSummary: {
        passedCount: 4,
        blockedCount: 0,
        warningCount: 0,
        safetyAnchorSaved: true,
      },
      status: 'committed',
      createdAt: '2026-11-20T09:10:00Z',
    },
    canRollbackLastTick: true,
    updatedAt: '2026-11-20T09:10:00Z',
    ...overrides,
  };
}

function makeDualSnapshot(
  viewMode: DualTrackCharacterGraphSnapshot['viewMode'] = 'observer_belief_diff',
): DualTrackCharacterGraphSnapshot {
  return {
    projectId: PROJECT.projectId,
    viewMode,
    asOfEpisodeId: 'ep-12',
    asOfStoryTime: 12,
    observerId: 'char-hero',
    availableEpisodeIds: ['ep-10', 'ep-11', 'ep-12'],
    nodes: [
      {
        actorId: 'char-hero',
        name: '主角沈舟',
        tier: 'S',
        hasActiveClock: false,
      },
      {
        actorId: 'char-lin',
        name: '林墨',
        tier: 'S',
        hasActiveClock: true,
        flipPressure: 86,
        recentMoves: ACTOR_CLOCK_S.recentMoves,
      },
      {
        actorId: 'char-gu',
        name: '顾清寒',
        tier: 'A',
        hasActiveClock: true,
        flipPressure: 42,
      },
    ],
    actualEdges: [
      {
        edgeId: 'edge-hero-lin',
        fromActorId: 'char-hero',
        toActorId: 'char-lin',
        track: 'history',
        relationType: '敌对暗算',
        label: '暗中设局夺权',
        polarity: 'negative',
        displayOrigin: 'undercurrent',
        summary: '林墨实际已在北境盐道暗中算计主角',
        asOfEpisodeId: 'ep-12',
        discrepancyId: 'disc-1',
      },
      {
        edgeId: 'edge-lin-gu',
        fromActorId: 'char-lin',
        toActorId: 'char-gu',
        track: 'history',
        relationType: '秘密协定',
        label: '私下互通密信',
        polarity: 'complex',
        displayOrigin: 'undercurrent',
        summary: '林墨与顾清寒私下交换账册情报',
        asOfEpisodeId: 'ep-12',
        discrepancyId: 'disc-2',
      },
    ],
    beliefEdges: [
      {
        edgeId: 'edge-hero-lin-belief',
        fromActorId: 'char-hero',
        toActorId: 'char-lin',
        track: 'belief',
        observerId: 'char-hero',
        relationType: '生死同盟',
        label: '表面信赖盟友',
        polarity: 'positive',
        displayOrigin: 'derived',
        summary: '主角仍以为林墨是坚定的守城盟友',
        asOfEpisodeId: 'ep-12',
        discrepancyId: 'disc-1',
      },
    ],
    dramaticDiscrepancies: [
      {
        discrepancyId: 'disc-1',
        fromActorId: 'char-hero',
        toActorId: 'char-lin',
        observerId: 'char-hero',
        kind: 'ally_in_name_enemy_in_fact',
        badgeLabel: DRAMATIC_DISCREPANCY_LABELS.ally_in_name_enemy_in_fact,
        actualRelationSummary: '林墨已暗中串通西境准备在北门倒戈',
        perceivedRelationSummary: '主角沈舟仍将林墨视为最信任的同盟',
        displayOrigin: 'undercurrent',
        severity: 'critical',
      },
      {
        discrepancyId: 'disc-2',
        fromActorId: 'char-lin',
        toActorId: 'char-gu',
        observerId: 'char-hero',
        kind: 'offstage_undercurrent',
        badgeLabel: DRAMATIC_DISCREPANCY_LABELS.offstage_undercurrent,
        actualRelationSummary: '两人已在幕后通过黑水码头密会',
        perceivedRelationSummary: '主角对此密会尚不知情',
        displayOrigin: 'undercurrent',
        severity: 'notable',
      },
    ],
    latestSimTickId: 'tick-01',
    generatedAt: '2026-11-20T09:12:00Z',
  };
}

function flattenKeys(node: unknown, prefix: string, out: Set<string>): void {
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object') flattenKeys(value, path, out);
      else out.add(path);
    }
  }
}

function collectValues(node: unknown, out: string[]): void {
  if (node && typeof node === 'object') {
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (value && typeof value === 'object') collectValues(value, out);
      else if (typeof value === 'string') out.push(value);
    }
  }
}

const cores: Core[] = [];
function headlessCytoscapeFactory(capture?: (options: CytoscapeOptions) => void): CytoscapeFactory {
  return (options) => {
    capture?.(options);
    const core = cytoscape({ ...options, headless: true, styleEnabled: false });
    cores.push(core);
    return core;
  };
}

beforeEach(() => {
  latestCanvasProps = null;
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  act(() => {
    runProjectResets();
  });
});

afterEach(() => {
  cleanup();
  for (const core of cores.splice(0)) {
    if (!core.destroyed()) core.destroy();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── 1. Shared API Safe Degradation & Forwarding ──

describe('Wave 9A Shared API 封装与安全降级', () => {
  it('IPC 桥未挂载时全部 API 安全降级返回 { ok: false } 且绝不抛错', async () => {
    vi.stubGlobal('closureDesktop', {});
    expect(hasWorldSimV2Bridge()).toBe(false);
    expect(hasDualTrackCharacterGraphApi()).toBe(false);

    const r1 = await getDashboardState({ projectPath: PROJECT.path });
    const r2 = await apiSetAutonomyMode({ projectPath: PROJECT.path, mode: 'undercurrent_auto' });
    const r3 = await apiRunManualTick({ projectPath: PROJECT.path });
    const r4 = await apiRollbackLastTick({ projectPath: PROJECT.path });
    const r5 = await apiOverrideItem({
      projectPath: PROJECT.path,
      itemKind: 'actor_agenda',
      itemId: 'clock-lin',
      action: 'defer',
    });
    const r6 = await getChapterSubtextPacket({ projectPath: PROJECT.path, episodeId: 'ep-12' });
    const r7 = await promoteCharacterToActiveActor({
      projectPath: PROJECT.path,
      characterId: 'char-b1',
      confirmedByAuthor: true,
    });
    const r8 = await getDualTrackSnapshot({
      projectPath: PROJECT.path,
      viewMode: 'actual_with_undercurrent',
    });
    const r9 = await adoptSandboxToUndercurrent({
      projectPath: PROJECT.path,
      runId: 'run-1',
      branchId: 'branch-a',
    });

    for (const res of [r1, r2, r3, r4, r5, r6, r7, r8, r9]) {
      expect(res.ok).toBe(false);
      expect(typeof res.error).toBe('string');
      expect((res.error ?? '').length).toBeGreaterThan(0);
    }
  });

  it('IPC 桥挂载时准确转发 worldSimV2 / characterGraph.getDualTrackSnapshot / deepInquiry.adoptSandboxToUndercurrent', async () => {
    const dashboard = makeDashboard();
    const snapshot = makeDualSnapshot('actual_with_undercurrent');
    const worldSimV2 = {
      getDashboardState: vi.fn(async () => ({ ok: true, state: dashboard })),
      setAutonomyMode: vi.fn(async () => ({
        ok: true,
        configuredMode: 'sandbox_emergent' as const,
        effectiveMode: 'sandbox_emergent' as const,
      })),
      runManualTick: vi.fn(async () => ({ ok: true, dashboard })),
      rollbackLastTick: vi.fn(async () => ({ ok: true, rolledBackTickId: 'tick-01', dashboard })),
      overrideItem: vi.fn(async () => ({ ok: true, dashboard })),
      getChapterSubtextPacket: vi.fn(async () => ({
        ok: true,
        packet: {
          projectId: PROJECT.projectId,
          episodeId: 'ep-12',
          autonomyMode: 'undercurrent_auto' as const,
        },
      })),
      promoteCharacterToActiveActor: vi.fn(async () => ({
        ok: true,
        characterId: 'char-b1',
        newTier: 'A' as const,
        clock: ACTOR_CLOCK_A,
      })),
      getDualTrackCharacterGraphSnapshot: vi.fn(async () => ({ ok: true, snapshot })),
      adoptSandboxToUndercurrent: vi.fn(async () => ({ ok: true, createdClockIds: ['clock-lin'] })),
    };
    const getDualTrackSpy = vi.fn(async () => ({ ok: true, snapshot }));
    const adoptSpy = vi.fn(async () => ({ ok: true, createdClockIds: ['clock-lin'] }));

    vi.stubGlobal('closureDesktop', {
      worldSimV2,
      characterGraph: { getDualTrackSnapshot: getDualTrackSpy },
      deepInquiry: { adoptSandboxToUndercurrent: adoptSpy },
    });

    expect(hasWorldSimV2Bridge()).toBe(true);
    expect(hasDualTrackCharacterGraphApi()).toBe(true);

    expect((await getDashboardState({ projectPath: PROJECT.path })).state?.projectId).toBe(
      PROJECT.projectId,
    );
    expect(
      (await getDualTrackSnapshot({ projectPath: PROJECT.path })).snapshot?.nodes,
    ).toHaveLength(3);
    expect(getDualTrackSpy).toHaveBeenCalledTimes(1);
    expect(
      (await adoptSandboxToUndercurrent({ projectPath: PROJECT.path, runId: 'r1', branchId: 'b1' }))
        .ok,
    ).toBe(true);
    expect(adoptSpy).toHaveBeenCalledTimes(1);
  });
});

// ── 2. worldStateSlice Actions & registerProjectReset ──

describe('worldStateSlice Wave 9A 状态机与切书彻底归零', () => {
  it('支持 setAutonomyMode / runManualTick / rollbackLastTick / overrideUndercurrentItem / promoteActorToActive 并在切书时彻底重置', async () => {
    const initialDashboard = makeDashboard();
    const rolledDashboard = makeDashboard({ canRollbackLastTick: false, latestTick: undefined });
    const worldSimV2 = {
      getDashboardState: vi.fn(async () => ({ ok: true, state: initialDashboard })),
      setAutonomyMode: vi.fn(async () => ({
        ok: true,
        configuredMode: 'sandbox_emergent' as const,
        effectiveMode: 'sandbox_emergent' as const,
      })),
      runManualTick: vi.fn(async () => ({
        ok: true,
        dashboard: initialDashboard,
        blockedAuditLogs: [],
      })),
      rollbackLastTick: vi.fn(async () => ({
        ok: true,
        rolledBackTickId: 'tick-01',
        dashboard: rolledDashboard,
      })),
      overrideItem: vi.fn(async () => ({ ok: true, dashboard: initialDashboard })),
      getChapterSubtextPacket: vi.fn(async () => ({ ok: true })),
      promoteCharacterToActiveActor: vi.fn(async () => ({
        ok: true,
        characterId: 'char-b1',
        newTier: 'A' as const,
        clock: ACTOR_CLOCK_A,
      })),
      getDualTrackCharacterGraphSnapshot: vi.fn(async () => ({ ok: true })),
      adoptSandboxToUndercurrent: vi.fn(async () => ({ ok: true })),
    };

    vi.stubGlobal('closureDesktop', { worldSimV2 });
    useAppStore.setState({ currentProject: PROJECT, worldActiveTab: 'undercurrent' });

    await useAppStore.getState().loadWorldSimDashboard({ force: true });
    expect(useAppStore.getState().worldSimDashboard?.activeActorClocks).toHaveLength(2);

    const modeRes = await useAppStore.getState().setAutonomyMode('sandbox_emergent');
    expect(modeRes.ok).toBe(true);
    expect(useAppStore.getState().worldSimDashboard?.effectiveAutonomyMode).toBe(
      'sandbox_emergent',
    );

    const tickRes = await useAppStore.getState().runManualTick({ storyTimeDeltaDays: 3 });
    expect(tickRes.ok).toBe(true);
    expect(useAppStore.getState().worldSimTickRunning).toBe(false);

    const ovRes = await useAppStore.getState().overrideUndercurrentItem({
      itemKind: 'causal_ripple',
      itemId: 'ripple-salt',
      action: 'defer',
    });
    expect(ovRes.ok).toBe(true);

    const promoteRes = await useAppStore.getState().promoteActorToActive({
      characterId: 'char-b1',
      confirmedByAuthor: true,
    });
    expect(promoteRes.ok).toBe(true);

    const rbRes = await useAppStore.getState().rollbackLastTick();
    expect(rbRes.ok).toBe(true);
    expect(useAppStore.getState().worldSimDashboard?.canRollbackLastTick).toBe(false);

    // 切书必须触发 registerProjectReset 彻底归零，杜绝跨作品残留
    act(() => {
      runProjectResets();
    });
    const afterReset = useAppStore.getState();
    expect(afterReset.worldActiveTab).toBe('state');
    expect(afterReset.worldSimDashboard).toBeNull();
    expect(afterReset.worldSimDashboardProjectPath).toBeNull();
    expect(afterReset.worldSimTickRunning).toBe(false);
    expect(afterReset.worldSimHasUnreadUpdates).toBe(false);
    expect(afterReset.worldSimLastBlockedLogs).toEqual([]);
  });
});

// ── 3. WorldStatePanel 暗流时钟驾驶舱 & CR49 只读来源微标 ──

describe('WorldStatePanel 暗流时钟驾驶舱与三轨只读微标', () => {
  const ANCHOR_T1 = {
    t: 1,
    label: '第12章',
    epRange: 'ep-12',
    title: '夜渡黑水',
    subjectCount: 1,
    patchCount: 2,
    axisCounts: { physical: 1, cognitive: 0, emotional: 0, relational: 1, factional: 0 },
  };
  const LIN_SUBJECT = {
    id: 'character:char-lin',
    type: 'character',
    name: '林墨',
    firstSeenStoryTime: 1,
    patchCount: 2,
    lastStoryTime: 1,
    axes: ['physical', 'relational'] as const,
  };
  const OVERVIEW: WorldOverview = {
    subjects: [{ ...LIN_SUBJECT, axes: ['physical', 'relational'] }],
    anchors: [ANCHOR_T1],
    patchTotal: 2,
    latestT: 1,
  };
  const DERIVED_PATCH: WorldPatch = {
    id: 'p-derived-1',
    sliceId: 'ep-12:1',
    subjectId: 'character:char-lin',
    axis: 'physical',
    path: '/location',
    op: 'replace',
    value: '北境城楼',
    summary: '正文确认林墨驻守城楼',
    storyTime: 1,
    source: 'derived',
  };
  const AMENDMENT_PATCH: WorldPatch = {
    id: 'p-amend-1',
    sliceId: 'ep-12:1',
    subjectId: 'character:char-lin',
    axis: 'relational',
    path: '/oath',
    op: 'replace',
    value: '与主角定约',
    summary: '作者修订盟约条款',
    storyTime: 1,
    source: 'amendment',
  };

  function setupWorldPanelMocks(dashboard: WorldSimDashboardState = makeDashboard()) {
    const setAutonomyModeSpy = vi.fn(
      async (input: { mode: WorldSimDashboardState['effectiveAutonomyMode'] }) => ({
        ok: true,
        configuredMode: input.mode,
        effectiveMode: input.mode,
      }),
    );
    const runManualTickSpy = vi.fn(async () => ({ ok: true, dashboard, blockedAuditLogs: [] }));
    const rollbackLastTickSpy = vi.fn(async () => ({
      ok: true,
      rolledBackTickId: 'tick-01',
      dashboard: makeDashboard({ canRollbackLastTick: false }),
    }));
    const overrideItemSpy = vi.fn(async () => ({ ok: true, dashboard }));

    vi.stubGlobal('closureDesktop', {
      world: {
        worldOverview: vi.fn(async () => OVERVIEW),
        worldSliceDetail: vi.fn(
          async (): Promise<WorldSliceDetail> => ({
            anchor: ANCHOR_T1,
            groups: [
              {
                subject: { ...LIN_SUBJECT, axes: ['physical', 'relational'] },
                patches: [DERIVED_PATCH, AMENDMENT_PATCH],
              },
            ],
          }),
        ),
        worldSubjectDetail: vi.fn(
          async (): Promise<WorldSubjectDetail> => ({
            patches: [DERIVED_PATCH, AMENDMENT_PATCH],
          }),
        ),
        onWorldChanged: vi.fn(() => () => {}),
      },
      worldSimV2: {
        getDashboardState: vi.fn(async () => ({ ok: true, state: dashboard })),
        setAutonomyMode: setAutonomyModeSpy,
        runManualTick: runManualTickSpy,
        rollbackLastTick: rollbackLastTickSpy,
        overrideItem: overrideItemSpy,
        getChapterSubtextPacket: vi.fn(async () => ({ ok: true })),
        promoteCharacterToActiveActor: vi.fn(async () => ({ ok: true })),
        getDualTrackCharacterGraphSnapshot: vi.fn(async () => ({ ok: true })),
        adoptSandboxToUndercurrent: vi.fn(async () => ({ ok: true })),
      },
    });

    useAppStore.setState({ currentProject: null });
    useAppStore.setState({ currentProject: PROJECT });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      worldActiveTab: 'state',
      worldOverview: OVERVIEW,
      worldViewHydratedPath: PROJECT.path,
      worldSimDashboard: dashboard,
      worldSimDashboardProjectPath: PROJECT.path,
      worldSimHasUnreadUpdates: true,
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        episode_outlines: [{ id: 'ep-14', index: 13, title: '夜渡黑水码头' }],
        asset_cards: [
          { id: 'char-lin', name: '林墨', type: 'character', tier: 'S' },
          {
            id: 'char-gu',
            name: '顾清寒',
            type: 'character',
            tier: 'A',
            lockedFields: ['profile'],
          },
        ],
      },
    });

    return { setAutonomyModeSpy, runManualTickSpy, rollbackLastTickSpy, overrideItemSpy };
  }

  it('渲染 3 等宽分段标签、暗流驾驶舱完整分区、80% 倒戈警戒与安全信任条，并支持自主度切换/推演脉冲/回退/延后', async () => {
    const { setAutonomyModeSpy, runManualTickSpy, rollbackLastTickSpy, overrideItemSpy } =
      setupWorldPanelMocks();
    const { container } = render(
      <ClosureFluentProvider>
        <WorldStatePanel />
      </ClosureFluentProvider>,
    );

    // 3 等宽模式切换栏：演进轨迹 | 系统表 | 暗流时钟
    const modeBar = container.querySelector('.world-mode-bar');
    expect(modeBar).not.toBeNull();
    expect(screen.getByRole('tab', { name: /演进轨迹/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /系统表/ })).toBeInTheDocument();
    const undercurrentTab = screen.getByRole('tab', { name: /暗流时钟/ });
    expect(undercurrentTab).toBeInTheDocument();
    // 共享 StatusIndicator / Fluent PresenceBadge 状态点存在（替代手写微圆点）
    expect(
      container.querySelector('[data-world-undercurrent-dot="true"].closure-status-indicator'),
    ).not.toBeNull();

    // 切入「暗流时钟」驾驶舱
    fireEvent.click(undercurrentTab);

    // 三档自主度 radiogroup
    const radioGroup = await screen.findByRole('radiogroup', { name: '世界自主度' });
    const passiveRadio = within(radioGroup).getByRole('radio', { name: '纯记账' });
    const autoRadio = within(radioGroup).getByRole('radio', { name: '暗流演化' });
    const emergentRadio = within(radioGroup).getByRole('radio', { name: '高涌现' });
    expect(autoRadio).toHaveAttribute('aria-checked', 'true');
    expect(passiveRadio).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(emergentRadio);
    await waitFor(() =>
      expect(setAutonomyModeSpy).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        mode: 'sandbox_emergent',
      }),
    );

    // 活棋手议程（S/A 级、80% 倒戈警戒线与临近倒戈语义胶囊；0-based episode_outlines.index=13 → 第 14 章）
    expect(screen.getAllByText('林墨').length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('.world-sim-actor-name')?.textContent).toBe('林墨');
    expect(screen.getByText('临近倒戈')).toBeInTheDocument();
    expect(screen.getAllByText(/第 14 章 · 夜渡黑水码头/).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/第 13 章 · 夜渡黑水码头/)).toBeNull();
    expect(container.querySelectorAll('.world-sim-flip-mark').length).toBeGreaterThan(0);

    // 宏观势力与世界倒计时
    expect(screen.getByText('北境粮草围城消耗')).toBeInTheDocument();

    // 常驻淡绿安全信任报平安条已移除（真实回退按钮保留）
    expect(screen.queryByText('✓ 自动审核已入库 · 修改前已存安全锚点')).toBeNull();

    // 推演状态条仅在运行中挂载共享 StatusIndicator(running)
    expect(
      container.querySelector(
        '[data-world-sim-live-bar="true"] .closure-status-indicator[data-status="running"]',
      ),
    ).toBeNull();
    act(() => {
      useAppStore.setState({ worldSimTickRunning: true });
    });
    expect(
      container.querySelector(
        '[data-world-sim-live-bar="true"] .closure-status-indicator[data-status="running"]',
      ),
    ).not.toBeNull();
    act(() => {
      useAppStore.setState({ worldSimTickRunning: false });
    });

    // 手动推演按钮
    fireEvent.click(screen.getByRole('button', { name: /推演本单元暗流/ }));
    await waitFor(() => expect(runManualTickSpy).toHaveBeenCalledTimes(1));

    // 回退上次按钮触发二次确认对话框，确认后调用 rollbackLastTick
    fireEvent.click(screen.getByRole('button', { name: /回退上次/ }));
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => expect(rollbackLastTickSpy).toHaveBeenCalledTimes(1));

    // 因果涟漪 [🕊️ 延后/忽略此暗流] 菜单动作
    const overrideTrigger = container.querySelector(
      '[data-world-sim-override-trigger="causal_ripple:ripple-salt"]',
    );
    expect(overrideTrigger).not.toBeNull();
    fireEvent.click(overrideTrigger!);
    const deferItem = await screen.findByRole('menuitem', { name: '延后至下一故事单元' });
    fireEvent.click(deferItem);
    await waitFor(() =>
      expect(overrideItemSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT.path,
          itemKind: 'causal_ripple',
          itemId: 'ripple-salt',
          action: 'defer',
        }),
      ),
    );
  });

  it('演进轨迹 L2 切片与 L3 主体视图呈现只读「暗流演化」与「作者修订」来源微标，且不污染正文派生真相', async () => {
    setupWorldPanelMocks();
    useAppStore.setState({
      worldActiveTab: 'state',
      worldView: {
        view: 'slice',
        viewT: 1,
        selectedSubjectId: null,
        asOfT: null,
        pathFilter: null,
        axisOn: {
          physical: true,
          cognitive: true,
          emotional: true,
          relational: true,
          factional: true,
        },
        segment: 'time',
        collapsedSubjectTypes: [],
      },
      worldSliceDetail: {
        anchor: ANCHOR_T1,
        groups: [
          {
            subject: { ...LIN_SUBJECT, axes: ['physical', 'relational'] },
            patches: [DERIVED_PATCH, AMENDMENT_PATCH],
          },
        ],
      },
      worldSliceDetailT: 1,
    });

    render(
      <ClosureFluentProvider>
        <WorldStatePanel />
      </ClosureFluentProvider>,
    );

    expect(await screen.findByText('林墨私下向西境递交盐道密图')).toBeInTheDocument();
    expect(screen.getByText('暗流演化')).toBeInTheDocument();
    expect(screen.getByText('作者修订')).toBeInTheDocument();

    // 切入 L3 主体详情同样呈现只读暗流与作者修订微标
    act(() => {
      useAppStore.setState({
        worldView: {
          ...useAppStore.getState().worldView,
          view: 'subject',
          selectedSubjectId: 'character:char-lin',
        },
        worldSubjectDetail: { patches: [DERIVED_PATCH, AMENDMENT_PATCH] },
        worldSubjectDetailSubjectId: 'character:char-lin',
      });
    });

    expect(await screen.findByText('林墨私下向西境递交盐道密图')).toBeInTheDocument();
    expect(screen.getAllByText('暗流演化').length).toBeGreaterThan(0);
    expect(screen.getAllByText('作者修订').length).toBeGreaterThan(0);
  });
});

// ── 4. CharacterGraph 明暗双局棋盘、Cytoscape 双弧与零嵌套 PanelShell ──

describe('CharacterGraph 明暗双局棋盘与零嵌套 PanelShell', () => {
  const ctx: GraphContext = {
    projectId: PROJECT.projectId,
    mode: 'authored',
    horizonRef: 'h-1',
    storyTimeRef: 't-1',
    povRef: 'pov-author',
    sourceRevision: 'src-1',
    projectionRevision: 'proj-1',
    semanticRevision: 1,
  };
  const layout: GraphLayout = {
    version: 1,
    projectId: PROJECT.projectId,
    revision: 1,
    positions: {},
    hiddenNodeIds: [],
    collapsedNodeIds: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const recovery: GraphControllerRecovery = {
    format: 'closure-character-graph-recovery',
    version: 1,
    operations: [],
    layouts: [],
  };
  const choices: CharacterGraphCharacterChoices = {
    projectId: PROJECT.projectId,
    characters: [
      { nodeId: 'char-hero', card: { id: 'char-hero', name: '主角沈舟', type: 'character' } },
      { nodeId: 'char-lin', card: { id: 'char-lin', name: '林墨', type: 'character' } },
      { nodeId: 'char-gu', card: { id: 'char-gu', name: '顾清寒', type: 'character' } },
    ],
    unmappedCharacters: [{ id: 'char-unmapped', name: '未入局盐帮长老', type: 'character' }],
  };

  function setupDualGraphWorkspace() {
    const key = graphContextKey(ctx);
    const getDualTrackSpy = vi.fn(
      async (input: { viewMode?: DualTrackCharacterGraphSnapshot['viewMode'] }) => ({
        ok: true,
        snapshot: makeDualSnapshot(input.viewMode ?? 'actual_with_undercurrent'),
      }),
    );
    const legacyApi: CharacterGraphElectronAPI = {
      readCardTemporalState: vi.fn(async () => {
        throw new Error('unused');
      }),
      readCharacterGraphSelectionOptions: vi.fn(async () => {
        throw new Error('unused');
      }),
      selectCharacterGraphContext: vi.fn(async () => {
        throw new Error('unused');
      }),
      bootstrapCharacterGraph: vi.fn(
        async (): Promise<CharacterGraphBootstrap> => ({
          status: 'available',
          projectId: PROJECT.projectId,
          context: ctx,
          options: {
            horizons: [{ ref: ctx.horizonRef, value: { kind: 'whole-book-author-plan' } }],
            times: [{ ref: ctx.storyTimeRef, value: { kind: 'ordinal-bound', ceiling: 12 } }],
            viewpoints: [{ ref: ctx.povRef, value: { kind: 'author' } }],
          },
        }),
      ),
      resolveCharacterGraphContext: vi.fn(async () => ctx),
      queryCharacterGraph: vi.fn(
        async (req: GraphRequest): Promise<QualifiedGraphResult> => ({
          requestId: req.requestId,
          context: req.context,
          qualification: { kind: 'producer-qualified', contextKey: key },
          scope: { kind: 'local', focusNodeIds: req.focusNodeIds, depth: 1 },
          completeness: 'complete',
          nodes: choices.characters.map((ch) => ({
            id: ch.nodeId,
            assetCardId: ch.card.id,
            label: ch.card.name,
            type: 'character',
            aliases: [],
            status: 'available',
            locked: false,
            qualificationKey: key,
          })),
          edges: [
            {
              id: 'edge-authored-1',
              from: 'char-hero',
              to: 'char-lin',
              relationType: '同盟',
              label: '初始盟友',
              locked: false,
              sourceRefs: ['src-1'],
              qualificationKey: key,
              domain: 'authored',
              actuality: 'established',
              evidenceState: 'supported',
              evidence: [],
            },
          ],
          diagnostics: [],
          work: { visitedNodes: 3, examinedEdges: 1, sourceReads: 1 },
        }),
      ),
      cancelCharacterGraphRead: vi.fn(async () => {}),
      openCharacterGraphEvidence: vi.fn(async () => ({ status: 'unavailable' as const })),
      openCharacterGraphCharacter: vi.fn(async () => ({ status: 'unavailable' as const })),
      readCharacterGraphLayout: vi.fn(async () => layout),
      readCharacterGraphCharacters: vi.fn(async () => choices),
      readCharacterGraphRecovery: vi.fn(async () => recovery),
      inspectCharacterGraphMutation: vi.fn(async () => ({
        projectId: PROJECT.projectId,
        semanticRevision: 1,
        fieldLocked: false,
        blockedByLock: false,
        authorized: true,
        targetDomain: 'authored' as const,
      })),
      applyCharacterGraphMutation: vi.fn(async (r) => ({
        status: 'applied' as const,
        projectId: PROJECT.projectId,
        operationId: r.operationId,
        semanticRevision: 2,
      })),
      undoCharacterGraphMutation: vi.fn(async (r) => ({
        status: 'applied' as const,
        projectId: PROJECT.projectId,
        operationId: r.operationId,
        semanticRevision: 3,
      })),
      reconcileCharacterGraphMutation: vi.fn(async (r) => ({ ...r, status: 'not-found' as const })),
      saveCharacterGraphLayout: vi.fn(async (r) => ({
        status: 'saved' as const,
        projectId: PROJECT.projectId,
        operationId: r.operationId,
        layoutRevision: 2,
      })),
      reconcileCharacterGraphLayout: vi.fn(async (r) => ({ ...r, status: 'not-found' as const })),
      admitCharacterGraphCharacters: vi.fn(async (r) => ({
        status: 'applied' as const,
        projectId: PROJECT.projectId,
        operationId: r.operationId,
        semanticRevision: 2,
      })),
      reconcileCharacterGraphCharacterAdmission: vi.fn(async (r) => ({
        ...r,
        status: 'not-found' as const,
      })),
    };

    const dashboard = makeDashboard();
    vi.stubGlobal('closureDesktop', {
      characterGraph: {
        ...legacyApi,
        getDualTrackSnapshot: getDualTrackSpy,
      },
      worldSimV2: {
        getDashboardState: vi.fn(async () => ({ ok: true, state: dashboard })),
        setAutonomyMode: vi.fn(async () => ({ ok: true })),
        runManualTick: vi.fn(async () => ({ ok: true, dashboard })),
        rollbackLastTick: vi.fn(async () => ({ ok: true, dashboard })),
        overrideItem: vi.fn(async () => ({ ok: true, dashboard })),
        getChapterSubtextPacket: vi.fn(async () => ({ ok: true })),
        promoteCharacterToActiveActor: vi.fn(async () => ({ ok: true })),
        getDualTrackCharacterGraphSnapshot: getDualTrackSpy,
        adoptSandboxToUndercurrent: vi.fn(async () => ({ ok: true })),
      },
    });

    useAppStore.setState({ currentProject: null });
    useAppStore.setState({ currentProject: PROJECT });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      characterGraphTarget: { projectPath: PROJECT.path, assetCardId: 'char-hero', requestId: 1 },
      worldSimDashboard: dashboard,
      worldSimDashboardProjectPath: PROJECT.path,
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        episode_outlines: [
          { id: 'ep-10', index: 9, title: '寒风起' },
          { id: 'ep-11', index: 10, title: '密信泄' },
          { id: 'ep-12', index: 11, title: '夜渡黑水' },
          { id: 'ep-14', index: 13, title: '黑水密会' },
        ],
        asset_cards: [
          { id: 'char-hero', name: '主角沈舟', type: 'character', tier: 'S', role: '主角' },
          { id: 'char-lin', name: '林墨', type: 'character', tier: 'S' },
          { id: 'char-gu', name: '顾清寒', type: 'character', tier: 'A' },
        ],
      },
      novelChapters: [
        {
          id: 'ep-10',
          title: '寒风起',
          sortOrder: 10,
          displayNumber: '10',
          filePath: 'c10.md',
          volumeId: 'v1',
        } as any,
        {
          id: 'ep-11',
          title: '密信泄',
          sortOrder: 11,
          displayNumber: '11',
          filePath: 'c11.md',
          volumeId: 'v1',
        } as any,
        {
          id: 'ep-12',
          title: '夜渡黑水',
          sortOrder: 12,
          displayNumber: '12',
          filePath: 'c12.md',
          volumeId: 'v1',
        } as any,
      ],
    });

    return { getDualTrackSpy };
  }

  it('projectDualBoardGraph + mountCytoscape 在双局模式下生成平行 bezier(88px) 实弧/虚弧、归零 text-margin-y、短标签截断与 DRAMATIC_DISCREPANCY_LABELS 胶囊', () => {
    const snapshot = makeDualSnapshot('observer_belief_diff');
    const longEdgeSnapshot: DualTrackCharacterGraphSnapshot = {
      ...snapshot,
      actualEdges: [
        {
          ...snapshot.actualEdges[0],
          label: '谢无涯实为玄冰魔宫暗子借丹药配额与生死台设局截夺星辰残卷',
        },
        snapshot.actualEdges[1],
      ],
    };
    const projected = projectDualBoardGraph(longEdgeSnapshot, layout, (k) => k);

    // 同一对角色 (char-hero -> char-lin) 必须拆成外实弧 + 内虚弧，且都带「明盟暗敌」胶囊，画布标签截断 <= 14 字 + …
    const actualArc = projected.edges.find((e) => e.trackStyle === 'actual_tension');
    const beliefArc = projected.edges.find((e) => e.trackStyle === 'belief_dashed');
    const undercurrentArc = projected.edges.find((e) => e.trackStyle === 'undercurrent_dotted');

    expect(actualArc).toBeDefined();
    expect(beliefArc).toBeDefined();
    expect(undercurrentArc).toBeDefined();
    expect(actualArc?.discrepancyBadge).toBe(
      DRAMATIC_DISCREPANCY_LABELS.ally_in_name_enemy_in_fact,
    );
    expect(beliefArc?.discrepancyBadge).toBe(
      DRAMATIC_DISCREPANCY_LABELS.ally_in_name_enemy_in_fact,
    );
    expect(undercurrentArc?.discrepancyBadge).toBe(
      DRAMATIC_DISCREPANCY_LABELS.offstage_undercurrent,
    );
    expect(Array.from(actualArc!.label).length).toBeLessThanOrEqual(15);
    expect(actualArc!.label.endsWith('…')).toBe(true);

    // 真实 headless Cytoscape 3.34.4 挂载验证 bezier(88px) 平行弧样式、不透明底色边框胶囊、text-margin-y: 0 与 autoFit(44)
    const captured: CytoscapeOptions[] = [];
    const callbacks = {
      selectNode: vi.fn(),
      selectEdge: vi.fn(),
      moveNode: vi.fn(),
      moveViewport: vi.fn(),
    };
    const handle = mountCytoscape(
      headlessCytoscapeFactory((opts) => captured.push(opts)),
      document.createElement('div'),
      {
        text: '#111111',
        surface: '#ffffff',
        cardSurface: '#faf9f7',
        line: '#777777',
        accent: '#222222',
        font: 'sans-serif',
        tension: '#c0392b',
        tensionBg: 'rgba(192, 57, 43, 0.11)',
        belief: '#2980b9',
        beliefBg: 'rgba(41, 128, 185, 0.11)',
        undercurrent: '#7d3c98',
        undercurrentBg: 'rgba(125, 60, 152, 0.11)',
        flipThreshold: '#d35400',
      },
      callbacks,
    );

    const core = cores.at(-1)!;
    const fitSpy = vi.spyOn(core, 'fit').mockImplementation(() => {
      core.pan({ x: 12, y: 34 });
      core.zoom(1.25);
      return core;
    });
    handle.update(projected, {}, undefined, true);
    expect(core.edges().length).toBe(projected.edges.length);
    expect(fitSpy).toHaveBeenCalledWith(undefined, 56);
    expect(callbacks.moveViewport).not.toHaveBeenCalled();

    // 静默 fit(true) 即使 Cytoscape 真实发出 pan/zoom 事件也绝不派发 moveViewport（避免只读打开 DetailPane 触发脏视图/写盘）
    core.pan({ x: 120, y: 80 });
    core.zoom(2);
    callbacks.moveViewport.mockClear();
    handle.fit(true);
    expect(callbacks.moveViewport).not.toHaveBeenCalled();

    // 非静默 fit(false)（用户主动点击「适合窗口」按钮）在视口变化时仍照常回调 moveViewport
    core.pan({ x: 240, y: 160 });
    core.zoom(2.5);
    callbacks.moveViewport.mockClear();
    handle.fit(false);
    expect(callbacks.moveViewport).toHaveBeenCalled();
    const styles = captured[0].style as Array<{ selector: string; style: Record<string, unknown> }>;
    expect(styles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          selector: 'edge',
          style: expect.objectContaining({
            'curve-style': 'bezier',
            'control-point-step-size': 108,
          }),
        }),
        expect.objectContaining({
          selector: 'edge[trackStyle = "actual_tension"]',
          style: expect.objectContaining({
            'line-style': 'solid',
            'line-color': '#c0392b',
            color: '#c0392b',
            'text-background-color': '#faf9f7',
            'text-background-opacity': 0.96,
            'text-border-width': 1,
            'text-border-color': '#c0392b',
            'text-border-opacity': 0.85,
            'text-margin-y': 0,
            width: 2.5,
          }),
        }),
        expect.objectContaining({
          selector: 'edge[trackStyle = "belief_dashed"]',
          style: expect.objectContaining({
            'line-style': 'dashed',
            'line-color': '#2980b9',
            color: '#2980b9',
            'text-background-color': '#faf9f7',
            'text-background-opacity': 0.96,
            'text-border-width': 1,
            'text-border-color': '#2980b9',
            'text-border-opacity': 0.85,
            'text-margin-y': 0,
            width: 1.8,
          }),
        }),
        expect.objectContaining({
          selector: 'edge[trackStyle = "undercurrent_dotted"]',
          style: expect.objectContaining({
            'line-style': 'dotted',
            'line-color': '#7d3c98',
            color: '#7d3c98',
            'text-background-color': '#faf9f7',
            'text-background-opacity': 0.96,
            'text-border-width': 1,
            'text-border-color': '#7d3c98',
            'text-border-opacity': 0.85,
            'text-margin-y': 0,
            width: 2,
          }),
        }),
        expect.objectContaining({
          selector: 'edge[trackStyle = "belief_lag"]',
          style: expect.objectContaining({
            'line-style': 'dashed',
            'line-color': '#2980b9',
            color: '#2980b9',
            'text-background-color': '#faf9f7',
            'text-background-opacity': 0.96,
            'text-border-width': 1,
            'text-border-color': '#2980b9',
            'text-border-opacity': 0.85,
            'text-margin-y': 0,
            width: 1.5,
          }),
        }),
      ]),
    );
    handle.destroy();
  });

  it('GraphCanvas 在停靠 DetailPane 显著收窄画布宽度(>60px)时经 rAF 自动重 fit(44)，并在卸载时取消待执行 rAF', async () => {
    const actualMod = await vi.importActual<
      typeof import('../src/features/characterGraph/GraphCanvas')
    >('../src/features/characterGraph/GraphCanvas');
    const RealGraphCanvas = actualMod.GraphCanvas;

    let resizeCb: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const pendingRafs = new Map<number, FrameRequestCallback>();
    let rafSeq = 1;
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = rafSeq++;
      pendingRafs.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.fn((id: number) => {
      pendingRafs.delete(id);
    });
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

    const projected = projectDualBoardGraph(
      makeDualSnapshot('observer_belief_diff'),
      layout,
      (k) => k,
    );
    const moveViewportSpy = vi.fn();
    const { container, unmount } = render(
      <ClosureFluentProvider>
        <RealGraphCanvas
          factory={headlessCytoscapeFactory()}
          graph={projected}
          positions={{}}
          autoFitKey="dual:observer_belief_diff:ep-12:char-hero:3:3"
          themeKey="light:default"
          callbacks={{
            selectNode: vi.fn(),
            selectEdge: vi.fn(),
            moveNode: vi.fn(),
            moveViewport: moveViewportSpy,
          }}
          t={(k) => k}
        />
      </ClosureFluentProvider>,
    );

    const canvasEl = container.querySelector('.closure-character-graph__canvas') as HTMLDivElement;
    expect(canvasEl).not.toBeNull();
    let mockWidth = 855;
    Object.defineProperty(canvasEl, 'clientWidth', { configurable: true, get: () => mockWidth });
    Object.defineProperty(canvasEl, 'clientHeight', { configurable: true, get: () => 400 });

    const core = cores.at(-1)!;
    const fitSpy = vi.spyOn(core, 'fit').mockImplementation(() => {
      core.pan({ x: 18, y: 22 });
      core.zoom(0.9);
      return core;
    });

    // 首帧 ResizeObserver 观测到 855px
    expect(resizeCb).not.toBeNull();
    act(() => {
      resizeCb!([], {} as ResizeObserver);
    });
    for (const [id, cb] of [...pendingRafs.entries()]) {
      pendingRafs.delete(id);
      cb(16);
    }
    expect(moveViewportSpy).not.toHaveBeenCalled();
    fitSpy.mockClear();

    // 停靠展开 DetailPane：画布宽度从 855px 收窄至 487px（Δ = 368px > 60px）→ 应静默调度 rAF 重 fit(44) 且零 moveViewport 脏回调
    core.pan({ x: 95, y: 65 });
    core.zoom(1.8);
    moveViewportSpy.mockClear();
    mockWidth = 487;
    act(() => {
      resizeCb!([], {} as ResizeObserver);
    });
    expect(rafSpy).toHaveBeenCalled();
    for (const [id, cb] of [...pendingRafs.entries()]) {
      pendingRafs.delete(id);
      cb(32);
    }
    expect(fitSpy).toHaveBeenCalledWith(undefined, 56);
    expect(moveViewportSpy).not.toHaveBeenCalled();

    // 再次触发宽度变化但不冲刷 rAF，立即 unmount → 必须调用 cancelAnimationFrame 清理
    mockWidth = 855;
    act(() => {
      resizeCb!([], {} as ResizeObserver);
    });
    expect(pendingRafs.size).toBe(1);
    unmount();
    expect(cancelRafSpy).toHaveBeenCalled();
  });

  it('三态一体顶栏零白屏切换、待入局 Popover、按章 Slider、S/A 棋手详情、边明暗对照卡与零嵌套 PanelShell', async () => {
    const { getDualTrackSpy } = setupDualGraphWorkspace();
    const { container } = render(
      <ClosureFluentProvider>
        <CharacterGraphWorkspace />
      </ClosureFluentProvider>,
    );

    // 初始就绪后应看到三态模式切换条与「待入局 (1)」Popover 触发器（常驻 8 卡勾选区不再铺满顶部）
    const pendingBtn = await screen.findByRole('button', { name: '待入局 (1)' });
    const radioGroup = screen.getByRole('radiogroup', { name: '棋盘局势模式' });
    expect(within(radioGroup).getByRole('radio', { name: '作者蓝图' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.queryByRole('checkbox', { name: /未入局盐帮长老/ })).toBeNull();
    fireEvent.click(pendingBtn);
    expect(await screen.findByRole('checkbox', { name: /未入局盐帮长老/ })).toBeInTheDocument();
    // 关闭待入局 Popover 后切到「按角色视野」，绝不出现 phase: choosing 四级下拉白屏
    fireEvent.click(pendingBtn);
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: '棋盘局势模式' })).getByRole('radio', {
        name: '按角色视野',
      }),
    );
    await waitFor(() =>
      expect(getDualTrackSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT.path,
          viewMode: 'observer_belief_diff',
        }),
      ),
    );
    expect(await screen.findByTestId('mock-graph-canvas')).toBeInTheDocument();
    expect(container.querySelector('.world-sim-slider')).not.toBeNull();
    expect(container.querySelector('[data-dual-observer-select="true"]')).not.toBeNull();
    expect(latestCanvasProps?.graph.edges.some((e) => e.discrepancyBadge === '明盟暗敌')).toBe(
      true,
    );

    // 选中 S 级棋手林墨 → 右侧 DetailPane 展开 ActorChessDetail，且全程零嵌套 PanelShell
    const linCanvasNode = container.querySelector('[data-canvas-node="char-lin"]');
    expect(linCanvasNode).not.toBeNull();
    fireEvent.click(linCanvasNode!);
    expect(await screen.findByText('夺取北境盐道暗权')).toBeInTheDocument();
    expect(screen.getByText('倒戈压力 86%（临界 80%）')).toBeInTheDocument();
    // 0-based episode_outlines.index=13 → 展示「第 14 章 · 黑水密会」（绝不展示第 13 章）
    expect(screen.getByText(/第 14 章 · 黑水密会/)).toBeInTheDocument();
    expect(screen.queryByText(/第 13 章 · 黑水密会/)).toBeNull();
    expect(latestCanvasProps?.autoFitKey).toContain('dual:observer_belief_diff');
    // 严格校验仅剩外层壳 + 唯一 DetailPane（绝无冗余嵌套 PanelShell）
    expect(container.querySelectorAll('.closure-panel')).toHaveLength(2);
    expect(
      container.querySelectorAll('.closure-detail-pane .closure-panel .closure-panel'),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll('.closure-character-graph__people .closure-panel'),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll('.closure-character-graph__main .closure-panel'),
    ).toHaveLength(0);

    // 选中冲突关系边 → 右侧 DetailPane 展示顶部「明暗对照卡」与 2 行省略标题（含 title 原文），全程零嵌套 PanelShell
    const conflictEdgeBtn = container.querySelector('[data-discrepancy-badge="明盟暗敌"]');
    expect(conflictEdgeBtn).not.toBeNull();
    fireEvent.click(conflictEdgeBtn!);
    expect(await screen.findByText('明暗对照')).toBeInTheDocument();
    const detailHeading = container.querySelector('.closure-character-graph__detail-title');
    expect(detailHeading).not.toBeNull();
    expect(detailHeading?.getAttribute('title')).toBe('暗中设局夺权');
    expect(screen.getByText('林墨已暗中串通西境准备在北门倒戈')).toBeInTheDocument();
    expect(screen.getByText('主角沈舟仍将林墨视为最信任的同盟')).toBeInTheDocument();
    expect(container.querySelectorAll('.closure-panel')).toHaveLength(2);
    expect(
      container.querySelectorAll('.closure-detail-pane .closure-panel .closure-panel'),
    ).toHaveLength(0);
  });
});

// ── 5. i18n 1:1 键齐平与零工程黑话红线 ──

describe('Wave 9A i18n 1:1 对称与中文零工程黑话守卫', () => {
  it('characterGraph.yaml 与 worldState.yaml 均满足 zh-CN/en-US 1:1 键对称', () => {
    for (const [label, zhRaw, enRaw] of [
      ['characterGraph', zhCharGraphRaw, enCharGraphRaw],
      ['worldState', zhWorldStateRaw, enWorldStateRaw],
    ] as const) {
      const zhDoc = loadYaml(zhRaw) as Record<string, unknown>;
      const enDoc = loadYaml(enRaw) as Record<string, unknown>;
      const zhKeys = new Set<string>();
      const enKeys = new Set<string>();
      flattenKeys(zhDoc, '', zhKeys);
      flattenKeys(enDoc, '', enKeys);
      expect([...zhKeys].sort(), `${label} zh/en 键集不一致`).toEqual([...enKeys].sort());
    }
  });

  it('zh-CN characterGraph.yaml 与 worldState.yaml 严禁漏入工程黑话（as-of-T / H / T / POV / derived / amendment / npcAutonomy / patch / Git anchor）', () => {
    const forbidden =
      /\b(as-of-T|as-of|H|T|POV|derived|amendment|npcAutonomy|patch(es)?|Git\s*anchor)\b/;
    for (const [label, zhRaw] of [
      ['characterGraph', zhCharGraphRaw],
      ['worldState', zhWorldStateRaw],
    ] as const) {
      const zhDoc = loadYaml(zhRaw) as Record<string, unknown>;
      const values: string[] = [];
      collectValues(zhDoc, values);
      for (const value of values) {
        const cleaned = value.replace(/\{[^}]+\}/g, '');
        expect(cleaned, `${label} 中文文案含禁用工程黑话：${value}`).not.toMatch(forbidden);
      }
    }
  });
});
