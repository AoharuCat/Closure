/**
 * Wave 19B-2: Unified Post-Write Prose Drift Ledger & Hindsight Self-Evolution Settle
 * (`postWriteEvolutionSettle.ts`)
 *
 * Shared single-source settlement helper invoked by ALL THREE post-write surfaces:
 *  1. 23-step `chapter-chain` (`feedback-ledger-node.ts`, E10)
 *  2. 8-step `compactChapterChain` (`postWriteCompactPipeline.ts`, `post-write-settle`)
 *  3. Manual `sync_chapter_state` (`closureChainIpc.ts:executeSyncChapterStateForTool`)
 *
 * Safety Invariants:
 *  - Short-circuits `00000` showcase sandbox BEFORE any disk reads or writes.
 *  - Gates ALL disk/Hindsight writes strictly via `isAuthorizedExecutionMode(permissionMode)` (`execution` ≡ `auto`).
 *  - Forwards ONLY counterfactually verified positive-delta lessons (`verifiedImproved === true && scoreDelta > 0`).
 *  - Gracefully absorbs callback errors so post-write settle never breaks chapter acceptance.
 */

import {
  recordChapterDriftLedger,
  type RecordChapterDriftLedgerResult,
} from '../lint/proseStyleDriftLedger';
import type { SelfRevisionLessonCandidate } from '../prose/types';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import { isAuthorizedExecutionMode, type SessionPermissionMode } from '../runtime/toolPolicy';
import { logger } from '../logger';
import { getDepictionExposurePort } from './depictionExposurePort';

export interface PostWriteSelfEvolutionLessonOutcome {
  lessonId: string;
  patternSignature: string;
  outcome: string;
  proofCount?: number;
  error?: string;
}

export interface PostWriteSelfEvolutionRecordInput {
  projectPath: string;
  chapterId: string;
  episodeId?: string;
  lessons: readonly SelfRevisionLessonCandidate[];
  permissionMode: SessionPermissionMode;
  allowAdult?: boolean;
}

export interface PostWriteSelfEvolutionCallbackResult {
  forwardedCount: number;
  skippedCount: number;
  outcomes: PostWriteSelfEvolutionLessonOutcome[];
}

export type PostWriteSelfEvolutionCallback = (
  input: PostWriteSelfEvolutionRecordInput,
) => Promise<PostWriteSelfEvolutionCallbackResult> | PostWriteSelfEvolutionCallbackResult;

// ADR-2 Shell injection seam (mirror `setPostAcceptAtlasAutoReflowHandler` / `setWorldSimTickScheduler`)
let _postWriteSelfEvolutionCallback: PostWriteSelfEvolutionCallback | undefined;

export function registerPostWriteSelfEvolutionCallback(
  callback: PostWriteSelfEvolutionCallback | undefined,
): void {
  _postWriteSelfEvolutionCallback = callback;
}

export function getPostWriteSelfEvolutionCallback(): PostWriteSelfEvolutionCallback | undefined {
  return _postWriteSelfEvolutionCallback;
}

export interface PostWriteEvolutionSettleInput {
  projectPath: string;
  chapterId: string;
  episodeId?: string;
  text: string;
  permissionMode?: SessionPermissionMode;
  allowAdult?: boolean;
  isShowcaseSandbox?: boolean;
  isFlashback?: boolean;
  povTrack?: string;
  inStoryTimeAnchor?: string;
  lessonCandidates?: readonly unknown[];
  /** Optional per-call override (tests or direct callers); defaults to registered Shell callback. */
  onRecordSelfEvolution?: PostWriteSelfEvolutionCallback;
}

export interface PostWriteDepictionExposureOutcome {
  attempted: boolean;
  recorded: boolean;
  skippedReason?: 'showcase_sandbox' | 'unauthorized_mode' | 'port_unwired' | 'port_failed';
  error?: string;
}

export interface PostWriteEvolutionSettleResult {
  driftLedger: RecordChapterDriftLedgerResult;
  depictionExposure?: PostWriteDepictionExposureOutcome;
  evolution: {
    attempted: boolean;
    forwardedCount: number;
    skippedCount: number;
    skippedReason?:
      | 'showcase_sandbox'
      | 'unauthorized_mode'
      | 'no_verified_lessons'
      | 'callback_unwired'
      | 'callback_failed';
    outcomes: PostWriteSelfEvolutionLessonOutcome[];
    error?: string;
  };
}

function isVerifiedPositiveLesson(raw: unknown): raw is SelfRevisionLessonCandidate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (r.verifiedImproved !== true) return false;
  if (typeof r.patternSignature !== 'string' || !r.patternSignature.trim()) return false;
  if (typeof r.beforeExcerpt !== 'string' || !r.beforeExcerpt.trim()) return false;
  if (typeof r.afterExcerpt !== 'string' || !r.afterExcerpt.trim()) return false;
  const delta = r.counterfactualDelta as Record<string, unknown> | undefined;
  if (!delta || typeof delta !== 'object') return false;
  if (
    typeof delta.scoreDelta !== 'number' ||
    !Number.isFinite(delta.scoreDelta) ||
    delta.scoreDelta <= 0
  ) {
    return false;
  }
  if (delta.voicePreserved === false || delta.pairwiseOutcome === 'regressed') {
    return false;
  }
  return true;
}

function dedupeVerifiedLessons(rawLessons: readonly unknown[] | undefined): {
  verified: SelfRevisionLessonCandidate[];
  rejectedCount: number;
} {
  if (!Array.isArray(rawLessons) || rawLessons.length === 0) {
    return { verified: [], rejectedCount: 0 };
  }
  const seen = new Set<string>();
  const verified: SelfRevisionLessonCandidate[] = [];
  let rejectedCount = 0;
  for (const item of rawLessons) {
    if (!isVerifiedPositiveLesson(item)) {
      rejectedCount += 1;
      continue;
    }
    const key = `${item.patternSignature.trim()}::${item.beforeExcerpt.trim().slice(0, 48)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    verified.push(item);
  }
  return { verified, rejectedCount };
}

/**
 * Shared post-write settlement helper:
 * 1. Updates `.closure/lint/drift-ledger.json` via `recordChapterDriftLedger`
 *    (strictly respecting `00000` sandbox & `isAuthorizedExecutionMode`).
 * 2. Forwards verified positive-delta `SelfRevisionLessonCandidate[]` into Shell's
 *    Hindsight `1 -> 2 -> 3` self-evolution callback (`recordSelfRevisionLesson`).
 */
export async function settleChapterProseAndEvolution(
  input: PostWriteEvolutionSettleInput,
): Promise<PostWriteEvolutionSettleResult> {
  const effectivePermissionMode: SessionPermissionMode = input.permissionMode ?? 'suggest';
  const sandboxed = isShowcaseSandboxPath(input.projectPath, input.isShowcaseSandbox);

  // 1. 5-chapter style drift ledger (respects 00000 sandbox BEFORE disk reads & permission gate)
  const driftLedger = recordChapterDriftLedger({
    projectPath: input.projectPath,
    chapterId: input.chapterId,
    text: input.text,
    permissionMode: effectivePermissionMode,
    isShowcaseSandbox: sandboxed,
  });

  // 2. Record 0-LLM depiction exposures on both full_5axis and compact_budgeted paths
  //    (strictly respecting 00000 sandbox & execution/auto permission mode).
  let depictionExposure: PostWriteDepictionExposureOutcome;
  if (sandboxed) {
    depictionExposure = { attempted: false, recorded: false, skippedReason: 'showcase_sandbox' };
  } else if (!isAuthorizedExecutionMode(effectivePermissionMode)) {
    depictionExposure = { attempted: false, recorded: false, skippedReason: 'unauthorized_mode' };
  } else {
    const port = getDepictionExposurePort();
    if (!port?.recordChapterExposures) {
      depictionExposure = { attempted: false, recorded: false, skippedReason: 'port_unwired' };
    } else {
      try {
        await port.recordChapterExposures({
          projectDir: input.projectPath,
          chapterId: input.chapterId,
          content: input.text,
          ratingScope: input.allowAdult ? 'adult_only' : 'general',
          ...(input.isFlashback !== undefined ? { isFlashback: input.isFlashback } : {}),
          ...(input.povTrack ? { povTrack: input.povTrack } : {}),
          ...(input.inStoryTimeAnchor ? { inStoryTimeAnchor: input.inStoryTimeAnchor } : {}),
        });
        depictionExposure = { attempted: true, recorded: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { projectPath: input.projectPath, chapterId: input.chapterId, err: msg },
          'postWriteEvolutionSettle: recordChapterExposures failed -> skipped gracefully',
        );
        depictionExposure = {
          attempted: true,
          recorded: false,
          skippedReason: 'port_failed',
          error: msg,
        };
      }
    }
  }

  // 3. Verified positive-delta self-revision lessons -> Hindsight 1->2->3 self-evolution
  const { verified, rejectedCount } = dedupeVerifiedLessons(input.lessonCandidates);

  if (sandboxed) {
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: false,
        forwardedCount: 0,
        skippedCount: verified.length + rejectedCount,
        skippedReason: 'showcase_sandbox',
        outcomes: [],
      },
    };
  }

  if (!isAuthorizedExecutionMode(effectivePermissionMode)) {
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: false,
        forwardedCount: 0,
        skippedCount: verified.length + rejectedCount,
        skippedReason: 'unauthorized_mode',
        outcomes: [],
      },
    };
  }

  if (verified.length === 0) {
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: false,
        forwardedCount: 0,
        skippedCount: rejectedCount,
        skippedReason: 'no_verified_lessons',
        outcomes: [],
      },
    };
  }

  const callback = input.onRecordSelfEvolution ?? getPostWriteSelfEvolutionCallback();
  if (!callback) {
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: false,
        forwardedCount: 0,
        skippedCount: verified.length + rejectedCount,
        skippedReason: 'callback_unwired',
        outcomes: [],
      },
    };
  }

  try {
    const res = await callback({
      projectPath: input.projectPath,
      chapterId: input.chapterId,
      ...(input.episodeId ? { episodeId: input.episodeId } : {}),
      lessons: verified,
      permissionMode: effectivePermissionMode,
      ...(input.allowAdult !== undefined ? { allowAdult: input.allowAdult } : {}),
    });
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: true,
        forwardedCount: res.forwardedCount,
        skippedCount: res.skippedCount + rejectedCount,
        outcomes: res.outcomes,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { projectPath: input.projectPath, chapterId: input.chapterId, err: msg },
      'postWriteEvolutionSettle: self-evolution callback failed → skipped gracefully',
    );
    return {
      driftLedger,
      depictionExposure,
      evolution: {
        attempted: true,
        forwardedCount: 0,
        skippedCount: verified.length + rejectedCount,
        skippedReason: 'callback_failed',
        outcomes: [],
        error: msg,
      },
    };
  }
}
