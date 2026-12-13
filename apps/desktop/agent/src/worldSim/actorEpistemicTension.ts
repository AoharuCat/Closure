import type { AssetCard, WorldPatch } from '@closure/shared-contracts';
import {
  computeTemporalCognitionLag,
  getCognitionAtTime,
  projectBeliefStatus,
  type CharacterFactBelief,
  type CognitionSnapshot,
  type EpistemicAcquisitionTier,
  type TemporalCognitionLagItem,
  type TemporalFactLagRecord,
  type TemporalLagKnowledgeEvent,
} from '@closure/shared-contracts/agent-tools';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import type {
  ActorCognitionRecord,
  ActorIsolatedWorldView,
  ActorMisbeliefItem,
} from './actorAgendaDriver';

export interface ActorConflictRumorItem {
  rumorId: string;
  factId: string;
  factPath: string;
  knownTruthSummary: string;
  rumorClaimSummary: string;
  claimedTier: EpistemicAcquisitionTier;
  sourceSubjectId?: string;
  evidenceSceneId?: string;
  storyTime: number;
}

export function formatActorUnknownSummary(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.summary === 'string' && obj.summary.trim()) return obj.summary.trim();
    if (typeof obj.reader_perceived === 'string' && obj.reader_perceived.trim()) {
      return obj.reader_perceived.trim();
    }
    try {
      const compact = formatCompactPromptKv(value);
      if (compact && compact !== '{}') return compact;
    } catch {
      // Fallback to fact identifier when serialization fails.
    }
  }
  return fallback;
}

function summarizeEpistemicValue(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.summary === 'string' && obj.summary.trim()) return obj.summary.trim();
    if (typeof obj.objective === 'string' && obj.objective.trim()) return obj.objective.trim();
    if (typeof obj.value === 'string' && obj.value.trim()) return obj.value.trim();
    try {
      const compact = formatCompactPromptKv(value);
      if (compact && compact !== '{}') return compact;
    } catch {
      // Fallback to fact identifier when serialization fails.
    }
  }
  return fallback;
}

function extractBareFactId(factPath: string): string {
  const parts = factPath.replace(/^\/+/, '').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : factPath;
}

export function collectActorConflictRumors(input: {
  beliefFacts?: readonly CharacterFactBelief[];
  explicitConflictRumors?: readonly ActorConflictRumorItem[];
}): ActorConflictRumorItem[] {
  const out: ActorConflictRumorItem[] = [];
  const seenRumorIds = new Set<string>();

  for (const fact of input.beliefFacts ?? []) {
    if (!fact.conflictRumors?.length) continue;
    const factId = extractBareFactId(fact.path);
    const knownTruthSummary = summarizeEpistemicValue(fact.value, factId);
    for (const rumor of fact.conflictRumors) {
      if (!rumor.rumorId || seenRumorIds.has(rumor.rumorId)) continue;
      seenRumorIds.add(rumor.rumorId);
      const rumorClaimSummary =
        rumor.summary?.trim() || summarizeEpistemicValue(rumor.claimedValue, factId);
      out.push({
        rumorId: rumor.rumorId,
        factId,
        factPath: rumor.factPath || fact.path,
        knownTruthSummary,
        rumorClaimSummary,
        claimedTier: rumor.claimedTier,
        ...(rumor.sourceSubjectId ? { sourceSubjectId: rumor.sourceSubjectId } : {}),
        ...(rumor.evidenceSceneId ? { evidenceSceneId: rumor.evidenceSceneId } : {}),
        storyTime: rumor.storyTime,
      });
    }
  }

  for (const explicit of input.explicitConflictRumors ?? []) {
    if (!explicit.rumorId || seenRumorIds.has(explicit.rumorId)) continue;
    seenRumorIds.add(explicit.rumorId);
    out.push({ ...explicit });
  }

  return out;
}

export interface ApplyActorEpistemicTensionInput {
  actorId: string;
  beliefFacts?: readonly CharacterFactBelief[];
  explicitConflictRumors?: readonly ActorConflictRumorItem[];
  outdatedLag?: readonly TemporalCognitionLagItem[];
  primaryMisbeliefs: ActorMisbeliefItem[];
  allowedEvidenceFactIds: Set<string>;
  prunedSecretFactIds: Set<string>;
  prunedSecretTokens: Set<string>;
}

/**
 * 将「亲历真相 vs 冲突谣言」与「客观替代链时间差滞后」注入棋手隔离视界：
 * - 合法谣言的 `rumorId` 与 `factId` 写入 `allowedEvidenceFactIds`；
 * - 滞后认知仅向 `primaryMisbeliefs` 暴露 `staleBeliefValue`，严禁泄露 `currentWorldValue`；
 * - 将 `currentWorldValue` 与 `currentFactId` 登记至 `prunedSecretTokens` / `prunedSecretFactIds` 防止越权偷窥。
 */
export function applyActorEpistemicTensionToView(input: ApplyActorEpistemicTensionInput): {
  conflictRumors: ActorConflictRumorItem[];
  addedPrunedCount: number;
} {
  const conflictRumors = collectActorConflictRumors({
    beliefFacts: input.beliefFacts,
    explicitConflictRumors: input.explicitConflictRumors,
  });

  for (const rumor of conflictRumors) {
    input.allowedEvidenceFactIds.add(rumor.rumorId);
    if (rumor.factId) input.allowedEvidenceFactIds.add(rumor.factId);
  }

  let addedPrunedCount = 0;
  const existingMisbeliefIds = new Set(input.primaryMisbeliefs.map((m) => m.factId));
  for (const lag of input.outdatedLag ?? []) {
    if (lag.characterId !== input.actorId) continue;
    if (!existingMisbeliefIds.has(lag.staleFactId)) {
      existingMisbeliefIds.add(lag.staleFactId);
      input.primaryMisbeliefs.push({
        factId: lag.staleFactId,
        path: `/${lag.subjectKey}/${lag.predicate}`,
        status: 'false_belief',
        perceivedSummary: `${lag.predicate}：仍以为是「${lag.staleBeliefValue}」`,
        perceivedValue: lag.staleBeliefValue,
      });
    }
    input.allowedEvidenceFactIds.add(lag.staleFactId);

    if (lag.currentFactId && !input.allowedEvidenceFactIds.has(lag.currentFactId)) {
      if (!input.prunedSecretFactIds.has(lag.currentFactId)) {
        input.prunedSecretFactIds.add(lag.currentFactId);
        addedPrunedCount += 1;
      }
    }
    const newTruth = lag.currentWorldValue.trim();
    const oldBelief = lag.staleBeliefValue.trim();
    if (newTruth && newTruth !== oldBelief) {
      input.prunedSecretTokens.add(newTruth);
      const qualifiedTruth = `${lag.predicate}=${newTruth}`;
      if (qualifiedTruth.length >= 4) input.prunedSecretTokens.add(qualifiedTruth);
    }
  }

  return { conflictRumors, addedPrunedCount };
}

/**
 * 渲染棋手物理隔离视界 Prompt 文本：严禁拼入 `prunedSecretFactIds` 或 `prunedSecretTokens`，
 * 当存在冲突谣言时追加第 3 节「真伪冲突谣言」。
 */
export function renderActorIsolatedViewForPrompt(view: ActorIsolatedWorldView): string {
  const lines: string[] = [`【棋手隔离视界：${view.actorName} (${view.actorId})】`];
  if (view.primaryMisbeliefs.length > 0) {
    lines.push('1. 第一决策依据（该角色深信不疑的主观判断/受骗认知，推演行动必须优先据此出发）：');
    for (const m of view.primaryMisbeliefs) {
      lines.push(`   - [${m.factId}][${m.status}] ${m.perceivedSummary}`);
    }
  } else {
    lines.push('1. 第一决策依据（误判/受骗认知）：无');
  }
  if (view.knownFacts.length > 0) {
    lines.push('2. 该角色已合法知晓的情报（仅允许引用下列 factId 作为 evidenceFactIds）：');
    for (const k of view.knownFacts) {
      lines.push(`   - [${k.factId}][${k.status}] ${k.summary}`);
    }
  } else {
    lines.push('2. 已合法知晓的情报：无新增情报');
  }
  if (view.conflictRumors && view.conflictRumors.length > 0) {
    lines.push(
      '3. 真伪冲突谣言（亲历真相 vs 听闻流言，可利用/识破/反制；允许引用下列 rumorId 作为 evidenceFactIds）：',
    );
    for (const r of view.conflictRumors) {
      const src = r.sourceSubjectId ? `（来源:${r.sourceSubjectId}）` : '';
      lines.push(
        `   - [${r.rumorId}][${r.factId}][${r.claimedTier}] 亲历真相「${r.knownTruthSummary}」 vs 听闻流言「${r.rumorClaimSummary}」${src}`,
      );
    }
  }
  return lines.join('\n');
}

function mapActorRecordStatus(
  status: ActorCognitionRecord['status'],
): TemporalLagKnowledgeEvent['status'] {
  if (status === 'true' || status === 'believes_true') return 'believes_true';
  if (status === 'suspecting' || status === 'suspects') return 'suspects';
  if (status === 'false_belief' || status === 'believes_false' || status === 'deceived') {
    return 'believes_false';
  }
  return 'unaware';
}

export interface ComputeWorldSimOutdatedLagInput {
  assetCards: readonly AssetCard[];
  temporalFacts?: readonly TemporalFactLagRecord[];
  worldPatches?: readonly WorldPatch[];
  cognitionByActor?: Readonly<Record<string, readonly ActorCognitionRecord[]>>;
  asOfStoryTime?: number;
  allowAdult?: boolean;
  targetOrdinal?: number;
}

/** 为 WorldSim 棋手计算客观替代链时间差滞后映射（actorId -> outdatedLag[]）。 */
export function computeWorldSimOutdatedLagByActor(
  input: ComputeWorldSimOutdatedLagInput,
  asOfStoryTimeOverride?: number,
): Record<string, TemporalCognitionLagItem[]> {
  if (!input.temporalFacts?.length && !input.worldPatches?.length) return {};
  const characters = input.assetCards
    .filter((c) => c?.type === 'character' && c.id)
    .map((c) => ({ id: c.id, name: c.name || c.id }));
  if (characters.length === 0) return {};

  const effectiveStoryTime = asOfStoryTimeOverride ?? input.asOfStoryTime;
  let cognitionSnapshot: CognitionSnapshot | undefined;
  if (input.worldPatches?.length) {
    const views = characters
      .map((ch) =>
        projectBeliefStatus(
          getCognitionAtTime(input.worldPatches!, ch.id, effectiveStoryTime),
          ch.id,
        ),
      )
      .filter((v) => v.facts.length > 0);
    if (views.length > 0) cognitionSnapshot = { characters: views };
  }

  const knowledgeEvents: TemporalLagKnowledgeEvent[] = [];
  for (const [characterId, records] of Object.entries(input.cognitionByActor ?? {})) {
    for (const rec of records ?? []) {
      const value = rec.perceivedValue ?? rec.perceivedSummary;
      if (value === undefined) continue;
      knowledgeEvents.push({
        characterId,
        factId: rec.factId,
        ...(rec.path ? { factKey: rec.path } : {}),
        value,
        status: mapActorRecordStatus(rec.status),
      });
    }
  }

  const lags = computeTemporalCognitionLag({
    characters,
    cognitionSnapshot,
    ...(knowledgeEvents.length > 0 ? { knowledgeEvents } : {}),
    temporalFacts: input.temporalFacts,
    worldPatches: input.worldPatches,
    allowAdult: input.allowAdult === true,
    targetOrdinal: input.targetOrdinal,
  });

  const byActor: Record<string, TemporalCognitionLagItem[]> = {};
  for (const lag of lags) {
    (byActor[lag.characterId] ??= []).push(lag);
  }
  return byActor;
}
