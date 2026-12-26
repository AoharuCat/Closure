import { z } from 'zod';
import {
  tavernAssetSummarySchema,
  tavernDetectedExtensionSchema,
  tavernNovelizationModeSchema,
  tavernNovelizePromptPreviewResultSchema,
  tavernOverlapAssessmentSchema,
  tavernPresetAssetSchema,
  tavernPresetPromptEntrySchema,
  tavernProjectBindingSchema,
  tavernPromptOrderGroupSchema,
  tavernRegexScriptSchema,
  tavernRegexSetAssetSchema,
  tavernRoleArchetypeSchema,
  tavernRoleRoutingMatrixSchema,
  tavernSamplingParamsSchema,
  tavernSceneKeySchema,
  tavernScriptAssetSchema,
  tavernScriptButtonItemSchema,
} from './tavernCompatCore';
import {
  tavernDryRunPresetResultSchema,
  tavernMatrixProgressEventSchema,
  tavernSmartRecommendationItemSchema,
} from './tavernSmartAdaptTypes';

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-char hex sha256');
const nonEmptyIdSchema = z.string().trim().min(1);
const isoTimestampSchema = z.string().min(1);

// 6. Security, Disclaimers, Domain Allowlist & Diagnostics DTOs
export const tavernDisclaimerReceiptSchema = z.strictObject({
  scope: z.enum(['module_unlock', 'script_import']),
  targetId: nonEmptyIdSchema,
  sha256: sha256Schema.optional(),
  disclaimerVersion: nonEmptyIdSchema,
  acceptedAt: isoTimestampSchema,
});
export type TavernDisclaimerReceipt = z.infer<typeof tavernDisclaimerReceiptSchema>;

export const tavernAllowlistDecisionSchema = z.enum([
  'allow_once',
  'allow_permanent',
  'deny_permanent',
]);
export type TavernAllowlistDecision = z.infer<typeof tavernAllowlistDecisionSchema>;

export const tavernDomainAllowlistEntrySchema = z.strictObject({
  id: nonEmptyIdSchema,
  /** Specific projectId or '*' for global allowlist rule. */
  projectId: nonEmptyIdSchema,
  scriptId: nonEmptyIdSchema,
  hostname: nonEmptyIdSchema,
  decision: tavernAllowlistDecisionSchema,
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema.optional(),
});
export type TavernDomainAllowlistEntry = z.infer<typeof tavernDomainAllowlistEntrySchema>;

export const tavernDiagnosticEntrySchema = z.strictObject({
  id: nonEmptyIdSchema,
  timestamp: isoTimestampSchema,
  projectId: nonEmptyIdSchema.optional(),
  scene: tavernSceneKeySchema.optional(),
  role: tavernRoleArchetypeSchema.optional(),
  level: z.enum(['info', 'warn', 'error']),
  stage: z.enum([
    'l1_compile',
    'l2_shim',
    'l3_sandbox',
    'matrix_compile',
    'refusal_escalation',
    'allowlist',
    'protocol_adapter',
  ]),
  message: z.string().min(1),
  l1ActivePromptCount: z.number().int().nonnegative().optional(),
  l2DurationMs: z.number().nonnegative().optional(),
  l3DurationMs: z.number().nonnegative().optional(),
  replacedSlots: z.array(z.string()).optional(),
  relaxedAuditDimensions: z.array(z.string()).optional(),
  strippedParams: z.array(z.string()).optional(),
  escalated: z.boolean().optional(),
  blockedHostname: z.string().optional(),
});
export type TavernDiagnosticEntry = z.infer<typeof tavernDiagnosticEntrySchema>;

export const tavernActiveScriptButtonsSchema = z.strictObject({
  scriptId: nonEmptyIdSchema,
  scriptName: nonEmptyIdSchema,
  buttons: z.array(tavernScriptButtonItemSchema),
});
export type TavernActiveScriptButtons = z.infer<typeof tavernActiveScriptButtonsSchema>;

// 7. Eight IPC Channel Request / Result / Push Event DTOs
export const tavernQueryRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('overview'),
    projectPath: z.string().optional(),
    scope: z.enum(['global', 'project']).optional(),
  }),
  z.strictObject({ kind: z.literal('preset_detail'), presetId: nonEmptyIdSchema }),
  z.strictObject({ kind: z.literal('script_detail'), scriptId: nonEmptyIdSchema }),
  z.strictObject({ kind: z.literal('regex_detail'), regexSetId: nonEmptyIdSchema }),
  z.strictObject({ kind: z.literal('global_binding') }),
  z.strictObject({ kind: z.literal('project_binding'), projectPath: nonEmptyIdSchema }),
  z.strictObject({
    kind: z.literal('routing_matrix'),
    projectPath: nonEmptyIdSchema.optional(),
    presetId: nonEmptyIdSchema,
  }),
  z.strictObject({
    kind: z.literal('diagnostics'),
    projectPath: z.string().optional(),
    limit: z.number().int().positive().max(500).optional(),
  }),
  z.strictObject({ kind: z.literal('allowlist'), projectPath: z.string().optional() }),
  z.strictObject({ kind: z.literal('disclaimers') }),
  z.strictObject({ kind: z.literal('script_buttons'), projectPath: nonEmptyIdSchema }),
  z.strictObject({
    kind: z.literal('dry_run_preset'),
    projectPath: z.string().optional(),
    projectId: z.string().optional(),
    presetId: nonEmptyIdSchema,
    track: z.enum(['all_ages', 'r18']).optional(),
    characterId: z.number().int().optional(),
  }),
]);
export type TavernQueryRequest = z.infer<typeof tavernQueryRequestSchema>;

export const tavernQueryResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('overview'),
    moduleUnlocked: z.boolean(),
    presets: z.array(tavernAssetSummarySchema),
    scripts: z.array(tavernAssetSummarySchema),
    regexSets: z.array(tavernAssetSummarySchema),
    binding: tavernProjectBindingSchema.nullable(),
    globalBinding: tavernProjectBindingSchema.optional(),
    hasProjectOverride: z.boolean().optional(),
    decisionModelAvailable: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('preset_detail'), preset: tavernPresetAssetSchema.nullable() }),
  z.strictObject({ kind: z.literal('script_detail'), script: tavernScriptAssetSchema.nullable() }),
  z.strictObject({
    kind: z.literal('regex_detail'),
    regexSet: tavernRegexSetAssetSchema.nullable(),
  }),
  z.strictObject({ kind: z.literal('global_binding'), binding: tavernProjectBindingSchema }),
  z.strictObject({ kind: z.literal('project_binding'), binding: tavernProjectBindingSchema }),
  z.strictObject({
    kind: z.literal('routing_matrix'),
    matrix: tavernRoleRoutingMatrixSchema.nullable(),
  }),
  z.strictObject({ kind: z.literal('diagnostics'), entries: z.array(tavernDiagnosticEntrySchema) }),
  z.strictObject({
    kind: z.literal('allowlist'),
    entries: z.array(tavernDomainAllowlistEntrySchema),
  }),
  z.strictObject({
    kind: z.literal('disclaimers'),
    receipts: z.array(tavernDisclaimerReceiptSchema),
  }),
  z.strictObject({
    kind: z.literal('script_buttons'),
    groups: z.array(tavernActiveScriptButtonsSchema),
  }),
  z.strictObject({ kind: z.literal('dry_run_preset'), dryRun: tavernDryRunPresetResultSchema }),
]);
export type TavernQueryResult = z.infer<typeof tavernQueryResultSchema>;

export const TAVERN_RAW_JSON_MAX_CHARS = 16 * 1024 * 1024;
const rawJsonSchema = z.string().min(2).max(TAVERN_RAW_JSON_MAX_CHARS);

export const tavernMutateAssetRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('accept_disclaimer'),
    scope: z.enum(['module_unlock', 'script_import']),
    targetId: nonEmptyIdSchema,
    sha256: sha256Schema.optional(),
    disclaimerVersion: nonEmptyIdSchema,
  }),
  z.strictObject({
    action: z.literal('import_preset'),
    rawJson: rawJsonSchema,
    originalFilename: nonEmptyIdSchema,
    name: nonEmptyIdSchema.optional(),
    scriptDisclaimerAccepted: z.boolean().optional(),
    disclaimerVersion: nonEmptyIdSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('update_preset'),
    presetId: nonEmptyIdSchema,
    name: nonEmptyIdSchema.optional(),
    prompts: z.array(tavernPresetPromptEntrySchema).optional(),
    prompt_order: z.array(tavernPromptOrderGroupSchema).optional(),
    sampling: tavernSamplingParamsSchema.optional(),
  }),
  z.strictObject({ action: z.literal('delete_preset'), presetId: nonEmptyIdSchema }),
  z.strictObject({ action: z.literal('export_preset'), presetId: nonEmptyIdSchema }),
  z.strictObject({
    action: z.literal('import_script'),
    rawJson: rawJsonSchema,
    originalFilename: nonEmptyIdSchema,
    disclaimerAccepted: z.boolean(),
    disclaimerVersion: nonEmptyIdSchema,
  }),
  z.strictObject({ action: z.literal('delete_script'), scriptId: nonEmptyIdSchema }),
  z.strictObject({
    action: z.literal('import_regex'),
    rawJson: rawJsonSchema,
    originalFilename: nonEmptyIdSchema,
    name: nonEmptyIdSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('update_regex'),
    regexSetId: nonEmptyIdSchema,
    name: nonEmptyIdSchema.optional(),
    scripts: z.array(tavernRegexScriptSchema),
  }),
  z.strictObject({ action: z.literal('delete_regex'), regexSetId: nonEmptyIdSchema }),
  z.strictObject({
    action: z.literal('preview_novelize_prompt'),
    projectPath: nonEmptyIdSchema,
    presetId: nonEmptyIdSchema,
    promptId: nonEmptyIdSchema,
    mode: tavernNovelizationModeSchema,
    preferLocalOnly: z.boolean().optional(),
    maxAttempts: z.number().int().min(1).max(6).optional(),
    previousJudgeIssues: z.array(nonEmptyIdSchema).max(16).optional(),
  }),
  z.strictObject({
    action: z.literal('apply_smart_recommendations'),
    projectPath: nonEmptyIdSchema,
    track: z.enum(['all_ages', 'r18']).optional(),
    presetId: nonEmptyIdSchema.optional(),
    recommendations: z.array(tavernSmartRecommendationItemSchema).max(500),
  }),
  z.strictObject({
    action: z.literal('cancel_smart_compile'),
    presetId: nonEmptyIdSchema.optional(),
    presetSha256: sha256Schema.optional(),
  }),
]);
export type TavernMutateAssetRequest = z.infer<typeof tavernMutateAssetRequestSchema>;

export const tavernMutateAssetResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    preset: tavernPresetAssetSchema.optional(),
    script: tavernScriptAssetSchema.optional(),
    regexSet: tavernRegexSetAssetSchema.optional(),
    receipt: tavernDisclaimerReceiptSchema.optional(),
    exportedJson: z.string().optional(),
    deletedId: nonEmptyIdSchema.optional(),
    overlapAssessment: tavernOverlapAssessmentSchema.optional(),
    embeddedScriptAssessments: z.array(tavernOverlapAssessmentSchema).optional(),
    detectedExtensions: z.array(tavernDetectedExtensionSchema).optional(),
    novelizePreview: tavernNovelizePromptPreviewResultSchema.optional(),
    appliedCount: z.number().int().nonnegative().optional(),
    binding: tavernProjectBindingSchema.optional(),
    cancelledCount: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'DISCLAIMER_REQUIRED',
      'SHOWCASE_SANDBOX_FORBIDDEN',
      'INVALID_JSON',
      'SCHEMA_VALIDATION_FAILED',
      'SECURITY_BLOCKED',
      'NOT_FOUND',
      'IO_ERROR',
    ]),
    error: z.string().min(1),
    overlapAssessment: tavernOverlapAssessmentSchema.optional(),
    detectedExtensions: z.array(tavernDetectedExtensionSchema).optional(),
  }),
]);
export type TavernMutateAssetResult = z.infer<typeof tavernMutateAssetResultSchema>;

export const tavernSaveBindingRequestSchema = z
  .strictObject({
    scope: z.enum(['global', 'project']).optional(),
    projectPath: nonEmptyIdSchema.optional(),
    binding: tavernProjectBindingSchema.optional(),
    resetToGlobal: z.boolean().optional(),
  })
  .refine(
    (req) => {
      const scope = req.scope ?? 'project';
      if (scope === 'global') {
        return req.binding !== undefined && req.resetToGlobal !== true;
      }
      if (!req.projectPath) return false;
      return req.resetToGlobal === true || req.binding !== undefined;
    },
    {
      message:
        'Global save requires binding without resetToGlobal; project save requires projectPath and binding or resetToGlobal=true.',
    },
  );
export type TavernSaveBindingRequest = z.infer<typeof tavernSaveBindingRequestSchema>;

export const tavernSaveBindingResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    binding: tavernProjectBindingSchema,
    scope: z.enum(['global', 'project']).optional(),
    hasProjectOverride: z.boolean().optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'SHOWCASE_SANDBOX_FORBIDDEN',
      'DISCLAIMER_REQUIRED',
      'INVALID_BINDING',
      'IO_ERROR',
    ]),
    error: z.string().min(1),
  }),
]);
export type TavernSaveBindingResult = z.infer<typeof tavernSaveBindingResultSchema>;

export const tavernCompileMatrixRequestSchema = z.strictObject({
  projectPath: nonEmptyIdSchema.optional(),
  presetId: nonEmptyIdSchema,
  forceRecompile: z.boolean().optional(),
  preferHeuristicOnly: z.boolean().optional(),
  targetPromptId: nonEmptyIdSchema.optional(),
});
export type TavernCompileMatrixRequest = z.infer<typeof tavernCompileMatrixRequestSchema>;

export const tavernCompileMatrixResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    matrix: tavernRoleRoutingMatrixSchema,
    cached: z.boolean(),
    recompiledCount: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['SHOWCASE_SANDBOX_FORBIDDEN', 'PRESET_NOT_FOUND', 'COMPILE_FAILED']),
    error: z.string().min(1),
    cancelled: z.literal(true).optional(),
  }),
]);
export type TavernCompileMatrixResult = z.infer<typeof tavernCompileMatrixResultSchema>;

export const tavernSandboxPanelBoundsSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});
export type TavernSandboxPanelBounds = z.infer<typeof tavernSandboxPanelBoundsSchema>;

export const tavernSandboxPanelRequestSchema = z.strictObject({
  projectPath: nonEmptyIdSchema,
  scriptId: nonEmptyIdSchema,
  action: z.enum(['open', 'close', 'resize', 'status']),
  bounds: tavernSandboxPanelBoundsSchema.optional(),
});
export type TavernSandboxPanelRequest = z.infer<typeof tavernSandboxPanelRequestSchema>;

export const tavernSandboxPanelResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    open: z.boolean(),
    scriptId: nonEmptyIdSchema,
    isolatedLane: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['SHOWCASE_SANDBOX_FORBIDDEN', 'SCRIPT_NOT_ENABLED', 'SANDBOX_UNAVAILABLE']),
    error: z.string().min(1),
  }),
]);
export type TavernSandboxPanelResult = z.infer<typeof tavernSandboxPanelResultSchema>;

export const tavernTriggerButtonRequestSchema = z.strictObject({
  projectPath: nonEmptyIdSchema,
  scriptId: nonEmptyIdSchema,
  buttonName: nonEmptyIdSchema,
  scene: tavernSceneKeySchema.optional(),
  sessionId: nonEmptyIdSchema.optional(),
});
export type TavernTriggerButtonRequest = z.infer<typeof tavernTriggerButtonRequestSchema>;

export const tavernTriggerButtonResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    triggered: z.boolean(),
    scriptId: nonEmptyIdSchema,
    buttonName: nonEmptyIdSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'SHOWCASE_SANDBOX_FORBIDDEN',
      'SCRIPT_NOT_ENABLED',
      'BUTTON_NOT_FOUND',
      'EXECUTION_FAILED',
    ]),
    error: z.string().min(1),
  }),
]);
export type TavernTriggerButtonResult = z.infer<typeof tavernTriggerButtonResultSchema>;

export const tavernResolveAllowlistRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('resolve_pending'),
    requestId: nonEmptyIdSchema,
    projectPath: nonEmptyIdSchema,
    scriptId: nonEmptyIdSchema,
    hostname: nonEmptyIdSchema,
    decision: tavernAllowlistDecisionSchema,
    scope: z.enum(['project', 'global']).optional(),
  }),
  z.strictObject({
    action: z.literal('revoke'),
    entryId: nonEmptyIdSchema,
    projectPath: z.string().optional(),
  }),
]);
export type TavernResolveAllowlistRequest = z.infer<typeof tavernResolveAllowlistRequestSchema>;

export const tavernResolveAllowlistResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), entries: z.array(tavernDomainAllowlistEntrySchema) }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['SHOWCASE_SANDBOX_FORBIDDEN', 'INVALID_HOSTNAME', 'SSRF_BLOCKED', 'NOT_FOUND']),
    error: z.string().min(1),
  }),
]);
export type TavernResolveAllowlistResult = z.infer<typeof tavernResolveAllowlistResultSchema>;

export const tavernCompatPushEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('matrix_compile_progress'),
    presetId: nonEmptyIdSchema,
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    currentPromptName: z.string().optional(),
    backend: z.enum(['decision_model', 'heuristic_fallback']),
  }),
  z.strictObject({
    type: z.literal('script_buttons_changed'),
    projectId: nonEmptyIdSchema,
    scriptId: nonEmptyIdSchema,
    buttons: z.array(tavernScriptButtonItemSchema),
  }),
  z.strictObject({
    type: z.literal('sandbox_toast'),
    projectId: nonEmptyIdSchema,
    scriptId: nonEmptyIdSchema,
    level: z.enum(['info', 'success', 'warning', 'error']),
    title: z.string().optional(),
    message: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('allowlist_request'),
    requestId: nonEmptyIdSchema,
    projectId: nonEmptyIdSchema,
    scriptId: nonEmptyIdSchema,
    scriptName: nonEmptyIdSchema,
    hostname: nonEmptyIdSchema,
    path: z.string(),
    method: z.string().min(1),
  }),
  z.strictObject({ type: z.literal('diagnostic'), entry: tavernDiagnosticEntrySchema }),
  z.strictObject({
    type: z.literal('sandbox_lane_fault'),
    projectId: nonEmptyIdSchema,
    scriptId: nonEmptyIdSchema,
    isolatedLane: z.boolean(),
    reason: z.string().min(1),
  }),
  tavernMatrixProgressEventSchema,
]);
export type TavernCompatPushEvent = z.infer<typeof tavernCompatPushEventSchema>;
