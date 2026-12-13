import { z } from 'zod';

export const GOOGLE_PROTOCOLS = ['google-generative-ai', 'google-vertex', 'google-studio'] as const;
export function isGoogleProtocol(protocol: string): protocol is (typeof GOOGLE_PROTOCOLS)[number] {
  return (GOOGLE_PROTOCOLS as readonly string[]).includes(protocol);
}

export const GOOGLE_SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
] as const;
/** generateContent vocabulary. OFF omits scoring; BLOCK_NONE retains scoring without blocking. */
export const googleSafetyThresholdSchema = z.enum([
  'OFF',
  'BLOCK_NONE',
  'BLOCK_ONLY_HIGH',
  'BLOCK_MEDIUM_AND_ABOVE',
  'BLOCK_LOW_AND_ABOVE',
]);
export const googleSafetyProfileSchema = z
  .object({
    HARM_CATEGORY_HARASSMENT: googleSafetyThresholdSchema,
    HARM_CATEGORY_HATE_SPEECH: googleSafetyThresholdSchema,
    HARM_CATEGORY_SEXUALLY_EXPLICIT: googleSafetyThresholdSchema,
    HARM_CATEGORY_DANGEROUS_CONTENT: googleSafetyThresholdSchema,
  })
  .strict();

const identity = z.string().trim().min(1).max(256);
const project = z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/);
const location = z.string().regex(/^(global|[a-z]+-[a-z]+[0-9]+)$/);
/** Explicit user selection, not evidence of the ADC principal or billing identity. */
export const googleCredentialSelectionSchema = z.object({ identity, project, location }).strict();
export type GoogleCredentialSelection = z.infer<typeof googleCredentialSelectionSchema>;
export const googleCredentialRefSchema = z.string().regex(/^google-selected:[a-f0-9-]{36}$/);
export const STUDIO_COMMUNITY_COMMIT = 'dbb706215a3afd2f0ea3c96482d4233856466caa' as const;
/** Evidence describes an explicitly qualified external deployment, never proof of webpage entitlement. */
export const studioNativeQualificationSchema = z
  .object({
    implementation: z.literal('CLIProxyAPI-aistudio'),
    commit: z.literal(STUDIO_COMMUNITY_COMMIT),
    endpoint: z.string().url(),
    identity,
    evidenceId: z.string().trim().min(1),
    verifiedAt: z.string().datetime(),
    nativeTools: z.literal(true),
    thoughtSignatures: z.literal(true),
    finalUsage: z.literal(true),
    finishReasons: z.literal(true),
    safetyTransmission: z.literal(true),
    fullCompressedHistory: z.literal(true),
    statelessNewSession: z.literal(true),
    cancel: z.literal(true),
    noAutomaticRetry: z.literal(true),
    noAccountOrBillingSwitch: z.literal(true),
    outputLimit: z.literal(true),
    jsonResponse: z.literal(true),
  })
  .strict();

const common = { identity, safety: googleSafetyProfileSchema.optional() };
export const googleConnectionSchema = z.discriminatedUnion('channel', [
  z.object({ ...common, channel: z.literal('gemini-developer') }).strict(),
  z
    .object({
      ...common,
      channel: z.literal('vertex'),
      project,
      location,
      credentialRef: googleCredentialRefSchema,
    })
    .strict(),
  z
    .object({
      ...common,
      channel: z.literal('studio-web'),
      qualification: studioNativeQualificationSchema.optional(),
    })
    .strict(),
]);
export type GoogleConnection = z.infer<typeof googleConnectionSchema>;
export type GoogleSafetyProfile = z.infer<typeof googleSafetyProfileSchema>;

export const googleCredentialViewSchema = googleCredentialSelectionSchema
  .extend({
    credentialRef: googleCredentialRefSchema,
    sourceType: z.literal('authorized_user'),
    principal: z.literal('unknown'),
    quotaProject: z.literal('unknown'),
    billingProject: z.literal('unknown'),
  })
  .strict();
export type GoogleCredentialView = z.infer<typeof googleCredentialViewSchema>;
/** Separate additive preload face: the file picker and secret import both execute in main. */
export interface GoogleDesktopApi {
  selectGoogleCredential(
    selection: GoogleCredentialSelection,
  ): Promise<GoogleCredentialView | null>;
}

/** No totals: these channels may share credits, and no account/entitlement query has been made. */
export function googleEntitlementStatus(channel: 'antigravity' | GoogleConnection['channel']) {
  return {
    channel,
    source:
      channel === 'gemini-developer'
        ? 'Developer API billing (API key)'
        : channel === 'vertex'
          ? 'Selected Cloud project billing'
          : channel === 'studio-web'
            ? 'External Studio webpage deployment (unverified allowance)'
            : 'Antigravity selected subscription / optional AI credits',
    tier: 'unknown',
    balance: 'unknown',
    expiresAt: 'unknown',
    scope: 'unknown',
    cloudCreditEligibility: 'unknown',
    selfPaidBalance: 'unknown',
  } as const;
}
