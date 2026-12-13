import { z } from 'zod';
import {
  auditGoldenOpeningNamedCast,
  collectAllStoryUnits,
  episodeOutlinesSchema,
  resolveGenrePlotRulerPreset,
  type EmotionCurve,
  type EpisodeOutlineForCompleteness,
  type GoldenOpeningCastAuditResult,
  type GoldenOpeningCharacterCardInput,
  type GoldenOpeningNamedCastMember,
  type InfoReleaseMap,
  type OutlineStoryUnitContainer,
  type PlotRulerProfile,
  type PromiseRegistry,
  type SceneGraph,
  type SceneNode,
  type SceneWeightSignal,
} from '@closure/shared-contracts';
import { resolveSceneEpisodeCandidates } from './batch-planning';
export { encodeBatchSignalsColumnarSnapshot } from '../runtime/columnarKvPromptEncoder';

/** episode_outlines 完整条目（丰富度计数需 summary/beats 等全字段——ResolvableEpisode 只有 id/index）。 */
type EpisodeSignalOutline = z.infer<typeof episodeOutlinesSchema>[number];

// Story 3.5 SceneWeightSignal L1 assembly (pure structural facts, zero semantic scoring).

/** 信号汇编数据源（caller 从 project.yaml / world-state 查询聚齐）。 */
export interface BatchSignalSources {
  sceneGraph: SceneGraph;
  episodeOutlines?: readonly EpisodeSignalOutline[];
  promiseRegistry?: PromiseRegistry;
  emotionCurve?: EmotionCurve;
  infoReleaseMap?: InfoReleaseMap;
  /**
   * 有 world-state 历史的 subject → patch 计数（fetchWorldPatchesViaTool 聚合，纯 id 匹配底料）。
   * 缺（工具未注册 / 无数据）→ 全场 worldStateSubjects=[]（graceful，不造假）。
   */
  worldStatePatchCounts?: ReadonlyMap<string, number>;
}

/** typed 锚点角色（mirror batch-planning ANCHOR_ROLES——本地 Set，避免跨模块私有导出耦合）。 */
const ANCHOR_ROLES = new Set(['core-anchor', 'secondary-anchor', 'fork-point']);

/** 前向边类型（CAUSAL + SUSPENSE，mirror scene-graph-analytics FORWARD_EDGE_TYPES）。 */
const FORWARD_EDGE_TYPES = new Set(['CAUSAL', 'SUSPENSE']);

/** 大纲丰富度阈值（机械完整度计数，design §3.1「本场 beat/细节字段完整度」的 bucketing）。 */
const RICH_EPISODE_SIGNAL_MIN = 5;
const RICH_SCENE_DETAIL_MIN = 2;

/**
 * 解析本场 episodeId（供丰富度 / Promise 逾期用），CR-016 统一优先级：
 * - 调 batch-planning.resolveSceneEpisodeCandidates（interface-contracts helper 复用先于重造）。
 * - 取候选按 episode.index 升序后的首个（min index——最早承载 episode，与 groupScenesByChapter 一致）。
 */
function resolveSceneEpisode(
  node: SceneNode,
  outlineById: Map<string, EpisodeSignalOutline>,
): string | undefined {
  const candidates = resolveSceneEpisodeCandidates(node);
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const sorted = [...candidates].sort((a, b) => {
    const ai =
      typeof outlineById.get(a)?.index === 'number'
        ? outlineById.get(a)!.index
        : Number.MAX_SAFE_INTEGER;
    const bi =
      typeof outlineById.get(b)?.index === 'number'
        ? outlineById.get(b)!.index
        : Number.MAX_SAFE_INTEGER;
    return (ai as number) - (bi as number);
  });
  return sorted[0];
}

/**
 * 汇编每场权重信号卡（纯函数）。
 *
 * @param sources   数据源（sceneIds 外的字段全 optional——缺失 → 对应信号缺省 / outlineRichness 降级）。
 * @param sceneIds  有序场列表（batch plan 产物）。
 * @param chapterMap 场→章映射（chapterId 信号；无映射场 chapterId 缺省）。
 */
export function assembleSceneWeightSignals(
  sources: BatchSignalSources,
  sceneIds: readonly string[],
  chapterMap?: Readonly<Record<string, string>>,
): SceneWeightSignal[] {
  const {
    sceneGraph,
    episodeOutlines,
    promiseRegistry,
    emotionCurve,
    infoReleaseMap,
    worldStatePatchCounts,
  } = sources;
  const nodeById = new Map(sceneGraph.nodes.map((n) => [n.id, n]));

  // 每 episode 的 outline 信号计数（rich 判定底料；per-episode 算一次复用）。
  const episodeSignalCount = new Map<string, number>();
  for (const ep of episodeOutlines ?? []) {
    let count = 0;
    if (ep.summary && ep.summary.trim().length > 0) count++;
    if (ep.purpose && ep.purpose.trim().length > 0) count++;
    if (ep.core_event && ep.core_event.trim().length > 0) count++;
    if (ep.hook && ep.hook.trim().length > 0) count++;
    if (ep.emotional_beats.length > 0) count++;
    if (ep.pacing_beats.length > 0) count++;
    if (ep.foreshadowing.length > 0) count++;
    if (ep.payoffs.length > 0) count++;
    if (ep.character_progressions.length > 0) count++;
    episodeSignalCount.set(ep.id, count);
  }
  const outlineById = new Map((episodeOutlines ?? []).map((e) => [e.id, e]));

  // promise 标题索引（beats 展开用）。
  const promiseTitleById = new Map((promiseRegistry?.promises ?? []).map((p) => [p.id, p.title]));
  const openPromises = (promiseRegistry?.promises ?? []).filter((p) => p.status === 'open');

  // 前向边计数（in + out）预聚合。
  const causalEdgeCount = new Map<string, number>();
  for (const id of sceneIds) causalEdgeCount.set(id, 0);
  for (const edge of sceneGraph.edges) {
    if (!FORWARD_EDGE_TYPES.has(edge.type)) continue;
    if (causalEdgeCount.has(edge.from))
      causalEdgeCount.set(edge.from, (causalEdgeCount.get(edge.from) ?? 0) + 1);
    if (causalEdgeCount.has(edge.to))
      causalEdgeCount.set(edge.to, (causalEdgeCount.get(edge.to) ?? 0) + 1);
  }

  const signals: SceneWeightSignal[] = [];
  for (const sceneId of sceneIds) {
    const node = nodeById.get(sceneId);
    if (!node) continue; // 防御（plan 已校验存在性）

    // ── 结构信号 ──
    // anchorType：typed 锚点是结构事实（role enum 非 normal）。
    const anchorType = ANCHOR_ROLES.has(node.role)
      ? (node.role as 'core-anchor' | 'secondary-anchor' | 'fork-point')
      : undefined;

    const sceneEpisodeId = resolveSceneEpisode(node, outlineById);

    // ── Promise 节拍（beats sceneRef 机械匹配 + open Promise deadlineEpisodeId 逾期匹配）──
    const promiseBeats = (promiseRegistry?.beats ?? [])
      .filter((b) => b.sceneRef === sceneId)
      .map((b) => ({
        promiseId: b.promiseId,
        kind: b.kind,
        ...(promiseTitleById.get(b.promiseId)
          ? { promiseTitle: promiseTitleById.get(b.promiseId)! }
          : {}),
      }));
    const sceneEpisodeIndex = sceneEpisodeId ? outlineById.get(sceneEpisodeId)?.index : undefined;
    const promiseDueTitles = sceneEpisodeId
      ? openPromises
          .filter((p) => {
            if (!p.deadlineEpisodeId) return false;
            const deadlineIdx = outlineById.get(p.deadlineEpisodeId)?.index;
            // 类型卫生：deadlineEpisodeId 未必在 episodeOutlines 中（旧项目可只挂 epId 缺 outline）→ 全等匹配兜底。
            if (typeof deadlineIdx !== 'number' || typeof sceneEpisodeIndex !== 'number') {
              return p.deadlineEpisodeId === sceneEpisodeId;
            }
            return deadlineIdx <= sceneEpisodeIndex;
          })
          .map((p) => p.title)
      : [];

    // ── 情绪峰（emotion_curve point 投影：语义词 + 可选 VAD + per-character 目标）──
    const emotionPoint = emotionCurve?.points.find((p) => p.refId === sceneId);
    const emotion = emotionPoint
      ? {
          ...(emotionPoint.sceneMood ? { sceneMood: emotionPoint.sceneMood } : {}),
          ...(emotionPoint.sceneVad !== undefined && emotionPoint.sceneVad !== null
            ? { sceneVad: emotionPoint.sceneVad }
            : {}),
          characters: emotionPoint.characters.map((c) => ({
            characterId: c.characterId,
            emotion: c.emotion,
            ...(c.emotionEnd ? { emotionEnd: c.emotionEnd } : {}),
          })),
        }
      : undefined;

    // ── 信息释放点（entry 计数 + directive 模式列举 + reveal/withhold 计数）──
    const releaseEntries = (infoReleaseMap?.entries ?? []).filter((e) => e.sceneRef === sceneId);
    const infoRelease =
      releaseEntries.length > 0
        ? {
            entryCount: releaseEntries.length,
            modes: [
              ...new Set(
                releaseEntries.flatMap((e) =>
                  typeof e.directive?.mode === 'string' ? [e.directive.mode as string] : [],
                ),
              ),
            ],
            revealCount: releaseEntries.reduce((sum, e) => sum + (e.reveal?.length ?? 0), 0),
            withholdCount: releaseEntries.reduce((sum, e) => sum + (e.withhold?.length ?? 0), 0),
          }
        : undefined;

    // ── world-state 在场主体（assetRefs ∩ 有 patch 历史的 subject，纯 id 匹配）──
    const worldStateSubjects = (node.assetRefs ?? [])
      .filter((assetId) => (worldStatePatchCounts?.get(assetId) ?? 0) > 0)
      .map((assetId) => ({ subjectId: assetId, patchCount: worldStatePatchCounts!.get(assetId)! }));

    // ── 大纲丰富度（episode 字段信号数 + 场细节字段数 → 三档机械计数）──
    const sceneDetailCount =
      (node.storyTimeLabel && node.storyTimeLabel.length > 0 ? 1 : 0) +
      (node.outcomeType && node.outcomeType.length > 0 ? 1 : 0) +
      (node.pacingRole && node.pacingRole.length > 0 ? 1 : 0) +
      ((node.assetRefs ?? []).length > 0 ? 1 : 0);
    const episodeCount = sceneEpisodeId ? episodeSignalCount.get(sceneEpisodeId) : undefined;
    const hasOutline = sceneEpisodeId !== undefined && outlineById.has(sceneEpisodeId);
    const outlineRichness: SceneWeightSignal['outlineRichness'] = !hasOutline
      ? 'none'
      : (episodeCount ?? 0) >= RICH_EPISODE_SIGNAL_MIN && sceneDetailCount >= RICH_SCENE_DETAIL_MIN
        ? 'rich'
        : 'sparse';

    signals.push({
      sceneId,
      ...(chapterMap?.[sceneId] ? { chapterId: chapterMap[sceneId] } : {}),
      storyTime: node.storyTime,
      ...(node.storyTimeLabel ? { storyTimeLabel: node.storyTimeLabel } : {}),
      role: node.role,
      ...(anchorType ? { anchorType } : {}),
      lineTags: node.lineTags,
      ...(node.outcomeType ? { outcomeType: node.outcomeType } : {}),
      ...(node.pacingRole ? { pacingRole: node.pacingRole } : {}),
      causalEdgeCount: causalEdgeCount.get(sceneId) ?? 0,
      promiseBeats,
      promiseDueTitles,
      ...(emotion ? { emotion } : {}),
      ...(infoRelease ? { infoRelease } : {}),
      worldStateSubjects,
      outlineRichness,
    });
  }
  return signals;
}

/** GenreContract 承诺抽取（项目级，供 leader 对照「同信号在这个题材里算多重」——R3 题材感知）。 */
export function extractGenreCommitments(
  creativeBrief: { commitments?: Array<{ type: string; content: string }> } | undefined,
): Array<{ type: string; content: string }> {
  return (creativeBrief?.commitments ?? []).filter(
    (c) =>
      c &&
      typeof c.type === 'string' &&
      c.type.length > 0 &&
      typeof c.content === 'string' &&
      c.content.length > 0,
  );
}

export const DEFAULT_GOLDEN_OPENING_CAST_BUDGET = 5;

export interface GoldenOpeningCastScanInput {
  episodeOutlines?: readonly EpisodeOutlineForCompleteness[];
  outlineV2?: OutlineStoryUnitContainer | null;
  sceneGraph?: SceneGraph;
  assetCards?: readonly GoldenOpeningCharacterCardInput[];
  explicitCharacterIds?: readonly string[];
  creativeBrief?: {
    plot_ruler_profile?: PlotRulerProfile | null;
    genre_tags?: readonly string[];
    genre?: string;
  } | null;
  /** 具名人物预算上限（未传时优先读 plot_ruler_profile.goldenOpeningMaxNamedChars，否则默认 5）。 */
  maxNamedCharacters?: number;
  /** 开篇窗口章数（默认 3，兼容 0-based 与 1-based 章序）。 */
  openingChapterCount?: number;
}

export interface GoldenOpeningCastSignal {
  /** 超预算时发射 `'golden_opening_cast_overload'`；未超预算时 undefined。 */
  signalCode?: 'golden_opening_cast_overload';
  /** 严守非阻断建议语义：仅提示减负与可降格清单，绝不硬拦作者创作。 */
  blocking: false;
  overloaded: boolean;
  namedCount: number;
  maxAllowed: number;
  excessCount: number;
  openingEpisodeIds: string[];
  namedCharacters: GoldenOpeningNamedCastMember[];
  excludedExtras: GoldenOpeningCastAuditResult['excludedExtras'];
  /** 优先可降格为无名群演 / 职称代称的背景众候选清单。 */
  demoteCandidates: GoldenOpeningNamedCastMember[];
  summary: string;
  advisoryMessage?: string;
}

function resolveGoldenOpeningBudgetLimit(input: GoldenOpeningCastScanInput): number {
  if (
    typeof input.maxNamedCharacters === 'number' &&
    Number.isFinite(input.maxNamedCharacters) &&
    input.maxNamedCharacters >= 1
  ) {
    return Math.floor(input.maxNamedCharacters);
  }
  const profileLimit = input.creativeBrief?.plot_ruler_profile?.goldenOpeningMaxNamedChars;
  if (typeof profileLimit === 'number' && Number.isFinite(profileLimit) && profileLimit >= 1) {
    return Math.floor(profileLimit);
  }
  if (input.creativeBrief) {
    const keys = [
      ...(Array.isArray(input.creativeBrief.genre_tags) ? input.creativeBrief.genre_tags : []),
      ...(typeof input.creativeBrief.genre === 'string' && input.creativeBrief.genre.trim()
        ? [input.creativeBrief.genre.trim()]
        : []),
    ];
    const presetLimit =
      keys.length > 0 ? resolveGenrePlotRulerPreset(keys)?.goldenOpeningMaxNamedChars : undefined;
    if (typeof presetLimit === 'number' && Number.isFinite(presetLimit) && presetLimit >= 1) {
      return Math.floor(presetLimit);
    }
  }
  return DEFAULT_GOLDEN_OPENING_CAST_BUDGET;
}

/**
 * 扫描黄金前三章去重出场具名人物预算（单源委托 `@closure/shared-contracts` `auditGoldenOpeningNamedCast`）：
 * - 自动排除 Tier C 与无名龙套/群演标记；
 * - 统一采集 `episode.character_progressions`、`scene.assetRefs/pov`、`story_units.functional_cast` 与显式角色列表；
 * - 超出预算（默认 5）发射 `golden_opening_cast_overload` 非阻断建议与可降格背景众清单。
 */
export function scanGoldenOpeningCastBudget(
  input: GoldenOpeningCastScanInput,
): GoldenOpeningCastSignal {
  const maxNamedCharacters = resolveGoldenOpeningBudgetLimit(input);
  const storyUnits = input.outlineV2 ? collectAllStoryUnits(input.outlineV2) : undefined;
  const audit = auditGoldenOpeningNamedCast({
    episodes: input.episodeOutlines,
    sceneGraph: input.sceneGraph,
    storyUnits,
    assetCards: input.assetCards,
    explicitCharacterIds: input.explicitCharacterIds,
    maxNamedCharacters,
    openingChapterCount: input.openingChapterCount,
  });

  const demoteListText =
    audit.demoteCandidates.length > 0
      ? audit.demoteCandidates
          .map((c) => `${c.name}${c.demoteReason ? `（${c.demoteReason}）` : ''}`)
          .join('；')
      : '可考虑将单章过渡角色延后至第 4 章后具名，或改为身份职称代称';

  return {
    ...(audit.signalCode ? { signalCode: audit.signalCode } : {}),
    blocking: false,
    overloaded: audit.overloaded,
    namedCount: audit.namedCount,
    maxAllowed: audit.maxAllowed,
    excessCount: audit.excessCount,
    openingEpisodeIds: audit.openingEpisodeIds,
    namedCharacters: audit.namedCharacters,
    excludedExtras: audit.excludedExtras,
    demoteCandidates: audit.demoteCandidates,
    summary: audit.summary,
    ...(audit.overloaded
      ? {
          advisoryMessage: `[非阻断建议] 黄金前三章去重具名人物 ${audit.namedCount}/${audit.maxAllowed} 人（超预算 ${audit.excessCount} 人）。优先可降格背景众清单：${demoteListText}`,
        }
      : {}),
  };
}

export type ChapterConsultationMode = 'auto' | 'force_on' | 'off';
export type ChapterImportanceLevel = 'normal' | 'high' | 'critical';

export interface ChapterImportanceInput {
  episodeId: string;
  chapterId?: string;
  episodeOutlines?: ReadonlyArray<{
    id: string;
    index: number;
    phase_ref?: string;
    unit_ref?: string;
    payoffs?: readonly unknown[];
    character_progressions?: ReadonlyArray<{ characterId?: string }>;
  }>;
  outlineV2?: {
    phases?: ReadonlyArray<{
      id?: string;
      story_units?: ReadonlyArray<unknown> | null;
    }>;
    story_units?: ReadonlyArray<unknown> | null;
  } | null;
  sceneGraph?: SceneGraph;
  assetCards?: readonly GoldenOpeningCharacterCardInput[];
  creativeBrief?: {
    plot_ruler_profile?: PlotRulerProfile | null;
    genre_tags?: readonly string[];
    genre?: string;
  } | null;
  maxGoldenOpeningNamedChars?: number;
  promiseRegistry?: PromiseRegistry;
  infoReleaseMap?: InfoReleaseMap;
  consultationMode?: ChapterConsultationMode;
}

export interface ChapterImportanceAssessment {
  level: ChapterImportanceLevel;
  score: number;
  reasons: string[];
  mode: ChapterConsultationMode;
  autoTriggered: boolean;
  /** 黄金前三章可选附带的具名人物预算非阻断扫描结果（超预算发射 `golden_opening_cast_overload`）。 */
  goldenOpeningCast?: GoldenOpeningCastSignal;
}

const HIGH_IMPORTANCE_ANCHORS = new Set(['core-anchor', 'fork-point']);

function isMainlinePromiseRecord(promise: Record<string, unknown> | undefined): boolean {
  if (!promise) return false;
  const kind = typeof promise.kind === 'string' ? promise.kind.toLowerCase() : '';
  const tier = typeof promise.tier === 'string' ? promise.tier.toLowerCase() : '';
  const scope = typeof promise.scope === 'string' ? promise.scope.toLowerCase() : '';
  return (
    kind === 'mainline' ||
    kind === 'main' ||
    tier === 'mainline' ||
    tier === 'core' ||
    scope === 'mainline' ||
    scope === 'book' ||
    promise.isMainline === true
  );
}

/**
 * 0 成本纯代码判定本章是否属于重要/高难章（normal / high / critical），用于写前与写后自动触发静默会诊。
 * 综合：① 黄金前三章 ② 卷首/卷末/高潮 ③ 大转折 core-anchor/fork-point ④ 主线伏笔 payoff
 * ⑤ 4+ 人高信息差修罗场 ⑥ UI 覆盖开关（auto | force_on | off）。
 */
export function assessChapterImportance(
  input: ChapterImportanceInput,
): ChapterImportanceAssessment {
  const mode: ChapterConsultationMode = input.consultationMode ?? 'auto';
  if (mode === 'off') {
    return {
      level: 'normal',
      score: 0,
      reasons: ['ui-override:off'],
      mode,
      autoTriggered: false,
    };
  }

  const reasons: string[] = [];
  let score = 0;

  const episodes = input.episodeOutlines ?? [];
  const targetEpisode = episodes.find((e) => e.id === input.episodeId);
  const episodeIndex = targetEpisode?.index;

  let goldenOpeningCast: GoldenOpeningCastSignal | undefined;
  const isGoldenOpeningChapter =
    typeof episodeIndex === 'number' && episodeIndex >= 0 && episodeIndex <= 2;
  if (isGoldenOpeningChapter) {
    score += 3;
    reasons.push(`golden-opening-first-3(index=${episodeIndex})`);

    const hasCastSources = Boolean(
      (input.assetCards && input.assetCards.length > 0) ||
        (input.sceneGraph && input.sceneGraph.nodes.length > 0) ||
        input.outlineV2 ||
        episodes.some(
          (ep) => Array.isArray(ep.character_progressions) && ep.character_progressions.length > 0,
        ),
    );
    if (hasCastSources) {
      const scan = scanGoldenOpeningCastBudget({
        episodeOutlines: episodes as readonly EpisodeOutlineForCompleteness[],
        outlineV2: input.outlineV2 as OutlineStoryUnitContainer | null | undefined,
        sceneGraph: input.sceneGraph,
        assetCards: input.assetCards,
        creativeBrief: input.creativeBrief,
        maxNamedCharacters: input.maxGoldenOpeningNamedChars,
      });
      if (scan.namedCount > 0 || scan.excludedExtras.length > 0) {
        goldenOpeningCast = scan;
        if (scan.overloaded) {
          reasons.push(`golden_opening_cast_overload(${scan.namedCount}/${scan.maxAllowed})`);
        }
      }
    }
  }

  // 2. 收集本章关联场节点
  const chapterScenes = (input.sceneGraph?.nodes ?? []).filter((node) =>
    resolveSceneEpisodeCandidates(node).includes(input.episodeId),
  );
  const chapterSceneIds = new Set(chapterScenes.map((s) => s.id));

  // 3. 卷首 / 卷末 / 高潮判定
  let volumeHit = false;
  if (targetEpisode?.phase_ref) {
    const phaseEpisodes = episodes
      .filter((e) => e.phase_ref === targetEpisode.phase_ref && typeof e.index === 'number')
      .sort((a, b) => a.index - b.index);
    if (phaseEpisodes.length >= 2) {
      if (phaseEpisodes[0]?.id === targetEpisode.id) {
        score += 2;
        reasons.push(`volume-opener(${targetEpisode.phase_ref})`);
        volumeHit = true;
      } else if (phaseEpisodes[phaseEpisodes.length - 1]?.id === targetEpisode.id) {
        score += 2;
        reasons.push(`volume-climax(${targetEpisode.phase_ref})`);
        volumeHit = true;
      }
    }
  }
  if (!volumeHit && chapterScenes.some((s) => s.pacingRole === '高潮')) {
    score += 2;
    reasons.push('chapter-climax-scene');
  }

  // 4. 大转折 core-anchor / fork-point（单点即可入 high）
  const majorAnchors = chapterScenes.filter((s) => HIGH_IMPORTANCE_ANCHORS.has(s.role));
  if (majorAnchors.length > 0) {
    score += 3;
    reasons.push(`turning-point(${majorAnchors.map((s) => `${s.id}:${s.role}`).join(',')})`);
  } else if (chapterScenes.some((s) => s.role === 'secondary-anchor')) {
    score += 1;
    reasons.push('secondary-anchor');
  }

  // 5. 主线伏笔 payoff 兑现（WS-2 P0：统一合并消费 beats 与 UI 伏笔台 arrangements，按 (promiseId, episodeId/sceneRef) 去重）
  const promisesById = new Map(
    (input.promiseRegistry?.promises ?? []).map((p) => [
      p.id,
      p as unknown as Record<string, unknown>,
    ]),
  );
  const payoffEntries: Array<{ promiseId: string; dedupeKey: string }> = [];
  const payoffDedupe = new Set<string>();
  for (const b of input.promiseRegistry?.beats ?? []) {
    if (b.kind !== 'payoff') continue;
    const matchesChapter = chapterSceneIds.has(b.sceneRef) || b.episodeId === input.episodeId;
    if (!matchesChapter) continue;
    const key = `${b.promiseId}::${b.sceneRef || b.episodeId || input.episodeId}`;
    if (payoffDedupe.has(key)) continue;
    payoffDedupe.add(key);
    payoffEntries.push({ promiseId: b.promiseId, dedupeKey: key });
  }
  for (const arr of input.promiseRegistry?.arrangements ?? []) {
    if (arr.kind !== 'payoff') continue;
    const matchesChapter =
      arr.episodeId === input.episodeId ||
      (typeof arr.sceneRef === 'string' &&
        arr.sceneRef.length > 0 &&
        chapterSceneIds.has(arr.sceneRef));
    if (!matchesChapter) continue;
    const owner = promisesById.get(arr.promiseId);
    if (owner && (owner.status === 'abandoned' || owner.paused === true)) continue;
    if (owner && owner.status === 'fulfilled' && owner.statusOrigin === 'author') continue;
    const key = `${arr.promiseId}::${arr.sceneRef || arr.episodeId}`;
    if (payoffDedupe.has(key)) continue;
    payoffDedupe.add(key);
    payoffEntries.push({ promiseId: arr.promiseId, dedupeKey: key });
  }
  const hasMainlinePayoffBeat = payoffEntries.some((entry) =>
    isMainlinePromiseRecord(promisesById.get(entry.promiseId)),
  );
  const hasEpisodePayoffs =
    Array.isArray(targetEpisode?.payoffs) && targetEpisode.payoffs.length > 0;
  if (hasMainlinePayoffBeat) {
    score += 3;
    reasons.push('mainline-promise-payoff');
  } else if (payoffEntries.length > 0 || hasEpisodePayoffs) {
    score += 2;
    reasons.push('promise-payoff');
  }

  // 6. 4+ 人高信息差修罗场（单场涉 ≥4 角色/实体且含信息隐瞒/戏剧反讽/错位释放）
  const releaseEntries = input.infoReleaseMap?.entries ?? [];
  const hasFourPlusInfoAsymmetry = chapterScenes.some((scene) => {
    const sceneEntries = releaseEntries.filter((e) => e.sceneRef === scene.id);
    if (sceneEntries.length === 0) return false;
    const participantIds = new Set<string>(scene.assetRefs ?? []);
    let hasAsymmetrySignal = false;
    for (const entry of sceneEntries) {
      if ((entry.withhold?.length ?? 0) > 0) hasAsymmetrySignal = true;
      const rawEntry = entry as unknown as Record<string, unknown>;
      if (
        (Array.isArray(rawEntry.dramaticIrony) && rawEntry.dramaticIrony.length > 0) ||
        (typeof rawEntry.dramaticIrony === 'string' && rawEntry.dramaticIrony.trim().length > 0)
      ) {
        hasAsymmetrySignal = true;
      }
      if ((entry.reveal?.length ?? 0) > 0 && (entry.withhold?.length ?? 0) > 0) {
        hasAsymmetrySignal = true;
      }
      if (typeof entry.directive?.mode === 'string' && entry.directive.mode.length > 0) {
        hasAsymmetrySignal = true;
      }
      if (Array.isArray(rawEntry.targetCharacters)) {
        for (const c of rawEntry.targetCharacters) {
          if (typeof c === 'string' && c.length > 0) participantIds.add(c);
        }
      }
      if (typeof rawEntry.holderCharacterId === 'string' && rawEntry.holderCharacterId.length > 0) {
        participantIds.add(rawEntry.holderCharacterId);
      }
    }
    return participantIds.size >= 4 && hasAsymmetrySignal;
  });
  if (hasFourPlusInfoAsymmetry) {
    score += 3;
    reasons.push('four-plus-character-info-asymmetry');
  }

  if (mode === 'force_on') {
    reasons.unshift('ui-override:force_on');
    const level: ChapterImportanceLevel = score >= 5 ? 'critical' : 'high';
    return {
      level,
      score: Math.max(score, 3),
      reasons,
      mode,
      autoTriggered: true,
      ...(goldenOpeningCast ? { goldenOpeningCast } : {}),
    };
  }

  const level: ChapterImportanceLevel = score >= 5 ? 'critical' : score >= 3 ? 'high' : 'normal';
  return {
    level,
    score,
    reasons,
    mode,
    autoTriggered: level === 'high' || level === 'critical',
    ...(goldenOpeningCast ? { goldenOpeningCast } : {}),
  };
}
