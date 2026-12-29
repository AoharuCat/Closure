import type { ChapterReviewMetadata, RevisionIntent } from '@closure/shared-contracts';
import { resumeChapterChain } from '../api/agent';
import { useToastStore } from './toastStore';
import { getSessionProject } from './agentEvents';
import {
  normalizeProjectPathForCompare,
  sameProjectPath,
  parseChainBusyError,
  showChainRunBusyToast,
  showRunBusyToast,
} from './projectRunBusy';
import { hydrateChainModelSummary, type ChainBufferState } from './chainStreamBuffer';
import { translate } from '../i18n/useI18n';
import {
  extractPlanEscalateFromSummary,
  projectEscalateFindingItems,
  type EscalateFindingsEntry,
} from './chainTimeline';
import {
  formatCheckpointResumeError,
  isUnavailableReviewCurrent,
  metadataFromPausedSummary,
  showReviewInterruptedToast,
  type ChapterReviewState,
  type ReviewAbortOptions,
  type ReviewContinueOptions,
  type ReviewRedoResult,
  type ReviewResumeError,
  type RevisionScopeChoice,
} from './chapterReviewTypes';
import { notifyResumeOutcomeToasts } from './chapterReviewToasts';
import { useAppStore } from './appStore';

export type ResumeActionContext = {
  get: () => ChapterReviewState;
  set: (
    partial:
      | Partial<ChapterReviewState>
      | ((state: ChapterReviewState) => Partial<ChapterReviewState> | ChapterReviewState),
  ) => void;
  getScopeEpoch: () => number;
  resumeRequests: Map<string, object>;
  setResuming: (sid: string, value: boolean) => void;
  setResumeError: (sid: string, value: ReviewResumeError | null) => void;
  clearEscalateFindings: (sid: string) => void;
  clearB1State: (sid: string) => void;
};

export function createRunResumeHandler(ctx: ResumeActionContext) {
  return async function runResume(
    action: 'continue' | 'redo' | 'abort' | 'accept',
    feedback?: string,
    revisionIntent?: RevisionIntent,
    guardOverride?: 'force-accept',
    sessionIdParam?: string,
    editedDraft?: string,
    findingsSource?: EscalateFindingsEntry,
    continueOptions?: ReviewContinueOptions,
    revisionScopeParam?: RevisionScopeChoice,
    abortOptions?: ReviewAbortOptions,
  ): Promise<ReviewRedoResult> {
    const app = useAppStore.getState();
    const sessionId = sessionIdParam ?? app.agentSessionId;
    const localeForGuard = app.resolvedLocale ?? 'zh-CN';
    if (!sessionId) {
      if (action === 'continue' && !findingsSource) {
        useToastStore
          .getState()
          .showToast(translate(localeForGuard, 'agent.reviewInterruptedKept'), 'warning', 6000);
      }
      return { status: 'retained', reason: 'unavailable' };
    }
    if (ctx.get().reviewResumingBySession[sessionId] === true) {
      return { status: 'retained', reason: 'busy' };
    }
    const project = app.currentProject;
    const meta = ctx.get().pausedReviewBySession[sessionId];
    if (
      meta?.researchSuspension &&
      ((action !== 'redo' && action !== 'abort') || (action === 'redo' && !feedback?.trim()))
    ) {
      return { status: 'retained', reason: 'refused' };
    }
    const continuingPlan =
      action === 'continue' && app.escalateFindingsBySession?.[sessionId]?.source === 'plan-review';
    const isCheckpointContinue =
      action === 'continue' &&
      !meta &&
      !findingsSource &&
      app.escalateFindingsBySession?.[sessionId] === undefined;
    const reportGuardBlock = (
      messageKey: 'agent.errorNativeChapter' | 'agent.errorNativeOriginal',
    ) => {
      if (!isCheckpointContinue) return;
      const message = translate(localeForGuard, messageKey);
      ctx.setResumeError(sessionId, { code: 'unavailable', message });
      useToastStore.getState().showToast(message, 'warning', 6000);
    };
    if (!project?.path) {
      reportGuardBlock('agent.errorNativeChapter');
      return { status: 'retained', reason: 'unavailable' };
    }
    const currentChainRun = app.chainRunBySession?.[sessionId];
    const unavailable = ctx.get().reviewPresentationUnavailableBySession[sessionId];
    const unavailableCurrent = isUnavailableReviewCurrent(
      unavailable,
      project.path,
      currentChainRun,
    );
    const unavailableRun = unavailableCurrent ? currentChainRun : undefined;
    if (action === 'continue' && !meta && !findingsSource && unavailableCurrent) {
      reportGuardBlock('agent.errorNativeOriginal');
      return { status: 'retained', reason: 'unavailable' };
    }
    const sourceProject = getSessionProject(sessionId);
    if (sourceProject && !sameProjectPath(sourceProject, project.path)) {
      reportGuardBlock('agent.errorNativeOriginal');
      return { status: 'retained', reason: 'scope-changed' };
    }
    if (findingsSource && (meta || app.escalateFindingsBySession?.[sessionId] !== findingsSource)) {
      return { status: 'retained', reason: 'scope-changed' };
    }
    const isExplicitBrokenCheckpointReset =
      action === 'abort' && abortOptions?.omitExpectedRunId === true;
    if (
      !meta &&
      !isExplicitBrokenCheckpointReset &&
      (findingsSource
        ? !findingsSource.runId?.trim()
        : app.escalateFindingsBySession?.[sessionId] !== undefined ||
          action === 'redo' ||
          action === 'accept')
    ) {
      return { status: 'retained', reason: 'unavailable' };
    }
    if (findingsSource?.source === 'plan-review' && action === 'accept') {
      return { status: 'retained', reason: 'refused' };
    }
    const terminalCheckpointRunId =
      !meta &&
      !findingsSource &&
      !unavailableCurrent &&
      (action === 'continue' || action === 'abort') &&
      currentChainRun?.runId &&
      (currentChainRun.status === 'error' ||
        currentChainRun.status === 'aborted' ||
        currentChainRun.status === 'interrupted')
        ? currentChainRun.runId
        : undefined;
    const expectedRunId = isExplicitBrokenCheckpointReset
      ? undefined
      : (meta?.chainRunId ??
        findingsSource?.runId ??
        (action === 'abort' && unavailableCurrent ? unavailable?.runId : undefined) ??
        terminalCheckpointRunId);

    const projectPath = project.path;
    const scopeEpoch = ctx.getScopeEpoch();
    const setPaused = (value: ChapterReviewMetadata | null) => {
      ctx.set((s) => {
        if (!value) {
          if (!(sessionId in s.pausedReviewBySession)) return s;
          const next = { ...s.pausedReviewBySession };
          delete next[sessionId];
          return { pausedReviewBySession: next };
        }
        return { pausedReviewBySession: { ...s.pausedReviewBySession, [sessionId]: value } };
      });
    };

    const request = {};
    ctx.resumeRequests.set(sessionId, request);
    const finishResume = () => {
      if (ctx.resumeRequests.get(sessionId) !== request) return;
      ctx.resumeRequests.delete(sessionId);
      ctx.setResuming(sessionId, false);
    };
    if (action === 'redo' && !revisionIntent && !guardOverride) ctx.clearB1State(sessionId);
    ctx.setResumeError(sessionId, null);
    ctx.setResuming(sessionId, true);
    try {
      const effectiveRevisionScope =
        action === 'redo'
          ? (revisionScopeParam ?? ctx.get().revisionScopeBySession[sessionId])
          : undefined;
      const summary = await resumeChapterChain({
        projectPath,
        sessionId,
        ...(expectedRunId ? { expectedRunId } : {}),
        ...(meta?.chapterId ? { chapterId: meta.chapterId } : {}),
        action,
        ...(feedback && (action === 'redo' || action === 'accept') ? { feedback } : {}),
        ...(action === 'redo' && revisionIntent ? { revisionIntent } : {}),
        ...(action === 'redo' && effectiveRevisionScope
          ? { revisionScope: effectiveRevisionScope }
          : {}),
        ...(action === 'redo' && guardOverride ? { guardOverride } : {}),
        ...(action === 'accept' && editedDraft !== undefined ? { editedDraft } : {}),
      });
      const latestApp = useAppStore.getState();
      if (
        ctx.resumeRequests.get(sessionId) !== request ||
        scopeEpoch !== ctx.getScopeEpoch() ||
        !sameProjectPath(latestApp.currentProject?.path, projectPath)
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      const currentReview = ctx.get().pausedReviewBySession[sessionId];
      if (
        unavailableCurrent &&
        (ctx.get().reviewPresentationUnavailableBySession[sessionId] !== unavailable ||
          latestApp.chainRunBySession?.[sessionId] !== unavailableRun)
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      if (
        meta &&
        currentReview !== meta &&
        (!currentReview?.chainRunId || summary.runId !== currentReview.chainRunId)
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      const currentFindings = latestApp.escalateFindingsBySession?.[sessionId];
      if (
        findingsSource &&
        currentFindings !== findingsSource &&
        !(
          summary.status === 'paused' &&
          currentFindings?.runId &&
          summary.runId === currentFindings.runId
        )
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      if (latestApp.chainRunBySession !== undefined) {
        const chainStore = {
          getState: (): ChainBufferState => ({
            chainRunBySession: useAppStore.getState().chainRunBySession,
          }),
          setState: (
            patch:
              | Partial<ChainBufferState>
              | ((state: ChainBufferState) => Partial<ChainBufferState>),
          ) =>
            useAppStore.setState(
              typeof patch === 'function'
                ? (state) => patch({ chainRunBySession: state.chainRunBySession })
                : patch,
            ),
        };
        if (hydrateChainModelSummary(chainStore, sessionId, summary, latestApp.modelConfig)) {
          useAppStore.setState((state) => ({
            chainRunAnchorByProject: {
              ...state.chainRunAnchorByProject,
              [normalizeProjectPathForCompare(projectPath)]: sessionId,
            },
          }));
        }
      }
      if (summary.status === 'paused') {
        const next = metadataFromPausedSummary(summary);
        if (!next.chapterId && meta?.chapterId) next.chapterId = meta.chapterId;
        const planEntry = extractPlanEscalateFromSummary(summary, meta?.chapterId);
        const escalationPause = 'escalatePause' in summary && summary.escalatePause === true;
        const readerPause =
          escalationPause &&
          summary.routeDecision?.decision === 'escalate_user' &&
          summary.escalateFindings !== undefined;
        const readerItems = projectEscalateFindingItems(summary.escalateFindings);
        setPaused(planEntry || readerPause || escalationPause ? null : next);
        const missingEscalation =
          (escalationPause || readerPause || planEntry) &&
          !(planEntry?.items.length || (readerPause && readerItems.length));
        ctx
          .get()
          .setReviewPresentationUnavailable(
            sessionId,
            missingEscalation && summary.runId ? { projectPath, runId: summary.runId } : null,
          );
        if (
          action === 'accept' ||
          action === 'redo' ||
          continuingPlan ||
          readerPause ||
          escalationPause
        ) {
          ctx.clearEscalateFindings(sessionId);
        }
        if (planEntry?.items.length) {
          useAppStore.setState((state) => ({
            escalateFindingsBySession: {
              ...(state.escalateFindingsBySession ?? {}),
              [sessionId]: planEntry,
            },
          }));
        } else if (
          (readerPause || (!escalationPause && summary.routeDecision === undefined)) &&
          readerItems.length
        ) {
          const identity =
            summary.routeDecision !== undefined
              ? { source: 'reader-audit' as const, route: summary.routeDecision.decision }
              : {};
          useAppStore.setState((state) => ({
            escalateFindingsBySession: {
              ...(state.escalateFindingsBySession ?? {}),
              [sessionId]: {
                ...identity,
                ...(meta?.chapterId ? { chapterId: meta.chapterId } : {}),
                ...(summary.runId ? { runId: summary.runId } : {}),
                items: readerItems,
                at: Date.now(),
              },
            },
          }));
        }
        if (action === 'redo') ctx.clearB1State(sessionId);
        ctx.setResumeError(sessionId, null);
        finishResume();
      } else {
        const busy = summary.status === 'error' ? parseChainBusyError(summary.errors) : undefined;
        if (busy) {
          finishResume();
          const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
          if (busy.kind === 'chain_run_active') showChainRunBusyToast(locale);
          else {
            showRunBusyToast({
              heldBySessionId: busy.heldBySessionId,
              projectPath: busy.projectPath,
              locale,
              onJump: (sid) => {
                void useAppStore.getState().switchAgentSession(sid);
              },
            });
          }
          return { status: 'retained', reason: 'busy' };
        }
        if (
          (action === 'continue' || action === 'redo' || action === 'accept') &&
          (summary.status === 'aborted' || summary.status === 'error')
        ) {
          finishResume();
          const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
          const rawReason =
            summary.status === 'error' && summary.errors.length > 0
              ? summary.errors.join('; ')
              : undefined;
          if (isCheckpointContinue) {
            const formatted = formatCheckpointResumeError(locale, rawReason);
            ctx.setResumeError(sessionId, formatted);
            if (
              !(
                formatted.code === 'authority-revoked' &&
                continueOptions?.suppressAuthorityRevokedToast
              )
            ) {
              useToastStore
                .getState()
                .showToast(
                  formatted.message,
                  formatted.code === 'authority-revoked' ? 'warning' : 'error',
                  6000,
                );
            }
          } else {
            showReviewInterruptedToast(locale, rawReason);
          }
          return {
            status: 'retained',
            reason: summary.status === 'aborted' ? 'interrupted' : 'error',
          };
        }
        if (action !== 'abort' && summary.status !== 'completed') {
          finishResume();
          if (isCheckpointContinue) {
            const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
            const rawReason = summary.errors?.length ? summary.errors.join('; ') : summary.status;
            const formatted = formatCheckpointResumeError(locale, rawReason);
            ctx.setResumeError(sessionId, formatted);
            if (
              !(
                formatted.code === 'authority-revoked' &&
                continueOptions?.suppressAuthorityRevokedToast
              )
            ) {
              useToastStore.getState().showToast(formatted.message, 'warning', 6000);
            }
          }
          return { status: 'retained', reason: 'refused' };
        }
        setPaused(null);
        ctx.setResumeError(sessionId, null);
        finishResume();
        if (action === 'abort' || summary.status === 'completed') {
          useAppStore.setState((state) => {
            const existingChain = state.chainRunBySession?.[sessionId];
            const nextChains =
              existingChain && action === 'abort'
                ? {
                    ...state.chainRunBySession,
                    [sessionId]: {
                      ...existingChain,
                      status: 'aborted' as const,
                      resumable: false,
                      streaming: false,
                    },
                  }
                : undefined;
            const nextInterrupted = state.interruptedWorkItems
              ? state.interruptedWorkItems.filter(
                  (item) =>
                    !(
                      ((item.kind as string) === 'chapter-chain' ||
                        (item.kind as string) === 'chapter_chain') &&
                      (item.sessionId === sessionId ||
                        Boolean(summary.runId && item.id.endsWith(`:${summary.runId}`)))
                    ),
                )
              : undefined;
            if (!nextChains && !nextInterrupted) return {};
            return {
              ...(nextChains ? { chainRunBySession: nextChains } : {}),
              ...(nextInterrupted ? { interruptedWorkItems: nextInterrupted } : {}),
            };
          });
        }
        if (
          action === 'accept' ||
          action === 'redo' ||
          continuingPlan ||
          isExplicitBrokenCheckpointReset
        ) {
          ctx.clearEscalateFindings(sessionId);
        }
        if (action === 'redo') ctx.clearB1State(sessionId);
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        notifyResumeOutcomeToasts(action, sessionId, summary, meta, locale);
      }
      return action === 'abort' && summary.status === 'error'
        ? { status: 'retained', reason: 'error' }
        : { status: 'consumed' };
    } catch (err) {
      const latestApp = useAppStore.getState();
      if (
        ctx.resumeRequests.get(sessionId) !== request ||
        scopeEpoch !== ctx.getScopeEpoch() ||
        !sameProjectPath(latestApp.currentProject?.path, projectPath)
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      if (
        (meta && ctx.get().pausedReviewBySession[sessionId] !== meta) ||
        (findingsSource && latestApp.escalateFindingsBySession?.[sessionId] !== findingsSource)
      ) {
        finishResume();
        return { status: 'retained', reason: 'scope-changed' };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (action === 'continue' || action === 'redo' || action === 'accept') {
        finishResume();
        const locale = latestApp.resolvedLocale ?? 'zh-CN';
        if (isCheckpointContinue) {
          const formatted = formatCheckpointResumeError(locale, msg);
          ctx.setResumeError(sessionId, formatted);
          if (
            !(
              formatted.code === 'authority-revoked' &&
              continueOptions?.suppressAuthorityRevokedToast
            )
          ) {
            useToastStore
              .getState()
              .showToast(
                formatted.message,
                formatted.code === 'authority-revoked' ? 'warning' : 'error',
                6000,
              );
          }
        } else {
          showReviewInterruptedToast(locale, msg);
        }
        return { status: 'retained', reason: 'error' };
      }
      setPaused(null);
      finishResume();
      const locale = latestApp.resolvedLocale ?? 'zh-CN';
      useToastStore
        .getState()
        .showToast(translate(locale, 'agent.reviewResumeFailed', { error: msg }), 'error');
      return { status: 'retained', reason: 'error' };
    }
  };
}
