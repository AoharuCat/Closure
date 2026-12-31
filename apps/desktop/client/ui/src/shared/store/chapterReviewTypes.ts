import { researchSuspensionSchema } from '@closure/shared-contracts';
import type {
  ChapterReviewMetadata,
  PostWriteModePreference,
  ProjectFieldPatch,
  RevisionIntent,
  RunChapterChainSummary,
} from '@closure/shared-contracts';

export type RevisionScopeChoice = 'local_patch' | 'whole_chapter_reshape';
import type { AgentMessage } from '../api/agent';
import type { SelectionInfo } from '../types/editorSelection';
import { useToastStore } from './toastStore';
import { sameProjectPath } from './projectRunBusy';
import type { ChainRunState } from './chainStreamBuffer';
import { translate } from '../i18n/useI18n';
import { projectCommittedChapterPause, type EscalateFindingsEntry } from './chainTimeline';

export type ReviewRedoResult =
  | { status: 'consumed' }
  | {
      status: 'retained';
      reason: 'unavailable' | 'busy' | 'refused' | 'interrupted' | 'error' | 'scope-changed';
    };

export type ReviewResumeError = {
  message: string;
  code: 'authority-revoked' | 'unavailable' | 'error';
  /** Associated chapter chain run ID so stale errors never bleed onto a newer run. */
  runId?: string;
};

export type ReviewContinueOptions = {
  /** Caller handles authority-revoked via an explicit chat continuation fallback. */
  suppressAuthorityRevokedToast?: boolean;
};

export type ReviewAbortOptions = {
  /** Explicitly omit frontend expectedRunId when resetting a broken/terminal checkpoint row. */
  omitExpectedRunId?: boolean;
};

export const RESUME_AUTHORITY_REVOKED_RE =
  /authority-revoked:|workbench-legacy-resume-execution-authority-required|native-original-request-live-owner-unavailable|workbench-ancestor-conversation-cancelled|durable native cancel-basis revoked/i;

export type UnavailableReviewIdentity = { projectPath: string; runId: string };
export type UnavailableReview = UnavailableReviewIdentity & {
  observedRun: ChainRunState | undefined;
};

export function isUnavailableReviewCurrent(
  unavailable: UnavailableReview | undefined,
  projectPath: string | undefined,
  run: ChainRunState | undefined,
): boolean {
  if (!unavailable || !sameProjectPath(unavailable.projectPath, projectPath)) return false;
  if (run?.runId === unavailable.runId) return run.status === 'paused';
  return (
    run?.status !== 'running' &&
    (run === unavailable.observedRun ||
      (!!run?.runId && run.runId === unavailable.observedRun?.runId))
  );
}

export type ChapterReviewState = {
  pausedReviewBySession: Record<string, ChapterReviewMetadata | undefined>;
  reviewPresentationUnavailableBySession: Record<string, UnavailableReview>;
  setReviewPresentationUnavailable: (
    sessionId: string,
    value: UnavailableReviewIdentity | null,
  ) => void;
  reviewResumingBySession: Record<string, boolean>;
  reviewResumeErrorBySession: Record<string, ReviewResumeError | undefined>;
  clearReviewResumeError: (sessionId?: string) => void;
  reviewSelectionBySession: Record<string, SelectionInfo | undefined>;
  compiledIntentBySession: Record<string, RevisionIntent | undefined>;
  intentCompilingBySession: Record<string, boolean>;
  intentCompileErrorBySession: Record<string, string | undefined>;
  revisionScopeBySession: Record<string, RevisionScopeChoice | undefined>;
  postWriteModeOverride: PostWriteModePreference | null;
  setRevisionScope: (sessionId: string, scope: RevisionScopeChoice) => void;
  setPostWriteModeOverride: (mode: PostWriteModePreference | null) => void;
  setPausedReview: (sessionId: string, meta: ChapterReviewMetadata | null) => void;
  clearPausedReviewFor: (sessionId: string) => void;
  setReviewSelection: (sessionId: string, selection: SelectionInfo | null) => void;
  clearReviewLocalStateFor: (sessionId: string) => void;
  reviewContinue: (
    sessionId?: string,
    findingsSource?: EscalateFindingsEntry,
    options?: ReviewContinueOptions,
  ) => Promise<void>;
  reviewRedo: (
    feedback?: string,
    sessionId?: string,
    findingsSource?: EscalateFindingsEntry,
    revisionScope?: RevisionScopeChoice,
  ) => Promise<ReviewRedoResult>;
  reviewAbort: (
    sessionId?: string,
    findingsSource?: EscalateFindingsEntry,
    options?: ReviewAbortOptions,
  ) => Promise<ReviewRedoResult | void>;
  compileIntent: (
    userInstruction: string,
    sessionId?: string,
    draftText?: string,
    selectionOverride?: SelectionInfo,
  ) => Promise<RevisionIntent | null>;
  clearCompiledIntent: (sessionId?: string) => void;
  confirmRedoWithIntent: (
    sessionId?: string,
    findingsSource?: EscalateFindingsEntry,
    revisionScope?: RevisionScopeChoice,
  ) => Promise<ReviewRedoResult>;
  reviewAcceptFinal: (
    editedDraft?: string,
    sessionId?: string,
    feedback?: string,
    findingsSource?: EscalateFindingsEntry,
  ) => Promise<void>;
  forceAcceptGuard: (sessionId?: string) => Promise<void>;
};

export function metadataFromPausedSummary(
  summary: Pick<
    RunChapterChainSummary,
    | 'runId'
    | 'pausedStage'
    | 'researchSuspension'
    | 'draftContent'
    | 'briefContent'
    | 'revisionGuard'
    | 'reviewSummary'
    | 'lintReport'
    | 'incompleteOutput'
  >,
): ChapterReviewMetadata {
  const stage = summary.pausedStage ?? 'draft';
  const suspension = summary.researchSuspension;
  const meta: ChapterReviewMetadata = {
    type: 'chapter_review',
    stage,
    resumeOptions: suspension
      ? ['redo', 'abort']
      : stage === 'final'
        ? ['accept', 'redo', 'abort']
        : ['continue', 'redo', 'abort'],
  };
  if (summary.runId) meta.chainRunId = summary.runId;
  if (summary.draftContent !== undefined) meta.draftContent = summary.draftContent;
  if (summary.incompleteOutput !== undefined) meta.incompleteOutput = summary.incompleteOutput;
  if (summary.briefContent !== undefined) meta.briefContent = summary.briefContent;
  if (stage === 'revision-guard' && summary.revisionGuard) {
    meta.revisionGuard = summary.revisionGuard;
  }
  if (stage === 'final') {
    if (summary.reviewSummary) meta.reviewSummary = summary.reviewSummary;
    if (summary.lintReport !== undefined) meta.lintReport = summary.lintReport;
  }
  if (suspension) meta.researchSuspension = suspension;
  return meta;
}

/** Cold history restores the current research decision, never draft prose or execution authority. */
export function projectResearchReviewHistory(
  messages: readonly AgentMessage[],
  run: { runId?: string; status: string; updatedAt: number } | undefined,
): ChapterReviewMetadata | null {
  const pause = projectCommittedChapterPause(messages, run);
  if (!pause) return null;
  const metadata = pause.metadata;
  if (
    metadata.type !== 'chapter_review' ||
    metadata.stage !== 'draft' ||
    typeof metadata.chapterId !== 'string' ||
    !metadata.chapterId.trim()
  )
    return null;
  const options = metadata.resumeOptions;
  if (
    !Array.isArray(options) ||
    options.length !== 2 ||
    !options.includes('redo') ||
    !options.includes('abort')
  )
    return null;
  const suspension = researchSuspensionSchema.safeParse(metadata.researchSuspension);
  if (!suspension.success) return null;
  return {
    ...metadataFromPausedSummary({
      runId: typeof metadata.chainRunId === 'string' ? metadata.chainRunId : undefined,
      pausedStage: 'draft',
      researchSuspension: suspension.data,
    }),
    chapterId: metadata.chapterId,
  };
}

export function emitCheckpointResumeError(params: {
  locale: string;
  rawReason?: string;
  runId?: string;
  sessionId: string;
  suppressAuthorityRevokedToast?: boolean;
  defaultToastType?: 'error' | 'warning';
  setResumeError: (sid: string, value: ReviewResumeError | null) => void;
}): void {
  const formatted = formatCheckpointResumeError(params.locale, params.rawReason);
  params.setResumeError(params.sessionId, {
    ...formatted,
    ...(params.runId ? { runId: params.runId } : {}),
  });
  if (formatted.code === 'authority-revoked' && params.suppressAuthorityRevokedToast) return;
  useToastStore
    .getState()
    .showToast(
      formatted.message,
      params.defaultToastType ?? (formatted.code === 'authority-revoked' ? 'warning' : 'error'),
      6000,
    );
}

export function formatCheckpointResumeError(locale: string, rawReason?: string): ReviewResumeError {
  const detail = rawReason?.trim();
  if (detail && RESUME_AUTHORITY_REVOKED_RE.test(detail)) {
    return { code: 'authority-revoked', message: translate(locale, 'agent.errorAuthorityRevoked') };
  }
  if (detail && /Harness is closed/i.test(detail)) {
    return { code: 'error', message: translate(locale, 'agent.errorHarnessClosed') };
  }
  if (detail && /read-context-chapter-unresolved/i.test(detail)) {
    return { code: 'error', message: translate(locale, 'agent.errorChapterUnresolved') };
  }
  if (detail && /\bworkbench-checkpoint-post-failed\b/i.test(detail)) {
    return {
      code: 'error',
      message: translate(locale, 'agent.errorWorkbenchCheckpointPostFailed'),
    };
  }
  if (
    detail &&
    /\bworkbench-checkpoint-(?:pre-failed|binding-missing|binding-corrupt|operation-closed)\b/i.test(
      detail,
    )
  ) {
    return { code: 'error', message: translate(locale, 'agent.errorWorkbenchCheckpointPreFailed') };
  }
  if (detail && /\bnative-chapter-final-accept(?:-[a-z0-9:-]+)?\b/i.test(detail)) {
    return { code: 'error', message: translate(locale, 'agent.errorFinalAcceptFailed') };
  }
  if (detail && /\bnative-chapter-checkpoint-(?:current-unavailable|terminal)\b/i.test(detail)) {
    return {
      code: 'error',
      message: translate(locale, 'agent.errorNativeCheckpointCurrentUnavailable'),
    };
  }
  if (
    detail &&
    /\bnative-chapter-checkpoint-[a-z0-9-]+\b|\bchapter chain resume refused\b/i.test(detail)
  ) {
    return { code: 'error', message: translate(locale, 'agent.errorChainResumeRefused') };
  }
  if (detail) {
    return {
      code: 'error',
      message: translate(locale, 'agent.reviewResumeFailed', { error: detail }),
    };
  }
  return { code: 'error', message: translate(locale, 'agent.reviewInterruptedKept') };
}

export function chapterCandidateEnvelope(
  runId: string,
  accept: NonNullable<RunChapterChainSummary['chapter_accept']>,
): ProjectFieldPatch {
  return {
    runId,
    createdAt: new Date().toISOString(),
    patches: [
      {
        field: 'chapter_candidate',
        action: 'set',
        data: {
          chapterId: accept.chapterId,
          runId: accept.runId,
          candidate: accept.candidate,
          ...(accept.storyDecisions && accept.storyDecisions.length > 0
            ? { storyDecisions: accept.storyDecisions }
            : {}),
        },
        fieldVersion: 1,
        generatedBy: 'write_chapter',
      },
    ],
  };
}

export function filterKeyed<T>(
  map: Record<string, T>,
  keep: (sid: string) => boolean,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const sid of Object.keys(map)) {
    if (keep(sid)) next[sid] = map[sid];
  }
  return next;
}

export function buildFallbackAnchor(draftText: string, selection: SelectionInfo) {
  const idx = selection.text ? draftText.indexOf(selection.text) : -1;
  const start = idx >= 0 ? idx : Math.min(Math.max(0, selection.from), draftText.length);
  const end =
    idx >= 0
      ? idx + selection.text.length
      : Math.min(Math.max(start, selection.to), draftText.length);
  return {
    quote: selection.text,
    prefix: draftText.slice(Math.max(0, start - 50), start),
    suffix: draftText.slice(end, end + 50),
    rangeHint: { from: selection.from, to: selection.to },
  };
}
