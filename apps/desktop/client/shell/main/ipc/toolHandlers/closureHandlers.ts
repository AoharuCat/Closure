import { researchArchiveRead } from './researchArchiveRead';
/**
 * Closure KB query tool handler (`query_story` -> unified `toolExecution` channel -> `searchClosure`).
 * Resolves project_id, enforces read-context/dual-track/budget gates, and formats qualified evidence.
 */
import path from 'node:path';
import {
  chapterReadEligibility,
  doesEffectiveRatingTrackAllowAdult,
  estimateTextTokens,
  closureStoryQuerySchema,
  relationQuerySchema,
  resolveChapterIdForEpisode,
  shouldExcludeChapterFromTrack,
  type ChapterTrackMetadata,
  type EffectiveRatingTrack,
  type EntryHit,
  type NativeReadContext,
  type RelationHit,
} from '@closure/shared-contracts';
import { readEvidenceBudgetSchema } from '@closure/shared-contracts/agent-tools';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { searchClosure } from '../../db/closureRetrieval';
import { withSdkNwmStoryChannel, type SdkNwmQueryStatus } from '../../graphRag/query';
import { mergeThreeWayHitsIntoStoryHits } from '../../graphRag/threeWayProductionBridge';
import { getSdkNwmBackgroundRefreshDiagnostic } from '../../graphRag/applicationProduction';
import {
  narrativeReadUsage,
  storyNarrativeReadUsage,
  unavailableNarrativeReadUsage,
} from '../../graphRag/narrativeReadUsage';
import {
  NarrativeReadScope,
  resolveAssetCardForReadContext,
} from '../../db/narrativeReadQualification';
import {
  buildProjectChapterTrackMap,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  assembleEvidence,
  expandEvidence,
  findEvidenceMatch,
} from '../../db/retrievalEvidenceAssembly';
import type { RerankEvidence } from '@closure/shell-core/model/localReranker/types';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { resolveRetrievalNames } from '@closure/storage-engine/db/retrievalIdentity';
import { getDb } from '@closure/storage-engine/db';
import { readNativeChapterProjectDocumentWithSha } from '../../runtime/nativeChapterSourceReceipt';
import { retrievalEvidenceWindow } from '../../db/retrievalEvidenceWindow';
// Type-only + 纯函数静态引入（模块除 qualifyStoryChapterSources 体内 lazy db 边外全纯
// ——静态图不拉 better-sqlite3，纯 mock 测试面安全；db 边只在真有章命中时才加载）。
import { type SourceEvidenceQualification } from '../../db/retrievalSourceQualification';
import {
  searchQualifiedWorldRelations,
  searchRelations,
  relationEntryAliases,
} from '../../db/relationRetrieval';
import { qualifyRelationGraphIndex } from '../../db/relationIndexQualification';
import type { RelationDerivationQualification } from '../../db/relationIndexQualification';
// 纯 facts reader（零 db/durable 依赖的独立模块——不随 nativeReadContext 拉 better-sqlite3 边）。
import { getLogger } from '@closure/shell-core/logger';
import type { ToolHandler, ToolExecuteResponse } from './types';

/** Max body_text chars rendered per hit (keeps the LLM context bounded). */
const BODY_CAP = 500;

function truncate(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

function renderHitHeader(h: EntryHit): string {
  if (
    h.sourceKind === 'chapter' &&
    h.chapterId !== undefined &&
    h.paraStart !== undefined &&
    h.paraEnd !== undefined
  ) {
    const chapterLabel = h.chapterIndex !== undefined ? `第${h.chapterIndex + 1}章` : h.chapterId;
    return `## ${h.name}（出处：${chapterLabel} 第${h.paraStart + 1}-${h.paraEnd}段）`;
  }
  return `## ${h.name} (${h.entryType})`;
}

export function renderEvidenceLine(q: SourceEvidenceQualification): string {
  switch (q.status) {
    case 'verified-current':
      return `_证据: 已核验·索引块与当前章源一致${typeof q.storedHash === 'string' ? `（源版本 ${q.storedHash.slice(0, 12)}）` : ''}；仅证源字节时新，不判定叙事时序/视角资格_`;
    case 'stale':
      return `_证据: 已过期·${q.reason ?? '索引分叉'}——引文为旧版本索引残留，段落/字符锚点不可套用于当前正文_`;
    case 'missing':
      return `_证据: 来源缺失·${q.reason ?? 'file-absent'}——章文件已缺席，引文为孤儿索引行_`;
    case 'partial':
      return '_证据: 未核验·pending-embed——索引向量未落齐，不能证明与当前正文一致_';
    case 'check-failed':
      return `_证据: 未核验·资格核验失败（${q.detail ?? 'unknown'}）——本次不主张当前性_`;
    case 'unverified':
      return `_证据: 未核验·${q.detail ?? absentContractFallback(q.reason)}——证据为索引时预览，不主张与当前源一致_`;
    default: {
      // CR-4（review-fixes）：导出纯函数的 JS 直调面可能传非联合类型 status——
      // 兜底行而非渲染 undefined。未知状态 = 不主张任何当前性。
      const s: string = q.status;
      return `_证据: 未核验·未知资格状态（${s}）——本次不主张当前性_`;
    }
  }
}

function absentContractFallback(reason?: string): string {
  return reason !== undefined && reason !== 'missing-chapter-anchor'
    ? `${reason} 无检索读路径源资格契约`
    : '无检索读路径源资格契约';
}

export function formatHitsForLlm(
  query: string,
  hits: EntryHit[],
  evidence?: ReadonlyMap<string, SourceEvidenceQualification>,
  narrative?: ReadonlyMap<string, NarrativeEligibilityLabel>,
): string {
  if (hits.length === 0) {
    return `未找到与 "${query}" 相关的条目。`;
  }
  return hits
    .map((h) => {
      const body = retrievalEvidenceWindow(h.bodyText ?? '', query, BODY_CAP);
      const relevance = `_相关性: ${h.score.toFixed(4)}${h.vecDistance != null ? ` vec=${h.vecDistance.toFixed(3)}` : ''}_`;
      const evidenceLine = evidence?.get(h.entryId);
      const evidenceNote =
        evidenceLine === undefined ? '' : `\n${renderEvidenceLine(evidenceLine)}`;
      // 2026-10-22 read-context：仅目标预编辑基底 / 不合格兜底逐条标注（plan-mode 由
      // footer 统一声明，普通合格章不加行——输出预算留给证据正文）。
      const label = narrative?.get(h.entryId);
      const narrativeNote =
        label === undefined ||
        label === 'eligible' ||
        label === 'plan-mode' ||
        label === 'no-trusted-context'
          ? ''
          : `\n_资格: ${label === 'eligible-target-pre-edit' ? '目标章预编辑基底——改稿参考，非已发布事实' : label}_`;
      return `${renderHitHeader(h)}\n${body}\n${relevance}${evidenceNote}${narrativeNote}`;
    })
    .join('\n\n');
}

// ── 2026-10-22 read-context：query_story 的 H 闸 + 叙事资格标签（dispatch §4）──

/**
 * 叙事资格标签（closed vocabulary；与字节新鲜度 sourceEvidence 分账——fresh ≠ eligible）：
 * - eligible：合格章内正文（严格前章），或非章源（卡/设定为作者设计材料，不受 H 闸）。
 * - eligible-target-pre-edit：target 章预编辑基底——仅 author POV 的改稿参考，非已发布事实。
 * - plan-mode：whole-book 作者计划模式——可读但恒为 plan 材料，永不当 fact。
 * - not-eligible:{reason}：不合格（闸后正常不出现；defensive 兜底透出原因）。
 * - no-trusted-context：standalone 调用（无冻结上下文）——无叙事资格判定，不主张全账。
 */
export type NarrativeEligibilityLabel =
  | 'eligible'
  | 'eligible-target-pre-edit'
  | 'plan-mode'
  | 'no-trusted-context'
  | `not-eligible:${string}`;

/** 冻结上下文 → H 闸章集 + per-chapter 资格标签（纯函数；测试面导出；支持双轨隔离过滤）。 */
export function computeChapterGateFromReadContext(
  context: NativeReadContext,
  facts: {
    episodeOutlines: ReadonlyArray<{ id: string; index: number }> | undefined;
    novelChapters:
      | ReadonlyArray<{ id: string; sort_order?: number; episodeRefs?: ReadonlyArray<string> }>
      | undefined;
  },
  options?: {
    effectiveRatingTrack?: EffectiveRatingTrack;
    chapterTrackMap?: ReadonlyMap<string, ChapterTrackMetadata>;
    projectDir?: string;
  },
): {
  /** undefined = 无章闸（whole-book 计划模式全章可检；不枚举章集——大书避 200 上界）。 */
  allowedChapterIds: readonly string[] | undefined;
  /** chapterId → 标签（仅 chapter-bounded 有意义）。 */
  byChapterId: ReadonlyMap<string, NarrativeEligibilityLabel>;
  /** 闸后章命中章 id 不在 map 时的兜底标签。 */
  fallbackChapterLabel: NarrativeEligibilityLabel;
} {
  const effectiveTrack =
    options?.effectiveRatingTrack ??
    (options?.projectDir
      ? resolveProjectEffectiveRatingTrack(options.projectDir, { readContext: context }).track
      : undefined);
  const trackMap =
    options?.chapterTrackMap ??
    (options?.projectDir ? buildProjectChapterTrackMap(options.projectDir) : undefined);
  const isChapterExcludedByTrack = (chapterId: string): boolean =>
    effectiveTrack !== undefined &&
    !doesEffectiveRatingTrackAllowAdult(effectiveTrack) &&
    trackMap !== undefined &&
    shouldExcludeChapterFromTrack(trackMap.get(chapterId), effectiveTrack);

  const h = context.h;
  if (h.kind === 'unavailable') {
    // defensive：transport 边界只应携带 qualified 上下文；真出现时零章合格（不静默放宽）。
    return {
      allowedChapterIds: [],
      byChapterId: new Map(),
      fallbackChapterLabel: `not-eligible:${h.reason}`,
    };
  }
  if (h.kind === 'whole-book-author-plan') {
    if (
      effectiveTrack !== undefined &&
      !doesEffectiveRatingTrackAllowAdult(effectiveTrack) &&
      trackMap &&
      trackMap.size > 0 &&
      Array.isArray(facts.novelChapters)
    ) {
      const hasExcluded = facts.novelChapters.some((ch) => isChapterExcludedByTrack(ch.id));
      if (hasExcluded) {
        const safeIds = facts.novelChapters
          .filter((ch) => !isChapterExcludedByTrack(ch.id))
          .map((ch) => ch.id);
        return {
          allowedChapterIds: safeIds,
          byChapterId: new Map(safeIds.map((id) => [id, 'plan-mode' as const])),
          fallbackChapterLabel: 'not-eligible:dual-track-isolated',
        };
      }
    }
    return {
      allowedChapterIds: undefined,
      byChapterId: new Map(),
      fallbackChapterLabel: 'plan-mode',
    };
  }
  // chapter-bounded：witness 序位 + chapterReadEligibility 纯序位比较 + M:N episodeRefs 优先 / 1:1 映射回退。
  const byChapterId = new Map<string, NarrativeEligibilityLabel>();
  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const isSafeChapterEpisodeSet = (ch: { episodeRefs?: ReadonlyArray<string> }): boolean => {
    if (context.pov.kind === 'author' || !Array.isArray(ch.episodeRefs)) return true;
    return ch.episodeRefs.every((ref) => {
      const idx = orderedIds.indexOf(ref);
      return idx === -1 || chapterReadEligibility(h, idx).eligible;
    });
  };
  for (let ordinal = 0; ordinal < orderedIds.length; ordinal++) {
    const q = chapterReadEligibility(h, ordinal);
    if (!q.eligible) continue;
    const epId = orderedIds[ordinal];
    const allExplicitMatches = (facts.novelChapters ?? []).filter(
      (ch) => Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(epId),
    );
    if (allExplicitMatches.length > 0) {
      const explicitMatches = allExplicitMatches.filter(
        (ch) => isSafeChapterEpisodeSet(ch) && !isChapterExcludedByTrack(ch.id),
      );
      const label: NarrativeEligibilityLabel =
        q.targetPreEdit === true ? 'eligible-target-pre-edit' : 'eligible';
      for (const ch of explicitMatches) {
        const prev = byChapterId.get(ch.id);
        if (!prev || (prev === 'eligible-target-pre-edit' && label === 'eligible')) {
          byChapterId.set(ch.id, label);
        }
      }
      continue;
    }
    const chapterId = resolveChapterIdForEpisode(
      facts.episodeOutlines,
      facts.novelChapters,
      epId,
      undefined,
    );
    if (chapterId === undefined) continue; // 映射失败/无章文件 → 无章内容可闸（卡类非章源另行放行）
    if (isChapterExcludedByTrack(chapterId)) continue;
    if (!byChapterId.has(chapterId)) {
      byChapterId.set(
        chapterId,
        q.targetPreEdit === true ? 'eligible-target-pre-edit' : 'eligible',
      );
    }
  }
  return {
    allowedChapterIds: [...byChapterId.keys()],
    byChapterId,
    fallbackChapterLabel: 'not-eligible:gate-excluded',
  };
}

/** 单行冻结上下文摘要（output footer；模型可读的 H/T/POV 边界声明）。 */
export function renderReadContextFooter(context: NativeReadContext): string {
  const h =
    context.h.kind === 'chapter-bounded'
      ? `H≤前${context.h.targetOrdinal}章(canonical序位)${context.h.includeTargetPreEdit ? '·含目标预编辑基底(参考非事实)' : ''}`
      : context.h.kind === 'whole-book-author-plan'
        ? 'H=全书作者计划(plan≠fact)'
        : `H=不可得(${context.h.reason})`;
  const t =
    context.t.kind === 'ordinal-bound'
      ? `T≤${context.t.ceiling}`
      : context.t.kind === 'actual-ordinal-bound'
        ? `T≤${context.t.ordinalDomainRef.domainId}:${context.t.point}(时序域修订${context.t.ordinalDomainRef.revision}·所选认知时点,不表示每条结果均经时序过滤)`
        : 'T=未知(未做时序过滤)';
  const pov =
    context.pov.kind === 'character'
      ? `POV=character:${context.pov.subjectId}`
      : `POV=${context.pov.kind}`;
  return `_阅读上下文(冻结 ${context.contextSha256.slice(0, 12)}): ${h} | ${t} | ${pov}_`;
}

type EvidenceBudget = { total_tokens: number; output_reserve: number };

/** Include every serialized field, including the estimate itself and duplicated proof. */
function fitsEvidenceResponse(response: ToolExecuteResponse, budget: EvidenceBudget): boolean {
  const report = response.metadata?.budget as Record<string, unknown> | undefined;
  if (report) {
    report.estimatedInputTokens = 0;
    for (let i = 0; i < 4; i++) {
      const estimate = estimateTextTokens(JSON.stringify(response));
      if (report.estimatedInputTokens === estimate) break;
      report.estimatedInputTokens = estimate;
    }
  }
  return (
    estimateTextTokens(JSON.stringify(response)) <= budget.total_tokens - budget.output_reserve
  );
}

function boundedEvidenceFailure(
  response: ToolExecuteResponse,
  budget: EvidenceBudget,
  kind: 'story' | 'relations' = 'story',
): ToolExecuteResponse {
  if (fitsEvidenceResponse(response, budget)) return response;
  const refusal = {
    title: '查询不可用',
    output: '预算不足，未交付依据。',
    metadata: {
      ok: false,
      reason: 'evidence-budget-insufficient',
      narrativeReadUsage: unavailableNarrativeReadUsage(kind, 'evidence-budget-insufficient'),
    },
  };
  if (fitsEvidenceResponse(refusal, budget)) return refusal;
  throw new Error('evidence-budget-insufficient-for-response');
}

export type RetrievalChannelId = 'fts' | 'sqlite-vec' | 'sdk-nwm' | 'onnx-rerank';

export interface QueryStoryChannelSummary {
  channels: RetrievalChannelId[];
  degradedReasons: string[];
}

/**
 * Pure helper summarizing which retrieval channels actually participated in a `query_story`
 * call and why any optional channel degraded (WS-4 observability — no black-box fallback).
 */
export function summarizeQueryStoryChannels(input: {
  hits: ReadonlyArray<Pick<EntryHit, 'vecDistance'>>;
  retrievalDiagnostics: {
    embeddingCalls: number;
    embeddingReuses: number;
    fallbacks: readonly string[];
    rerank: readonly string[];
    rerankTrace?: ReadonlyArray<{ state?: string; reason?: string; returnedScores?: number }>;
  };
  sdkStatus: SdkNwmQueryStatus;
  backgroundRefreshErrorCode?: string;
}): QueryStoryChannelSummary {
  const channels: RetrievalChannelId[] = ['fts'];
  const degradedReasons: string[] = [];
  const pushReason = (reason: string) => {
    if (reason && !degradedReasons.includes(reason)) degradedReasons.push(reason);
  };

  const vectorFallbacks = input.retrievalDiagnostics.fallbacks.filter((f) => f.includes('vector'));
  const vecRan =
    vectorFallbacks.length === 0 &&
    (input.retrievalDiagnostics.embeddingCalls > 0 ||
      input.retrievalDiagnostics.embeddingReuses > 0 ||
      input.hits.some((h) => h.vecDistance != null));
  if (vecRan) {
    channels.push('sqlite-vec');
  } else if (vectorFallbacks.length > 0) {
    for (const reason of vectorFallbacks) pushReason(reason);
  } else {
    pushReason('sqlite-vec:inactive');
  }

  for (const fallback of input.retrievalDiagnostics.fallbacks) {
    if (!fallback.includes('vector')) pushReason(fallback);
  }

  if (input.sdkStatus.state === 'ready') {
    channels.push('sdk-nwm');
  } else if (input.sdkStatus.state === 'disabled') {
    pushReason('sdk-nwm:disabled');
  } else {
    pushReason(`sdk-nwm:${input.sdkStatus.state}:${input.sdkStatus.reason}`);
  }
  if (input.backgroundRefreshErrorCode) {
    pushReason(`sdk-nwm-bg:${input.backgroundRefreshErrorCode}`);
  }

  const rerankTraces = input.retrievalDiagnostics.rerankTrace ?? [];
  const rerankApplied =
    rerankTraces.some(
      (t) => (t.returnedScores ?? 0) > 0 || t.state === 'applied' || t.state === 'ok',
    ) || input.retrievalDiagnostics.rerank.some((r) => r === 'applied' || r === 'reranked');
  if (rerankApplied) {
    channels.push('onnx-rerank');
  } else {
    for (const r of input.retrievalDiagnostics.rerank) {
      pushReason(`rerank:${r}`);
    }
    for (const t of rerankTraces) {
      if (t.reason) pushReason(`rerank:${t.reason}`);
    }
  }

  return { channels, degradedReasons };
}

export const queryStoryHandler: ToolHandler = async (ctx) => {
  const { params, projectDir, abort } = ctx;
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  const requestedBudget = readEvidenceBudgetSchema.safeParse(params);
  const budget = requestedBudget.success
    ? requestedBudget.data
    : readEvidenceBudgetSchema.parse({});
  try {
    const parsed = closureStoryQuerySchema.parse(params);
    readEvidenceBudgetSchema.parse(parsed);
    if (!projectId) throw new Error('project-not-registered');
    const scope = await NarrativeReadScope.open(projectId, ctx);
    const eligibleEntryIds = await scope.prepareEntries();
    if (parsed.action === 'expand') {
      if (!parsed.evidence_handle) throw new Error('evidence-handle-required');
      const response = (
        expanded: Awaited<ReturnType<typeof expandEvidence>>,
      ): ToolExecuteResponse => ({
        title: '展开来源依据',
        output: expanded.output,
        metadata: {
          ok: true,
          ...expanded,
          budget: { ...budget, outputReserved: budget.output_reserve },
          narrativeReadUsage: storyNarrativeReadUsage(
            scope,
            undefined,
            [parsed.evidence_handle!.entryId],
            expanded.truncated ? ['parent-window-truncated'] : [],
          ),
          completeness: expanded.truncated ? 'partial' : 'complete-parent-window',
        },
      });
      const expanded = await expandEvidence(parsed.evidence_handle, scope, budget, (candidate) =>
        fitsEvidenceResponse(response(candidate), budget),
      );
      const result = response(expanded);
      if (!fitsEvidenceResponse(result, budget))
        throw new Error('evidence-expansion-budget-insufficient');
      ctx.assertSourceOccurrenceDelivery = () => scope.assertSourcesCurrent?.();
      return result;
    }
    const query = parsed.query.trim();
    if (!query) throw new Error('query-required');
    return await withSdkNwmStoryChannel(
      { scope, query, topK: Math.min(100, Math.max(parsed.k, 20)) },
      async (sdk) => {
        const rows = getDb()
          .prepare(`SELECT entry_id, name FROM closure_entry WHERE project_id = ?
      AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id`)
          .all(projectId, JSON.stringify(eligibleEntryIds)) as Array<{
          entry_id: string;
          name: string;
        }>;
        const identities = rows.map((row) => ({
          entryId: row.entry_id,
          name: row.name,
          aliases: [] as string[],
        }));
        if (
          scope.planning ||
          scope.boundedAuthor ||
          (scope.context.h.kind === 'chapter-bounded' && scope.context.pov.kind === 'author')
        ) {
          const doc = readNativeChapterProjectDocumentWithSha(projectDir).doc;
          const cards = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
          let cardSchema: ReturnType<typeof readCardSchemaOptionalSync> | null = null;
          try {
            cardSchema = readCardSchemaOptionalSync(projectDir);
          } catch {
            cardSchema = null;
          }
          const customTableSnapshots = scope.getCustomTableSnapshots?.(cards, cardSchema);
          for (const raw of cards) {
            if (!raw || typeof raw !== 'object') continue;
            const resolved =
              scope.planning && scope.effectiveRatingTrack.allowAdult && !customTableSnapshots
                ? (raw as Record<string, unknown>)
                : resolveAssetCardForReadContext(
                    raw,
                    scope.context,
                    scope.chapterOrdinalById,
                    cardSchema,
                    {
                      effectiveRatingTrack: scope.effectiveRatingTrack.track,
                      customTableSnapshots,
                    },
                  );
            if (!resolved) continue;
            const card = resolved as {
              id?: unknown;
              aliases?: unknown;
              basics?: { aliases?: unknown };
              identity?: { aliases?: unknown };
            };
            const identity = identities.find((item) => item.entryId === card.id);
            if (identity)
              identity.aliases = [
                ...new Set(
                  [card.identity?.aliases, card.basics?.aliases, card.aliases].flatMap((aliases) =>
                    Array.isArray(aliases)
                      ? aliases.filter((value): value is string => typeof value === 'string')
                      : [],
                  ),
                ),
              ];
          }
        }
        const lexical = resolveRetrievalNames(query, identities);
        const session = ctx.retrievalQuerySession ?? new RetrievalQuerySession();
        const native = ctx.nativeTurnReference;
        const rerankIdentity =
          session.rerankIdentity ??
          (native
            ? {
                projectId,
                requestId: native.originalRequestId,
                logicalQueryId: native.toolOccurrence?.callId ?? native.originalRequestId,
                priority: 'foreground' as const,
                signal: abort,
              }
            : undefined);
        const rerankEvidence = new Map<string, RerankEvidence>();
        const bodies = getDb()
          .prepare(
            'SELECT entry_id,body_text,name,entry_type,source_kind,visibility,chapter_id FROM closure_entry WHERE project_id=? AND entry_id IN (SELECT value FROM json_each(?))',
          )
          .all(projectId, JSON.stringify(eligibleEntryIds)) as Array<{
          entry_id: string;
          body_text: string;
          name: string;
          entry_type?: string;
          source_kind?: string | null;
          visibility?: string | null;
          chapter_id?: string | null;
        }>;
        for (const row of bodies) {
          const proof = scope.proofs.get(row.entry_id);
          // Current material bytes and retained coverage do not establish reliable OCR text.
          if (proof?.byteStatus !== 'verified-current' || proof.materialExtraction) continue;
          const sourceRevision = proof.sourceRef?.revision ?? proof.sourceInput?.settingFile.sha256;
          if (!sourceRevision) continue;
          const effectiveBody = scope.redactedEntryBody?.(row.entry_id) ?? row.body_text;
          const match = findEvidenceMatch(effectiveBody, query);
          rerankEvidence.set(row.entry_id, {
            candidateId: row.entry_id,
            sourceRevision,
            textKind: 'text',
            body: effectiveBody,
            metadata: row.name,
            sourceStart: proof.charStart ?? 0,
            primarySpan: match
              ? { start: match.found.index, end: match.found.index + match.found[0].length }
              : { start: 0, end: effectiveBody.length },
          });
        }
        let archiveSelection: { basis: unknown; assertCurrent: () => void } | undefined;
        const rawHits = await searchClosure(projectId, query, {
          entryType: parsed.entry_type,
          status: parsed.status,
          visibility: parsed.visibility,
          k: parsed.k,
          eligibleEntryIds,
          coveredEntries: scope.coveredEntries,
          effectiveRatingTrack: scope.effectiveRatingTrack.track,
          signal: sdk.signal,
          querySession: session,
          sdkNwm: sdk.selection,
          lexicalQueries: lexical.variants,
          revalidate: () => scope.revalidate(),
          rerankIdentity,
          rerankEvidence,
          onArchiveSelection: (basis, assertCurrent) => {
            archiveSelection = { basis, assertCurrent };
          },
        });
        const baseHits = rawHits.filter((hit) => {
          const redacted = scope.redactedEntryBody?.(hit.entryId);
          if (redacted === undefined) return true;
          // If a card only matched a future-redacted field via lexical text, omit it rather than leaking existence.
          if (hit.vecDistance == null && !findEvidenceMatch(redacted, query)) return false;
          return true;
        });
        const threeWayMerged = mergeThreeWayHitsIntoStoryHits({
          projectId,
          existingHits: baseHits,
          threeWay: sdk.threeWay,
          candidateRows: bodies,
          maxHits: parsed.k,
        });
        const hits = threeWayMerged.hits;
        if (scope.context.pov.kind === 'character' && sdk.threeWay?.hits.length) {
          for (const twHit of sdk.threeWay.hits) {
            if (twHit.metadata?.epistemicBelief !== true || scope.proofs.has(twHit.id)) continue;
            const rev =
              typeof twHit.metadata.contentHash === 'string'
                ? twHit.metadata.contentHash
                : twHit.id;
            scope.proofs.set(twHit.id, {
              entryId: twHit.id,
              label: 'eligible',
              byteStatus: 'verified-current',
              domain: 'character-belief',
              indexHash: rev,
              charStart: 0,
              charEnd: twHit.text.length,
              sourceRef: {
                work: { namespace: 'project', registryId: projectId, workId: scope.context.workId },
                domain: 'world-generation',
                sourceId: twHit.id,
                revision: rev,
              },
            });
          }
        }
        await scope.revalidate();
        const referenceGaps = Object.entries(scope.diagnostics.exclusions)
          .filter(([reason]) => reason.startsWith('material-') || reason.startsWith('setting-'))
          .slice(0, 8);
        const referenceGapFooter = referenceGaps.length
          ? `\n\n来源缺口: ${referenceGaps.map(([reason, count]) => `${reason} (${count})`).join('；')}`
          : '';
        const unstartedOptionalSdk =
          sdk.status.state === 'unavailable' && sdk.status.reason === 'runtime-not-started';
        let bgRefreshDiag: ReturnType<typeof getSdkNwmBackgroundRefreshDiagnostic>;
        try {
          bgRefreshDiag = getSdkNwmBackgroundRefreshDiagnostic?.(projectDir);
        } catch {
          bgRefreshDiag = undefined;
        }
        const channelSummary = summarizeQueryStoryChannels({
          hits,
          retrievalDiagnostics: session.diagnostics,
          sdkStatus: sdk.status,
          ...(bgRefreshDiag?.state === 'failed' && bgRefreshDiag.errorCode
            ? { backgroundRefreshErrorCode: bgRefreshDiag.errorCode }
            : {}),
        });
        const channelFooter =
          `\n_检索通道: ${channelSummary.channels.join(' + ')}` +
          `${channelSummary.degradedReasons.length ? `（降级: ${channelSummary.degradedReasons.slice(0, 4).join(', ')}）` : ''}_`;
        const sdkMissFooter =
          sdk.status.state === 'index-required' || sdk.status.state === 'unavailable'
            ? `\n\n图检索: ${sdk.status.state} (${sdk.status.reason})；本次仅交付既有检索的合格依据。`
            : '';
        let response: ToolExecuteResponse | undefined;
        let archiveProjection: unknown;
        for (let count = hits.length; count >= 0 && !response; count--) {
          for (const maxWindowChars of [1000, 512, 256, 128, 64, 32]) {
            const assembly = assembleEvidence(
              hits.slice(0, count),
              query,
              scope,
              budget,
              renderReadContextFooter(scope.context) + channelFooter + referenceGapFooter,
              maxWindowChars,
            );
            const { output: _assemblyOutput, ...assemblyMeta } = assembly;
            const omissions = [
              ...assembly.omissions,
              ...hits
                .slice(count)
                .map((hit) => ({ entryId: hit.entryId, reason: 'total-token-budget' })),
            ];
            const omitted = omissions.filter((item) => item.reason !== 'duplicate-span').length;
            const budgetOmitted = omissions.filter(
              (item) => item.reason === 'total-token-budget',
            ).length;
            const candidate: ToolExecuteResponse = {
              title: `查找依据: ${query.slice(0, 40)}`,
              output: assembly.hits.length
                ? assembly.output
                : (budgetOmitted
                    ? '预算内无法交付匹配依据，请增加依据预算。'
                    : omitted || Object.keys(scope.diagnostics.exclusions).length
                      ? '当前范围内没有可交付的合格证据；存在未核实或范围外来源。'
                      : `未找到与“${query}”相关的条目。`) +
                  channelFooter +
                  referenceGapFooter +
                  sdkMissFooter,
              metadata: {
                ok: true,
                count: assembly.hits.length,
                ...assemblyMeta,
                omissions,
                lexical,
                budget: { ...assembly.budget, omitted: budgetOmitted },
                completeness: omitted ? 'partial' : 'selected-candidates',
                narrativeEligibility: Object.fromEntries(
                  [...scope.proofs]
                    .filter(([id]) => assembly.hits.some((hit) => hit.entryId === id))
                    .map(([id, proof]) => [id, proof.label]),
                ),
                sourceEvidence: Object.fromEntries(
                  assembly.hits.map((hit) => {
                    const proof = scope.proofs.get(hit.entryId)!;
                    return [
                      hit.entryId,
                      {
                        status: proof.byteStatus,
                        sourceRef: proof.sourceRef,
                        sourceInput: proof.sourceInput,
                        reason: proof.sourceReason,
                        sourceRepresentation: proof.sourceRepresentation,
                        materialExtraction: proof.materialExtraction,
                        settingLinks: proof.settingLinks,
                      },
                    ];
                  }),
                ),
                diagnostics: {
                  qualification: scope.diagnostics,
                  retrieval: session.diagnostics,
                  channels: channelSummary.channels,
                  degradedReasons: channelSummary.degradedReasons,
                  ...(bgRefreshDiag ? { sdkNwmBackgroundRefresh: bgRefreshDiag } : {}),
                  ...(sdk.threeWay
                    ? {
                        threeWayOrthogonal: {
                          hitCount: sdk.threeWay.hits.length,
                          mergedCount: threeWayMerged.mergedCount,
                          ...sdk.threeWay.diagnostics,
                        },
                      }
                    : {}),
                  ...(!unstartedOptionalSdk ? { sdkNwm: sdk.status } : {}),
                },
                narrativeReadUsage: storyNarrativeReadUsage(
                  scope,
                  assembly.hits.length > 0 && unstartedOptionalSdk ? undefined : sdk,
                  assembly.hits.map((hit) => hit.entryId),
                  omissions
                    .filter((item) => item.reason !== 'duplicate-span')
                    .map((item) => item.reason),
                ),
                readContext: {
                  h: scope.context.h,
                  t: scope.context.t,
                  pov: scope.context.pov,
                  contextSha256: scope.context.contextSha256,
                },
              },
            };
            if (fitsEvidenceResponse(candidate, budget)) {
              response = candidate;
              // Request-local expansion locators are requalified by the current
              // producer; retain the actual semantic windows and source basis.
              archiveProjection = {
                hits: assembly.hits,
                omissions,
                lexical,
                entries: assembly.entries.map(({ handle, ...entry }) => {
                  if (!handle) return entry;
                  const { contextSha256: _context, ...sourceHandle } = handle;
                  return { ...entry, handle: sourceHandle };
                }),
                budget: candidate.metadata?.budget,
                completeness: candidate.metadata?.completeness,
                narrativeEligibility: candidate.metadata?.narrativeEligibility,
                evidence: assembly.hits.map((hit) => {
                  const proof = scope.proofs.get(hit.entryId)!;
                  return {
                    entryId: hit.entryId,
                    sourceRef: proof.sourceRef,
                    byteStatus: proof.byteStatus,
                    label: proof.label,
                    domain: proof.domain,
                    reason: proof.sourceReason,
                    sourceRepresentation: proof.sourceRepresentation,
                    materialExtraction: proof.materialExtraction,
                    settingLinks: proof.settingLinks,
                    acceptedDisclosure: proof.acceptedDisclosure,
                    charStart: proof.charStart,
                    charEnd: proof.charEnd,
                  };
                }),
              };
              break;
            }
          }
        }
        if (!response) throw new Error('evidence-budget-insufficient-for-response');
        await scope.revalidate();
        scope.assertSourcesCurrent?.();
        sdk.selection?.assertCurrent();
        ctx.assertSourceOccurrenceDelivery = () => {
          scope.assertSourcesCurrent?.();
          sdk.selection?.assertCurrent();
        };
        if (
          !archiveSelection ||
          Object.keys(scope.diagnostics.exclusions).length ||
          [...scope.proofs.values()].some((proof) => proof.byteStatus !== 'verified-current')
        )
          return response;
        const selection = archiveSelection;
        return researchArchiveRead(
          ctx,
          'query_story',
          response,
          'qualified-story-evidence:v2',
          {
            selection: selection.basis,
            qualification: scope.archiveReadBasis(),
            projection: archiveProjection,
          },
          () => {
            selection.assertCurrent();
            scope.assertArchiveSourcesCurrent();
          },
          (qualified) => fitsEvidenceResponse(qualified, budget),
        );
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: message, projectId }, 'query_story failed');
    return boundedEvidenceFailure(
      {
        title: '查找依据',
        output: abort.aborted ? '检索已取消，未交付证据。' : `本次检索不可用: ${message}`,
        metadata: {
          ok: false,
          count: 0,
          hits: [],
          error: message,
          reason: abort.aborted ? 'cancelled' : 'retrieval-unavailable',
          narrativeReadUsage: unavailableNarrativeReadUsage(
            'story',
            abort.aborted ? 'cancelled' : 'retrieval-unavailable',
          ),
        },
      },
      budget,
    );
  }
};

// ── Story 6.4 D2：query_relations 图遍历召回臂（mirror query_story，通用工具）──
//
// 图遍历召回「结构关联但语义不相似」条目（补 query_story 语义盲区）。seed→N-hop 递归 CTE
// （relationRetrieval.searchRelations）。mirror queryStoryHandler「never throws」+ toolExecution channel。
// 范式判据：递归 CTE 纯代码；消费者裁判（retrieval/Writer/Reviewer）归各 LLM。

/** Render relation hits as Markdown（mirror formatHitsForLlm，但 relevance 换成结构维度）。 */
export function formatRelationHits(
  hits: Array<RelationHit & { derivation?: RelationDerivationQualification }>,
): string {
  if (hits.length === 0) return '未找到结构关联条目。';
  return hits
    .map((h) => {
      const body = truncate(h.bodyText ?? '', BODY_CAP);
      const rel = `_关系: ${h.relationType} · hop=${h.depth}_`;
      const derivation = h.derivation
        ? `\n_来源资格：${
            h.derivation.status === 'current'
              ? '已核对当前作者参考关系的派生记录；历史事实仍未经核实'
              : h.derivation.status === 'stale'
                ? '派生记录已过时，需重新同步；历史事实未经核实'
                : '派生来源尚未核实；历史事实未经核实'
          }。_`
        : '';
      return `## ${h.name} (${h.entryType})\n${body}\n${rel}${derivation}`;
    })
    .join('\n\n');
}

export const queryRelationsHandler: ToolHandler = async (ctx) => {
  const { params, projectDir, abort } = ctx;
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  const requestedBudget = readEvidenceBudgetSchema.safeParse(params);
  const budget = requestedBudget.success
    ? requestedBudget.data
    : readEvidenceBudgetSchema.parse({});
  try {
    const parsed = relationQuerySchema.parse(params);
    if (!projectId) throw new Error('project-not-registered');
    const scope = await NarrativeReadScope.open(projectId, ctx);
    readEvidenceBudgetSchema.parse(params);
    if (!scope.planning) {
      if (parsed.relation_type !== undefined || parsed.visibility !== undefined)
        throw new Error(
          'unsupported-source-graph-filter:relation_type/visibility-require-author-plan',
        );
      const graph = await searchQualifiedWorldRelations(
        projectId,
        parsed.seed_entry_id,
        ctx,
        parsed,
      );
      const delivered: typeof graph.hits = [];
      const response = (selected: typeof graph.hits): ToolExecuteResponse => {
        const used = new Set(selected.flatMap((hit) => hit.supportingPatchIds));
        const support = graph.support.filter((patch) => used.has(patch.id));
        const supportWitnesses = Object.fromEntries(
          [...graph.supportWitnesses].filter(([id]) => used.has(id)),
        );
        const omitted = graph.hits.length - selected.length;
        const partial = graph.diagnostics.truncated || omitted > 0;
        const footer = `${renderReadContextFooter(scope.context)}\n_以下是来源记录与显式引用路径；认知是角色信念，共现不构成关系，计划不构成事件。_${partial ? '\n遍历或交付预算导致遗漏，结果不完整。' : ''}`;
        return {
          title: '查找来源关联',
          output: [
            ...selected.map((hit) =>
              JSON.stringify({
                ...hit,
                support: support
                  .filter((patch) => hit.supportingPatchIds.includes(patch.id))
                  .map((patch) => ({ patch, witness: supportWitnesses[patch.id] })),
              }),
            ),
            footer,
          ].join('\n'),
          metadata: {
            ok: true,
            count: selected.length,
            hits: selected,
            support,
            supportWitnesses,
            diagnostics: graph.diagnostics,
            completeness: partial ? 'partial-unverified' : graph.completeness,
            sourceCompleteness: graph.sourceCompleteness,
            narrativeReadUsage: narrativeReadUsage('relations', scope.context, {
              status:
                partial || graph.completeness !== 'qualified-sources' ? 'partial' : 'available',
              assertionCount: support.length,
              gaps: [
                ...(partial ? ['relation-work-or-delivery-limit'] : []),
                ...(graph.sourceCompleteness !== 'qualified-sources'
                  ? ['source-qualification-incomplete']
                  : []),
              ],
            }),
            budget: { ...budget, outputReserved: budget.output_reserve, omitted },
            stage: 'prepared-preview',
            semanticVerification: 'unverified',
            modelDelivery: 'not-observed',
          },
        };
      };
      for (const hit of graph.hits)
        if (fitsEvidenceResponse(response([...delivered, hit]), budget)) delivered.push(hit);
      const result = response(delivered);
      if (!fitsEvidenceResponse(result, budget))
        throw new Error('evidence-budget-insufficient-for-response');
      await scope.revalidate();
      graph.assertSupportingSourcesCurrent();
      ctx.assertSourceOccurrenceDelivery = graph.assertSupportingSourcesCurrent;
      if (graph.sourceCompleteness !== 'qualified-sources' || graph.diagnostics.truncated)
        return result;
      return researchArchiveRead(
        ctx,
        'query_relations',
        result,
        'qualified-source-relation-query:v1',
        {
          hits: graph.hits,
          support: graph.support,
          witnesses: [...graph.supportWitnesses],
          qualification: scope.archiveReadBasis(),
        },
        () => {
          scope.assertArchiveSourcesCurrent();
          graph.assertArchiveSupportingSourcesCurrent();
        },
        (qualified) => fitsEvidenceResponse(qualified, budget),
      );
    }
    const eligible = await scope.prepareEntries();
    const relationIndex = await qualifyRelationGraphIndex(scope);
    const aliases = relationEntryAliases(projectId, eligible);
    const { hits, diagnostics } = searchRelations(projectId, parsed.seed_entry_id, {
      depth: parsed.depth,
      budget: parsed.budget,
      relationType: parsed.relation_type,
      visibility: parsed.visibility,
      signal: abort,
      eligibleEntryIds: new Set(eligible),
      planning: scope.planning,
      entryAliases: aliases,
      graphQualifications: relationIndex.qualifications,
    });
    if (diagnostics.error) throw new Error(diagnostics.error);
    await scope.revalidate();
    const selected: typeof hits = [];
    const response = (delivered: typeof hits): ToolExecuteResponse => {
      const omitted = hits.length - delivered.length;
      const partial = diagnostics.truncated || omitted > 0;
      const materialization = relationIndex.materialization;
      const settingPaths = delivered
        .map((hit) => hit.settingLinkDerivation)
        .filter((value): value is RelationDerivationQualification => value !== undefined);
      const seedQualification = relationIndex.settingLinks.documentQualifications.get(
        aliases.get(parsed.seed_entry_id) ?? parsed.seed_entry_id,
      );
      if (seedQualification) settingPaths.push(seedQualification);
      const settingMaterialization =
        settingPaths.find((value) => value.status === 'stale') ??
        settingPaths.find((value) => value.status === 'unverified') ??
        settingPaths[0] ??
        relationIndex.settingLinks.empty;
      const status =
        materialization.status === 'current'
          ? '已核对当前图的派生记录'
          : materialization.status === 'stale'
            ? '记录已过时'
            : '来源尚未核实；空结果不证明当前关系图为空';
      const footer = `_作者关系图物化：${status}；历史事实未经核实。结构关联是作者设计参考；共现与计划不代表已发生事实。${partial ? '遍历或交付预算导致遗漏，结果不完整。' : ''}_`;
      return {
        title: '查找关联',
        output: `${formatRelationHits(delivered)}\n\n${footer}`,
        metadata: {
          ok: true,
          count: delivered.length,
          hits: delivered,
          diagnostics,
          sourceQualification: scope.diagnostics,
          relationMaterialization: materialization,
          settingLinkMaterialization: settingMaterialization,
          narrativeReadUsage: narrativeReadUsage('relations', scope.context, {
            status:
              partial ||
              materialization.status !== 'current' ||
              settingMaterialization.status !== 'current'
                ? 'partial'
                : 'available',
            gaps: [
              ...(partial ? ['relation-work-or-delivery-limit'] : []),
              ...(materialization.status !== 'current'
                ? ['relation-materialization-unverified']
                : []),
              ...(settingMaterialization.status !== 'current'
                ? ['setting-link-materialization-unverified']
                : []),
            ],
          }),
          completeness: partial
            ? 'partial'
            : materialization.status === 'current'
              ? 'selected-candidates'
              : 'unverified-materialization',
          budget: { ...budget, outputReserved: budget.output_reserve, omitted },
          domain: 'author-plan-reference',
          semanticVerification: 'unverified',
          modelDelivery: 'not-observed',
        },
      };
    };
    for (const hit of hits)
      if (fitsEvidenceResponse(response([...selected, hit]), budget)) selected.push(hit);
    const result = response(selected);
    if (!fitsEvidenceResponse(result, budget))
      throw new Error('evidence-budget-insufficient-for-response');
    await scope.revalidate();
    scope.assertSourcesCurrent?.();
    relationIndex.assertCurrent();
    ctx.assertSourceOccurrenceDelivery = () => {
      scope.assertSourcesCurrent?.();
      relationIndex.assertCurrent();
    };
    if (
      diagnostics.truncated ||
      relationIndex.materialization.status !== 'current' ||
      relationIndex.settingLinks.coverage.status !== 'current'
    )
      return result;
    return researchArchiveRead(
      ctx,
      'query_relations',
      result,
      'qualified-author-relation-query:v1',
      {
        hits,
        diagnostics,
        qualification: scope.archiveReadBasis(),
        materialization: relationIndex.materialization,
        settings: relationIndex.settingLinks.bases,
      },
      () => {
        scope.assertArchiveSourcesCurrent();
        relationIndex.assertCurrent();
      },
      (qualified) => fitsEvidenceResponse(qualified, budget),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return boundedEvidenceFailure(
      {
        title: '查找关联',
        output: abort.aborted ? '关联查询已取消。' : `关联查询不可用: ${message}`,
        metadata: {
          ok: false,
          count: 0,
          hits: [],
          error: message,
          reason: abort.aborted ? 'cancelled' : 'relation-unavailable',
          narrativeReadUsage: unavailableNarrativeReadUsage(
            'relations',
            abort.aborted ? 'cancelled' : 'relation-unavailable',
          ),
        },
      },
      budget,
      'relations',
    );
  }
};
