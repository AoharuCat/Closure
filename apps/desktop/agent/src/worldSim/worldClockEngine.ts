import {
  WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
  parseJsonLoose,
  resolveEffectiveWorldSimAutonomyMode,
  worldSimTickSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CardSchemaSpec,
  type CausalRipple,
  type FactionWorldClock,
  type WorldGuardrails,
  type WorldPatch,
  type WorldSimAtlasOverlay,
  type WorldSimAuditLog,
  type WorldSimAutonomyMode,
  type WorldSimEdge,
  type WorldSimPatch,
  type WorldSimTick,
  type WorldSimTickTriggerKind,
} from '@closure/shared-contracts';
import type { TemporalFactLagRecord } from '@closure/shared-contracts/agent-tools';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { generate, type GenerateOptions } from '../provider/ipc-provider';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  buildActorIsolatedWorldView,
  detectOffstageActorEncounters,
  filterActiveChessActors,
  runActorAgendaDriver,
  seedActorAgendaClockFromCard,
  serializeActorIsolatedViewForPrompt,
  type ActorCognitionRecord,
  type ActorFlipWarning,
  type ActorIsolatedWorldView,
  type ActorProposedDecision,
  type OffstageEncounterGroup,
  type WorldFactEntry,
} from './actorAgendaDriver';
import { computeWorldSimOutdatedLagByActor } from './actorEpistemicTension';
import { propagateCausalRipples, type CausalRippleSeed } from './causalRipplePropagator';
import {
  runFactionClockDriver,
  type ProposedCustomTableMutation,
  type WorldSimCustomTableSnapshot,
} from './factionClockDriver';
import {
  auditWorldSimProposal,
  type ProposedCardMutationAttempt,
  type WorldSimLlmAuditInput,
  type WorldSimLlmAuditOutput,
} from './worldSimAuditor';

// 统一三驱动世界时钟引擎：端口解耦、三步自动闭环（自动审核 → 双层存档 → 事务落盘），不碰 derived/amendment。

export interface WorldSimEngineStateSnapshot {
  projectId: string;
  /** 项目显式配置的自主度档位（老项目可缺省）。 */
  configuredAutonomyMode?: WorldSimAutonomyMode | null;
  /** 是否为新建或已显式启用 V2 暗流的项目。 */
  isNewOrEnabledProject?: boolean;
  /** 设定卡列表（只读消费，绝不覆写）。 */
  assetCards: readonly AssetCard[];
  growthCurves?: unknown;
  cardSchema?: CardSchemaSpec | null;
  /** 可选角色运行态（如 deceased / permanently_exited）。 */
  actorStatuses?: Readonly<Record<string, string>>;
  /** 可选 S/A 棋手当前 Atlas 驻地节点（actorId -> objectId）。 */
  actorLocationNodeIds?: Readonly<Record<string, string>>;
  actorClocks: readonly ActorAgendaClock[];
  factionClocks: readonly FactionWorldClock[];
  ripples: readonly CausalRipple[];
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
  atlasWorkspace?: AtlasWorkspace | null;
  customTables?: readonly WorldSimCustomTableSnapshot[];
  /** 世界客观事实池（含主角秘密/他方密谋，将在推演前按棋手做物理认知裁切）。 */
  worldFacts?: readonly WorldFactEntry[];
  /** 每角色显式认知记录（可源自 Shell `readAcceptedCognition` / CognitionGraph）。 */
  cognitionByActor?: Readonly<Record<string, readonly ActorCognitionRecord[]>>;
  /** 可选原始认知/物理 WorldPatch（自动复用 `getCognitionAtTime` + `projectBeliefStatus`）。 */
  worldPatches?: readonly WorldPatch[];
  /** 可选每角色在场场景 ID 列表。 */
  presentSceneIdsByActor?: Readonly<Record<string, readonly string[]>>;
  worldConstitution?: readonly string[];
  worldGuardrails?: WorldGuardrails | null;
  outlineSummary?: string;
  /** 推演前的累积故事时间（天）。 */
  currentStoryTimeDays: number;
  /** 可选整数故事时刻（与 WorldPatch / CustomTables 对齐）。 */
  currentStoryTime?: number;
  asOfEpisodeId?: string;
  episodeOrderIds?: readonly string[];
  estimatedDaysPerEpisode?: number;
  /** 本章/本轮已提取的高显著度事件种子（用于触发延迟因果涟漪）。 */
  triggerEvents?: readonly CausalRippleSeed[];
  /** 可选客观时态事实快照（用于计算棋手认知滞后时间差）。 */
  temporalFacts?: readonly TemporalFactLagRecord[];
  allowAdult?: boolean;
  targetOrdinal?: number;
}

export interface SafetyAnchorInput {
  projectId: string;
  tickId: string;
  label: string;
  prevSnapshotJson: string;
}

export interface SafetyAnchorReceipt {
  saved: boolean;
  gitAnchorSha?: string;
  prevSnapshotJson?: string;
  warning?: string;
}

export interface WorldSimCommitPayload {
  tick: WorldSimTick;
  actorClocks: ActorAgendaClock[];
  factionClocks: FactionWorldClock[];
  patches: WorldSimPatch[];
  ripples: CausalRipple[];
  edges: WorldSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
  auditLogs: WorldSimAuditLog[];
  customTableMutations: ProposedCustomTableMutation[];
  prevSnapshotJson: string;
}

export interface WorldSimCommitReceipt {
  committed: boolean;
  customDeltaIds: string[];
  error?: string;
}

export interface WorldSimLlmTickInput {
  projectId: string;
  simTickId: string;
  sessionId?: string;
  autonomyMode: WorldSimAutonomyMode;
  storyTimeDeltaDays: number;
  asOfEpisodeId?: string;
  /** 当前独立调用对应的单个活跃 S/A 棋手 ID（物理隔离：每次调用仅承载单个棋手视界）。 */
  actorId?: string;
  /** 当前独立调用对应的单个活跃 S/A 棋手名称。 */
  actorName?: string;
  /** 已经过物理认知裁切的单个棋手安全视界文本（绝无未暴露秘密及其他棋手认知视角）。 */
  isolatedActorViewsText: string;
  /** 仅包含涉及当前棋手的幕后交集碰撞组（过滤与当前棋手无关的第三方暗中交集）。 */
  encounters: readonly OffstageEncounterGroup[];
  factionClocks: readonly FactionWorldClock[];
  worldGuardrails?: WorldGuardrails | null;
}

export interface WorldSimLlmTickOutput {
  decisions: ActorProposedDecision[];
  /** 若 LLM 越权提出了设定卡改动，保留给 Step 1 审核器硬拦截记账。 */
  cardMutationAttempts?: ProposedCardMutationAttempt[];
}

export interface WorldSimLlmDriver {
  proposeActorMoves?: (input: WorldSimLlmTickInput) => Promise<WorldSimLlmTickOutput | null>;
  auditProposal?: (input: WorldSimLlmAuditInput) => Promise<WorldSimLlmAuditOutput | null>;
}

export interface WorldClockEnginePorts {
  loadState(
    projectId: string,
    asOfEpisodeId?: string,
  ): Promise<WorldSimEngineStateSnapshot> | WorldSimEngineStateSnapshot;
  /**
   * Step 2 存档端口：由 Shell 注入既有 `createMilestoneCheckpoint({ category: 'safety-anchor', label })`
   * 与 SQLite 前像捕获。
   */
  createSafetyAnchor(input: SafetyAnchorInput): Promise<SafetyAnchorReceipt> | SafetyAnchorReceipt;
  /**
   * Step 3 事务提交端口：由 Shell `worldSimV2Repository` 在单事务内写入全部暗流表与
   * `source = 'world_sim_v2'` 自定义系统表增量，并返回 `customDeltaIds`。
   */
  commitTick(
    payload: WorldSimCommitPayload,
  ): Promise<WorldSimCommitReceipt> | WorldSimCommitReceipt;
  /** 可选 LLM 策略与轻量语义审核驱动（不传时全程纯代码确定性运行）。 */
  llm?: WorldSimLlmDriver;
  nowIso?: () => string;
  createId?: (prefix: string) => string;
}

export interface RunWorldSimTickRequest {
  projectId: string;
  triggerKind: WorldSimTickTriggerKind;
  sessionId?: string;
  asOfEpisodeId?: string;
  storyTimeDeltaDays: number;
  /** 显式覆盖自主度档位（通常留空，按项目配置与向后兼容规则自动解析）。 */
  autonomyModeOverride?: WorldSimAutonomyMode;
  reason?: string;
  triggerEvents?: readonly CausalRippleSeed[];
  /** 可选额外传入的设定卡越权修改测试项或外部草案。 */
  externalLlmDecisions?: readonly ActorProposedDecision[];
  externalCardMutationAttempts?: readonly ProposedCardMutationAttempt[];
  tickId?: string;
}

export interface RunWorldSimTickResult {
  ok: boolean;
  skipped: boolean;
  skipReason?: 'passive_ledger' | 'legacy_silent_fallback' | 'no_changes';
  effectiveAutonomyMode: WorldSimAutonomyMode;
  tick?: WorldSimTick;
  actorClocks: ActorAgendaClock[];
  factionClocks: FactionWorldClock[];
  patches: WorldSimPatch[];
  ripples: CausalRipple[];
  arrivedRipples: CausalRipple[];
  edges: WorldSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
  customTableMutations: ProposedCustomTableMutation[];
  auditLogs: WorldSimAuditLog[];
  blockedAuditLogs: WorldSimAuditLog[];
  gentleReminders: string[];
  flipWarnings: ActorFlipWarning[];
  isolatedViewsByActor: Record<string, ActorIsolatedWorldView>;
  error?: string;
}

export interface ShouldTriggerAutoTickInput {
  configuredAutonomyMode?: WorldSimAutonomyMode | null;
  hasAnyNpcAutonomy: boolean;
  isNewOrEnabledProject?: boolean;
  isStoryUnitBoundary?: boolean;
  storyTimeDeltaDays?: number;
  storyTimeTriggerDeltaDays?: number;
  triggerOnStoryUnitBoundary?: boolean;
}

export interface ShouldTriggerAutoTickDecision {
  shouldTrigger: boolean;
  effectiveAutonomyMode: WorldSimAutonomyMode;
  triggerKind?: 'story_unit_boundary' | 'story_time_jump';
  reason: string;
}

/**
 * 纯代码判定写后是否应异步触发后台暗流推演（供 `chapter-chain` / `world-extractor` 钩子复用）：
 * - `passive_ledger` 或静默兼容老书：绝不触发（零额外 Token）；
 * - 命中 `StoryUnit` 收尾边界 或 `storyTimeDeltaDays >= threshold`（默认 3 天）时触发。
 */
export function shouldTriggerAutoWorldSimTick(
  input: ShouldTriggerAutoTickInput,
): ShouldTriggerAutoTickDecision {
  const effectiveMode = resolveEffectiveWorldSimAutonomyMode(
    input.configuredAutonomyMode,
    input.hasAnyNpcAutonomy,
    input.isNewOrEnabledProject === true,
  );
  if (effectiveMode === 'passive_ledger') {
    return {
      shouldTrigger: false,
      effectiveAutonomyMode: effectiveMode,
      reason: '当前处于纯记账或静默兼容模式，跳过后台推演',
    };
  }
  const allowBoundary = input.triggerOnStoryUnitBoundary !== false;
  if (allowBoundary && input.isStoryUnitBoundary) {
    return {
      shouldTrigger: true,
      effectiveAutonomyMode: effectiveMode,
      triggerKind: 'story_unit_boundary',
      reason: '命中情节单元（StoryUnit）收尾边界，触发暗流推演',
    };
  }
  const threshold =
    input.storyTimeTriggerDeltaDays !== undefined && input.storyTimeTriggerDeltaDays > 0
      ? input.storyTimeTriggerDeltaDays
      : WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS;
  const delta = input.storyTimeDeltaDays ?? 0;
  if (delta >= threshold) {
    return {
      shouldTrigger: true,
      effectiveAutonomyMode: effectiveMode,
      triggerKind: 'story_time_jump',
      reason: `故事时间跨度 Δt=${delta} 天 ≥ 阈值 ${threshold} 天，触发暗流推演`,
    };
  }
  return {
    shouldTrigger: false,
    effectiveAutonomyMode: effectiveMode,
    reason: `未命中单元边界且 Δt=${delta} 天 < ${threshold} 天，保持低开销不空转`,
  };
}

function hasAnySeededNpcAutonomy(cards: readonly AssetCard[]): boolean {
  for (const card of cards) {
    if (card.type !== 'character' || !card.npcAutonomy) continue;
    const a = card.npcAutonomy;
    if (
      a.independentAgenda?.trim() ||
      a.localSuperiority?.trim() ||
      a.resourceCeiling?.trim() ||
      a.flipPrerequisites?.trim()
    ) {
      return true;
    }
  }
  return false;
}

function buildPrevSnapshotJson(state: WorldSimEngineStateSnapshot): string {
  return JSON.stringify({
    schemaVersion: 1,
    projectId: state.projectId,
    asOfEpisodeId: state.asOfEpisodeId,
    currentStoryTimeDays: state.currentStoryTimeDays,
    actorClocks: state.actorClocks,
    factionClocks: state.factionClocks,
    ripples: state.ripples,
    atlasOverlays: state.atlasOverlays ?? [],
  });
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  return parseJsonLoose<Record<string, unknown>>(raw, { root: 'object' }) ?? null;
}

/**
 * 可选内置 IPC LLM 驱动工厂：复用 `prompts/world-sim-tick-agent.yaml` 与 `prompts/world-sim-auditor-agent.yaml`
 * 及 `ipc-provider.generate`；仅当宿主明确装配时启用，未装配时引擎 100% 纯代码确定性运行。
 */
export function createIpcWorldSimLlmDriver(
  options: {
    sessionId?: string;
    tickGenerateOptions?: GenerateOptions;
    auditGenerateOptions?: GenerateOptions;
    abortSignal?: AbortSignal;
  } = {},
): WorldSimLlmDriver {
  const pickSessionId = (...values: Array<string | undefined>): string | undefined =>
    values.map((v) => (typeof v === 'string' ? v.trim() : '')).find((v) => v.length > 0);
  return {
    async proposeActorMoves(input) {
      const prompt = await loadAgentPrompt('world-sim-tick-agent');
      if (!prompt.system && !prompt.userTemplate) return null;
      const rendered = renderTemplate(prompt.userTemplate, {
        autonomyMode: input.autonomyMode,
        storyTimeDeltaDays: String(input.storyTimeDeltaDays),
        asOfEpisodeId: input.asOfEpisodeId ?? '未指定',
        isolatedActorViews: input.isolatedActorViewsText,
        encounterGroups: formatCompactPromptKv(input.encounters),
        factionClockSnapshots: formatCompactPromptKv(
          input.factionClocks.map(
            ({ clockId, title, category, segmentsFilled, segmentsTotal, stageLabel }) => ({
              clockId,
              title,
              category,
              segmentsFilled,
              segmentsTotal,
              stageLabel,
            }),
          ),
        ),
        worldGuardrails: formatCompactPromptKv(input.worldGuardrails ?? {}),
      });
      const signal = options.abortSignal ?? new AbortController().signal;
      const messageId = input.actorId
        ? `wsim_tick_${input.simTickId}_${input.actorId}`
        : `wsim_tick_${input.simTickId}`;
      const { sessionId: tickOptSessionId, ...restTickOptions } = options.tickGenerateOptions ?? {};
      const sessionId = pickSessionId(input.sessionId, tickOptSessionId, options.sessionId);
      const res = await generate(
        [{ id: messageId, role: 'user', content: rendered, createdAt: Date.now() }],
        prompt.system,
        [],
        signal,
        {
          lane: 'background',
          taskType: 'world-sim-v2-tick',
          ...restTickOptions,
          ...(sessionId ? { sessionId } : {}),
        },
      );
      const parsed = parseJsonObjectLoose(res.content);
      if (!parsed || !Array.isArray(parsed.decisions)) return null;
      const decisions = parsed.decisions.filter((d): d is ActorProposedDecision =>
        Boolean(
          d &&
            typeof d === 'object' &&
            typeof (d as Record<string, unknown>).actorId === 'string' &&
            (!input.actorId || (d as Record<string, unknown>).actorId === input.actorId),
        ),
      );
      const cardMutationAttempts = Array.isArray(parsed.cardMutationAttempts)
        ? (parsed.cardMutationAttempts as ProposedCardMutationAttempt[])
        : undefined;
      return { decisions, ...(cardMutationAttempts?.length ? { cardMutationAttempts } : {}) };
    },
    async auditProposal(input) {
      const prompt = await loadAgentPrompt('world-sim-auditor-agent');
      if (!prompt.system && !prompt.userTemplate) return null;
      const rendered = renderTemplate(prompt.userTemplate, {
        autonomyMode: input.autonomyMode,
        asOfEpisodeId: input.asOfEpisodeId ?? '未指定',
        proposalJson: formatCompactPromptKv(input.proposalSummary),
        worldConstitution: formatCompactPromptKv(input.worldConstitution ?? []),
        outlineSummary: input.outlineSummary ?? '无',
        cognitionWhitelistSummary: input.cognitionWhitelistSummary,
      });
      const signal = options.abortSignal ?? new AbortController().signal;
      const { sessionId: auditOptSessionId, ...restAuditOptions } =
        options.auditGenerateOptions ?? {};
      const inputSessionId = (input as { sessionId?: string }).sessionId;
      const sessionId = pickSessionId(inputSessionId, auditOptSessionId, options.sessionId);
      const res = await generate(
        [
          {
            id: `wsim_audit_${input.simTickId}`,
            role: 'user',
            content: rendered,
            createdAt: Date.now(),
          },
        ],
        prompt.system,
        [],
        signal,
        {
          lane: 'background',
          taskType: 'world-sim-v2-audit',
          ...restAuditOptions,
          ...(sessionId ? { sessionId } : {}),
        },
      );
      const parsed = parseJsonObjectLoose(res.content);
      if (!parsed || typeof parsed.verdict !== 'string') return null;
      return {
        verdict:
          parsed.verdict === 'partial_block' || parsed.verdict === 'warn' ? parsed.verdict : 'pass',
        ...(Array.isArray(parsed.blockedItems)
          ? { blockedItems: parsed.blockedItems as WorldSimLlmAuditOutput['blockedItems'] }
          : {}),
        ...(Array.isArray(parsed.warnings)
          ? { warnings: parsed.warnings as WorldSimLlmAuditOutput['warnings'] }
          : {}),
        ...(typeof parsed.note === 'string' ? { note: parsed.note } : {}),
      };
    },
  };
}

export interface WorldClockEngine {
  runTick(request: RunWorldSimTickRequest): Promise<RunWorldSimTickResult>;
}

/**
 * 创建统一三驱动世界时钟引擎（`WorldClockEngine`）。
 */
export function createWorldClockEngine(ports: WorldClockEnginePorts): WorldClockEngine {
  let idCounter = 0;

  return {
    async runTick(request: RunWorldSimTickRequest): Promise<RunWorldSimTickResult> {
      const nowIso = ports.nowIso ?? (() => new Date().toISOString());
      const createId =
        ports.createId ??
        ((prefix: string) => `${prefix}_${Date.now().toString(36)}_${++idCounter}`);
      const deltaDays = Math.max(
        0,
        Number.isFinite(request.storyTimeDeltaDays) ? request.storyTimeDeltaDays : 0,
      );

      // 1. 读取当前只读快照
      const state = await ports.loadState(request.projectId, request.asOfEpisodeId);
      const asOfEpisodeId = request.asOfEpisodeId ?? state.asOfEpisodeId;
      const hasAnyAutonomy =
        hasAnySeededNpcAutonomy(state.assetCards) || state.actorClocks.length > 0;

      // 2. 解析三档世界自主度（严格尊重 passive_ledger 与老书静默兼容）
      const resolvedMode =
        request.autonomyModeOverride ??
        resolveEffectiveWorldSimAutonomyMode(
          state.configuredAutonomyMode,
          hasAnyAutonomy,
          state.isNewOrEnabledProject === true ||
            request.triggerKind === 'manual' ||
            request.triggerKind === 'deep_inquiry_adopted' ||
            request.triggerKind === 'promotion_seeded',
        );

      const isExplicitPassive =
        request.autonomyModeOverride === 'passive_ledger' ||
        (request.autonomyModeOverride === undefined &&
          state.configuredAutonomyMode === 'passive_ledger');

      if (resolvedMode === 'passive_ledger') {
        return {
          ok: true,
          skipped: true,
          skipReason: isExplicitPassive ? 'passive_ledger' : 'legacy_silent_fallback',
          effectiveAutonomyMode: 'passive_ledger',
          actorClocks: [],
          factionClocks: [],
          patches: [],
          ripples: [],
          arrivedRipples: [],
          edges: [],
          atlasOverlays: [],
          customTableMutations: [],
          auditLogs: [],
          blockedAuditLogs: [],
          gentleReminders: [],
          flipWarnings: [],
          isolatedViewsByActor: {},
        };
      }

      const simTickId = request.tickId ?? createId('tick');
      const timestamp = nowIso();
      const nextStoryTimeDays = state.currentStoryTimeDays + deltaDays;
      const nextStoryTime =
        state.currentStoryTime !== undefined
          ? state.currentStoryTime + Math.round(deltaDays)
          : undefined;

      // 3. 预推进既有在途涟漪（到点方可解锁目标棋手本轮的认知知情态！）
      const preRipplePass = propagateCausalRipples({
        projectId: request.projectId,
        simTickId,
        currentStoryTimeDays: nextStoryTimeDays,
        currentStoryTime: nextStoryTime,
        asOfEpisodeId,
        atlasWorkspace: state.atlasWorkspace,
        atlasOverlays: state.atlasOverlays,
        existingRipples: state.ripples,
        newSeeds: [...(state.triggerEvents ?? []), ...(request.triggerEvents ?? [])],
        actorLocationNodeIds: state.actorLocationNodeIds,
        episodeOrderIds: state.episodeOrderIds,
        estimatedDaysPerEpisode: state.estimatedDaysPerEpisode,
        nowIso: () => timestamp,
        createId,
      });

      const effectiveArrivedRipples: CausalRipple[] = [
        ...state.ripples.filter((r) => r.status === 'arrived'),
        ...preRipplePass.newlyArrivedRipples,
      ];
      const arrivedIds = new Set(effectiveArrivedRipples.map((r) => r.rippleId));
      const effectiveInTransitRipples: CausalRipple[] = [
        ...state.ripples.filter((r) => r.status === 'in_transit' && !arrivedIds.has(r.rippleId)),
        ...preRipplePass.updatedRipples.filter((r) => r.status === 'in_transit'),
      ];

      // 4. 驱动二：势力与宏观环境时钟（纯代码 AST 扣减 + 阈值推进）
      const factionResult = runFactionClockDriver({
        projectId: request.projectId,
        simTickId,
        autonomyMode: resolvedMode,
        storyTimeDeltaDays: deltaDays,
        currentStoryTimeDays: nextStoryTimeDays,
        currentStoryTime: nextStoryTime,
        asOfEpisodeId,
        factionClocks: state.factionClocks,
        customTables: state.customTables,
        atlasWorkspace: state.atlasWorkspace,
        nowIso: () => timestamp,
        createId,
      });

      const outdatedLagByActor = computeWorldSimOutdatedLagByActor(state, nextStoryTime);
      let llmDecisions: ActorProposedDecision[] = [...(request.externalLlmDecisions ?? [])];
      let cardMutationAttempts: ProposedCardMutationAttempt[] = [
        ...(request.externalCardMutationAttempts ?? []),
      ];
      let hasLlmProposals = llmDecisions.length > 0;

      if (ports.llm?.proposeActorMoves) {
        const { eligible } = filterActiveChessActors(
          state.assetCards,
          state.growthCurves,
          state.actorStatuses,
        );
        if (eligible.length > 0) {
          // 仅构造物理认知裁剪视界与碰撞组（只读零副作用、不消耗 createId），绝不把未裁剪 worldFacts 喂给 LLM
          const eligibleSet = new Set(eligible.map((a) => a.card.id));
          const previewClocks: ActorAgendaClock[] = [];
          const existingByActor = new Map(state.actorClocks.map((c) => [c.actorId, c]));
          const isolatedViews: ActorIsolatedWorldView[] = [];
          for (const { card, tier } of eligible) {
            const clock =
              existingByActor.get(card.id) ??
              (card.npcAutonomy &&
              (card.npcAutonomy.independentAgenda?.trim() ||
                card.npcAutonomy.localSuperiority?.trim() ||
                card.npcAutonomy.flipPrerequisites?.trim())
                ? seedActorAgendaClockFromCard({
                    projectId: request.projectId,
                    card,
                    tier,
                    asOfEpisodeId,
                    nowIso: () => timestamp,
                  })
                : undefined);
            if (clock && eligibleSet.has(clock.actorId)) {
              previewClocks.push(clock);
            }
            isolatedViews.push(
              buildActorIsolatedWorldView({
                actorId: card.id,
                actorName: card.name,
                asOfEpisodeId,
                currentStoryTimeDays: nextStoryTimeDays,
                actorLocationNodeId: state.actorLocationNodeIds?.[card.id],
                worldFacts: state.worldFacts ?? [],
                actorCognitionRecords: state.cognitionByActor?.[card.id],
                worldPatches: state.worldPatches,
                asOfStoryTime: nextStoryTime,
                actorPresentSceneIds: state.presentSceneIdsByActor?.[card.id],
                arrivedRipples: effectiveArrivedRipples,
                inTransitRipples: effectiveInTransitRipples,
                outdatedLag: outdatedLagByActor[card.id],
              }),
            );
          }
          const previewEncounters = detectOffstageActorEncounters(previewClocks, {
            actorLocationNodeIds: state.actorLocationNodeIds,
            asOfEpisodeId,
          });
          const effectiveFactionClocks =
            factionResult.updatedClocks.length > 0
              ? factionResult.updatedClocks
              : state.factionClocks;
          // 按每位活跃 S/A 棋手逐一独立调用 LLM，物理隔离单次上下文（绝不把多名棋手的认知视角拼进同一 Prompt）
          for (const view of isolatedViews) {
            const singleActorViewText = serializeActorIsolatedViewForPrompt(view);
            const actorEncounters = previewEncounters.filter((enc) =>
              enc.actorIds.includes(view.actorId),
            );
            try {
              const llmOut = await ports.llm.proposeActorMoves({
                projectId: request.projectId,
                simTickId,
                ...(request.sessionId ? { sessionId: request.sessionId } : {}),
                autonomyMode: resolvedMode,
                storyTimeDeltaDays: deltaDays,
                asOfEpisodeId,
                actorId: view.actorId,
                actorName: view.actorName,
                isolatedActorViewsText: singleActorViewText,
                encounters: actorEncounters,
                factionClocks: effectiveFactionClocks,
                worldGuardrails: state.worldGuardrails,
              });
              if (llmOut) {
                const scopedDecisions = llmOut.decisions.filter((d) => d.actorId === view.actorId);
                if (scopedDecisions.length > 0) {
                  llmDecisions = [...llmDecisions, ...scopedDecisions];
                  hasLlmProposals = true;
                }
                if (llmOut.cardMutationAttempts?.length) {
                  cardMutationAttempts = [...cardMutationAttempts, ...llmOut.cardMutationAttempts];
                }
              }
            } catch {
              // 单个棋手 LLM 策略调用失败时自动无缝退回纯代码确定性推演，不影响其他棋手且绝不卡死创作流
            }
          }
        }
      }

      // 6. 驱动一：活棋手人物时钟（S/A 过滤 + 认知物理裁切 + 四类交互）
      const actorResult = runActorAgendaDriver({
        projectId: request.projectId,
        simTickId,
        autonomyMode: resolvedMode,
        storyTimeDeltaDays: deltaDays,
        currentStoryTimeDays: nextStoryTimeDays,
        currentStoryTime: nextStoryTime,
        asOfEpisodeId,
        assetCards: state.assetCards,
        growthCurves: state.growthCurves,
        actorStatuses: state.actorStatuses,
        actorLocationNodeIds: state.actorLocationNodeIds,
        existingClocks: state.actorClocks,
        customTables: state.customTables,
        worldFacts: state.worldFacts,
        cognitionByActor: state.cognitionByActor,
        worldPatches: state.worldPatches,
        presentSceneIdsByActor: state.presentSceneIdsByActor,
        arrivedRipples: effectiveArrivedRipples,
        inTransitRipples: effectiveInTransitRipples,
        outdatedLagByActor,
        llmDecisions,
        nowIso: () => timestamp,
        createId,
      });

      // 7. 驱动三（后段）：将驱动一与驱动二本轮新发射的涟漪种子运行 Dijkstra 延迟入队
      const activeOverlaysForPostRipple = [
        ...(state.atlasOverlays ?? []),
        ...factionResult.atlasOverlays,
      ];
      const postSeeds = [...actorResult.rippleSeeds, ...factionResult.rippleSeeds];
      const postRipplePass =
        postSeeds.length > 0
          ? propagateCausalRipples({
              projectId: request.projectId,
              simTickId,
              currentStoryTimeDays: nextStoryTimeDays,
              currentStoryTime: nextStoryTime,
              asOfEpisodeId,
              atlasWorkspace: state.atlasWorkspace,
              atlasOverlays: activeOverlaysForPostRipple,
              existingRipples: [],
              newSeeds: postSeeds,
              actorLocationNodeIds: state.actorLocationNodeIds,
              episodeOrderIds: state.episodeOrderIds,
              estimatedDaysPerEpisode: state.estimatedDaysPerEpisode,
              nowIso: () => timestamp,
              createId,
            })
          : null;

      // 组装候选涟漪（按 rippleId 精确映射来源棋手与证据溯源，交 Step 1 审核）
      const diagByRippleId = new Map<
        string,
        { sourceActorId?: string; evidenceFactIds?: string[] }
      >();
      for (const d of preRipplePass.pathDiagnostics) {
        diagByRippleId.set(d.rippleId, {
          ...(d.sourceActorId ? { sourceActorId: d.sourceActorId } : {}),
          ...(d.evidenceFactIds ? { evidenceFactIds: d.evidenceFactIds } : {}),
        });
      }
      for (const d of postRipplePass?.pathDiagnostics ?? []) {
        diagByRippleId.set(d.rippleId, {
          ...(d.sourceActorId ? { sourceActorId: d.sourceActorId } : {}),
          ...(d.evidenceFactIds ? { evidenceFactIds: d.evidenceFactIds } : {}),
        });
      }
      const auditableRipples = [
        ...preRipplePass.updatedRipples,
        ...(postRipplePass?.updatedRipples ?? []),
      ].map((ripple) => {
        const meta = diagByRippleId.get(ripple.rippleId);
        return {
          ripple,
          ...(meta?.sourceActorId ? { sourceActorId: meta.sourceActorId } : {}),
          ...(meta?.evidenceFactIds ? { evidenceFactIds: meta.evidenceFactIds } : {}),
        };
      });

      // ── Step 1：自动审核（纯代码硬闸 + 可选轻量语义审核，局部剔除不崩）──
      const auditResult = await auditWorldSimProposal({
        proposal: {
          projectId: request.projectId,
          simTickId,
          autonomyMode: resolvedMode,
          ...(asOfEpisodeId ? { asOfEpisodeId } : {}),
          actorClockUpdates: actorResult.clockUpdates,
          factionClockUpdates: factionResult.updatedClocks,
          actorPatches: actorResult.patches,
          systemPatches: [
            ...preRipplePass.cognitionPatches,
            ...factionResult.patches,
            ...(postRipplePass?.cognitionPatches ?? []),
          ],
          ripples: auditableRipples,
          edges: actorResult.edges,
          atlasOverlays: [
            ...preRipplePass.atlasOverlays,
            ...factionResult.atlasOverlays,
            ...actorResult.atlasOverlays,
            ...(postRipplePass?.atlasOverlays ?? []),
          ],
          customTableMutations: [
            ...factionResult.customTableMutations,
            ...actorResult.customTableMutations,
          ],
          cardMutationAttempts,
        },
        assetCards: state.assetCards,
        cardSchema: state.cardSchema,
        isolatedViewsByActor: actorResult.isolatedViewsByActor,
        previousFactionClocks: state.factionClocks,
        customTables: state.customTables,
        worldConstitution: state.worldConstitution,
        worldGuardrails: state.worldGuardrails,
        outlineSummary: state.outlineSummary,
        hasLlmGeneratedProposals: hasLlmProposals,
        semanticAuditor: ports.llm?.auditProposal
          ? request.sessionId
            ? (auditInput) =>
                ports.llm!.auditProposal!({
                  ...auditInput,
                  sessionId: request.sessionId,
                } as typeof auditInput)
            : ports.llm.auditProposal
          : undefined,
        nowIso: () => timestamp,
        createId,
      });

      const hasAnythingToCommit =
        auditResult.accepted.actorClocks.length > 0 ||
        auditResult.accepted.factionClocks.length > 0 ||
        auditResult.accepted.patches.length > 0 ||
        auditResult.accepted.ripples.length > 0 ||
        auditResult.accepted.edges.length > 0 ||
        auditResult.accepted.atlasOverlays.length > 0 ||
        auditResult.accepted.customTableMutations.length > 0 ||
        auditResult.auditLogs.length > 0;

      if (!hasAnythingToCommit && request.triggerKind !== 'manual') {
        return {
          ok: true,
          skipped: true,
          skipReason: 'no_changes',
          effectiveAutonomyMode: resolvedMode,
          actorClocks: [],
          factionClocks: [],
          patches: [],
          ripples: [],
          arrivedRipples: [],
          edges: [],
          atlasOverlays: [],
          customTableMutations: [],
          auditLogs: [],
          blockedAuditLogs: [],
          gentleReminders: [],
          flipWarnings: actorResult.flipWarnings,
          isolatedViewsByActor: actorResult.isolatedViewsByActor,
        };
      }

      // ── Step 2：修改前自动存一次档（双层安全锚点：Git safety-anchor + SQLite 前像）──
      const prevSnapshotJson = buildPrevSnapshotJson(state);
      let anchorReceipt: SafetyAnchorReceipt;
      try {
        anchorReceipt = await ports.createSafetyAnchor({
          projectId: request.projectId,
          tickId: simTickId,
          label: `world-sim-v2:tick-${simTickId}`,
          prevSnapshotJson,
        });
      } catch (err) {
        // 锚点异常时温和降级记录告警，不破坏 SQLite 前像保底
        anchorReceipt = {
          saved: false,
          prevSnapshotJson,
          warning: err instanceof Error ? err.message : String(err),
        };
      }

      const tickNoteParts = [
        request.reason,
        auditResult.summary.note,
        anchorReceipt.warning ? `安全锚点提醒：${anchorReceipt.warning}` : undefined,
      ].filter((s): s is string => Boolean(s && s.trim()));

      const draftTick = worldSimTickSchema.parse({
        tickId: simTickId,
        projectId: request.projectId,
        triggerKind: request.triggerKind,
        autonomyMode: resolvedMode,
        ...(asOfEpisodeId ? { asOfEpisodeId } : {}),
        storyTimeDeltaDays: deltaDays,
        ...(anchorReceipt.gitAnchorSha ? { gitAnchorSha: anchorReceipt.gitAnchorSha } : {}),
        prevSnapshotJson: anchorReceipt.prevSnapshotJson ?? prevSnapshotJson,
        customDeltaIds: [],
        auditSummary: {
          passedCount: auditResult.summary.passedCount,
          blockedCount: auditResult.summary.blockedCount,
          warningCount: auditResult.summary.warningCount,
          safetyAnchorSaved: anchorReceipt.saved,
          ...(tickNoteParts.length > 0 ? { note: tickNoteParts.join('；') } : {}),
        },
        status: 'committed',
        createdAt: timestamp,
      });

      // ── Step 3：自动落盘提交（免弹窗，全量经同一事务落暗流表）──
      const commitReceipt = await ports.commitTick({
        tick: draftTick,
        actorClocks: auditResult.accepted.actorClocks,
        factionClocks: auditResult.accepted.factionClocks,
        patches: auditResult.accepted.patches,
        ripples: auditResult.accepted.ripples,
        edges: auditResult.accepted.edges,
        atlasOverlays: auditResult.accepted.atlasOverlays,
        auditLogs: auditResult.auditLogs,
        customTableMutations: auditResult.accepted.customTableMutations,
        prevSnapshotJson: anchorReceipt.prevSnapshotJson ?? prevSnapshotJson,
      });

      if (!commitReceipt.committed) {
        return {
          ok: false,
          skipped: false,
          effectiveAutonomyMode: resolvedMode,
          actorClocks: [],
          factionClocks: [],
          patches: [],
          ripples: [],
          arrivedRipples: [],
          edges: [],
          atlasOverlays: [],
          customTableMutations: [],
          auditLogs: auditResult.auditLogs,
          blockedAuditLogs: auditResult.blockedLogs,
          gentleReminders: auditResult.gentleReminders,
          flipWarnings: actorResult.flipWarnings,
          isolatedViewsByActor: actorResult.isolatedViewsByActor,
          error: commitReceipt.error ?? '世界暗流推演事务提交失败',
        };
      }

      const committedTick = worldSimTickSchema.parse({
        ...draftTick,
        customDeltaIds: commitReceipt.customDeltaIds,
      });

      const acceptedArrivedRipples = auditResult.accepted.ripples.filter(
        (r) => r.status === 'arrived',
      );

      return {
        ok: true,
        skipped: false,
        effectiveAutonomyMode: resolvedMode,
        tick: committedTick,
        actorClocks: auditResult.accepted.actorClocks,
        factionClocks: auditResult.accepted.factionClocks,
        patches: auditResult.accepted.patches,
        ripples: auditResult.accepted.ripples,
        arrivedRipples: acceptedArrivedRipples,
        edges: auditResult.accepted.edges,
        atlasOverlays: auditResult.accepted.atlasOverlays,
        customTableMutations: auditResult.accepted.customTableMutations,
        auditLogs: auditResult.auditLogs,
        blockedAuditLogs: auditResult.blockedLogs,
        gentleReminders: auditResult.gentleReminders,
        flipWarnings: actorResult.flipWarnings,
        isolatedViewsByActor: actorResult.isolatedViewsByActor,
      };
    },
  };
}
