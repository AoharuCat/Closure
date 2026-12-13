import {
  atlasSyncProposeTool,
  atlasSyncReviewTool,
  getPostAcceptAtlasAutoReflowHandler,
  proposePostAcceptAtlasSync,
  type AtlasPostWriteAutoReflowOutcome,
  type AtlasPostWriteSemanticReviewCallback,
  type AtlasSyncCandidate,
  type PostAcceptAtlasAutoReflowHandler,
} from '../tool/atlas-sync';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import type { NativeTurnReference } from '../types';
import {
  resolvePostWriteDualTrackPolicy,
  sanitizeAtlasCandidatesForFactsOnly,
} from './postWriteDualTrackPolicy';

export interface StorySyncAtlasAutoReflowSummary extends AtlasPostWriteAutoReflowOutcome {
  status:
    | 'applied'
    | 'partial-conflicts'
    | 'deferred-to-conflict-inbox'
    | 'skipped'
    | 'reviewed-via-tool'
    | 'unwired-auto-reflow-handler'
    | 'failed';
  error?: string;
}

export interface RunPostAcceptAtlasSyncReflowParams {
  projectPath: string;
  sessionId?: string;
  episodeId?: string;
  chapterId?: string;
  artifacts: Record<string, unknown>;
  storySyncArtifact: Record<string, unknown>;
  nativeTurnReference?: NativeTurnReference;
  proposeAtlasSync?: (
    candidate: AtlasSyncCandidate,
    workspaceRevision: number,
  ) => Promise<void> | void;
  autoReflowAtlasSync?: PostAcceptAtlasAutoReflowHandler;
  reviewAtlasSync?: AtlasPostWriteSemanticReviewCallback;
  buildDefaultSemanticReview?: (ctx: {
    projectPath: string;
    sessionId: string;
    episodeId?: string;
    chapterId?: string;
    artifacts: Record<string, unknown>;
    candidates: AtlasSyncCandidate[];
  }) => AtlasPostWriteSemanticReviewCallback | undefined;
  signal?: AbortSignal;
}

export async function runPostAcceptAtlasSyncReflow(
  params: RunPostAcceptAtlasSyncReflowParams,
): Promise<Record<string, unknown>> {
  const {
    projectPath,
    episodeId,
    artifacts,
    storySyncArtifact,
    nativeTurnReference,
    proposeAtlasSync,
    autoReflowAtlasSync,
    reviewAtlasSync,
    buildDefaultSemanticReview,
    signal,
  } = params;
  const effectiveSessionId = params.sessionId ?? currentChainNodeScope()?.parentSessionId ?? '';
  const mergedArtifacts: Record<string, unknown> = {
    ...artifacts,
    'story.sync': storySyncArtifact,
  };
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath,
    artifacts: mergedArtifacts,
    episodeId,
    chapterId: params.chapterId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    return {
      ...storySyncArtifact,
      skippedAtlasDualTrackPolicy: dualTrackPolicy.canonMemoryPolicy,
      atlasSyncAutoReflow: {
        status: 'skipped',
        appliedCount: 0,
        conflictCount: 0,
        skippedCount: 0,
        conflicts: [],
        results: [],
      },
    };
  }
  try {
    const proposeTool = registry.get('atlas_sync_propose');
    const proposeBridge:
      | ((candidate: AtlasSyncCandidate, workspaceRevision: number) => Promise<void> | void)
      | undefined =
      proposeAtlasSync ??
      (proposeTool &&
      proposeTool.id === 'atlas_sync_propose' &&
      (proposeTool !== atlasSyncProposeTool ||
        nativeTurnReference?.toolOccurrence?.toolName === 'atlas_sync_propose')
        ? async (candidate: AtlasSyncCandidate, workspaceRevision: number) => {
            if (proposeTool === atlasSyncProposeTool) {
              throw new Error('atlas-sync-native-selection-unavailable-in-chain');
            }
            await executeChainToolCall({
              tool: proposeTool,
              toolId: 'atlas_sync_propose',
              params: {
                candidate,
                workspaceRevision,
                ...(episodeId ? { episodeId } : {}),
                projectPath,
              },
              ctx: {
                projectPath,
                sessionId: effectiveSessionId,
                abort: signal ?? new AbortController().signal,
                ...(nativeTurnReference ? { nativeTurnReference } : {}),
              },
              grant: { workflowId: 'chapter-chain', stage: 'atlas-sync-propose' },
            });
          }
        : undefined);

    const syncOutcome = await proposePostAcceptAtlasSync({
      projectPath,
      artifacts: mergedArtifacts,
      episodeId,
      sessionId: effectiveSessionId,
      ...(nativeTurnReference ? { nativeTurnReference } : {}),
      ...(proposeBridge ? { propose: proposeBridge } : {}),
      signal,
    });
    const rawCandidates = syncOutcome.candidates;
    const effectiveCandidates = dualTrackPolicy.shouldSanitizePublicPostWrite
      ? sanitizeAtlasCandidatesForFactsOnly(rawCandidates)
      : rawCandidates;
    if (effectiveCandidates.length === 0) {
      return rawCandidates.length > 0
        ? {
            ...storySyncArtifact,
            atlasSyncAutoReflow: {
              status: 'skipped',
              appliedCount: 0,
              conflictCount: 0,
              skippedCount: rawCandidates.length,
              conflicts: [],
              results: [],
            },
          }
        : storySyncArtifact;
    }
    syncOutcome.candidates = effectiveCandidates;

    const chapterAccept = artifacts['chapter_accept'] as { chapterId?: unknown } | undefined;
    const nativeTarget = artifacts['native_enhanced_chapter_target'] as
      | { chapterId?: unknown }
      | undefined;
    const chapterId =
      params.chapterId ??
      (typeof chapterAccept?.chapterId === 'string' && chapterAccept.chapterId.trim().length > 0
        ? chapterAccept.chapterId.trim()
        : typeof nativeTarget?.chapterId === 'string' && nativeTarget.chapterId.trim().length > 0
          ? nativeTarget.chapterId.trim()
          : undefined);
    const workspaceRevision = syncOutcome.workspaceRevision ?? 0;

    let atlasSyncAutoReflow: StorySyncAtlasAutoReflowSummary;
    const autoReflowHandler = autoReflowAtlasSync ?? getPostAcceptAtlasAutoReflowHandler();
    if (autoReflowHandler) {
      const semanticReviewCallback: AtlasPostWriteSemanticReviewCallback | undefined =
        reviewAtlasSync ??
        buildDefaultSemanticReview?.({
          projectPath,
          sessionId: effectiveSessionId,
          episodeId,
          chapterId,
          artifacts: mergedArtifacts,
          candidates: syncOutcome.candidates,
        });
      try {
        const outcome = await autoReflowHandler({
          projectPath,
          ...(episodeId ? { episodeId } : {}),
          ...(chapterId ? { chapterId } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          workspaceRevision,
          candidates: syncOutcome.candidates,
          ...(signal ? { signal } : {}),
          ...(semanticReviewCallback ? { review: semanticReviewCallback } : {}),
        });
        const status: StorySyncAtlasAutoReflowSummary['status'] =
          outcome.conflictCount > 0
            ? outcome.appliedCount > 0
              ? 'partial-conflicts'
              : 'deferred-to-conflict-inbox'
            : outcome.appliedCount > 0
              ? 'applied'
              : 'skipped';
        atlasSyncAutoReflow = { status, ...outcome };
      } catch (reflowErr) {
        if (reflowErr instanceof Error && reflowErr.name === 'AbortError') throw reflowErr;
        const errMsg = reflowErr instanceof Error ? reflowErr.message : String(reflowErr);
        logger.warn(
          { err: errMsg, projectPath, episodeId },
          'post-accept Atlas auto-reflow failed cleanly (proposals retained)',
        );
        atlasSyncAutoReflow = {
          status: 'failed',
          error: errMsg,
          appliedCount: 0,
          conflictCount: 0,
          skippedCount: syncOutcome.candidates.length,
          conflicts: [],
          results: [],
        };
      }
    } else {
      const reviewTool = registry.get('atlas_sync_review');
      if (
        reviewTool &&
        reviewTool.id === 'atlas_sync_review' &&
        reviewTool !== atlasSyncReviewTool
      ) {
        try {
          const reviewRes = await executeChainToolCall({
            tool: reviewTool,
            toolId: 'atlas_sync_review',
            params: {
              projectPath,
              ...(episodeId ? { episodeId } : {}),
              ...(chapterId ? { chapterId } : {}),
              workspaceRevision,
              candidates: syncOutcome.candidates,
            },
            ctx: {
              projectPath,
              sessionId: effectiveSessionId,
              abort: signal ?? new AbortController().signal,
              ...(nativeTurnReference ? { nativeTurnReference } : {}),
            },
            grant: { workflowId: 'chapter-chain', stage: 'atlas-sync-review' },
          });
          const meta = reviewRes.metadata as Partial<AtlasPostWriteAutoReflowOutcome> | undefined;
          const appliedCount = typeof meta?.appliedCount === 'number' ? meta.appliedCount : 0;
          const conflictCount = typeof meta?.conflictCount === 'number' ? meta.conflictCount : 0;
          const skippedCount =
            typeof meta?.skippedCount === 'number'
              ? meta.skippedCount
              : Math.max(0, syncOutcome.candidates.length - appliedCount - conflictCount);
          const conflicts = Array.isArray(meta?.conflicts) ? meta.conflicts : [];
          const results = Array.isArray(meta?.results) ? meta.results : [];
          const status: StorySyncAtlasAutoReflowSummary['status'] =
            conflictCount > 0
              ? appliedCount > 0
                ? 'partial-conflicts'
                : 'deferred-to-conflict-inbox'
              : appliedCount > 0
                ? 'applied'
                : 'reviewed-via-tool';
          atlasSyncAutoReflow = {
            status,
            appliedCount,
            conflictCount,
            skippedCount,
            conflicts,
            results,
          };
        } catch (reviewErr) {
          if (reviewErr instanceof Error && reviewErr.name === 'AbortError') throw reviewErr;
          const errMsg = reviewErr instanceof Error ? reviewErr.message : String(reviewErr);
          logger.warn(
            { err: errMsg, projectPath, episodeId },
            'atlas_sync_review fallback failed cleanly',
          );
          atlasSyncAutoReflow = {
            status: 'failed',
            error: errMsg,
            appliedCount: 0,
            conflictCount: 0,
            skippedCount: syncOutcome.candidates.length,
            conflicts: [],
            results: [],
          };
        }
      } else {
        atlasSyncAutoReflow = {
          status: 'unwired-auto-reflow-handler',
          appliedCount: 0,
          conflictCount: 0,
          skippedCount: syncOutcome.candidates.length,
          conflicts: [],
          results: [],
        };
      }
    }

    return {
      ...storySyncArtifact,
      atlasSyncProposals: syncOutcome,
      atlasSyncAutoReflow,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'post-accept atlas_sync_propose skipped cleanly',
    );
    return storySyncArtifact;
  }
}
