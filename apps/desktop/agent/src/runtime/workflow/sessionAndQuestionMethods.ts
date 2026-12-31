import { randomUUID } from 'node:crypto';
import { balancedAskCategorySchema, type WorkbenchAuthority } from '@closure/shared-contracts';
import { listSessions } from '../../agent/persistence';
import {
  createSession,
  deleteSession,
  getSession,
  getSessionCapabilityMode,
  isValidParticipationGear,
  loadSession,
  truncateSessionFromMessage,
  updateSessionBehaviorMode,
  updateSessionCreationMode,
  updateSessionParticipationGear,
  updateSessionPermissionMode,
  updateSessionTitle,
} from '../../agent/session';
import { logger } from '../../logger';
import type { AuthorAnswer, PendingQuestionState, RuntimeStreamEvent } from '../../types';
import { cancelBgTasksForChildSession, cancelBgTasksForParent } from '../bgTasks';
import {
  collectChildDescendantIds,
  persistSession,
  releaseActiveChainGuardForSession,
} from './eventsAndGuards';
import { isShowcaseSandboxProjectPath } from './sessionAutoTitleHelper';
import { VerifiedWorkbenchAuthorityAbsentError } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export function buildSessionAndQuestionMethods(args: {
  ctx: WorkflowRuntimeContext;
  emitSessionTitleUpdated: (
    sessionId: string,
    title: string,
    titleSource: 'fallback' | 'auto' | 'manual',
    projectPath: string,
    fallbackSendEvent?: (event: RuntimeStreamEvent) => void,
  ) => void;
  abortAutoTitle: (sessionId: string) => void;
  rememberSweptPendingQuestions: (sessionId: string) => void;
  takeSweptPendingQuestion: (
    sessionId: string,
    questionId: string,
  ) => PendingQuestionState | undefined;
  landFallbackQuestionAnswer: (
    sessionId: string,
    question: PendingQuestionState,
    answer: AuthorAnswer,
  ) => AuthorAnswer & { fallback?: boolean };
}): Pick<
  WorkflowRuntime,
  | 'createSession'
  | 'getSession'
  | 'refreshWorkbenchAuthority'
  | 'setSessionPermissionMode'
  | 'setSessionBehaviorMode'
  | 'setSessionCreationMode'
  | 'setSessionParticipationGear'
  | 'listSessions'
  | 'renameSession'
  | 'deleteSession'
  | 'listChildDescendants'
  | 'truncateSessionFromMessage'
  | 'getRunState'
  | 'abortRun'
  | 'registerPendingConfirmation'
  | 'getPendingConfirmation'
  | 'resolveConfirmation'
  | 'registerPendingQuestion'
  | 'resolveQuestion'
  | 'listPendingQuestions'
  | 'questionChannel'
  | 'abortPendingQuestions'
  | 'dispatchDeepCardBoard'
  | 'consultCompletedCard'
> {
  const {
    ctx,
    emitSessionTitleUpdated,
    abortAutoTitle,
    rememberSweptPendingQuestions,
    takeSweptPendingQuestion,
    landFallbackQuestionAnswer,
  } = args;
  const {
    nativeDialogue,
    runtimeEventPump,
    questionChannel,
    chapterOperations,
    runState,
    permission,
    runtime,
  } = ctx;

  return {
    createSession(input) {
      const isSandbox = isShowcaseSandboxProjectPath(input.projectPath);
      const requestedMode = isSandbox ? 'discussion' : (input.mode ?? 'execution');
      const session = createSession({
        id: input.id,
        agentName: input.agentName,
        projectPath: input.projectPath,
        permissionMode: requestedMode,
        trackScope: isSandbox ? 'public' : input.trackScope,
        boundChapterId: input.boundChapterId,
        behaviorMode: input.behaviorMode,
        participationGear: input.participationGear,
        creationMode: input.creationMode,
      });
      if (
        !isSandbox &&
        requestedMode === 'execution' &&
        session.capabilityMode !== 'readonly' &&
        session.capabilityMode !== 'discuss'
      ) {
        updateSessionPermissionMode(session.id, 'execution');
      }
      return session;
    },

    getSession(id, projectPath) {
      const cached = getSession(id);
      if (cached) return projectPath && cached.projectPath !== projectPath ? undefined : cached;
      if (!projectPath) return undefined;
      const restored = loadSession(id, projectPath);
      if (restored?.pendingQuestions?.length) {
        for (const question of restored.pendingQuestions) {
          runtimeEventPump?.(id, {
            type: 'question_pending',
            data: {
              questionId: question.questionId,
              question: question.question,
              ...(question.readContextChoices !== undefined
                ? { readContextChoices: question.readContextChoices }
                : {}),
              ...(question.ordinalDomains !== undefined
                ? { ordinalDomains: question.ordinalDomains }
                : {}),
              ...(question.readContextQuestion !== undefined
                ? { readContextQuestion: question.readContextQuestion }
                : {}),
              ...(question.candidates ? { candidates: question.candidates } : {}),
              projectPath: restored.projectPath,
            },
          });
        }
      }
      return restored;
    },

    async refreshWorkbenchAuthority(id) {
      const session = getSession(id);
      if (!session || !nativeDialogue?.readNativeWorkbench)
        throw new Error('workbench-authority-projection-unavailable');
      const isSandbox = isShowcaseSandboxProjectPath(session.projectPath);
      const isReadonlySession =
        session.permissionMode === 'readonly' ||
        session.capabilityMode === 'readonly' ||
        getSessionCapabilityMode(id) === 'readonly';
      let authority = await nativeDialogue.readNativeWorkbench({
        projectPath: session.projectPath,
        sessionId: id,
      });
      const setModePort = (
        nativeDialogue as {
          setNativeWorkbenchMode?: (input: {
            projectPath: string;
            sessionId: string;
            state: 'discussion' | 'execution';
          }) => Promise<WorkbenchAuthority>;
        }
      ).setNativeWorkbenchMode;
      if (
        (authority === undefined ||
          (authority !== null && authority.revision === 0 && authority.state === 'discussion')) &&
        !isSandbox &&
        !isReadonlySession &&
        session.permissionMode === 'execution' &&
        setModePort !== undefined
      ) {
        authority = await setModePort({
          projectPath: session.projectPath,
          sessionId: id,
          state: 'execution',
        });
      }
      if (authority === undefined) throw new VerifiedWorkbenchAuthorityAbsentError();
      if (!authority || authority.sessionId !== id)
        throw new Error('workbench-authority-projection-owner-mismatch');
      if (isReadonlySession) {
        updateSessionPermissionMode(id, 'readonly');
        return authority.state === 'execution'
          ? { ...authority, state: 'discussion', grant: undefined }
          : authority;
      }
      if (isSandbox && authority.state === 'execution') {
        updateSessionPermissionMode(id, 'discussion');
        return { ...authority, state: 'discussion', grant: undefined };
      }
      updateSessionPermissionMode(id, authority.state);
      return authority;
    },

    setSessionPermissionMode(id, mode) {
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      if (mode !== 'discussion' && mode !== 'execution') return false;
      if (
        session.permissionMode === 'readonly' ||
        session.capabilityMode === 'readonly' ||
        getSessionCapabilityMode(id) === 'readonly'
      ) {
        return false;
      }
      if (mode === 'execution' && isShowcaseSandboxProjectPath(session.projectPath)) return false;
      updateSessionPermissionMode(id, mode);
      return true;
    },

    setSessionBehaviorMode(id, behaviorMode) {
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionBehaviorMode(id, behaviorMode);
      return true;
    },

    setSessionCreationMode(id, creationMode) {
      if (typeof creationMode !== 'boolean') return false;
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionCreationMode(id, creationMode);
      return true;
    },

    setSessionParticipationGear(id, gear, gearOptions) {
      if (!isValidParticipationGear(gear)) return false;
      if (
        gearOptions?.balancedAskCategories !== undefined &&
        (gearOptions.balancedAskCategories.length < 1 ||
          !gearOptions.balancedAskCategories.every(
            (c) => balancedAskCategorySchema.safeParse(c).success,
          ))
      ) {
        return false;
      }
      if (
        gearOptions?.trustAdjudication !== undefined &&
        typeof gearOptions.trustAdjudication !== 'boolean'
      ) {
        return false;
      }
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionParticipationGear(id, gear, gearOptions);
      return true;
    },

    listSessions(projectPath) {
      if (!projectPath) return { sessions: [] };
      return { sessions: listSessions(projectPath) };
    },

    renameSession(id, title, projectPath) {
      if (!getSession(id) && projectPath) loadSession(id, projectPath);
      abortAutoTitle(id);
      const result = updateSessionTitle(id, title, 'manual');
      if (!result.updated) {
        return {
          ok: false,
          reason: result.reason === 'invalid-title' ? 'invalid-title' : 'not-found',
        };
      }
      emitSessionTitleUpdated(id, result.title, 'manual', result.session.projectPath);
      return { ok: true, sessionId: id, title: result.title, titleSource: 'manual' };
    },

    deleteSession(id, projectPath, opts) {
      if (!getSession(id) && projectPath) loadSession(id, projectPath);
      cancelBgTasksForParent(id);
      cancelBgTasksForChildSession(id);
      questionChannel.abortSession(id);
      releaseActiveChainGuardForSession(id);
      const deletedDescendants: string[] = [];
      if (opts?.cascadeChildren && projectPath) {
        let descendantIds: string[] = [];
        try {
          descendantIds = collectChildDescendantIds(id, listSessions(projectPath));
        } catch (err) {
          logger.warn(
            { sessionId: id, projectPath, err: err instanceof Error ? err.message : String(err) },
            'deleteSession cascade: descendant enumeration failed — degrading to single delete',
          );
        }
        for (const descendantId of descendantIds) {
          try {
            deletedDescendants.push(...runtime.deleteSession(descendantId, projectPath).deleted);
          } catch (err) {
            logger.warn(
              {
                sessionId: id,
                descendantId,
                projectPath,
                err: err instanceof Error ? err.message : String(err),
              },
              'deleteSession cascade: descendant delete failed — continuing with remaining descendants',
            );
          }
        }
      }
      const removedSelf = deleteSession(id);
      return { deleted: removedSelf ? [id, ...deletedDescendants] : deletedDescendants };
    },

    listChildDescendants(id, projectPath) {
      if (!projectPath) return [];
      return collectChildDescendantIds(id, listSessions(projectPath));
    },

    truncateSessionFromMessage(id, messageId) {
      if (!getSession(id)) return { ok: false, reason: 'not-found' };
      return truncateSessionFromMessage(id, messageId);
    },

    getRunState(sessionId) {
      return runState.getSnapshot(sessionId);
    },

    abortRun(sessionId) {
      questionChannel.abortSession(sessionId);
      void chapterOperations
        .get(sessionId)
        ?.cancel('author aborted chapter chain')
        .catch((err) => {
          logger.error({ sessionId, err }, 'native chapter operation cancellation failed');
        });
      return runState.abortRun(sessionId);
    },

    registerPendingConfirmation(sessionId, toolName, input) {
      const result = permission.evaluate({ sessionId, toolName, input });
      if (result.action !== 'ask') {
        throw new Error(`tool "${toolName}" did not produce a pending confirmation`);
      }
      return result.pending;
    },

    getPendingConfirmation(sessionId) {
      return permission.getPending(sessionId);
    },

    resolveConfirmation(sessionId, callId, approved) {
      return permission.resolvePending(sessionId, callId, approved);
    },

    registerPendingQuestion(sessionId, input) {
      const session = getSession(sessionId);
      if (!session) throw new Error(`session "${sessionId}" not found`);
      const state: PendingQuestionState = {
        sessionId,
        questionId: randomUUID(),
        question: input.question,
        ...(input.candidates ? { candidates: input.candidates } : {}),
        projectPath: session.projectPath,
        createdAt: Date.now(),
      };
      questionChannel.register(sessionId, state, undefined);
      return state;
    },

    resolveQuestion(
      sessionId,
      questionId,
      answer,
      projectPath,
    ): AuthorAnswer & { fallback?: boolean } {
      const recoverySession =
        getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
      const recovered = recoverySession?.pendingQuestions?.find(
        (question) => question.questionId === questionId && question.nativeRecovery !== undefined,
      );
      if (recoverySession && recovered) {
        const resolved = landFallbackQuestionAnswer(sessionId, recovered, answer);
        recoverySession.pendingQuestions = recoverySession.pendingQuestions?.filter(
          (question) => question.questionId !== questionId,
        );
        if (!recoverySession.pendingQuestions?.length) recoverySession.pendingQuestions = undefined;
        persistSession(recoverySession);
        return resolved;
      }
      try {
        return questionChannel.resolve(sessionId, questionId, answer);
      } catch (err) {
        const session =
          getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
        const pendingQuestions = session?.pendingQuestions;
        const pendingQuestion = pendingQuestions?.find((q) => q.questionId === questionId);
        if (!session || !pendingQuestions || !pendingQuestion) {
          const swept = takeSweptPendingQuestion(sessionId, questionId);
          if (swept !== undefined) return landFallbackQuestionAnswer(sessionId, swept, answer);
          throw err;
        }
        session.pendingQuestions = pendingQuestions.filter((q) => q.questionId !== questionId);
        if (session.pendingQuestions.length === 0) session.pendingQuestions = undefined;
        persistSession(session);
        return landFallbackQuestionAnswer(sessionId, pendingQuestion, answer);
      }
    },

    listPendingQuestions(sessionId, projectPath) {
      const pending = questionChannel.listPending(sessionId);
      if (pending.length > 0) return pending;
      const session =
        getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
      return session?.pendingQuestions ?? [];
    },

    questionChannel,

    abortPendingQuestions(sessionId) {
      rememberSweptPendingQuestions(sessionId);
      questionChannel.abortSession(sessionId);
    },

    async dispatchDeepCardBoard(input) {
      if (!nativeDialogue?.dispatchDeepCardBoard) return undefined;
      return nativeDialogue.dispatchDeepCardBoard(input);
    },

    async consultCompletedCard(input) {
      if (!nativeDialogue?.consultCompletedCard) return undefined;
      return nativeDialogue.consultCompletedCard(input);
    },
  };
}
