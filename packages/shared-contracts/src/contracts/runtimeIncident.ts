import { z } from 'zod';

/** Hard byte budget for the passive `<session_state>` Incident Inbox note. */
export const RUNTIME_INCIDENT_SUMMARY_MAX_BYTES = 1500 as const;

/** Hard upper bound for system-initiated automatic recovery attempts per failure. */
export const MAX_AUTO_RESUME_ATTEMPTS = 1 as const;

/** Max aggregated incident lines rendered in `<session_state>`. */
export const RUNTIME_INCIDENT_MAX_SUMMARY_ITEMS = 5 as const;

/** Per-item summary character cap inside `<session_state>`. */
export const RUNTIME_INCIDENT_ITEM_MAX_CHARS = 220 as const;

export const runtimeIncidentTierSchema = z.enum(['A', 'B', 'C', 'D']);
export type RuntimeIncidentTier = z.infer<typeof runtimeIncidentTierSchema>;

export const runtimeIncidentSubsystemSchema = z.enum([
  'deep-inquiry',
  'deep-inquiry-branch',
  'chapter-chain',
  'chapter-chain-resume',
  'bg-agent',
  'cocreation',
  'council',
  'methodology',
  'hindsight',
  'atlas',
  'decon',
  'document-parse',
  'vector-index',
  'reranker',
  'web-search',
  'image-studio',
  'storage',
  'backup',
  'git',
  'safe-delete',
  'tavern-sandbox',
  'provider',
  'dialogue',
  'sandbox',
  'tool-gateway',
]);
export type RuntimeIncidentSubsystem = z.infer<typeof runtimeIncidentSubsystemSchema>;

export const runtimeIncidentCategorySchema = z.enum([
  'auth',
  'quota',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'network',
  'provider',
  'timeout',
  'storage',
  'sandbox',
  'task_failed',
  'degraded',
  'conflict',
  'unknown_billing',
  'permission_denied',
]);
export type RuntimeIncidentCategory = z.infer<typeof runtimeIncidentCategorySchema>;

export const runtimeIncidentSeveritySchema = z.enum(['info', 'warning', 'error', 'fatal']);
export type RuntimeIncidentSeverity = z.infer<typeof runtimeIncidentSeveritySchema>;

export const runtimeIncidentStatusSchema = z.enum([
  'pending',
  'retrying',
  'reported',
  'surfaced_locally',
  'dismissed',
]);
export type RuntimeIncidentStatus = z.infer<typeof runtimeIncidentStatusSchema>;

export const runtimeIncidentAutoResumeStateSchema = z.enum([
  'none',
  'retrying',
  'succeeded',
  'exhausted',
  'forbidden',
]);
export type RuntimeIncidentAutoResumeState = z.infer<typeof runtimeIncidentAutoResumeStateSchema>;

export const runtimeIncidentActionKindSchema = z.enum([
  'open_model_settings',
  'open_network_settings',
  'resume_deep_inquiry',
  'resume_chapter_chain',
  'resume_decon',
  'resume_bg_task',
  'retry_manual',
  'dismiss',
]);
export type RuntimeIncidentActionKind = z.infer<typeof runtimeIncidentActionKindSchema>;

export const runtimeIncidentInputSchema = z.object({
  projectPath: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  subsystem: runtimeIncidentSubsystemSchema,
  category: runtimeIncidentCategorySchema,
  tier: runtimeIncidentTierSchema.optional(),
  severity: runtimeIncidentSeveritySchema.optional(),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(1000),
  errorCode: z.string().max(120).optional(),
  errorMessage: z.string().max(1000).optional(),
  runId: z.string().min(1).max(160).optional(),
  taskId: z.string().min(1).max(160).optional(),
  dedupeKey: z.string().min(1).max(240).optional(),
  artifactProgress: z.string().max(240).optional(),
  recoverable: z.boolean().optional(),
  persistedOutput: z.boolean().optional(),
  userCancelled: z.boolean().optional(),
  internalCompactionHandoff: z.boolean().optional(),
  adultRestricted: z.boolean().optional(),
  autoResumeCount: z.number().int().nonnegative().optional(),
  actions: z.array(runtimeIncidentActionKindSchema).max(6).optional(),
  providerId: z.string().max(120).optional(),
  modelId: z.string().max(160).optional(),
  createdAtMs: z.number().int().nonnegative().optional(),
});
export type RuntimeIncidentInput = z.infer<typeof runtimeIncidentInputSchema>;

export const runtimeIncidentRecordSchema = z.object({
  incidentId: z.string().min(1),
  dedupeKey: z.string().min(1),
  projectPath: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  subsystem: runtimeIncidentSubsystemSchema,
  category: runtimeIncidentCategorySchema,
  tier: runtimeIncidentTierSchema,
  severity: runtimeIncidentSeveritySchema,
  status: runtimeIncidentStatusSchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  errorCode: z.string().optional(),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  artifactProgress: z.string().optional(),
  occurrences: z.number().int().positive(),
  firstSeenAtMs: z.number().int().nonnegative(),
  lastSeenAtMs: z.number().int().nonnegative(),
  autoResumeCount: z.number().int().nonnegative(),
  autoResumeState: runtimeIncidentAutoResumeStateSchema,
  adultRestricted: z.boolean(),
  actions: z.array(runtimeIncidentActionKindSchema),
  reportedAtMs: z.number().int().nonnegative().optional(),
  surfacedLocallyAtMs: z.number().int().nonnegative().optional(),
  dismissedAtMs: z.number().int().nonnegative().optional(),
});
export type RuntimeIncidentRecord = z.infer<typeof runtimeIncidentRecordSchema>;

export const runtimeIncidentCardPayloadSchema = z.object({
  incidentId: z.string().min(1),
  projectPath: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  subsystem: runtimeIncidentSubsystemSchema,
  tier: runtimeIncidentTierSchema,
  severity: runtimeIncidentSeveritySchema,
  category: runtimeIncidentCategorySchema,
  titleKey: z.string().min(1).max(160).optional(),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(600),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  errorCode: z.string().optional(),
  occurrences: z.number().int().positive(),
  artifactProgress: z.string().max(240).optional(),
  autoResumeState: runtimeIncidentAutoResumeStateSchema.optional(),
  actions: z.array(runtimeIncidentActionKindSchema).max(6),
  createdAtMs: z.number().int().nonnegative(),
});
export type RuntimeIncidentCardPayload = z.infer<typeof runtimeIncidentCardPayloadSchema>;

export interface RuntimeIncidentSummarySnapshot {
  readonly incidentIds: string[];
  readonly markdown: string;
  readonly byteLength: number;
  readonly totalPendingCount: number;
  readonly omittedCount: number;
}

export interface ProviderCircuitHealthSnapshot {
  readonly open: boolean;
  readonly reason?: RuntimeIncidentCategory;
  readonly consecutiveFailures: number;
  readonly openedAtMs?: number;
  readonly lastFailureAtMs?: number;
  readonly lastSuccessAtMs?: number;
}
