import { z } from 'zod';

export const OPENROUTER_DECISIONS_DEFAULT_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
export const OPENROUTER_OAUTH_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_OAUTH_KEYS_URL = 'https://openrouter.ai/api/v1/auth/keys';
export const OPENROUTER_MODELS_API_URL = 'https://openrouter.ai/api/v1/models';
export const MANAGED_OPENROUTER_DECISION_KEY_ID = 'openrouter-decisions-oauth';

export const openRouterAuthStatusSchema = z.enum([
  'disconnected',
  'signing-in',
  'connected',
  'error',
]);
export type OpenRouterAuthStatus = z.infer<typeof openRouterAuthStatusSchema>;

export const openRouterErrorCodeSchema = z.enum([
  'cancelled',
  'timeout',
  'login-busy',
  'pkce-exchange-failed',
  'invalid-callback',
  'storage-unavailable',
  'storage-failed',
  'not-connected',
  'network',
  'invalid-response',
  'invalid-input',
  'operation-failed',
]);
export type OpenRouterErrorCode = z.infer<typeof openRouterErrorCodeSchema>;

export const openRouterDecisionModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  isFree: z.boolean(),
  uncensored: z.boolean(),
  supportsImages: z.boolean(),
  contextLength: z.number().int().positive().optional(),
  promptPricePerMillionUsd: z.number().min(0).finite().optional(),
  completionPricePerMillionUsd: z.number().min(0).finite().optional(),
  requestPriceUsd: z.number().min(0).finite().optional(),
  description: z.string().optional(),
});
export type OpenRouterDecisionModel = z.infer<typeof openRouterDecisionModelSchema>;

export const openRouterBrowserFallbackSchema = z
  .object({
    reasonCode: z.string().min(1).max(128),
    authorizeUrl: z
      .string()
      .url()
      .max(4096)
      .refine((raw) => {
        try {
          const parsed = new URL(raw);
          return (
            parsed.protocol === 'https:' &&
            !parsed.username &&
            !parsed.password &&
            !parsed.searchParams.has('code_verifier') &&
            !parsed.searchParams.has('client_secret') &&
            !parsed.searchParams.has('access_token') &&
            !parsed.searchParams.has('refresh_token')
          );
        } catch {
          return false;
        }
      }, 'safe public https authorize URL required'),
  })
  .strict();
export type OpenRouterBrowserFallback = z.infer<typeof openRouterBrowserFallbackSchema>;

export const openRouterSnapshotSchema = z.object({
  status: openRouterAuthStatusSchema,
  connectedKeyId: z.string().min(1).optional(),
  keyLabel: z.string().min(1).optional(),
  endpoint: z.string().url().default(OPENROUTER_DECISIONS_DEFAULT_ENDPOINT),
  hasStoredKey: z.boolean().default(false),
  attemptId: z.string().min(1).optional(),
  browserFallback: openRouterBrowserFallbackSchema.optional(),
  creditLimitUsd: z.number().min(0).finite().nullable().optional(),
  creditRemainingUsd: z.number().finite().nullable().optional(),
  isFreeTier: z.boolean().optional(),
  models: z.array(openRouterDecisionModelSchema).default([]),
  lastSyncedAt: z.string().datetime({ offset: true }).optional(),
  errorCode: openRouterErrorCodeSchema.optional(),
  error: z.string().optional(),
});
export type OpenRouterSnapshot = z.infer<typeof openRouterSnapshotSchema>;

export const openRouterSignInInputSchema = z.object({
  keyName: z.string().trim().min(1).max(128).optional(),
  creditLimitUsd: z.number().positive().finite().optional(),
  autoSyncConnection: z.boolean().default(true),
});
export type OpenRouterSignInInput = z.infer<typeof openRouterSignInInputSchema>;

export const openRouterSignInResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    snapshot: openRouterSnapshotSchema,
    syncedKeyId: z.string().min(1).optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    errorCode: openRouterErrorCodeSchema.optional(),
    cancelled: z.boolean().optional(),
    snapshot: openRouterSnapshotSchema.optional(),
  }),
]);
export type OpenRouterSignInResult = z.infer<typeof openRouterSignInResultSchema>;

export const openRouterListDecisionModelsResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    models: z.array(openRouterDecisionModelSchema),
    snapshot: openRouterSnapshotSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    errorCode: openRouterErrorCodeSchema.optional(),
  }),
]);
export type OpenRouterListDecisionModelsResult = z.infer<
  typeof openRouterListDecisionModelsResultSchema
>;

export const openRouterSyncInputSchema = z.object({
  keyId: z.string().min(1).optional(),
  keyName: z.string().min(1).optional(),
  endpoint: z.string().url().optional(),
  enabledModelIds: z.array(z.string().min(1)).optional(),
  bindDefaultDecisionModelId: z.string().min(1).optional(),
  bindClassifierModelId: z.string().min(1).optional(),
  bindEvaluatorModelId: z.string().min(1).optional(),
});
export type OpenRouterSyncInput = z.infer<typeof openRouterSyncInputSchema>;

export const openRouterSyncResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    keyId: z.string().min(1),
    enabledModelIds: z.array(z.string().min(1)),
    snapshot: openRouterSnapshotSchema,
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    errorCode: openRouterErrorCodeSchema.optional(),
    snapshot: openRouterSnapshotSchema.optional(),
  }),
]);
export type OpenRouterSyncResult = z.infer<typeof openRouterSyncResultSchema>;

/** Preload surface for OpenRouter OAuth PKCE decision-model management; raw secrets never cross IPC. */
export interface OpenRouterDesktopApi {
  getSnapshot(): Promise<OpenRouterSnapshot>;
  signIn(input?: OpenRouterSignInInput): Promise<OpenRouterSignInResult>;
  cancelSignIn(input?: {
    attemptId?: string;
  }): Promise<{ ok: boolean; snapshot?: OpenRouterSnapshot }>;
  signOut(): Promise<{ ok: boolean; error?: string; snapshot: OpenRouterSnapshot }>;
  listDecisionModels(input?: { refresh?: boolean }): Promise<OpenRouterListDecisionModelsResult>;
  syncConnection(input?: OpenRouterSyncInput): Promise<OpenRouterSyncResult>;
}
