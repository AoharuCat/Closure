import {
  isAssetCardLocked,
  isSceneInEpisode,
  promotionRecommendationSchema,
  resolveEffectiveCharacterTier,
  type AssetCard,
  type CastDeclaration,
  type CharacterTier,
  type MentionSignal,
  type PromotionRecommendation,
  type ReusableAgentNodeContract,
  type SceneGraph,
  type WorldSimEdge,
} from '@closure/shared-contracts';
import { castDeclarationSchema } from '@closure/shared-contracts/agent-tools';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { artifactAsRecord, resolveEpisodeId } from './nodeArtifactHelpers';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';

/** 节点产出 artifact key（链段 pass-through 计数形态，mirror chapter_summary_result）。 */
export const MENTION_SIGNALS_NODE_KEY = 'mention_signals';

const MENTION_LEDGER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'mention-ledger-node',
  displayName: 'Mention Ledger Node',
  inputSchemaName: 'mentionLedgerInput',
  outputSchemaName: 'mentionSignals',
  // dispatch 指定：draft.initial（粗筛源）+ scene_graph（计划对拍源）硬依赖；chapter_brief_input 读
  // episodeId（mirror 既有 resolveEpisodeId 消费族，optional 不列 required——缺则跳过记账不阻断链，
  // pause/abort/escalate 早停时 artifact 不全列 required 会致 chainRunner blocked）。
  // 链位保证：world-extractor（requiredArtifactKeys 同含两 key）在本节点前已跑——二者恒在场。
  requiredArtifactKeys: ['draft.initial', 'scene_graph'],
  producedArtifactKeys: [MENTION_SIGNALS_NODE_KEY],
  // 写 closure_mention / 回填 closure_chapter_summary.synopsis（DB 副作用）——链上写节点定位
  // （mirror chapter-summary-node；「读工具零持久化副作用」红线不适用于本节点）。
  sideEffects: ['persist_artifact'],
};

/** Wave 7 M5 + Wave 9A：基于写后共现账本、戏份权重与 CharacterGraph(derived+undercurrent) S级因果边的梯队升格候选（绝不静默改写 characterTier 或突破 AuthorLock）。 */
export interface CharacterPromotionCandidate {
  cardId: string;
  name: string;
  fromTier: 'C' | 'B' | 'A';
  toTier: 'B' | 'A' | 'S';
  presentChapters: number;
  mentionedChapters: number;
  totalCoarseMentions: number;
  stateChangedChapters: number;
  /** Wave 9A：来自 CharacterGraph(derived + undercurrent) 与 S 级核心人物的有效因果边计数。 */
  sTierCausalEdgeCount?: number;
  reasonZh: string;
}

export interface CharacterGraphCausalEdgeLike {
  edgeId?: string;
  simEdgeId?: string;
  from?: string;
  to?: string;
  fromActorId?: string;
  toActorId?: string;
  type?: string;
  relationType?: string;
  displayOrigin?: string;
  source?: string;
  track?: string;
  status?: string;
}

export interface ComputeCharacterPromotionInput {
  assetCards?: unknown;
  growthCurve?: unknown;
  mentionRows?: readonly Record<string, unknown>[];
  currentEpisodeId?: string;
  draftText?: string;
  plannedAssetRefs?: readonly string[];
  declaration?: CastDeclaration;
  /** Wave 9A：来自 CharacterGraph（derived）或项目 relationship_graph 的关系边。 */
  relationshipGraph?: unknown;
  /** Wave 9A：来自 CharacterGraph 双轨快照（derived + undercurrent）的关系边列表。 */
  characterGraphEdges?: readonly CharacterGraphCausalEdgeLike[];
  /** Wave 9A：来自世界模拟 V2 暗流层（`closure_world_sim_edge`）的活跃/已显化因果边。 */
  undercurrentEdges?: readonly (WorldSimEdge | CharacterGraphCausalEdgeLike)[];
}

/** mention_signals artifact 形态（计数 + 信号明细 + 可选角色梯队升格候选，mirror chapter_summary_result 计数形态）。 */
export interface MentionLedgerArtifact {
  runId: string;
  episodeId: string | null;
  /** 记账是否实际落库（false + reason = 跳过/降级）。 */
  ok: boolean;
  reason?: 'no_episodeId' | 'tool_not_registered' | 'handler_rejected' | 'execute_failed';
  /** 落库行数（(章, 实体) 一行；0 = 本章零命中零申报——合法空账）。 */
  rowCount?: number;
  /** 对拍差异信号（五类；S9 leader 注入段消费——本轮只产结构化 artifact 不接 leader）。 */
  signals: MentionSignal[];
  /** Wave 7 M5：当龙套/功能配角在正文累积高频正式登场或重戏份时产出的 C→B / B→A / A→S 升格候选。 */
  promotionCandidates?: CharacterPromotionCandidate[];
  /** Wave 9A：纳入 S 级因果边权重的 B/C→A 自然晋升推荐（遵守 AuthorLock，绝不静默改写 characterTier）。 */
  promotionRecommendations?: PromotionRecommendation[];
  /** synopsis 回填结果（applied / no_declaration / no_summary_row）。 */
  synopsis?: 'applied' | 'no_declaration' | 'no_summary_row';
  /** 输入面降级注记（asset_cards 缺 / summary 行缺等；空 = 无）。 */
  degradedReasons?: string[];
  summary: string;
}

function countNonOverlappingOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

interface CharacterMentionAccumulator {
  presentEpisodes: Set<string>;
  mentionedEpisodes: Set<string>;
  totalCoarse: number;
  stateChangedEpisodes: Set<string>;
}

function collectNormalizedCausalEdges(
  input: ComputeCharacterPromotionInput,
): Array<{ from: string; to: string; key: string }> {
  const rawEdges: Array<{
    edge: CharacterGraphCausalEdgeLike;
    defaultOrigin: 'derived' | 'undercurrent';
  }> = [];

  if (Array.isArray(input.relationshipGraph)) {
    for (const e of input.relationshipGraph) {
      if (e && typeof e === 'object') {
        rawEdges.push({ edge: e as CharacterGraphCausalEdgeLike, defaultOrigin: 'derived' });
      }
    }
  } else if (input.relationshipGraph && typeof input.relationshipGraph === 'object') {
    const g = input.relationshipGraph as { edges?: unknown; actualEdges?: unknown };
    if (Array.isArray(g.edges)) {
      for (const e of g.edges) {
        if (e && typeof e === 'object') {
          rawEdges.push({ edge: e as CharacterGraphCausalEdgeLike, defaultOrigin: 'derived' });
        }
      }
    }
    if (Array.isArray(g.actualEdges)) {
      for (const e of g.actualEdges) {
        if (e && typeof e === 'object') {
          rawEdges.push({ edge: e as CharacterGraphCausalEdgeLike, defaultOrigin: 'derived' });
        }
      }
    }
  }

  for (const e of input.characterGraphEdges ?? []) {
    if (e && typeof e === 'object') {
      rawEdges.push({ edge: e, defaultOrigin: 'derived' });
    }
  }

  for (const e of input.undercurrentEdges ?? []) {
    if (e && typeof e === 'object') {
      rawEdges.push({ edge: e as CharacterGraphCausalEdgeLike, defaultOrigin: 'undercurrent' });
    }
  }

  const out: Array<{ from: string; to: string; key: string }> = [];
  const seenKeys = new Set<string>();

  for (const { edge, defaultOrigin } of rawEdges) {
    const status = typeof edge.status === 'string' ? edge.status.trim() : '';
    if (status === 'rolled_back' || status === 'superseded_by_amendment') continue;

    // 仅计入客观因果轨（derived + undercurrent / history），排除未证实主观 belief 轨与纯 authored 蓝图边
    const track = typeof edge.track === 'string' ? edge.track.trim() : '';
    const origin =
      typeof edge.displayOrigin === 'string' && edge.displayOrigin.trim()
        ? edge.displayOrigin.trim()
        : typeof edge.source === 'string' && edge.source.trim()
          ? edge.source.trim()
          : defaultOrigin;

    if (track === 'belief') continue;
    if (track === 'authored' && origin !== 'derived' && origin !== 'undercurrent') continue;
    if (origin !== 'derived' && origin !== 'undercurrent' && origin !== 'amendment') continue;

    const from = (edge.fromActorId ?? edge.from ?? '').trim();
    const to = (edge.toActorId ?? edge.to ?? '').trim();
    if (!from || !to || from === to) continue;

    const relType = (edge.relationType ?? edge.type ?? 'related').trim().toLowerCase();
    const explicitId = (edge.simEdgeId ?? edge.edgeId ?? '').trim();
    const pairKey = from < to ? `${from}<->${to}` : `${to}<->${from}`;
    const dedupeKey = explicitId ? `${origin}:${explicitId}` : `${origin}:${pairKey}:${relType}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    out.push({ from, to, key: dedupeKey });
  }

  return out;
}

function buildPromotionStatsContext(input: ComputeCharacterPromotionInput): {
  characterCards: Array<AssetCard & Record<string, unknown>>;
  tierById: Map<string, CharacterTier>;
  statsByEntry: Map<string, CharacterMentionAccumulator>;
  sTierCausalEdgesByChar: Map<string, number>;
} {
  const characterCards: Array<AssetCard & Record<string, unknown>> = [];
  const tierById = new Map<string, CharacterTier>();
  const sTierIds = new Set<string>();

  if (Array.isArray(input.assetCards)) {
    for (const rawCard of input.assetCards) {
      if (!rawCard || typeof rawCard !== 'object') continue;
      const card = rawCard as AssetCard & Record<string, unknown>;
      if (card.type !== 'character' || typeof card.id !== 'string' || !card.id.trim()) continue;
      characterCards.push(card);
      const tier = resolveEffectiveCharacterTier(card, input.growthCurve);
      tierById.set(card.id.trim(), tier);
      if (tier === 'S') sTierIds.add(card.id.trim());
    }
  }

  const rows = Array.isArray(input.mentionRows) ? input.mentionRows : [];
  const draftText = typeof input.draftText === 'string' ? input.draftText : '';
  const plannedSet = new Set(input.plannedAssetRefs ?? []);

  const statsByEntry = new Map<string, CharacterMentionAccumulator>();
  const ensureStat = (cardId: string) => {
    let cur = statsByEntry.get(cardId);
    if (!cur) {
      cur = {
        presentEpisodes: new Set<string>(),
        mentionedEpisodes: new Set<string>(),
        totalCoarse: 0,
        stateChangedEpisodes: new Set<string>(),
      };
      statsByEntry.set(cardId, cur);
    }
    return cur;
  };

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const entryId =
      typeof r.entryId === 'string'
        ? r.entryId.trim()
        : typeof r.cardId === 'string'
          ? r.cardId.trim()
          : typeof r.characterId === 'string'
            ? r.characterId.trim()
            : '';
    const epId = typeof r.episodeId === 'string' && r.episodeId.trim() ? r.episodeId.trim() : '';
    if (!entryId || !epId) continue;
    const st = ensureStat(entryId);
    const presence = r.presence === 'present' ? 'present' : 'mentioned';
    if (presence === 'present') st.presentEpisodes.add(epId);
    else st.mentionedEpisodes.add(epId);
    const coarse =
      typeof r.coarseCount === 'number' && Number.isFinite(r.coarseCount) ? r.coarseCount : 0;
    st.totalCoarse += Math.max(0, coarse);
    if (typeof r.stateChanged === 'number' && r.stateChanged > 0) {
      st.stateChangedEpisodes.add(epId);
    }
  }

  for (const card of characterCards) {
    const cardId = card.id.trim();
    const cardName = typeof card.name === 'string' && card.name.trim() ? card.name.trim() : cardId;
    const st = ensureStat(cardId);
    if (
      input.currentEpisodeId &&
      !st.presentEpisodes.has(input.currentEpisodeId) &&
      !st.mentionedEpisodes.has(input.currentEpisodeId)
    ) {
      const aliases: string[] = [cardName];
      const basics = card.basics as { aliases?: unknown } | undefined;
      if (Array.isArray(basics?.aliases)) {
        for (const a of basics.aliases) {
          if (typeof a === 'string' && a.trim()) aliases.push(a.trim());
        }
      }
      let currentMentions = 0;
      for (const token of new Set(aliases)) {
        currentMentions += countNonOverlappingOccurrences(draftText, token);
      }
      const declaredPresent = Boolean(
        input.declaration?.present?.some(
          (item) => item.card === cardId || item.card === cardName || item.name === cardName,
        ),
      );
      const declaredMentioned = Boolean(
        input.declaration?.mentioned?.some((item) => item.name === cardName),
      );
      if (declaredPresent || (plannedSet.has(cardId) && currentMentions > 0)) {
        st.presentEpisodes.add(input.currentEpisodeId);
      } else if (declaredMentioned || currentMentions > 0) {
        st.mentionedEpisodes.add(input.currentEpisodeId);
      }
      st.totalCoarse += currentMentions;
    }
  }

  const sTierCausalEdgesByChar = new Map<string, number>();
  if (sTierIds.size > 0) {
    const causalEdges = collectNormalizedCausalEdges(input);
    for (const edge of causalEdges) {
      const fromIsS = sTierIds.has(edge.from);
      const toIsS = sTierIds.has(edge.to);
      if (fromIsS && !toIsS) {
        sTierCausalEdgesByChar.set(edge.to, (sTierCausalEdgesByChar.get(edge.to) ?? 0) + 1);
      } else if (toIsS && !fromIsS) {
        sTierCausalEdgesByChar.set(edge.from, (sTierCausalEdgesByChar.get(edge.from) ?? 0) + 1);
      }
    }
  }

  return { characterCards, tierById, statsByEntry, sTierCausalEdgesByChar };
}

/**
 * 纯代码确定性计算角色卡 S/A/B/C 升格候选（Wave 7 M5 + Wave 9A S 级因果边权重）：
 * - 严格尊重 `AuthorLock`（已锁卡片跳过，绝不静默私自改写 `characterTier`）；
 * - `C -> B`：原本作为具名龙套（C）登记，但已在 ≥2 章正式出场（present），或单章高强度戏份（正式出场且正文提及 ≥6 次 / 触发状态变更），或累计提及 ≥10 次；
 * - `B -> A`：点状功能人物（B）已在 ≥4 章正式出场，或在 ≥3 章正式出场且累计提及 ≥15 次 / 状态变更 ≥2 章，
 *   或与 S 级核心人物建立 `sTierCausalEdgeCount >= 2 && presentChapters >= 2` 有效因果边（derived + undercurrent）；
 * - `A -> S`：重磅配角（A）已在 ≥8 章正式出场且（累计提及 ≥30 次 或 状态变更 ≥4 章），具备升格全书核心圆形人物（S）并补建独立成长弧的权重。
 */
export function computeCharacterPromotionCandidates(
  input: ComputeCharacterPromotionInput,
): CharacterPromotionCandidate[] {
  if (!Array.isArray(input.assetCards) || input.assetCards.length === 0) return [];
  const { characterCards, tierById, statsByEntry, sTierCausalEdgesByChar } =
    buildPromotionStatsContext(input);
  const candidates: CharacterPromotionCandidate[] = [];

  for (const card of characterCards) {
    if (isAssetCardLocked(card)) continue;
    const cardId = card.id.trim();
    const cardName = typeof card.name === 'string' && card.name.trim() ? card.name.trim() : cardId;
    const currentTier = tierById.get(cardId) ?? 'C';
    if (currentTier === 'S') continue;

    const st = statsByEntry.get(cardId);
    if (!st) continue;

    const presentChapters = st.presentEpisodes.size;
    const mentionedChapters = st.mentionedEpisodes.size;
    const totalCoarseMentions = st.totalCoarse;
    const stateChangedChapters = st.stateChangedEpisodes.size;
    const sTierCausalEdgeCount = sTierCausalEdgesByChar.get(cardId) ?? 0;

    if (currentTier === 'C') {
      const qualifies =
        presentChapters >= 2 ||
        (presentChapters >= 1 && (totalCoarseMentions >= 6 || stateChangedChapters >= 1)) ||
        totalCoarseMentions >= 10;
      if (qualifies) {
        candidates.push({
          cardId,
          name: cardName,
          fromTier: 'C',
          toTier: 'B',
          presentChapters,
          mentionedChapters,
          totalCoarseMentions,
          stateChangedChapters,
          ...(sTierCausalEdgeCount > 0 ? { sTierCausalEdgeCount } : {}),
          reasonZh: `C级角色「${cardName}」已累计正式登场 ${presentChapters} 章、正文提及 ${totalCoarseMentions} 次，戏份超出一次性龙套阈值，建议升格为 B 级功能人物并补齐点状特征与立场锚点。`,
        });
      }
    } else if (currentTier === 'B') {
      const qualifiesBySTierEdges = sTierCausalEdgeCount >= 2 && presentChapters >= 2;
      const qualifies =
        presentChapters >= 4 ||
        (presentChapters >= 3 && (totalCoarseMentions >= 15 || stateChangedChapters >= 2)) ||
        qualifiesBySTierEdges;
      if (qualifies) {
        const edgeNote = qualifiesBySTierEdges
          ? `、且与 S 级核心人物建立 ${sTierCausalEdgeCount} 条因果关系边`
          : '';
        candidates.push({
          cardId,
          name: cardName,
          fromTier: 'B',
          toTier: 'A',
          presentChapters,
          mentionedChapters,
          totalCoarseMentions,
          stateChangedChapters,
          ...(sTierCausalEdgeCount > 0 ? { sTierCausalEdgeCount } : {}),
          reasonZh: `B级角色「${cardName}」已跨 ${presentChapters} 章持续登场（累计提及 ${totalCoarseMentions} 次${edgeNote}），建议升格为 A 级重磅配角并补齐独立生存线（npcAutonomy）与辨识度声线。`,
        });
      }
    } else if (currentTier === 'A') {
      const qualifies =
        presentChapters >= 8 && (totalCoarseMentions >= 30 || stateChangedChapters >= 4);
      if (qualifies) {
        candidates.push({
          cardId,
          name: cardName,
          fromTier: 'A',
          toTier: 'S',
          presentChapters,
          mentionedChapters,
          totalCoarseMentions,
          stateChangedChapters,
          ...(sTierCausalEdgeCount > 0 ? { sTierCausalEdgeCount } : {}),
          reasonZh: `A级角色「${cardName}」已在 ${presentChapters} 章承担核心戏份（累计提及 ${totalCoarseMentions} 次），建议评估升格为 S 级核心立体人物并绑定独立成长曲线（growth_curve）。`,
        });
      }
    }
  }

  return candidates;
}

/**
 * Wave 9A：B/C→A 自然晋升探测纯函数，输出契约合规的 `PromotionRecommendation[]`：
 * - 综合出场章数 / 提及频次 / 状态变化 + 来自 `CharacterGraph`（`derived + undercurrent`）的 S 级核心人物因果边权
 *   （`sTierCausalEdgeCount >= 2 && presentChapters >= 2` 亦达标）；
 * - 严格尊重 `AuthorLock`（`isAssetCardLocked(card)` 为 true 的卡片不推荐、绝不静默改写 `characterTier`）。
 */
export function computePromotionRecommendations(
  input: ComputeCharacterPromotionInput,
): PromotionRecommendation[] {
  if (!Array.isArray(input.assetCards) || input.assetCards.length === 0) return [];
  const { characterCards, tierById, statsByEntry, sTierCausalEdgesByChar } =
    buildPromotionStatsContext(input);
  const recommendations: PromotionRecommendation[] = [];

  for (const card of characterCards) {
    if (isAssetCardLocked(card)) continue;
    const cardId = card.id.trim();
    const cardName = typeof card.name === 'string' && card.name.trim() ? card.name.trim() : cardId;
    const currentTier = tierById.get(cardId) ?? 'C';
    if (currentTier !== 'B' && currentTier !== 'C') continue;

    const st = statsByEntry.get(cardId);
    if (!st) continue;

    const presentChapters = st.presentEpisodes.size;
    const totalCoarseMentions = st.totalCoarse;
    const stateChangedChapters = st.stateChangedEpisodes.size;
    const sTierCausalEdgeCount = sTierCausalEdgesByChar.get(cardId) ?? 0;

    const qualifies =
      currentTier === 'B'
        ? presentChapters >= 4 ||
          (presentChapters >= 3 && (totalCoarseMentions >= 15 || stateChangedChapters >= 2)) ||
          (sTierCausalEdgeCount >= 2 && presentChapters >= 2)
        : sTierCausalEdgeCount >= 2 &&
          presentChapters >= 2 &&
          (stateChangedChapters >= 1 || totalCoarseMentions >= 10);

    if (!qualifies) continue;

    const evidenceEpisodes = Array.from(
      new Set([...st.presentEpisodes, ...st.mentionedEpisodes]),
    ).sort();
    if (evidenceEpisodes.length === 0) {
      if (input.currentEpisodeId?.trim()) {
        evidenceEpisodes.push(input.currentEpisodeId.trim());
      } else {
        continue;
      }
    }

    const personality = card.personality as
      | { innerTruth?: string; coreTraits?: string[] }
      | undefined;
    const desire = card.desireAndBottomline as { coreDesire?: string } | undefined;
    const autonomy = card.npcAutonomy as
      | { independentAgenda?: string; localSuperiority?: string }
      | undefined;
    const suggestedAgendaSeedReady = Boolean(
      autonomy?.independentAgenda?.trim() ||
        autonomy?.localSuperiority?.trim() ||
        desire?.coreDesire?.trim() ||
        personality?.innerTruth?.trim() ||
        (Array.isArray(personality?.coreTraits) && personality.coreTraits.length > 0) ||
        sTierCausalEdgeCount >= 2,
    );

    const edgeClause =
      sTierCausalEdgeCount >= 2
        ? `并与 S 级核心人物形成 ${sTierCausalEdgeCount} 条有效因果关系边`
        : '';
    const reasonSummary = `${currentTier}级角色「${cardName}」已正式登场 ${presentChapters} 章（累计提及 ${totalCoarseMentions} 次、状态变更 ${stateChangedChapters} 章${edgeClause}），具备升格为 A 级活棋手的叙事权重（仅作建议，需作者确认）。`;

    const candidate: PromotionRecommendation = {
      characterId: cardId,
      characterName: cardName,
      fromTier: currentTier,
      toTier: 'A',
      presentChapters,
      totalCoarseMentions,
      stateChangedChapters,
      sTierCausalEdgeCount,
      reasonSummary,
      evidenceEpisodes,
      suggestedAgendaSeedReady,
    };
    const parsed = promotionRecommendationSchema.safeParse(candidate);
    if (parsed.success) {
      recommendations.push(parsed.data);
    }
  }

  return recommendations;
}

/**
 * 读 cast_declaration artifact 的 declaration 字段（writer-node 阶段 2.5 产）。
 *
 * 三态：正常 {declaration, source:'declared'} → declaration；降级 {degraded, reason} / 缺 → undefined
 * （保守账，非失败）；declaration 字段坏形态（snapshot 跨版本等）→ safeParse 拒收 undefined + warn
 * （不把垃圾往 IPC 送——schema 边界钉死，mirror 测试纪律「呈现位替换必须 fresh 读」哲学）。
 */
function readDeclaration(run: RunSnapshot): CastDeclaration | undefined {
  const artifact = artifactAsRecord(run, 'cast_declaration');
  if (artifact === undefined || artifact.declaration === undefined) return undefined;
  const parsed = castDeclarationSchema.safeParse(artifact.declaration);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues.length },
      'mention-ledger-node: cast_declaration.declaration malformed → treat as no declaration (conservative ledger)',
    );
    return undefined;
  }
  return parsed.data;
}

/**
 * 本章计划登场卡 id 集（scene_graph 本章场 SceneNode.assetRefs 展开，isSceneInEpisode 单源——
 * episodeId 直挂 / presentationSpans M:N 都算）。去重 + 排序（确定性，测试可断言）；全空 → undefined
 * （二态字段纪律：空集不传字段，mirror handler 侧省略语义）。
 */
function collectPlannedAssetRefs(sceneGraph: unknown, episodeId: string): string[] | undefined {
  const graph = sceneGraph as SceneGraph | undefined;
  if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes)) return undefined;
  const refs = new Set<string>();
  for (const node of graph.nodes) {
    if (!node || typeof node !== 'object') continue;
    if (!isSceneInEpisode(node as SceneGraph['nodes'][number], episodeId)) continue;
    const assetRefs = (node as { assetRefs?: unknown }).assetRefs;
    if (!Array.isArray(assetRefs)) continue; // optional 字段缺省（旧项目未填）→ 该场无计划 refs
    for (const ref of assetRefs) {
      if (typeof ref === 'string' && ref.length > 0) refs.add(ref);
    }
  }
  if (refs.size === 0) return undefined;
  return [...refs].sort();
}

/** tool 结果 metadata 的最小 shape 预检（graceful 解析，mirror chapter-summary-node asMetadata）。 */
function asMetadata(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v as Record<string, unknown>;
}

/** 跳过/降级形态统一产物（mirror chapter-summary-node reason 记录模式）。 */
function skippedResult(
  run: RunSnapshot,
  episodeId: string | null,
  reason: NonNullable<MentionLedgerArtifact['reason']>,
  summary: string,
): NodeResult {
  return {
    stateKey: MENTION_SIGNALS_NODE_KEY,
    artifact: {
      runId: run.runId,
      episodeId,
      ok: false,
      reason,
      signals: [],
      summary,
    } satisfies MentionLedgerArtifact,
  };
}

/**
 * 构造 mention-ledger 节点（纯代码，无 LLM generate）。
 *
 * run 流程：解析 episodeId → 读申报（三态）→ 投影 draftText + plannedAssetRefs → 调
 * record_episode_mentions builtin → handler metadata（rowCount/signals/synopsis/degradedReasons）落
 * mention_signals artifact。永不返 error artifact（记账是增强非门禁，任何输入缺失都降级跳过，链不破）。
 */
export function createMentionLedgerNode(): AgentNode {
  return {
    contract: MENTION_LEDGER_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      // ── 1. episodeId（本章 episode，mirror chapter-summary / storytime-drift）──
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      if (!episodeId) {
        logger.warn(
          { projectPath: run.projectPath },
          'mention-ledger-node: episodeId missing → skip mention ledger (no episode association)',
        );
        return skippedResult(run, null, 'no_episodeId', 'skip: no episodeId');
      }

      // ── 2. 工具可用性（测试环境 registry 空 → 跳过，mirror chapter-summary）──
      const tool = registry.get('record_episode_mentions');
      if (!tool) {
        logger.warn(
          { episodeId },
          'mention-ledger-node: record_episode_mentions tool not registered → skip ledger (chain continues)',
        );
        return skippedResult(run, episodeId, 'tool_not_registered', 'skip: tool not registered');
      }

      // ── 3. 链内 artifact 投影（db 侧取不到的三件）──
      const declaration = readDeclaration(run);
      const draftText = chapterFinalSourceText(run.artifacts);
      const plannedAssetRefs = collectPlannedAssetRefs(run.artifacts['scene_graph'], episodeId);

      // ── 4. 调工具汇账（handler：db + project.yaml 取数 → 纯函数合并 → upsert + synopsis 回填）──
      try {
        const operation = currentNativeChapterOperation();
        if (!operation || operation.projectPath !== run.projectPath || draftText === undefined) {
          throw new Error('mention-accepted-native-input-required');
        }
        const result = await executeChainToolCall({
          tool,
          toolId: 'record_episode_mentions',
          params: {
            episodeId,
            ...(declaration !== undefined ? { declaration } : {}),
            draftText,
            ...(plannedAssetRefs !== undefined ? { plannedAssetRefs } : {}),
          },
          ctx: operation.derivativeToolContext(),
          grant: { workflowId: 'chapter-chain', stage: 'mention-ledger' },
        });
        const metaRecord = asMetadata((result as { metadata?: unknown } | undefined)?.metadata);
        if (metaRecord !== undefined && metaRecord.ok === true) {
          const signals = Array.isArray(metaRecord.signals)
            ? (metaRecord.signals as MentionSignal[])
            : [];
          const degradedReasons = Array.isArray(metaRecord.degradedReasons)
            ? (metaRecord.degradedReasons as string[])
            : [];
          const synopsis = metaRecord.synopsis;

          let promotionCandidates: CharacterPromotionCandidate[] = [];
          let promotionRecommendations: PromotionRecommendation[] = [];
          if (
            Array.isArray(run.artifacts['asset_cards']) &&
            run.artifacts['asset_cards'].length > 0
          ) {
            let mentionRows: readonly Record<string, unknown>[] | undefined = Array.isArray(
              metaRecord.rows,
            )
              ? (metaRecord.rows as Record<string, unknown>[])
              : Array.isArray(run.artifacts['mention_ledger_rows'])
                ? (run.artifacts['mention_ledger_rows'] as Record<string, unknown>[])
                : undefined;
            const queryMentionsTool = registry.get('query_mentions');
            if (!mentionRows && queryMentionsTool) {
              try {
                const qRes = await executeChainToolCall({
                  tool: queryMentionsTool,
                  toolId: 'query_mentions',
                  params: { view: 'ledger' },
                  ctx: operation.readToolContext(),
                  grant: { workflowId: 'chapter-chain', stage: 'mention-ledger' },
                });
                const qMeta = asMetadata((qRes as { metadata?: unknown } | undefined)?.metadata);
                if (qMeta?.ok === true && Array.isArray(qMeta.rows)) {
                  mentionRows = qMeta.rows as Record<string, unknown>[];
                }
              } catch {
                // 增强信号，查询失败静默回退单章统计，绝不阻断链
              }
            }
            const v2StateRecord = artifactAsRecord(run, 'world_sim_v2_state');
            const undercurrentEdgesRaw = Array.isArray(run.artifacts['world_sim_edges'])
              ? (run.artifacts['world_sim_edges'] as CharacterGraphCausalEdgeLike[])
              : Array.isArray(v2StateRecord?.edges)
                ? (v2StateRecord.edges as CharacterGraphCausalEdgeLike[])
                : undefined;
            const characterGraphEdgesRaw = Array.isArray(run.artifacts['character_graph_edges'])
              ? (run.artifacts['character_graph_edges'] as CharacterGraphCausalEdgeLike[])
              : undefined;
            const promotionInput: ComputeCharacterPromotionInput = {
              assetCards: run.artifacts['asset_cards'],
              growthCurve: run.artifacts['growth_curve'],
              mentionRows,
              currentEpisodeId: episodeId,
              draftText,
              plannedAssetRefs,
              declaration,
              ...(run.artifacts['relationship_graph'] !== undefined
                ? { relationshipGraph: run.artifacts['relationship_graph'] }
                : {}),
              ...(characterGraphEdgesRaw ? { characterGraphEdges: characterGraphEdgesRaw } : {}),
              ...(undercurrentEdgesRaw ? { undercurrentEdges: undercurrentEdgesRaw } : {}),
            };
            promotionCandidates = computeCharacterPromotionCandidates(promotionInput);
            promotionRecommendations = computePromotionRecommendations(promotionInput);
          }

          return {
            stateKey: MENTION_SIGNALS_NODE_KEY,
            artifact: {
              runId: run.runId,
              episodeId,
              ok: true,
              rowCount: typeof metaRecord.rowCount === 'number' ? metaRecord.rowCount : 0,
              signals,
              ...(promotionCandidates.length > 0 ? { promotionCandidates } : {}),
              ...(promotionRecommendations.length > 0 ? { promotionRecommendations } : {}),
              ...(synopsis === 'applied' ||
              synopsis === 'no_declaration' ||
              synopsis === 'no_summary_row'
                ? { synopsis }
                : {}),
              ...(degradedReasons.length > 0 ? { degradedReasons } : {}),
              summary: `recorded ${episodeId}: ${typeof metaRecord.rowCount === 'number' ? metaRecord.rowCount : 0} row(s)`,
            } satisfies MentionLedgerArtifact,
          };
        }
        // ok:false / metadata 缺 → warn + 降级记录（不破链，mirror chapter-summary handler_ok:false 模式）。
        const reason =
          metaRecord !== undefined && typeof metaRecord.reason === 'string'
            ? metaRecord.reason
            : 'unknown';
        logger.warn(
          { episodeId, reason },
          `mention-ledger-node: record returned ok=false (${reason}) → degraded (chain continues)`,
        );
        return skippedResult(run, episodeId, 'handler_rejected', `degraded: ${reason}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { episodeId, err: msg },
          'mention-ledger-node: record_episode_mentions failed → degraded (chain continues)',
        );
        return skippedResult(run, episodeId, 'execute_failed', `degraded: ${msg}`);
      }
    },
  };
}
