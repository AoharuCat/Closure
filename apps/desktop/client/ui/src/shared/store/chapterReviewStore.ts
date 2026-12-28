import { create } from 'zustand';
import type { PostWriteModePreference, RevisionIntent } from '@closure/shared-contracts';
import { compileRevisionIntent } from '../api/agent';
import { registerDomainStoreReset } from './resetRegistry';
import { registerChapterReviewRuntimeHooks } from './domainActiveRunRegistry';
import { getSessionProject } from './agentEvents';
import { sameProjectPath } from './projectRunBusy';
import { translate } from '../i18n/useI18n';
import {
  buildFallbackAnchor,
  filterKeyed,
  type ChapterReviewState,
  type ReviewResumeError,
  type RevisionScopeChoice,
} from './chapterReviewTypes';
import { createRunResumeHandler } from './chapterReviewResumeAction';
import { useAppStore } from './appStore';
import { getDesktopBridge, hasDesktopMethod } from '../api/callDesktop';

export {
  isUnavailableReviewCurrent,
  metadataFromPausedSummary,
  projectResearchReviewHistory,
  type ChapterReviewState,
  type ReviewAbortOptions,
  type ReviewContinueOptions,
  type ReviewRedoResult,
  type ReviewResumeError,
} from './chapterReviewTypes';

let projectScopeEpoch = 0;
const resumeRequests = new Map<string, object>();
const compileRequests = new Map<string, object>();

export const useChapterReviewStore = create<ChapterReviewState>()((set, get) => {
  const setResuming = (sid: string, value: boolean) =>
    set((s) => {
      if (value) {
        if (s.reviewResumingBySession[sid] === true) return s;
        return { reviewResumingBySession: { ...s.reviewResumingBySession, [sid]: true } };
      }
      if (!(sid in s.reviewResumingBySession)) return s;
      const next = { ...s.reviewResumingBySession };
      delete next[sid];
      return { reviewResumingBySession: next };
    });

  const setResumeError = (sid: string, value: ReviewResumeError | null) =>
    set((s) => {
      if (!value) {
        if (!(sid in s.reviewResumeErrorBySession)) return s;
        const next = { ...s.reviewResumeErrorBySession };
        delete next[sid];
        return { reviewResumeErrorBySession: next };
      }
      return { reviewResumeErrorBySession: { ...s.reviewResumeErrorBySession, [sid]: value } };
    });

  const clearEscalateFindings = (sid: string) =>
    useAppStore.setState((s) => {
      if (!s.escalateFindingsBySession || !(sid in s.escalateFindingsBySession)) return s;
      const next = { ...s.escalateFindingsBySession };
      delete next[sid];
      return { escalateFindingsBySession: next };
    });

  const clearB1State = (sid: string) =>
    set((s) => {
      if (
        !(sid in s.compiledIntentBySession) &&
        !(sid in s.reviewSelectionBySession) &&
        !(sid in s.intentCompileErrorBySession)
      )
        return s;
      const nextIntent = { ...s.compiledIntentBySession };
      const nextSelection = { ...s.reviewSelectionBySession };
      const nextError = { ...s.intentCompileErrorBySession };
      delete nextIntent[sid];
      delete nextSelection[sid];
      delete nextError[sid];
      return {
        compiledIntentBySession: nextIntent,
        reviewSelectionBySession: nextSelection,
        intentCompileErrorBySession: nextError,
      };
    });

  const runResume = createRunResumeHandler({
    get,
    set,
    getScopeEpoch: () => projectScopeEpoch,
    resumeRequests,
    setResuming,
    setResumeError,
    clearEscalateFindings,
    clearB1State,
  });

  return {
    pausedReviewBySession: {},
    reviewPresentationUnavailableBySession: {},
    setReviewPresentationUnavailable: (sessionId, value) =>
      set((s) => {
        const next = { ...s.reviewPresentationUnavailableBySession };
        if (value) {
          next[sessionId] = {
            ...value,
            observedRun: useAppStore.getState().chainRunBySession?.[sessionId],
          };
        } else {
          delete next[sessionId];
        }
        return { reviewPresentationUnavailableBySession: next };
      }),
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
    clearReviewResumeError: (sessionIdParam) => {
      const sid = sessionIdParam ?? useAppStore.getState().agentSessionId;
      if (sid) setResumeError(sid, null);
    },
    reviewSelectionBySession: {},
    compiledIntentBySession: {},
    intentCompilingBySession: {},
    intentCompileErrorBySession: {},
    revisionScopeBySession: {},
    postWriteModeOverride: null,
    setRevisionScope: (sessionId, scope) =>
      set((s) => ({
        revisionScopeBySession: { ...s.revisionScopeBySession, [sessionId]: scope },
      })),
    setPostWriteModeOverride: (mode) => set({ postWriteModeOverride: mode }),
    setPausedReview: (sessionId, meta) =>
      set((s) => {
        if (!meta) {
          if (!(sessionId in s.pausedReviewBySession)) return s;
          const next = { ...s.pausedReviewBySession };
          delete next[sessionId];
          return { pausedReviewBySession: next };
        }
        const unavailable = { ...s.reviewPresentationUnavailableBySession };
        if (meta.chainRunId) delete unavailable[sessionId];
        return {
          pausedReviewBySession: { ...s.pausedReviewBySession, [sessionId]: meta },
          reviewPresentationUnavailableBySession: unavailable,
        };
      }),
    clearPausedReviewFor: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.pausedReviewBySession)) return s;
        const next = { ...s.pausedReviewBySession };
        delete next[sessionId];
        return { pausedReviewBySession: next };
      }),
    setReviewSelection: (sessionId, selection) =>
      set((s) => {
        if (selection === null) {
          if (!(sessionId in s.reviewSelectionBySession)) return s;
          const next = { ...s.reviewSelectionBySession };
          delete next[sessionId];
          return { reviewSelectionBySession: next };
        }
        return {
          reviewSelectionBySession: { ...s.reviewSelectionBySession, [sessionId]: selection },
        };
      }),
    clearReviewLocalStateFor: (sessionId) =>
      set((s) => {
        const hadAny =
          sessionId in s.reviewResumingBySession ||
          sessionId in s.reviewResumeErrorBySession ||
          sessionId in s.reviewSelectionBySession ||
          sessionId in s.compiledIntentBySession ||
          sessionId in s.intentCompilingBySession ||
          sessionId in s.intentCompileErrorBySession;
        const hadUnavailable = sessionId in s.reviewPresentationUnavailableBySession;
        if (!hadAny && !hadUnavailable) return s;
        return {
          reviewResumingBySession: filterKeyed(
            s.reviewResumingBySession,
            (sid) => sid !== sessionId,
          ),
          reviewResumeErrorBySession: filterKeyed(
            s.reviewResumeErrorBySession,
            (sid) => sid !== sessionId,
          ),
          reviewSelectionBySession: filterKeyed(
            s.reviewSelectionBySession,
            (sid) => sid !== sessionId,
          ),
          compiledIntentBySession: filterKeyed(
            s.compiledIntentBySession,
            (sid) => sid !== sessionId,
          ),
          intentCompilingBySession: filterKeyed(
            s.intentCompilingBySession,
            (sid) => sid !== sessionId,
          ),
          intentCompileErrorBySession: filterKeyed(
            s.intentCompileErrorBySession,
            (sid) => sid !== sessionId,
          ),
          reviewPresentationUnavailableBySession: filterKeyed(
            s.reviewPresentationUnavailableBySession,
            (sid) => sid !== sessionId,
          ),
        };
      }),

    reviewContinue: (sessionId, findingsSource, options) => {
      const sid = sessionId ?? useAppStore.getState().agentSessionId;
      if (sid) clearB1State(sid);
      return runResume(
        'continue',
        undefined,
        undefined,
        undefined,
        sessionId,
        undefined,
        findingsSource,
        options,
      ).then(() => undefined);
    },
    reviewRedo: (feedback, sessionId, findingsSource, revisionScope) =>
      runResume(
        'redo',
        feedback,
        undefined,
        undefined,
        sessionId,
        undefined,
        findingsSource,
        undefined,
        revisionScope,
      ),
    reviewAbort: (sessionId, findingsSource, options) => {
      const sid = sessionId ?? useAppStore.getState().agentSessionId;
      if (sid) clearB1State(sid);
      return runResume(
        'abort',
        undefined,
        undefined,
        undefined,
        sessionId,
        undefined,
        findingsSource,
        undefined,
        undefined,
        options,
      ).then(() => undefined);
    },

    compileIntent: async (userInstruction, sessionIdParam, draftTextParam, selectionOverride) => {
      const app = useAppStore.getState();
      const sessionId = sessionIdParam ?? app.agentSessionId;
      const project = app.currentProject;
      const trimmedInstruction = userInstruction.trim();
      const selection =
        selectionOverride ?? (sessionId ? get().reviewSelectionBySession[sessionId] : undefined);
      if (!sessionId || !project?.path || !trimmedInstruction || !selection?.text?.trim()) {
        return null;
      }
      if (get().intentCompilingBySession[sessionId] === true) return null;

      const meta = get().pausedReviewBySession[sessionId];
      const sourceProject = getSessionProject(sessionId);
      if (sourceProject && !sameProjectPath(sourceProject, project.path)) return null;

      const draftText =
        draftTextParam ?? meta?.draftContent ?? meta?.incompleteOutput?.rawContent ?? '';
      const projectPath = project.path;
      const scopeEpoch = projectScopeEpoch;
      const request = {};
      compileRequests.set(sessionId, request);

      set((s) => {
        const nextIntent = { ...s.compiledIntentBySession };
        const nextError = { ...s.intentCompileErrorBySession };
        delete nextIntent[sessionId];
        delete nextError[sessionId];
        return {
          compiledIntentBySession: nextIntent,
          intentCompileErrorBySession: nextError,
          intentCompilingBySession: { ...s.intentCompilingBySession, [sessionId]: true },
        };
      });

      const finishCompile = () => {
        if (compileRequests.get(sessionId) !== request) return;
        compileRequests.delete(sessionId);
        set((s) => {
          if (!(sessionId in s.intentCompilingBySession)) return s;
          const next = { ...s.intentCompilingBySession };
          delete next[sessionId];
          return { intentCompilingBySession: next };
        });
      };

      try {
        const auditFindings = meta?.revisionGuard?.findings
          ?.map((f) => f.evidence?.explanation || f.pattern || f.violatedScope)
          .filter(Boolean)
          .join('\n');
        const chapterContext =
          typeof meta?.briefContent === 'string'
            ? meta.briefContent
            : meta?.briefContent !== undefined
              ? JSON.stringify(meta.briefContent)
              : undefined;
        const compileFn =
          typeof window !== 'undefined' && hasDesktopMethod('chapter', 'compileRevisionIntent')
            ? (input: Parameters<typeof compileRevisionIntent>[0]) =>
                getDesktopBridge()!.chapter.compileRevisionIntent(input)
            : compileRevisionIntent;
        const activeScope: RevisionScopeChoice =
          get().revisionScopeBySession[sessionId] ?? 'local_patch';
        const res = await compileFn({
          projectPath,
          sessionId,
          selectedPassage: selection.text,
          userInstruction: trimmedInstruction,
          ...(chapterContext ? { chapterContext } : {}),
          ...(auditFindings ? { auditFindings } : {}),
          selectionFrom: selection.from,
          selectionTo: selection.to,
          draftText,
          revisionScope: activeScope,
        });
        if (
          compileRequests.get(sessionId) !== request ||
          scopeEpoch !== projectScopeEpoch ||
          !sameProjectPath(useAppStore.getState().currentProject?.path, projectPath) ||
          (meta && get().pausedReviewBySession[sessionId] !== meta)
        ) {
          finishCompile();
          return null;
        }
        finishCompile();
        if (res?.intent) {
          const anchor = res.intent.scope?.anchor ?? buildFallbackAnchor(draftText, selection);
          const intentWithAnchor: RevisionIntent = {
            ...res.intent,
            scope: {
              anchor,
              ...(res.intent.scope?.chapterId
                ? { chapterId: res.intent.scope.chapterId }
                : meta?.chapterId
                  ? { chapterId: meta.chapterId }
                  : {}),
            },
          };
          set((s) => ({
            compiledIntentBySession: {
              ...s.compiledIntentBySession,
              [sessionId]: intentWithAnchor,
            },
          }));
          return intentWithAnchor;
        }
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        const errMsg =
          res?.error || translate(locale, 'agent.intentCompileFailed', { error: 'unknown' });
        set((s) => ({
          intentCompileErrorBySession: { ...s.intentCompileErrorBySession, [sessionId]: errMsg },
        }));
        return null;
      } catch (err) {
        if (
          compileRequests.get(sessionId) !== request ||
          scopeEpoch !== projectScopeEpoch ||
          !sameProjectPath(useAppStore.getState().currentProject?.path, projectPath) ||
          (meta && get().pausedReviewBySession[sessionId] !== meta)
        ) {
          finishCompile();
          return null;
        }
        finishCompile();
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        const reason = err instanceof Error ? err.message : String(err);
        set((s) => ({
          intentCompileErrorBySession: {
            ...s.intentCompileErrorBySession,
            [sessionId]: translate(locale, 'agent.intentCompileFailed', { error: reason }),
          },
        }));
        return null;
      }
    },

    clearCompiledIntent: (sessionIdParam) => {
      const sid = sessionIdParam ?? useAppStore.getState().agentSessionId;
      if (!sid) return;
      compileRequests.delete(sid);
      set((s) => {
        if (!(sid in s.compiledIntentBySession) && !(sid in s.intentCompileErrorBySession))
          return s;
        const nextIntent = { ...s.compiledIntentBySession };
        const nextError = { ...s.intentCompileErrorBySession };
        delete nextIntent[sid];
        delete nextError[sid];
        return { compiledIntentBySession: nextIntent, intentCompileErrorBySession: nextError };
      });
    },

    confirmRedoWithIntent: (sessionIdParam, findingsSource, revisionScope) => {
      const sid = sessionIdParam ?? useAppStore.getState().agentSessionId;
      const intent = sid ? get().compiledIntentBySession[sid] : undefined;
      if (!sid || !intent) return Promise.resolve({ status: 'retained', reason: 'unavailable' });
      const feedback = intent.provenance.rawUserInstruction || intent.change.summary;
      const resolvedScope: RevisionScopeChoice =
        revisionScope ??
        get().revisionScopeBySession[sid] ??
        (intent.revisionScope === 'whole_chapter_reshape'
          ? 'whole_chapter_reshape'
          : 'local_patch');
      return runResume(
        'redo',
        feedback,
        intent,
        undefined,
        sid,
        undefined,
        findingsSource,
        undefined,
        resolvedScope,
      );
    },

    reviewAcceptFinal: (editedDraft, sessionId, feedback, findingsSource) => {
      const sid = sessionId ?? useAppStore.getState().agentSessionId;
      if (sid && get().reviewResumingBySession[sid] === true) return Promise.resolve();
      if (sid) clearB1State(sid);
      return runResume(
        'accept',
        feedback,
        undefined,
        undefined,
        sessionId,
        editedDraft,
        findingsSource,
      ).then(() => undefined);
    },

    forceAcceptGuard: (sessionId) => {
      const sid = sessionId ?? useAppStore.getState().agentSessionId;
      if (sid && get().reviewResumingBySession[sid] === true) return Promise.resolve();
      if (sid) clearB1State(sid);
      return runResume('redo', undefined, undefined, 'force-accept', sessionId).then(
        () => undefined,
      );
    },
  };
});

registerChapterReviewRuntimeHooks({
  isResuming: (sid) => useChapterReviewStore.getState().reviewResumingBySession[sid] === true,
  hasPausedReview: (sid) =>
    useChapterReviewStore.getState().pausedReviewBySession[sid] !== undefined,
  clearSession: (sid) => {
    const s = useChapterReviewStore.getState();
    s.clearPausedReviewFor(sid);
    s.clearReviewLocalStateFor(sid);
  },
  clearResumeError: (sid) => useChapterReviewStore.getState().clearReviewResumeError(sid),
  clearEscalateFindings: (sid) =>
    useAppStore.setState((s) => {
      if (!s.escalateFindingsBySession || !(sid in s.escalateFindingsBySession)) return s;
      const next = { ...s.escalateFindingsBySession };
      delete next[sid];
      return { escalateFindingsBySession: next };
    }),
  getPostWriteModeOverride: () => useChapterReviewStore.getState().postWriteModeOverride,
});

registerDomainStoreReset('chapter-review', () => {
  projectScopeEpoch += 1;
  const keep = (sid: string): boolean => getSessionProject(sid) !== undefined;
  const s = useChapterReviewStore.getState();
  useChapterReviewStore.setState({
    pausedReviewBySession: filterKeyed(s.pausedReviewBySession, keep),
    reviewResumingBySession: filterKeyed(s.reviewResumingBySession, keep),
    reviewResumeErrorBySession: filterKeyed(s.reviewResumeErrorBySession, keep),
    reviewSelectionBySession: filterKeyed(s.reviewSelectionBySession, keep),
    compiledIntentBySession: filterKeyed(s.compiledIntentBySession, keep),
    intentCompilingBySession: filterKeyed(s.intentCompilingBySession, keep),
    intentCompileErrorBySession: filterKeyed(s.intentCompileErrorBySession, keep),
    revisionScopeBySession: filterKeyed(s.revisionScopeBySession, keep),
    postWriteModeOverride: null,
    reviewPresentationUnavailableBySession: {},
  });
});
