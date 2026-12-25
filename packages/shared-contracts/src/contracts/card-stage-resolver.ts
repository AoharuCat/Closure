import type {
  AssetCard,
  CardEvolutionStage,
  GoldenFingerSuppressionArc,
} from './creativeFields/assetCardUnionSchema';
import { resolveApplicableCustomFields, type CardSchemaSpec } from './card-schema';
import type { NarrativePov } from './read-context';
import { isPlainRecord as isPlainRecordGuard } from '../utils/pureHelpers';
import {
  evaluateStageActivationGates,
  hasStageActivateGate,
  type CustomTableEvalSnapshotMap,
} from './setting-gate-rules';

// ── 全类型设定卡阶段演化纯函数解算器（resolveCardAtChapter）──
// 规则：硬锚点 > 软锚点 > status；先反剧透(> targetOrdinal)与 POV 剥离，再执行 AST 阶段门控与字段覆盖折叠。

export interface CardStageResolutionContext {
  targetChapterId?: string;
  targetEpisodeId?: string;
  targetPhaseId?: string;
  targetVolumeIndex?: number;
  targetOrdinal?: number;
  orderedEpisodeIds?: readonly string[];
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  episodePhaseById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  activeTurningPointRefs?: readonly string[];
  activeSceneIds?: readonly string[];
  pov?: NarrativePov;
  cardSchema?: CardSchemaSpec | null;
  customTableSnapshots?: CustomTableEvalSnapshotMap;
}

export interface ResolvedCardAtChapter<T extends AssetCard = AssetCard> {
  card: T;
  activeStages: CardEvolutionStage[];
  retiredStagesWithTrace: CardEvolutionStage[];
  activeStageTaboos: string[];
  activeSuppressionArcs: GoldenFingerSuppressionArc[];
  evolutionSummaryLine: string | null;
  strippedFutureStageCount: number;
}

const isPlainRecord = isPlainRecordGuard;

function lookupMapOrRecord<V>(
  source: ReadonlyMap<string, V> | Readonly<Record<string, V>> | undefined,
  key: string,
): V | undefined {
  if (!source || !key) return undefined;
  if (source instanceof Map) return source.get(key);
  const rec = source as Readonly<Record<string, V>>;
  return Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
}

function resolveAnchorOrdinal(
  marker: string | undefined,
  ctx?: CardStageResolutionContext,
): number | undefined {
  const trimmed = marker?.trim();
  if (!trimmed || !ctx) return undefined;
  const chOrd = lookupMapOrRecord(ctx.chapterOrdinalById, trimmed);
  if (typeof chOrd === 'number' && Number.isFinite(chOrd)) return chOrd;
  if (ctx.orderedEpisodeIds) {
    const epIdx = ctx.orderedEpisodeIds.indexOf(trimmed);
    if (epIdx >= 0) return epIdx;
  }
  return undefined;
}

function resolvePhaseOrdinalSpan(
  phaseId: string | undefined,
  ctx?: CardStageResolutionContext,
): { minOrd: number; maxOrd: number } | undefined {
  const trimmed = phaseId?.trim();
  if (!trimmed || !ctx?.orderedEpisodeIds || !ctx.episodePhaseById) return undefined;
  let minOrd = Number.POSITIVE_INFINITY;
  let maxOrd = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < ctx.orderedEpisodeIds.length; i++) {
    const epId = ctx.orderedEpisodeIds[i];
    const p = lookupMapOrRecord(ctx.episodePhaseById, epId);
    if (p === trimmed) {
      if (i < minOrd) minOrd = i;
      if (i > maxOrd) maxOrd = i;
    }
  }
  return minOrd <= maxOrd ? { minOrd, maxOrd } : undefined;
}

function applyDotPathOverride(
  target: Record<string, unknown>,
  dotPath: string,
  value: unknown,
): void {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return;
  if (parts[0] === 'id' || parts[0] === 'type') return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const next = cur[key];
    const cloned = isPlainRecord(next) ? { ...next } : {};
    cur[key] = cloned;
    cur = cloned;
  }
  cur[parts[parts.length - 1]] = structuredClone(value);
}

function mergeFieldOverridesIntoCard(
  target: Record<string, unknown>,
  overrides: Record<string, unknown> | undefined,
): void {
  if (!overrides) return;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (key === 'id' || key === 'type') continue;
    if (key.includes('.')) {
      applyDotPathOverride(target, key, value);
      continue;
    }
    const existing = target[key];
    if (isPlainRecord(existing) && isPlainRecord(value)) {
      const nextNested: Record<string, unknown> = { ...existing };
      mergeFieldOverridesIntoCard(nextNested, value);
      target[key] = nextNested;
    } else {
      target[key] = structuredClone(value);
    }
  }
}

function stripSecretsFromLooseCardObject(
  target: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
): void {
  delete target.secrets;
  delete target.masqueradeIdentities;
  if (isPlainRecord(target.personality)) {
    const nextPers = { ...target.personality };
    delete nextPers.innerTruth;
    target.personality = nextPers;
  }
  if (isPlainRecord(target.ideology)) {
    const nextIdeo = { ...target.ideology };
    delete nextIdeo.hiddenFace;
    target.ideology = nextIdeo;
  }
  if (isPlainRecord(target.npcAutonomy)) {
    const nextAuto = { ...target.npcAutonomy };
    delete nextAuto.flipPrerequisites;
    target.npcAutonomy = nextAuto;
  }
  if (target.type === 'lore') {
    delete target.truth;
  }
  if (isPlainRecord(target.details)) {
    const nextDetails = { ...target.details };
    for (const secretKey of [
      'secrets',
      'innerTruth',
      'hiddenFace',
      'truth',
      'visibility',
      'flipPrerequisites',
    ]) {
      delete nextDetails[secretKey];
    }
    if (cardSchema && typeof target.type === 'string') {
      const applicable = resolveApplicableCustomFields(cardSchema, {
        type: target.type,
        customCategory:
          typeof target.customCategory === 'string' ? target.customCategory : undefined,
      });
      for (const def of applicable) {
        if (def.secretScope === 'author_only') {
          delete nextDetails[def.key];
        }
      }
    }
    target.details = nextDetails;
  }
}

function sanitizeStageForNonAuthor(
  stage: CardEvolutionStage,
  cardType: string,
  customCategory: string | undefined,
  cardSchema?: CardSchemaSpec | null,
): CardEvolutionStage {
  const sanitized: CardEvolutionStage = {
    ...stage,
  };
  delete sanitized.phaseOrEpisodeAnchor;
  delete sanitized.stageTaboos;
  delete sanitized.activationCondition;
  delete sanitized.activationGates;
  if (sanitized.fieldOverrides) {
    const copyOverrides = structuredClone(sanitized.fieldOverrides);
    delete copyOverrides.secrets;
    delete copyOverrides.masqueradeIdentities;
    delete copyOverrides['personality.innerTruth'];
    delete copyOverrides['ideology.hiddenFace'];
    delete copyOverrides['npcAutonomy.flipPrerequisites'];
    if (cardType === 'lore') delete copyOverrides.truth;
    if (isPlainRecord(copyOverrides.personality)) delete copyOverrides.personality.innerTruth;
    if (isPlainRecord(copyOverrides.ideology)) delete copyOverrides.ideology.hiddenFace;
    if (isPlainRecord(copyOverrides.npcAutonomy))
      delete copyOverrides.npcAutonomy.flipPrerequisites;
    sanitized.fieldOverrides = copyOverrides;
  }
  if (sanitized.customDetailOverrides) {
    const copyDetails = structuredClone(sanitized.customDetailOverrides);
    for (const k of ['secrets', 'innerTruth', 'hiddenFace', 'truth', 'flipPrerequisites']) {
      delete copyDetails[k];
    }
    if (cardSchema) {
      const applicable = resolveApplicableCustomFields(cardSchema, {
        type: cardType,
        customCategory,
      });
      for (const def of applicable) {
        if (def.secretScope === 'author_only') {
          delete copyDetails[def.key];
        }
      }
    }
    sanitized.customDetailOverrides = copyDetails;
  }
  return sanitized;
}

type StageEvaluationOutcome =
  | { disposition: 'future_stripped' }
  | { disposition: 'hidden_by_pov' }
  | { disposition: 'active'; anchorTier: 'hard' | 'soft' | 'status'; stage: CardEvolutionStage }
  | { disposition: 'retired'; stage: CardEvolutionStage }
  | { disposition: 'planned_pending'; stage: CardEvolutionStage };

function evaluateSingleStage(
  stage: CardEvolutionStage,
  ctx?: CardStageResolutionContext,
  cardId?: string,
): StageEvaluationOutcome {
  const hideAuthorSecrets = ctx?.pov !== undefined && ctx.pov !== 'author';
  if (hideAuthorSecrets && stage.visibility === 'author_only') {
    return { disposition: 'hidden_by_pov' };
  }

  const targetOrd = ctx?.targetOrdinal;
  const effectiveTargetPhase =
    ctx?.targetPhaseId ??
    (ctx?.targetEpisodeId
      ? lookupMapOrRecord(ctx.episodePhaseById, ctx.targetEpisodeId)
      : undefined);

  let baseOutcome: StageEvaluationOutcome | undefined;

  // 1. 硬锚点优先（未来阶段立即早退，恒先于 AST 门控）
  if (stage.effectiveFromChapterId) {
    const hardFromOrd = resolveAnchorOrdinal(stage.effectiveFromChapterId, ctx);
    const hardToOrd = resolveAnchorOrdinal(stage.effectiveToChapterId, ctx);
    if (targetOrd !== undefined && hardFromOrd !== undefined) {
      if (hardFromOrd > targetOrd) return { disposition: 'future_stripped' };
      if (hardToOrd !== undefined && hardToOrd < targetOrd) {
        return { disposition: 'retired', stage: { ...stage, status: 'retired' } };
      }
      baseOutcome = {
        disposition: 'active',
        anchorTier: 'hard',
        stage: { ...stage, status: 'active' },
      };
    } else if (
      ctx?.targetChapterId &&
      (stage.effectiveFromChapterId === ctx.targetChapterId ||
        stage.effectiveToChapterId === ctx.targetChapterId)
    ) {
      if (stage.status === 'retired' && stage.effectiveFromChapterId !== ctx.targetChapterId) {
        return { disposition: 'retired', stage };
      }
      baseOutcome = {
        disposition: 'active',
        anchorTier: 'hard',
        stage: { ...stage, status: 'active' },
      };
    }
  }

  // 2. 软锚点回退（未来阶段同样先于 AST 门控剥离）
  const anchor = !baseOutcome ? stage.phaseOrEpisodeAnchor : undefined;
  if (anchor) {
    const softFromOrd = resolveAnchorOrdinal(anchor.fromEpisodeId, ctx);
    const softToOrd = resolveAnchorOrdinal(anchor.toEpisodeId, ctx);
    const phaseSpan = resolvePhaseOrdinalSpan(anchor.phaseRef, ctx);
    const effectiveMinOrd = softFromOrd ?? phaseSpan?.minOrd;
    const effectiveMaxOrd =
      softToOrd ?? (softFromOrd === undefined ? phaseSpan?.maxOrd : undefined);
    if (targetOrd !== undefined && effectiveMinOrd !== undefined) {
      if (effectiveMinOrd > targetOrd) return { disposition: 'future_stripped' };
      if (effectiveMaxOrd !== undefined && effectiveMaxOrd < targetOrd) {
        return { disposition: 'retired', stage: { ...stage, status: 'retired' } };
      }
      baseOutcome = {
        disposition: 'active',
        anchorTier: 'soft',
        stage: { ...stage, status: 'active' },
      };
    } else if (
      (ctx?.targetEpisodeId &&
        (ctx.targetEpisodeId === anchor.fromEpisodeId ||
          ctx.targetEpisodeId === anchor.toEpisodeId)) ||
      (effectiveTargetPhase && anchor.phaseRef && effectiveTargetPhase === anchor.phaseRef) ||
      (anchor.triggerSceneRef && ctx?.activeSceneIds?.includes(anchor.triggerSceneRef)) ||
      (anchor.turningPointRef && ctx?.activeTurningPointRefs?.includes(anchor.turningPointRef))
    ) {
      baseOutcome = {
        disposition: 'active',
        anchorTier: 'soft',
        stage: { ...stage, status: 'active' },
      };
    }
  }

  // 3. 无坐标匹配时回退显式 status
  if (!baseOutcome) {
    if (stage.status === 'retired') return { disposition: 'retired', stage };
    baseOutcome =
      stage.status === 'active'
        ? { disposition: 'active', anchorTier: 'status', stage }
        : { disposition: 'planned_pending', stage };
  }

  // 4. P1-11 纯 AST 阶段门控（严格晚于 POV、反剧透与 retired 判定；未验证硬/软锚点禁被条件绕过）
  const anc = stage.phaseOrEpisodeAnchor;
  const hasUnmetChapterAnchor = Boolean(
    stage.effectiveFromChapterId ||
      anc?.fromEpisodeId ||
      anc?.phaseRef ||
      anc?.triggerSceneRef ||
      anc?.turningPointRef,
  );
  const gate = evaluateStageActivationGates(stage, { id: cardId }, ctx?.customTableSnapshots);
  if (gate.evaluated) {
    if (!gate.active) {
      return hideAuthorSecrets
        ? { disposition: 'hidden_by_pov' }
        : { disposition: 'planned_pending', stage };
    }
    if (
      baseOutcome.disposition === 'planned_pending' &&
      !hasUnmetChapterAnchor &&
      hasStageActivateGate(stage)
    ) {
      return { disposition: 'active', anchorTier: 'status', stage: { ...stage, status: 'active' } };
    }
  }
  if (baseOutcome.disposition === 'planned_pending' && hideAuthorSecrets) {
    return { disposition: 'hidden_by_pov' };
  }
  return baseOutcome;
}

const SUPPRESSION_MODE_LABELS: Record<GoldenFingerSuppressionArc['suppressionMode'], string> = {
  full_seal: '完全休眠封禁',
  downgraded_subaccount: '大号封禁留低配',
  backlash_inverted: '动用反噬',
  stolen_contested: '被夺争夺中',
};

function resolveSuppressionArcsAtChapter(
  rawArcs: readonly GoldenFingerSuppressionArc[] | undefined,
  ctx?: CardStageResolutionContext,
): {
  visibleArcs: GoldenFingerSuppressionArc[];
  activeArcs: GoldenFingerSuppressionArc[];
  strippedFutureCount: number;
} {
  if (!rawArcs || rawArcs.length === 0) {
    return { visibleArcs: [], activeArcs: [], strippedFutureCount: 0 };
  }
  const hideAuthorSecrets = ctx?.pov !== undefined && ctx.pov !== 'author';
  const targetOrd = ctx?.targetOrdinal;
  const effectiveTargetPhase =
    ctx?.targetPhaseId ??
    (ctx?.targetEpisodeId
      ? lookupMapOrRecord(ctx.episodePhaseById, ctx.targetEpisodeId)
      : undefined);

  const visibleArcs: GoldenFingerSuppressionArc[] = [];
  const activeArcs: GoldenFingerSuppressionArc[] = [];
  let strippedFutureCount = 0;

  for (const arc of rawArcs) {
    const fromOrd = resolveAnchorOrdinal(arc.fromEpisodeId, ctx);
    const toOrd = resolveAnchorOrdinal(arc.toEpisodeId, ctx);

    if (targetOrd !== undefined && fromOrd !== undefined && fromOrd > targetOrd) {
      strippedFutureCount++;
      continue;
    }

    let isNowActive = Boolean(arc.currentlyActive || arc.active);
    if (targetOrd !== undefined && fromOrd !== undefined) {
      isNowActive = fromOrd <= targetOrd && (toOrd === undefined || targetOrd <= toOrd);
    } else if (ctx?.targetEpisodeId && (arc.fromEpisodeId || arc.toEpisodeId)) {
      if (ctx.targetEpisodeId === arc.fromEpisodeId || ctx.targetEpisodeId === arc.toEpisodeId) {
        isNowActive = true;
      }
    } else if (effectiveTargetPhase && arc.phaseRef) {
      isNowActive = effectiveTargetPhase === arc.phaseRef;
    } else if (ctx?.targetVolumeIndex !== undefined && arc.volumeIndex !== undefined) {
      isNowActive = ctx.targetVolumeIndex === arc.volumeIndex;
    }

    if (hideAuthorSecrets && !isNowActive) {
      continue;
    }

    const nextArc: GoldenFingerSuppressionArc = {
      ...structuredClone(arc),
      currentlyActive: isNowActive,
    };

    if (hideAuthorSecrets) {
      delete nextArc.volumeIndex;
      delete nextArc.phaseRef;
      delete nextArc.fromEpisodeId;
      delete nextArc.toEpisodeId;
      delete nextArc.triggerCondition;
      delete nextArc.postEvolutionNote;
    } else if (
      targetOrd !== undefined &&
      (!arc.toEpisodeId || toOrd === undefined || toOrd >= targetOrd)
    ) {
      delete nextArc.postEvolutionNote;
    }

    visibleArcs.push(nextArc);
    if (isNowActive) {
      activeArcs.push(nextArc);
    }
  }

  return { visibleArcs, activeArcs, strippedFutureCount };
}

/** 在目标章/集上下文下纯函数解算设定卡阶段演化、封禁弧、字段覆盖与反剧透/POV/AST 门控。 */
export function resolveCardAtChapter<T extends AssetCard>(
  card: T,
  ctx?: CardStageResolutionContext,
): ResolvedCardAtChapter<T> {
  const hideAuthorSecrets = ctx?.pov !== undefined && ctx.pov !== 'author';
  const cloned = structuredClone(card) as unknown as Record<string, unknown>;

  const rawStages = Array.isArray(card.evolutionStages) ? card.evolutionStages : [];
  const softOrStatusActive: CardEvolutionStage[] = [];
  const hardActive: CardEvolutionStage[] = [];
  const retiredStagesWithTrace: CardEvolutionStage[] = [];
  const retainedStages: CardEvolutionStage[] = [];
  let strippedFutureStageCount = 0;

  for (const rawStage of rawStages) {
    const outcome = evaluateSingleStage(rawStage, ctx, card.id);
    if (outcome.disposition === 'future_stripped') {
      strippedFutureStageCount++;
      continue;
    }
    if (outcome.disposition === 'hidden_by_pov') {
      continue;
    }
    const cleanStage = hideAuthorSecrets
      ? sanitizeStageForNonAuthor(outcome.stage, card.type, card.customCategory, ctx?.cardSchema)
      : structuredClone(outcome.stage);
    retainedStages.push(cleanStage);

    if (outcome.disposition === 'active') {
      if (outcome.anchorTier === 'hard') hardActive.push(cleanStage);
      else softOrStatusActive.push(cleanStage);
    } else if (outcome.disposition === 'retired') {
      if (cleanStage.residualTrace && cleanStage.residualTrace.trim().length > 0) {
        retiredStagesWithTrace.push(cleanStage);
      }
    }
  }

  // 硬锚点命中时由 hardActive 主导（status='active' 基础态先铺底）。
  const activeStages: CardEvolutionStage[] =
    hardActive.length > 0
      ? [...softOrStatusActive.filter((s) => !s.phaseOrEpisodeAnchor), ...hardActive]
      : softOrStatusActive;

  // 折叠当期生效阶段的 fieldOverrides 与 customDetailOverrides
  for (const stage of activeStages) {
    mergeFieldOverridesIntoCard(cloned, stage.fieldOverrides);
    if (stage.customDetailOverrides && Object.keys(stage.customDetailOverrides).length > 0) {
      const prevDetails = isPlainRecord(cloned.details) ? { ...cloned.details } : {};
      for (const [dk, dv] of Object.entries(stage.customDetailOverrides)) {
        if (dv !== undefined) prevDetails[dk] = structuredClone(dv);
      }
      cloned.details = prevDetails;
    }
  }

  if (rawStages.length > 0) {
    const activeIds = new Set(activeStages.map((s) => s.stageId));
    cloned.evolutionStages = retainedStages.map((s) => ({
      ...s,
      status: activeIds.has(s.stageId)
        ? 'active'
        : s.status === 'active' && hardActive.length > 0
          ? 'retired'
          : s.status,
    }));
  }

  // 桥接 golden_finger.suppressionArcs
  let activeSuppressionArcs: GoldenFingerSuppressionArc[] = [];
  if (card.type === 'golden_finger' && Array.isArray(card.suppressionArcs)) {
    const bridged = resolveSuppressionArcsAtChapter(card.suppressionArcs, ctx);
    cloned.suppressionArcs = bridged.visibleArcs;
    activeSuppressionArcs = bridged.activeArcs;
    strippedFutureStageCount += bridged.strippedFutureCount;
  }

  // 汇总阶段禁写与桥接禁用能力
  const tabooSet = new Set<string>();
  if (!hideAuthorSecrets) {
    for (const stage of activeStages) {
      for (const t of stage.stageTaboos ?? []) if (t.trim()) tabooSet.add(t.trim());
    }
  }
  for (const arc of activeSuppressionArcs) {
    for (const cap of arc.forbiddenCapabilities)
      if (cap.trim()) tabooSet.add(`封禁能力：${cap.trim()}`);
  }
  const activeStageTaboos = Array.from(tabooSet);
  if (hideAuthorSecrets) stripSecretsFromLooseCardObject(cloned, ctx?.cardSchema);

  // 合成紧凑单行阶段演化摘要
  const summaryParts: string[] = [];
  if (activeStages.length > 0) {
    const stageDescs = activeStages.map((s) =>
      s.triggerSummary?.trim() ? `${s.label}（${s.triggerSummary.trim()}）` : s.label,
    );
    summaryParts.push(`当期阶段：${stageDescs.join(' ＋ ')}`);
  }
  if (activeSuppressionArcs.length > 0) {
    const arcDescs = activeSuppressionArcs.map((a) => {
      const fb = a.protagonistFallbackMeans?.trim();
      return `${a.title}[${SUPPRESSION_MODE_LABELS[a.suppressionMode]}]${fb ? `（依靠=${fb}）` : ''}`;
    });
    summaryParts.push(`封禁状态：${arcDescs.join('；')}`);
  }
  const traceItems: string[] = [];
  for (const s of retiredStagesWithTrace)
    if (s.residualTrace?.trim()) traceItems.push(`${s.label}→${s.residualTrace.trim()}`);
  for (const s of activeStages)
    if (s.residualTrace?.trim()) traceItems.push(s.residualTrace.trim());
  if (traceItems.length > 0) summaryParts.push(`旧态残影：${traceItems.join('；')}`);
  if (activeStageTaboos.length > 0) summaryParts.push(`阶段禁写：${activeStageTaboos.join('、')}`);

  const evolutionSummaryLine = summaryParts.length > 0 ? summaryParts.join(' ｜ ') : null;

  return {
    card: cloned as unknown as T,
    activeStages,
    retiredStagesWithTrace,
    activeStageTaboos,
    activeSuppressionArcs,
    evolutionSummaryLine,
    strippedFutureStageCount,
  };
}

export function resolveCardsAtChapter(
  cards: readonly AssetCard[],
  ctx?: CardStageResolutionContext,
): Array<ResolvedCardAtChapter<AssetCard>> {
  return cards.map((c) => resolveCardAtChapter(c, ctx));
}
