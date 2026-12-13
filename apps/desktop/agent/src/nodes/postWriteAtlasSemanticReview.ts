import { randomUUID } from 'node:crypto';
import {
  atlasSyncReviewResultSchema,
  type AtlasSyncRawReview,
  type AtlasSyncReviewEvidence,
  type AtlasSyncReviewResult,
} from '@closure/shared-contracts';
import {
  ATLAS_SEMANTIC_REVIEW_SYSTEM_PROMPT,
  buildFocusedDraftExcerpt,
  buildPriorPlotContextSummary,
  extractCommandReviewTargets,
  llmAtlasSemanticReviewSchema,
  safeStableJson,
  sha256Hex,
  stripJsonCodeFence,
  summarizeWorkspaceForSemanticReview,
  type PostAcceptAtlasSemanticReviewContext,
} from './postWriteAtlasReviewDigest';

export type { PostAcceptAtlasSemanticReviewContext } from './postWriteAtlasReviewDigest';

/**
 * 构建写后实时 `atlas_sync_review` 只读语义连贯性审核回调：
 * - 使用 `llmDeps.generate`（`tools: []` 严格只读）对比新章正文/摘要、待落图命令与已有地图/历史剧情；
 * - 返回符合 `atlasSyncReviewResultSchema` 的三态结果（异常、非 JSON、字段不一致一律 fail-closed）。
 */
export function createPostAcceptAtlasSemanticReviewCallback(
  params: PostAcceptAtlasSemanticReviewContext,
): (context: { workspace: unknown; command: unknown }) => Promise<AtlasSyncReviewResult> {
  return async ({ workspace, command }): Promise<AtlasSyncReviewResult> => {
    const abortSignal = params.llmDeps.signal ?? new AbortController().signal;
    if (abortSignal.aborted) {
      return {
        status: 'unknown',
        reason: 'aborted',
        diagnostic: 'Atlas semantic review aborted before model invocation.',
      };
    }

    const { targets, primaryTarget } = extractCommandReviewTargets(
      command,
      params.candidates[0]?.locationObjectId,
    );
    const wsDigest = summarizeWorkspaceForSemanticReview(workspace, targets);
    const priorPlot = buildPriorPlotContextSummary(params.artifacts, params.episodeId);

    const draftArtifact = params.artifacts['draft.initial'] as
      | { text?: unknown; content?: unknown; title?: unknown }
      | undefined;
    const draftText =
      typeof draftArtifact?.text === 'string'
        ? draftArtifact.text
        : typeof draftArtifact?.content === 'string'
          ? draftArtifact.content
          : '';
    const chapterSummaryArt = params.artifacts['chapter_summary'] as
      | { synopsis?: unknown; summary?: unknown }
      | undefined;
    const chapterSummaryText =
      typeof chapterSummaryArt?.synopsis === 'string' && chapterSummaryArt.synopsis.trim()
        ? chapterSummaryArt.synopsis.trim()
        : typeof chapterSummaryArt?.summary === 'string' && chapterSummaryArt.summary.trim()
          ? chapterSummaryArt.summary.trim()
          : '';
    const storySyncArt = params.artifacts['story.sync'] as { summary?: unknown } | undefined;
    const storySyncSummary =
      typeof storySyncArt?.summary === 'string' && storySyncArt.summary.trim()
        ? storySyncArt.summary.trim()
        : '';
    const physicalArt = params.artifacts['world_events.physical'] as
      | {
          patches?: Array<{
            subjectId?: unknown;
            path?: unknown;
            value?: unknown;
            summary?: unknown;
          }>;
        }
      | undefined;
    const physicalSummaries = Array.isArray(physicalArt?.patches)
      ? physicalArt.patches
          .slice(0, 16)
          .map((p) =>
            typeof p?.summary === 'string' && p.summary.trim()
              ? p.summary.trim()
              : `${String(p?.subjectId ?? '')} ${String(p?.path ?? '')} -> ${safeStableJson(p?.value)}`,
          )
      : [];

    const draftExcerpt = buildFocusedDraftExcerpt(draftText, [
      ...wsDigest.keywords,
      ...params.candidates.map((c) => c.locationTitle).filter(Boolean),
    ]);

    const reviewInputPayload = [
      `episodeId=${params.episodeId ?? 'unknown'} chapterId=${params.chapterId ?? 'unknown'}`,
      draftArtifact?.title && typeof draftArtifact.title === 'string'
        ? `章节标题：${draftArtifact.title}`
        : '',
      chapterSummaryText ? `【本章摘要】\n${chapterSummaryText.slice(0, 1200)}` : '',
      storySyncSummary ? `【StorySync 摘要】\n${storySyncSummary.slice(0, 800)}` : '',
      physicalSummaries.length > 0
        ? `【本章物理空间变更】\n${physicalSummaries.map((s) => `- ${s}`).join('\n')}`
        : '',
      draftExcerpt ? `【本章已接受正文摘录】\n${draftExcerpt}` : '',
      priorPlot.text,
      `【当前地图局部快照】\n${safeStableJson(wsDigest.summary).slice(0, 3500)}`,
      `【待落图 AtlasCommand 变更】\n${safeStableJson(command).slice(0, 3500)}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    let rawModelContent = '';
    try {
      const response = await params.llmDeps.generate(
        [
          {
            id: randomUUID(),
            role: 'user',
            content: reviewInputPayload,
            createdAt: Date.now(),
          },
        ],
        ATLAS_SEMANTIC_REVIEW_SYSTEM_PROMPT,
        [],
        abortSignal,
        {
          ...(params.llmDeps.modelRef ? { modelRef: params.llmDeps.modelRef } : {}),
          ...(params.llmDeps.thinking ? { thinking: params.llmDeps.thinking } : {}),
          ...(params.llmDeps.fallbacks?.length ? { fallbacks: params.llmDeps.fallbacks } : {}),
          taskType: params.llmDeps.taskType ?? 'extraction',
        },
      );
      rawModelContent = typeof response?.content === 'string' ? response.content : '';
    } catch (err) {
      if (abortSignal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return {
          status: 'unknown',
          reason: 'aborted',
          diagnostic: err instanceof Error ? err.message : 'Atlas semantic review aborted.',
        };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: `Atlas semantic review model invocation failed: ${errMsg}`.slice(0, 8192),
      };
    }

    if (!rawModelContent.trim()) {
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: 'Atlas semantic review returned empty model response.',
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonCodeFence(rawModelContent));
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: `Atlas semantic review returned non-JSON output: ${errMsg}`.slice(0, 8192),
      };
    }

    const validated = llmAtlasSemanticReviewSchema.safeParse(parsedJson);
    if (!validated.success) {
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic:
          `Atlas semantic review payload invalid: ${validated.error.issues[0]?.message ?? 'schema mismatch'}`.slice(
            0,
            8192,
          ),
      };
    }

    const llmVerdict = validated.data;
    if (llmVerdict.verdict === 'unknown') {
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: (
          llmVerdict.summary.trim() ||
          llmVerdict.findings[0]?.message?.trim() ||
          'Atlas semantic review model reported uncertain verdict.'
        ).slice(0, 8192),
      };
    }

    if (llmVerdict.verdict === 'no-impact' && llmVerdict.findings.length > 0) {
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic:
          'Inconsistent atlas semantic review: verdict="no-impact" with non-empty findings.',
      };
    }

    const commandJson = safeStableJson(command);
    const workspaceJson = safeStableJson(wsDigest.summary);
    const commandSha256 = sha256Hex(commandJson);
    const basisSha256 = sha256Hex(`${workspaceJson}\n${commandJson}`);
    const coverageSha256 = sha256Hex(reviewInputPayload);
    const answerSha256 = sha256Hex(rawModelContent);
    const bindingSha256 = sha256Hex(`${commandSha256}:${basisSha256}:${coverageSha256}`);
    const attemptsSha256 = sha256Hex(`1:${answerSha256}`);
    const physicalInputSha256 = sha256Hex(reviewInputPayload);
    const draftSha256 = sha256Hex(draftText || reviewInputPayload);

    const cmdOpId =
      command &&
      typeof command === 'object' &&
      typeof (command as { operationId?: unknown }).operationId === 'string'
        ? (command as { operationId: string }).operationId.trim() || undefined
        : undefined;
    const safeProjectPath = (params.projectPath?.trim() || '.').slice(0, 4096);
    const safeSessionId = (params.sessionId?.trim() || 'chapter-chain-atlas-review').slice(0, 256);
    const safeOpId = (cmdOpId ?? `atlas-review-${params.episodeId ?? 'ep'}`).slice(0, 256);
    const operation = {
      projectPath: safeProjectPath,
      sessionId: safeSessionId,
      originalRequestId: safeOpId,
    };

    const normalizedFindings: AtlasSyncRawReview['findings'] =
      llmVerdict.verdict === 'impact'
        ? llmVerdict.findings.length > 0
          ? llmVerdict.findings.map((f) => ({
              code: f.code ?? 'spatial-conflict',
              target: f.target ?? primaryTarget,
              message: f.message.trim().slice(0, 4096),
              anchors: [],
            }))
          : [
              {
                code: 'spatial-conflict',
                target: primaryTarget,
                message: (
                  llmVerdict.summary.trim() || '语义连贯性审核检出冲突，已保守转入冲突池。'
                ).slice(0, 4096),
                anchors: [],
              },
            ]
        : [];

    const summaryText = (
      llmVerdict.summary.trim() ||
      (llmVerdict.verdict === 'no-impact'
        ? '语义连贯性审核通过，与前文剧情及空间拓扑无硬矛盾。'
        : (normalizedFindings[0]?.message ?? '语义连贯性审核检出冲突。'))
    ).slice(0, 8192);

    const raw: AtlasSyncRawReview = {
      version: 1,
      commandSha256,
      basisSha256,
      coverageSha256,
      verdict: llmVerdict.verdict,
      degraded: false,
      reviewed: params.chapterId?.trim()
        ? [
            {
              chapterId: params.chapterId.trim().slice(0, 256),
              sourceSha256: draftSha256,
              verdict: llmVerdict.verdict,
            },
          ]
        : [],
      findings: normalizedFindings,
      summary: summaryText,
    };

    const evidence: AtlasSyncReviewEvidence = {
      proposal: {
        kind: 'atlas-sync-proposal',
        native: {
          operation,
          conversationId: safeSessionId,
          requestId: safeOpId,
          occurrence: {
            kind: 'live-tool',
            sourceMessageId: 'pi@1',
            callId: safeOpId,
            callIndex: 0,
            toolName: 'atlas_sync_propose',
          },
          occurrenceKey: `chapter-chain:${safeSessionId}:${safeOpId}`.slice(0, 4096),
          toolResultEntryId: `proposal:${safeOpId}`.slice(0, 256),
          paramsSha256: commandSha256,
          resultSha256: basisSha256,
        },
        commandSha256,
        basisSha256,
      },
      child: {
        operation,
        conversationId: safeSessionId,
        requestId: `review:${safeOpId}`.slice(0, 256),
        answerEntryId: `answer:${answerSha256.slice(0, 16)}`,
      },
      commandSha256,
      basisSha256,
      coverageSha256,
      bindingSha256,
      answerSha256,
      attemptsSha256,
      physicalInputSha256,
      sourceRefs: [],
      raw,
    };

    const candidateResult: AtlasSyncReviewResult =
      llmVerdict.verdict === 'no-impact'
        ? { status: 'qualified-no-impact', evidence }
        : {
            status: 'impact',
            coverage: priorPlot.hasHistory ? 'complete' : 'incomplete',
            evidence,
          };

    const checked = atlasSyncReviewResultSchema.safeParse(candidateResult);
    if (!checked.success) {
      return {
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic:
          `Atlas semantic review result failed contract validation: ${checked.error.issues[0]?.message ?? 'invalid result'}`.slice(
            0,
            8192,
          ),
      };
    }
    return checked.data;
  };
}
