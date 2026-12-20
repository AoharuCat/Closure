import { z } from 'zod';
import { modelProtocolSchema, thinkingKindSchema, type ThinkingKind } from './model';
import {
  THINKING_PROFILES,
  type ThinkingExternalForm,
  type ThinkingRoundTrip,
} from '../model-thinking-profiles';

/** Hard token ceiling for a single explicit model capability micro-probe run. */
export const MODEL_CAPABILITY_PROBE_MAX_TOKENS = 512 as const;

export const MODEL_CAPABILITY_PROBE_SCHEMA_VERSION = 1 as const;

export const modelCapabilityProbeOutcomeSchema = z.enum([
  'supported',
  'unsupported',
  'inconclusive',
  'skipped',
]);
export type ModelCapabilityProbeOutcome = z.infer<typeof modelCapabilityProbeOutcomeSchema>;

export const modelCapabilityProbeExternalFormSchema = z.enum([
  'reasoning-field',
  'thinking-blocks',
  'none',
  'unknown',
]);

export const modelCapabilityProbeProfileSchema = z.object({
  profileKey: z.string().min(1).max(320),
  keyId: z.string().min(1).max(160),
  modelId: z.string().min(1).max(200),
  protocol: modelProtocolSchema,
  baseUrlHost: z.string().min(1).max(200).optional(),
  thinkingKind: thinkingKindSchema.optional(),
  staticOffLegal: z.boolean().nullable(),
  staticExternalForm: modelCapabilityProbeExternalFormSchema.optional(),
  probedAt: z.string().min(1),
  jsonOutput: modelCapabilityProbeOutcomeSchema,
  thinkingOff: modelCapabilityProbeOutcomeSchema,
  observedReasoningOnOffProbe: z.boolean().optional(),
  requestedTokenBudget: z.number().int().positive().max(MODEL_CAPABILITY_PROBE_MAX_TOKENS),
  reportedTotalTokens: z.number().int().nonnegative().optional(),
  diagnostics: z.array(z.string().max(500)).max(8),
});
export type ModelCapabilityProbeProfile = z.infer<typeof modelCapabilityProbeProfileSchema>;

export const modelCapabilityProbeStoreSchema = z.object({
  schemaVersion: z.literal(MODEL_CAPABILITY_PROBE_SCHEMA_VERSION),
  updatedAt: z.string().min(1),
  profiles: z.record(z.string(), modelCapabilityProbeProfileSchema),
});
export type ModelCapabilityProbeStore = z.infer<typeof modelCapabilityProbeStoreSchema>;

export interface StaticThinkingBaseline {
  readonly thinkingKind?: ThinkingKind;
  readonly known: boolean;
  readonly offLegal: boolean | null;
  readonly externalForm: ThinkingExternalForm;
  readonly dropTemperature: boolean;
  readonly reasoningRoundTrip: ThinkingRoundTrip;
}

/** Extract sanitized `host[:port]` from an endpoint URL without userinfo, query, or path. */
export function sanitizeModelProbeBaseUrlHost(baseUrl?: string | null): string | undefined {
  if (typeof baseUrl !== 'string') return undefined;
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.host ? parsed.host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Deterministic cache key for a probed `(protocol, keyId, modelId, sanitizedHost)` tuple. */
export function buildModelProbeProfileKey(input: {
  readonly protocol: string;
  readonly keyId: string;
  readonly modelId: string;
  readonly baseUrl?: string | null;
}): string {
  const protocol = input.protocol.trim().toLowerCase();
  const keyId = input.keyId.trim();
  const modelId = input.modelId.trim();
  const host = sanitizeModelProbeBaseUrlHost(input.baseUrl);
  return host ? `${protocol}::${keyId}::${modelId}::${host}` : `${protocol}::${keyId}::${modelId}`;
}

/** Read-only static thinking capability baseline from `THINKING_PROFILES`. */
export function resolveStaticThinkingBaseline(thinkingKind?: ThinkingKind): StaticThinkingBaseline {
  if (!thinkingKind) {
    return {
      known: false,
      offLegal: null,
      externalForm: 'unknown',
      dropTemperature: false,
      reasoningRoundTrip: 'none',
    };
  }
  const profile = THINKING_PROFILES[thinkingKind];
  if (!profile) {
    return {
      thinkingKind,
      known: false,
      offLegal: null,
      externalForm: 'unknown',
      dropTemperature: false,
      reasoningRoundTrip: 'none',
    };
  }
  return {
    thinkingKind,
    known: true,
    offLegal: profile.offLegal,
    externalForm: profile.externalForm,
    dropTemperature: profile.dropTemperature,
    reasoningRoundTrip: profile.reasoningRoundTrip,
  };
}
