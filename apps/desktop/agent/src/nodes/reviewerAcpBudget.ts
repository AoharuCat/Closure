import {
  DEFAULT_REVIEWER_ACP_MAX_BYTES,
  isAntigravityAcpModelRef,
  resolveModelInfo,
  truncateUtf8HeadTail,
  utf8ByteLength,
  type ModelRef,
  type NativeReadContext,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { resolveContextWindowTokens } from '../context/tokenEstimator';
import type { RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import { assignmentContextWindowTokens, resolveTaskModel } from '../runtime/taskModelRouting';
import { registry } from '../tool/registry';
import { getDepictionExposurePort, type PostWriteSimilarityPair } from './depictionExposurePort';

export const REVIEWER_ACP_HARD_BYTE_CAP = Math.min(DEFAULT_REVIEWER_ACP_MAX_BYTES, 120_000);
const HTTP_MEMORY_MAX_CHARS = 200_000;
const HTTP_MEMORY_MIN_CHARS = 24_000;
const RECENT_SUMMARY_CAP = 10;
const TOP_PAIR_CAP = 8;

type ModelRefLike = { keyId?: string; modelId?: string; protocol?: string };
export type ReviewerTruncatedSegment = 'recentSummaries' | 'topSimilarityPairs' | 'draftText';

export interface ReviewerAcpBudgetInput {
  draftText: string;
  topSimilarityPairsBlock: string;
  recentSummariesBlock: string;
  basePromptBytes?: number;
  acpEnabled: boolean;
  maxUtf8Bytes?: number;
  contextWindowTokens?: number;
}

export interface ReviewerAcpBudgetResult {
  draftText: string;
  topSimilarityPairsBlock: string;
  recentSummariesBlock: string;
  memoryWindowMarkdown: string;
  acpBudgetApplied: boolean;
  totalUtf8Bytes: number;
  truncatedSegments: ReviewerTruncatedSegment[];
  contextWindowTokens: number;
}

function readAcpFlag(artifacts?: Record<string, unknown>): boolean | undefined {
  const raw = artifacts?.['acp_byte_budget'];
  if (typeof raw === 'boolean') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const enabled = (raw as { enabled?: unknown }).enabled;
    if (typeof enabled === 'boolean') return enabled;
  }
  return undefined;
}

function hydrateProtocol(modelRef: ModelRefLike): ModelRefLike {
  if (typeof modelRef.protocol === 'string' && modelRef.protocol.trim()) return modelRef;
  const keyId = typeof modelRef.keyId === 'string' ? modelRef.keyId.trim() : '';
  if (!keyId) return modelRef;
  const hit = [resolveTaskModel('multi-review'), resolveTaskModel('review-judge')].find(
    (s) => s?.keyId === keyId && typeof s.protocol === 'string' && s.protocol.trim(),
  );
  return hit ? { ...modelRef, protocol: hit.protocol } : modelRef;
}

/** Determine whether L1 reviewers should enforce the <= 120 KB UTF-8 ACP budget. */
export function isReviewerAcpByteBudgetEnabled(
  run?: RunSnapshot,
  initialArtifacts?: Record<string, unknown>,
  explicitOverride?: boolean,
  modelRef?: ModelRefLike,
): boolean {
  if (typeof explicitOverride === 'boolean') return explicitOverride;
  const ov =
    run?.artifacts?.['reviewer_acp_byte_budget'] ?? initialArtifacts?.['reviewer_acp_byte_budget'];
  if (typeof ov === 'boolean') return ov;
  if (modelRef !== undefined) return isAntigravityAcpModelRef(hydrateProtocol(modelRef));
  const slot = resolveTaskModel('multi-review') ?? resolveTaskModel('review-judge');
  if (slot !== undefined) return isAntigravityAcpModelRef(slot);
  return readAcpFlag(run?.artifacts) ?? readAcpFlag(initialArtifacts) ?? false;
}

/** Resolve verified context window tokens for HTTP reviewer slots. */
export function resolveReviewerContextWindowTokens(
  modelRef?: Pick<ModelRef, 'modelId'>,
  overrideTokens?: number,
): number {
  if (typeof overrideTokens === 'number' && Number.isInteger(overrideTokens) && overrideTokens > 0)
    return overrideTokens;
  const fromSlot = assignmentContextWindowTokens(
    resolveTaskModel('multi-review') ?? resolveTaskModel('review-judge'),
  );
  if (fromSlot !== undefined) return fromSlot;
  const fromModel = modelRef?.modelId
    ? resolveModelInfo(modelRef.modelId).limits?.contextWindow
    : undefined;
  return typeof fromModel === 'number' && Number.isInteger(fromModel) && fromModel > 0
    ? fromModel
    : resolveContextWindowTokens(undefined);
}

const joinMemoryWindow = (topBlock: string, sumBlock: string): string => {
  const parts = [topBlock.trim(), sumBlock.trim()].filter(Boolean);
  return parts.length > 0
    ? `【跨章复审记忆窗（Cross-Chapter Reviewer Memory Window）】\n${parts.join('\n\n')}`
    : '';
};

/** Priority-ordered reviewer budget: draftText > Top-K similarity pairs > recent 5-10 summaries. */
export function applyReviewerAcpBudget(input: ReviewerAcpBudgetInput): ReviewerAcpBudgetResult {
  const contextWindowTokens = resolveReviewerContextWindowTokens(
    undefined,
    input.contextWindowTokens,
  );
  const truncatedSegments: ReviewerTruncatedSegment[] = [];
  let draftText = input.draftText;
  let topBlock = input.topSimilarityPairsBlock.trim();
  let sumBlock = input.recentSummariesBlock.trim();
  const baseBytes = Math.max(0, input.basePromptBytes ?? 0);

  if (!input.acpEnabled) {
    const cap = Math.min(
      HTTP_MEMORY_MAX_CHARS,
      Math.max(HTTP_MEMORY_MIN_CHARS, Math.floor(contextWindowTokens * 0.25)),
    );
    if (sumBlock.length > cap) {
      sumBlock = `${sumBlock.slice(0, cap)}\n…（摘要已按窗口上限裁剪）`;
      truncatedSegments.push('recentSummaries');
    }
    const md = joinMemoryWindow(topBlock, sumBlock);
    return {
      draftText,
      topSimilarityPairsBlock: topBlock,
      recentSummariesBlock: sumBlock,
      memoryWindowMarkdown: md,
      acpBudgetApplied: false,
      totalUtf8Bytes: baseBytes + utf8ByteLength(draftText) + utf8ByteLength(md),
      truncatedSegments,
      contextWindowTokens,
    };
  }

  const hardCap = Math.min(
    input.maxUtf8Bytes && input.maxUtf8Bytes > 0 ? input.maxUtf8Bytes : REVIEWER_ACP_HARD_BYTE_CAP,
    REVIEWER_ACP_HARD_BYTE_CAP,
  );
  const available = Math.max(8_000, hardCap - baseBytes - 128);
  if (utf8ByteLength(draftText) > available) {
    draftText = truncateUtf8HeadTail(
      draftText,
      available,
      '\n…[ACP 正文极值裁剪]…\n',
      0.6,
      0.35,
    ).text;
    truncatedSegments.push('draftText');
    if (topBlock) {
      topBlock = '';
      truncatedSegments.push('topSimilarityPairs');
    }
    if (sumBlock) {
      sumBlock = '';
      truncatedSegments.push('recentSummaries');
    }
  } else {
    let rem = available - utf8ByteLength(draftText);
    if (topBlock && utf8ByteLength(topBlock) > rem) {
      topBlock =
        rem >= 1_200
          ? truncateUtf8HeadTail(topBlock, rem, '\n…[ACP 相似句对照已裁剪]…\n', 0.8, 0.15).text
          : '';
      truncatedSegments.push('topSimilarityPairs');
    }
    rem = Math.max(0, rem - utf8ByteLength(topBlock));
    if (sumBlock && utf8ByteLength(sumBlock) > rem) {
      sumBlock =
        rem >= 1_000
          ? truncateUtf8HeadTail(sumBlock, rem, '\n…[ACP 近章摘要已裁剪]…\n', 0.75, 0.2).text
          : '';
      truncatedSegments.push('recentSummaries');
    }
  }
  const md = joinMemoryWindow(topBlock, sumBlock);
  return {
    draftText,
    topSimilarityPairsBlock: topBlock,
    recentSummariesBlock: sumBlock,
    memoryWindowMarkdown: md,
    acpBudgetApplied: true,
    totalUtf8Bytes: baseBytes + utf8ByteLength(draftText) + utf8ByteLength(md),
    truncatedSegments,
    contextWindowTokens,
  };
}

/** Read-only builder for L1 Cross-Chapter Reviewer Memory Window (zero writes to exposure/Hindsight). */
export async function buildCrossChapterReviewerMemoryWindow(input: {
  run?: RunSnapshot;
  projectPath?: string;
  chapterId: string;
  episodeId?: string;
  draftText: string;
  onStageEntityIds: string[];
  ratingScope: RatingScopeTag;
  artifacts: Record<string, unknown>;
  modelRef?: ModelRefLike;
  readContext?: NativeReadContext;
  signal?: AbortSignal;
}): Promise<{
  budget: ReviewerAcpBudgetResult;
  similarityPairs: PostWriteSimilarityPair[];
  semanticChannelDegraded: boolean;
}> {
  let similarityPairs: PostWriteSimilarityPair[] = [];
  let semanticChannelDegraded = false;
  const port = getDepictionExposurePort();
  if (port && input.projectPath && input.draftText.trim()) {
    try {
      const scan = await port.scanPostWriteSimilarity({
        projectDir: input.projectPath,
        chapterId: input.chapterId,
        draftText: input.draftText,
        onStageEntityIds: input.onStageEntityIds,
        ratingScope: input.ratingScope,
      });
      similarityPairs = scan.topPairs ?? [];
      semanticChannelDegraded = Boolean(scan.semanticChannelDegraded);
    } catch (err) {
      semanticChannelDegraded = true;
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'reviewerAcpBudget: scanPostWriteSimilarity failed',
      );
    }
  }
  const topPairsBlock = similarityPairs.length
    ? `### 前 15–30 章高相似描写对照表（${semanticChannelDegraded ? '纯词面降级检索' : '短向量+词面查重'}）\n${similarityPairs
        .slice(0, TOP_PAIR_CAP)
        .map(
          (p, i) =>
            `${i + 1}. (${p.priorChapterId}${p.entityId ? ` [${p.entityId}]` : ''} · ${(Number.isFinite(p.score) ? p.score : 0).toFixed(2)}) 历史：「${p.priorExcerpt.slice(0, 100)}」 ↔ 本章：「${p.draftExcerpt.slice(0, 100)}」`,
        )
        .join('\n')}`
    : '';
  const rawSums =
    input.artifacts['recent_chapter_summaries'] ?? input.artifacts['chapter_summaries'];
  let rows = Array.isArray(rawSums)
    ? (rawSums as Array<{ episodeId?: string; chapterId?: string; summary?: unknown }>)
    : [];
  if (rows.length === 0 && input.projectPath && input.readContext?.h.kind !== 'unavailable') {
    const tool = registry.get('query_chapter_summary');
    if (tool) {
      try {
        const res = await tool.execute(
          { limit: RECENT_SUMMARY_CAP },
          {
            projectPath: input.projectPath,
            sessionId: input.readContext?.sessionId ?? '',
            abort: input.signal ?? new AbortController().signal,
            ...(input.readContext ? { readContext: input.readContext } : {}),
          },
        );
        const list = (res.metadata as { summaries?: unknown } | undefined)?.summaries;
        if (Array.isArray(list)) rows = list as typeof rows;
      } catch {
        /* graceful empty */
      }
    }
  }
  const allowed =
    input.readContext?.h.kind === 'chapter-bounded'
      ? new Set(
          input.readContext.presentationOrder.orderedEpisodeIds.slice(
            0,
            input.readContext.h.targetOrdinal,
          ),
        )
      : undefined;
  const sumLines = rows.slice(-RECENT_SUMMARY_CAP).flatMap((r) => {
    const id = r.episodeId || r.chapterId || '';
    if (!id || id === input.episodeId || (allowed && !allowed.has(id))) return [];
    const txt =
      typeof r.summary === 'string'
        ? r.summary.trim()
        : r.summary && typeof r.summary === 'object'
          ? JSON.stringify(r.summary).slice(0, 260)
          : '';
    return txt ? [`- ${id}: ${txt.slice(0, 280)}`] : [];
  });
  const budget = applyReviewerAcpBudget({
    draftText: input.draftText,
    topSimilarityPairsBlock: topPairsBlock,
    recentSummariesBlock: sumLines.length
      ? `### 近 5–10 章精炼剧情与描写摘要\n${sumLines.join('\n')}`
      : '',
    acpEnabled: isReviewerAcpByteBudgetEnabled(
      input.run,
      input.artifacts,
      undefined,
      input.modelRef,
    ),
    contextWindowTokens: resolveReviewerContextWindowTokens(
      input.modelRef?.modelId ? { modelId: input.modelRef.modelId } : undefined,
    ),
  });
  return { budget, similarityPairs, semanticChannelDegraded };
}
