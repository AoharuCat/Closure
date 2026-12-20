import { createHash } from 'node:crypto';
import {
  assignmentFallbackChain,
  assignmentThinkingControl,
  resolveTaskModel,
} from '@closure/desktop-agent';
import {
  taskModelSlotSchema,
  textGenerationRequestSchema,
  isCliProtocol,
  workbenchStateSchema,
  isEnhancedGenerationArmed,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  ALL_CORE_READONLY_TOOL_IDS,
  type ModelRef,
  type PiNativeGenerationControls,
  type PiNativeOperationCapture,
  type PiNativeOperationRoleConfig,
  type PiNativeThinkingLevel,
  type GenerateFallbackEntry,
  type PiNativeToolSpec,
  type PiNativeAuthorOperationInput,
  type PiNativeOperationRef,
  type PiNativeLiveToolOccurrence,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '../../ipc/configIpc';
import { resolveModel, resolveSummaryModel } from '../../ipc/modelGatewayIpc';
import * as localPolicy from '../modelGateway/localOnlyPolicy';
import * as adapters from '../modelGateway/localOnlyAdapters';
import { resolveProjectEffectiveRatingTrack } from '../../ipc/showcaseExecutionPolicy';
import { isPlainObject } from './runBudget';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
} from '../nativeChapterSourceReceipt';
import { apiDefaultsForProtocol } from './apiGenerationDefaults';
import {
  captureNativeEnhancedGeneration,
  isEnhancedGenerationCapturedOrArmed,
  nativeEnhancedCaptureSchema,
  type NativeEnhancedCapture,
} from './nativeEnhancedCapture';
import { parseRunBudgetPlan, type RunBudgetPlan } from './runPlanStore';
import {
  captureNativeModelBilling,
  nativeModelBillingSnapshotSchema,
} from './nativeEnhancedModelBilling';
import type { NativeModelBillingSnapshot } from './nativeModelBudget';
import {
  captureNativeEnhancedProjectFiles,
  parseNativeEnhancedProjectFiles,
  type NativeEnhancedProjectFileInventory,
} from './nativeEnhancedProjectFiles';
import {
  encodeToolSpecBlob,
  isValidBlobSha256,
  resolvePiToolSpecBlob,
  type PiBlobEntry,
  type PiBlobResolveOptions,
} from './piBlobStore';
export const OPERATION_REVISION = 'closure.operation';
export const OPERATION_ORIGIN_REVISION = 'closure.operation-origin';
export const VISION_ROLE_REVISION = 'closure.vision-role';
export const OPERATION_CALL_KEY_REVISION = 'closure.operation-call-key';
export const OPERATION_LINEAGE_REVISION = 'closure.operation-lineage';
export const MAX_OPERATION_ROLES = 64;
/** Bounded read-only tool IDs admitted inside M2 read-only child tool loops (never write/mutation/chain/dispatch tools). */
export const M2_READONLY_TOOL_IDS = Object.freeze([
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'chapter_read',
  'chapter_list',
  'query_story',
  'query_relations',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'query_chapter_summary',
  'query_arc_summary',
  'query_arc',
  'scene_graph_read',
  'outline_read',
  'query_promise',
  'query_cognition_graph',
  'query_world_state',
  'query_world_slice',
  'find_world_refs',
  'query_world_tables',
  'card_schema_read',
  'build_world_snapshot',
  'query_cognition',
  'info_release_map_read',
  'feedback_ledger_read',
  'memory_query',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'query_craft',
  'craft_terms_read',
  'decon_canon_read',
  'query_app_help',
  'diagnose_impacts',
  'project_meta',
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
  'assess_visual_opportunities',
  'parse_document',
  'analyze_image',
] as const);
const M2_READONLY_TOOL_ID_SET: ReadonlySet<string> = new Set<string>(M2_READONLY_TOOL_IDS);
/** Roles that must remain strictly one-shot and never enter multi-turn child tool loops. */
export const M2_STRICT_ONESHOT_ROLE_IDS = Object.freeze([
  'extraction',
  'world-extract',
  'story-sync',
  'story-sync-agent',
  'route-agent',
  'revision-guard',
  'revision-guard-agent',
  'adjudicator',
  'adjudicator-agent',
  'reader-audit',
  'reader-audit-agent',
] as const);
/** Roles that must remain strictly zero-tool isolated. */
export const M2_ZERO_TOOL_ISOLATED_ROLE_IDS = Object.freeze([
  'style-analyzer',
  'style-analyzer-agent',
  'decon',
  'p4Style',
] as const);
/** M2 in-chain review/verify/optimizer roles admitted for bounded read-only child loops. */
export const M2_IN_CHAIN_READONLY_LOOP_ROLES = Object.freeze([
  'multi-review-agent',
  'revision-optimizer-node',
  'revision-optimizer-agent',
  'brief-reviewer-node',
  'brief-reviewer-agent',
  'completeness-verify-node',
  'completeness-verify-agent',
  'multi-review',
  'review-judge',
  'plan-review',
] as const);
/** M2 specialist roles admitted for bounded read-only child loops. */
export const M2_SPECIALIST_READONLY_LOOP_ROLES = Object.freeze([
  'arc-audit',
  'arc-audit-agent',
  'director',
  'director-agent',
  'ripple-diagnosis',
  'ripple-diagnosis-agent',
  'world-amender',
  'world-amender-agent',
  'atlas-sync-review',
  'atlas-sync-review-agent',
  'atlas-authoring',
  'atlas-authoring-readonly',
  'atlas-design-readonly',
] as const);
/** Workbench and chapter-chain discussion council roles. */
export const M2_COUNCIL_READONLY_LOOP_ROLES = Object.freeze([
  'chain-council-member',
  'council-member-agent',
] as const);
/** Complete catalog of M2 read-only loop roles admitted under NativeReadContext bounds. */
export const M2_ADMITTED_READONLY_LOOP_ROLES = Object.freeze([
  ...M2_IN_CHAIN_READONLY_LOOP_ROLES,
  ...M2_SPECIALIST_READONLY_LOOP_ROLES,
  ...M2_COUNCIL_READONLY_LOOP_ROLES,
] as const);
const M2_READONLY_LOOP_ROLE_SET: ReadonlySet<string> = new Set<string>(
  M2_ADMITTED_READONLY_LOOP_ROLES,
);
const M2_STRICT_ONESHOT_ROLE_SET: ReadonlySet<string> = new Set<string>(M2_STRICT_ONESHOT_ROLE_IDS);
const M2_ZERO_TOOL_ROLE_SET: ReadonlySet<string> = new Set<string>(M2_ZERO_TOOL_ISOLATED_ROLE_IDS);
export const NATIVE_ENABLER_TOOLS = Object.freeze([
  'execute_prompt',
  'write_chapter',
  'dispatch_researcher',
  'atlas_operation',
  'atlas_edit',
  'atlas_sync_review',
  'query_story',
  'query_relations',
  'diagnose_impacts',
  'request_world_amendment',
  'workbench_plan_discussion',
  'dispatch_council_member',
  'ask_author',
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
] as const);
export type NativeOperationEnablerTool = (typeof NATIVE_ENABLER_TOOLS)[number];
const M2_ROLE_SLOT_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  'brief-reviewer-node': ['plan-review'],
  'brief-reviewer-agent': ['plan-review'],
  'revision-optimizer-node': ['review-judge', 'dispatch'],
  'revision-optimizer-agent': ['review-judge', 'dispatch'],
  'multi-review-agent': ['multi-review', 'review-judge'],
  'completeness-verify-node': ['multi-review', 'review-judge'],
  'completeness-verify-agent': ['multi-review', 'review-judge'],
  'arc-audit': ['review-judge'],
  'arc-audit-agent': ['review-judge'],
  'director-agent': ['director'],
  adjudicator: ['dispatch', 'route-judge'],
  'adjudicator-agent': ['dispatch', 'route-judge'],
  'reader-audit': ['multi-review', 'review-judge', 'dispatch'],
  'reader-audit-agent': ['multi-review', 'review-judge', 'dispatch'],
  'ripple-diagnosis': ['ripple-diagnosis-agent', 'dispatch'],
  'ripple-diagnosis-agent': ['ripple-diagnosis', 'dispatch'],
  'world-amender': ['world-amender-agent', 'dispatch'],
  'world-amender-agent': ['world-amender', 'dispatch'],
  'atlas-authoring-readonly': ['atlas-authoring'],
  'atlas-design-readonly': ['atlas-design'],
};
/** Returns true when `toolId` is a chapter-read facade (`read_chapters`) or its legacy internal delegate (`chapter_read`). */
export function isChapterReadToolId(toolId: string): boolean {
  return toolId === 'chapter_read' || toolId === 'read_chapters';
}
/** Returns true when `toolId` belongs to the bounded M2 read-only retrieval/query subset. */
export function isBoundedReadonlyToolId(toolId: string): boolean {
  return M2_READONLY_TOOL_ID_SET.has(toolId);
}
/** Filters candidate tool specs down to strictly bounded M2 read-only tools. */
export function filterBoundedReadonlyTools(
  tools: readonly PiNativeToolSpec[] | undefined,
): PiNativeToolSpec[] {
  return (tools ?? [])
    .filter((tool) => isBoundedReadonlyToolId(tool.id))
    .map((tool) => structuredClone(tool));
}
/** Returns true for roles that must remain strictly one-shot (extractors, story-sync, route-agent, revision-guard). */
export function isStrictOneShotRole(role: string): boolean {
  return (
    M2_STRICT_ONESHOT_ROLE_SET.has(role) ||
    role.startsWith('world-extractor-') ||
    role.startsWith('event-extractor-') ||
    role.startsWith('story-sync-')
  );
}
/** Returns true for zero-tool isolated roles (style-analyzer, decon/p4Style). */
export function isZeroToolIsolatedRole(role: string): boolean {
  return (
    M2_ZERO_TOOL_ROLE_SET.has(role) ||
    role.startsWith('decon/') ||
    role.startsWith('decon-') ||
    role.startsWith('p4Style')
  );
}
/** Returns true when `role` is an admitted M2 read-only loop role (excluding strict oneShot & zero-tool roles). */
export function isAdmittedM2ReadonlyLoopRole(role: string): boolean {
  return (
    !isStrictOneShotRole(role) &&
    !isZeroToolIsolatedRole(role) &&
    M2_READONLY_LOOP_ROLE_SET.has(role)
  );
}

const STRICT_ZERO_TOOL_ONESHOT_ROLES: ReadonlySet<string> = new Set([
  'adjudicator',
  'adjudicator-agent',
  'reader-audit',
  'reader-audit-agent',
]);

/** Resolves an M2 role selection either directly or via bounded read-only slot fallback; unknown roles stay undefined. */
export function resolveConfiguredRoleSelection(
  roles: Readonly<Record<string, NativeConfiguredRole>>,
  requestedRole: string,
): NativeConfiguredRole | undefined {
  if (isZeroToolIsolatedRole(requestedRole)) {
    if (!Object.hasOwn(roles, requestedRole)) return undefined;
    const direct = roles[requestedRole];
    return { ...direct, toolCandidates: [], permissionMode: 'readonly' };
  }
  if (STRICT_ZERO_TOOL_ONESHOT_ROLES.has(requestedRole)) {
    if (Object.hasOwn(roles, requestedRole)) {
      return {
        ...roles[requestedRole],
        toolCandidates: [],
        permissionMode: 'readonly',
        maxRounds: 1,
      };
    }
    const fallbacks = M2_ROLE_SLOT_FALLBACKS[requestedRole] ?? ['dispatch', 'route-judge'];
    for (const fallbackRole of fallbacks) {
      if (!Object.hasOwn(roles, fallbackRole)) continue;
      return {
        ...roles[fallbackRole],
        toolCandidates: [],
        permissionMode: 'readonly',
        maxRounds: 1,
      };
    }
    return undefined;
  }
  if (Object.hasOwn(roles, requestedRole)) return roles[requestedRole];
  const fallbacks = M2_ROLE_SLOT_FALLBACKS[requestedRole];
  if (!fallbacks) return undefined;
  for (const fallbackRole of fallbacks) {
    if (!Object.hasOwn(roles, fallbackRole)) continue;
    const base = roles[fallbackRole];
    return {
      ...base,
      toolCandidates: filterBoundedReadonlyTools(base.toolCandidates),
      permissionMode: 'readonly',
    };
  }
  return undefined;
}

export interface NativeConfiguredRole {
  readonly modelRef: ModelRef;
  readonly thinkingLevel: PiNativeThinkingLevel;
  readonly fallbacks: readonly GenerateFallbackEntry[];
  readonly maxOutputTokens?: number;
  readonly apiDefaultMaxOutputTokens?: number;
  readonly apiOnlyGenerationKeys?: readonly ('temperature' | 'cacheControl')[];
  readonly generation: PiNativeGenerationControls;
  readonly toolCandidates?: readonly PiNativeToolSpec[];
  readonly permissionMode?: string;
  readonly maxRounds?: number;
  readonly enabledByTool?: NativeOperationEnablerTool;
  readonly enabledByTools?: readonly NativeOperationEnablerTool[];
}
export interface NativeOperationCapture extends RunBudgetPlan {
  readonly projectPath: string;
  readonly planId: string;
  readonly roles: Readonly<Record<string, NativeConfiguredRole>>;
  readonly authorPermissionMode?: string;
  readonly enhancedGeneration?: NativeEnhancedCapture;
  readonly projectFiles?: NativeEnhancedProjectFileInventory;
  readonly modelBilling?: readonly NativeModelBillingSnapshot[];
}
export interface NativeOperationSnapshot extends NativeOperationCapture {
  readonly version: 1;
  readonly sessionId: string;
  readonly originalRequestId: string;
  readonly rootRole: string;
  readonly rootCallKey: string;
  readonly rootSource: string;
  readonly rootInvocationKey: string;
  readonly rootAttempt: number;
  readonly rootKind?: 'session' | 'child' | 'source-update' | 'manual-chapter' | 'research-card';
  readonly parentOperation?: {
    readonly operation: PiNativeOperationRef;
    readonly role: string;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
  readonly parentLineage?: readonly PiNativeOperationRef[];
}
const captures = new WeakMap<PiNativeOperationCapture, NativeOperationCapture>();
const visionIntakes = new WeakMap<object, NativeConfiguredRole | null>();
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
// Historical labels are carrier metadata only; native workbench evidence still owns execution.
const isPermissionMode = (value: unknown): value is string =>
  typeof value === 'string' &&
  (workbenchStateSchema.safeParse(value).success ||
    ['readonly', 'suggest', 'auto'].includes(value));

/** Reads the dedicated vision setting at intake; local-only blocks degrade to no vision. */
export function captureNativeVisionRole(projectPath?: string): NativeConfiguredRole | undefined {
  const vision = adapters.unlessLocalOnlyBlocked(() => captureVisionRoleWithModel(projectPath));
  if (vision === undefined) return undefined;
  return isCliProtocol(vision.resolved.protocol)
    ? {
        ...vision.selection,
        generation: { ...vision.selection.generation, thinking: { level: 'auto' } },
      }
    : vision.selection;
}
function captureVisionRoleWithModel(
  projectPath?: string,
): { resolved: ResolvedModel; selection: NativeConfiguredRole } | undefined {
  const config = readModelConfigFromDisk();
  if (config.visionModel === undefined) return undefined;
  const resolved = adapters.visionModelFor(projectPath, config, resolveModel);
  return {
    resolved,
    selection: {
      modelRef: { keyId: resolved.keyId, modelId: resolved.modelId },
      thinkingLevel: 'off',
      fallbacks: [],
      generation: { responseMode: 'json' },
      ...(isCliProtocol(resolved.protocol) && resolved.configuredMaxOutputTokens !== undefined
        ? { maxOutputTokens: resolved.configuredMaxOutputTokens }
        : {}),
    },
  };
}
export function captureNativeVisionIntake<T extends object>(input: T): T {
  if (!visionIntakes.has(input))
    visionIntakes.set(input, captureNativeVisionRole(adapters.projectPathOf(input)) ?? null);
  return input;
}
export function nativeVisionIntake(input: object): NativeConfiguredRole | undefined {
  captureNativeVisionIntake(input);
  return visionIntakes.get(input) ?? undefined;
}

export function captureNativeOperation(
  input: {
    projectPath: string;
    roles: Readonly<Record<string, PiNativeOperationRoleConfig>>;
    runPlan: { readonly planId: string };
  },
  resolvePlan: (planId: string) => RunBudgetPlan | undefined,
): PiNativeOperationCapture {
  const plan = parseRunBudgetPlan(resolvePlan(input.runPlan?.planId));
  if (plan === undefined) throw new Error('native-operation-plan-unresolvable');
  const localOnly = localPolicy.isProjectLocalOnly(input.projectPath);
  const operationConfig = localOnly ? readModelConfigFromDisk() : undefined;
  if (
    !isPlainObject(input.roles) ||
    !Object.keys(input.roles).length ||
    Object.keys(input.roles).length > MAX_OPERATION_ROLES
  )
    throw new Error('native-operation-roles-invalid');
  const roles: Record<string, NativeConfiguredRole> = {};
  for (const [role, definition] of Object.entries(input.roles)) {
    if (
      !role ||
      role.length > 128 ||
      ['__proto__', 'constructor', 'prototype'].includes(role) ||
      !isPlainObject(definition) ||
      (definition.maxOutputTokens !== undefined && !positive(definition.maxOutputTokens)) ||
      (definition.apiDefaults !== undefined &&
        (!isPlainObject(definition.apiDefaults) ||
          (definition.apiDefaults.maxOutputTokens !== undefined &&
            !positive(definition.apiDefaults.maxOutputTokens)) ||
          (definition.apiDefaults.generation !== undefined &&
            !isPlainObject(definition.apiDefaults.generation)))) ||
      (definition.maxRounds !== undefined && !positive(definition.maxRounds)) ||
      (definition.permissionMode !== undefined && !isPermissionMode(definition.permissionMode)) ||
      (definition.toolCandidates !== undefined && !Array.isArray(definition.toolCandidates))
    )
      throw new Error('native-operation-role-invalid');
    if (isZeroToolIsolatedRole(role) && (definition.toolCandidates?.length ?? 0) > 0)
      throw new Error('native-operation-zero-tool-role-violation');
    if (role === 'vision' && definition.slot !== 'vision-read')
      throw new Error('native-operation-vision-role-invalid');
    let selection: NativeConfiguredRole;
    let resolved: ResolvedModel;
    if (role === 'setting-summary') {
      const summary = resolveSummaryModel(operationConfig, { localOnly });
      if (!summary) throw new Error('native-operation-summary-unconfigured');
      resolved = summary;
      selection = {
        modelRef: { keyId: summary.keyId, modelId: summary.modelId },
        thinkingLevel: 'off',
        fallbacks: [],
        generation: {},
      };
    } else if (definition.slot === 'vision-read') {
      const vision = captureVisionRoleWithModel(input.projectPath);
      if (vision === undefined) throw new Error('native-operation-vision-unconfigured');
      selection = vision.selection;
      resolved = vision.resolved;
    } else {
      const assignment =
        definition.slot === 'configured-default'
          ? undefined
          : (resolveTaskModel(taskModelSlotSchema.parse(definition.slot)) ??
            (definition.slot === 'writer-selfcheck'
              ? resolveTaskModel('writer-draft')
              : undefined));
      resolved = adapters.roleModelFor(
        assignment,
        input.projectPath,
        operationConfig,
        definition.slot,
        resolveModel,
      );
      const thinking = assignmentThinkingControl(assignment);
      selection = {
        modelRef: { keyId: resolved.keyId, modelId: resolved.modelId },
        thinkingLevel:
          thinking === undefined || thinking.level === 'auto' || thinking.level === 'custom'
            ? 'off'
            : thinking.level,
        fallbacks: adapters.roleFallbacksFor(
          assignmentFallbackChain(assignment) ?? [],
          input.projectPath,
          operationConfig,
          definition.slot,
          resolveModel,
        ),
        generation: { ...(thinking === undefined ? {} : { thinking }) },
        ...(isCliProtocol(resolved.protocol) && resolved.configuredMaxOutputTokens !== undefined
          ? { maxOutputTokens: resolved.configuredMaxOutputTokens }
          : {}),
      };
    }
    const defaults = apiDefaultsForProtocol(resolved.protocol, definition.apiDefaults);
    const generation = {
      ...defaults.generation,
      ...definition.generation,
      ...selection.generation,
    };
    if (isCliProtocol(resolved.protocol) && generation.thinking === undefined)
      generation.thinking = { level: 'auto' };
    const maxOutputTokens = definition.maxOutputTokens ?? selection.maxOutputTokens;
    const explicitGeneration = { ...definition.generation, ...selection.generation };
    const apiOnlyGenerationKeys = (['temperature', 'cacheControl'] as const).filter(
      (key) => defaults.generation?.[key] !== undefined && !Object.hasOwn(explicitGeneration, key),
    );
    if (
      (generation.outputSchema !== undefined && !isPlainObject(generation.outputSchema)) ||
      !textGenerationRequestSchema.safeParse({
        ...generation,
        model: selection.modelRef.modelId,
        messages: [{ role: 'user', content: '' }],
      }).success
    )
      throw new Error('native-operation-generation-invalid');
    roles[role] = {
      ...selection,
      generation,
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(defaults.maxOutputTokens === undefined
        ? {}
        : { apiDefaultMaxOutputTokens: defaults.maxOutputTokens }),
      ...(apiOnlyGenerationKeys.length ? { apiOnlyGenerationKeys } : {}),
      ...(definition.toolCandidates === undefined
        ? {}
        : { toolCandidates: structuredClone(definition.toolCandidates) }),
      ...(definition.permissionMode === undefined
        ? {}
        : { permissionMode: definition.permissionMode }),
      ...(definition.maxRounds === undefined ? {} : { maxRounds: definition.maxRounds }),
    };
  }
  // A missing vision setting does not disable text-only operations.
  const vision = captureNativeVisionRole(input.projectPath);
  if (vision !== undefined && !Object.hasOwn(roles, 'vision')) roles.vision = vision;
  const token: PiNativeOperationCapture = Object.freeze({ kind: 'native-operation-capture' });
  const modes = Object.values(roles).map((selection) => selection.permissionMode);
  const authorPermissionMode = modes.includes('execution')
    ? 'execution'
    : modes.includes('discussion')
      ? 'discussion'
      : modes.includes('auto')
        ? 'auto'
        : modes.includes('suggest')
          ? 'suggest'
          : modes.includes('readonly')
            ? 'readonly'
            : 'discussion';
  const projectTrackDecision = resolveProjectEffectiveRatingTrack(input.projectPath);
  const enhancedCaptureOpts = {
    track: projectTrackDecision.track,
    allowChapterTrackOverride:
      projectTrackDecision.track === 'dual_track_public' ||
      projectTrackDecision.source === 'fail_closed',
  };
  const billingConfig = operationConfig ?? readModelConfigFromDisk();
  const policyConfig = localPolicy.scopeConfigForLocalOnly(input.projectPath, billingConfig);
  const enhancedGeneration = captureNativeEnhancedGeneration(policyConfig, enhancedCaptureOpts);
  const modelBilling = captureNativeModelBilling(
    billingConfig,
    [
      ...Object.values(roles).flatMap((role) => [
        role.modelRef,
        ...role.fallbacks.map((entry) => entry.ref),
      ]),
      ...(enhancedGeneration?.generators.map((generator) => generator.assignment) ?? []),
    ],
    resolveModel,
  );
  captures.set(
    token,
    structuredClone({
      projectPath: input.projectPath,
      planId: input.runPlan.planId,
      ...plan,
      roles,
      authorPermissionMode,
      modelBilling,
      ...(enhancedGeneration === undefined
        ? {}
        : {
            enhancedGeneration,
            projectFiles: captureNativeEnhancedProjectFiles(input.projectPath),
          }),
    }),
  );
  return token;
}
export function captureNativeAuthorOperation(
  input: PiNativeAuthorOperationInput,
  runPlan: { readonly planId: string },
  resolvePlan: (id: string) => RunBudgetPlan | undefined,
): PiNativeOperationCapture | undefined {
  if (!isPermissionMode(input.permissionMode))
    throw new Error('native-operation-author-permission-invalid');
  const projectTrackDecision = resolveProjectEffectiveRatingTrack(input.projectPath);
  const authorPolicyConfig = localPolicy.scopeConfigForLocalOnly(
    input.projectPath,
    readModelConfigFromDisk(),
  );
  const enhancedCaptureOpts = {
    track: projectTrackDecision.track,
    allowChapterTrackOverride:
      projectTrackDecision.track === 'dual_track_public' ||
      projectTrackDecision.source === 'fail_closed',
  };
  const enabled = new Set(input.tools.map((tool) => tool.id));
  if (
    !enabled.has('atlas_edit') &&
    !enabled.has('atlas_operation') &&
    !enabled.has('ask_author') &&
    !enabled.has('query_story') &&
    !enabled.has('query_relations') &&
    !UNIFIED_RETRIEVAL_TOOL_IDS.some((tool) => enabled.has(tool)) &&
    !enabled.has('workbench_plan_discussion') &&
    !enabled.has('dispatch_council_member') &&
    !enabled.has('diagnose_impacts') &&
    !enabled.has('request_world_amendment') &&
    !enabled.has('execute_prompt') &&
    !enabled.has('write_chapter') &&
    !enabled.has('dispatch_researcher') &&
    !enabled.has('atlas_sync_review') &&
    !enabled.has('author_profile_update') &&
    ![...NATIVE_CHAPTER_SOURCE_TOOL_IDS, ...NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS].some((tool) =>
      enabled.has(tool),
    ) &&
    !enabled.has('setting_md_update') &&
    !enabled.has('save_craft_doc') &&
    !enabled.has('review_existing_chapter') &&
    !isEnhancedGenerationCapturedOrArmed(authorPolicyConfig, enhancedCaptureOpts)
  )
    return undefined;
  const slots = [
    'writer-draft',
    'writer-selfcheck',
    'review-judge',
    'plan-review',
    'multi-review',
    'route-judge',
    'revision-guard',
    'extraction',
    'dispatch',
  ] as const;
  const roles: Record<string, PiNativeOperationRoleConfig> = {};
  if (
    (enabled.has('setting_md_update') || enabled.has('save_craft_doc')) &&
    resolveSummaryModel(authorPolicyConfig, {
      localOnly: localPolicy.isProjectLocalOnly(input.projectPath),
    })
  )
    roles['setting-summary'] = {
      slot: 'configured-default',
      permissionMode: 'readonly',
      maxRounds: 1,
    };
  for (const tool of ['query_story', 'query_relations'] as const)
    if (enabled.has(tool)) {
      roles[`sdk-retrieval:${tool}`] = {
        slot: 'configured-default',
        permissionMode: 'readonly',
        maxRounds: 1,
      };
    }
  const unifiedRetrievalTrigger = UNIFIED_RETRIEVAL_TOOL_IDS.find((tool) => enabled.has(tool));
  if (!roles['sdk-retrieval:query_story'] && unifiedRetrievalTrigger) {
    roles['sdk-retrieval:query_story'] = {
      slot: 'configured-default',
      permissionMode: 'readonly',
      maxRounds: 1,
    };
  }
  if (
    !roles['sdk-retrieval:query_relations'] &&
    (enabled.has('recall_story') || unifiedRetrievalTrigger)
  ) {
    roles['sdk-retrieval:query_relations'] = {
      slot: 'configured-default',
      permissionMode: 'readonly',
      maxRounds: 1,
    };
  }
  if (enabled.has('write_chapter') || enabled.has('review_existing_chapter')) {
    // BLOCKER-3: reader-audit & reader-audit-agent are strictly zero-tool single-round roles
    roles['reader-audit'] = {
      slot: 'multi-review',
      toolCandidates: [],
      permissionMode: 'readonly',
      maxRounds: 1,
    };
    roles['reader-audit-agent'] = {
      slot: 'multi-review',
      toolCandidates: [],
      permissionMode: 'readonly',
      maxRounds: 1,
    };
  }
  if (enabled.has('write_chapter'))
    for (const slot of slots)
      roles[slot] = {
        slot,
        toolCandidates: input.roleToolCandidates[slot] ?? [],
        permissionMode: input.permissionMode,
        maxRounds: slot === 'writer-draft' || slot === 'writer-selfcheck' ? 50 : 30,
      };
  if (enabled.has('write_chapter'))
    roles['chain-mutation'] = {
      slot: 'writer-draft',
      toolCandidates: input.roleToolCandidates['chain-mutation'] ?? [],
      permissionMode: input.permissionMode,
      maxRounds: 1,
    };
  if (enabled.has('write_chapter'))
    roles.director = {
      slot: 'dispatch',
      toolCandidates: input.roleToolCandidates.director ?? [],
      permissionMode: input.permissionMode,
      maxRounds: 30,
    };
  if (enabled.has('write_chapter')) {
    const stripConsultationDisallowed = (
      list: readonly PiNativeToolSpec[] | undefined,
      allowExternalResearch: boolean,
    ) =>
      (list ?? []).filter((tool) => {
        if (tool.id === 'request_deep_research' || tool.id === 'consult_plot_council') return false;
        if (tool.id.startsWith('dispatch_') || tool.id.startsWith('deep_inquiry_')) return false;
        if (tool.id === 'ask_author' || tool.id === 'present_result' || tool.id === 'write_chapter')
          return false;
        if (allowExternalResearch) return true;
        return (ALL_CORE_READONLY_TOOL_IDS as readonly string[]).includes(tool.id);
      });
    roles['chain-researcher'] = {
      slot: 'configured-default',
      toolCandidates: stripConsultationDisallowed(
        input.roleToolCandidates['chain-researcher'],
        true,
      ),
      permissionMode: 'readonly',
      maxRounds: 60,
    };
    roles['chain-council-member'] = {
      slot: 'configured-default',
      toolCandidates: stripConsultationDisallowed(
        input.roleToolCandidates['chain-council-member'],
        false,
      ),
      permissionMode: 'readonly',
      maxRounds: 60,
    };
    // P2-1 / WS-1: adjudicator & adjudicator-agent are strictly zero-tool single-round roles
    // (never fall back to route-judge's 30 rounds or 35 readonly tools).
    roles['adjudicator'] = {
      slot: 'dispatch',
      toolCandidates: [],
      permissionMode: 'readonly',
      maxRounds: 1,
    };
    roles['adjudicator-agent'] = {
      slot: 'dispatch',
      toolCandidates: [],
      permissionMode: 'readonly',
      maxRounds: 1,
    };
    const explicitM2Slots: Readonly<Record<string, PiNativeOperationRoleConfig['slot']>> = {
      'multi-review-agent': 'multi-review',
      'revision-optimizer-node': 'review-judge',
      'revision-optimizer-agent': 'review-judge',
      'brief-reviewer-node': 'plan-review',
      'brief-reviewer-agent': 'plan-review',
      'completeness-verify-node': 'multi-review',
      'completeness-verify-agent': 'multi-review',
      'arc-audit': 'review-judge',
      'arc-audit-agent': 'review-judge',
      'director-agent': 'dispatch',
      'ripple-diagnosis': 'configured-default',
      'ripple-diagnosis-agent': 'configured-default',
      'world-amender': 'configured-default',
      'world-amender-agent': 'configured-default',
    };
    for (const [role, slot] of Object.entries(explicitM2Slots)) {
      const explicitCandidates = input.roleToolCandidates[role];
      if (!explicitCandidates) continue;
      roles[role] = {
        slot,
        toolCandidates: filterBoundedReadonlyTools(explicitCandidates),
        permissionMode: 'readonly',
        maxRounds: 60,
      };
    }
  }
  if (enabled.has('diagnose_impacts')) {
    const candidates = filterBoundedReadonlyTools(
      input.roleToolCandidates['ripple-diagnosis-agent'] ??
        input.roleToolCandidates['ripple-diagnosis'],
    );
    roles['ripple-diagnosis-agent'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 60,
    };
    roles['ripple-diagnosis'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 60,
    };
  }
  if (enabled.has('request_world_amendment')) {
    const candidates = filterBoundedReadonlyTools(
      input.roleToolCandidates['world-amender-agent'] ?? input.roleToolCandidates['world-amender'],
    );
    roles['world-amender-agent'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 60,
    };
    roles['world-amender'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 60,
    };
  }
  if (enabled.has('dispatch_council_member') || enabled.has('workbench_plan_discussion')) {
    const candidates = filterBoundedReadonlyTools(
      input.roleToolCandidates['council-member-agent'] ??
        input.roleToolCandidates['chain-council-member'],
    );
    roles['council-member-agent'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 60,
    };
  }
  if (enabled.has('execute_prompt'))
    roles['skill-instruction'] = {
      slot: 'configured-default',
      toolCandidates: input.roleToolCandidates['skill-instruction'] ?? [],
      permissionMode: input.permissionMode,
      maxRounds: 60,
    };
  if (enabled.has('dispatch_researcher')) {
    const candidates = input.roleToolCandidates['researcher-agent'];
    if (!candidates) throw new Error('native-research-role-manifest-unavailable');
    roles['researcher-agent'] = {
      slot: 'configured-default',
      toolCandidates: candidates,
      permissionMode: input.permissionMode,
      maxRounds: 60,
    };
    for (const role of [
      'search-boost-searcher-agent',
      'search-boost-summarizer-agent',
      'research-report',
    ] as const) {
      const tools = input.roleToolCandidates[role];
      if (tools)
        roles[role] = {
          slot: 'configured-default',
          toolCandidates: tools,
          permissionMode: input.permissionMode,
          maxRounds: 60,
        };
    }
  }
  for (const [role, toolId] of [
    ['atlas-authoring', 'atlas_operation'],
    ['atlas-design', 'atlas_edit'],
  ] as const) {
    if (!enabled.has(toolId)) continue;
    const candidates = input.roleToolCandidates[role];
    if (!candidates?.some((tool) => tool.id === toolId))
      throw new Error('native-atlas-role-manifest-unavailable');
    roles[role] = {
      slot: 'writer-draft',
      toolCandidates: candidates,
      permissionMode: input.permissionMode,
      maxRounds: 30,
    };
  }
  for (const [readonlyRole, baseRole] of [
    ['atlas-authoring-readonly', 'atlas-authoring'],
    ['atlas-design-readonly', 'atlas-design'],
  ] as const) {
    const readonlyCandidates =
      input.roleToolCandidates[readonlyRole] ??
      (!enabled.has('atlas_operation') && !enabled.has('atlas_edit') && enabled.has('inspect_atlas')
        ? input.roleToolCandidates[baseRole]
        : undefined);
    if (!readonlyCandidates) continue;
    roles[readonlyRole] = {
      slot: 'configured-default',
      toolCandidates: filterBoundedReadonlyTools(readonlyCandidates),
      permissionMode: 'readonly',
      maxRounds: 16,
    };
  }
  if (enabled.has('atlas_sync_review')) {
    const candidates = input.roleToolCandidates['atlas-sync-review-agent'];
    if (
      !candidates?.some((tool) => isChapterReadToolId(tool.id)) ||
      !candidates.every((tool) => isBoundedReadonlyToolId(tool.id))
    )
      throw new Error('native-atlas-sync-readonly-candidates-required');
    roles['atlas-sync-review-agent'] = {
      slot: 'review-judge',
      toolCandidates: candidates,
      permissionMode: 'readonly',
      maxRounds: 30,
    };
  }
  let token: PiNativeOperationCapture;
  if (Object.keys(roles).length === 0) {
    const plan = parseRunBudgetPlan(resolvePlan(runPlan.planId));
    if (plan === undefined) throw new Error('native-operation-plan-unresolvable');
    const vision = captureNativeVisionRole(input.projectPath);
    token = Object.freeze({ kind: 'native-operation-capture' });
    const enhancedGeneration = captureNativeEnhancedGeneration(
      authorPolicyConfig,
      enhancedCaptureOpts,
    );
    captures.set(token, {
      projectPath: input.projectPath,
      planId: runPlan.planId,
      ...plan,
      roles: vision === undefined ? {} : { vision },
      authorPermissionMode: input.permissionMode,
      modelBilling: captureNativeModelBilling(
        readModelConfigFromDisk(),
        [
          ...(vision ? [vision.modelRef] : []),
          ...(enhancedGeneration?.generators.map((generator) => generator.assignment) ?? []),
        ],
        resolveModel,
      ),
      ...(enhancedGeneration === undefined
        ? {}
        : {
            enhancedGeneration,
            projectFiles: captureNativeEnhancedProjectFiles(input.projectPath),
          }),
    });
  } else
    token = captureNativeOperation({ projectPath: input.projectPath, roles, runPlan }, resolvePlan);
  const captured = captures.get(token)!;
  const queryStoryEnabler: NativeOperationEnablerTool = enabled.has('query_story')
    ? 'query_story'
    : (unifiedRetrievalTrigger ?? 'query_story');
  const queryRelationsEnabler: NativeOperationEnablerTool = enabled.has('query_relations')
    ? 'query_relations'
    : enabled.has('recall_story')
      ? 'recall_story'
      : (unifiedRetrievalTrigger ?? 'query_relations');
  const resolveRoleEnabler = (
    role: string,
  ): {
    enabledByTool: NativeOperationEnablerTool;
    enabledByTools?: readonly NativeOperationEnablerTool[];
  } => {
    if (role === 'sdk-retrieval:query_story') return { enabledByTool: queryStoryEnabler };
    if (role === 'sdk-retrieval:query_relations') return { enabledByTool: queryRelationsEnabler };
    if (role === 'atlas-authoring') return { enabledByTool: 'atlas_operation' };
    if (role === 'atlas-design') return { enabledByTool: 'atlas_edit' };
    if (role === 'atlas-authoring-readonly') {
      const list = (['atlas_operation', 'inspect_atlas', 'write_chapter'] as const).filter((id) =>
        enabled.has(id),
      );
      return {
        enabledByTool: list[0] ?? 'inspect_atlas',
        ...(list.length > 1 ? { enabledByTools: list } : {}),
      };
    }
    if (role === 'atlas-design-readonly') {
      const list = (['atlas_edit', 'inspect_atlas', 'write_chapter'] as const).filter((id) =>
        enabled.has(id),
      );
      return {
        enabledByTool: list[0] ?? 'inspect_atlas',
        ...(list.length > 1 ? { enabledByTools: list } : {}),
      };
    }
    if (role === 'atlas-sync-review-agent') return { enabledByTool: 'atlas_sync_review' };
    if (role === 'skill-instruction') return { enabledByTool: 'execute_prompt' };
    if (
      role === 'researcher-agent' ||
      role === 'research-report' ||
      role.startsWith('search-boost-')
    )
      return { enabledByTool: 'dispatch_researcher' };
    if (role === 'ripple-diagnosis' || role === 'ripple-diagnosis-agent') {
      const list = (['diagnose_impacts', 'write_chapter'] as const).filter((id) => enabled.has(id));
      return {
        enabledByTool: list[0] ?? 'diagnose_impacts',
        ...(list.length > 1 ? { enabledByTools: list } : {}),
      };
    }
    if (role === 'world-amender' || role === 'world-amender-agent') {
      const list = (['request_world_amendment', 'write_chapter'] as const).filter((id) =>
        enabled.has(id),
      );
      return {
        enabledByTool: list[0] ?? 'request_world_amendment',
        ...(list.length > 1 ? { enabledByTools: list } : {}),
      };
    }
    if (role === 'council-member-agent') {
      const list = (
        ['dispatch_council_member', 'workbench_plan_discussion', 'write_chapter'] as const
      ).filter((id) => enabled.has(id));
      return {
        enabledByTool: list[0] ?? 'dispatch_council_member',
        ...(list.length > 1 ? { enabledByTools: list } : {}),
      };
    }
    return { enabledByTool: 'write_chapter' };
  };
  captures.set(token, {
    ...captured,
    authorPermissionMode: input.permissionMode,
    roles: Object.fromEntries(
      Object.entries(captured.roles).map(([role, selection]) => [
        role,
        role === 'vision' || role === 'setting-summary'
          ? selection
          : { ...selection, ...resolveRoleEnabler(role) },
      ]),
    ),
  });
  return token;
}
export function readNativeOperationCapture(
  token: PiNativeOperationCapture,
  projectPath: string,
): NativeOperationCapture {
  const captured = captures.get(token);
  if (captured === undefined || captured.projectPath !== projectPath)
    throw new Error('native-operation-capture-untrusted');
  return structuredClone(captured);
}
export function parseNativeConfiguredRole(value: unknown): NativeConfiguredRole {
  if (
    !isPlainObject(value) ||
    !isPlainObject(value.modelRef) ||
    typeof value.modelRef.keyId !== 'string' ||
    !value.modelRef.keyId ||
    typeof value.modelRef.modelId !== 'string' ||
    !value.modelRef.modelId ||
    !['off', 'low', 'medium', 'high', 'max'].includes(value.thinkingLevel as string) ||
    !Array.isArray(value.fallbacks) ||
    !isPlainObject(value.generation) ||
    (value.maxOutputTokens !== undefined && !positive(value.maxOutputTokens)) ||
    (value.apiDefaultMaxOutputTokens !== undefined && !positive(value.apiDefaultMaxOutputTokens)) ||
    (value.apiOnlyGenerationKeys !== undefined &&
      (!Array.isArray(value.apiOnlyGenerationKeys) ||
        value.apiOnlyGenerationKeys.length > 2 ||
        new Set(value.apiOnlyGenerationKeys).size !== value.apiOnlyGenerationKeys.length ||
        value.apiOnlyGenerationKeys.some(
          (key) =>
            (key !== 'temperature' && key !== 'cacheControl') ||
            !Object.hasOwn(value.generation as object, key),
        ))) ||
    (value.maxRounds !== undefined && !positive(value.maxRounds)) ||
    (value.permissionMode !== undefined && !isPermissionMode(value.permissionMode)) ||
    (value.toolCandidates !== undefined && !Array.isArray(value.toolCandidates)) ||
    (value.generation.outputSchema !== undefined &&
      !isPlainObject(value.generation.outputSchema)) ||
    (value.enabledByTool !== undefined &&
      !(NATIVE_ENABLER_TOOLS as readonly string[]).includes(value.enabledByTool as string)) ||
    (value.enabledByTools !== undefined &&
      (!Array.isArray(value.enabledByTools) ||
        value.enabledByTools.length === 0 ||
        value.enabledByTools.some(
          (tool) => !(NATIVE_ENABLER_TOOLS as readonly string[]).includes(tool as string),
        ))) ||
    !textGenerationRequestSchema.safeParse({
      ...value.generation,
      model: value.modelRef.modelId,
      messages: [{ role: 'user', content: '' }],
    }).success
  )
    throw new Error('native-operation-role-corrupt');
  return value as unknown as NativeConfiguredRole;
}
/**
 * Serializes a `NativeOperationSnapshot` with content-addressed `PiNativeToolSpec` deduplication.
 * Unique tool specs across all roles are emitted as `blobs` (stored once in `closure_pi_blobs`),
 * top-level `toolSpecRefs` lists their sha256 digests, and each role replaces non-empty
 * `toolCandidates` with compact integer `toolCandidateIndices`. All top-level fields (`version: 1`,
 * `projectPath`, `sessionId`, `originalRequestId`, `rootRole`, `enhancedGeneration`, etc.) remain intact.
 */
export function serializeNativeOperationSnapshotWithBlobs(snapshot: NativeOperationSnapshot): {
  readonly json: string;
  readonly blobs: readonly PiBlobEntry[];
} {
  const toolSpecRefs: string[] = [];
  const blobs: PiBlobEntry[] = [];
  const indexBySha256 = new Map<string, number>();
  const compactRoles: Record<string, unknown> = {};
  let compactedAny = false;

  for (const [roleName, role] of Object.entries(snapshot.roles)) {
    if (Array.isArray(role.toolCandidates) && role.toolCandidates.length > 0) {
      compactedAny = true;
      const indices: number[] = [];
      for (const spec of role.toolCandidates) {
        const entry = encodeToolSpecBlob(spec);
        let idx = indexBySha256.get(entry.sha256);
        if (idx === undefined) {
          idx = toolSpecRefs.length;
          indexBySha256.set(entry.sha256, idx);
          toolSpecRefs.push(entry.sha256);
          blobs.push(entry);
        }
        indices.push(idx);
      }
      const { toolCandidates: _omitted, ...restRole } = role;
      compactRoles[roleName] = { ...restRole, toolCandidateIndices: indices };
    } else {
      compactRoles[roleName] = role;
    }
  }

  if (!compactedAny) {
    return { json: JSON.stringify(snapshot), blobs: [] };
  }
  return {
    json: JSON.stringify({ ...snapshot, roles: compactRoles, toolSpecRefs }),
    blobs,
  };
}

const snapshotParseCache = new Map<string, NativeOperationSnapshot>();
export function clearNativeOperationSnapshotParseCache(): void {
  snapshotParseCache.clear();
}
export function parseNativeOperationSnapshot(
  text: unknown,
  options?: PiBlobResolveOptions,
): NativeOperationSnapshot {
  if (typeof text !== 'string') throw new Error('native-operation-snapshot-corrupt');
  const useCache = options?.resolveBlob === undefined;
  const cacheKey = useCache
    ? `${text.length}:${createHash('sha256').update(text, 'utf8').digest('hex')}`
    : '';
  if (useCache) {
    const cached = snapshotParseCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('native-operation-snapshot-corrupt');
  }
  if (
    !isPlainObject(value) ||
    value.version !== 1 ||
    typeof value.projectPath !== 'string' ||
    typeof value.sessionId !== 'string' ||
    typeof value.originalRequestId !== 'string' ||
    !value.originalRequestId ||
    typeof value.planId !== 'string' ||
    parseRunBudgetPlan(value) === undefined ||
    typeof value.rootRole !== 'string' ||
    typeof value.rootCallKey !== 'string' ||
    !value.rootCallKey ||
    typeof value.rootSource !== 'string' ||
    typeof value.rootInvocationKey !== 'string' ||
    !positive(value.rootAttempt) ||
    (value.rootKind !== undefined &&
      value.rootKind !== 'session' &&
      value.rootKind !== 'child' &&
      value.rootKind !== 'source-update' &&
      value.rootKind !== 'manual-chapter' &&
      value.rootKind !== 'research-card') ||
    (value.authorPermissionMode !== undefined && !isPermissionMode(value.authorPermissionMode)) ||
    !isPlainObject(value.roles) ||
    (!Object.keys(value.roles).length && value.rootKind !== 'session') ||
    Object.keys(value.roles).length > MAX_OPERATION_ROLES
  )
    throw new Error('native-operation-snapshot-corrupt');
  let toolSpecRefs: readonly string[] | undefined;
  if (value.toolSpecRefs !== undefined) {
    if (
      !Array.isArray(value.toolSpecRefs) ||
      !value.toolSpecRefs.every((ref) => isValidBlobSha256(ref))
    ) {
      throw new Error('native-operation-snapshot-corrupt');
    }
    toolSpecRefs = value.toolSpecRefs as string[];
    delete value.toolSpecRefs;
  }
  const resolveOpts: PiBlobResolveOptions = {
    projectPath: options?.projectPath ?? value.projectPath,
    ...(options?.resolveBlob === undefined ? {} : { resolveBlob: options.resolveBlob }),
  };
  for (const role of Object.values(value.roles)) {
    if (isPlainObject(role)) {
      if (role.toolCandidateIndices !== undefined) {
        if (
          role.toolCandidates !== undefined ||
          role.toolCandidateRefs !== undefined ||
          toolSpecRefs === undefined ||
          !Array.isArray(role.toolCandidateIndices)
        ) {
          throw new Error('native-operation-snapshot-corrupt');
        }
        const hydrated: PiNativeToolSpec[] = [];
        for (const rawIndex of role.toolCandidateIndices) {
          if (
            typeof rawIndex !== 'number' ||
            !Number.isSafeInteger(rawIndex) ||
            rawIndex < 0 ||
            rawIndex >= toolSpecRefs.length
          ) {
            throw new Error('native-operation-snapshot-corrupt');
          }
          const spec = resolvePiToolSpecBlob(toolSpecRefs[rawIndex], resolveOpts);
          if (spec === undefined) throw new Error('native-operation-snapshot-corrupt');
          hydrated.push(spec);
        }
        delete role.toolCandidateIndices;
        role.toolCandidates = hydrated;
      } else if (role.toolCandidateRefs !== undefined) {
        if (role.toolCandidates !== undefined || !Array.isArray(role.toolCandidateRefs)) {
          throw new Error('native-operation-snapshot-corrupt');
        }
        const hydrated: PiNativeToolSpec[] = [];
        for (const ref of role.toolCandidateRefs) {
          if (!isValidBlobSha256(ref)) throw new Error('native-operation-snapshot-corrupt');
          const spec = resolvePiToolSpecBlob(ref, resolveOpts);
          if (spec === undefined) throw new Error('native-operation-snapshot-corrupt');
          hydrated.push(spec);
        }
        delete role.toolCandidateRefs;
        role.toolCandidates = hydrated;
      }
    }
    parseNativeConfiguredRole(role);
  }
  if (value.enhancedGeneration !== undefined)
    value.enhancedGeneration = nativeEnhancedCaptureSchema.parse(value.enhancedGeneration);
  if (value.projectFiles !== undefined)
    value.projectFiles = parseNativeEnhancedProjectFiles(value.projectFiles);
  if (value.modelBilling !== undefined) {
    if (!Array.isArray(value.modelBilling)) throw new Error('native-operation-billing-corrupt');
    value.modelBilling = value.modelBilling.map((snapshot) =>
      nativeModelBillingSnapshotSchema.parse(snapshot),
    );
  }
  const parsed = value as unknown as NativeOperationSnapshot;
  if (useCache) {
    if (snapshotParseCache.size >= 64)
      snapshotParseCache.delete(snapshotParseCache.keys().next().value!);
    snapshotParseCache.set(cacheKey, parsed);
  }
  return parsed;
}
