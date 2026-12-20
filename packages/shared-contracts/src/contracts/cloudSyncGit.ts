import { z } from 'zod';

/**
 * Browser-safe shared contracts for Git / GitHub cloud sync & backup.
 * Zero Node.js imports and zero circular dependency on `./cloudSync`.
 * Secret tokens, passwords, and OAuth `device_code` never appear in public DTOs.
 */

export const ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN = 'ALLOW_PUBLIC_GIT_REPO' as const;

const endpointClassSchema = z.enum(['public-cloud', 'private-lan', 'loopback']);

export const cloudSyncGitAuthModeSchema = z.enum(['github-oauth', 'github-pat', 'generic-https']);
export type CloudSyncGitAuthMode = z.infer<typeof cloudSyncGitAuthModeSchema>;

export const cloudSyncGitRepoVisibilitySchema = z.enum(['private', 'public', 'unknown']);
export type CloudSyncGitRepoVisibility = z.infer<typeof cloudSyncGitRepoVisibilitySchema>;

export const cloudSyncGitOAuthPollStatusSchema = z.enum([
  'pending',
  'slow-down',
  'authorized',
  'expired',
  'denied',
  'cancelled',
]);
export type CloudSyncGitOAuthPollStatus = z.infer<typeof cloudSyncGitOAuthPollStatusSchema>;

const GIT_SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const GIT_REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const GIT_INVALID_REF_CHARS_RE = /[\s~^:?*[\\]/;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isSafeGitBranchName(raw: string): boolean {
  if (!raw || raw.length > 128) return false;
  if (hasAsciiControlChar(raw) || GIT_INVALID_REF_CHARS_RE.test(raw)) return false;
  if (raw.startsWith('/') || raw.endsWith('/') || raw.startsWith('.') || raw.endsWith('.')) {
    return false;
  }
  if (raw.includes('//') || raw.includes('..') || raw.includes('@{') || raw.endsWith('.lock')) {
    return false;
  }
  return !raw.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'));
}

export function isSafeBookGitBranchName(raw: string): boolean {
  if (!isSafeGitBranchName(raw)) return false;
  const lower = raw.toLowerCase();
  return lower !== 'config/global' && lower !== 'refs/heads/config/global';
}

export const cloudSyncGitRepoNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(GIT_REPO_NAME_RE)
  .refine((v) => !v.includes('..') && !v.endsWith('.'));

export const cloudSyncGitBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(isSafeGitBranchName);

export const cloudSyncBookBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(isSafeBookGitBranchName);

export const cloudSyncGitPublicConfigSchema = z
  .object({
    authMode: cloudSyncGitAuthModeSchema,
    repoUrl: z.string().max(1024),
    username: z.string().max(256),
    oauthClientId: z.string().max(256).optional(),
    accountLogin: z.string().max(128).optional(),
    allowInsecureHttp: z.boolean(),
    allowPublicRepo: z.boolean(),
    hasStoredToken: z.boolean(),
    tokenHint: z.string().max(64).optional(),
    endpointClass: endpointClassSchema,
  })
  .strict();
export type CloudSyncGitPublicConfig = z.infer<typeof cloudSyncGitPublicConfigSchema>;

export const cloudSyncGitConfigInputSchema = z
  .object({
    authMode: cloudSyncGitAuthModeSchema,
    repoUrl: z.string().trim().max(1024),
    username: z.string().trim().max(256).optional(),
    oauthClientId: z.string().trim().max(256).optional(),
    accountLogin: z.string().trim().max(128).optional(),
    allowInsecureHttp: z.boolean(),
    allowPublicRepo: z.boolean().optional(),
    publicRepoConfirmToken: z.literal(ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN).optional(),
  })
  .strict();
export type CloudSyncGitConfigInput = z.infer<typeof cloudSyncGitConfigInputSchema>;

export const cloudSyncGitAuthInputSchema = z
  .object({
    username: z.string().max(256).optional(),
    token: z.string().max(1024).optional(),
    clearStored: z.boolean().optional(),
  })
  .strict();
export type CloudSyncGitAuthInput = z.infer<typeof cloudSyncGitAuthInputSchema>;

const gitOAuthSessionIdSchema = z.string().trim().min(1).max(128).regex(GIT_SAFE_SESSION_ID_RE);

export const cloudSyncGitOAuthStartCommandSchema = z
  .object({
    action: z.literal('git-oauth-start'),
    clientId: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type CloudSyncGitOAuthStartCommand = z.infer<typeof cloudSyncGitOAuthStartCommandSchema>;

export const cloudSyncGitOAuthPollCommandSchema = z
  .object({
    action: z.literal('git-oauth-poll'),
    sessionId: gitOAuthSessionIdSchema,
  })
  .strict();
export type CloudSyncGitOAuthPollCommand = z.infer<typeof cloudSyncGitOAuthPollCommandSchema>;

export const cloudSyncGitOAuthCancelCommandSchema = z
  .object({
    action: z.literal('git-oauth-cancel'),
    sessionId: gitOAuthSessionIdSchema,
  })
  .strict();
export type CloudSyncGitOAuthCancelCommand = z.infer<typeof cloudSyncGitOAuthCancelCommandSchema>;

export const cloudSyncGitVerifyRepoCommandSchema = z
  .object({
    action: z.literal('git-verify-repo'),
    repoUrl: z.string().trim().max(1024).optional(),
    authMode: cloudSyncGitAuthModeSchema.optional(),
    gitAuthInput: cloudSyncGitAuthInputSchema.optional(),
  })
  .strict();
export type CloudSyncGitVerifyRepoCommand = z.infer<typeof cloudSyncGitVerifyRepoCommandSchema>;

export const cloudSyncGitCreatePrivateRepoCommandSchema = z
  .object({
    action: z.literal('git-create-private-repo'),
    repoName: cloudSyncGitRepoNameSchema,
    description: z.string().trim().max(350).optional(),
    gitAuthInput: cloudSyncGitAuthInputSchema.optional(),
  })
  .strict();
export type CloudSyncGitCreatePrivateRepoCommand = z.infer<
  typeof cloudSyncGitCreatePrivateRepoCommandSchema
>;

export interface CloudSyncGitOAuthStartResult {
  readonly sessionId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: string;
  readonly intervalSec: number;
}

export interface CloudSyncGitOAuthPollResult<TSettings = unknown> {
  readonly status: CloudSyncGitOAuthPollStatus;
  readonly intervalSec: number;
  readonly accountLogin?: string;
  readonly settings?: TSettings;
}

export interface CloudSyncGitOAuthCancelResult {
  readonly cancelled: boolean;
}

export interface CloudSyncGitVerifyRepoResult {
  readonly exists: boolean;
  readonly visibility: CloudSyncGitRepoVisibility;
  readonly canPush?: boolean;
  readonly ownerLogin?: string;
  readonly repoFullName?: string;
  readonly defaultBranch?: string;
}

export interface CloudSyncGitCreatePrivateRepoResult<TSettings = unknown> {
  readonly repoUrl: string;
  readonly fullName: string;
  readonly isPrivate: true;
  readonly settings?: TSettings;
}

export const cloudSyncGitCommandSchemas = [
  cloudSyncGitOAuthStartCommandSchema,
  cloudSyncGitOAuthPollCommandSchema,
  cloudSyncGitOAuthCancelCommandSchema,
  cloudSyncGitVerifyRepoCommandSchema,
  cloudSyncGitCreatePrivateRepoCommandSchema,
] as const;

export type CloudSyncGitSettingsCommandResult<TSettings = unknown> =
  | { ok: true; action: 'git-oauth-start'; oauth: CloudSyncGitOAuthStartResult }
  | { ok: true; action: 'git-oauth-poll'; oauth: CloudSyncGitOAuthPollResult<TSettings> }
  | { ok: true; action: 'git-oauth-cancel'; oauth: CloudSyncGitOAuthCancelResult }
  | { ok: true; action: 'git-verify-repo'; repo: CloudSyncGitVerifyRepoResult }
  | {
      ok: true;
      action: 'git-create-private-repo';
      repo: CloudSyncGitCreatePrivateRepoResult<TSettings>;
    };

export const cloudSyncGitSaveOverrideFields = {
  git: cloudSyncGitConfigInputSchema.optional(),
  gitAuthInput: cloudSyncGitAuthInputSchema.optional(),
  allowPublicRepo: z.boolean().optional(),
  publicRepoConfirmToken: z.literal(ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN).optional(),
} as const;
