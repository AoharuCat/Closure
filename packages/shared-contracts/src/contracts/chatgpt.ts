import { z } from 'zod';

export const chatGPTErrorSchema = z.enum([
  'integration-unavailable',
  'secure-storage-unavailable',
  'storage-failed',
  'store-busy',
  'invalid-input',
  'not-found',
  'login-busy',
  'cancelled',
  'timeout',
  'invalid-callback',
  'invalid-identity',
  'identity-mismatch',
  'reauth-required',
  'plan-not-authorized',
  'not-eligible',
  'usage-limit',
  'temporarily-unavailable',
  'unsupported-capability',
  'network',
  'invalid-response',
  'stale-request',
  'operation-failed',
]);
export type ChatGPTError = z.infer<typeof chatGPTErrorSchema>;
export const chatGPTConnectionIdSchema = z.uuid();
export const chatGPTAuthRefSchema = z.templateLiteral([
  'chatgpt-plan:v1:',
  chatGPTConnectionIdSchema,
]);
export type ChatGPTAuthRef = z.infer<typeof chatGPTAuthRefSchema>;
export const chatGPTConnectionSchema = z
  .object({
    connectionId: chatGPTConnectionIdSchema,
    authRef: chatGPTAuthRefSchema,
    label: z.string().min(1).max(256),
    email: z.string().max(254).optional(),
    identity: z.literal('verified'),
    plan: z.enum(['authorized', 'not-authorized']),
    status: z.enum(['connected', 'reauth-required', 'disconnected']),
    remoteRevocation: z.enum(['not-requested', 'confirmed', 'unknown']),
  })
  .strict()
  .refine((row) => row.authRef === `chatgpt-plan:v1:${row.connectionId}`, 'auth reference binding');
export type ChatGPTConnection = z.infer<typeof chatGPTConnectionSchema>;
export const chatGPTModelSchema = z
  .object({ slug: z.string().min(1).max(256), displayName: z.string().min(1).max(256) })
  .strict();
export type ChatGPTModel = z.infer<typeof chatGPTModelSchema>;
export const chatGPTCatalogSchema = z
  .object({
    status: z.enum(['idle', 'loading', 'ready', 'error']),
    connectionId: chatGPTConnectionIdSchema.optional(),
    models: z.array(chatGPTModelSchema),
    error: chatGPTErrorSchema.optional(),
  })
  .strict();
export type ChatGPTCatalog = z.infer<typeof chatGPTCatalogSchema>;
export const chatGPTBrowserFallbackSchema = z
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
export type ChatGPTBrowserFallback = z.infer<typeof chatGPTBrowserFallbackSchema>;
export const chatGPTLoginAttemptSchema = z
  .object({
    attemptId: z.uuid(),
    status: z.enum(['pending', 'succeeded', 'failed', 'cancelled']),
    error: chatGPTErrorSchema.optional(),
    browserFallback: chatGPTBrowserFallbackSchema.optional(),
  })
  .strict();
export type ChatGPTLoginAttempt = z.infer<typeof chatGPTLoginAttemptSchema>;
export const chatGPTSnapshotSchema = z
  .object({
    connections: z.array(chatGPTConnectionSchema),
    selectedConnectionId: chatGPTConnectionIdSchema.optional(),
    planNoticeRequired: z.boolean(),
    attempt: chatGPTLoginAttemptSchema.optional(),
    catalog: chatGPTCatalogSchema,
  })
  .strict();
export type ChatGPTSnapshot = z.infer<typeof chatGPTSnapshotSchema>;
export const chatGPTRevocationSchema = z
  .object({
    connectionId: chatGPTConnectionIdSchema,
    status: z.enum(['confirmed', 'unknown']),
  })
  .strict();
export type ChatGPTRevocation = z.infer<typeof chatGPTRevocationSchema>;
export const chatGPTActionResultSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      snapshot: chatGPTSnapshotSchema,
      revocation: chatGPTRevocationSchema.optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: chatGPTErrorSchema,
      snapshot: chatGPTSnapshotSchema.optional(),
    })
    .strict(),
]);
export type ChatGPTActionResult = z.infer<typeof chatGPTActionResultSchema>;
export const chatGPTLoginInputSchema = z
  .object({
    connectionId: chatGPTConnectionIdSchema.optional(),
    enablePlan: z.boolean().optional(),
  })
  .strict();
export type ChatGPTLoginInput = z.infer<typeof chatGPTLoginInputSchema>;
export const chatGPTConnectionInputSchema = z
  .object({ connectionId: chatGPTConnectionIdSchema })
  .strict();
export const chatGPTCancelInputSchema = z.object({ attemptId: z.uuid() }).strict();

/** Preload surface only. Credentials and authorization/callback URLs remain in main. */
export interface ChatGPTDesktopApi {
  getChatGPTSnapshot(): Promise<ChatGPTActionResult>;
  startChatGPTLogin(input?: ChatGPTLoginInput): Promise<ChatGPTActionResult>;
  cancelChatGPTLogin(input: { attemptId: string }): Promise<ChatGPTActionResult>;
  selectChatGPTConnection(input: { connectionId: string }): Promise<ChatGPTActionResult>;
  disconnectChatGPTConnection(input: { connectionId: string }): Promise<ChatGPTActionResult>;
  deleteChatGPTConnection(input: { connectionId: string }): Promise<ChatGPTActionResult>;
  refreshChatGPTModels(): Promise<ChatGPTActionResult>;
  openChatGPTUsage(): Promise<ChatGPTActionResult>;
  acknowledgeChatGPTPlanNotice(): Promise<ChatGPTActionResult>;
}

/** Standalone target for Root/1C integration; generic API-key connection schema is unchanged. */
export const chatGPTPlanModelTargetSchema = z
  .object({
    protocol: z.literal('openai-chatgpt'),
    modality: z.literal('text'),
    keyId: z.string().min(1).max(256),
    modelId: z.string().min(1).max(256),
    auth: z.object({ kind: z.literal('chatgpt-plan'), ref: chatGPTAuthRefSchema }).strict(),
  })
  .strict();
export type ChatGPTPlanModelTarget = z.infer<typeof chatGPTPlanModelTargetSchema>;

/** Listing is required for selection, and does not establish a completed inference receipt. */
export function buildChatGPTPlanModelTarget(
  snapshot: ChatGPTSnapshot,
  keyId: string,
  modelId: string,
): ChatGPTPlanModelTarget | undefined {
  const connection = snapshot.connections.find(
    (row) => row.connectionId === snapshot.selectedConnectionId,
  );
  if (
    !connection ||
    connection.status !== 'connected' ||
    connection.plan !== 'authorized' ||
    snapshot.catalog.status !== 'ready' ||
    snapshot.catalog.connectionId !== connection.connectionId ||
    !snapshot.catalog.models.some((row) => row.slug === modelId)
  )
    return undefined;
  const parsed = chatGPTPlanModelTargetSchema.safeParse({
    protocol: 'openai-chatgpt',
    modality: 'text',
    keyId,
    modelId,
    auth: { kind: 'chatgpt-plan', ref: connection.authRef },
  });
  return parsed.success ? parsed.data : undefined;
}
