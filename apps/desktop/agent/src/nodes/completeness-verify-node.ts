import { randomUUID } from 'node:crypto';
import {
  buildAppearanceGapStats,
  nativeReadContextSchema,
  resolveChapterIdForEpisode,
  type NativeReadContext,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import { chapterReviewContext } from '@closure/shared-contracts';
import { collectChapterSceneIds, filterPromiseRegistryForChapter } from './brief-compiler-node';
import { currentNativeChapterOperation } from './native-chapter-operation';
import {
  COMPLETENESS_VERIFY_CONTRACT,
  COMPLETENESS_VERIFY_RESULT_KEY,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  analyzeFiveFamilyPlotLines,
  collectAllStoryUnits,
  completenessVerifyResultSchema,
  computeCompletenessCandidates,
  resolveEpisodeUnitRef,
  type EmotionCurve,
  type EmotionVerifyResult,
  type EpisodeOutlineForCompleteness,
  type FiveFamilyEpisodeLike,
  type FiveFamilyPlotLineAnalysis,
  type GoldenOpeningCharacterCardInput,
  type OutlineStoryUnitContainer,
  type PlotRulerBand,
  type PromiseRegistry,
  type ProjectThemeInput,
  type SceneGraph,
  type StoryUnitForCompleteness,
  type StoryUnitTelemetryForMonotony,
  type StructureStrictness,
} from '@closure/shared-contracts';
import { isAbortError, MAX_ATTEMPTS, type LlmNodeDeps } from './llm-node';
import { runBoundedInChainReadonlyToolLoop } from './revision-optimizer-node';
import { formatCompactPromptKv } from '../utils/compactPromptKv';

export const COMPLETENESS_VERIFY_ALLOWED_TOOLS: readonly string[] = [...UNIFIED_RETRIEVAL_TOOL_IDS];
import { extractJson } from './extract-json';
import { artifactAsRecord, resolveEpisodeId, scalarOf } from './nodeArtifactHelpers';
import { resolveAnchorStoryTime } from './research-verifier';
import {
  fetchAppearanceGapStatsViaTools,
  fetchEpisodeStoryTimeWindowsViaTool,
  fetchMentionLedgerRowsViaTool,
} from './mention-query';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { logger } from '../logger';
import type { SessionMessage } from '../types';
import type { GenerationDelta } from '../provider/ipc-provider';
import type { AgentNode, NodeResult, RunSnapshot } from '../contracts/run';

// ── Story 4.4 R2：completeness-verify-node（design §1-§5 / ADR-3 / creative-vs-mechanical §4.4）──
//
// chapter-chain 内事后 **cross-arc 完整性 verify composite 节点**（L1 候选汇编 → L2 LLM 语义挣得裁判）。
// 挂 `route-agent` 后（design §2 挂点，CHAPTER_CHAIN_NODE_IDS chain 末段）——cross-arc verify 在 revision
// 闭环外（4.4 不改本章稿，verdict 发 Director 影响后章规划，非走 route→revision）。
//
// 🔑 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md「Cross-arc 完整性维」条）：
// - L1 step = 纯代码候选汇编（computeCompletenessCandidates）：5 类候选 + 机械事实（枚举/
//   resolvePromiseFulfillment 派生/覆盖率统计/5.3 flag 透传）。**永不直接判 missing/under-developed**
//   （假信心门红线：词库命中→极性加权→pass/fail 是假信心，feedback-l1-entity-extraction-false-confidence-gate）。
// - L2 step = LLM 语义挣得裁判：判「该挣得的有没有挣得 / 该兑现的有没有真兑现 / 该推进的有没有真推进」。
//   这是创作判断（类比 4.6 灰区裁决器「哪个更好」），机械测不出。
// - Story 8.7 S9（design §2.4 编译面）：L1 加**出场间隔计数**（appearanceGaps——buildAppearanceGapStats
//   shared 单源纯函数，弹药/工具统计视图同源）。纯计数不判意义：「N 章未露面」进 L1 输入，「该不该出场/
//   是否被遗忘」归 L2 语义层（mirror promise deadlinePassed 机械事实喂法）。
//
// 与 5.x / 6.5 正交（design §11 / AC5）：
// - 5.3 emotion-verify 数学指纹 + 5.4 Emotion.unlanded 场级落地 = 机械化层 / per-chapter 层；4.4 = cross-arc
//   语义挣得层（情绪弧挣得消费 5.3 flag + 跨弧 emotion_curve 做语义裁判，与 5.4 场级落地正交）。
// - 6.5 promise-landing per-chapter 节拍落地；4.4 cross-arc 兑现（Promise 生命周期是否兑现，非本章 beat 落地）。
// - 4.2 Reader-Audit 5 维全 per-chapter scope；4.4 只 cross-arc。
//
// composite 节点（非 createLlmNode 单体）：因 L1→L2 是节点内部两步数据流（L1 先算候选 → 喂 L2 prompt），
// mirror createReaderAuditNode（chapter-nodes.ts:314）composite 模式。
//
// 链段节点（非 CONTRACTS[] 子 agent）：mirror emotion-verify-node / promise-emergence-node 先例——链段节点经
// createChapterChainNodes 装配，不进 agentContracts.ts CONTRACTS[]（orchestration-pattern.md 子 agent / 链段节点
// 不进 CONTRACTS[] 约定）。requiredArtifactKeys=[]（design §2 graceful：累积数据源缺失不阻断链，L1 降级空候选
// + L2 跳过该类 + degraded=true 标注，mirror emotion-verify-node.ts:62）。
//
// 反馈通道（D2 mirror emotionVerifyFeedback）：completeness_verify_result artifact 经 write_chapter
// completenessFeedback var 透传 Director user 段作「本章规划参考」（suggestedFix 反哺，**非实写重规划**——
// Director 重规划段是 placeholder 归 7.3/8.1，4.4 不越界）。cross-chapter 持久化 defer 7.3/8.1（与 5.3 同命运）。
//
// expected_downstream_consumers:
// - Story 7.3/8.1：Director 重规划段读 completeness_verify_result.findings（suggestedFix 反哺下一轮 Director，
//   4.4 产 finding 不实写重规划）。
// - Epic 3/10：ledger 缺漏统计 → dashboard 可视化（滞后做）。

/**
 * composite 节点 deps（mirror LlmNodeDeps——4.4 不消费 tagChinese/compress，故用基础 LlmNodeDeps：
 * generate/modelRef/signal 透传 L2 step）。
 */
export type CompletenessVerifyNodeDeps = LlmNodeDeps;

/**
 * 轻量 emotion_curve 守卫（mirror emotion-verify-node.ts readEmotionCurve）。
 * assemble 总注入合法 EmotionCurve（safeParse 降级空 curve）；bypass 路径可能缺/坏 → undefined。
 *
 * CR-001：points 元素形态守卫——元素须全为 object（points=['foo'] / [42] 的 bypass 坏数据 → undefined）。
 */
function readEmotionCurve(raw: unknown): EmotionCurve | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as { points?: unknown };
  if (!Array.isArray(c.points)) return undefined;
  if (!c.points.every((p) => p !== null && typeof p === 'object')) return undefined;
  return raw as EmotionCurve;
}

/**
 * 轻量 promise_registry 形态守卫（mirror emotion-verify-node.ts isValidPromiseRegistry）。
 */
function isValidPromiseRegistry(v: unknown): v is PromiseRegistry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as { promises?: unknown; beats?: unknown };
  return Array.isArray(r.promises) && Array.isArray(r.beats);
}

/**
 * 轻量 project_theme 守卫（caller fetch 注入；bypass 路径可能缺 → undefined，L1 降级空候选）。
 *
 * CR-001：declaredThemes 元素类型守卫——须全为 string（[42, {}] 等坏数据 → undefined，L1 source-missing 降级）；
 * themeMappings 元素须全为 object。
 */
function readProjectTheme(raw: unknown): ProjectThemeInput | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const t = raw as { declaredThemes?: unknown; themeMappings?: unknown };
  const declaredThemes = t.declaredThemes;
  const themeMappings = t.themeMappings;
  const hasThemes = Array.isArray(declaredThemes);
  const hasMappings = Array.isArray(themeMappings);
  if (!hasThemes && !hasMappings) return undefined;
  if (hasThemes && !(declaredThemes as unknown[]).every((x) => typeof x === 'string'))
    return undefined;
  if (
    hasMappings &&
    !(themeMappings as unknown[]).every(
      (m) => m !== null && typeof m === 'object' && !Array.isArray(m),
    )
  ) {
    return undefined;
  }
  return raw as ProjectThemeInput;
}

/**
 * 已写章节派生结果（CR-005：reason 区分三路返空，让 renderWrittenChapters 区分「outlines 缺」vs
 * 「current 定位失败」消息）。
 */
interface WrittenEpisodeInfo {
  ids: string[];
  /** 返空原因（ids 非空时 undefined）：区分三种 graceful 返空路径，供 renderWrittenChapters 消息区分成因。 */
  reason?: 'no-outlines' | 'no-current' | 'no-current-index';
}

/**
 * 从 episode_outlines 派生已写章节 id 集合 + episode index map（per design §3 候选覆盖率统计 +
 * Promise deadline 已过判定用）。
 *
 * 纯代码机械（episode index 排序 + id 集合提取，非语义）。4.4 候选汇编用此集做「turning_point.linked_episode_ids
 * 覆盖已写章节」等统计；CR-002 起 `collectPromiseCandidates` 的 deadlinePassed 改用 indexByEpisodeId 做
 * 严格 `<` 比较（替代旧 writtenSet.has 集合法），同此派生。
 *
 * 🔑 已写章节判定 = episode.index <= currentEpisodeId's index（mirror 5.3 emotion-verify-node isDeadlinePassed
 * 的 index 排序哲学，emotion-verify-node.ts:120-134）。episode_outlines 是项目规划全集，**不可全量当「已写」**——
 * 否则未来 episode 的 Promise deadline 会误报 deadlinePassed=true（L2 信任 deadlinePassed 机械事实，会产假
 * Promise.missing-payoff finding）。currentEpisodeId 含（本章尚在写，场/转折点可能已触及）；index > current 的
 * 未来 episode 不计。
 *
 * graceful：currentEpisodeId 缺 / 不在 outlines / episode 缺 index → 返空集（coverage 降级 0 + deadline 不判
 * 过期，mirror 5.3 isDeadlinePassed graceful「无 index 排序 → 不造假设过」）。**8.2 升级点**（design §9）：
 * 替换为分弧/折叠快照 reader（节点入参形态不变）。
 *
 * @returns `{ ids, reason, indexById }`：ids 已写章节集；reason 三路返空区分（CR-005）；
 *          indexById id→index map（CR-002 collectPromiseCandidates 严格 index 比对用）。
 */
function deriveWrittenEpisodeIds(
  episodeOutlines: unknown,
  currentEpisodeId: string | undefined,
): WrittenEpisodeInfo & { indexById: Map<string, number> } {
  if (!Array.isArray(episodeOutlines))
    return { ids: [], reason: 'no-outlines', indexById: new Map() };
  // Build (id, index) pairs（episodeOutlineSchema：id + index 均 required）。
  const parsed: Array<{ id: string; index: number }> = [];
  for (const ep of episodeOutlines) {
    if (!ep || typeof ep !== 'object') continue;
    const e = ep as { id?: unknown; index?: unknown };
    if (typeof e.id !== 'string' || e.id.length === 0) continue;
    if (typeof e.index !== 'number' || !Number.isFinite(e.index)) continue;
    parsed.push({ id: e.id, index: e.index });
  }
  const indexById = new Map(parsed.map((p) => [p.id, p.index]));
  if (currentEpisodeId === undefined) return { ids: [], reason: 'no-current', indexById };
  const currentIdx = parsed.find((p) => p.id === currentEpisodeId)?.index;
  if (currentIdx === undefined) {
    return { ids: [], reason: 'no-current-index', indexById };
  }
  return { ids: parsed.filter((p) => p.index <= currentIdx).map((p) => p.id), indexById };
}

/**
 * 把 writtenEpisodeIds 渲染为 L2 prompt 的 writtenChapters 上下文段（统一对象数组形态，CR-005）。
 *
 * 纯代码格式化（非语义判断）。L2 据此 + draftText + candidates 判「该已写章节触及时是否真推进」（语义归 L2）。
 * mirror implement.md Step 3.2「writtenChapters 已写章节上下文摘要/索引」——附 title 让 L2 知道各 episode 是什么，
 * 非 only-id（裸 id 上下文不足 L2 判推进）。
 *
 * CR-005：统一返对象数组形态 `[{id, title?, note?}]`，去掉旧三异构（中文字符串/对象数组/裸 id 字符串数组）。
 * - ids 空时：返 `[{id:'（无数据）', note:'<reason 消息>'}]`（outlines 缺 vs current 定位失败消息区分）。
 * - outlines 条目缺 title/不全：fallback `ids.map(id => ({id}))` 补齐（非裸 id 字符串数组）。
 */
function renderWrittenChapters(episodeOutlines: unknown, info: WrittenEpisodeInfo): string {
  if (info.ids.length === 0) {
    const reasonMsg =
      info.reason === 'no-outlines'
        ? '无 episode_outlines 数据'
        : info.reason === 'no-current'
          ? '无 currentEpisodeId（无法定位本章）'
          : info.reason === 'no-current-index'
            ? 'currentEpisodeId 不在 episode_outlines 内'
            : '无已写章节';
    return formatCompactPromptKv([{ id: '（无数据）', note: `覆盖率统计降级：${reasonMsg}` }]);
  }
  const writtenSet = new Set(info.ids);
  const entries: Array<{ id: string; title?: string }> = [];
  if (Array.isArray(episodeOutlines)) {
    for (const ep of episodeOutlines) {
      if (!ep || typeof ep !== 'object') continue;
      const e = ep as { id?: unknown; title?: unknown };
      if (typeof e.id !== 'string' || !writtenSet.has(e.id)) continue;
      entries.push({
        id: e.id,
        ...(typeof e.title === 'string' && e.title.length > 0 ? { title: e.title } : {}),
      });
    }
  }
  if (entries.length === 0) return formatCompactPromptKv(info.ids.map((id) => ({ id })));
  return formatCompactPromptKv(entries);
}

/**
 * 构造 completeness-verify 节点（composite L1 候选汇编 → L2 LLM 语义挣得裁判，design §2-§5）。
 *
 * run 流程（mirror createReaderAuditNode chapter-nodes.ts:322-495）：
 *  1. 读累积 artifacts（growth_curve/scene_graph/emotion_curve/emotion_verify_result/promise_registry/project_theme/
 *     episode_outlines/draft.initial），全 graceful（artifactAsRecord + 守卫 + ?? '' 模式）。
 *  2. L1：`computeCompletenessCandidates(...)`（try/catch 降级空候选，mirror :336-349）。
 *  3. L2：loadAgentPrompt('completeness-verify-agent') + renderTemplate + generate + parse
 *     （completenessVerifyResultSchema）+ retry（MAX_ATTEMPTS）。
 *  4. fallback：parse 失败 → escalate artifact（mirror :478-493，AC6 永不假 pass——产 summary='parse 失败需人工'
 *     + findings=[] + degraded=true，Director 见空 findings + degraded 知失败，不静默 pass）。
 *
 * DI（ADR-2）：generate/modelRef/signal 透传 L2 step（mirror createReaderAuditNode DI 哲学，4.4 不消费 tagChinese/
 * compress 故不要求这两字段）。
 *
 * contract requiredArtifactKeys=[]（design §2 graceful，mirror emotion-verify-node.ts:62）。consumes 全 optional。
 */
function readCompletenessReadContext(
  artifacts: Record<string, unknown>,
): NativeReadContext | undefined {
  const raw = artifacts['read_context'];
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'context' in raw
      ? (raw as { context?: unknown }).context
      : raw;
  const parsed = nativeReadContextSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  try {
    return currentNativeChapterOperation()?.readToolContext()?.readContext;
  } catch {
    return undefined;
  }
}

function collectMaterializedEpisodeIds(
  artifacts: Record<string, unknown>,
  episodeOutlines: unknown,
): Set<string> | undefined {
  const explicitPublished = artifacts['published_episode_ids'] ?? artifacts['written_episode_ids'];
  if (Array.isArray(explicitPublished)) {
    return new Set(
      explicitPublished.filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
  }
  const basis = artifacts['native_chapter_source_basis'] as
    | { project?: { novel?: { chapters?: unknown } } }
    | undefined;
  const rawChapters = Array.isArray(artifacts['novel_chapters'])
    ? (artifacts['novel_chapters'] as unknown[])
    : Array.isArray(basis?.project?.novel?.chapters)
      ? (basis!.project!.novel!.chapters as unknown[])
      : undefined;
  if (!rawChapters) return undefined;
  const chapters = rawChapters as Array<
    ResolvableChapter & { episodeId?: unknown; status?: unknown; sections?: unknown[] }
  >;
  const chapterById = new Map<
    string,
    ResolvableChapter & { episodeId?: unknown; status?: unknown; sections?: unknown[] }
  >();
  for (const ch of chapters) {
    if (ch && typeof ch.id === 'string') chapterById.set(ch.id, ch);
  }
  const materialized = new Set<string>();
  const isChapterWritten = (ch: { status?: unknown; sections?: unknown[] }): boolean => {
    const status = typeof ch.status === 'string' ? ch.status : undefined;
    if (status === 'planned') return false;
    const hasSections = Array.isArray(ch.sections) && ch.sections.length > 0;
    return hasSections || status === 'published' || status === 'accepted' || status === 'final';
  };
  if (Array.isArray(episodeOutlines)) {
    for (const ep of episodeOutlines as Array<Partial<ResolvableEpisode>>) {
      if (!ep || typeof ep.id !== 'string') continue;
      const chId = resolveChapterIdForEpisode(
        episodeOutlines as ResolvableEpisode[],
        chapters,
        ep.id,
      );
      if (!chId) continue;
      const matched = chapterById.get(chId);
      if (!matched || !isChapterWritten(matched)) continue;
      materialized.add(ep.id);
    }
    return materialized;
  }
  for (const ch of chapters) {
    if (ch && typeof ch.episodeId === 'string' && ch.episodeId.length > 0 && isChapterWritten(ch)) {
      materialized.add(ch.episodeId);
    }
  }
  return materialized;
}

function collectPlannedOutlineIds(episodeOutlines: unknown): Set<string> {
  const planned = new Set<string>();
  if (!Array.isArray(episodeOutlines)) return planned;
  for (const ep of episodeOutlines) {
    if (!ep || typeof ep !== 'object') continue;
    const e = ep as { id?: unknown; status?: unknown };
    if (typeof e.id === 'string' && e.status === 'planned') {
      planned.add(e.id);
    }
  }
  return planned;
}

function resolveQualifiedWrittenEpisodes(params: {
  artifacts: Record<string, unknown>;
  episodeOutlines: unknown;
  writtenEpisodes: ReturnType<typeof deriveWrittenEpisodeIds>;
  readContext: NativeReadContext | undefined;
}): {
  writtenEpisodeIds: string[];
  horizonEpisodeIds: string[];
  writtenChapterCoverage: Record<string, unknown>;
} {
  const { artifacts, episodeOutlines, writtenEpisodes, readContext } = params;
  const materialized = collectMaterializedEpisodeIds(artifacts, episodeOutlines);
  const plannedOutlineIds = collectPlannedOutlineIds(episodeOutlines);

  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      return {
        writtenEpisodeIds: [],
        horizonEpisodeIds: [],
        writtenChapterCoverage: { status: 'unavailable', reason: readContext.h.reason },
      };
    }
    if (readContext.h.kind === 'chapter-bounded') {
      const targetOrdinal = readContext.h.targetOrdinal;
      const includeTargetPublished = readContext.h.includeTargetPublished === true;
      const ordered = readContext.presentationOrder.orderedEpisodeIds;
      const eligibleIds = ordered.filter(
        (_, ordinal) =>
          ordinal < targetOrdinal || (ordinal === targetOrdinal && includeTargetPublished),
      );
      const writtenEpisodeIds = materialized
        ? eligibleIds.filter((id) => materialized.has(id))
        : [];
      return {
        writtenEpisodeIds,
        horizonEpisodeIds: eligibleIds,
        writtenChapterCoverage: materialized
          ? {
              status: 'qualified',
              basis: 'read-context-h',
              targetOrdinal,
              count: writtenEpisodeIds.length,
            }
          : {
              status: 'unavailable',
              basis: 'read-context-h',
              reason: 'written-chapter-source-coverage-unavailable',
              targetOrdinal,
              count: 0,
            },
      };
    }
    const orderedSet = new Set(readContext.presentationOrder.orderedEpisodeIds);
    const baseIds = writtenEpisodes.ids.filter(
      (id) => orderedSet.has(id) && !plannedOutlineIds.has(id),
    );
    const writtenEpisodeIds = materialized ? baseIds.filter((id) => materialized.has(id)) : [];
    return {
      writtenEpisodeIds,
      horizonEpisodeIds: baseIds,
      writtenChapterCoverage: materialized
        ? {
            status: 'qualified',
            basis: 'whole-book-author-plan',
            count: writtenEpisodeIds.length,
          }
        : {
            status: 'unavailable',
            basis: 'whole-book-author-plan',
            reason: 'written-chapter-source-coverage-unavailable',
            count: 0,
          },
    };
  }

  const writtenEpisodeIds = materialized
    ? writtenEpisodes.ids.filter((id) => materialized.has(id))
    : writtenEpisodes.ids.filter((id) => !plannedOutlineIds.has(id));
  return {
    writtenEpisodeIds,
    horizonEpisodeIds: writtenEpisodeIds,
    writtenChapterCoverage:
      writtenEpisodeIds.length > 0
        ? { status: 'derived-from-outlines', count: writtenEpisodeIds.length }
        : {
            status: 'unavailable',
            reason: writtenEpisodes.reason ?? 'written-chapter-source-coverage-unavailable',
          },
  };
}

function filterPromiseRegistryForCompleteness(params: {
  promiseRegistry: PromiseRegistry | undefined;
  sceneGraph: SceneGraph | undefined;
  currentEpisodeId: string | undefined;
  writtenEpisodeIds: readonly string[];
  horizonEpisodeIds?: readonly string[];
  readContext: NativeReadContext | undefined;
}): PromiseRegistry | undefined {
  const {
    promiseRegistry,
    sceneGraph,
    currentEpisodeId,
    writtenEpisodeIds,
    horizonEpisodeIds,
    readContext,
  } = params;
  if (!promiseRegistry) return undefined;
  if (readContext?.h.kind === 'unavailable') return undefined;

  const allowedEpisodes = new Set<string>(horizonEpisodeIds ?? writtenEpisodeIds);
  if (currentEpisodeId) allowedEpisodes.add(currentEpisodeId);

  const allowedScenes = new Set<string>();
  const sceneEpisodeMap = new Map<string, string>();
  if (sceneGraph && Array.isArray(sceneGraph.nodes)) {
    for (const node of sceneGraph.nodes) {
      if (!node || typeof node.id !== 'string') continue;
      if (typeof node.episodeId === 'string') {
        sceneEpisodeMap.set(node.id, node.episodeId);
        if (allowedEpisodes.has(node.episodeId)) allowedScenes.add(node.id);
      }
      if (Array.isArray(node.presentationSpans)) {
        for (const span of node.presentationSpans) {
          if (span && typeof span.episodeId === 'string' && allowedEpisodes.has(span.episodeId)) {
            allowedScenes.add(node.id);
          }
        }
      }
    }
  }

  const beats = promiseRegistry.beats.filter((beat) => {
    if (beat.episodeId !== undefined) return allowedEpisodes.has(beat.episodeId);
    if (allowedScenes.has(beat.sceneRef)) return true;
    const mappedEp = sceneEpisodeMap.get(beat.sceneRef);
    return mappedEp !== undefined ? allowedEpisodes.has(mappedEp) : false;
  });

  const stripAuthorNotes =
    readContext?.h.kind === 'chapter-bounded' && !readContext.h.includeTargetPreEdit;
  const visiblePromiseIds = new Set(beats.map((b) => b.promiseId));
  const promises = promiseRegistry.promises
    .filter(
      (p) =>
        visiblePromiseIds.has(p.id) ||
        (p.deadlineEpisodeId !== undefined && allowedEpisodes.has(p.deadlineEpisodeId)) ||
        readContext?.h.kind === 'whole-book-author-plan' ||
        allowedEpisodes.size === 0,
    )
    .map((p) => {
      if (!stripAuthorNotes) return p;
      const { payoffExpectation: _pe, notes: _n, ...safe } = p;
      return safe;
    });

  const arrangements = Array.isArray(promiseRegistry.arrangements)
    ? promiseRegistry.arrangements.filter(
        (a) => !stripAuthorNotes && allowedEpisodes.has(a.episodeId),
      )
    : undefined;

  return {
    ...promiseRegistry,
    promises,
    beats,
    ...(arrangements ? { arrangements } : {}),
  };
}

function trimNonEmptyText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringArrayNonEmpty(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((item) => trimNonEmptyText(item))
    .filter((item): item is string => Boolean(item));
  return items.length > 0 ? items : undefined;
}

function readCreativeBriefForCompleteness(
  artifacts: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const direct = artifacts['creative_brief'];
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  const basis = artifacts['native_chapter_source_basis'] as
    | { project?: { creative_brief?: unknown } }
    | undefined;
  const fallback = basis?.project?.creative_brief;
  if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
    return fallback as Record<string, unknown>;
  }
  return undefined;
}

function readStructureStrictnessForCompleteness(
  creativeBrief: Record<string, unknown> | undefined,
): StructureStrictness | undefined {
  const raw = creativeBrief?.structure_strictness;
  return raw === 'commercial_tight' || raw === 'balanced_organic' || raw === 'literary_freeform'
    ? raw
    : undefined;
}

function compactPlotRulerBandForCompleteness(raw: unknown): PlotRulerBand | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  if (
    typeof b.min !== 'number' ||
    !Number.isFinite(b.min) ||
    typeof b.p25 !== 'number' ||
    !Number.isFinite(b.p25) ||
    typeof b.p75 !== 'number' ||
    !Number.isFinite(b.p75) ||
    typeof b.max !== 'number' ||
    !Number.isFinite(b.max)
  ) {
    return undefined;
  }
  const varianceNote = trimNonEmptyText(b.variance_note);
  return {
    min: b.min,
    p25: b.p25,
    p75: b.p75,
    max: b.max,
    ...(varianceNote ? { variance_note: varianceNote } : {}),
  };
}

function extractPlotRulerForCompleteness(creativeBrief: Record<string, unknown> | undefined): {
  forCompute?: {
    sellingPointMaxStarvationChapters?: number;
    goldenOpeningMaxNamedChars?: number;
    emotionThresholds?: { sellingPointStarvationChapters?: number } | null;
  };
  compactForPrompt?: Record<string, unknown>;
} {
  const rawRuler = creativeBrief?.plot_ruler_profile;
  if (!rawRuler || typeof rawRuler !== 'object' || Array.isArray(rawRuler)) {
    return {};
  }
  const r = rawRuler as Record<string, unknown>;
  const sellingPointMaxStarvationChapters =
    typeof r.sellingPointMaxStarvationChapters === 'number' &&
    Number.isFinite(r.sellingPointMaxStarvationChapters)
      ? r.sellingPointMaxStarvationChapters
      : undefined;
  const goldenOpeningMaxNamedChars =
    typeof r.goldenOpeningMaxNamedChars === 'number' &&
    Number.isFinite(r.goldenOpeningMaxNamedChars)
      ? r.goldenOpeningMaxNamedChars
      : undefined;
  const emotionThresholds =
    r.emotionThresholds &&
    typeof r.emotionThresholds === 'object' &&
    !Array.isArray(r.emotionThresholds)
      ? (r.emotionThresholds as { sellingPointStarvationChapters?: number })
      : undefined;

  const forCompute =
    sellingPointMaxStarvationChapters !== undefined ||
    goldenOpeningMaxNamedChars !== undefined ||
    emotionThresholds !== undefined
      ? {
          ...(sellingPointMaxStarvationChapters !== undefined
            ? { sellingPointMaxStarvationChapters }
            : {}),
          ...(goldenOpeningMaxNamedChars !== undefined ? { goldenOpeningMaxNamedChars } : {}),
          ...(emotionThresholds !== undefined ? { emotionThresholds } : {}),
        }
      : undefined;

  const compact: Record<string, unknown> = {};
  const label = trimNonEmptyText(r.label);
  if (label) compact.label = label;
  const compressionToReboundRatioBand = compactPlotRulerBandForCompleteness(
    r.compressionToReboundRatioBand,
  );
  const unitChapterSpanBand = compactPlotRulerBandForCompleteness(r.unitChapterSpanBand);
  const hookDensityPer10EpisodesBand = compactPlotRulerBandForCompleteness(
    r.hookDensityPer10EpisodesBand,
  );
  const foreshadowDensityPer10kBand = compactPlotRulerBandForCompleteness(
    r.foreshadowDensityPer10kBand,
  );
  if (compressionToReboundRatioBand)
    compact.compressionToReboundRatioBand = compressionToReboundRatioBand;
  if (unitChapterSpanBand) compact.unitChapterSpanBand = unitChapterSpanBand;
  if (hookDensityPer10EpisodesBand)
    compact.hookDensityPer10EpisodesBand = hookDensityPer10EpisodesBand;
  if (foreshadowDensityPer10kBand)
    compact.foreshadowDensityPer10kBand = foreshadowDensityPer10kBand;
  if (sellingPointMaxStarvationChapters !== undefined) {
    compact.sellingPointMaxStarvationChapters = sellingPointMaxStarvationChapters;
  }
  const coreRhythmFormula = trimNonEmptyText(r.coreRhythmFormula);
  if (coreRhythmFormula) compact.coreRhythmFormula = coreRhythmFormula;

  return {
    forCompute,
    compactForPrompt: Object.keys(compact).length > 0 ? compact : undefined,
  };
}

function enrichProjectThemeWithCreativeBrief(
  projectTheme: ProjectThemeInput | undefined,
  creativeBrief: Record<string, unknown> | undefined,
): ProjectThemeInput | undefined {
  if (!creativeBrief) return projectTheme;
  const coreSellingPoint =
    projectTheme?.coreSellingPoint ?? trimNonEmptyText(creativeBrief.core_selling_point);
  const readerDesireSubstitute =
    projectTheme?.readerDesireSubstitute ??
    trimNonEmptyText(creativeBrief.reader_desire_substitute);
  const primaryPlotModes =
    projectTheme?.primaryPlotModes ?? readStringArrayNonEmpty(creativeBrief.primary_plot_modes);
  const sellingPointKeywords =
    projectTheme?.sellingPointKeywords ??
    readStringArrayNonEmpty(creativeBrief.selling_point_keywords);

  const hasV3Fields = Boolean(
    coreSellingPoint || readerDesireSubstitute || primaryPlotModes || sellingPointKeywords,
  );
  if (!hasV3Fields) return projectTheme;
  return {
    declaredThemes: projectTheme?.declaredThemes ?? [],
    themeMappings: projectTheme?.themeMappings ?? [],
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(readerDesireSubstitute ? { readerDesireSubstitute } : {}),
    ...(primaryPlotModes ? { primaryPlotModes } : {}),
    ...(sellingPointKeywords ? { sellingPointKeywords } : {}),
  };
}

function filterVisibleEpisodesForCompleteness(params: {
  episodeOutlines: unknown;
  currentEpisodeId: string | undefined;
  writtenEpisodeIds: readonly string[];
  horizonEpisodeIds?: readonly string[];
  readContext: NativeReadContext | undefined;
}):
  | Array<EpisodeOutlineForCompleteness & FiveFamilyEpisodeLike & { phase_ref?: string }>
  | undefined {
  const { episodeOutlines, currentEpisodeId, writtenEpisodeIds, horizonEpisodeIds, readContext } =
    params;
  if (readContext?.h.kind === 'unavailable') return undefined;
  if (!Array.isArray(episodeOutlines) || episodeOutlines.length === 0) return undefined;

  const allowedIds = new Set<string>(horizonEpisodeIds ?? writtenEpisodeIds);
  if (currentEpisodeId) allowedIds.add(currentEpisodeId);
  if (allowedIds.size === 0) return undefined;

  const out: Array<EpisodeOutlineForCompleteness & FiveFamilyEpisodeLike & { phase_ref?: string }> =
    [];
  for (const rawEp of episodeOutlines) {
    if (!rawEp || typeof rawEp !== 'object' || Array.isArray(rawEp)) continue;
    const ep = rawEp as Record<string, unknown>;
    if (typeof ep.id !== 'string' || !ep.id || !allowedIds.has(ep.id)) continue;
    if (typeof ep.index !== 'number' || !Number.isFinite(ep.index)) continue;
    const unitRef = resolveEpisodeUnitRef(ep);
    out.push({
      id: ep.id,
      index: ep.index,
      ...(typeof ep.title === 'string' ? { title: ep.title } : {}),
      ...(unitRef ? { unit_ref: unitRef } : {}),
      ...(typeof ep.unit_phase === 'string' ? { unit_phase: ep.unit_phase } : {}),
      ...(typeof ep.phase_ref === 'string' && ep.phase_ref.trim()
        ? { phase_ref: ep.phase_ref.trim() }
        : {}),
      ...(typeof ep.plot_mode === 'string' ? { plot_mode: ep.plot_mode } : {}),
      ...(typeof ep.selling_point_beat === 'boolean'
        ? { selling_point_beat: ep.selling_point_beat }
        : {}),
      ...(Array.isArray(ep.expectation_anchor_refs)
        ? { expectation_anchor_refs: ep.expectation_anchor_refs as string[] }
        : {}),
      ...(Array.isArray(ep.character_progressions)
        ? {
            character_progressions: (ep.character_progressions as Array<Record<string, unknown>>)
              .filter(
                (p) => p && typeof p.characterId === 'string' && p.characterId.trim().length > 0,
              )
              .map((p) => ({
                characterId: (p.characterId as string).trim(),
                ...(typeof p.from === 'string' ? { from: p.from } : {}),
                ...(typeof p.to === 'string' ? { to: p.to } : {}),
              })),
          }
        : {}),
      ...(typeof ep.freeform_override === 'boolean'
        ? { freeform_override: ep.freeform_override }
        : {}),
      ...(typeof ep.intentional_variance_reason === 'string'
        ? { intentional_variance_reason: ep.intentional_variance_reason }
        : {}),
      ...(typeof ep.hook === 'string' ? { hook: ep.hook } : {}),
      ...(ep.climax_stakes_card && typeof ep.climax_stakes_card === 'object'
        ? {
            climax_stakes_card:
              ep.climax_stakes_card as EpisodeOutlineForCompleteness['climax_stakes_card'],
          }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function extractVisibleOutlineForCompleteness(params: {
  artifacts: Record<string, unknown>;
  visibleEpisodes: ReadonlyArray<{ unit_ref?: string; phase_ref?: string }> | undefined;
  readContext: NativeReadContext | undefined;
}): {
  storyUnits?: StoryUnitForCompleteness[];
  phases?: Array<Record<string, unknown>>;
} {
  const { artifacts, visibleEpisodes, readContext } = params;
  if (readContext?.h.kind === 'unavailable') return {};

  const outlineV2 =
    artifacts['outline_v2'] &&
    typeof artifacts['outline_v2'] === 'object' &&
    !Array.isArray(artifacts['outline_v2'])
      ? (artifacts['outline_v2'] as { phases?: unknown; story_units?: unknown })
      : undefined;
  const basis = artifacts['native_chapter_source_basis'] as
    | {
        project?: {
          outlinePhases?: unknown;
          outline_v2?: { phases?: unknown; story_units?: unknown };
        };
      }
    | undefined;

  const rawPhases = [
    ...(Array.isArray(artifacts['outline_phases']) ? artifacts['outline_phases'] : []),
    ...(Array.isArray(outlineV2?.phases) ? outlineV2.phases : []),
    ...(Array.isArray(basis?.project?.outlinePhases) ? basis.project.outlinePhases : []),
    ...(Array.isArray(basis?.project?.outline_v2?.phases) ? basis.project.outline_v2.phases : []),
  ].filter((p): p is Record<string, unknown> =>
    Boolean(p && typeof p === 'object' && !Array.isArray(p)),
  );

  const dedupPhases: Array<Record<string, unknown>> = [];
  const seenPhaseIds = new Set<string>();
  for (const p of rawPhases) {
    const pid = trimNonEmptyText(p.id);
    if (pid) {
      if (seenPhaseIds.has(pid)) continue;
      seenPhaseIds.add(pid);
    }
    dedupPhases.push(p);
  }

  const rawRootUnits = [
    ...(Array.isArray(artifacts['story_units']) ? artifacts['story_units'] : []),
    ...(Array.isArray(outlineV2?.story_units) ? outlineV2.story_units : []),
    ...(Array.isArray(basis?.project?.outline_v2?.story_units)
      ? basis.project.outline_v2.story_units
      : []),
  ];

  const allUnits = collectAllStoryUnits({
    phases: dedupPhases as ReadonlyArray<{
      id?: string;
      story_units?: ReadonlyArray<Record<string, unknown>>;
    }>,
    story_units: rawRootUnits as ReadonlyArray<Record<string, unknown>>,
  });

  if (readContext?.h.kind === 'chapter-bounded') {
    const visibleUnitIds = new Set(
      (visibleEpisodes ?? []).map((e) => e.unit_ref).filter((id): id is string => Boolean(id)),
    );
    const visiblePhaseIds = new Set(
      (visibleEpisodes ?? []).map((e) => e.phase_ref).filter((id): id is string => Boolean(id)),
    );
    const filteredUnits = allUnits.filter(
      (u) =>
        visibleUnitIds.has(u.id) || (u.phase_ref !== undefined && visiblePhaseIds.has(u.phase_ref)),
    );
    const filteredPhases = dedupPhases.filter((p) => {
      const pid = trimNonEmptyText(p.id);
      return pid !== undefined && visiblePhaseIds.has(pid);
    });
    return {
      ...(filteredUnits.length > 0
        ? { storyUnits: filteredUnits as unknown as StoryUnitForCompleteness[] }
        : {}),
      ...(filteredPhases.length > 0 ? { phases: filteredPhases } : {}),
    };
  }

  return {
    ...(allUnits.length > 0
      ? { storyUnits: allUnits as unknown as StoryUnitForCompleteness[] }
      : {}),
    ...(dedupPhases.length > 0 ? { phases: dedupPhases } : {}),
  };
}

function filterSceneGraphForFiveFamily(params: {
  sceneGraph: SceneGraph | undefined;
  episodeOutlines: unknown;
  visibleEpisodes: ReadonlyArray<{ id: string }> | undefined;
  readContext: NativeReadContext | undefined;
}): SceneGraph | undefined {
  const { sceneGraph, episodeOutlines, visibleEpisodes, readContext } = params;
  if (!sceneGraph || readContext?.h.kind === 'unavailable') return undefined;
  const rawNodes = Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes : [];
  const rawEdges = Array.isArray(sceneGraph.edges) ? sceneGraph.edges : [];
  const rawLines = Array.isArray(sceneGraph.lines) ? sceneGraph.lines : [];
  const normalizedGraph: SceneGraph = {
    ...sceneGraph,
    nodes: rawNodes,
    edges: rawEdges,
    lines: rawLines,
  };
  if (!Array.isArray(episodeOutlines) || !visibleEpisodes) return normalizedGraph;

  const visibleIdSet = new Set(visibleEpisodes.map((e) => e.id));
  const futureIds = new Set<string>();
  for (const rawEp of episodeOutlines) {
    if (rawEp && typeof rawEp === 'object' && typeof (rawEp as { id?: unknown }).id === 'string') {
      const id = (rawEp as { id: string }).id;
      if (!visibleIdSet.has(id)) futureIds.add(id);
    }
  }
  if (futureIds.size === 0) return normalizedGraph;

  const keptNodes = rawNodes.filter((n) => !n.episodeId || !futureIds.has(n.episodeId));
  const keptNodeIds = new Set(keptNodes.map((n) => n.id));
  const keptEdges = rawEdges.filter((e) => keptNodeIds.has(e.from) && keptNodeIds.has(e.to));
  return {
    ...normalizedGraph,
    nodes: keptNodes,
    edges: keptEdges,
  };
}

function compactFiveFamilyAnalysisForPrompt(
  analysis: FiveFamilyPlotLineAnalysis,
): Record<string, unknown> | undefined {
  const hasClassifiedLine = analysis.lines.some((l) => l.family !== 'unclassified');
  if (
    analysis.issues.length === 0 &&
    !analysis.stats.pacingSideOvertakeCandidate &&
    !hasClassifiedLine
  ) {
    return undefined;
  }
  return {
    ...(analysis.currentEpisodeIndex !== undefined
      ? { currentEpisodeIndex: analysis.currentEpisodeIndex }
      : {}),
    issues: analysis.issues,
    stats: analysis.stats,
    lines: analysis.lines.map((l) => ({
      lineId: l.lineId,
      name: l.name,
      family: l.family,
      ...(l.lineFunction ? { lineFunction: l.lineFunction } : {}),
      ...(l.weavingMode ? { weavingMode: l.weavingMode } : {}),
      sceneCount: l.sceneCount,
      ...(l.chaptersSinceLastTouch !== undefined
        ? { chaptersSinceLastTouch: l.chaptersSinceLastTouch }
        : {}),
      ...(l.cadenceLimit !== undefined ? { cadenceLimit: l.cadenceLimit } : {}),
      cadenceExceeded: l.cadenceExceeded,
      freeformExempted: l.freeformExempted,
      prerequisiteSupplyStatus: l.prerequisiteSupplyStatus,
    })),
  };
}

export function createCompletenessVerifyNode(deps: CompletenessVerifyNodeDeps): AgentNode {
  const { generate, modelRef, thinking, signal, fallbacks, taskType, onDelta } = deps;
  const nodeId = 'completeness-verify-node';
  const role = 'completeness-verify-agent'; // yaml 文件名（prompts/completeness-verify-agent.yaml）

  return {
    contract: COMPLETENESS_VERIFY_CONTRACT,
    async run(input): Promise<NodeResult> {
      const { run } = input;

      // ── 1. 读累积 artifacts（全 graceful，mirror createReaderAuditNode :328-331）──
      const draft = artifactAsRecord(run, 'draft.initial');
      const draftText = scalarOf(draft?.text);
      const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
      const currentEpisodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      const emotionCurve = readEmotionCurve(run.artifacts['emotion_curve']);
      // emotion_verify_result 是 EmotionVerifyResult（5.3 产，链段 artifact）。形态守卫（mirror readEmotionCurve）：
      // 非 object / 数组 → undefined；CR-001 flags 字段守卫——须为 Array（坏数据 `flags:'foo'` → undefined）。
      const emotionVerifyResultRaw = run.artifacts['emotion_verify_result'];
      const emotionVerifyResult = (() => {
        if (
          !emotionVerifyResultRaw ||
          typeof emotionVerifyResultRaw !== 'object' ||
          Array.isArray(emotionVerifyResultRaw)
        ) {
          return undefined;
        }
        const r = emotionVerifyResultRaw as { flags?: unknown };
        if (!Array.isArray(r.flags)) return undefined;
        return emotionVerifyResultRaw as EmotionVerifyResult;
      })();
      const promiseRegistry = isValidPromiseRegistry(run.artifacts['promise_registry'])
        ? run.artifacts['promise_registry']
        : undefined;
      const inputContext = chapterReviewContext(run.artifacts);
      const creativeBrief = readCreativeBriefForCompleteness(run.artifacts);
      const projectTheme = enrichProjectThemeWithCreativeBrief(
        readProjectTheme(run.artifacts['project_theme']),
        creativeBrief,
      );
      const growthCurveRaw = run.artifacts['growth_curve'];
      const episodeOutlines = run.artifacts['episode_outlines'];
      const writtenEpisodes = deriveWrittenEpisodeIds(episodeOutlines, currentEpisodeId);
      const readContext = readCompletenessReadContext(run.artifacts);
      const { writtenEpisodeIds, horizonEpisodeIds, writtenChapterCoverage } =
        resolveQualifiedWrittenEpisodes({
          artifacts: run.artifacts,
          episodeOutlines,
          writtenEpisodes,
          readContext,
        });
      const filteredPromiseRegistryForCandidates = filterPromiseRegistryForCompleteness({
        promiseRegistry,
        sceneGraph,
        currentEpisodeId,
        writtenEpisodeIds,
        horizonEpisodeIds,
        readContext,
      });

      const visibleEpisodesForV3 = filterVisibleEpisodesForCompleteness({
        episodeOutlines,
        currentEpisodeId,
        writtenEpisodeIds,
        horizonEpisodeIds,
        readContext,
      });
      const { storyUnits: visibleStoryUnitsForV3, phases: visiblePhasesForV3 } =
        extractVisibleOutlineForCompleteness({
          artifacts: run.artifacts,
          visibleEpisodes: visibleEpisodesForV3,
          readContext,
        });
      const assetCardsForV3 = Array.isArray(run.artifacts['asset_cards'])
        ? (run.artifacts['asset_cards'] as GoldenOpeningCharacterCardInput[])
        : undefined;
      const unitTelemetryForV3 = Array.isArray(run.artifacts['unit_telemetry'])
        ? (run.artifacts['unit_telemetry'] as StoryUnitTelemetryForMonotony[])
        : undefined;
      const structureStrictness = readStructureStrictnessForCompleteness(creativeBrief);
      const plotRulerExtracted = extractPlotRulerForCompleteness(creativeBrief);

      const currentVisibleEp = currentEpisodeId
        ? visibleEpisodesForV3?.find((ep) => ep.id === currentEpisodeId)
        : undefined;
      const currentUnit = currentVisibleEp?.unit_ref
        ? visibleStoryUnitsForV3?.find((u) => u.id === currentVisibleEp.unit_ref)
        : undefined;
      const currentPhaseRef =
        currentVisibleEp?.phase_ref ??
        (currentUnit as { phase_ref?: string } | undefined)?.phase_ref;
      const currentPhase = currentPhaseRef
        ? visiblePhasesForV3?.find((p) => trimNonEmptyText(p.id) === currentPhaseRef)
        : undefined;
      const effectiveFreeformOverride = Boolean(
        currentVisibleEp?.freeform_override === true ||
          currentUnit?.freeform_override === true ||
          currentPhase?.freeform_override === true,
      );
      const effectiveIntentionalVarianceReason =
        trimNonEmptyText(currentVisibleEp?.intentional_variance_reason) ??
        trimNonEmptyText(currentUnit?.intentional_variance_reason) ??
        trimNonEmptyText(currentPhase?.intentional_variance_reason);

      let candidates;
      try {
        candidates = computeCompletenessCandidates({
          growthCurveRaw,
          sceneGraph,
          emotionCurve,
          emotionVerifyResult,
          promiseRegistry: filteredPromiseRegistryForCandidates,
          projectTheme,
          currentEpisodeId,
          writtenEpisodeIds,
          indexByEpisodeId: writtenEpisodes.indexById,
          ...(visibleEpisodesForV3 !== undefined ? { episodes: visibleEpisodesForV3 } : {}),
          ...(visibleStoryUnitsForV3 !== undefined ? { storyUnits: visibleStoryUnitsForV3 } : {}),
          ...(assetCardsForV3 !== undefined ? { assetCards: assetCardsForV3 } : {}),
          ...(structureStrictness ? { structureStrictness } : {}),
          ...(effectiveFreeformOverride ? { freeformOverride: true } : {}),
          ...(effectiveIntentionalVarianceReason
            ? { intentionalVarianceReason: effectiveIntentionalVarianceReason }
            : {}),
          ...(plotRulerExtracted.forCompute ? { plotRuler: plotRulerExtracted.forCompute } : {}),
          ...(unitTelemetryForV3 !== undefined ? { unitTelemetry: unitTelemetryForV3 } : {}),
        });
      } catch (err) {
        logger.warn(
          { nodeId, err: err instanceof Error ? err.message : String(err) },
          'completeness-verify-node.run: L1 compute threw → degrade to empty candidates, continue to L2',
        );
        candidates = {
          arc: [],
          line: [],
          emotionArc: null,
          promise: [],
          theme: null,
          ...(currentEpisodeId ? { currentEpisodeId } : {}),
          writtenEpisodeIds,
          degraded: true,
          degradationNote: `L1 候选汇编异常：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      let fiveFamilyPlotLinesPromptObj: Record<string, unknown> | undefined;
      const scopedGraphForFiveFamily = filterSceneGraphForFiveFamily({
        sceneGraph,
        episodeOutlines,
        visibleEpisodes: visibleEpisodesForV3,
        readContext,
      });
      if (
        scopedGraphForFiveFamily &&
        (scopedGraphForFiveFamily.lines.length > 0 || scopedGraphForFiveFamily.nodes.length > 0)
      ) {
        try {
          const currentEpisodeIndex = currentEpisodeId
            ? writtenEpisodes.indexById.get(currentEpisodeId)
            : undefined;
          const fiveFamilyAnalysis = analyzeFiveFamilyPlotLines({
            graph: scopedGraphForFiveFamily,
            ...(visibleEpisodesForV3 ? { episodes: visibleEpisodesForV3 } : {}),
            ...(visibleStoryUnitsForV3 || visiblePhasesForV3
              ? {
                  outline: {
                    ...(visiblePhasesForV3
                      ? {
                          phases:
                            visiblePhasesForV3 as unknown as OutlineStoryUnitContainer['phases'],
                        }
                      : {}),
                    ...(visibleStoryUnitsForV3
                      ? {
                          story_units:
                            visibleStoryUnitsForV3 as unknown as OutlineStoryUnitContainer['story_units'],
                        }
                      : {}),
                  } as OutlineStoryUnitContainer,
                }
              : {}),
            ...(currentEpisodeIndex !== undefined ? { currentEpisodeIndex } : {}),
            ...(structureStrictness ? { structureStrictness } : {}),
          });
          fiveFamilyPlotLinesPromptObj = compactFiveFamilyAnalysisForPrompt(fiveFamilyAnalysis);
        } catch (err) {
          logger.warn(
            { nodeId, err: err instanceof Error ? err.message : String(err) },
            'completeness-verify-node.run: analyzeFiveFamilyPlotLines threw → skip five-family signal',
          );
        }
      }

      const plotRulerContextPromptObj =
        structureStrictness ||
        plotRulerExtracted.compactForPrompt ||
        effectiveFreeformOverride ||
        effectiveIntentionalVarianceReason
          ? {
              ...(structureStrictness ? { structureStrictness } : {}),
              ...(plotRulerExtracted.compactForPrompt
                ? { plotRuler: plotRulerExtracted.compactForPrompt }
                : {}),
              ...(effectiveFreeformOverride ? { freeformOverride: true } : {}),
              ...(effectiveIntentionalVarianceReason
                ? { intentionalVarianceReason: effectiveIntentionalVarianceReason }
                : {}),
              ...(structureStrictness === 'literary_freeform' ||
              effectiveFreeformOverride ||
              effectiveIntentionalVarianceReason
                ? {
                    freedomGuidance:
                      '命中文学留白或作者刻意破格声明：严禁按商业节奏标尺/卖点断粮/高潮强钩子报商业化缺漏，同等尊重惨胜/无功而返/静水深流留白/黑色幽默。',
                  }
                : {}),
            }
          : undefined;

      // ── 2b. Story 8.7 S9（design §2.4 编译面）：L1 出场间隔计数信号 ──
      // 调同一 buildAppearanceGapStats 单源纯函数（经 mention-query 组合面取数——出场账 mention 行优先
      // 〔提及也算露面〕，无账/窗缺退世界状态口径）。**纯计数不判意义（红线）**：只把「距本章开场 N」的
      // 机械事实（entryId/最后露面章/间隔/口径）并入 L1 candidates 输入——「该不该出场/是否被读者遗忘」
      // 归 L2 语义挣得裁判（假信心门红线，mirror deadlinePassed 机械事实喂法）。anchor = 本章开场
      // storyTime（resolveAnchorStoryTime 单源，与资料员弹药同锚）。graceful：anchor 缺 / 工具环境不可用 /
      // 零统计 → 不加 appearanceGaps 字段（二态字段纪律），链照常。
      const anchorStoryTime = resolveAnchorStoryTime(sceneGraph, currentEpisodeId);
      // spread 归一（CompletenessCandidateReport 是 interface——无隐式索引签名，直接赋 Record 不过 typecheck；
      // candidatesVar 序列化前无需区分原对象/扩展对象）。
      let candidatesVarObject: Record<string, unknown> = { ...candidates };
      if (anchorStoryTime !== undefined) {
        try {
          const gapFace = await fetchAppearanceGapStatsViaTools(run.projectPath, anchorStoryTime);
          if (gapFace.stats.length > 0) {
            candidatesVarObject = { ...candidates, appearanceGaps: gapFace.stats };
          } else if (gapFace.degradedReasons.length > 0) {
            // 数据源不可得如实标注（mirror L1 degraded 标注哲学——L2 知道「没查」而非「查了没有」）。
            candidatesVarObject = {
              ...candidates,
              appearanceGapNote: `出场间隔统计不可用：${gapFace.degradedReasons.join('；')}`,
            };
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          try {
            const degradedReasons: string[] = [];
            const mentions = await fetchMentionLedgerRowsViaTool(run.projectPath);
            if (mentions === undefined) {
              degradedReasons.push('出场账查询不可用（退世界状态口径）');
            }
            const epIds = mentions ? [...new Set(mentions.map((r) => r.episodeId))] : [];
            const windows = await fetchEpisodeStoryTimeWindowsViaTool(run.projectPath, epIds);
            degradedReasons.push('世界状态查询不可用');
            const fallbackStats = buildAppearanceGapStats(
              mentions ?? [],
              [],
              windows,
              anchorStoryTime,
            );
            if (fallbackStats.length > 0) {
              candidatesVarObject = { ...candidates, appearanceGaps: fallbackStats };
            } else {
              candidatesVarObject = {
                ...candidates,
                appearanceGapNote: `出场间隔统计不可用：${degradedReasons.join('；')}`,
              };
            }
          } catch (fallbackErr) {
            if (isAbortError(fallbackErr)) throw fallbackErr;
            logger.warn(
              {
                nodeId,
                err: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
              },
              'completeness-verify-node.run: appearance gap fetch threw → skip (candidates stand)',
            );
          }
        }
      }
      candidatesVarObject = {
        ...candidatesVarObject,
        ...(fiveFamilyPlotLinesPromptObj
          ? { fiveFamilyPlotLines: fiveFamilyPlotLinesPromptObj }
          : {}),
        ...(plotRulerContextPromptObj ? { plotRulerContext: plotRulerContextPromptObj } : {}),
        promisePlans: {
          origin: 'author-plan-reference',
          registry: filterPromiseRegistryForChapter(
            promiseRegistry,
            currentEpisodeId,
            collectChapterSceneIds(
              sceneGraph,
              currentEpisodeId,
              Array.isArray(episodeOutlines) ? episodeOutlines : undefined,
            ),
          ),
        },
        inputContext,
        writtenChapterCoverage,
      };

      // ── 3. L2：render prompt + generate + parse（复用 loadAgentPrompt + renderTemplate + extractJson）──
      const { system, userTemplate } = await loadAgentPrompt(role);
      const candidatesVar = formatCompactPromptKv(candidatesVarObject);
      const writtenChaptersVar = renderWrittenChapters(episodeOutlines, {
        ...writtenEpisodes,
        ids: writtenEpisodeIds,
      });
      const arcSnapshotVar = scalarOf(run.artifacts['arc_snapshot']);
      const userPrompt = renderTemplate(userTemplate, {
        draftText,
        candidates: candidatesVar,
        writtenChapters: writtenChaptersVar,
        arcSnapshot: arcSnapshotVar,
      });
      const messages: SessionMessage[] = [
        { id: randomUUID(), role: 'user', content: userPrompt, createdAt: Date.now() },
      ];
      const abortSignal = signal ?? new AbortController().signal;

      // generate + retry（mirror createReaderAuditNode MAX_ATTEMPTS + error-feedback 重试语义）。
      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          const attemptMessageId = randomUUID();
          const genOpts = {
            modelRef,
            thinking,
            taskType,
            ...(fallbacks?.length ? { fallbacks } : {}),
            ...(onDelta
              ? {
                  onDelta: (d: GenerationDelta) => {
                    if (d.type === 'tool') return;
                    onDelta({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
                  },
                }
              : {}),
          };
          const loopOut = await runBoundedInChainReadonlyToolLoop({
            nodeId,
            childRole: 'multi-review',
            projectPath: run.projectPath,
            artifacts: run.artifacts,
            allowedToolIds: COMPLETENESS_VERIFY_ALLOWED_TOOLS,
            messages: [...messages],
            system,
            generate,
            abortSignal,
            genOpts,
          });
          const parsed = completenessVerifyResultSchema.parse(
            JSON.parse(extractJson(loopOut.content)),
          );
          return {
            stateKey: COMPLETENESS_VERIFY_RESULT_KEY,
            artifact: {
              ...parsed,
              degraded: parsed.degraded || candidates.degraded || inputContext.gaps.length > 0,
              ...(inputContext.gaps.length
                ? {
                    degradationNote: [parsed.degradationNote, ...inputContext.gaps]
                      .filter(Boolean)
                      .join('; '),
                  }
                : {}),
            },
          };
        } catch (err) {
          if (isAbortError(err)) throw err; // 取消语义：传播，不吞成 fallback artifact
          lastErr = err;
          logger.warn(
            { nodeId, attempt, err: err instanceof Error ? err.message : String(err) },
            'completeness-verify-node.run: attempt failed',
          );
          // 重试时把 parse/校验错误回灌成 user 消息（mirror createReaderAuditNode :466-474 畸形 JSON 修复语义）。
          if (attempt < MAX_ATTEMPTS) {
            const errMsg = err instanceof Error ? err.message : String(err);
            messages.push({
              id: randomUUID(),
              role: 'user',
              content: `你上次的输出无法解析为有效 JSON（错误：${errMsg}）。请只输出符合契约的纯 JSON 对象，不要包含任何解释文字、markdown 代码围栏或多余内容。`,
              createdAt: Date.now(),
            });
          }
        }
      }

      // AC6 fallback（mirror createReaderAuditNode :478-493 R6① 永不假 pass / 静默 fail）：
      // parse 失败 → findings=[] + degraded=true + summary 标注失败（Director 见空 findings + degraded 知失败，
      // 不静默 pass）。链段不崩。
      const message =
        lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error');
      logger.error(
        { nodeId, message },
        'completeness-verify-node.run: all attempts failed → escalate fallback (AC6 永不假 pass)',
      );
      return {
        stateKey: COMPLETENESS_VERIFY_RESULT_KEY,
        artifact: {
          findings: [],
          summary: `创作完整性审核解析失败，需人工介入（${MAX_ATTEMPTS} 次尝试均失败：${message}）`,
          degraded: true,
          degradationNote: 'L2 parse 失败 fallback——candidate 缺漏未裁判，建议人工检查累积创作状态',
        },
      };
    },
  };
}
