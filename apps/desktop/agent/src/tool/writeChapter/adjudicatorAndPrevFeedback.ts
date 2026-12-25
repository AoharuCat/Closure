import {
  collectRelevantDecisions,
  parseAdjudication,
  storyDecisionSchema,
  type AdjudicationSuggestion,
  type ChapterBrief,
  type ChapterChainProjectInput,
} from '@closure/shared-contracts';
import type { RunSnapshotSummary } from '../../contracts/run';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import {
  boundAdjudicatorVarsForAcp,
  isAdjudicatorAcpByteBudgetEnabled,
} from '../../nodes/acpChainBudget';
import type { ToolContext } from '../../types';
import { formatCompactPromptKv } from '../../utils/compactPromptKv';
import { registry } from '../registry';

/**
 * 派发零工具单轮裁决器子 agent（adjudicator-agent），任何失败优雅返回 null 不破链。
 * 可选 `arcContext` 仅在弧审灰区升级时注入；ACP 模式下自动裁剪超长参数防撞单发上限。
 */
export async function dispatchAdjudicator(
  summary: RunSnapshotSummary,
  chapterBrief: ChapterBrief | undefined,
  ctx: ToolContext,
  initialArtifacts: Record<string, unknown>,
  arcContext?: string,
  sceneExecutionContractMarkdown?: string,
  adjudicatorRun?: Parameters<typeof isAdjudicatorAcpByteBudgetEnabled>[0],
): Promise<AdjudicationSuggestion | null> {
  if (!ctx.skillExecutor?.runAgentWithExplicitSystem) return null;

  const allDecisions = (
    (initialArtifacts['story_decisions'] as unknown[] | undefined) ?? []
  ).flatMap((d) => {
    const r = storyDecisionSchema.safeParse(d);
    return r.success ? [r.data] : [];
  });
  const relevantDecisions = [
    ...collectRelevantDecisions(allDecisions, {
      status: 'decided',
      newestFirst: true,
      includeEpisodeScoped: true,
    }).slice(0, 8),
    ...collectRelevantDecisions(allDecisions, {
      status: 'open',
      newestFirst: true,
      includeEpisodeScoped: true,
    }).slice(0, 4),
  ];
  const existingDecisions = formatCompactPromptKv(
    relevantDecisions.map((d) => ({
      id: d.id,
      summary: d.summary,
      status: d.status,
      reason: d.reason,
    })),
  );

  const effectiveContractMarkdown =
    typeof sceneExecutionContractMarkdown === 'string' &&
    sceneExecutionContractMarkdown.trim().length > 0
      ? sceneExecutionContractMarkdown.trim()
      : typeof initialArtifacts['scene_execution_contract_markdown'] === 'string' &&
          initialArtifacts['scene_execution_contract_markdown'].trim().length > 0
        ? initialArtifacts['scene_execution_contract_markdown'].trim()
        : '';
  const adjudicatorBriefPayload = effectiveContractMarkdown
    ? {
        ...(chapterBrief ?? {}),
        sceneExecutionContract: effectiveContractMarkdown,
      }
    : (chapterBrief ?? {});

  const vars = boundAdjudicatorVarsForAcp(
    {
      chapterBrief: formatCompactPromptKv(adjudicatorBriefPayload),
      draftText: summary.draftText ?? '',
      escalateFindings: formatCompactPromptKv(summary.escalateFindings ?? []),
      existingDecisions,
      arcContext: arcContext ?? '',
    },
    isAdjudicatorAcpByteBudgetEnabled(adjudicatorRun, initialArtifacts),
  );

  try {
    const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'adjudicator-agent',
      vars,
      {
        abort: ctx.abort,
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}),
        allowedTools: [],
        maxRounds: 1,
      },
    );
    return parseAdjudication(result.content);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'write_chapter: adjudicator dispatch failed → graceful skip adjudication block',
    );
    return null;
  }
}

export interface PrevEpisodeFeedback {
  auditFindings?: Record<string, unknown>;
  emotionVerifyFeedback?: Record<string, unknown>;
  completenessFeedback?: Record<string, unknown>;
  arcAuditFeedback?: Record<string, unknown>;
}

export async function fetchPrevEpisodeFeedback(
  projectPath: string,
  prevEpisodeId: string,
): Promise<PrevEpisodeFeedback | undefined> {
  const tool = registry.get('feedback_ledger_read');
  if (!tool) {
    return undefined;
  }
  try {
    const result = await executeChainToolCall({
      tool,
      toolId: 'feedback_ledger_read',
      params: { episodeId: prevEpisodeId },
      ctx: {
        sessionId: '',
        projectPath,
        abort: new AbortController().signal,
      },
    });
    const entries = (result.metadata as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(entries)) return undefined;
    const payloadByKey = new Map<string, Record<string, unknown>>();
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      const entry = e as { artifactKey?: unknown; payload?: unknown; corruptPayload?: unknown };
      if (entry.corruptPayload === true) {
        logger.warn(
          { artifactKey: entry.artifactKey },
          'fetchPrevEpisodeFeedback: ledger payload corrupt (bad JSON) → skip (treat as empty)',
        );
        continue;
      }
      if (typeof entry.artifactKey !== 'string') continue;
      if (!entry.payload || typeof entry.payload !== 'object' || Array.isArray(entry.payload))
        continue;
      payloadByKey.set(entry.artifactKey, entry.payload as Record<string, unknown>);
    }
    const feedback: PrevEpisodeFeedback = {};
    const reviewPayload = payloadByKey.get('review.latest');
    if (reviewPayload) feedback.auditFindings = reviewPayload;
    const emotionPayload = payloadByKey.get('emotion_verify_result');
    if (emotionPayload) feedback.emotionVerifyFeedback = emotionPayload;
    const completenessPayload = payloadByKey.get('completeness_verify_result');
    if (completenessPayload) feedback.completenessFeedback = completenessPayload;
    const arcPayload = payloadByKey.get('arc_audit') ?? payloadByKey.get('arc_audit_result');
    if (arcPayload) feedback.arcAuditFeedback = arcPayload;
    return feedback;
  } catch (err) {
    logger.warn(
      { projectPath, prevEpisodeId, err: err instanceof Error ? err.message : String(err) },
      'fetchPrevEpisodeFeedback: feedback_ledger_read failed → graceful undefined',
    );
    return undefined;
  }
}

export async function resolvePrevEpisodeFeedback(
  episodeId: string,
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  projectPath: string,
): Promise<PrevEpisodeFeedback | undefined> {
  if (!Array.isArray(episodeOutlines) || episodeOutlines.length === 0) return undefined;
  const currentOutline = episodeOutlines.find((e) => e?.id === episodeId);
  const currentIndex = currentOutline?.index;
  if (typeof currentIndex !== 'number' || currentIndex <= 0) return undefined;
  const prevEpisodeId = episodeOutlines.find(
    (e) => typeof e?.index === 'number' && e.index === currentIndex - 1,
  )?.id;
  if (!prevEpisodeId) return undefined;
  return fetchPrevEpisodeFeedback(projectPath, prevEpisodeId);
}

export function formatAuditFindingsFromReview(
  payload: Record<string, unknown> | undefined,
): string {
  if (!payload) return '';
  const dimensions = payload.dimensions;
  if (!Array.isArray(dimensions)) return '';
  const findings: Array<Record<string, unknown>> = [];
  for (const dim of dimensions) {
    if (!dim || typeof dim !== 'object') continue;
    const d = dim as { name?: unknown; findings?: unknown };
    if (!Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      if (!f || typeof f !== 'object') continue;
      const finding = f as {
        severity?: unknown;
        quote?: unknown;
        location?: unknown;
        explanation?: unknown;
        subClass?: unknown;
      };
      if (finding.severity !== 'block' && finding.severity !== 'warn') continue;
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      const location = typeof finding.location === 'string' ? finding.location : '';
      const explanation = typeof finding.explanation === 'string' ? finding.explanation : '';
      if (!quote || !location || !explanation) continue;
      const entry: Record<string, unknown> = {
        dimension: typeof d.name === 'string' ? d.name : '',
        severity: finding.severity,
        quote,
        location,
        explanation,
      };
      if (typeof finding.subClass === 'string') entry.subClass = finding.subClass;
      findings.push(entry);
    }
  }
  return findings.length > 0 ? formatCompactPromptKv(findings) : '';
}

export function formatEmotionVerifyFeedback(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const flagsRaw = payload.flags;
  const flags = Array.isArray(flagsRaw)
    ? flagsRaw.filter((f): f is string => typeof f === 'string')
    : [];
  const setpointsRaw = payload.adjustedSetpoints;
  const adjustedSetpoints = Array.isArray(setpointsRaw)
    ? setpointsRaw.filter(
        (s): s is Record<string, unknown> =>
          typeof s === 'object' && s !== null && !Array.isArray(s),
      )
    : [];
  if (flags.length === 0 && adjustedSetpoints.length === 0) return '';
  const out: Record<string, unknown> = { flags };
  if (adjustedSetpoints.length > 0) out.adjustedSetpoints = adjustedSetpoints;
  if (typeof payload.degraded === 'boolean') out.degraded = payload.degraded;
  const topo = payload.readerTopology;
  if (topo && typeof topo === 'object' && !Array.isArray(topo)) {
    const t = topo as Record<string, unknown>;
    const dualAxisMetrics: Record<string, unknown> = {};
    for (const k of [
      'maxConsecutiveClimaxRise',
      'maxConsecutiveDualFlat',
      'maxConsecutiveSuppression',
      'unearnedPayoffDetected',
      'underReleasedPayoffDetected',
      'overSuppressionDetected',
      'compressionReboundDetected',
    ] as const) {
      if (t[k] !== undefined) dualAxisMetrics[k] = t[k];
    }
    if (Object.keys(dualAxisMetrics).length > 0) {
      out.readerTopologySummary = dualAxisMetrics;
    }
    if (
      t.reservoirState &&
      typeof t.reservoirState === 'object' &&
      !Array.isArray(t.reservoirState)
    ) {
      const rs = t.reservoirState as Record<string, unknown>;
      const reservoirSummary: Record<string, unknown> = {};
      for (const rk of [
        'reservoirDepth',
        'compressionSpan',
        'hopeSparkPresent',
        'consecutiveSuppressionChapters',
        'consecutiveClimaxChapters',
        'lastUnitId',
      ] as const) {
        if (rs[rk] !== undefined) reservoirSummary[rk] = rs[rk];
      }
      if (Object.keys(reservoirSummary).length > 0) {
        out.reservoirState = reservoirSummary;
      }
    }
  }
  return formatCompactPromptKv(out);
}

export function formatCompletenessFeedback(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const findingsRaw = payload.findings;
  const findings = Array.isArray(findingsRaw)
    ? findingsRaw.filter(
        (f): f is Record<string, unknown> =>
          typeof f === 'object' && f !== null && !Array.isArray(f),
      )
    : [];
  if (findings.length === 0) return '';
  return formatCompactPromptKv(findings);
}
