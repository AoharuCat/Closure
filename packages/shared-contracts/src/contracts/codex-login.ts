import { z } from 'zod';

// Settings-only, transient device authorization. No credential or native grant crosses this port.
const providerId = z.string().min(1).max(128);
const operationId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export const codexLoginFailureSchema = z.enum([
  'device-authorization-unavailable',
  'policy-disabled',
  'incompatible-protocol',
  'stale-selection',
  'provider-deleted',
  'cancelled',
  'expired',
  'storage-unavailable',
  'write-unconfirmed',
  'official-login-failed',
  'in-progress',
  'invalid-operation',
  'credential-invalid',
  'source-changed',
]);
export type CodexLoginFailure = z.infer<typeof codexLoginFailureSchema>;

export const codexLoginStartInputSchema = z.object({ providerId, actionId: operationId }).strict();
export type CodexLoginStartInput = z.infer<typeof codexLoginStartInputSchema>;
export const codexLoginOperationInputSchema = z
  .object({ providerId, handle: operationId })
  .strict();
export type CodexLoginOperationInput = z.infer<typeof codexLoginOperationInputSchema>;

export const codexDeviceVerificationUrlSchema = z
  .string()
  .max(256)
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'auth.openai.com' &&
      url.port === '' &&
      url.pathname === '/codex/device' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  }, 'Official Codex device authorization URL required');
const identity = { providerId, handle: operationId };
export const codexLoginViewSchema = z.discriminatedUnion('state', [
  z
    .object({
      ...identity,
      state: z.literal('authorizing'),
      verificationUrl: codexDeviceVerificationUrlSchema,
      userCode: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/),
      expiresAt: z.number().int().positive(),
    })
    .strict(),
  z.object({ ...identity, state: z.literal('finishing') }).strict(),
  z.object({ ...identity, state: z.literal('connected') }).strict(),
  z.object({ ...identity, state: z.literal('cancelled') }).strict(),
  z.object({ ...identity, state: z.literal('expired') }).strict(),
  z.object({ ...identity, state: z.literal('failed'), reason: codexLoginFailureSchema }).strict(),
]);
export type CodexLoginView = z.infer<typeof codexLoginViewSchema>;
