import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CloudSyncConflictItemDto,
  CloudSyncConflictResolution,
  CloudSyncErrorCode,
  CloudSyncPushEvent,
  CloudSyncRemoteProjectSummary,
  CloudSyncSettingsCommand,
  CloudSyncSettingsDto,
  CloudSyncSnapshotSummaryDto,
  ProjectCloudSyncCommand,
  ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import {
  createCloudSyncActionId,
  readCloudSyncSettings,
  readProjectCloudSync,
  resolveProjectCloudSyncConflict,
  runCloudSyncSettingsCommand,
  runProjectCloudSyncCommand,
  subscribeCloudSyncEvents,
} from '../../shared/api/cloudSync';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

export interface CloudSyncFailure {
  readonly errorCode: CloudSyncErrorCode;
  readonly errorMessage: string;
}

export interface CloudSyncSettingsDraft {
  enabled: boolean;
  autoSync: boolean;
  dailyAutoSnapshot: boolean;
  snapshotRetentionCount: string;
  deviceName: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  allowInsecureHttp: boolean;
  globalScopes: CloudSyncSettingsDto['globalScopes'];
}

export const toCloudSyncDraft = (s: CloudSyncSettingsDto): CloudSyncSettingsDraft => ({
  enabled: s.enabled,
  autoSync: s.autoSync,
  dailyAutoSnapshot: s.dailyAutoSnapshot,
  snapshotRetentionCount: String(s.snapshotRetentionCount),
  deviceName: s.deviceName,
  endpoint: s.s3.endpoint,
  region: s.s3.region || 'auto',
  bucket: s.s3.bucket,
  prefix: s.s3.prefix,
  forcePathStyle: s.s3.forcePathStyle,
  allowInsecureHttp: s.s3.allowInsecureHttp,
  globalScopes: s.globalScopes,
});

export function buildCloudSyncS3Input(d: CloudSyncSettingsDraft) {
  return {
    endpoint: d.endpoint.trim(),
    region: d.region.trim() || 'auto',
    bucket: d.bucket.trim(),
    prefix: d.prefix.trim(),
    forcePathStyle: d.forcePathStyle,
    allowInsecureHttp: d.allowInsecureHttp,
  };
}

export function buildCloudSyncAuthInput(auth: {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  clearStored: boolean;
}) {
  if (auth.clearStored) return { clearStored: true };
  const ak = auth.accessKeyId.trim();
  const sk = auth.secretAccessKey.trim();
  const st = auth.sessionToken.trim();
  if (!ak && !sk && !st) return undefined;
  return {
    ...(ak && { accessKeyId: ak }),
    ...(sk && { secretAccessKey: sk }),
    ...(st && { sessionToken: st }),
  };
}

export const CLOUD_SYNC_EMPTY_AUTH = {
  accessKeyId: '',
  secretAccessKey: '',
  sessionToken: '',
  clearStored: false,
};
export const CLOUD_SYNC_SCOPE_KEYS: Array<keyof CloudSyncSettingsDto['globalScopes']> = [
  'preferences',
  'presetHub',
  'taskModels',
  'authorHindsight',
  'tavernCompat',
];
export const CLOUD_SYNC_S3_FIELDS: Array<
  [
    keyof Pick<CloudSyncSettingsDraft, 'endpoint' | 'region' | 'bucket' | 'prefix' | 'deviceName'>,
    string,
    string,
    boolean?,
  ]
> = [
  ['endpoint', 'cloudSync.s3.endpoint', 'cloud-sync-endpoint-input', true],
  ['region', 'cloudSync.s3.region', 'cloud-sync-region-input'],
  ['bucket', 'cloudSync.s3.bucket', 'cloud-sync-bucket-input'],
  ['prefix', 'cloudSync.s3.prefix', 'cloud-sync-prefix-input'],
  ['deviceName', 'cloudSync.settings.deviceName', 'cloud-sync-device-name-input'],
];
export const CLOUD_SYNC_AUTH_FIELDS: Array<
  [
    keyof Omit<typeof CLOUD_SYNC_EMPTY_AUTH, 'clearStored'>,
    string,
    'text' | 'password',
    string?,
    boolean?,
  ]
> = [
  ['accessKeyId', 'cloudSync.s3.accessKeyId', 'text', 'cloud-sync-access-key-input'],
  ['secretAccessKey', 'cloudSync.s3.secretAccessKey', 'password', 'cloud-sync-secret-key-input'],
  ['sessionToken', 'cloudSync.s3.sessionToken', 'password', undefined, true],
];
export const CLOUD_SYNC_POLICY_SWITCHES: Array<
  ['autoSync' | 'dailyAutoSnapshot', 'refresh' | 'archive', string, string]
> = [
  ['autoSync', 'refresh', 'cloudSync.policy.autoSync', 'cloudSync.policy.autoSyncDesc'],
  [
    'dailyAutoSnapshot',
    'archive',
    'cloudSync.policy.dailySnapshot',
    'cloudSync.policy.dailySnapshotDesc',
  ],
];

export const CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN = 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD' as const;

export function cloudSyncErrorKey(code: CloudSyncErrorCode | undefined): string {
  if (!code) return 'cloudSync.errors.unknown';
  return `cloudSync.errors.${code}`;
}

function toStatusFailure(
  state: ProjectCloudSyncStatusDto['state'],
  errorCode?: CloudSyncErrorCode,
  errorMessage?: string,
): CloudSyncFailure | null {
  return state === 'error' && errorCode
    ? { errorCode, errorMessage: errorMessage ?? errorCode }
    : null;
}

export function useCloudSyncSettings() {
  const [settings, setSettings] = useState<CloudSyncSettingsDto | null>(null);
  const [remoteProjects, setRemoteProjects] = useState<CloudSyncRemoteProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [error, setError] = useState<CloudSyncFailure | null>(null);
  const [remoteError, setRemoteError] = useState<CloudSyncFailure | null>(null);
  const [lastEvent, setLastEvent] = useState<CloudSyncPushEvent | null>(null);

  const reqSeqRef = useRef(0);
  const remoteSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    const res = await readCloudSyncSettings({ action: 'get-status' });
    if (!aliveRef.current || seq !== reqSeqRef.current) return null;
    setLoading(false);
    if (res.ok && res.action === 'get-status') {
      setSettings(res.settings);
      setError(null);
      return res.settings;
    }
    if (!res.ok) {
      setError({ errorCode: res.errorCode, errorMessage: res.errorMessage });
    }
    return null;
  }, []);

  const loadRemoteProjects = useCallback(async () => {
    const seq = ++remoteSeqRef.current;
    setLoadingRemote(true);
    setRemoteError(null);
    const res = await readCloudSyncSettings({ action: 'list-remote-projects' });
    if (!aliveRef.current || seq !== remoteSeqRef.current) return [];
    setLoadingRemote(false);
    if (res.ok && res.action === 'list-remote-projects') {
      setRemoteProjects(res.projects);
      return res.projects;
    }
    if (!res.ok) {
      setRemoteError({ errorCode: res.errorCode, errorMessage: res.errorMessage });
    }
    return [];
  }, []);

  const runCommand = useCallback(async (command: CloudSyncSettingsCommand) => {
    const res = await runCloudSyncSettingsCommand(command);
    if (!aliveRef.current) return res;
    if (res.ok && (res.action === 'save-config' || res.action === 'disconnect-backend')) {
      setSettings(res.settings);
      setError(null);
    } else if (!res.ok) {
      setError({ errorCode: res.errorCode, errorMessage: res.errorMessage });
    }
    return res;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return subscribeCloudSyncEvents((event) => {
      if (!aliveRef.current || event.scope !== 'global') return;
      setLastEvent(event);
      if (event.state === 'idle' || event.state === 'error') {
        void refresh();
      }
    });
  }, [refresh]);

  return {
    settings,
    remoteProjects,
    loading,
    loadingRemote,
    error,
    remoteError,
    lastEvent,
    refresh,
    loadRemoteProjects,
    runCommand,
    setError,
  };
}

export interface UseProjectCloudSyncOptions {
  readonly includeDetails?: boolean;
}

export function useProjectCloudSync(
  projectPath: string | null,
  projectOpenEpoch: number,
  options: UseProjectCloudSyncOptions = {},
) {
  const includeDetails = options.includeDetails ?? true;
  const [status, setStatus] = useState<ProjectCloudSyncStatusDto | null>(null);
  const [snapshots, setSnapshots] = useState<CloudSyncSnapshotSummaryDto[]>([]);
  const [conflicts, setConflicts] = useState<CloudSyncConflictItemDto[]>([]);
  const [liveEvent, setLiveEvent] = useState<CloudSyncPushEvent | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<CloudSyncFailure | null>(null);

  const reqSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const scopeRef = useRef({ projectPath, projectOpenEpoch });
  scopeRef.current = { projectPath, projectOpenEpoch };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const isScopeCurrent = useCallback((capturedPath: string, capturedEpoch: number) => {
    if (!aliveRef.current) return false;
    if (
      scopeRef.current.projectOpenEpoch !== capturedEpoch ||
      !sameProjectPath(scopeRef.current.projectPath, capturedPath)
    ) {
      return false;
    }
    const storeState = useAppStore.getState();
    return (
      storeState.projectOpenEpoch === capturedEpoch &&
      sameProjectPath(storeState.currentProject?.path, capturedPath)
    );
  }, []);

  const refresh = useCallback(async () => {
    if (!projectPath) return;
    const capturedPath = projectPath;
    const capturedEpoch = projectOpenEpoch;
    const seq = ++reqSeqRef.current;
    setLoading(true);

    const statusRes = await readProjectCloudSync({ projectPath: capturedPath, query: 'status' });
    if (seq !== reqSeqRef.current || !isScopeCurrent(capturedPath, capturedEpoch)) return;

    if (!statusRes.ok || statusRes.query !== 'status') {
      setLoading(false);
      if (!statusRes.ok) {
        setError({ errorCode: statusRes.errorCode, errorMessage: statusRes.errorMessage });
      }
      return;
    }

    setStatus(statusRes.status);
    const persistedErr = toStatusFailure(
      statusRes.status.state,
      statusRes.status.lastErrorCode,
      statusRes.status.lastErrorMessage,
    );
    setError((prev) => (statusRes.status.state === 'error' ? (persistedErr ?? prev) : null));

    if (!includeDetails || !statusRes.status.eligible) {
      if (!statusRes.status.eligible) {
        setSnapshots([]);
        setConflicts([]);
      }
      setLoading(false);
      return;
    }

    const [snapRes, conflictRes] = await Promise.all([
      readProjectCloudSync({ projectPath: capturedPath, query: 'snapshots' }),
      readProjectCloudSync({ projectPath: capturedPath, query: 'conflicts' }),
    ]);
    if (seq !== reqSeqRef.current || !isScopeCurrent(capturedPath, capturedEpoch)) return;
    setLoading(false);

    if (snapRes.ok && snapRes.query === 'snapshots') {
      setSnapshots(snapRes.snapshots);
    }
    if (conflictRes.ok && conflictRes.query === 'conflicts') {
      setConflicts(conflictRes.conflicts);
    }
  }, [includeDetails, isScopeCurrent, projectOpenEpoch, projectPath]);

  useEffect(() => {
    reqSeqRef.current += 1;
    actionSeqRef.current += 1;
    setStatus(null);
    setSnapshots([]);
    setConflicts([]);
    setLiveEvent(null);
    setBusyAction(null);
    setError(null);
    if (!projectPath) {
      setLoading(false);
      return;
    }
    void refresh();
  }, [projectPath, projectOpenEpoch, refresh]);

  useEffect(() => {
    if (!projectPath) return undefined;
    const capturedPath = projectPath;
    const capturedEpoch = projectOpenEpoch;
    return subscribeCloudSyncEvents((event) => {
      if (event.scope !== 'project' || !event.projectPath) return;
      if (!sameProjectPath(event.projectPath, capturedPath)) return;
      if (!isScopeCurrent(capturedPath, capturedEpoch)) return;
      setLiveEvent(event);
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              state: event.state,
              unresolvedConflictCount: event.conflictCount ?? prev.unresolvedConflictCount,
              lastErrorCode: event.errorCode,
              lastErrorMessage: event.errorMessage,
            }
          : prev,
      );
      const eventErr = toStatusFailure(event.state, event.errorCode, event.errorMessage);
      if (eventErr) setError(eventErr);
      if (event.state === 'idle' || event.state === 'conflict' || event.state === 'error') {
        void refresh();
      }
    });
  }, [isScopeCurrent, projectOpenEpoch, projectPath, refresh]);

  const executeCommand = useCallback(
    async (command: ProjectCloudSyncCommand) => {
      if (!projectPath) {
        return {
          ok: false as const,
          errorCode: 'not-configured' as const,
          errorMessage: 'no open project',
        };
      }
      const capturedPath = projectPath;
      const capturedEpoch = projectOpenEpoch;
      const actionSeq = ++actionSeqRef.current;
      setBusyAction(command.action);
      setError(null);
      const res = await runProjectCloudSyncCommand(command);
      if (actionSeq !== actionSeqRef.current || !isScopeCurrent(capturedPath, capturedEpoch)) {
        return res;
      }
      setBusyAction(null);
      if (!res.ok) {
        setError({ errorCode: res.errorCode, errorMessage: res.errorMessage });
        return res;
      }
      if (res.action === 'set-policy' || res.action === 'sync-now') {
        setStatus(res.status);
        const statusErr = toStatusFailure(
          res.status.state,
          res.status.lastErrorCode,
          res.status.lastErrorMessage,
        );
        if (statusErr) setError(statusErr);
        if (res.conflicts) setConflicts(res.conflicts);
        if (res.action === 'sync-now') void refresh();
      } else if (res.action === 'create-snapshot') {
        setStatus(res.status);
        setSnapshots((prev) => [
          res.snapshot,
          ...prev.filter((item) => item.snapshotId !== res.snapshot.snapshotId),
        ]);
      } else if (res.action === 'restore-snapshot') {
        setStatus(res.status);
        void refresh();
      } else if (res.action === 'delete-snapshot' || res.action === 'prune-snapshots') {
        setSnapshots(res.snapshots);
      }
      return res;
    },
    [isScopeCurrent, projectOpenEpoch, projectPath, refresh],
  );

  const resolveConflict = useCallback(
    async (
      conflictId: string,
      resolution: CloudSyncConflictResolution,
      fileResolutions?: Record<string, CloudSyncConflictResolution>,
    ) => {
      if (!projectPath) {
        return {
          ok: false as const,
          errorCode: 'not-configured' as const,
          errorMessage: 'no open project',
        };
      }
      const capturedPath = projectPath;
      const capturedEpoch = projectOpenEpoch;
      const actionSeq = ++actionSeqRef.current;
      setBusyAction('resolve-conflict');
      setError(null);
      const res = await resolveProjectCloudSyncConflict({
        projectPath: capturedPath,
        conflictId,
        actionId: createCloudSyncActionId('conflict'),
        resolution,
        ...(fileResolutions ? { fileResolutions } : {}),
      });
      if (actionSeq !== actionSeqRef.current || !isScopeCurrent(capturedPath, capturedEpoch)) {
        return res;
      }
      setBusyAction(null);
      if (!res.ok) {
        setError({ errorCode: res.errorCode, errorMessage: res.errorMessage });
        return res;
      }
      setStatus(res.status);
      setConflicts(res.remainingConflicts);
      return res;
    },
    [isScopeCurrent, projectOpenEpoch, projectPath],
  );

  return {
    status,
    snapshots,
    conflicts,
    liveEvent,
    loading,
    busyAction,
    error,
    refresh,
    executeCommand,
    resolveConflict,
    setError,
  };
}
