import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { CloudSyncActivityState } from '@closure/shared-contracts';
import { Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  isCloudSyncProjectBridgeAvailable,
  readProjectCloudSync,
  subscribeCloudSyncEvents,
} from '../../shared/api/cloudSync';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import './cloudSync.css';

type VisibleBadgeState = 'syncing' | 'conflict' | 'error' | 'local-only-blocked';

const STATE_ICON: Record<VisibleBadgeState, FluentIconName> = {
  syncing: 'refresh',
  conflict: 'warning',
  error: 'error',
  'local-only-blocked': 'shield',
};

const STATE_PRIORITY: Record<VisibleBadgeState, number> = {
  conflict: 4,
  error: 3,
  'local-only-blocked': 2,
  syncing: 1,
};

function toVisibleState(state: CloudSyncActivityState | null): VisibleBadgeState | null {
  if (
    state === 'syncing' ||
    state === 'conflict' ||
    state === 'error' ||
    state === 'local-only-blocked'
  ) {
    return state;
  }
  return null;
}

function resolveBadgeState(
  projectState: CloudSyncActivityState | null,
  globalState: CloudSyncActivityState | null,
): { state: VisibleBadgeState; scope: 'project' | 'global' } | null {
  const projVisible = toVisibleState(projectState);
  const globalVisible = toVisibleState(globalState);
  if (!projVisible && !globalVisible) return null;
  if (projVisible && !globalVisible) return { state: projVisible, scope: 'project' };
  if (!projVisible && globalVisible) return { state: globalVisible, scope: 'global' };
  return STATE_PRIORITY[projVisible!] >= STATE_PRIORITY[globalVisible!]
    ? { state: projVisible!, scope: 'project' }
    : { state: globalVisible!, scope: 'global' };
}

/**
 * Quiet-by-default status bar badge: renders nothing when disabled, checking, or idle.
 */
export function CloudSyncStatusBadge() {
  const { projectPath, projectOpenEpoch, resolvedLocale } = useAppStore(
    useShallow((s) => ({
      projectPath: s.currentProject?.path ?? null,
      projectOpenEpoch: s.projectOpenEpoch,
      resolvedLocale: s.resolvedLocale,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const [projectState, setProjectState] = useState<CloudSyncActivityState | null>(null);
  const [globalState, setGlobalState] = useState<CloudSyncActivityState | null>(null);
  const [projectConflictCount, setProjectConflictCount] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    setProjectState(null);
    setProjectConflictCount(0);

    const capturedPath = projectPath;
    const capturedEpoch = projectOpenEpoch;
    const seq = seqRef.current;

    if (capturedPath && isCloudSyncProjectBridgeAvailable()) {
      void readProjectCloudSync({ projectPath: capturedPath, query: 'status' }).then((res) => {
        if (seq !== seqRef.current) return;
        const latest = useAppStore.getState();
        if (
          latest.projectOpenEpoch !== capturedEpoch ||
          !sameProjectPath(latest.currentProject?.path, capturedPath)
        ) {
          return;
        }
        if (res.ok && res.query === 'status') {
          setProjectState(res.status.state);
          setProjectConflictCount(res.status.unresolvedConflictCount);
        }
      });
    }

    return subscribeCloudSyncEvents((event) => {
      if (event.scope === 'global') {
        setGlobalState(event.state);
        return;
      }
      if (event.scope === 'project' && capturedPath) {
        const latest = useAppStore.getState();
        if (
          !event.projectPath ||
          !sameProjectPath(event.projectPath, capturedPath) ||
          latest.projectOpenEpoch !== capturedEpoch
        ) {
          return;
        }
        setProjectState(event.state);
        if (typeof event.conflictCount === 'number') {
          setProjectConflictCount(event.conflictCount);
        } else if (event.state === 'idle' || event.state === 'disabled') {
          setProjectConflictCount(0);
        }
      }
    });
  }, [projectPath, projectOpenEpoch]);

  const resolved = resolveBadgeState(projectState, globalState);
  if (!resolved) return null;

  const { state: visibleState, scope } = resolved;
  const label =
    visibleState === 'conflict' && scope === 'project' && projectConflictCount > 0
      ? t('cloudSync.badge.conflictCount', { count: projectConflictCount })
      : t(`cloudSync.badge.${visibleState}`);

  const handleClick = () => {
    const store = useAppStore.getState();
    if (scope === 'global' || !projectPath) {
      store.openSettingsSection('cloud-sync');
      return;
    }
    store.setProjectTreeOpen(true);
    store.setActiveSidebarPanel('timeline');
  };

  return (
    <Button
      appearance="subtle"
      size="small"
      className={`status-bar-item status-bar-cloud-sync status-bar-cloud-sync--${visibleState}`}
      data-testid="status-bar-cloud-sync-badge"
      data-cloud-sync-state={visibleState}
      onClick={handleClick}
      title={label}
    >
      <FluentIcon
        name={STATE_ICON[visibleState]}
        className={visibleState === 'syncing' ? 'closure-status-spin' : undefined}
      />
      <span>{label}</span>
    </Button>
  );
}
