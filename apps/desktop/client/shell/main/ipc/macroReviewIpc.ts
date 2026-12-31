import path from 'node:path';
import { z } from 'zod';
import {
  foldPathForDenyOrKey,
  macroHighlightCandidateSchema,
  macroReviewScopeLevelSchema,
  ratingScopeTagSchema,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { getAgentSession } from '@closure/desktop-agent';
import type { MacroJudgeModelInvoker, MacroReviewPermissionMode } from '@closure/creative-domains';
import {
  createDomainActionRegistrar,
  type DomainActionContext,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';
import {
  cancelAndDrainMacroReviewJobs,
  cancelMacroReviewById,
  ensureMacroReviewLifecycleHooks,
  listMacroReviewsHost,
  readMacroReviewTelemetryHost,
  runMacroReviewLayer2Host,
  runMacroReviewPulseHost,
  updateMacroReviewDecisionsHost,
  type MacroReviewHostContext,
} from '../runtime/macroReviewHostService';

export const MACRO_REVIEW_IPC_CHANNELS = Object.freeze([
  'world:macro-review-list',
  'world:macro-review-run-pulse',
  'world:macro-review-run-layer2',
  'world:macro-review-cancel',
  'world:macro-review-update-decisions',
  'world:macro-review-read-telemetry',
] as const);

const permissionModeSchema = z.enum(['readonly', 'discussion', 'suggest', 'execution', 'auto']);

const baseTargetSchema = z.object({
  projectPath: z.string().min(1),
  projectId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  permissionMode: permissionModeSchema.optional(),
});

const listSchema = baseTargetSchema.extend({
  scopeLevel: macroReviewScopeLevelSchema.optional(),
});

const runPulseSchema = baseTargetSchema.extend({
  scopeLevel: macroReviewScopeLevelSchema,
  targetId: z.string().min(1).max(160),
  targetTitle: z.string().max(240).optional(),
  volumeIndex: z.number().int().min(1).max(999).optional(),
  milestoneIncluded: z.boolean().optional(),
  chapterIds: z.array(z.string().min(1)).max(200).optional(),
  ratingScope: ratingScopeTagSchema.optional(),
  povKind: z.enum(['author', 'reader', 'character']).optional(),
  horizonMaxOrdinal: z.number().int().nonnegative().optional(),
  modelId: z.string().max(160).optional(),
  contextWindowTokens: z.number().int().positive().max(2_000_000).optional(),
  acpEnabled: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
});

const runLayer2Schema = runPulseSchema.extend({
  explicitTrigger: z.boolean().optional(),
  managedAutoRun: z.boolean().optional(),
  maxTokenBudget: z.number().int().positive().max(5_000_000).optional(),
  maxConcurrency: z.number().int().min(1).max(2).optional(),
  localOnlyPolicy: z.boolean().optional(),
});

const cancelSchema = baseTargetSchema.extend({
  reviewId: z.string().min(1).max(180),
});

const updateDecisionsSchema = baseTargetSchema.extend({
  reviewId: z.string().min(1).max(180),
  authorHighlights: z.array(z.string().max(500)).max(20).optional(),
  approvedMandates: z.array(z.string().max(800)).max(20).optional(),
  mandateStates: z
    .record(z.string(), z.enum(['pending_author_approval', 'approved', 'rejected']))
    .optional(),
  conflictResolutions: z
    .record(z.string(), z.enum(['follow_layer1', 'follow_layer2', 'deferred']))
    .optional(),
  promoteHighlightsToExemplars: z.array(macroHighlightCandidateSchema).max(12).optional(),
  retainHighlightsToHindsight: z.array(macroHighlightCandidateSchema).max(12).optional(),
});

const readTelemetrySchema = baseTargetSchema.extend({
  runId: z.string().min(1).max(160).optional(),
  reviewId: z.string().min(1).max(180).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export interface RegisterMacroReviewIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly lookupAgentSession?: (
    sessionId: string,
  ) => { readonly projectPath?: string; readonly permissionMode?: string } | undefined;
  readonly modelInvokerOverride?: MacroJudgeModelInvoker;
  readonly rescueInvokerOverride?: MacroJudgeModelInvoker;
}

function normalizePathKey(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p.trim()));
}

function parseMode(raw: unknown): MacroReviewPermissionMode | null {
  return raw === 'readonly' ||
    raw === 'discussion' ||
    raw === 'suggest' ||
    raw === 'execution' ||
    raw === 'auto'
    ? raw
    : null;
}

function resolveAuthoritativeMode(
  input: {
    readonly projectPath: string;
    readonly sessionId?: string;
    readonly permissionMode?: MacroReviewPermissionMode;
  },
  kind: 'read' | 'write' | 'billing',
  lookup: NonNullable<RegisterMacroReviewIpcOptions['lookupAgentSession']>,
): MacroReviewPermissionMode {
  // Anti-forgery: never trust renderer-supplied permissionMode on mutating/billing channels.
  if (input.permissionMode !== undefined) {
    throw new Error('macro-review: forged-permission-mode-rejected');
  }
  if (input.sessionId === undefined) {
    return kind === 'read' ? 'execution' : 'execution';
  }
  const session = lookup(input.sessionId.trim());
  if (!session?.projectPath) {
    throw new Error('macro-review: session-not-found');
  }
  if (normalizePathKey(session.projectPath) !== normalizePathKey(input.projectPath)) {
    throw new Error('macro-review: session-project-mismatch');
  }
  const mode = parseMode(session.permissionMode);
  if (!mode) {
    throw new Error('macro-review: invalid-session-permission-mode');
  }
  return mode;
}

function buildHostContext(
  ctx: DomainActionContext,
  input: {
    readonly projectPath: string;
    readonly sessionId?: string;
    readonly permissionMode?: MacroReviewPermissionMode;
  },
  kind: 'read' | 'write' | 'billing',
  options: RegisterMacroReviewIpcOptions,
): MacroReviewHostContext {
  const mode = resolveAuthoritativeMode(input, kind, options.lookupAgentSession ?? getAgentSession);
  const track: EffectiveRatingTrack = ctx.ratingTrack?.track ?? 'all_ages';
  return {
    effectiveRatingTrack: track,
    allowAdult: ctx.allowAdult && !ctx.isShowcaseSandbox,
    permissionMode: ctx.isShowcaseSandbox ? 'readonly' : mode,
    ...(options.modelInvokerOverride ? { modelInvokerOverride: options.modelInvokerOverride } : {}),
    ...(options.rescueInvokerOverride
      ? { rescueInvokerOverride: options.rescueInvokerOverride }
      : {}),
  };
}

/** Registers the 6 `world:macro-review-*` domain actions via `createDomainActionRegistrar` + `defineDomainAction`. */
export function registerMacroReviewIpc(options: RegisterMacroReviewIpcOptions = {}): () => void {
  const detachRestore = ensureMacroReviewLifecycleHooks();
  const detachLifecycle = registerProjectLifecycleTeardownHook((projectPath) =>
    cancelAndDrainMacroReviewJobs(projectPath, 1_500),
  );
  const reg = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  const targetFromFirst = (raw: { projectPath: string; projectId?: string }) => ({
    projectPath: raw.projectPath,
    projectId: raw.projectId,
  });

  reg.action<[z.infer<typeof listSchema>]>({
    channel: 'world:macro-review-list',
    schema: listSchema,
    sandboxWrite: 'allow',
    pathScope: 'read',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) =>
      listMacroReviewsHost(input, buildHostContext(ctx, input, 'read', options)),
  });

  reg.action<[z.infer<typeof runPulseSchema>]>({
    channel: 'world:macro-review-run-pulse',
    schema: runPulseSchema,
    sandboxWrite: 'allow',
    pathScope: 'read',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) =>
      runMacroReviewPulseHost(input, buildHostContext(ctx, input, 'read', options)),
  });

  reg.action<[z.infer<typeof runLayer2Schema>]>({
    channel: 'world:macro-review-run-layer2',
    schema: runLayer2Schema,
    sandboxWrite: 'billing',
    pathScope: 'write',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) =>
      runMacroReviewLayer2Host(input, buildHostContext(ctx, input, 'billing', options)),
  });

  reg.action<[z.infer<typeof cancelSchema>]>({
    channel: 'world:macro-review-cancel',
    schema: cancelSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) => {
      const hostCtx = buildHostContext(ctx, input, 'write', options);
      if (hostCtx.permissionMode === 'readonly') {
        throw new Error('macro-review: readonly-cancel-denied');
      }
      return {
        cancelled: cancelMacroReviewById(input.projectPath, input.reviewId),
        reviewId: input.reviewId,
      };
    },
  });

  reg.action<[z.infer<typeof updateDecisionsSchema>]>({
    channel: 'world:macro-review-update-decisions',
    schema: updateDecisionsSchema,
    sandboxWrite: 'write',
    pathScope: 'write',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) =>
      updateMacroReviewDecisionsHost(input, buildHostContext(ctx, input, 'write', options)),
  });

  reg.action<[z.infer<typeof readTelemetrySchema>]>({
    channel: 'world:macro-review-read-telemetry',
    schema: readTelemetrySchema,
    sandboxWrite: 'allow',
    pathScope: 'read',
    dualTrack: 'resolve',
    resolveProjectTarget: targetFromFirst,
    handler: async (ctx, input) => {
      const hostCtx = buildHostContext(ctx, input, 'read', options);
      return readMacroReviewTelemetryHost(input, { allowAdult: hostCtx.allowAdult });
    },
  });

  return () => {
    detachLifecycle();
    detachRestore();
    reg.dispose();
  };
}
