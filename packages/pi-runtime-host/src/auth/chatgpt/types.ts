import { z } from 'zod';

export const AUTH_ORIGIN = 'https://auth.openai.com';
export const AUTHORIZE_URL = `${AUTH_ORIGIN}/api/accounts/authorize`;
export const TOKEN_URL = `${AUTH_ORIGIN}/api/accounts/oauth/token`;
export const RESOURCE = 'https://api.openai.com/v1';
export const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';
export const credentialSchema = z
  .object({
    type: z.literal('oauth'),
    access: z.string().min(1),
    refresh: z.string().min(1),
    idToken: z.string().min(1),
    expires: z.number().finite().positive(),
    clientId: z.string().min(1),
    scopes: z.array(z.string().min(1)),
  })
  .strict();
export type ChatGPTCredential = z.infer<typeof credentialSchema>;
export const identitySchema = z
  .object({
    issuer: z.literal(AUTH_ORIGIN),
    subject: z.string().min(1),
    email: z.string().max(254).optional(),
  })
  .strict();
export type VerifiedIdentity = z.infer<typeof identitySchema>;
const registrationSchema = z
  .object({
    id: z.uuid(),
    registrationId: z.uuid(),
    clientId: z
      .string()
      .min(1)
      .refine((x) => x !== 'dynamic_agent_client'),
    identity: identitySchema,
    label: z.string().min(1).max(256),
    generation: z.number().int().nonnegative(),
    status: z.enum(['connected', 'disconnected', 'reauth-required']),
    plan: z.enum(['authorized', 'not-authorized']),
    remoteRevocation: z.enum(['not-requested', 'confirmed', 'unknown']),
    refreshPending: z.boolean(),
    credential: credentialSchema.optional(),
  })
  .strict();
export type ChatGPTRegistration = z.infer<typeof registrationSchema>;
export const documentSchema = z
  .object({
    version: z.literal(1),
    hostId: z.uuid(),
    revision: z.number().int().nonnegative(),
    planNoticeAcknowledged: z.boolean(),
    selectionGeneration: z.number().int().nonnegative(),
    selectedId: z.uuid().optional(),
    registrations: z.array(registrationSchema).max(100),
    pending: z
      .array(z.object({ attemptId: z.uuid(), clientId: z.string().min(1) }).strict())
      .max(100),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const ids = new Set<string>(),
      bindings = new Set<string>();
    for (const row of doc.registrations) {
      const binding = JSON.stringify([row.identity.issuer, row.identity.subject, row.clientId]);
      if (
        ids.has(row.id) ||
        bindings.has(binding) ||
        (row.credential && row.credential.clientId !== row.clientId)
      )
        ctx.addIssue({ code: 'custom', message: 'invalid registration binding' });
      ids.add(row.id);
      bindings.add(binding);
    }
    if (doc.selectedId && !ids.has(doc.selectedId))
      ctx.addIssue({ code: 'custom', message: 'missing selection' });
  });
export type ChatGPTDocument = z.infer<typeof documentSchema>;

/** Root supplies a verified app/profile single-instance owner and platform private-directory guard. */
export interface ChatGPTStoreOwnership {
  assertExclusive(): void;
  assertPrivateDirectory(directory: string): Promise<void>;
}
export interface ChatGPTSecretCodec {
  available(): boolean;
  encrypt(plaintext: string): Buffer;
  decrypt(ciphertext: Buffer): string;
}
