import { z } from 'zod';

/**
 * Browser-safe shared contracts for cloud sync & backup.
 * Zero Node.js imports; secret values never appear in public DTOs.
 */

import {
  cloudSyncBookBranchSchema,
  cloudSyncGitCommandSchemas,
  cloudSyncGitPublicConfigSchema,
  cloudSyncGitSaveOverrideFields,
  type CloudSyncGitSettingsCommandResult,
} from './cloudSyncGit';

export const cloudSyncBackendKindSchema = z.enum(['s3', 'git']);
export type CloudSyncBackendKind = z.infer<typeof cloudSyncBackendKindSchema>;
export const cloudSyncEndpointClassSchema = z.enum(['public-cloud', 'private-lan', 'loopback']);
export type CloudSyncEndpointClass = z.infer<typeof cloudSyncEndpointClassSchema>;

export const cloudSyncErrorCodeSchema = z.enum([
  'not-configured',
  'vault-unavailable',
  'auth-failed',
  'network-failed',
  'ssrf-metadata-blocked',
  'insecure-http-blocked',
  'showcase-denied',
  'local-only-public-cloud-blocked',
  'cas-conflict',
  'hard-conflict',
  'path-unsafe',
  'integrity-mismatch',
  'snapshot-not-found',
  'project-busy',
  'pull-failed',
  'repo-not-private',
  'oauth-expired',
  'oauth-denied',
  'repo-create-failed',
  'unknown',
]);
export type CloudSyncErrorCode = z.infer<typeof cloudSyncErrorCodeSchema>;

export const cloudSyncActivityStateSchema = z.enum([
  'disabled',
  'idle',
  'checking',
  'syncing',
  'conflict',
  'error',
  'local-only-blocked',
]);
export type CloudSyncActivityState = z.infer<typeof cloudSyncActivityStateSchema>;

export const cloudSyncPhaseSchema = z.enum([
  'scan',
  'upload',
  'download',
  'merge',
  'pre-pull-snapshot',
  'apply',
  'backfill',
  'reindex',
  'snapshot',
  'global',
]);
export type CloudSyncPhase = z.infer<typeof cloudSyncPhaseSchema>;

export const cloudSyncDirectionSchema = z.enum(['auto', 'push', 'pull']);
export type CloudSyncDirection = z.infer<typeof cloudSyncDirectionSchema>;

export const LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN = 'ALLOW_LOCAL_ONLY_PUBLIC_CLOUD' as const;

const CLOUD_SYNC_SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const CLOUD_SYNC_S3_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i;
const cloudSyncSafeIdSchema = z.string().trim().min(1).max(128).regex(CLOUD_SYNC_SAFE_ID_RE);
const cloudSyncBucketSchema = z
  .string()
  .trim()
  .min(3)
  .max(63)
  .regex(CLOUD_SYNC_S3_BUCKET_RE)
  .refine((v) => !v.includes('..') && !v.includes('.-') && !v.includes('-.'));

export const cloudSyncS3PublicConfigSchema = z
  .object({
    endpoint: z.string().max(1024),
    region: z.string().max(128),
    bucket: z.string().max(255),
    prefix: z.string().max(512),
    forcePathStyle: z.boolean(),
    allowInsecureHttp: z.boolean(),
    hasStoredSecret: z.boolean(),
    accessKeyIdHint: z.string().max(64).optional(),
    endpointClass: cloudSyncEndpointClassSchema,
  })
  .strict();
export type CloudSyncS3PublicConfig = z.infer<typeof cloudSyncS3PublicConfigSchema>;

const cloudSyncS3ConfigDraftInputSchema = z
  .object({
    endpoint: z.string().trim().max(1024),
    region: z.string().trim().max(128),
    bucket: z.string().trim().max(63),
    prefix: z.string().max(512).optional(),
    forcePathStyle: z.boolean(),
    allowInsecureHttp: z.boolean(),
  })
  .strict();
export const cloudSyncS3ConfigInputSchema = cloudSyncS3ConfigDraftInputSchema
  .extend({
    endpoint: z.string().trim().min(1).max(1024),
    region: z.string().trim().min(1).max(128),
    bucket: cloudSyncBucketSchema,
  })
  .strict();
export type CloudSyncS3ConfigInput = z.infer<typeof cloudSyncS3ConfigInputSchema>;

export const cloudSyncAuthInputSchema = z
  .object({
    accessKeyId: z.string().max(256).optional(),
    secretAccessKey: z.string().max(512).optional(),
    sessionToken: z.string().max(2048).optional(),
    clearStored: z.boolean().optional(),
  })
  .strict();
export type CloudSyncAuthInput = z.infer<typeof cloudSyncAuthInputSchema>;

export const cloudSyncGlobalScopesSchema = z
  .object({
    preferences: z.boolean(),
    presetHub: z.boolean(),
    taskModels: z.boolean(),
    authorHindsight: z.boolean(),
    tavernCompat: z.boolean(),
  })
  .strict();
export type CloudSyncGlobalScopes = z.infer<typeof cloudSyncGlobalScopesSchema>;

export const cloudSyncSettingsDtoSchema = z
  .object({
    enabled: z.boolean(),
    backend: cloudSyncBackendKindSchema,
    deviceId: z.string().min(1).max(128),
    deviceName: z.string().min(1).max(128),
    autoSync: z.boolean(),
    dailyAutoSnapshot: z.boolean(),
    snapshotRetentionCount: z.number().int().min(1).max(365),
    s3: cloudSyncS3PublicConfigSchema,
    git: cloudSyncGitPublicConfigSchema.optional(),
    globalScopes: cloudSyncGlobalScopesSchema,
    lastGlobalSyncAt: z.string().optional(),
    lastErrorCode: cloudSyncErrorCodeSchema.optional(),
    lastErrorMessage: z.string().max(1024).optional(),
  })
  .strict();
export type CloudSyncSettingsDto = z.infer<typeof cloudSyncSettingsDtoSchema>;

export const cloudSyncRemoteProjectSummarySchema = z
  .object({
    syncId: cloudSyncSafeIdSchema,
    title: z.string().max(256),
    headId: z.string().min(1).max(128),
    updatedAt: z.string().min(1),
    deviceName: z.string().max(128),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    localModelOnly: z.boolean().optional(),
  })
  .strict();
export type CloudSyncRemoteProjectSummary = z.infer<typeof cloudSyncRemoteProjectSummarySchema>;

export const cloudSyncSettingsReadRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get-status') }).strict(),
  z.object({ action: z.literal('list-remote-projects') }).strict(),
]);
export type CloudSyncSettingsReadRequest = z.infer<typeof cloudSyncSettingsReadRequestSchema>;

export type CloudSyncSettingsReadResult =
  | { ok: true; action: 'get-status'; settings: CloudSyncSettingsDto }
  | { ok: true; action: 'list-remote-projects'; projects: CloudSyncRemoteProjectSummary[] }
  | { ok: false; errorCode: CloudSyncErrorCode; errorMessage: string };

type CloudSyncFail = { ok: false; errorCode: CloudSyncErrorCode; errorMessage: string };

export const cloudSyncSettingsCommandSchema = z
  .discriminatedUnion('action', [
    z
      .object({
        action: z.literal('save-config'),
        enabled: z.boolean(),
        backend: cloudSyncBackendKindSchema.optional(),
        autoSync: z.boolean(),
        dailyAutoSnapshot: z.boolean(),
        snapshotRetentionCount: z.number().int().min(1).max(365),
        deviceName: z.string().trim().min(1).max(128).optional(),
        s3: cloudSyncS3ConfigDraftInputSchema.optional(),
        authInput: cloudSyncAuthInputSchema.optional(),
        ...cloudSyncGitSaveOverrideFields,
        globalScopes: cloudSyncGlobalScopesSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal('test-connection'),
        overrideConfig: z
          .object({
            backend: cloudSyncBackendKindSchema.optional(),
            s3: cloudSyncS3ConfigInputSchema.optional(),
            authInput: cloudSyncAuthInputSchema.optional(),
            ...cloudSyncGitSaveOverrideFields,
          })
          .strict()
          .optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('sync-global-now'),
        direction: cloudSyncDirectionSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('clone-remote-project'),
        syncId: cloudSyncSafeIdSchema,
        targetName: z.string().trim().min(1).max(128).optional(),
        allowLocalModelOnlyPublicCloud: z.boolean().optional(),
        confirmToken: z.literal(LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('disconnect-backend'),
        backend: cloudSyncBackendKindSchema.optional(),
        clearStoredAuth: z.boolean().optional(),
      })
      .strict(),
    ...cloudSyncGitCommandSchemas,
  ])
  .superRefine((val, ctx) => {
    if (val.action !== 'save-config' || val.backend === 'git') return;
    const res = cloudSyncS3ConfigInputSchema.safeParse(val.s3);
    if (!res.success) {
      for (const i of res.error.issues) ctx.addIssue({ ...i, path: ['s3', ...i.path] });
    }
  });
export type CloudSyncSettingsCommand = z.infer<typeof cloudSyncSettingsCommandSchema>;

export interface CloudSyncTestConnectionResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly endpointClass: CloudSyncEndpointClass;
  readonly errorCode?: CloudSyncErrorCode;
  readonly detail?: string;
}

export interface CloudSyncGlobalSyncResult {
  readonly ok: boolean;
  readonly direction: CloudSyncDirection;
  readonly updatedAt: string;
  readonly pushedScopes: string[];
  readonly pulledScopes: string[];
  readonly errorCode?: CloudSyncErrorCode;
  readonly errorMessage?: string;
}

export interface CloudSyncCloneProjectResult {
  readonly ok: boolean;
  readonly projectPath?: string;
  readonly projectId?: string;
  readonly syncId: string;
  readonly errorCode?: CloudSyncErrorCode;
  readonly errorMessage?: string;
}

export type CloudSyncSettingsCommandResult =
  | { ok: true; action: 'save-config'; settings: CloudSyncSettingsDto }
  | { ok: true; action: 'test-connection'; test: CloudSyncTestConnectionResult }
  | { ok: true; action: 'sync-global-now'; sync: CloudSyncGlobalSyncResult }
  | { ok: true; action: 'clone-remote-project'; clone: CloudSyncCloneProjectResult }
  | { ok: true; action: 'disconnect-backend'; settings: CloudSyncSettingsDto }
  | CloudSyncGitSettingsCommandResult<CloudSyncSettingsDto>
  | CloudSyncFail;

export const projectCloudSyncReadRequestSchema = z
  .object({ projectPath: z.string().min(1), query: z.enum(['status', 'snapshots', 'conflicts']) })
  .strict();
export type ProjectCloudSyncReadRequest = z.infer<typeof projectCloudSyncReadRequestSchema>;

export const projectCloudSyncStatusDtoSchema = z
  .object({
    projectPath: z.string().min(1),
    eligible: z.boolean(),
    ineligibleReason: z.enum(['showcase-sandbox', 'not-configured', 'disabled']).optional(),
    syncId: z.string().nullable(),
    state: cloudSyncActivityStateSchema,
    enabled: z.boolean(),
    autoSync: z.boolean(),
    includeHindsight: z.boolean(),
    includeSwipes: z.boolean(),
    localModelOnly: z.boolean(),
    activeBackend: cloudSyncBackendKindSchema.optional(),
    gitBranch: z.string().max(256).optional(),
    customGitRepoUrl: z.string().max(1024).optional(),
    customGitBranch: z.string().max(256).optional(),
    endpointClass: cloudSyncEndpointClassSchema,
    publicCloudBlocked: z.boolean(),
    publicCloudOverrideGranted: z.boolean(),
    lastSyncedAt: z.string().optional(),
    lastSyncedHeadId: z.string().optional(),
    remoteHeadId: z.string().optional(),
    pendingLocalChanges: z.number().int().nonnegative(),
    unresolvedConflictCount: z.number().int().nonnegative(),
    lastSnapshotAt: z.string().optional(),
    lastErrorCode: cloudSyncErrorCodeSchema.optional(),
    lastErrorMessage: z.string().max(1024).optional(),
  })
  .strict();
export type ProjectCloudSyncStatusDto = z.infer<typeof projectCloudSyncStatusDtoSchema>;

export const cloudSyncSnapshotSummaryDtoSchema = z
  .object({
    snapshotId: cloudSyncSafeIdSchema,
    syncId: cloudSyncSafeIdSchema,
    createdAt: z.string().min(1),
    trigger: z.enum(['manual', 'daily-auto']),
    label: z.string().max(128).optional(),
    deviceName: z.string().max(128),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    headId: z.string().optional(),
  })
  .strict();
export type CloudSyncSnapshotSummaryDto = z.infer<typeof cloudSyncSnapshotSummaryDtoSchema>;

export const cloudSyncConflictKindSchema = z.enum([
  'text',
  'canon',
  'atlas',
  'binary',
  'delete-modify',
]);
export type CloudSyncConflictKind = z.infer<typeof cloudSyncConflictKindSchema>;
export const cloudSyncConflictResolutionSchema = z.enum(['keep-local', 'take-remote', 'save-copy']);
export type CloudSyncConflictResolution = z.infer<typeof cloudSyncConflictResolutionSchema>;

export const cloudSyncConflictItemDtoSchema = z
  .object({
    conflictId: z.string().min(1).max(128),
    path: z.string().min(1).max(1024),
    kind: cloudSyncConflictKindSchema,
    localUpdatedAt: z.string().optional(),
    remoteUpdatedAt: z.string().optional(),
    localBytes: z.number().int().nonnegative().optional(),
    remoteBytes: z.number().int().nonnegative().optional(),
    localPreview: z.string().max(4000).optional(),
    remotePreview: z.string().max(4000).optional(),
    baseSha256: z.string().max(128).optional(),
    localSha256: z.string().max(128).optional(),
    remoteSha256: z.string().max(128).optional(),
  })
  .strict();
export type CloudSyncConflictItemDto = z.infer<typeof cloudSyncConflictItemDtoSchema>;

export type ProjectCloudSyncReadResult =
  | { ok: true; query: 'status'; status: ProjectCloudSyncStatusDto }
  | { ok: true; query: 'snapshots'; snapshots: CloudSyncSnapshotSummaryDto[] }
  | { ok: true; query: 'conflicts'; conflicts: CloudSyncConflictItemDto[] }
  | CloudSyncFail;

export const projectCloudSyncCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('set-policy'),
      projectPath: z.string().min(1),
      enabled: z.boolean().optional(),
      autoSync: z.boolean().optional(),
      includeHindsight: z.boolean().optional(),
      includeSwipes: z.boolean().optional(),
      customGitRepoUrl: z.string().trim().max(1024).nullable().optional(),
      customGitBranch: z.union([cloudSyncBookBranchSchema, z.literal(''), z.null()]).optional(),
      allowLocalModelOnlyPublicCloud: z.boolean().optional(),
      confirmToken: z.literal(LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('sync-now'),
      projectPath: z.string().min(1),
      mode: cloudSyncDirectionSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('create-snapshot'),
      projectPath: z.string().min(1),
      label: z.string().trim().max(128).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('restore-snapshot'),
      projectPath: z.string().min(1),
      snapshotId: cloudSyncSafeIdSchema,
      actionId: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      action: z.literal('delete-snapshot'),
      projectPath: z.string().min(1),
      snapshotId: cloudSyncSafeIdSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('prune-snapshots'),
      projectPath: z.string().min(1),
      keepCount: z.number().int().min(1).max(365).optional(),
    })
    .strict(),
]);
export type ProjectCloudSyncCommand = z.infer<typeof projectCloudSyncCommandSchema>;

export const projectCloudSyncResolveConflictSchema = z
  .object({
    projectPath: z.string().min(1),
    conflictId: z.string().trim().min(1).max(128),
    actionId: z.string().trim().min(1).max(128),
    resolution: cloudSyncConflictResolutionSchema,
    fileResolutions: z.record(z.string(), cloudSyncConflictResolutionSchema).optional(),
  })
  .strict();
export type ProjectCloudSyncResolveConflictRequest = z.infer<
  typeof projectCloudSyncResolveConflictSchema
>;

export type ProjectCloudSyncCommandResult =
  | {
      ok: true;
      action: 'set-policy' | 'sync-now';
      status: ProjectCloudSyncStatusDto;
      conflicts?: CloudSyncConflictItemDto[];
    }
  | {
      ok: true;
      action: 'create-snapshot';
      snapshot: CloudSyncSnapshotSummaryDto;
      status: ProjectCloudSyncStatusDto;
    }
  | {
      ok: true;
      action: 'restore-snapshot';
      snapshotId: string;
      status: ProjectCloudSyncStatusDto;
      prePullCommitId?: string;
    }
  | {
      ok: true;
      action: 'delete-snapshot' | 'prune-snapshots';
      removedCount: number;
      snapshots: CloudSyncSnapshotSummaryDto[];
    }
  | { ok: false; errorCode: CloudSyncErrorCode; errorMessage: string };

export type ProjectCloudSyncResolveConflictResult =
  | {
      ok: true;
      conflictId: string;
      status: ProjectCloudSyncStatusDto;
      remainingConflicts: CloudSyncConflictItemDto[];
      savedCopyPaths?: string[];
    }
  | { ok: false; errorCode: CloudSyncErrorCode; errorMessage: string };

export interface CloudSyncPushEvent {
  readonly scope: 'project' | 'global';
  readonly projectPath?: string;
  readonly syncId?: string;
  readonly state: CloudSyncActivityState;
  readonly phase?: CloudSyncPhase;
  readonly progress?: {
    readonly done: number;
    readonly total: number;
    readonly bytesDone?: number;
    readonly bytesTotal?: number;
  };
  readonly snapshotId?: string;
  readonly conflictCount?: number;
  readonly errorCode?: CloudSyncErrorCode;
  readonly errorMessage?: string;
  readonly updatedAt: string;
}
