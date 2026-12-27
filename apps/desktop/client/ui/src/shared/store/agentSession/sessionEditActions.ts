import {
  compactAgentSession,
  forkAgentSession as forkSessionAtEntry,
  normalizeCompactSessionOutcome,
  renameAgentSession as apiRenameAgentSession,
  truncateAgentSession as truncateSession,
  type CompactSessionOutcome,
} from '../../api/agent';
import { hasDesktopMethod } from '../../api/callDesktop';
import { useToastStore } from '../toastStore';
import { translate } from '../../i18n/useI18n';
import { omitSessionChatIncidentCards } from '../sessionChatIncidentCards';
import { sameProjectPath } from '../projectRunBusy';
import {
  nativeForkTarget,
  resolveCompactFailureToast,
  writeSessionTitleOverride,
} from '../agentSessionHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice } from './types';

export function createSessionEditActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  'truncateAgentMessages' | 'forkAgentMessage' | 'compactAgentContext' | 'renameAgentSession'
> {
  const { set, get } = coord;

  return {
    async truncateAgentMessages(messageId) {
      const state = get();
      if (!state.agentSessionId || state.activeSessionRunning || state.forkingSessionId !== null) {
        return { ok: false, reason: 'running' };
      }
      const index = state.agentMessages.findIndex((m) => m.id === messageId);
      if (index === -1) return { ok: false, reason: 'not-found' };
      const tail = state.agentMessages.slice(index);
      const hasToolActivity = tail.some(
        (m) =>
          m.role === 'tool' || (m.toolCalls?.length ?? 0) > 0 || (m.toolResults?.length ?? 0) > 0,
      );
      if (hasToolActivity) return { ok: false, reason: 'tool-activity' };
      const epoch = coord.projectEpoch;
      const projectPath = state.currentProject?.path;
      const targetSessionId = state.agentSessionId;
      const switchToken = coord.sessionSwitchToken;
      const result = await truncateSession(targetSessionId, messageId);
      if (
        result.ok &&
        coord.isCurrentProjectScope(epoch, projectPath) &&
        get().agentSessionId === targetSessionId &&
        coord.sessionSwitchToken === switchToken
      ) {
        set((s) => {
          const latestMessages = s.agentMessages;
          const latestIndex = latestMessages.findIndex((m) => m.id === messageId);
          if (latestIndex === -1) return s;
          const nextIncidents = omitSessionChatIncidentCards(
            s.runtimeIncidentCards,
            targetSessionId,
            projectPath,
          );
          return {
            agentMessages: latestMessages.slice(0, latestIndex),
            agentError: null,
            ...(nextIncidents !== s.runtimeIncidentCards
              ? { runtimeIncidentCards: nextIncidents }
              : {}),
          };
        });
      }
      return result;
    },

    async forkAgentMessage(messageId) {
      const state = get();
      const locale = state.resolvedLocale ?? 'zh-CN';
      const showToast = useToastStore.getState().showToast;
      if (state.forkingSessionId !== null) {
        showToast(translate(locale, 'agent.forkBusy'), 'warning');
        return false;
      }
      const message = state.agentMessages.find((entry) => entry.id === messageId);
      const target = message
        ? nativeForkTarget(state, message)
        : { ok: false as const, reason: 'no-anchor' as const };
      if (!target.ok) {
        showToast(
          translate(
            locale,
            target.reason === 'busy' ? 'agent.forkSourceBusy' : 'agent.forkNoAnchor',
          ),
          'warning',
        );
        return false;
      }
      const projectPath = state.currentProject!.path!;
      const epoch = coord.projectEpoch;
      const switchToken = coord.sessionSwitchToken;
      set({ forkingSessionId: target.sessionId });
      try {
        const fork = await forkSessionAtEntry(target.sessionId, target.message);
        if (!sameProjectPath(fork.projectPath, projectPath)) {
          throw new Error('native-session-fork:result-project-conflict');
        }
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return true;
        void get().loadAgentSessions();
        if (get().agentSessionId !== target.sessionId || coord.sessionSwitchToken !== switchToken) {
          return true;
        }
        const selecting = get().switchAgentSession(fork.id);
        const selectionToken = coord.sessionSwitchToken;
        await selecting;
        if (
          !coord.isCurrentProjectScope(epoch, projectPath) ||
          coord.sessionSwitchToken !== selectionToken
        ) {
          return true;
        }
        if (get().agentSessionId !== fork.id) {
          showToast(translate(locale, 'agent.forkOpenFailed'), 'error');
          return false;
        }
        showToast(translate(locale, 'agent.forkCreated'), 'success');
        return true;
      } catch (error) {
        if (coord.isCurrentProjectScope(epoch, projectPath)) {
          const detail = error instanceof Error ? error.message : String(error);
          showToast(translate(locale, 'agent.forkFailed', { detail }), 'error');
        }
        return false;
      } finally {
        if (coord.projectEpoch === epoch && get().forkingSessionId === target.sessionId) {
          set({ forkingSessionId: null });
        }
      }
    },

    async compactAgentContext(explicitSessionId) {
      const sid = explicitSessionId ?? get().agentSessionId;
      if (!sid || get().compactingSessionIds[sid]) return null;
      set((s) => ({ compactingSessionIds: { ...s.compactingSessionIds, [sid]: true } }));
      const locale = get().resolvedLocale ?? 'zh-CN';
      let outcome: CompactSessionOutcome;
      try {
        outcome = normalizeCompactSessionOutcome(await compactAgentSession(sid));
      } catch (err) {
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        outcome = {
          ok: false,
          reason: /project-restore-in-progress/i.test(detail) ? 'project-busy' : 'error',
          ...(detail.trim() ? { detail: detail.trim() } : {}),
        };
      } finally {
        set((s) => {
          if (!s.compactingSessionIds[sid]) return s;
          const { [sid]: _done, ...rest } = s.compactingSessionIds;
          return { compactingSessionIds: rest };
        });
      }
      const feedback = resolveCompactFailureToast(outcome, locale);
      if (feedback) {
        useToastStore.getState().showToast(feedback.message, feedback.variant, feedback.duration);
      }
      return outcome;
    },

    async renameAgentSession(sessionId, rawTitle) {
      const trimmed = rawTitle
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!sessionId || !trimmed) return;
      const projectPath = get().currentProject?.path;
      const previousSession = get().agentSessions.find((sess) => sess.id === sessionId);
      coord.pendingSessionTitles.delete(sessionId);
      set((s) => ({
        agentSessions: s.agentSessions.map((sess) =>
          sess.id === sessionId ? { ...sess, title: trimmed, titleSource: 'manual' } : sess,
        ),
      }));
      if (!hasDesktopMethod('agent', 'renameAgentSession')) {
        writeSessionTitleOverride(projectPath, sessionId, trimmed);
        return;
      }
      try {
        const result = await apiRenameAgentSession(sessionId, trimmed, projectPath);
        if (result.ok) {
          writeSessionTitleOverride(projectPath, sessionId, null);
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId
                ? { ...sess, title: result.title, titleSource: 'manual' }
                : sess,
            ),
          }));
        } else if (previousSession) {
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId ? previousSession : sess,
            ),
          }));
        }
      } catch {
        if (previousSession) {
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId ? previousSession : sess,
            ),
          }));
        }
      }
    },
  };
}
