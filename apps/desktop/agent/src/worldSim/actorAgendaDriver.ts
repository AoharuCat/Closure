import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  actorAgendaClockSchema,
  evaluateSafeAssertion,
  resolveEffectiveCharacterTier,
  worldSimAtlasOverlaySchema,
  worldSimEdgeSchema,
  worldSimPatchSchema,
  type ActorAgendaClock,
  type ActorAgendaOrigin,
  type ActorAgendaStep,
  type ActorOffstageInteractionKind,
  type ActorOffstageMove,
  type AssetCard,
  type CausalRipple,
  type CharacterAssetCard,
  type RelationshipGraph,
  type WorldPatch,
  type WorldSimAtlasOverlay,
  type WorldSimAutonomyMode,
  type WorldSimEdge,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import {
  getCognitionAtTime,
  projectBeliefStatus,
  type CharacterFactBelief,
  type TemporalCognitionLagItem,
} from '@closure/shared-contracts/agent-tools';
import {
  applyActorEpistemicTensionToView,
  formatActorUnknownSummary,
  renderActorIsolatedViewForPrompt,
  type ActorConflictRumorItem,
} from './actorEpistemicTension';
export type { ActorConflictRumorItem } from './actorEpistemicTension';
import type { CausalRippleSeed } from './causalRipplePropagator';
import type {
  ProposedCustomTableMutation,
  WorldSimCustomTableSnapshot,
} from './factionClockDriver';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  appendActorRelationalOpennessToPrompt,
  detectOffstageActorEncounters,
  getCurrentActiveStep,
  isActorClockSkippedByOverride,
  projectActorRelationalOpenness,
  type ActorRelationalOpennessItem,
  type OffstageEncounterGroup,
} from './actorAgendaRelationGate';
export { detectOffstageActorEncounters };
export type { ActorRelationalOpennessItem, OffstageEncounterGroup };

// 活棋手人物时钟 × CognitionGraph 物理认知裁切（S/A 过滤、只读蓝图种子、四类幕后交互）。

export type ActorKnowledgeStatus =
  | 'true'
  | 'believes_true'
  | 'suspecting'
  | 'suspects'
  | 'false_belief'
  | 'believes_false'
  | 'deceived'
  | 'unaware';

export interface WorldFactEntry {
  factId: string;
  path?: string;
  subjectId?: string;
  summary: string;
  value?: unknown;
  /** 标记为秘密/暗线/他方密谋时，默认对未显式知情或未目击的角色 fail-closed 物理删除。 */
  isSecret?: boolean;
  /** 秘密持有者/发起者（发起者自身天然知晓自己干的事）。 */
  sourceActorId?: string;
  /** 发生地点 Atlas 节点 ID。 */
  locationNodeId?: string;
  /** 事实揭露场景 ID（用于匹配 actorPresentSceneIds）。 */
  evidenceSceneId?: string;
  storyTimeDays?: number;
  /** 显式目击者角色 ID 列表。 */
  witnessActorIds?: readonly string[];
  /** 可选机密特征词（仅用于 Step 1 审核器校验防透题，绝不进入棋手 Prompt）。 */
  secretLeakTokens?: readonly string[];
}

export interface ActorCognitionRecord {
  factId: string;
  path?: string;
  status: ActorKnowledgeStatus;
  perceivedSummary?: string;
  perceivedValue?: unknown;
  source?: 'accepted_cognition' | 'cognition_graph' | 'presence' | 'arrived_ripple';
}

export interface BuildActorIsolatedWorldViewInput {
  actorId: string;
  actorName: string;
  asOfEpisodeId?: string;
  currentStoryTimeDays?: number;
  actorLocationNodeId?: string;
  worldFacts: readonly WorldFactEntry[];
  actorCognitionRecords?: readonly ActorCognitionRecord[];
  worldPatches?: readonly WorldPatch[];
  asOfStoryTime?: number;
  actorPresentSceneIds?: readonly string[];
  arrivedRipples?: readonly CausalRipple[];
  /** 在途涟漪：严禁提前解锁认知，仅作防误泄参照。 */
  inTransitRipples?: readonly CausalRipple[];
  /** 可选客观替代链滞后项（仅暴露 staleBeliefValue，严禁泄露新真相）。 */
  outdatedLag?: readonly TemporalCognitionLagItem[];
  /** 可选显式冲突谣言列表（亲历真相 vs 听闻流言）。 */
  conflictRumors?: readonly ActorConflictRumorItem[];
  /** 可选人物关系图（仅投影涉及该棋手且含 emotionalOpenness 的心防态）。 */
  relationshipGraph?: RelationshipGraph;
}

export interface ActorMisbeliefItem {
  factId: string;
  path?: string;
  status: 'false_belief' | 'deceived';
  perceivedSummary: string;
  perceivedValue?: unknown;
}

export interface ActorKnownFactItem {
  factId: string;
  path?: string;
  status: 'true' | 'suspecting';
  summary: string;
  value?: unknown;
  source: string;
}

export interface ActorIsolatedWorldView {
  actorId: string;
  actorName: string;
  asOfEpisodeId?: string;
  /** 第一决策依据：该角色所持的误判/受骗认知（严禁混入真实机密原文）。 */
  primaryMisbeliefs: ActorMisbeliefItem[];
  /** 该角色合法知晓或怀疑的事实（含现场目击与已抵达涟漪）。 */
  knownFacts: ActorKnownFactItem[];
  /** 白名单：该角色本轮决策唯一允许引用的 factId 集合。 */
  allowedEvidenceFactIds: string[];
  /** 已被物理删除的未知/机密事实条数。 */
  prunedUnawareCount: number;
  /** 仅归 Step 1 审核器做泄露核对的 ID 列表，严禁拼入棋手 Prompt。 */
  prunedSecretFactIds: string[];
  /** 仅归 Step 1 审核器核对的机密词条，严禁拼入棋手 Prompt。 */
  prunedSecretTokens: string[];
  /** 亲历真相但听闻相悖流言的冲突张力条目（无数据时省略）。 */
  conflictRumors?: ActorConflictRumorItem[];
  /** 涉及该棋手的关系心防开合态（无数据时省略）。 */
  relationalOpenness?: ActorRelationalOpennessItem[];
}

export interface EligibleChessActor {
  card: CharacterAssetCard;
  tier: 'S' | 'A';
}

export interface ActorFlipWarning {
  clockId: string;
  actorId: string;
  actorName: string;
  currentPressure: number;
  triggered: boolean;
  ruleSummary: string;
  triggerReason?: string;
}

export interface ActorProposedDecision {
  actorId: string;
  clockId: string;
  interactionKind: ActorOffstageInteractionKind;
  summary: string;
  partnerActorId?: string;
  targetActorId?: string;
  stepId?: string;
  advanceStepStatus?: ActorAgendaStep['status'];
  flipPressureDelta?: number;
  flipTriggerReason?: string;
  slipCue?: string;
  /** 供 Step 1 审核器核查的认知依据白名单 ID。 */
  evidenceFactIds: string[];
  /** 可选自定义系统表争抢扣减（仅 resource_contest）。 */
  resourceContestTarget?: {
    tableId: string;
    rowKey: string;
    columnKey: string;
    subtractAmount: number;
  };
}

export interface RunActorAgendaDriverInput {
  projectId: string;
  simTickId: string;
  autonomyMode: WorldSimAutonomyMode;
  storyTimeDeltaDays: number;
  currentStoryTimeDays: number;
  currentStoryTime?: number;
  asOfEpisodeId?: string;
  assetCards: readonly AssetCard[];
  growthCurves?: unknown;
  actorStatuses?: Readonly<Record<string, string>>;
  actorLocationNodeIds?: Readonly<Record<string, string>>;
  existingClocks: readonly ActorAgendaClock[];
  customTables?: readonly WorldSimCustomTableSnapshot[];
  worldFacts?: readonly WorldFactEntry[];
  cognitionByActor?: Readonly<Record<string, readonly ActorCognitionRecord[]>>;
  worldPatches?: readonly WorldPatch[];
  presentSceneIdsByActor?: Readonly<Record<string, readonly string[]>>;
  arrivedRipples?: readonly CausalRipple[];
  inTransitRipples?: readonly CausalRipple[];
  outdatedLagByActor?: Readonly<Record<string, readonly TemporalCognitionLagItem[]>>;
  relationshipGraph?: RelationshipGraph;
  /** 可选外部（LLM）提出的策略博弈草案，仍须经过物理认知隔离与 Step 1 审核。 */
  llmDecisions?: readonly ActorProposedDecision[];
  nowIso?: () => string;
  createId?: (prefix: string) => string;
}

export interface AuditableActorAgendaUpdate {
  clock: ActorAgendaClock;
  actorId: string;
  evidenceFactIds: string[];
  summary: string;
  previousOverride: ActorAgendaClock['authorOverride'];
  previousDeferredUntilEpisodeId?: string;
}

export interface AuditableActorSimPatch {
  patch: WorldSimPatch;
  actorId: string;
  evidenceFactIds: string[];
}

export interface AuditableActorSimEdge {
  edge: WorldSimEdge;
  actorId: string;
  evidenceFactIds: string[];
}

export interface RunActorAgendaDriverResult {
  eligibleActors: EligibleChessActor[];
  skippedLowTierActorIds: string[];
  isolatedViewsByActor: Record<string, ActorIsolatedWorldView>;
  encounters: OffstageEncounterGroup[];
  clockUpdates: AuditableActorAgendaUpdate[];
  patches: AuditableActorSimPatch[];
  edges: AuditableActorSimEdge[];
  atlasOverlays: WorldSimAtlasOverlay[];
  customTableMutations: ProposedCustomTableMutation[];
  rippleSeeds: CausalRippleSeed[];
  flipWarnings: ActorFlipWarning[];
}

const INACTIVE_ACTOR_STATUSES = new Set([
  'deprecated',
  'deceased',
  'dead',
  'killed',
  'permanently_exited',
  'retired',
  'archived',
]);

function isCharacterAssetCard(card: AssetCard): card is CharacterAssetCard {
  return card.type === 'character';
}

function isActorActive(
  card: CharacterAssetCard,
  actorStatuses?: Readonly<Record<string, string>>,
): boolean {
  if (typeof card.status === 'string' && INACTIVE_ACTOR_STATUSES.has(card.status.toLowerCase())) {
    return false;
  }
  const runtimeStatus = actorStatuses?.[card.id];
  if (runtimeStatus && INACTIVE_ACTOR_STATUSES.has(runtimeStatus.toLowerCase())) {
    return false;
  }
  return true;
}

/**
 * S/A 级活棋手硬过滤（B/C 级与已退场/已死亡角色零计算）。
 */
export function filterActiveChessActors(
  assetCards: readonly AssetCard[],
  growthCurves?: unknown,
  actorStatuses?: Readonly<Record<string, string>>,
): { eligible: EligibleChessActor[]; skippedLowTierIds: string[] } {
  const eligible: EligibleChessActor[] = [];
  const skippedLowTierIds: string[] = [];

  for (const card of assetCards) {
    if (!isCharacterAssetCard(card)) continue;
    if (!isActorActive(card, actorStatuses)) continue;

    const tier = resolveEffectiveCharacterTier(card, growthCurves);
    if (tier === 'S' || tier === 'A') {
      eligible.push({ card, tier });
    } else {
      skippedLowTierIds.push(card.id);
    }
  }

  return { eligible, skippedLowTierIds };
}

function splitToChips(raw: string | undefined, maxCount = 5): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[；;、\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, maxCount);
}

/**
 * 仅以 `card.npcAutonomy` 为只读蓝图种子初始化 `ActorAgendaClock`，绝不修改 `AssetCard`。
 */
export function seedActorAgendaClockFromCard(input: {
  projectId: string;
  card: CharacterAssetCard;
  tier: 'S' | 'A';
  origin?: ActorAgendaOrigin;
  asOfEpisodeId?: string;
  nowIso?: () => string;
  clockId?: string;
}): ActorAgendaClock {
  const now = (input.nowIso ?? (() => new Date().toISOString()))();
  const autonomy = input.card.npcAutonomy ?? undefined;
  const dramaticBone = input.card.dramaticBone ?? undefined;
  const boneNeed = dramaticBone?.coreNeed?.trim();
  const boneFlaw = dramaticBone?.dramaticFlaw?.trim();
  const bonePsychology = dramaticBone?.psychology?.trim();
  const boneSociology = dramaticBone?.sociology?.trim();
  const independentAgenda = autonomy?.independentAgenda?.trim() || boneNeed || bonePsychology;
  const publicStance =
    input.card.personality?.surface?.trim() ||
    boneSociology ||
    input.card.basics?.functionalRole?.trim() ||
    `${input.card.name}的公开立场`;
  const privateScheme =
    autonomy?.independentAgenda?.trim() ||
    boneNeed ||
    bonePsychology ||
    input.card.personality?.innerTruth?.trim() ||
    input.card.desireAndBottomline?.coreDesire?.trim() ||
    `${input.card.name}的暗中图谋`;
  const superiorityChips = splitToChips(autonomy?.localSuperiority, 5);
  const flipRuleSummary =
    autonomy?.flipPrerequisites?.trim() ||
    boneFlaw ||
    input.card.desireAndBottomline?.coreFear?.trim() ||
    '核心利益或底线遭不可逆触犯';

  return actorAgendaClockSchema.parse({
    clockId: input.clockId ?? `clock_actor_${input.card.id}`,
    projectId: input.projectId,
    actorId: input.card.id,
    actorName: input.card.name,
    tier: input.tier,
    agendaTitle: independentAgenda
      ? independentAgenda.slice(0, 48)
      : `${input.card.name}的独立议程`,
    publicStance,
    privateScheme,
    activeSuperiorityChips: superiorityChips,
    flipThreshold: {
      ruleSummary: flipRuleSummary,
      currentPressure: 0,
      triggered: false,
    },
    steps: [
      {
        stepId: `step_${input.card.id}_1`,
        order: 1,
        title: independentAgenda ? independentAgenda.slice(0, 40) : '稳步布局暗线',
        defaultUnmannedAction:
          independentAgenda || `按既有筹码在幕后推进「${privateScheme.slice(0, 32)}」`,
        triggerCondition: {
          ...(input.asOfEpisodeId ? { targetEpisodeId: input.asOfEpisodeId } : {}),
        },
        status: 'pending',
      },
    ],
    unmannedOutcome: independentAgenda
      ? `若主角不干预，${input.card.name}将按既定布局完成：${independentAgenda}`
      : `若主角不干预，${input.card.name}将继续扩大自身局部优势`,
    authorOverride: 'none',
    origin: input.origin ?? 'seed_from_card',
    updatedAt: now,
  });
}

function normalizeKnowledgeStatus(
  status: ActorKnowledgeStatus,
): 'true' | 'suspecting' | 'false_belief' | 'deceived' | 'unaware' {
  switch (status) {
    case 'true':
    case 'believes_true':
      return 'true';
    case 'suspecting':
    case 'suspects':
      return 'suspecting';
    case 'false_belief':
    case 'believes_false':
      return 'false_belief';
    case 'deceived':
      return 'deceived';
    case 'unaware':
      return 'unaware';
  }
}

const formatUnknownSummary = formatActorUnknownSummary;

/**
 * 铁律门禁：CognitionGraph 物理认知裁切。
 * - 从棋手视界中物理删除所有 `unaware` 与未暴露的 `isSecret` 事实（主角秘密、他方密谋、在途未抵达涟漪）；
 * - 将 `false_belief` / `deceived` 提升至 `primaryMisbeliefs` 第一决策依据（且绝不混入客观真相原文）；
 * - 仅允许显式知情、现场目击或已 `arrived` 涟漪进入 `knownFacts` 与 `allowedEvidenceFactIds`。
 */
export function buildActorIsolatedWorldView(
  input: BuildActorIsolatedWorldViewInput,
): ActorIsolatedWorldView {
  const explicitByFactId = new Map<string, ActorCognitionRecord>();
  const explicitByPath = new Map<string, ActorCognitionRecord>();

  // 1. 吸收显式认知记录（如来自 acceptedCognition / CognitionGraph 投影）
  for (const rec of input.actorCognitionRecords ?? []) {
    explicitByFactId.set(rec.factId, rec);
    if (rec.path) explicitByPath.set(rec.path, rec);
  }

  // 2. 复用 shared-contracts `getCognitionAtTime` + `projectBeliefStatus` 吸收 WorldPatch 认知轴
  let projectedBeliefFacts: CharacterFactBelief[] | undefined;
  if (input.worldPatches && input.worldPatches.length > 0) {
    const cogState = getCognitionAtTime(input.worldPatches, input.actorId, input.asOfStoryTime);
    const beliefView = projectBeliefStatus(cogState, input.actorId);
    projectedBeliefFacts = beliefView.facts;
    for (const fact of beliefView.facts) {
      const bareKey = fact.path.split('/').pop() ?? fact.path;
      const mappedStatus: ActorKnowledgeStatus =
        fact.status === 'believes_false'
          ? 'false_belief'
          : fact.status === 'suspects'
            ? 'suspecting'
            : fact.status === 'believes_true'
              ? 'true'
              : 'unaware';
      const rec: ActorCognitionRecord = {
        factId: bareKey,
        path: fact.path,
        status: mappedStatus,
        perceivedValue: fact.value,
        perceivedSummary: formatUnknownSummary(fact.value, bareKey),
        source: 'cognition_graph',
      };
      if (!explicitByFactId.has(rec.factId)) explicitByFactId.set(rec.factId, rec);
      if (!explicitByPath.has(fact.path)) explicitByPath.set(fact.path, rec);
    }
  }

  const presentSceneSet = new Set(input.actorPresentSceneIds ?? []);

  // 3. 仅吸收 status === 'arrived' 的涟漪（严禁任何 in_transit 涟漪泄入）
  const arrivedRippleFactIds = new Set<string>();
  const arrivedRelevantRipples: CausalRipple[] = [];
  for (const ripple of input.arrivedRipples ?? []) {
    if (ripple.status !== 'arrived') continue;
    const isTargetActor = ripple.targetActorIds?.includes(input.actorId) === true;
    const isAtTargetNode =
      Boolean(input.actorLocationNodeId) && ripple.targetNodeId === input.actorLocationNodeId;
    if (isTargetActor || isAtTargetNode) {
      arrivedRippleFactIds.add(ripple.rippleId);
      arrivedRippleFactIds.add(`ripple:${ripple.rippleId}`);
      arrivedRelevantRipples.push(ripple);
    }
  }

  const primaryMisbeliefs: ActorMisbeliefItem[] = [];
  const knownFacts: ActorKnownFactItem[] = [];
  const allowedEvidenceFactIds = new Set<string>();
  const prunedSecretFactIds = new Set<string>();
  const prunedSecretTokens = new Set<string>();
  let prunedUnawareCount = 0;

  const recordPruned = (fact: WorldFactEntry) => {
    prunedUnawareCount += 1;
    prunedSecretFactIds.add(fact.factId);
    for (const tok of fact.secretLeakTokens ?? []) {
      if (tok.trim()) prunedSecretTokens.add(tok.trim());
    }
    // 对明确标记为机密的较长原文摘要也加入审核防泄表（绝不拼入棋手 Prompt）
    if (fact.isSecret && fact.summary.trim().length >= 6) {
      prunedSecretTokens.add(fact.summary.trim());
    }
  };

  for (const fact of input.worldFacts) {
    const rec =
      explicitByFactId.get(fact.factId) ?? (fact.path ? explicitByPath.get(fact.path) : undefined);

    if (rec) {
      const normalized = normalizeKnowledgeStatus(rec.status);
      if (normalized === 'unaware') {
        recordPruned(fact);
        continue;
      }
      if (normalized === 'false_belief' || normalized === 'deceived') {
        // 严禁泄漏真实 fact.summary，只暴露该角色主观以为的 perceivedSummary/perceivedValue
        const perceivedSummary =
          rec.perceivedSummary?.trim() ||
          formatUnknownSummary(rec.perceivedValue, `对「${fact.factId}」存在误判`);
        primaryMisbeliefs.push({
          factId: fact.factId,
          ...((fact.path ?? rec.path) ? { path: fact.path ?? rec.path } : {}),
          status: normalized,
          perceivedSummary,
          ...(rec.perceivedValue !== undefined ? { perceivedValue: rec.perceivedValue } : {}),
        });
        allowedEvidenceFactIds.add(fact.factId);
        // 真实秘密词条与原文摘要仍登记为禁止泄露文本（角色只能按误判行动，不能脱口说出真实秘密）
        if (fact.isSecret) {
          for (const tok of fact.secretLeakTokens ?? []) {
            if (tok.trim()) prunedSecretTokens.add(tok.trim());
          }
          if (fact.summary.trim().length >= 6 && fact.summary.trim() !== perceivedSummary) {
            prunedSecretTokens.add(fact.summary.trim());
          }
        }
        continue;
      }
      // true / suspecting
      knownFacts.push({
        factId: fact.factId,
        ...((fact.path ?? rec.path) ? { path: fact.path ?? rec.path } : {}),
        status: normalized,
        summary: rec.perceivedSummary?.trim() || fact.summary,
        ...(rec.perceivedValue !== undefined
          ? { value: rec.perceivedValue }
          : fact.value !== undefined
            ? { value: fact.value }
            : {}),
        source: rec.source ?? 'accepted_cognition',
      });
      allowedEvidenceFactIds.add(fact.factId);
      continue;
    }

    // 无显式认知记录时的物理可见判定
    const isSelfOrigin = fact.sourceActorId === input.actorId;
    const isWitness = fact.witnessActorIds?.includes(input.actorId) === true;
    const isPresentAtReveal =
      Boolean(fact.evidenceSceneId) && presentSceneSet.has(fact.evidenceSceneId!);
    const unlockedByRipple = arrivedRippleFactIds.has(fact.factId);

    if (isSelfOrigin || isWitness || isPresentAtReveal || unlockedByRipple) {
      knownFacts.push({
        factId: fact.factId,
        ...(fact.path ? { path: fact.path } : {}),
        status: 'true',
        summary: fact.summary,
        ...(fact.value !== undefined ? { value: fact.value } : {}),
        source: isSelfOrigin ? 'self_action' : unlockedByRipple ? 'arrived_ripple' : 'presence',
      });
      allowedEvidenceFactIds.add(fact.factId);
      continue;
    }

    // 凡标记为秘密或他方私密行动且未获知情：fail-closed 物理删除
    if (fact.isSecret || (fact.sourceActorId && fact.sourceActorId !== input.actorId)) {
      recordPruned(fact);
      continue;
    }

    // 公开世界常识（无 isSecret 且非他方密谋）
    knownFacts.push({
      factId: fact.factId,
      ...(fact.path ? { path: fact.path } : {}),
      status: 'true',
      summary: fact.summary,
      ...(fact.value !== undefined ? { value: fact.value } : {}),
      source: 'public_world',
    });
    allowedEvidenceFactIds.add(fact.factId);
  }

  // 4. 吸收显式存在但不在 worldFacts 中的认知记录（例如纯误判记录）
  const handledFactIds = new Set(input.worldFacts.map((f) => f.factId));
  for (const rec of explicitByFactId.values()) {
    if (handledFactIds.has(rec.factId)) continue;
    const normalized = normalizeKnowledgeStatus(rec.status);
    if (normalized === 'unaware') {
      prunedUnawareCount += 1;
      prunedSecretFactIds.add(rec.factId);
      continue;
    }
    if (normalized === 'false_belief' || normalized === 'deceived') {
      primaryMisbeliefs.push({
        factId: rec.factId,
        ...(rec.path ? { path: rec.path } : {}),
        status: normalized,
        perceivedSummary:
          rec.perceivedSummary?.trim() ||
          formatUnknownSummary(rec.perceivedValue, `误判:${rec.factId}`),
        ...(rec.perceivedValue !== undefined ? { perceivedValue: rec.perceivedValue } : {}),
      });
      allowedEvidenceFactIds.add(rec.factId);
    } else {
      knownFacts.push({
        factId: rec.factId,
        ...(rec.path ? { path: rec.path } : {}),
        status: normalized,
        summary:
          rec.perceivedSummary?.trim() || formatUnknownSummary(rec.perceivedValue, rec.factId),
        ...(rec.perceivedValue !== undefined ? { value: rec.perceivedValue } : {}),
        source: rec.source ?? 'accepted_cognition',
      });
      allowedEvidenceFactIds.add(rec.factId);
    }
  }

  // 5. 挂载已抵达涟漪情报（允许该棋手合法反应）
  for (const ripple of arrivedRelevantRipples) {
    const factId = `ripple:${ripple.rippleId}`;
    if (!allowedEvidenceFactIds.has(factId)) {
      knownFacts.push({
        factId,
        status: 'true',
        summary: ripple.originEventSummary,
        source: 'arrived_ripple',
      });
      allowedEvidenceFactIds.add(factId);
    }
  }

  // 6. 将在途未抵达涟漪标记到 prunedSecretFactIds（绝不能提前作为决策依据）
  for (const transit of input.inTransitRipples ?? []) {
    if (transit.status !== 'in_transit') continue;
    const factId = `ripple:${transit.rippleId}`;
    if (!allowedEvidenceFactIds.has(factId)) {
      prunedSecretFactIds.add(factId);
      prunedSecretFactIds.add(transit.rippleId);
      if (transit.originEventSummary.trim().length >= 6) {
        prunedSecretTokens.add(transit.originEventSummary.trim());
      }
    }
  }

  const tension = applyActorEpistemicTensionToView({
    actorId: input.actorId,
    beliefFacts: projectedBeliefFacts,
    explicitConflictRumors: input.conflictRumors,
    outdatedLag: input.outdatedLag,
    primaryMisbeliefs,
    allowedEvidenceFactIds,
    prunedSecretFactIds,
    prunedSecretTokens,
  });
  prunedUnawareCount += tension.addedPrunedCount;

  const relationalOpenness = projectActorRelationalOpenness(input.actorId, input.relationshipGraph);

  return {
    actorId: input.actorId,
    actorName: input.actorName,
    ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    primaryMisbeliefs,
    knownFacts,
    allowedEvidenceFactIds: [...allowedEvidenceFactIds].sort(),
    prunedUnawareCount,
    prunedSecretFactIds: [...prunedSecretFactIds].sort(),
    prunedSecretTokens: [...prunedSecretTokens].sort(),
    ...(tension.conflictRumors.length > 0 ? { conflictRumors: tension.conflictRumors } : {}),
    ...(relationalOpenness.length > 0 ? { relationalOpenness } : {}),
  };
}

/** 将隔离后的棋手视野序列化为 Prompt 文本（严禁包含被裁切秘密或未暴露真相）。 */
export function serializeActorIsolatedViewForPrompt(view: ActorIsolatedWorldView): string {
  return appendActorRelationalOpennessToPrompt(
    renderActorIsolatedViewForPrompt(view),
    view.relationalOpenness,
  );
}

function parseCustomTableCellRef(
  refId: string,
): { tableId: string; rowKey: string; columnKey: string } | null {
  // 支持 `tableId:rowKey:columnKey` 或 `tableId.rowKey.columnKey`
  const parts = refId.includes(':') ? refId.split(':') : refId.split('.');
  if (parts.length !== 3 || parts.some((p) => !p.trim())) return null;
  return { tableId: parts[0]!.trim(), rowKey: parts[1]!.trim(), columnKey: parts[2]!.trim() };
}

function evaluateStepTrigger(step: ActorAgendaStep, input: RunActorAgendaDriverInput): boolean {
  const cond = step.triggerCondition;
  if (
    cond.targetStoryTimeDays !== undefined &&
    input.currentStoryTimeDays < cond.targetStoryTimeDays
  ) {
    return false;
  }
  if (cond.targetEpisodeId && input.asOfEpisodeId && cond.targetEpisodeId !== input.asOfEpisodeId) {
    // 若同时配置了 storyTimeDays 且已达标，仍允许推进；否则按目标章匹配
    if (cond.targetStoryTimeDays === undefined) {
      return false;
    }
  }
  if (cond.customTableAssertion) {
    const depCell = step.resourceDependencies?.find((d) => d.kind === 'custom_table_cell');
    const parsed = depCell ? parseCustomTableCellRef(depCell.refId) : null;
    if (parsed && input.customTables) {
      const table = input.customTables.find((t) => t.tableId === parsed.tableId);
      const row = table?.rows.find((r) => r.rowKey === parsed.rowKey);
      if (!row) return false;
      try {
        if (!evaluateSafeAssertion(cond.customTableAssertion, row.values)) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * 驱动一核心入口：S/A 过滤 → 认知物理裁切 → 幕后碰撞检测 → 步进与四类 NPC↔NPC 交互结算。
 */
export function runActorAgendaDriver(input: RunActorAgendaDriverInput): RunActorAgendaDriverResult {
  if (input.autonomyMode === 'passive_ledger') {
    return {
      eligibleActors: [],
      skippedLowTierActorIds: [],
      isolatedViewsByActor: {},
      encounters: [],
      clockUpdates: [],
      patches: [],
      edges: [],
      atlasOverlays: [],
      customTableMutations: [],
      rippleSeeds: [],
      flipWarnings: [],
    };
  }

  const nowIso = input.nowIso ?? (() => new Date().toISOString());
  const timestamp = nowIso();
  let seq = 0;
  const createId = input.createId ?? ((prefix: string) => `${prefix}_${input.simTickId}_${++seq}`);

  // 1. S/A 级硬过滤（B/C 级零计算）
  const { eligible: eligibleActors, skippedLowTierIds: skippedLowTierActorIds } =
    filterActiveChessActors(input.assetCards, input.growthCurves, input.actorStatuses);

  const eligibleMap = new Map(eligibleActors.map((a) => [a.card.id, a]));

  // 2. 构建/对齐每个活跃 S/A 角色的时钟（npcAutonomy 仅只读种子，绝不改 AssetCard）
  const clocksByActor = new Map<string, ActorAgendaClock>();
  for (const existing of input.existingClocks) {
    if (eligibleMap.has(existing.actorId)) {
      clocksByActor.set(existing.actorId, structuredClone(existing));
    }
  }
  for (const { card, tier } of eligibleActors) {
    if (!clocksByActor.has(card.id) && (card.npcAutonomy || card.dramaticBone)) {
      const hasSeedText = Boolean(
        card.npcAutonomy?.independentAgenda?.trim() ||
          card.npcAutonomy?.localSuperiority?.trim() ||
          card.npcAutonomy?.flipPrerequisites?.trim() ||
          card.dramaticBone?.coreNeed?.trim() ||
          card.dramaticBone?.dramaticFlaw?.trim() ||
          card.dramaticBone?.psychology?.trim(),
      );
      if (hasSeedText) {
        clocksByActor.set(
          card.id,
          seedActorAgendaClockFromCard({
            projectId: input.projectId,
            card,
            tier,
            asOfEpisodeId: input.asOfEpisodeId,
            nowIso: () => timestamp,
          }),
        );
      }
    }
  }

  // 3. 为每位活跃 S/A 棋手构建 CognitionGraph 物理裁切视界
  const isolatedViewsByActor: Record<string, ActorIsolatedWorldView> = {};
  for (const { card } of eligibleActors) {
    isolatedViewsByActor[card.id] = buildActorIsolatedWorldView({
      actorId: card.id,
      actorName: card.name,
      asOfEpisodeId: input.asOfEpisodeId,
      currentStoryTimeDays: input.currentStoryTimeDays,
      actorLocationNodeId: input.actorLocationNodeIds?.[card.id],
      worldFacts: input.worldFacts ?? [],
      actorCognitionRecords: input.cognitionByActor?.[card.id],
      worldPatches: input.worldPatches,
      asOfStoryTime: input.currentStoryTime,
      actorPresentSceneIds: input.presentSceneIdsByActor?.[card.id],
      arrivedRipples: input.arrivedRipples,
      inTransitRipples: input.inTransitRipples,
      ...(input.relationshipGraph ? { relationshipGraph: input.relationshipGraph } : {}),
      outdatedLag: input.outdatedLagByActor?.[card.id],
    });
  }

  const allClocks = [...clocksByActor.values()];
  const encounters = detectOffstageActorEncounters(allClocks, {
    actorLocationNodeIds: input.actorLocationNodeIds,
    asOfEpisodeId: input.asOfEpisodeId,
  });

  const clockUpdates: AuditableActorAgendaUpdate[] = [];
  const patches: AuditableActorSimPatch[] = [];
  const edges: AuditableActorSimEdge[] = [];
  const atlasOverlays: WorldSimAtlasOverlay[] = [];
  const customTableMutations: ProposedCustomTableMutation[] = [];
  const rippleSeeds: CausalRippleSeed[] = [];
  const flipWarnings: ActorFlipWarning[] = [];

  const appendMove = (clock: ActorAgendaClock, move: ActorOffstageMove): ActorOffstageMove[] => {
    const existing = clock.recentMoves ?? [];
    return [...existing.slice(-7), move];
  };

  // 记录原 override 以便审核器也可验证
  const originalClockById = new Map(input.existingClocks.map((c) => [c.clockId, c]));
  const workingClockByActor = new Map<string, ActorAgendaClock>(
    allClocks.map((c) => [c.actorId, structuredClone(c)]),
  );
  const touchedActors = new Set<string>();
  const evidenceByActor = new Map<string, Set<string>>();
  const summaryByActor = new Map<string, string[]>();

  const recordActorTouch = (actorId: string, evidenceIds: readonly string[], note: string) => {
    touchedActors.add(actorId);
    const ev = evidenceByActor.get(actorId) ?? new Set<string>();
    for (const id of evidenceIds) ev.add(id);
    evidenceByActor.set(actorId, ev);
    const notes = summaryByActor.get(actorId) ?? [];
    notes.push(note);
    summaryByActor.set(actorId, notes);
  };

  // 4. 先处理外部（LLM）提出的策略决策草案（保留其原始 evidenceFactIds 供 Step 1 审核器硬检！）
  const llmHandledActors = new Set<string>();
  for (const decision of input.llmDecisions ?? []) {
    const clock = workingClockByActor.get(decision.actorId);
    if (!clock) continue;
    llmHandledActors.add(decision.actorId);

    const nextPressure = Math.min(
      100,
      Math.max(0, clock.flipThreshold.currentPressure + (decision.flipPressureDelta ?? 0)),
    );
    const isFlipTriggered =
      decision.interactionKind === 'betrayal_or_flip' ||
      (nextPressure >= 100 && input.autonomyMode === 'sandbox_emergent');

    clock.flipThreshold = {
      ...clock.flipThreshold,
      currentPressure: nextPressure,
      triggered: clock.flipThreshold.triggered || isFlipTriggered,
      ...(decision.flipTriggerReason
        ? { triggerReason: decision.flipTriggerReason }
        : clock.flipThreshold.triggerReason
          ? { triggerReason: clock.flipThreshold.triggerReason }
          : {}),
    };

    if (decision.stepId && decision.advanceStepStatus) {
      clock.steps = clock.steps.map((s) =>
        s.stepId === decision.stepId ? { ...s, status: decision.advanceStepStatus! } : s,
      );
    }

    const involved = [
      decision.actorId,
      ...(decision.partnerActorId ? [decision.partnerActorId] : []),
      ...(decision.targetActorId ? [decision.targetActorId] : []),
    ];

    clock.recentMoves = appendMove(clock, {
      moveId: createId('move'),
      simTickId: input.simTickId,
      interactionKind: decision.interactionKind,
      summary: decision.summary,
      involvedActorIds: involved,
      ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
      createdAt: timestamp,
    });
    clock.lastSimTickId = input.simTickId;
    clock.updatedAt = timestamp;
    recordActorTouch(decision.actorId, decision.evidenceFactIds, decision.summary);

    // 按四类交互产出标准投影
    if (decision.interactionKind === 'alliance_formed' && decision.partnerActorId) {
      // 密约结盟只写 history 轨，不改无关第三方 belief 轨
      edges.push({
        actorId: decision.actorId,
        evidenceFactIds: [...decision.evidenceFactIds],
        edge: worldSimEdgeSchema.parse({
          simEdgeId: createId('sedge'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          track: 'history',
          fromActorId: decision.actorId,
          toActorId: decision.partnerActorId,
          relationType: 'secret_alliance',
          sentiment: 'secret_pact',
          summary: decision.summary,
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          status: 'active',
          createdAt: timestamp,
        }),
      });
    } else if (decision.interactionKind === 'resource_contest') {
      if (decision.resourceContestTarget) {
        const t = decision.resourceContestTarget;
        customTableMutations.push({
          mutationId: createId('ctm_act'),
          tableId: t.tableId,
          ops: [
            {
              op: 'subtract',
              rowKey: t.rowKey,
              column: t.columnKey,
              amount: Math.abs(t.subtractAmount),
              reason: `活棋手资源争抢：${decision.summary}`,
            },
          ],
          source: 'world_sim_v2',
          reason: decision.summary,
          relatedClockId: clock.clockId,
          ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
          ...(input.asOfEpisodeId ? { episodeId: input.asOfEpisodeId } : {}),
        });
      }
      patches.push({
        actorId: decision.actorId,
        evidenceFactIds: [...decision.evidenceFactIds],
        patch: worldSimPatchSchema.parse({
          simPatchId: createId('sp_act'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          subjectId: decision.actorId,
          axis: 'factional',
          fieldKey: `/agenda/resource_contest_${clock.clockId}`,
          value: { summary: decision.summary, partnerActorId: decision.partnerActorId },
          summary: decision.summary,
          storyTimeDays: input.currentStoryTimeDays,
          ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          status: 'active',
          createdAt: timestamp,
        }),
      });
    } else if (decision.interactionKind === 'slip_and_intel_leak') {
      rippleSeeds.push({
        originNodeId: input.actorLocationNodeIds?.[decision.actorId],
        originEventSummary: decision.slipCue || decision.summary,
        magnitude: 'regional',
        channelKind: 'merchant_rumor',
        departStoryTimeDays: input.currentStoryTimeDays,
        expectedConsequenceKind: 'rumor_distortion',
        consequenceSummary: decision.summary,
        sourceActorId: decision.actorId,
        evidenceFactIds: [...decision.evidenceFactIds],
      });
    } else if (decision.interactionKind === 'betrayal_or_flip') {
      const targetId = decision.targetActorId ?? decision.partnerActorId;
      if (targetId) {
        edges.push({
          actorId: decision.actorId,
          evidenceFactIds: [...decision.evidenceFactIds],
          edge: worldSimEdgeSchema.parse({
            simEdgeId: createId('sedge'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            track: 'history',
            fromActorId: decision.actorId,
            toActorId: targetId,
            relationType: 'betrayal',
            sentiment: 'betrayed',
            summary: decision.summary,
            ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
            status: 'active',
            createdAt: timestamp,
          }),
        });
      }
      patches.push({
        actorId: decision.actorId,
        evidenceFactIds: [...decision.evidenceFactIds],
        patch: worldSimPatchSchema.parse({
          simPatchId: createId('sp_flip'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          subjectId: decision.actorId,
          axis: 'relational',
          fieldKey: `/agenda/flip_${clock.clockId}`,
          value: { triggered: true, pressure: nextPressure, summary: decision.summary },
          summary: decision.summary,
          storyTimeDays: input.currentStoryTimeDays,
          ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          status: 'active',
          createdAt: timestamp,
        }),
      });
    }
  }

  // 5. 纯代码确定性结算未由 LLM 处理的碰撞组与常规步进
  const encounterHandledActors = new Set<string>();
  for (const encounter of encounters) {
    if (encounter.actorIds.every((id) => llmHandledActors.has(id))) continue;
    const primaryActorId = encounter.actorIds[0]!;
    const secondaryActorId = encounter.actorIds[1]!;
    const primaryClock = workingClockByActor.get(primaryActorId);
    const secondaryClock = workingClockByActor.get(secondaryActorId);
    if (!primaryClock || !secondaryClock) continue;

    const primaryView = isolatedViewsByActor[primaryActorId];
    const primaryEvidence = primaryView?.allowedEvidenceFactIds.slice(0, 3) ?? [];

    if (encounter.sharedAnchorKind === 'resource_pool') {
      // 资源池冲突 → resource_contest
      const summary = `${primaryClock.actorName}与${secondaryClock.actorName}在幕后争夺资源「${encounter.sharedAnchorRefId}」`;
      const parsedCell = parseCustomTableCellRef(encounter.sharedAnchorRefId);
      if (parsedCell) {
        const table = input.customTables?.find((t) => t.tableId === parsedCell.tableId);
        const row = table?.rows.find((r) => r.rowKey === parsedCell.rowKey);
        const curVal = row?.values[parsedCell.columnKey];
        if (typeof curVal === 'number' && curVal > 0) {
          const drain = Math.max(1, Math.min(curVal, Math.ceil(curVal * 0.1)));
          customTableMutations.push({
            mutationId: createId('ctm_rc'),
            tableId: parsedCell.tableId,
            ops: [
              {
                op: 'subtract',
                rowKey: parsedCell.rowKey,
                column: parsedCell.columnKey,
                amount: drain,
                reason: summary,
              },
            ],
            source: 'world_sim_v2',
            reason: summary,
            relatedClockId: primaryClock.clockId,
            ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
            ...(input.asOfEpisodeId ? { episodeId: input.asOfEpisodeId } : {}),
          });
        }
      }

      for (const actorClock of [primaryClock, secondaryClock]) {
        const nextPressure = Math.min(100, actorClock.flipThreshold.currentPressure + 10);
        actorClock.flipThreshold = {
          ...actorClock.flipThreshold,
          currentPressure: nextPressure,
        };
        actorClock.recentMoves = appendMove(actorClock, {
          moveId: createId('move'),
          simTickId: input.simTickId,
          interactionKind: 'resource_contest',
          summary,
          involvedActorIds: [primaryActorId, secondaryActorId],
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          createdAt: timestamp,
        });
        actorClock.lastSimTickId = input.simTickId;
        actorClock.updatedAt = timestamp;
        const ev =
          isolatedViewsByActor[actorClock.actorId]?.allowedEvidenceFactIds.slice(0, 3) ?? [];
        recordActorTouch(actorClock.actorId, ev, summary);
        encounterHandledActors.add(actorClock.actorId);
      }

      edges.push({
        actorId: primaryActorId,
        evidenceFactIds: primaryEvidence,
        edge: worldSimEdgeSchema.parse({
          simEdgeId: createId('sedge'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          track: 'history',
          fromActorId: primaryActorId,
          toActorId: secondaryActorId,
          relationType: 'resource_contest',
          sentiment: 'tense',
          summary,
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          status: 'active',
          createdAt: timestamp,
        }),
      });
    } else if (encounter.sharedAnchorKind === 'atlas_location') {
      // 同地盘博弈：sandbox_emergent 下更易结成密约（alliance_formed，仅写 history 轨）
      const interactionKind: ActorOffstageInteractionKind =
        input.autonomyMode === 'sandbox_emergent' ? 'alliance_formed' : 'step_advance';
      const summary =
        interactionKind === 'alliance_formed'
          ? `${primaryClock.actorName}与${secondaryClock.actorName}在「${encounter.sharedAnchorRefId}」暗中达成临时密约`
          : `${primaryClock.actorName}与${secondaryClock.actorName}在「${encounter.sharedAnchorRefId}」暗中试探交锋`;

      if (interactionKind === 'alliance_formed') {
        edges.push({
          actorId: primaryActorId,
          evidenceFactIds: primaryEvidence,
          edge: worldSimEdgeSchema.parse({
            simEdgeId: createId('sedge'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            track: 'history',
            fromActorId: primaryActorId,
            toActorId: secondaryActorId,
            relationType: 'secret_alliance',
            sentiment: 'secret_pact',
            summary,
            ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
            status: 'active',
            createdAt: timestamp,
          }),
        });
      }

      for (const actorClock of [primaryClock, secondaryClock]) {
        actorClock.recentMoves = appendMove(actorClock, {
          moveId: createId('move'),
          simTickId: input.simTickId,
          interactionKind,
          summary,
          involvedActorIds: [primaryActorId, secondaryActorId],
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          createdAt: timestamp,
        });
        actorClock.lastSimTickId = input.simTickId;
        actorClock.updatedAt = timestamp;
        const ev =
          isolatedViewsByActor[actorClock.actorId]?.allowedEvidenceFactIds.slice(0, 3) ?? [];
        recordActorTouch(actorClock.actorId, ev, summary);
        encounterHandledActors.add(actorClock.actorId);
      }
    }
  }

  // 6. 常规单人步骤推进 + 马脚涟漪 + 倒戈底线检测
  for (const clock of workingClockByActor.values()) {
    const view = isolatedViewsByActor[clock.actorId];
    const allowedEvidence = view?.allowedEvidenceFactIds.slice(0, 3) ?? [];

    // 保留原 override 状态，若已忽略/延后则跳过自动推进（注意：若 llmDecisions 强推了被忽略项，会进 clockUpdates 供 Auditor 拦截记账）
    const skippedByOverride = isActorClockSkippedByOverride(clock, input.asOfEpisodeId);

    if (!skippedByOverride && !llmHandledActors.has(clock.actorId)) {
      const activeStep = getCurrentActiveStep(clock);
      if (activeStep && evaluateStepTrigger(activeStep, input)) {
        const nextStatus: ActorAgendaStep['status'] =
          activeStep.status === 'pending' ? 'in_progress' : 'completed_offstage';
        clock.steps = clock.steps.map((s) =>
          s.stepId === activeStep.stepId ? { ...s, status: nextStatus } : s,
        );

        const misbeliefLead = view?.primaryMisbeliefs[0];
        const rationalePrefix = misbeliefLead
          ? `基于其主观认知「${misbeliefLead.perceivedSummary}」，`
          : '';
        const moveSummary = `${rationalePrefix}${clock.actorName}在幕后推进「${activeStep.title}」：${activeStep.defaultUnmannedAction}`;

        if (!encounterHandledActors.has(clock.actorId)) {
          clock.recentMoves = appendMove(clock, {
            moveId: createId('move'),
            simTickId: input.simTickId,
            interactionKind: activeStep.detectableSlipCue ? 'slip_and_intel_leak' : 'step_advance',
            summary: moveSummary,
            involvedActorIds: [clock.actorId],
            ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
            createdAt: timestamp,
          });
        }

        clock.lastSimTickId = input.simTickId;
        clock.updatedAt = timestamp;
        recordActorTouch(clock.actorId, allowedEvidence, moveSummary);

        patches.push({
          actorId: clock.actorId,
          evidenceFactIds: allowedEvidence,
          patch: worldSimPatchSchema.parse({
            simPatchId: createId('sp_step'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            subjectId: clock.actorId,
            axis: 'factional',
            fieldKey: `/agenda/step_${activeStep.stepId}`,
            value: {
              stepId: activeStep.stepId,
              title: activeStep.title,
              status: nextStatus,
              action: activeStep.defaultUnmannedAction,
            },
            summary: moveSummary,
            storyTimeDays: input.currentStoryTimeDays,
            ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
            ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
            status: 'active',
            createdAt: timestamp,
          }),
        });

        // 露马脚 → 发射延迟因果涟漪
        if (activeStep.detectableSlipCue) {
          rippleSeeds.push({
            originNodeId:
              activeStep.triggerCondition.requiredLocationId ??
              input.actorLocationNodeIds?.[clock.actorId],
            originEventSummary: `${clock.actorName}行动露马脚：${activeStep.detectableSlipCue}`,
            magnitude: 'regional',
            channelKind: 'merchant_rumor',
            departStoryTimeDays: input.currentStoryTimeDays,
            expectedConsequenceKind: 'rumor_distortion',
            consequenceSummary: activeStep.detectableSlipCue,
            sourceActorId: clock.actorId,
            evidenceFactIds: allowedEvidence,
          });
        }
      }

      // 检测倒戈临界与触发（currentPressure >= 80 预警，>= 100 触发倒戈）
      if (clock.flipThreshold.currentPressure >= 100 && !clock.flipThreshold.triggered) {
        const reason = `倒戈压力达 100，命中底线「${clock.flipThreshold.ruleSummary}」`;
        clock.flipThreshold = {
          ...clock.flipThreshold,
          triggered: true,
          triggerReason: reason,
        };
        const flipSummary = `${clock.actorName}触碰底线发生幕后倒戈：${reason}`;
        clock.recentMoves = appendMove(clock, {
          moveId: createId('move'),
          simTickId: input.simTickId,
          interactionKind: 'betrayal_or_flip',
          summary: flipSummary,
          involvedActorIds: [clock.actorId],
          ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
          createdAt: timestamp,
        });
        clock.lastSimTickId = input.simTickId;
        clock.updatedAt = timestamp;
        recordActorTouch(clock.actorId, allowedEvidence, flipSummary);

        patches.push({
          actorId: clock.actorId,
          evidenceFactIds: allowedEvidence,
          patch: worldSimPatchSchema.parse({
            simPatchId: createId('sp_flip'),
            projectId: input.projectId,
            simTickId: input.simTickId,
            subjectId: clock.actorId,
            axis: 'relational',
            fieldKey: `/agenda/flip_${clock.clockId}`,
            value: { triggered: true, pressure: clock.flipThreshold.currentPressure, reason },
            summary: flipSummary,
            storyTimeDays: input.currentStoryTimeDays,
            ...(input.currentStoryTime !== undefined ? { storyTime: input.currentStoryTime } : {}),
            ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
            status: 'active',
            createdAt: timestamp,
          }),
        });

        // 若该棋手步骤依赖了盟友角色，则自动写一条 history 轨背叛边（不改原盟友 belief，制造明盟暗敌）
        const allyDep = clock.steps
          .flatMap((s) => s.resourceDependencies ?? [])
          .find((d) => d.kind === 'ally_actor');
        if (allyDep) {
          edges.push({
            actorId: clock.actorId,
            evidenceFactIds: allowedEvidence,
            edge: worldSimEdgeSchema.parse({
              simEdgeId: createId('sedge'),
              projectId: input.projectId,
              simTickId: input.simTickId,
              track: 'history',
              fromActorId: clock.actorId,
              toActorId: allyDep.refId,
              relationType: 'betrayal',
              sentiment: 'betrayed',
              summary: flipSummary,
              ...(input.asOfEpisodeId ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
              status: 'active',
              createdAt: timestamp,
            }),
          });
        }
      }
    }

    // 倒戈临近预警（>= 80 即预警）
    if (clock.flipThreshold.currentPressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD) {
      flipWarnings.push({
        clockId: clock.clockId,
        actorId: clock.actorId,
        actorName: clock.actorName,
        currentPressure: clock.flipThreshold.currentPressure,
        triggered: clock.flipThreshold.triggered,
        ruleSummary: clock.flipThreshold.ruleSummary,
        ...(clock.flipThreshold.triggerReason
          ? { triggerReason: clock.flipThreshold.triggerReason }
          : {}),
      });
    }

    // Atlas 暗流棋子位置叠层（只读投影）
    const actorLocNode = input.actorLocationNodeIds?.[clock.actorId];
    if (actorLocNode && touchedActors.has(clock.actorId)) {
      atlasOverlays.push(
        worldSimAtlasOverlaySchema.parse({
          overlayId: createId('aov_act'),
          projectId: input.projectId,
          simTickId: input.simTickId,
          kind: 'actor_presence',
          atlasNodeId: actorLocNode,
          actorId: clock.actorId,
          pressureLevel: clock.flipThreshold.currentPressure,
          label: `${clock.actorName}（${clock.tier}级活棋手）`,
          status: 'active',
          updatedAt: timestamp,
        }),
      );
    }
  }

  for (const actorId of touchedActors) {
    const clock = workingClockByActor.get(actorId);
    if (!clock) continue;
    const prev = originalClockById.get(clock.clockId);
    clockUpdates.push({
      clock: actorAgendaClockSchema.parse(clock),
      actorId,
      evidenceFactIds: [...(evidenceByActor.get(actorId) ?? [])],
      summary: (summaryByActor.get(actorId) ?? [clock.agendaTitle]).join('；'),
      previousOverride: prev?.authorOverride ?? clock.authorOverride,
      previousDeferredUntilEpisodeId: prev?.deferredUntilEpisodeId ?? clock.deferredUntilEpisodeId,
    });
  }

  return {
    eligibleActors,
    skippedLowTierActorIds,
    isolatedViewsByActor,
    encounters,
    clockUpdates,
    patches,
    edges,
    atlasOverlays,
    customTableMutations,
    rippleSeeds,
    flipWarnings,
  };
}
