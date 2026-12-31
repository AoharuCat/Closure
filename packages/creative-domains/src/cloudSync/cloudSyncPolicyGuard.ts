import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type CloudSyncActivityState,
  type CloudSyncBackendKind,
  type CloudSyncConflictItemDto,
  type CloudSyncEndpointClass,
  type CloudSyncErrorCode,
  LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN,
  type ProjectCloudSyncCommand,
  type ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import yaml from 'yaml';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { isShowcaseSandboxProjectDirLeaf } from '@closure/storage-engine/fs/chapterSwipesStore';
import { canManageAuthorDualTrackProjectPort as canManageAuthorDualTrackProject } from '@closure/shell-core/core/l5CreativePorts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { acquireProjectHindsightDbForRead } from '@closure/storage-engine/runtime/hindsight/store';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { assertSafeBookBranchName, normalizeGitRepoUrl } from './cloudSyncKeyGuard';
import { classifyEndpoint } from './cloudSyncNetworkGuard';
import type { StoredCloudSyncConfig } from './cloudSyncVaultStore';
import { redactGitSecrets } from './gitHttpClient';
import { exportHindsightToJsonl } from './hindsightJsonlCodec';
import {
  encodeVisualManifestV1,
  extractLocalProjectIdFromYaml,
  readLocalSyncState,
  scanPortableSyncTree,
  writeLocalSyncState,
} from './portableSyncTree';
import {
  CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH,
  CLOUD_SYNC_SCHEMA_VERSION,
  CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
  CloudSyncError,
  type LocalSyncState,
  type SyncTreeManifest,
  type VisualManifestV1,
} from './types';

export interface ProjectCloudSyncPolicyEvaluation {
  readonly isShowcase: boolean;
  readonly localModelOnly: boolean;
  readonly endpointClass: CloudSyncEndpointClass;
  readonly publicCloudBlocked: boolean;
  readonly publicCloudOverrideGranted: boolean;
  readonly allowed: boolean;
  readonly blockCode?: CloudSyncErrorCode;
  readonly blockReason?: string;
}

export interface EvaluateProjectSyncPolicyInput {
  readonly projectPath: string;
  readonly endpoint: string;
  readonly publicCloudOverrideGranted?: boolean;
  readonly isLocalOnlyOverride?: boolean;
  readonly checkLocalOnly?: (projectPath: string) => boolean;
}

export function resolveEffectiveProjectEndpoint(
  config: StoredCloudSyncConfig,
  state?: LocalSyncState | null,
): string {
  if (config.backend === 'git') {
    return state?.customGitRepoUrl?.trim() || config.git?.repoUrl?.trim() || '';
  }
  return config.s3.endpoint.trim();
}

export function isShowcaseProjectPath(projectPath: string): boolean {
  if (!projectPath || !projectPath.trim()) return false;
  return isShowcaseSandboxProjectDirLeaf(projectPath) || isShowcaseSandboxTarget({ projectPath });
}

export function resolveProjectHindsightAllowAdult(projectPath: string): boolean {
  return canManageAuthorDualTrackProject(
    projectPath,
    resolveProjectEffectiveRatingTrack(projectPath).allowAdult,
  );
}

export function assertNotShowcaseSync(projectPath: string): void {
  if (isShowcaseProjectPath(projectPath)) {
    throw new CloudSyncError(
      'showcase-denied',
      'Showcase sandbox project (00000) is strictly read-only and excluded from cloud sync.',
    );
  }
}

export function validateLocalOnlyPublicCloudOverride(
  allowLocalModelOnlyPublicCloud: boolean | undefined,
  confirmToken: string | undefined,
): boolean {
  if (allowLocalModelOnlyPublicCloud !== true) return false;
  if (confirmToken !== LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN) {
    throw new CloudSyncError(
      'local-only-public-cloud-blocked',
      `Enabling public-cloud sync for a localModelOnly project requires confirmToken="${LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN}".`,
    );
  }
  return true;
}

export function evaluateProjectCloudSyncPolicy(
  input: EvaluateProjectSyncPolicyInput,
): ProjectCloudSyncPolicyEvaluation {
  const endpointClass = classifyEndpoint(input.endpoint);
  const publicCloudOverrideGranted = input.publicCloudOverrideGranted === true;

  if (isShowcaseProjectPath(input.projectPath)) {
    return {
      isShowcase: true,
      localModelOnly: false,
      endpointClass,
      publicCloudBlocked: false,
      publicCloudOverrideGranted: false,
      allowed: false,
      blockCode: 'showcase-denied',
      blockReason: 'Showcase sandbox project (00000) cannot be synced to cloud storage.',
    };
  }

  let localModelOnly: boolean;
  if (typeof input.isLocalOnlyOverride === 'boolean') {
    localModelOnly = input.isLocalOnlyOverride;
  } else {
    try {
      localModelOnly = (input.checkLocalOnly ?? isProjectLocalOnly)(input.projectPath);
    } catch {
      localModelOnly = true;
    }
  }

  const publicCloudBlocked =
    localModelOnly && endpointClass === 'public-cloud' && !publicCloudOverrideGranted;
  if (publicCloudBlocked) {
    return {
      isShowcase: false,
      localModelOnly,
      endpointClass,
      publicCloudBlocked: true,
      publicCloudOverrideGranted: false,
      allowed: false,
      blockCode: 'local-only-public-cloud-blocked',
      blockReason:
        'Project has localModelOnly enabled; syncing to a public-cloud endpoint is blocked unless explicitly authorized.',
    };
  }

  return {
    isShowcase: false,
    localModelOnly,
    endpointClass,
    publicCloudBlocked: false,
    publicCloudOverrideGranted,
    allowed: true,
  };
}

export function assertProjectCloudSyncAllowed(
  input: EvaluateProjectSyncPolicyInput,
): ProjectCloudSyncPolicyEvaluation {
  const evaluation = evaluateProjectCloudSyncPolicy(input);
  if (!evaluation.allowed) {
    throw new CloudSyncError(
      evaluation.blockCode ?? 'local-only-public-cloud-blocked',
      evaluation.blockReason ?? 'Cloud sync blocked by project policy.',
    );
  }
  return evaluation;
}

export function buildProjectCloudSyncStatusDto(input: {
  readonly projectPath: string;
  readonly endpoint: string;
  readonly activeBackend?: CloudSyncBackendKind;
  readonly globalEnabled: boolean;
  readonly globalAutoSync: boolean;
  readonly isConfigured: boolean;
  readonly state: LocalSyncState | null;
  readonly conflictCount: number;
  readonly activeState?: CloudSyncActivityState;
  readonly checkLocalOnly?: (projectPath: string) => boolean;
}): ProjectCloudSyncStatusDto {
  const root = path.resolve(input.projectPath);
  const policy = evaluateProjectCloudSyncPolicy({
    projectPath: root,
    endpoint: input.endpoint,
    publicCloudOverrideGranted: input.state?.publicCloudOverrideGranted === true,
    checkLocalOnly: input.checkLocalOnly,
  });

  if (policy.isShowcase) {
    return {
      projectPath: root,
      eligible: false,
      ineligibleReason: 'showcase-sandbox',
      syncId: null,
      state: 'disabled',
      enabled: false,
      autoSync: false,
      includeHindsight: false,
      includeSwipes: false,
      localModelOnly: false,
      ...(input.activeBackend ? { activeBackend: input.activeBackend } : {}),
      endpointClass: policy.endpointClass,
      publicCloudBlocked: false,
      publicCloudOverrideGranted: false,
      pendingLocalChanges: 0,
      unresolvedConflictCount: 0,
    };
  }

  const eligible = input.isConfigured && input.globalEnabled;
  let activity: CloudSyncActivityState = input.activeState ?? 'idle';
  if (!eligible || !input.state?.enabled) activity = 'disabled';
  else if (policy.publicCloudBlocked) activity = 'local-only-blocked';
  else if (input.conflictCount > 0) activity = 'conflict';
  else if (input.state.lastErrorCode) activity = 'error';

  return {
    projectPath: root,
    eligible,
    ...(!input.isConfigured
      ? { ineligibleReason: 'not-configured' as const }
      : !input.globalEnabled
        ? { ineligibleReason: 'disabled' as const }
        : {}),
    syncId: input.state?.syncId ?? null,
    state: activity,
    enabled: Boolean(input.state?.enabled),
    autoSync: input.state?.autoSync ?? input.globalAutoSync,
    includeHindsight: input.state?.includeHindsight ?? true,
    includeSwipes: input.state?.includeSwipes ?? true,
    localModelOnly: policy.localModelOnly,
    ...(input.activeBackend ? { activeBackend: input.activeBackend } : {}),
    ...(input.state?.gitBranch ? { gitBranch: input.state.gitBranch } : {}),
    ...(input.state?.customGitRepoUrl ? { customGitRepoUrl: input.state.customGitRepoUrl } : {}),
    ...(input.state?.customGitBranch ? { customGitBranch: input.state.customGitBranch } : {}),
    endpointClass: policy.endpointClass,
    publicCloudBlocked: policy.publicCloudBlocked,
    publicCloudOverrideGranted: policy.publicCloudOverrideGranted,
    ...(input.state?.lastSyncedAt ? { lastSyncedAt: input.state.lastSyncedAt } : {}),
    ...(input.state?.lastSyncedHeadId ? { lastSyncedHeadId: input.state.lastSyncedHeadId } : {}),
    pendingLocalChanges: 0,
    unresolvedConflictCount: input.conflictCount,
    ...(input.state?.lastSnapshotAt ? { lastSnapshotAt: input.state.lastSnapshotAt } : {}),
    ...(input.state?.lastErrorCode ? { lastErrorCode: input.state.lastErrorCode } : {}),
    ...(input.state?.lastErrorMessage ? { lastErrorMessage: input.state.lastErrorMessage } : {}),
  };
}

export function applyProjectPolicyCommand(
  prev: LocalSyncState,
  cmd: Extract<ProjectCloudSyncCommand, { action: 'set-policy' }>,
): LocalSyncState {
  assertNotShowcaseSync(cmd.projectPath);
  const nextCustomUrl =
    cmd.customGitRepoUrl === undefined
      ? prev.customGitRepoUrl
      : cmd.customGitRepoUrl === null || !cmd.customGitRepoUrl.trim()
        ? undefined
        : normalizeGitRepoUrl(cmd.customGitRepoUrl);
  const nextCustomBranch =
    cmd.customGitBranch === undefined
      ? prev.customGitBranch
      : cmd.customGitBranch === null || !cmd.customGitBranch.trim()
        ? undefined
        : assertSafeBookBranchName(cmd.customGitBranch);
  const urlChanged = nextCustomUrl !== prev.customGitRepoUrl;
  let overrideGranted =
    cmd.allowLocalModelOnlyPublicCloud !== undefined
      ? validateLocalOnlyPublicCloudOverride(cmd.allowLocalModelOnlyPublicCloud, cmd.confirmToken)
      : prev.publicCloudOverrideGranted;
  if (urlChanged && cmd.confirmToken !== LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN) {
    overrideGranted = false;
  }
  return {
    ...prev,
    enabled: cmd.enabled ?? prev.enabled,
    autoSync: cmd.autoSync ?? prev.autoSync,
    includeHindsight: cmd.includeHindsight ?? prev.includeHindsight,
    includeSwipes: cmd.includeSwipes ?? prev.includeSwipes,
    customGitRepoUrl: nextCustomUrl,
    customGitBranch: nextCustomBranch,
    publicCloudOverrideGranted: overrideGranted,
  };
}

export function readProjectMetaInfo(projectPath: string): {
  title: string;
  localProjectId: string | null;
} {
  const p = path.join(path.resolve(projectPath), 'project.yaml');
  if (!existsSync(p)) return { title: path.basename(projectPath), localProjectId: null };
  try {
    const raw = decodeFileToUtf8(readFileSync(p));
    const parsed = yaml.parse(raw) as {
      meta?: { title?: unknown };
      novel?: { title?: unknown };
    } | null;
    const title =
      (typeof parsed?.meta?.title === 'string' && parsed.meta.title.trim()) ||
      (typeof parsed?.novel?.title === 'string' && parsed.novel.title.trim()) ||
      path.basename(projectPath);
    return { title, localProjectId: extractLocalProjectIdFromYaml(raw) };
  } catch {
    return { title: path.basename(projectPath), localProjectId: null };
  }
}

export function ensureLocalProjectSyncState(
  root: string,
  config: StoredCloudSyncConfig,
): LocalSyncState {
  return (
    readLocalSyncState(root) ?? {
      schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
      syncId: randomUUID(),
      enabled: false,
      autoSync: config.autoSync,
      includeHindsight: true,
      includeSwipes: true,
      publicCloudOverrideGranted: false,
    }
  );
}

export function allocateLocalProjectIdDefault(
  projectPath: string,
  title: string,
  override?: (projectPath: string, title: string) => string,
): string {
  if (override) return override(projectPath, title);
  try {
    const rec = ensureProject({
      name: title,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    });
    if (/^\d{5}$/.test(rec.projectId) && rec.projectId !== '00000') return rec.projectId;
  } catch {
    // Fallback for headless test environments without open registry DB.
  }
  return String(10_000 + (randomBytes(2).readUInt16BE(0) % 89_000)).padStart(5, '0');
}

export async function scanProjectForCloudSync(
  root: string,
  state: LocalSyncState,
  config: StoredCloudSyncConfig,
  nowIso: string,
  opts: {
    localModelOnly?: boolean;
    exportVisualManifest?: (projectId: string) => VisualManifestV1 | null;
  } = {},
) {
  const meta = readProjectMetaInfo(root);
  const virtualEntries: Record<string, Uint8Array> = {};
  if (state.includeHindsight) {
    const reader = acquireProjectHindsightDbForRead(root);
    if (reader) {
      try {
        const allowAdult = resolveProjectHindsightAllowAdult(root);
        const jsonl = exportHindsightToJsonl(reader.db, { allowAdult });
        if (jsonl.trim()) {
          virtualEntries[CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH] = Buffer.from(jsonl, 'utf8');
        }
      } finally {
        reader.dispose();
      }
    }
  }
  if (meta.localProjectId && opts.exportVisualManifest) {
    const vis = opts.exportVisualManifest(meta.localProjectId);
    if (vis) {
      virtualEntries[CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH] = Buffer.from(
        encodeVisualManifestV1(vis),
        'utf8',
      );
    }
  }
  const scan = await scanPortableSyncTree(root, {
    syncId: state.syncId,
    title: meta.title,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    includeHindsight: state.includeHindsight,
    includeSwipes: state.includeSwipes,
    localModelOnly: opts.localModelOnly,
    nowIso,
    virtualEntries,
  });
  return { meta, virtualEntries, scan };
}

export function toCloudSyncErrorInfo(err: unknown): {
  errorCode: CloudSyncErrorCode;
  errorMessage: string;
} {
  return {
    errorCode: err instanceof CloudSyncError ? err.code : 'unknown',
    errorMessage: redactGitSecrets(err instanceof Error ? err.message : String(err)),
  };
}

export function buildSyncedLocalState(
  prev: LocalSyncState,
  headId: string | undefined,
  nowIso: string,
  tree: SyncTreeManifest,
  etag?: string,
  meta?: { backend?: CloudSyncBackendKind; repoHash?: string; gitBranch?: string },
): LocalSyncState {
  return {
    ...prev,
    ...(headId ? { lastSyncedHeadId: headId } : {}),
    ...(meta?.backend ? { lastSyncedBackend: meta.backend } : {}),
    ...(meta?.repoHash ? { lastSyncedRepoHash: meta.repoHash } : {}),
    ...(meta?.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    lastSyncedAt: nowIso,
    ...(etag !== undefined ? { remoteEtag: etag } : {}),
    baseTree: tree,
    lastErrorCode: undefined,
    lastErrorMessage: undefined,
    unresolvedConflicts: undefined,
  };
}

export function recordProjectSyncError(
  root: string,
  state: LocalSyncState,
  err: unknown,
): { errorCode: CloudSyncErrorCode; errorMessage: string } {
  const info = toCloudSyncErrorInfo(err);
  writeLocalSyncState(root, {
    ...state,
    lastErrorCode: info.errorCode,
    lastErrorMessage: info.errorMessage,
  });
  return info;
}

export function buildPostConflictLocalState(
  state: LocalSyncState,
  remaining: readonly CloudSyncConflictItemDto[],
): LocalSyncState {
  return remaining.length > 0
    ? { ...state, unresolvedConflicts: remaining }
    : {
        ...state,
        unresolvedConflicts: undefined,
        lastErrorCode: undefined,
        lastErrorMessage: undefined,
      };
}

export function recordHardConflictsState(
  root: string,
  state: LocalSyncState,
  dtos: readonly CloudSyncConflictItemDto[],
): void {
  writeLocalSyncState(root, {
    ...state,
    unresolvedConflicts: dtos,
    lastErrorCode: 'hard-conflict',
    lastErrorMessage: `${dtos.length} conflict(s).`,
  });
}
