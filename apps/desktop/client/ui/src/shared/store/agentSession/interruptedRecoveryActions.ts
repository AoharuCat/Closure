import {
  isAuthorUserMessage,
  lastRetryableUserMessage,
  listAgentBgTasks,
  listInterruptedWork as apiListInterruptedWork,
  recoverInterruptedWork as apiRecoverInterruptedWork,
  resumeAgentBgTask as apiResumeAgentBgTask,
} from '../../api/agent';
import type { AgentBgTaskView } from '../agentEvents';
import { omitSessionChatIncidentCards } from '../sessionChatIncidentCards';
import { useToastStore } from '../toastStore';
import { translate } from '../../i18n/useI18n';
import { normalizeProjectPathForCompare, sameProjectPath } from '../projectRunBusy';
import {
  handleDiscussionBlockedChainsFallback,
  isAuthorityRevokedErr,
  isChainItemKind,
  isDiscussionModeRevokedErr,
} from './interruptedRecoveryHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice } from './types';

/** Single-source predicate checking whether the interrupted banner is dismissed for a project. */
export function isInterruptedBannerDismissedForProject(
  state: {
    interruptedBannerDismissed?: boolean;
    interruptedBannerDismissedByProject?: Record<string, boolean>;
  },
  projectPath: string | undefined,
): boolean {
  if (!projectPath) return Boolean(state.interruptedBannerDismissed);
  const projectKey = normalizeProjectPathForCompare(projectPath);
  const byProject = state.interruptedBannerDismissedByProject;
  if (byProject && Object.keys(byProject).length > 0) return Boolean(byProject[projectKey]);
  return Boolean(state.interruptedBannerDismissed);
}

export function createInterruptedRecoveryActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  | 'bgTasksByChildSession'
  | 'loadAgentBgTasks'
  | 'interruptedWorkItems'
  | 'interruptedBannerDismissed'
  | 'interruptedBannerDismissedByProject'
  | 'recoveringInterruptedWork'
  | 'recoveringItemIds'
  | 'resumingBgTaskIds'
  | 'interruptedRecoveryError'
  | 'loadInterruptedWork'
  | 'dismissInterruptedBanner'
  | 'clearAgentError'
  | 'recoverInterruptedWork'
  | 'resumeAgentTurn'
  | 'resumeAgentBgTask'
> {
  const { set, get } = coord;

  return {
    bgTasksByChildSession: {},
    interruptedWorkItems: [],
    interruptedBannerDismissed: false,
    interruptedBannerDismissedByProject: {},
    recoveringInterruptedWork: false,
    recoveringItemIds: [],
    resumingBgTaskIds: [],
    interruptedRecoveryError: null,

    async loadAgentBgTasks() {
      const projectPath = get().currentProject?.path;
      if (!projectPath) return;
      const epoch = coord.projectEpoch;
      try {
        const { tasks } = await listAgentBgTasks(projectPath);
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
        set((s) => {
          const next = { ...s.bgTasksByChildSession };
          for (const t of tasks) {
            next[t.childSessionId] = {
              taskId: t.taskId,
              childSessionId: t.childSessionId,
              parentSessionId: t.parentSessionId,
              role: t.role,
              projectPath: t.projectPath,
              status: t.status,
              notify: t.notify,
              ...(t.promptDigest ? { digest: t.promptDigest } : {}),
              ...(t.error ? { error: t.error } : {}),
              ...(t.resumedBy ? { resumedBy: t.resumedBy } : {}),
              ...(typeof t.autoResumeCount === 'number'
                ? { autoResumeCount: t.autoResumeCount }
                : {}),
              startedAt: t.startedAt,
              updatedAt: t.updatedAt,
            };
          }
          return { bgTasksByChildSession: next };
        });
      } catch {
        /* hydrate failures are silent; bg-update events still drive the task strip */
      }
    },

    async loadInterruptedWork() {
      const projectPath = get().currentProject?.path;
      if (!projectPath) {
        set({
          interruptedWorkItems: [],
          interruptedBannerDismissed: false,
          interruptedRecoveryError: null,
        });
        return;
      }
      const epoch = coord.projectEpoch;
      try {
        const { items } = await apiListInterruptedWork({ projectPath });
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
        const validItems = (items ?? []).filter(
          (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
        );
        const projectKey = normalizeProjectPathForCompare(projectPath);
        set((s) => {
          const nextByProject = { ...s.interruptedBannerDismissedByProject };
          if (validItems.length === 0) delete nextByProject[projectKey];
          return {
            interruptedWorkItems: validItems,
            interruptedBannerDismissedByProject: nextByProject,
            interruptedBannerDismissed: Boolean(nextByProject[projectKey]),
          };
        });
      } catch {
        /* silent fault tolerance */
      }
    },

    dismissInterruptedBanner() {
      const projectPath = get().currentProject?.path;
      const projectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
      set((s) => ({
        interruptedBannerDismissed: true,
        ...(projectKey
          ? {
              interruptedBannerDismissedByProject: {
                ...s.interruptedBannerDismissedByProject,
                [projectKey]: true,
              },
            }
          : {}),
      }));
    },

    clearAgentError() {
      set((s) => {
        const sid = s.agentSessionId;
        const p = s.currentProject?.path;
        const cards = s.runtimeIncidentCards;
        const st = s.agentSessionStatus;
        const next = omitSessionChatIncidentCards(cards, sid, p);
        const curRunState = sid ? s.agentRunStates?.[sid] : undefined;
        return {
          agentError: null,
          ...(st === 'interrupted' || st === 'error' ? { agentSessionStatus: 'idle' } : {}),
          ...(sid && curRunState?.phase === 'error'
            ? {
                agentRunStates: {
                  ...s.agentRunStates,
                  [sid]: { ...curRunState, phase: 'idle', activity: undefined },
                },
              }
            : {}),
          ...(next !== cards ? { runtimeIncidentCards: next } : {}),
        };
      });
    },

    async recoverInterruptedWork(input) {
      const currentProjectPath = get().currentProject?.path;
      if (!currentProjectPath) return null;
      if (input?.projectPath && !sameProjectPath(input.projectPath, currentProjectPath)) {
        return null;
      }
      const projectPath = currentProjectPath;
      const projectKey = normalizeProjectPathForCompare(projectPath);
      const epoch = coord.projectEpoch;
      const action = input?.action ?? 'resume';
      const allItems = get().interruptedWorkItems;
      const currentProjectItems = allItems.filter(
        (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
      );
      const foreignIds = new Set(
        allItems
          .filter((item) => !item?.projectPath || !sameProjectPath(item.projectPath, projectPath))
          .map((item) => item.id),
      );
      const requestedIds = input?.itemIds;
      const scopedItemIds = requestedIds
        ? requestedIds.filter((id) => !foreignIds.has(id))
        : currentProjectItems.map((item) => item.id);
      if (requestedIds && requestedIds.length > 0 && scopedItemIds.length === 0) return null;
      const isBatch = input?.batch === true || !requestedIds;
      if (!isBatch && scopedItemIds.length > 0) {
        set((s) => ({
          recoveringItemIds: Array.from(new Set([...s.recoveringItemIds, ...scopedItemIds])),
          interruptedRecoveryError: null,
        }));
      } else {
        set({ recoveringInterruptedWork: true, interruptedRecoveryError: null });
      }
      try {
        const res = await apiRecoverInterruptedWork({
          projectPath,
          ...(scopedItemIds.length > 0 || requestedIds ? { itemIds: scopedItemIds } : {}),
          action,
        });
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return res;
        const legacyRecoveredIds = (res as { recoveredIds?: string[] }).recoveredIds ?? [];
        const removedSet = new Set<string>([
          ...(res.resumedIds ?? []),
          ...legacyRecoveredIds,
          ...(res.dismissedIds ?? []),
          ...(action === 'dismiss' ? scopedItemIds : []),
        ]);
        const failedList = res.failed ?? [];
        const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
        const discussionBlockedChains =
          action === 'resume'
            ? failedList.filter(
                (f) => isChainItemKind(f.kind) && isDiscussionModeRevokedErr(f.error),
              )
            : [];
        const nonExecutionBlockedChains =
          action === 'resume'
            ? failedList.filter(
                (f) =>
                  isChainItemKind(f.kind) &&
                  isAuthorityRevokedErr(f.error) &&
                  !isDiscussionModeRevokedErr(f.error),
              )
            : [];
        const authorityBlockedChains = [...discussionBlockedChains, ...nonExecutionBlockedChains];
        const failedNotice =
          discussionBlockedChains.length > 0
            ? translate(locale, 'agent.interruptedBanner.discussionModeHint')
            : nonExecutionBlockedChains.length > 0
              ? translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint')
              : failedList.length > 0
                ? translate(locale, 'agent.interruptedBanner.partialFailed', {
                    count: failedList.length,
                  })
                : null;
        const activeSid = get().agentSessionId;
        const activeTurnRecovered = Boolean(
          activeSid &&
            currentProjectItems.some(
              (item) =>
                removedSet.has(item.id) &&
                (item.kind === 'dialogue-turn' || (item.kind as string) === 'session_turn') &&
                item.sessionId === activeSid,
            ),
        );
        set((s) => {
          const nextItems = s.interruptedWorkItems.filter(
            (item) =>
              !(
                Boolean(item?.projectPath) &&
                sameProjectPath(item.projectPath, projectPath) &&
                removedSet.has(item.id)
              ),
          );
          const hasRemainingForProject = nextItems.some(
            (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
          );
          const nextByProject = { ...s.interruptedBannerDismissedByProject };
          if (!hasRemainingForProject || authorityBlockedChains.length > 0) {
            delete nextByProject[projectKey];
          }
          const nextIncidents =
            activeTurnRecovered && (action === 'resume' || action === 'dismiss')
              ? omitSessionChatIncidentCards(s.runtimeIncidentCards, activeSid, projectPath)
              : s.runtimeIncidentCards;
          return {
            interruptedWorkItems: nextItems,
            interruptedBannerDismissedByProject: nextByProject,
            interruptedBannerDismissed:
              authorityBlockedChains.length > 0 ? false : Boolean(nextByProject[projectKey]),
            interruptedRecoveryError: failedNotice,
            ...(nextIncidents !== s.runtimeIncidentCards
              ? { runtimeIncidentCards: nextIncidents }
              : {}),
            ...(activeTurnRecovered && action === 'resume'
              ? { agentError: null, agentSessionStatus: 'running', activeSessionRunning: true }
              : {}),
            ...(activeTurnRecovered && action === 'dismiss'
              ? { agentError: null, agentSessionStatus: 'idle' }
              : {}),
          };
        });
        if (discussionBlockedChains.length > 0) {
          await handleDiscussionBlockedChainsFallback({
            coord,
            epoch,
            projectPath,
            projectKey,
            locale,
            currentProjectItems,
            failedList,
            discussionBlockedChains,
            nonExecutionBlockedChains,
          });
          if (!coord.isCurrentProjectScope(epoch, projectPath)) return res;
        } else if (
          nonExecutionBlockedChains.length > 0 &&
          coord.isCurrentProjectScope(epoch, projectPath)
        ) {
          const hint = translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint');
          set((s) => {
            const nextByProject = { ...s.interruptedBannerDismissedByProject };
            delete nextByProject[projectKey];
            return {
              interruptedBannerDismissedByProject: nextByProject,
              interruptedBannerDismissed: false,
              interruptedRecoveryError: hint,
            };
          });
          useToastStore.getState().showToast(hint, 'warning', 6000);
        }
        if (action === 'resume') void get().loadAgentBgTasks();
        return res;
      } catch (err) {
        if (coord.isCurrentProjectScope(epoch, projectPath)) {
          const msg = err instanceof Error ? err.message : String(err);
          set({ interruptedRecoveryError: msg });
        }
        return null;
      } finally {
        if (coord.isCurrentProjectScope(epoch, projectPath)) {
          if (!isBatch && scopedItemIds.length > 0) {
            const idSet = new Set(scopedItemIds);
            set((s) => ({
              recoveringItemIds: s.recoveringItemIds.filter((id) => !idSet.has(id)),
            }));
          } else {
            set({ recoveringInterruptedWork: false });
          }
        }
      }
    },

    async resumeAgentTurn(input) {
      const state = get();
      const projectPath = state.currentProject?.path;
      const sessionId = state.agentSessionId;
      if (
        !projectPath ||
        !sessionId ||
        state.activeSessionRunning ||
        state.sessionSwitching ||
        state.agentViewReadonly
      ) {
        return false;
      }
      const targetMsg = input.targetUserMessageId
        ? (state.agentMessages.find(
            (m) => m.id === input.targetUserMessageId && isAuthorUserMessage(m),
          ) ?? lastRetryableUserMessage(state.agentMessages))
        : lastRetryableUserMessage(state.agentMessages);
      if (targetMsg) {
        return get().sendAgentMessage(
          targetMsg.content,
          { projectPath, sessionId, messageId: targetMsg.id },
          {
            resumeTurn: {
              mode: input.mode,
              targetUserMessageId: input.targetUserMessageId ?? targetMsg.id,
            },
          },
        );
      }
      if (input.mode === 'continue') {
        return get().sendAgentMessage('', undefined, {
          resumeTurn: {
            mode: 'continue',
            ...(input.targetUserMessageId
              ? { targetUserMessageId: input.targetUserMessageId }
              : {}),
          },
        });
      }
      return false;
    },

    async resumeAgentBgTask(input) {
      const { taskId, additionalPrompt, initiatedBy = 'author' } = input;
      if (!taskId) return null;
      const projectPath = get().currentProject?.path;
      const epoch = coord.projectEpoch;
      set((s) => ({
        resumingBgTaskIds: s.resumingBgTaskIds.includes(taskId)
          ? s.resumingBgTaskIds
          : [...s.resumingBgTaskIds, taskId],
      }));
      try {
        const res = await apiResumeAgentBgTask({
          taskId,
          ...(additionalPrompt ? { additionalPrompt } : {}),
          initiatedBy,
        });
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return res;
        if (res.ok) {
          const t = res.task;
          set((s) => {
            const prev = s.bgTasksByChildSession[t.childSessionId];
            const now = Date.now();
            const nextEntry: AgentBgTaskView = {
              taskId: t.taskId,
              childSessionId: t.childSessionId,
              parentSessionId: t.parentSessionId ?? prev?.parentSessionId ?? null,
              role: t.role,
              ...(t.projectPath
                ? { projectPath: t.projectPath }
                : prev?.projectPath
                  ? { projectPath: prev.projectPath }
                  : {}),
              status: t.status,
              notify: prev?.notify ?? 'toast',
              ...(t.promptDigest
                ? { digest: t.promptDigest }
                : prev?.digest
                  ? { digest: prev.digest }
                  : {}),
              resumedBy: t.resumedBy ?? initiatedBy,
              ...(typeof t.autoResumeCount === 'number'
                ? { autoResumeCount: t.autoResumeCount }
                : {}),
              startedAt: t.startedAt ?? prev?.startedAt ?? now,
              updatedAt: t.updatedAt ?? now,
            };
            const nextInterrupted = s.interruptedWorkItems.filter((item) => {
              const ext = item as { taskId?: string; childSessionId?: string };
              return (
                ext.taskId !== taskId &&
                ext.childSessionId !== t.childSessionId &&
                item.sessionId !== t.childSessionId &&
                item.id !== `bg-task:${taskId}` &&
                item.id !== `bg_task:${taskId}` &&
                item.id !== `bg:${taskId}` &&
                item.id !== taskId
              );
            });
            return {
              bgTasksByChildSession: { ...s.bgTasksByChildSession, [t.childSessionId]: nextEntry },
              interruptedWorkItems: nextInterrupted,
            };
          });
        } else {
          const locale =
            (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
          useToastStore
            .getState()
            .showToast(
              res.error || translate(locale, 'agent.bgTaskFailedToast', { role: taskId }),
              'error',
              5000,
            );
        }
        return res;
      } catch (err) {
        const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
        const detail = err instanceof Error ? err.message : String(err);
        useToastStore
          .getState()
          .showToast(
            detail || translate(locale, 'agent.bgTaskFailedToast', { role: taskId }),
            'error',
            5000,
          );
        return null;
      } finally {
        set((s) => ({ resumingBgTaskIds: s.resumingBgTaskIds.filter((id) => id !== taskId) }));
      }
    },
  };
}
