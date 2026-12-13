import { useMemo, type Ref } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { deriveSessionBadge, getSessionProject } from '../../shared/store/agentEvents';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import { pendingAuthorProfilePatchResults } from '../../features/agent-panel/AuthorProfilePatchCard';
import { pendingSettingMdPatchResults } from '../../features/agent-panel/SettingMdPatchCard';

type WorkbenchRailStateSlice = Pick<
  ReturnType<typeof useAppStore.getState>,
  | 'currentProject'
  | 'agentSessions'
  | 'agentSessionId'
  | 'activeSessionRunning'
  | 'agentRunStates'
  | 'pendingQuestionsBySession'
  | 'chainRunBySession'
  | 'agentMessages'
  | 'resolvedAuthorProfilePatches'
  | 'resolvedSettingMdPatches'
  | 'agentError'
>;

/** Project-local projection of existing activity; it never opens or stops a run. */
export function workbenchRailStatus(
  s: WorkbenchRailStateSlice,
): 'waiting' | 'running' | 'error' | 'idle' {
  const path = s.currentProject?.path;
  if (!path) return 'idle';
  const listedSessions = new Set(s.agentSessions.map((session) => session.id));
  const sessions = new Set([
    ...listedSessions,
    ...Object.keys(s.agentRunStates),
    ...Object.keys(s.pendingQuestionsBySession),
    ...Object.keys(s.chainRunBySession),
  ]);
  if (s.agentSessionId) sessions.add(s.agentSessionId);
  let running = s.activeSessionRunning;
  for (const sid of sessions) {
    const owner = getSessionProject(sid);
    // Unknown ownership is trusted only for the current project's hydrated
    // session list / active view. Retained maps from another project stay out.
    if (
      owner ? !sameProjectPath(owner, path) : sid !== s.agentSessionId && !listedSessions.has(sid)
    )
      continue;
    const badge = deriveSessionBadge(s, sid);
    if (badge.startsWith('awaiting_') || s.chainRunBySession[sid]?.status === 'paused')
      return 'waiting';
    running ||= badge === 'running' || s.chainRunBySession[sid]?.status === 'running';
  }
  if (
    pendingAuthorProfilePatchResults(s.agentMessages, s.resolvedAuthorProfilePatches).length ||
    pendingSettingMdPatchResults(s.agentMessages, s.resolvedSettingMdPatches).length
  )
    return 'waiting';
  if (running) return 'running';
  return s.agentError ? 'error' : 'idle';
}

export function WorkbenchRail({
  onOpen,
  buttonRef,
}: {
  onOpen: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  // M-P2-12: narrow useShallow subscription to agent/project slice references so
  // non-agent store updates (typing, autosave, navigation, settings) short-circuit
  // in O(1) without allocating Sets or scanning agentMessages.
  const { locale, ...railSlice } = useAppStore(
    useShallow((s) => ({
      locale: s.resolvedLocale,
      currentProject: s.currentProject,
      agentSessions: s.agentSessions,
      agentSessionId: s.agentSessionId,
      activeSessionRunning: s.activeSessionRunning,
      agentRunStates: s.agentRunStates,
      pendingQuestionsBySession: s.pendingQuestionsBySession,
      chainRunBySession: s.chainRunBySession,
      agentMessages: s.agentMessages,
      resolvedAuthorProfilePatches: s.resolvedAuthorProfilePatches,
      resolvedSettingMdPatches: s.resolvedSettingMdPatches,
      agentError: s.agentError,
    })),
  );
  const status = useMemo(
    () => workbenchRailStatus(railSlice),
    [
      railSlice.currentProject,
      railSlice.agentSessions,
      railSlice.agentSessionId,
      railSlice.activeSessionRunning,
      railSlice.agentRunStates,
      railSlice.pendingQuestionsBySession,
      railSlice.chainRunBySession,
      railSlice.agentMessages,
      railSlice.resolvedAuthorProfilePatches,
      railSlice.resolvedSettingMdPatches,
      railSlice.agentError,
    ],
  );
  const { t } = useI18n(locale);
  const statusText = status === 'idle' ? '' : t(`workspace.workbenchRail.${status}`);
  return (
    <div className="workspace-workbench-rail">
      <Button
        ref={buttonRef}
        appearance="subtle"
        className="workspace-workbench-rail-button"
        onClick={onOpen}
        aria-label={t('workspace.restoreWorkbench')}
        aria-describedby={statusText ? 'workbench-rail-status' : undefined}
      >
        <FluentIcon name="sidebar" />
        <span className="workspace-workbench-rail-label">{t('workspace.agentPanel')}</span>
        {statusText && (
          <FluentIcon
            name={status === 'waiting' ? 'warning' : status === 'error' ? 'error' : 'play'}
          />
        )}
      </Button>
      <span
        id="workbench-rail-status"
        className="workspace-workbench-rail-status"
        data-status={status}
        role="status"
      >
        {statusText}
      </span>
    </div>
  );
}
