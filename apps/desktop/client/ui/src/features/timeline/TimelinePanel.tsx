import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  Button,
  Checkbox,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import type { FluentIconName } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '../../shared/components/VirtualList';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelHeaderAction,
  PanelLoading,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { isProjectRunActive } from '../../shared/store/agentSessionSlice';
import {
  sameWorkIdentity,
  type GitBranchInfo,
  type GitBranchListResult,
  type GitCommitEntry,
  type GitFileAtCommitDetail,
  type GitFileDiff,
  type GitRestoreInput,
} from '@closure/shared-contracts';
import { useRestoreRequestStore } from '../../shared/store/restoreRequestStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { readSourceRecoveryInventory } from '../../shared/api/sourceLifecycle';
import { discardCloseSaveParticipants } from '../../shared/hooks/closeSaveParticipants';
import { flushAllBeforeSaveOrCommit } from '../../shared/hooks/useCloseGuard';
import { hasPendingEdits } from '../../shared/store/pendingEditCoordinator';
import { recoveryScopeSummary } from './recoveryScope';
import { classifyCommitMilestone } from './timelineMilestone';
import { TimelineFileDiffDrawer } from './TimelineFileDiffDrawer';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { computeGraph, type GraphLine, type GraphNode } from './timelineGraphLayout';
import { useProjectCloudSync, cloudSyncErrorKey } from '../cloud-sync/useCloudSyncState';
import * as gitApi from '../../shared/api/git';
import './timeline-w7.css';
const TimelineCloudSyncSection = lazy(() =>
  import('../cloud-sync/TimelineCloudSyncSection').then((m) => ({
    default: m.TimelineCloudSyncSection,
  })),
);
const CloudSyncConflictDrawer = lazy(() =>
  import('../cloud-sync/CloudSyncConflictDrawer').then((m) => ({
    default: m.CloudSyncConflictDrawer,
  })),
);
export { computeGraph, type GraphLine, type GraphNode };
const DEFAULT_OPEN_SWITCHER_EVENT = 'closure:open-timeline-branch-switcher';

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkNonDefaultBranch(branch: string | null | undefined): boolean {
  if (
    'isNonDefaultProjectBranch' in gitApi &&
    typeof gitApi.isNonDefaultProjectBranch === 'function'
  ) {
    return gitApi.isNonDefaultProjectBranch(branch);
  }
  const trimmed = (branch ?? '').trim();
  return trimmed.length > 0 && trimmed !== 'main' && trimmed !== 'master' && trimmed !== 'HEAD';
}

function normalizeIfSlug(raw: string, ensurePrefix: boolean): string {
  if ('toIfBranchSlug' in gitApi && typeof gitApi.toIfBranchSlug === 'function') {
    return gitApi.toIfBranchSlug(raw, ensurePrefix);
  }
  const trimmed = raw
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\s+/g, '-');
  if (!trimmed) return '';
  if (
    ensurePrefix &&
    trimmed !== 'main' &&
    trimmed !== 'master' &&
    !trimmed.startsWith('if/') &&
    !trimmed.startsWith('if-')
  ) {
    return `if/${trimmed}`;
  }
  return trimmed;
}

function formatRelativeTime(
  timestamp: number,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const now = Date.now();
  const diff = now - timestamp * 1000;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return t('timeline.timeJustNow');
  if (minutes < 60) return t('timeline.timeMinutesAgo', { value: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('timeline.timeHoursAgo', { value: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t('timeline.timeDaysAgo', { value: days });
  const months = Math.floor(days / 30);
  if (months < 12) return t('timeline.timeMonthsAgo', { value: months });
  return t('timeline.timeYearsAgo', { value: Math.floor(months / 12) });
}

/* ── Graph layout extracted to ./timelineGraphLayout.ts ── */

/* ── Constants ── */
const COL_WIDTH = 18;
const NODE_RADIUS = 6;
const ROW_HEIGHT = 52;
const LANE_COLOR_COUNT = 6;
const laneClass = (col: number) => `timeline-lane--c${col % LANE_COLOR_COUNT}`;
const HEAD_HALO_RADIUS = NODE_RADIUS + 4;

const DIFF_STATUS_ICON: Record<GitFileDiff['status'], FluentIconName> = {
  added: 'add',
  modified: 'edit',
  deleted: 'delete',
};
const DIFF_STATUS_LABEL_KEY: Record<GitFileDiff['status'], string> = {
  added: 'timeline.statusAdded',
  modified: 'timeline.statusModified',
  deleted: 'timeline.statusDeleted',
};

const CREATE_BRANCH_FROM_HEAD_SENTINEL = '__HEAD__';

export interface AtlasCommitDiffSummary {
  status: GitFileAtCommitDetail['status'];
  addedLocations: number;
  removedLocations: number;
  updatedLocations: number;
  passageOrStateChanges: number;
  baseImageChanges: number;
  parsed: boolean;
}

function normalizeGitPath(filepath: string): string {
  return filepath
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/|\/)+/, '');
}

function isAtlasMainFile(filepath: string): boolean {
  return normalizeGitPath(filepath) === 'maps/atlas.json';
}

function isAtlasAssetFile(filepath: string): boolean {
  return normalizeGitPath(filepath).startsWith('maps/assets/');
}

export function isHiddenInternalGitPath(filepath: string): boolean {
  const norm = normalizeGitPath(filepath);
  return norm === '.closure' || norm.startsWith('.closure/') || norm === '.gitignore';
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractRecordMap(
  root: Record<string, unknown> | null,
  field: 'objects' | 'connections' | 'maps',
): Record<string, unknown> {
  const val = root?.[field];
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function summarizeAtlasCommitDiff(
  detail: Pick<GitFileAtCommitDetail, 'content' | 'parentContent' | 'status'> | null,
  fallbackStatus: GitFileDiff['status'],
  assetDiffCount = 0,
): AtlasCommitDiffSummary {
  const status = detail?.status ?? fallbackStatus;
  const nextDoc = parseJsonRecord(detail?.content);
  const prevDoc = parseJsonRecord(detail?.parentContent);

  if (!nextDoc && !prevDoc) {
    return {
      status,
      addedLocations: 0,
      removedLocations: 0,
      updatedLocations: 0,
      passageOrStateChanges: 0,
      baseImageChanges: assetDiffCount,
      parsed: false,
    };
  }

  const prevObjects = extractRecordMap(prevDoc, 'objects');
  const nextObjects = extractRecordMap(nextDoc, 'objects');
  const prevConnections = extractRecordMap(prevDoc, 'connections');
  const nextConnections = extractRecordMap(nextDoc, 'connections');
  const prevMaps = extractRecordMap(prevDoc, 'maps');
  const nextMaps = extractRecordMap(nextDoc, 'maps');

  let addedLocations = 0;
  let removedLocations = 0;
  let updatedLocations = 0;
  for (const key of Object.keys(nextObjects)) {
    if (!(key in prevObjects)) {
      addedLocations += 1;
    } else if (stableJson(nextObjects[key]) !== stableJson(prevObjects[key])) {
      updatedLocations += 1;
    }
  }
  for (const key of Object.keys(prevObjects)) {
    if (!(key in nextObjects)) {
      removedLocations += 1;
    }
  }

  let connectionChanges = 0;
  const connKeys = new Set([...Object.keys(prevConnections), ...Object.keys(nextConnections)]);
  for (const key of connKeys) {
    if (stableJson(prevConnections[key]) !== stableJson(nextConnections[key])) {
      connectionChanges += 1;
    }
  }

  let mapChanges = 0;
  const mapKeys = new Set([...Object.keys(prevMaps), ...Object.keys(nextMaps)]);
  for (const key of mapKeys) {
    if (stableJson(prevMaps[key]) !== stableJson(nextMaps[key])) {
      mapChanges += 1;
    }
  }

  const prevHistoryLen = Array.isArray(prevDoc?.history) ? prevDoc.history.length : 0;
  const nextHistoryLen = Array.isArray(nextDoc?.history) ? nextDoc.history.length : 0;
  const historyDelta = Math.max(0, nextHistoryLen - prevHistoryLen);

  const structuralPassageOrState = connectionChanges + updatedLocations;
  const passageOrStateChanges =
    structuralPassageOrState > 0 ? structuralPassageOrState : historyDelta;

  return {
    status,
    addedLocations,
    removedLocations,
    updatedLocations,
    passageOrStateChanges,
    baseImageChanges: mapChanges + assetDiffCount,
    parsed: true,
  };
}

function formatAtlasCommitDiffText(
  summary: AtlasCommitDiffSummary,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!summary.parsed) {
    if (summary.status === 'added') return t('timeline.atlasDiffCreated');
    if (summary.status === 'deleted') return t('timeline.atlasDiffDeleted');
    return t('timeline.atlasDiffModifiedFallback');
  }
  const parts: string[] = [];
  if (summary.addedLocations > 0) {
    parts.push(t('timeline.atlasDiffAddedLocations', { count: summary.addedLocations }));
  }
  if (summary.removedLocations > 0) {
    parts.push(t('timeline.atlasDiffRemovedLocations', { count: summary.removedLocations }));
  }
  if (summary.passageOrStateChanges > 0) {
    parts.push(t('timeline.atlasDiffPassageOrState', { count: summary.passageOrStateChanges }));
  }
  if (summary.baseImageChanges > 0) {
    parts.push(t('timeline.atlasDiffBaseImage', { count: summary.baseImageChanges }));
  }
  return parts.length > 0 ? parts.join(' · ') : t('timeline.atlasDiffMetadataUpdated');
}

export function TimelinePanel() {
  const { currentProject, locale, projectOpenEpoch } = useAppStore(
    useShallow((s) => ({
      currentProject: s.currentProject,
      locale: s.resolvedLocale,
      projectOpenEpoch: s.projectOpenEpoch,
    })),
  );
  const [conflictDrawerOpen, setConflictDrawerOpen] = useState(false);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const { t } = useI18n(locale);
  const showToast = useToastStore((s) => s.showToast);
  const projectRunActive = useAppStore((s) => isProjectRunActive(s));
  const restoreRequest = useRestoreRequestStore((s) =>
    s.entries.find((entry) => sameProjectPath(entry.request.projectPath, currentProject?.path)),
  );
  const restoreHeld = restoreRequest?.pending === true || restoreRequest?.uncertain === true;

  const [isRepo, setIsRepo] = useState(false);
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [selectedOid, setSelectedOid] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitFileDiff[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const diffRequest = useRef(0);
  const restoreFocusTarget = useRestoreFocusTarget();
  const branchSelectRef = useRef<HTMLSelectElement | null>(null);
  const listBodyRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [initError, setInitError] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [branchSwitchBusy, setBranchSwitchBusy] = useState(false);
  const restoreBusyRef = useRef(false);
  const alive = useRef(true);
  const refreshRequest = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const [branchInfos, setBranchInfos] = useState<GitBranchInfo[]>([]);
  const [currentBranch, setCurrentBranch] = useState('');

  const [showCreateNode, setShowCreateNode] = useState(false);
  const [nodeMessage, setNodeMessage] = useState('');
  const [nodeTag, setNodeTag] = useState('');

  const [showCreateBranch, setShowCreateBranch] = useState<string | null>(null);
  const [branchName, setBranchName] = useState('');
  const [ensureIfPrefix, setEnsureIfPrefix] = useState(true);
  const [hoveredCol, setHoveredCol] = useState<number | null>(null);

  // Per-file historical diff / read drawer state (zero checkout)
  const [inspectTarget, setInspectTarget] = useState<{ oid: string; filepath: string } | null>(
    null,
  );
  const inspectRetained = useRetainedOpenValue(inspectTarget);
  const [atlasDiffSummary, setAtlasDiffSummary] = useState<AtlasCommitDiffSummary | null>(null);

  const projectDir = currentProject?.path ?? null;
  const cloudSync = useProjectCloudSync(projectDir, projectOpenEpoch);
  useEffect(() => {
    setConflictDrawerOpen(false);
  }, [projectDir, projectOpenEpoch]);

  const clearTimelineState = useCallback(() => {
    diffRequest.current += 1;
    setIsRepo(false);
    setCommits([]);
    setBranchInfos([]);
    setCurrentBranch('');
    setSelectedOid(null);
    setDiff([]);
    setDiffLoading(false);
    setDiffError(null);
    setHoveredCol(null);
    setAtlasDiffSummary(null);
    setInspectTarget(null);
    setInitializing(false);
    setInitError(false);
    setLoading(false);
    setShowCreateNode(false);
    setNodeMessage('');
    setNodeTag('');
    setShowCreateBranch(null);
    setBranchName('');
    setEnsureIfPrefix(true);
  }, []);
  useEffect(() => {
    refreshRequest.current += 1;
    clearTimelineState();
  }, [projectDir, clearTimelineState]);

  const refresh = useCallback(async () => {
    if (!projectDir) return;
    const original = useAppStore.getState().currentProject;
    if (original?.path !== projectDir) return;
    const request = ++refreshRequest.current;
    let scopeChanged = false;
    const unsubscribe = useAppStore.subscribe((state) => {
      if (
        state.currentProject?.path !== original.path ||
        state.currentProject?.projectId !== original.projectId
      ) {
        scopeChanged = true;
      }
    });
    const current = () => alive.current && !scopeChanged && request === refreshRequest.current;
    try {
      const repo = await gitApi.gitIsRepo(projectDir);
      if (!current()) return;
      if (!repo) {
        clearTimelineState();
        return;
      }
      setIsRepo(true);
      setLoading(true);
      const listBranchesCall = gitApi.gitListBranches as (
        dir: string,
        opts?: { detailed?: boolean },
      ) => Promise<string[] | GitBranchListResult>;
      const [log, branchRes, branch] = await Promise.all([
        gitApi.gitLog(projectDir, 50),
        listBranchesCall(projectDir, { detailed: true }),
        gitApi.gitCurrentBranch(projectDir),
      ]);
      if (!current()) return;
      setCommits(log);
      if (Array.isArray(branchRes)) {
        setCurrentBranch(branch);
        setBranchInfos(
          branchRes.map((name) => ({
            name,
            headOid: '',
            isCurrent: name === branch,
            isIfBranch: name.startsWith('if/') || name.startsWith('if-'),
            displayLabel: name,
          })),
        );
      } else {
        const resolvedBranch = branch && branch !== 'HEAD' ? branch : branchRes.currentBranch;
        setCurrentBranch(resolvedBranch);
        setBranchInfos(branchRes.branches);
      }
    } catch (cause) {
      if (current()) showToast(t('timeline.loadFailed', { reason: errorReason(cause) }), 'error');
    } finally {
      unsubscribe();
      if (alive.current && request === refreshRequest.current) setLoading(false);
    }
  }, [projectDir, clearTimelineState, showToast, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const unsub = window.closureDesktop?.agent?.onToolEvent?.((data) => {
      if (data.type === 'git:changed') void refresh();
    });
    return () => {
      unsub?.();
    };
  }, [refresh]);

  // Focus branch switcher when requested from TopBar IF-branch pill
  useEffect(() => {
    const focusSwitcher = () => {
      branchSelectRef.current?.focus();
    };
    const eventName =
      'OPEN_TIMELINE_BRANCH_SWITCHER_EVENT' in gitApi &&
      typeof gitApi.OPEN_TIMELINE_BRANCH_SWITCHER_EVENT === 'string'
        ? gitApi.OPEN_TIMELINE_BRANCH_SWITCHER_EVENT
        : DEFAULT_OPEN_SWITCHER_EVENT;
    if (
      'consumePendingTimelineBranchSwitcherRequest' in gitApi &&
      typeof gitApi.consumePendingTimelineBranchSwitcherRequest === 'function' &&
      gitApi.consumePendingTimelineBranchSwitcherRequest()
    ) {
      focusSwitcher();
    }
    window.addEventListener(eventName, focusSwitcher);
    return () => {
      window.removeEventListener(eventName, focusSwitcher);
    };
  }, [isRepo, loading]);

  const graph = useMemo(() => computeGraph(commits), [commits]);
  const maxCol = useMemo(
    () =>
      graph.reduce(
        (max, n) => n.lines.reduce((m, l) => Math.max(m, l.fromCol, l.toCol), Math.max(max, n.col)),
        0,
      ),
    [graph],
  );
  const graphWidth = (maxCol + 1) * COL_WIDTH + 8;

  const prevHeadRef = useRef<string | null>(null);
  const [freshOids, setFreshOids] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    const prevHead = prevHeadRef.current;
    prevHeadRef.current = commits[0]?.oid ?? null;
    const at = prevHead === null ? -1 : commits.findIndex((c) => c.oid === prevHead);
    setFreshOids((prev) => {
      if (at <= 0) return prev.size === 0 ? prev : new Set();
      return new Set(commits.slice(0, at).map((c) => c.oid));
    });
  }, [commits]);

  const visibleDiff = useMemo(
    () => diff.filter((entry) => !isHiddenInternalGitPath(entry.filepath)),
    [diff],
  );
  const hiddenInternalDiffCount = diff.length - visibleDiff.length;
  const selectedChangeCount = selectedOid && !diffLoading && !diffError ? visibleDiff.length : null;

  const handleSelectCommit = useCallback(
    async (oid: string) => {
      if (!projectDir) return;
      const request = ++diffRequest.current;
      if (oid === selectedOid) {
        setSelectedOid(null);
        setDiff([]);
        setAtlasDiffSummary(null);
        return;
      }
      setSelectedOid(oid);
      setDiff([]);
      setDiffError(null);
      setAtlasDiffSummary(null);
      setDiffLoading(true);
      try {
        const next = await gitApi.gitCommitDiff(projectDir, oid);
        if (
          request === diffRequest.current &&
          sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)
        ) {
          setDiff(next);
          const atlasFile = next.find((entry) => isAtlasMainFile(entry.filepath));
          const atlasAssetCount = next.filter((entry) => isAtlasAssetFile(entry.filepath)).length;
          if (atlasFile) {
            setAtlasDiffSummary(summarizeAtlasCommitDiff(null, atlasFile.status, atlasAssetCount));
            void (async () => {
              try {
                const detail =
                  'gitFileDiffAtCommit' in gitApi &&
                  typeof gitApi.gitFileDiffAtCommit === 'function'
                    ? await gitApi.gitFileDiffAtCommit({
                        projectPath: projectDir,
                        oid,
                        filepath: atlasFile.filepath,
                        contextLines: 0,
                        maxChars: 256_000,
                      })
                    : null;
                let resolvedDetail: Pick<
                  GitFileAtCommitDetail,
                  'content' | 'parentContent' | 'status'
                > | null = detail;
                if (
                  !resolvedDetail &&
                  'gitFileAtCommit' in gitApi &&
                  typeof gitApi.gitFileAtCommit === 'function'
                ) {
                  const rawContent = await gitApi.gitFileAtCommit(
                    projectDir,
                    oid,
                    atlasFile.filepath,
                  );
                  if (rawContent !== null) {
                    resolvedDetail = {
                      content: rawContent,
                      parentContent: null,
                      status: atlasFile.status,
                    };
                  }
                }
                if (
                  alive.current &&
                  request === diffRequest.current &&
                  sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)
                ) {
                  setAtlasDiffSummary(
                    summarizeAtlasCommitDiff(resolvedDetail, atlasFile.status, atlasAssetCount),
                  );
                }
              } catch {
                // Keep non-parsed fallback summary when historical JSON inspection is unavailable.
              }
            })();
          } else if (atlasAssetCount > 0) {
            setAtlasDiffSummary({
              status: 'modified',
              addedLocations: 0,
              removedLocations: 0,
              updatedLocations: 0,
              passageOrStateChanges: 0,
              baseImageChanges: atlasAssetCount,
              parsed: true,
            });
          }
        }
      } catch (cause) {
        if (request === diffRequest.current) setDiffError(errorReason(cause));
      } finally {
        if (request === diffRequest.current) setDiffLoading(false);
      }
    },
    [projectDir, selectedOid],
  );

  const stillCurrentProject = useCallback(
    (dir: string) => useAppStore.getState().currentProject?.path === dir,
    [],
  );

  const flushAndGuardUnsavedEdits = useCallback(
    async (isCurrent: () => boolean): Promise<boolean> => {
      const saved = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
      if (!isCurrent()) return false;
      if (
        saved.failed.length ||
        saved.participantFailures.length ||
        saved.pendingEditFailures?.length ||
        saved.error
      ) {
        throw new Error(t('timeline.restoreSaveFailed'));
      }
      if (useAppStore.getState().hasUnsavedProjectChanges?.() || hasPendingEdits()) {
        throw new Error(t('timeline.restoreEditsPending'));
      }
      return isCurrent();
    },
    [t],
  );

  const handleCreateNode = useCallback(async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    if (!projectDir || !nodeMessage.trim()) return;
    try {
      if (!(await flushAndGuardUnsavedEdits(() => stillCurrentProject(projectDir)))) return;
      await gitApi.gitCreateNode(projectDir, nodeMessage.trim(), nodeTag.trim() || undefined);
      useAppStore.getState().setGitDirtyCount?.(0);
      setNodeMessage('');
      setNodeTag('');
      setShowCreateNode(false);
      showToast(t('timeline.nodeCreated'), 'success');
    } catch (err) {
      showToast(t('timeline.nodeCreateFailed', { reason: errorReason(err) }), 'error');
    }
  }, [
    isSandboxShowcase,
    locale,
    projectDir,
    nodeMessage,
    nodeTag,
    flushAndGuardUnsavedEdits,
    stillCurrentProject,
    showToast,
    t,
  ]);

  const confirmDiscardDirty = useCallback(async () => {
    return useConfirmStore.getState().requestConfirm({
      title: t('timeline.dirtyConfirmTitle'),
      message: t('timeline.dirtyWarning'),
      variant: 'danger',
    });
  }, [t]);

  const supportsSafeBranchSwitch = () =>
    'gitSwitchBranch' in gitApi &&
    typeof gitApi.gitSwitchBranch === 'function' &&
    (typeof window.closureDesktop?.git?.gitSwitchBranch === 'function' ||
      typeof window.closureDesktop?.git?.gitCheckoutBranch !== 'function');

  const handleCheckout = useCallback(
    async (name: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      if (!projectDir || !name || name === currentBranch || branchSwitchBusy) return;
      if (projectRunActive) {
        showToast(t('timeline.restoreBlockedRun'), 'warning');
        return;
      }

      if (
        'gitSwitchBranch' in gitApi &&
        typeof gitApi.gitSwitchBranch === 'function' &&
        typeof window.closureDesktop?.git?.gitSwitchBranch === 'function'
      ) {
        const confirmed = await useConfirmStore.getState().requestConfirm({
          title: t('timeline.switchBranchConfirmTitle'),
          message: t('timeline.switchBranchConfirmMsg', {
            from: currentBranch || 'HEAD',
            to: name,
          }),
        });
        if (!confirmed || !stillCurrentProject(projectDir)) return;
        setBranchSwitchBusy(true);
        try {
          if (!(await flushAndGuardUnsavedEdits(() => stillCurrentProject(projectDir)))) return;
          const result = await gitApi.gitSwitchBranch({
            projectPath: projectDir,
            branchName: name,
            actionId: crypto.randomUUID(),
            createIfMissing: false,
          });
          if (!stillCurrentProject(projectDir)) return;
          if (!result.ok) {
            showToast(
              t('timeline.checkoutFailed', { reason: result.error?.detail ?? 'switch failed' }),
              'error',
            );
            return;
          }
          discardCloseSaveParticipants();
          useAppStore.getState().discardUnsavedChangesForGitCheckout?.(projectDir);
          await useAppStore.getState().reloadProjectAfterGitCheckout?.(projectDir);
          await refresh();
          showToast(
            t(
              result.autoSavedPreOid
                ? 'timeline.branchSwitchedAutoSaved'
                : 'timeline.branchSwitched',
              { branch: result.currentBranch },
            ),
            'success',
          );
        } catch (err) {
          showToast(t('timeline.checkoutFailed', { reason: errorReason(err) }), 'error');
        } finally {
          if (alive.current) setBranchSwitchBusy(false);
        }
        return;
      }

      // Legacy fallback when gitSwitchBranch is not wired (e.g. legacy partial vi.mock)
      const storeState = useAppStore.getState();
      const memoryDirty =
        Boolean(storeState.hasDirtyFiles?.()) || Boolean(storeState.hasUnsavedProjectChanges?.());
      const diskDirty = await gitApi.gitStatusCount(projectDir);
      if (!stillCurrentProject(projectDir)) return;
      if (memoryDirty || diskDirty > 0) {
        if (!(await confirmDiscardDirty())) return;
      }
      if (!stillCurrentProject(projectDir)) return;
      try {
        discardCloseSaveParticipants();
        useAppStore.getState().discardUnsavedChangesForGitCheckout?.(projectDir);
        await gitApi.gitCheckoutBranch(projectDir, name);
        if (!stillCurrentProject(projectDir)) return;
        await useAppStore.getState().reloadProjectAfterGitCheckout?.(projectDir);
        await refresh();
      } catch (err) {
        showToast(t('timeline.checkoutFailed', { reason: errorReason(err) }), 'error');
      }
    },
    [
      isSandboxShowcase,
      locale,
      projectDir,
      currentBranch,
      branchSwitchBusy,
      projectRunActive,
      t,
      showToast,
      confirmDiscardDirty,
      flushAndGuardUnsavedEdits,
      stillCurrentProject,
      refresh,
    ],
  );

  const handleCreateBranch = useCallback(async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    if (!projectDir || !branchName.trim() || !showCreateBranch || branchSwitchBusy) return;
    if (projectRunActive) {
      showToast(t('timeline.restoreBlockedRun'), 'warning');
      return;
    }

    const fromOid =
      showCreateBranch === CREATE_BRANCH_FROM_HEAD_SENTINEL
        ? (commits[0]?.oid ?? undefined)
        : showCreateBranch;
    const normalizedTarget = normalizeIfSlug(branchName, ensureIfPrefix);
    if (!normalizedTarget) return;

    if (
      supportsSafeBranchSwitch() &&
      typeof window.closureDesktop?.git?.gitSwitchBranch === 'function'
    ) {
      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t('timeline.createAndSwitchConfirmTitle'),
        message: t('timeline.createAndSwitchConfirmMsg', {
          oid: fromOid ? fromOid.slice(0, 7) : 'HEAD',
          from: currentBranch || 'HEAD',
          to: normalizedTarget,
        }),
      });
      if (!confirmed || !stillCurrentProject(projectDir)) return;
      setBranchSwitchBusy(true);
      try {
        if (!(await flushAndGuardUnsavedEdits(() => stillCurrentProject(projectDir)))) return;
        const result = await gitApi.gitSwitchBranch({
          projectPath: projectDir,
          branchName: branchName.trim(),
          actionId: crypto.randomUUID(),
          createIfMissing: true,
          ensureIfPrefix,
          ...(fromOid ? { fromOid } : {}),
        });
        if (!stillCurrentProject(projectDir)) return;
        if (!result.ok) {
          showToast(
            t('timeline.branchCreateFailed', { reason: result.error?.detail ?? 'create failed' }),
            'error',
          );
          return;
        }
        setBranchName('');
        setShowCreateBranch(null);
        discardCloseSaveParticipants();
        useAppStore.getState().discardUnsavedChangesForGitCheckout?.(projectDir);
        await useAppStore.getState().reloadProjectAfterGitCheckout?.(projectDir);
        await refresh();
        showToast(
          t(
            result.autoSavedPreOid ? 'timeline.branchSwitchedAutoSaved' : 'timeline.branchSwitched',
            { branch: result.currentBranch },
          ),
          'success',
        );
      } catch (err) {
        showToast(t('timeline.branchCreateFailed', { reason: errorReason(err) }), 'error');
      } finally {
        if (alive.current) setBranchSwitchBusy(false);
      }
      return;
    }

    try {
      await gitApi.gitCreateBranch(projectDir, normalizedTarget, fromOid ?? '');
      setBranchName('');
      setShowCreateBranch(null);
      await refresh();
      showToast(t('timeline.branchCreated'), 'success');
    } catch (err) {
      showToast(t('timeline.branchCreateFailed', { reason: errorReason(err) }), 'error');
    }
  }, [
    isSandboxShowcase,
    locale,
    projectDir,
    branchName,
    ensureIfPrefix,
    showCreateBranch,
    branchSwitchBusy,
    projectRunActive,
    commits,
    currentBranch,
    flushAndGuardUnsavedEdits,
    stillCurrentProject,
    refresh,
    showToast,
    t,
  ]);

  const loadFileDetailForDrawer = useCallback(
    async (dir: string, oid: string, filepath: string): Promise<GitFileAtCommitDetail | null> => {
      if ('gitFileDiffAtCommit' in gitApi && typeof gitApi.gitFileDiffAtCommit === 'function') {
        const res = await gitApi.gitFileDiffAtCommit({
          projectPath: dir,
          oid,
          filepath,
          contextLines: 3,
          maxChars: 24_000,
        });
        if (res) return res;
      }
      const content = await gitApi.gitFileAtCommit(dir, oid, filepath);
      if (content === null) return null;
      return {
        filepath,
        oid,
        parentOid: null,
        status: 'modified',
        content,
        parentContent: null,
        unifiedDiff: '',
        truncated: false,
      };
    },
    [],
  );

  const handleRestoreVersion = useCallback(
    async (oid: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return;
      }
      if (
        !projectDir ||
        oid !== selectedOid ||
        diffLoading ||
        diffError ||
        restoreBusyRef.current ||
        restoreHeld
      )
        return;
      if (projectRunActive) {
        showToast(t('timeline.restoreBlockedRun'), 'warning');
        return;
      }
      const original = useAppStore.getState().currentProject;
      if (original?.path !== projectDir || !original.projectId) return;
      const selection = diffRequest.current;
      let scopeChanged = false;
      const unsubscribe = useAppStore.subscribe((state) => {
        if (
          state.currentProject?.path !== original.path ||
          state.currentProject?.projectId !== original.projectId ||
          isProjectRunActive(state)
        ) {
          scopeChanged = true;
        }
      });
      const current = () => alive.current && !scopeChanged && selection === diffRequest.current;
      restoreBusyRef.current = true;
      setRestoreBusy(true);
      let dispatched = false;
      let request: GitRestoreInput | undefined;
      try {
        const [dirty, inventory] = await Promise.all([
          gitApi.gitStatusCount(projectDir),
          readSourceRecoveryInventory(projectDir),
        ]);
        if (!current()) return;
        if (
          inventory.work.namespace !== 'project' ||
          inventory.work.registryId !== original.projectId
        ) {
          throw new Error('source-lifecycle:recovery-owner-mismatch');
        }
        const confirmed = await useConfirmStore.getState().requestConfirm({
          title: t('timeline.restoreConfirmTitle'),
          message: `${t('timeline.restoreScope', { id: oid.slice(0, 7), branch: currentBranch })}\n\n${t('timeline.restoreSaveBefore')}\n\n${recoveryScopeSummary(inventory, t)}${dirty > 0 ? `\n\n${t('timeline.dirtyWarning')}` : ''}`,
          preserveLineBreaks: true,
          variant: 'danger',
        });
        if (!confirmed || !current()) return;
        if (!(await flushAndGuardUnsavedEdits(current))) return;
        request = {
          projectPath: projectDir,
          targetOid: oid,
          actionId: crypto.randomUUID(),
          message: t('timeline.restoreMessage', { id: oid.slice(0, 7) }),
        };
        if (!useRestoreRequestStore.getState().begin(request, original.projectId)) return;
        dispatched = true;
        const outcome = await gitApi.gitRestoreVersion(request);
        if (outcome.work && !sameWorkIdentity(outcome.work, inventory.work))
          throw new Error('git-restore:work-changed');
        useRestoreRequestStore.getState().received(request, outcome);
        if (!current()) return;
        if (outcome.state === 'restored') {
          await useAppStore.getState().reloadProjectAfterGitCheckout?.(projectDir);
          await refresh();
          if (current()) showToast(t('timeline.restoreSuccess'), 'success');
        } else {
          showToast(
            t(
              outcome.state === 'partial-or-unknown'
                ? 'timeline.restorePartial'
                : 'timeline.restoreNotStarted',
            ),
            'warning',
          );
        }
      } catch (err) {
        if (dispatched && request) useRestoreRequestStore.getState().lost(request);
        if (current()) {
          showToast(
            t(dispatched ? 'timeline.restoreUnknown' : 'timeline.restorePreflightFailed', {
              reason: errorReason(err),
            }),
            'error',
          );
        }
      } finally {
        unsubscribe();
        restoreBusyRef.current = false;
        if (alive.current) setRestoreBusy(false);
      }
    },
    [
      isSandboxShowcase,
      locale,
      projectDir,
      selectedOid,
      diffLoading,
      diffError,
      currentBranch,
      t,
      refresh,
      showToast,
      projectRunActive,
      restoreHeld,
      flushAndGuardUnsavedEdits,
    ],
  );

  const handleInit = useCallback(async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    if (!projectDir) return;
    setInitializing(true);
    setInitError(false);
    try {
      await gitApi.gitInit(projectDir);
      if (
        !alive.current ||
        !sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)
      )
        return;
      await refresh();
    } catch {
      if (alive.current && sameProjectPath(useAppStore.getState().currentProject?.path, projectDir))
        setInitError(true);
    } finally {
      if (alive.current && sameProjectPath(useAppStore.getState().currentProject?.path, projectDir))
        setInitializing(false);
    }
  }, [isSandboxShowcase, locale, projectDir, refresh]);

  const shellTitle = t('nav.timeline');
  if (!projectDir) {
    return (
      <PanelShell className="timeline-panel">
        <PanelHeader icon={<FluentIcon name="history" />} title={shellTitle} titleAs="div" />
        <PanelEmpty iconName="history" title={t('timeline.noProject')} />
      </PanelShell>
    );
  }
  if (!isRepo) {
    return (
      <PanelShell className="timeline-panel">
        <PanelHeader icon={<FluentIcon name="history" />} title={shellTitle} titleAs="div" />
        <PanelEmpty
          className="timeline-onboard"
          iconName="history"
          title={t('timeline.initTitle')}
          description={
            isSandboxShowcase ? t('timeline.sandboxReadonlyNotice') : t('timeline.initDescription')
          }
          primaryAction={{
            label: initializing ? t('timeline.initializing') : t('timeline.initButton'),
            onClick: () => {
              void handleInit();
            },
            disabled: initializing || isSandboxShowcase,
          }}
        />
        {initError && <PanelError role="alert" title={t('timeline.initFailed')} />}
      </PanelShell>
    );
  }
  if (loading) {
    return (
      <PanelShell className="timeline-panel">
        <PanelHeader icon={<FluentIcon name="history" />} title={shellTitle} titleAs="div" />
        <PanelLoading rows={6} twoLine label={t('timeline.loading')} />
      </PanelShell>
    );
  }

  const isOnParallelBranch = checkNonDefaultBranch(currentBranch);
  const mainTargetBranch = branchInfos.some((b) => b.name === 'main')
    ? 'main'
    : branchInfos.some((b) => b.name === 'master')
      ? 'master'
      : null;
  const previewIfBranchRef = normalizeIfSlug(branchName, ensureIfPrefix);

  return (
    <PanelShell className="timeline-panel">
      {/* Branch header */}
      <PanelHeader
        icon={<FluentIcon name="history" />}
        title={shellTitle}
        titleAs="div"
        extra={
          <>
            <PanelHeaderAction
              className="timeline-action-btn"
              icon={<FluentIcon name="branch" />}
              label={t('timeline.createIfBranch')}
              pressed={showCreateBranch === CREATE_BRANCH_FROM_HEAD_SENTINEL}
              disabled={isSandboxShowcase}
              onClick={() => {
                if (isSandboxShowcase) {
                  notifySandboxReadonly(locale);
                  return;
                }
                setShowCreateNode(false);
                setShowCreateBranch((prev) =>
                  prev === CREATE_BRANCH_FROM_HEAD_SENTINEL
                    ? null
                    : CREATE_BRANCH_FROM_HEAD_SENTINEL,
                );
              }}
              data-testid="timeline-header-create-if-btn"
            />
            <PanelHeaderAction
              className="timeline-action-btn"
              icon={<FluentIcon name="add" />}
              label={t('timeline.createNode')}
              pressed={showCreateNode}
              disabled={isSandboxShowcase}
              onClick={() => {
                if (isSandboxShowcase) {
                  notifySandboxReadonly(locale);
                  return;
                }
                setShowCreateNode((prev) => {
                  const next = !prev;
                  if (next) setShowCreateBranch(null);
                  return next;
                });
              }}
            />
          </>
        }
      />

      {/* Dedicated full-width branch switcher toolbar so header title never truncates */}
      <PanelToolbar className="timeline-branch-toolbar">
        <Select
          ref={branchSelectRef}
          className="timeline-branch-select"
          size="small"
          value={currentBranch}
          disabled={branchSwitchBusy || isSandboxShowcase}
          onChange={(e) => {
            void handleCheckout(e.target.value);
          }}
          aria-label={t('timeline.switchBranchLabel')}
          data-testid="timeline-branch-select"
        >
          {branchInfos.map((b) => {
            const optionLabel =
              b.name === 'main' || b.name === 'master'
                ? t('timeline.mainBranchLabel', { branch: b.name })
                : b.isIfBranch
                  ? t('timeline.ifBranchOptionLabel', { branch: b.name })
                  : b.name;
            return (
              <option key={b.name} value={b.name}>
                {optionLabel}
              </option>
            );
          })}
        </Select>
      </PanelToolbar>

      {isSandboxShowcase && (
        <div className="timeline-sandbox-notice" data-testid="timeline-sandbox-readonly-notice">
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>{t('timeline.sandboxReadonlyNotice')}</MessageBarBody>
          </MessageBar>
        </div>
      )}
      {projectDir && (
        <Suspense fallback={null}>
          <TimelineCloudSyncSection
            projectPath={projectDir}
            isSandboxShowcase={isSandboxShowcase}
            status={cloudSync.status}
            snapshots={cloudSync.snapshots}
            conflicts={cloudSync.conflicts}
            loading={cloudSync.loading}
            busyAction={cloudSync.busyAction}
            error={cloudSync.error}
            locale={locale}
            onExecuteCommand={cloudSync.executeCommand}
            onOpenConflicts={() => setConflictDrawerOpen(true)}
            t={t}
          />
        </Suspense>
      )}

      {/* Active IF-branch indicator bar */}
      {isOnParallelBranch && (
        <div className="timeline-if-banner" data-testid="timeline-if-active-banner">
          <span className="timeline-if-banner-label" title={currentBranch}>
            <FluentIcon name="branch" className="timeline-if-banner-icon" />
            <span className="timeline-if-banner-text">
              {t('timeline.ifBannerActive', { branch: currentBranch })}
            </span>
          </span>
          {mainTargetBranch && (
            <Button
              size="small"
              appearance="subtle"
              className="timeline-if-banner-btn"
              disabled={branchSwitchBusy || isSandboxShowcase}
              onClick={() => {
                void handleCheckout(mainTargetBranch);
              }}
              data-testid="timeline-switch-back-main-btn"
            >
              {t('timeline.switchBackToMain')}
            </Button>
          )}
          <div
            data-testid="timeline-if-atlas-hint"
            style={{
              flexBasis: '100%',
              fontSize: 'var(--text-xs)',
              lineHeight: 1.5,
              color: 'var(--on-surface-variant)',
            }}
          >
            {t('timeline.ifAtlasEvolutionHint')}
          </div>
        </div>
      )}
      {restoreRequest && (
        <MessageBar intent={restoreRequest.result?.state === 'restored' ? 'success' : 'warning'}>
          <MessageBarBody>
            <p>
              {t(
                restoreRequest.pending
                  ? 'timeline.restoreInProgress'
                  : restoreRequest.uncertain
                    ? 'timeline.restoreUnknown'
                    : restoreRequest.result?.state === 'restored'
                      ? 'timeline.restoreSuccess'
                      : 'timeline.restoreNotStarted',
              )}
            </p>
            {restoreRequest.result && (
              <p>{t(`timeline.restorePhases.${restoreRequest.result.phase}`)}</p>
            )}
            {restoreRequest.result?.protection && (
              <p>
                {t('timeline.restoreProtected', {
                  path: restoreRequest.result.protection.manifestPath,
                })}
              </p>
            )}
            {restoreRequest.uncertain && <p>{t('timeline.restoreDoNotRepeat')}</p>}
          </MessageBarBody>
        </MessageBar>
      )}
      {/* Create node form */}
      {showCreateNode && (
        <div className="timeline-create-form">
          <Input
            className="timeline-input"
            size="small"
            placeholder={t('timeline.nodeMessage')}
            value={nodeMessage}
            onChange={(_, data) => setNodeMessage(data.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCreateNode();
              else if (e.key === 'Escape') setShowCreateNode(false);
            }}
            autoFocus
          />
          <Input
            className="timeline-input"
            size="small"
            placeholder={t('timeline.nodeTag')}
            value={nodeTag}
            onChange={(_, data) => setNodeTag(data.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCreateNode();
              else if (e.key === 'Escape') setShowCreateNode(false);
            }}
          />
          <div className="timeline-form-actions">
            <Button
              appearance="primary"
              size="small"
              onClick={() => {
                void handleCreateNode();
              }}
              disabled={!nodeMessage.trim()}
            >
              {t('timeline.save')}
            </Button>
            <Button size="small" onClick={() => setShowCreateNode(false)}>
              {t('timeline.cancel')}
            </Button>
          </div>
        </div>
      )}
      {/* Create IF branch form */}
      {showCreateBranch && (
        <div className="timeline-create-form" data-testid="timeline-create-branch-form">
          <span className="timeline-if-form-title">
            {showCreateBranch === CREATE_BRANCH_FROM_HEAD_SENTINEL
              ? t('timeline.createIfBranchFromHead')
              : t('timeline.createIfBranchFromOid', { id: showCreateBranch.slice(0, 7) })}
          </span>
          <Input
            className="timeline-input"
            size="small"
            placeholder={t('timeline.ifBranchSlugPlaceholder')}
            aria-label={t('timeline.branchName')}
            value={branchName}
            onChange={(_, data) => setBranchName(data.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCreateBranch();
              else if (e.key === 'Escape') setShowCreateBranch(null);
            }}
            autoFocus
            data-testid="timeline-if-branch-input"
          />
          <Checkbox
            label={t('timeline.ifBranchEnsurePrefix')}
            checked={ensureIfPrefix}
            onChange={(_, d) => setEnsureIfPrefix(Boolean(d.checked))}
          />
          {previewIfBranchRef && (
            <span className="timeline-if-preview" data-testid="timeline-if-branch-preview">
              {t('timeline.ifBranchPreview', { branch: previewIfBranchRef })}
            </span>
          )}
          <div className="timeline-form-actions">
            <Button
              appearance="primary"
              size="small"
              onClick={() => {
                void handleCreateBranch();
              }}
              disabled={!previewIfBranchRef || branchSwitchBusy}
              data-testid="timeline-if-branch-submit"
            >
              {t('timeline.create')}
            </Button>
            <Button size="small" onClick={() => setShowCreateBranch(null)}>
              {t('timeline.cancel')}
            </Button>
          </div>
        </div>
      )}
      {/* Commit graph list */}
      {commits.length === 0 ? (
        <PanelEmpty
          className="timeline-empty"
          iconName="history"
          title={t('timeline.noCommits')}
          decorated={false}
        />
      ) : (
        <PanelBody
          ref={listBodyRef}
          flush
          className="timeline-list"
          stateKey={`branch:${currentBranch}`}
        >
          <VirtualList
            as="none"
            items={graph}
            scrollElementRef={listBodyRef}
            estimateSize={ROW_HEIGHT}
            overscan={8}
            threshold={DEFAULT_VIRTUAL_THRESHOLD}
            getItemKey={(node) => node.commit.oid}
            renderItem={(node, idx) => {
              const isDimmed = hoveredCol !== null && hoveredCol !== node.col;
              const isSelected = selectedOid === node.commit.oid;
              const isHead = idx === 0;
              const isMerge = node.commit.parents.length > 1;
              const isFresh = freshOids.has(node.commit.oid);
              const nodeCx = node.col * COL_WIDTH + COL_WIDTH / 2;
              const milestone = classifyCommitMilestone(node.commit);
              const metaParts = [
                formatRelativeTime(node.commit.timestamp, t),
                node.commit.author,
                ...(isSelected && selectedChangeCount !== null
                  ? [t('timeline.changeCount', { n: selectedChangeCount })]
                  : []),
              ].filter(Boolean);
              return (
                <div
                  key={node.commit.oid}
                  className={[
                    'timeline-commit',
                    isSelected ? 'is-selected' : '',
                    isDimmed ? 'is-dimmed' : '',
                    isHead ? 'is-head' : '',
                    isFresh ? 'closure-timeline-commit--fresh' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-selected={isSelected ? 'true' : undefined}
                  onClick={(e) => {
                    if (
                      (e.target as HTMLElement | null)?.closest(
                        'button, a, input, select, textarea',
                      )
                    )
                      return;
                    void handleSelectCommit(node.commit.oid);
                  }}
                  onMouseEnter={() => setHoveredCol(node.col)}
                  onMouseLeave={() => setHoveredCol(null)}
                >
                  <svg
                    className="timeline-graph-svg"
                    width={graphWidth}
                    height={ROW_HEIGHT}
                    aria-hidden="true"
                  >
                    {node.lines.map((line, li) => {
                      const x1 = line.fromCol * COL_WIDTH + COL_WIDTH / 2;
                      const x2 = line.toCol * COL_WIDTH + COL_WIDTH / 2;
                      const midY = ROW_HEIGHT / 2;
                      if (line.type === 'straight') {
                        const y1 = line.span === 'bottom' ? midY : 0;
                        const y2 = line.span === 'top' ? midY : ROW_HEIGHT;
                        return (
                          <line
                            key={li}
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            className={`timeline-graph-line ${laneClass(line.fromCol)}`}
                          />
                        );
                      }
                      const startY = line.type === 'fork' ? 0 : ROW_HEIGHT;
                      const curveClass =
                        line.type === 'fork' ? 'timeline-graph-fork' : 'timeline-graph-merge';
                      return (
                        <path
                          key={li}
                          d={`M${x1},${startY} C${x1},${midY} ${x2},${midY} ${x2},${midY}`}
                          className={`timeline-graph-line ${curveClass} ${laneClass(line.fromCol)}`}
                        />
                      );
                    })}
                    {isHead && (
                      <circle
                        cx={nodeCx}
                        cy={ROW_HEIGHT / 2}
                        r={HEAD_HALO_RADIUS}
                        className="timeline-graph-halo"
                      />
                    )}
                    <circle
                      cx={nodeCx}
                      cy={ROW_HEIGHT / 2}
                      r={NODE_RADIUS}
                      className={[
                        'timeline-graph-node',
                        laneClass(node.col),
                        isMerge ? 'timeline-graph-node--merge' : '',
                        isHead ? 'timeline-graph-node--head' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    />
                  </svg>
                  <button
                    type="button"
                    className="timeline-commit-main"
                    aria-pressed={isSelected}
                    onClick={() => {
                      void handleSelectCommit(node.commit.oid);
                    }}
                  >
                    <span className="timeline-commit-msg">
                      {isHead && currentBranch && (
                        <span
                          className={`timeline-branch-pill${isOnParallelBranch ? ' timeline-branch-pill--if' : ''}`}
                          title={currentBranch}
                        >
                          {currentBranch}
                        </span>
                      )}
                      {node.commit.tag && (
                        <span
                          className={`timeline-tag${milestone.isChapterTag ? ' timeline-tag--chapter' : ''}`}
                          data-milestone-tag={node.commit.tag}
                        >
                          {node.commit.tag}
                        </span>
                      )}
                      {milestone.category && (
                        <span
                          className={`timeline-milestone-badge timeline-milestone-badge--${milestone.category}`}
                          data-milestone-category={milestone.category}
                        >
                          {t(`timeline.milestoneCategories.${milestone.category}`)}
                        </span>
                      )}
                      <span className="timeline-commit-text">
                        {node.commit.tag && /^v\d+$/i.test(node.commit.tag)
                          ? node.commit.message
                              .split('\n')[0]
                              .replace(new RegExp(`^${node.commit.tag}[:：]\\s*`, 'i'), '')
                          : node.commit.message.split('\n')[0]}
                      </span>
                    </span>
                    <span className="timeline-commit-meta">{metaParts.join(' · ')}</span>
                  </button>
                  <span className="timeline-commit-actions">
                    <Button
                      appearance="subtle"
                      size="small"
                      className="timeline-branch-btn"
                      icon={<FluentIcon name="search" />}
                      aria-label={t('timeline.compareVersion')}
                      title={t('timeline.compareVersion')}
                      onClick={() => {
                        void handleSelectCommit(node.commit.oid);
                      }}
                    />
                    <Button
                      appearance="subtle"
                      size="small"
                      className="timeline-branch-btn"
                      icon={<FluentIcon name="splitHorizontal" />}
                      aria-label={t('timeline.createBranchFrom')}
                      title={
                        isSandboxShowcase
                          ? t('timeline.sandboxReadonlyNotice')
                          : t('timeline.createBranchFrom')
                      }
                      disabled={isSandboxShowcase}
                      onClick={() => {
                        if (isSandboxShowcase) {
                          notifySandboxReadonly(locale);
                          return;
                        }
                        setShowCreateNode(false);
                        setShowCreateBranch(node.commit.oid);
                      }}
                    />
                  </span>
                </div>
              );
            }}
          />
        </PanelBody>
      )}
      {/* Diff section */}
      <CollapseMotion visible={selectedOid !== null}>
        <div className="timeline-diff-collapse">
          <div className="timeline-diff">
            <h4 className="timeline-diff-title">
              {t('timeline.changedFiles')}
              {selectedChangeCount !== null && selectedChangeCount > 0 && (
                <span className="timeline-diff-count">{selectedChangeCount}</span>
              )}
            </h4>
            <p className="timeline-diff-hint">{t('timeline.compareLimit')}</p>
            {selectedOid && diffLoading && <Spinner size="tiny" label={t('timeline.loading')} />}
            {selectedOid && diffError && (
              <p role="alert" className="timeline-onboard-error">
                {diffError}
              </p>
            )}
            {selectedOid && !diffLoading && !diffError && visibleDiff.length === 0 && (
              <p className="timeline-diff-hint">{t('timeline.noChangedFiles')}</p>
            )}
            {selectedOid && !diffLoading && !diffError && atlasDiffSummary && (
              <div
                data-testid="timeline-atlas-diff-summary"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--space-3xs)',
                  padding: 'var(--space-xs) var(--space-sm)',
                  marginBottom: 'var(--space-xs)',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--surface-container-low)',
                  color: 'var(--on-surface)',
                  fontSize: 'var(--text-xs)',
                  lineHeight: 1.5,
                }}
              >
                <strong
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2xs)' }}
                >
                  <FluentIcon name="globe" width={13} height={13} />
                  {t('timeline.atlasDiffTitle')}
                </strong>
                <span style={{ color: 'var(--on-surface-variant)' }}>
                  {formatAtlasCommitDiffText(atlasDiffSummary, t)}
                </span>
              </div>
            )}
            {visibleDiff.length > 0 && (
              <ul className="timeline-diff-list">
                {visibleDiff.map((d) => (
                  <li key={d.filepath} className={`timeline-diff-item timeline-diff-${d.status}`}>
                    <div className="timeline-diff-item-top">
                      <span className="timeline-diff-status">
                        <FluentIcon name={DIFF_STATUS_ICON[d.status]} aria-hidden="true" />
                        {t(DIFF_STATUS_LABEL_KEY[d.status])}
                      </span>
                      {selectedOid && (
                        <Button
                          appearance="subtle"
                          size="small"
                          className="timeline-diff-inspect-btn"
                          icon={<FluentIcon name="documentText" />}
                          aria-label={`${t('timeline.inspectFileDiff')} ${d.filepath}`}
                          title={t('timeline.inspectFileDiff')}
                          onClick={() =>
                            setInspectTarget({ oid: selectedOid, filepath: d.filepath })
                          }
                          data-testid={`timeline-inspect-file-${d.filepath}`}
                        >
                          {t('timeline.inspectFileDiff')}
                        </Button>
                      )}
                    </div>
                    <span className="timeline-diff-path" title={d.filepath}>
                      {d.filepath}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {selectedOid && !diffLoading && !diffError && hiddenInternalDiffCount > 0 && (
              <p className="timeline-diff-hint" data-testid="timeline-hidden-internal-hint">
                {t('timeline.hiddenInternalFilesHint', { count: hiddenInternalDiffCount })}
              </p>
            )}
            {selectedOid && !diffLoading && !diffError && (
              <>
                <Button
                  {...restoreFocusTarget}
                  className="timeline-restore-btn"
                  appearance={isSandboxShowcase ? 'secondary' : 'primary'}
                  size="small"
                  icon={<FluentIcon name="history" />}
                  disabled={projectRunActive || restoreBusy || restoreHeld || isSandboxShowcase}
                  title={isSandboxShowcase ? t('timeline.sandboxReadonlyRestoreHint') : undefined}
                  onClick={() => void handleRestoreVersion(selectedOid)}
                >
                  {t(restoreBusy ? 'timeline.restoreChecking' : 'timeline.restoreVersion')}
                </Button>
                {isSandboxShowcase && (
                  <p className="timeline-diff-hint" data-testid="timeline-restore-readonly-hint">
                    {t('timeline.sandboxReadonlyRestoreHint')}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </CollapseMotion>
      {inspectRetained.mounted && inspectRetained.value && projectDir && (
        <TimelineFileDiffDrawer
          open={inspectRetained.open}
          projectDir={projectDir}
          oid={inspectRetained.value.oid}
          filepath={inspectRetained.value.filepath}
          loadFileDetail={loadFileDetailForDrawer}
          onClose={() => setInspectTarget(null)}
          t={t}
        />
      )}
      {projectDir && (
        <Suspense fallback={null}>
          <CloudSyncConflictDrawer
            open={conflictDrawerOpen}
            onClose={() => setConflictDrawerOpen(false)}
            conflicts={cloudSync.conflicts}
            busyAction={cloudSync.busyAction}
            errorMessage={cloudSync.error ? t(cloudSyncErrorKey(cloudSync.error.errorCode)) : null}
            locale={locale}
            onResolve={(conflictId, resolution) => {
              void cloudSync.resolveConflict(conflictId, resolution);
            }}
            t={t}
          />
        </Suspense>
      )}
    </PanelShell>
  );
}
