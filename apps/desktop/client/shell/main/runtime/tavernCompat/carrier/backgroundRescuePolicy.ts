import {
  matchTavernModelOverrideRule,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernRoleArchetype,
  type TavernRoleRoutingMatrix,
  type TavernSceneKey,
  type TavernTargetModelRef,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveRoleArchetype } from '../compiler';
import {
  BUILTIN_ST_MARKERS,
  compileTavernPrompt,
  extractBreakOnlyRescueBlockContent,
  resolvePromptOrder,
} from '../l1';
import type { TavernAssetStore } from '../store';
import { sanitizeCompiledMessagesForAgy } from './carrierHelpers';

export const ALLOWED_BACKGROUND_OPERATION_SOURCES: ReadonlySet<string> = new Set([
  'decon',
  'craft-distill',
  'material-generate',
  'manual-compaction',
  'methodology-maintenance',
]);

const EXCLUDED_PROSE_SCENES: ReadonlySet<TavernSceneKey> = new Set([
  'chapter_draft',
  'chapter_revision',
  'batch_write',
  'inline_ai_edit',
  'draw_variants',
  'leader_chat',
]);

const ALLOWED_BACKGROUND_ROLES: ReadonlySet<TavernRoleArchetype> = new Set([
  'structured_extractor',
  'review_auditor',
  'writer_research',
  'deep_researcher',
]);

const EXCLUDED_PROSE_OR_READER_EXACT: ReadonlySet<string> = new Set([
  'prose_writer',
  'prose-writer',
  'leader',
  'writer-draft',
  'inlineaiedit',
  'inline-ai-edit',
  'inline_ai_edit',
  'drawvariants',
  'draw-variants',
  'draw_variants',
  'opening-arena',
  'scenario-pivot',
  'setting-assistant',
  'setting-writer',
  'leader-chat',
  'leader_chat',
  'leader-workbench',
  'workbench-leader',
  'chapter_draft',
  'chapter_revision',
  'batch_write',
]);

const EXCLUDED_PROSE_OR_READER_PREFIXES: readonly string[] = [
  'draft-writer',
  'revision-optimizer',
  'story-planner',
  'episode-planner',
  'chapter-task',
  'director',
  'council-member',
];

const ALLOWED_BACKGROUND_HINT_EXACT: ReadonlySet<string> = new Set([
  'world-sim-v2-tick',
  'world-sim-tick',
  'ripple-diagnosis',
  'ripple-diagnosis-agent',
  'kb-rerank',
  'craft-rerank',
  'renderer-rerank',
  'session-auto-title',
  'extraction',
  'review',
  'worldsim',
]);

const ALLOWED_BACKGROUND_HINT_PREFIXES: readonly string[] = [
  'world-sim-',
  'prose-judge',
  'prose-audit',
  'prose-eval',
  'prose-score',
  'prose-check',
  'prose-review',
  'prose-lint',
  'prose-metric',
  'post-write-extract',
  'story-sync',
];

export interface BackgroundRescueEligibilityInput {
  readonly projectPath?: string | null;
  readonly projectId?: string | null;
  readonly bypass?: boolean;
  readonly moduleUnlocked: boolean;
  readonly explicitScene?: TavernSceneKey;
  readonly role?: TavernRoleArchetype;
  readonly roleId?: string;
  readonly taskType?: string;
  readonly lane?: string;
  readonly operationSource?: string;
}

function normalizeToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isExcludedProseHint(token: string, lane: string): boolean {
  if (!token) return false;
  if (token === 'renderer-generate' && (lane === 'dialogue' || lane.length === 0)) {
    return true;
  }
  if (EXCLUDED_PROSE_OR_READER_EXACT.has(token)) return true;
  return EXCLUDED_PROSE_OR_READER_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function isExplicitlyAllowedBackgroundHint(token: string): boolean {
  if (!token) return false;
  if (ALLOWED_BACKGROUND_HINT_EXACT.has(token)) return true;
  if (ALLOWED_BACKGROUND_HINT_PREFIXES.some((prefix) => token.startsWith(prefix))) return true;
  const resolved = resolveRoleArchetype(token);
  return resolved !== undefined && ALLOWED_BACKGROUND_ROLES.has(resolved);
}

/**
 * Strict Fail-Closed gate for background non-prose break-only automatic rescue.
 *
 * - Always denies `00000` showcase sandbox, `bypass === true`, and locked module.
 * - Always allows the 5 background analysis pipelines via `operationSource` (even when decon P5
 *   borrows the `writer-draft` model slot).
 * - Always denies prose writers, reader-facing dialogue, inline edits, variant draws, and planners.
 * - Explicitly allows structured extractors, review auditors, writer research, deep researchers,
 *   and named background simulation/rerank/judge tasks.
 */
export function isEligibleForBackgroundBreakOnlyRescue(
  input: BackgroundRescueEligibilityInput,
): boolean {
  if (input.bypass === true) return false;
  if (!input.moduleUnlocked) return false;
  if (
    isShowcaseSandboxTarget({
      projectId: input.projectId ?? undefined,
      projectPath: input.projectPath ?? undefined,
      projectDir: input.projectPath ?? undefined,
    })
  ) {
    return false;
  }

  const opSource = normalizeToken(input.operationSource);
  if (opSource && ALLOWED_BACKGROUND_OPERATION_SOURCES.has(opSource)) {
    return true;
  }

  if (input.explicitScene && EXCLUDED_PROSE_SCENES.has(input.explicitScene)) {
    return false;
  }

  const lane = normalizeToken(input.lane);
  const roleIdToken = normalizeToken(input.roleId);
  const taskTypeToken = normalizeToken(input.taskType);

  if (isExcludedProseHint(roleIdToken, lane) || isExcludedProseHint(taskTypeToken, lane)) {
    return false;
  }

  const resolvedFromHint =
    (roleIdToken ? resolveRoleArchetype(roleIdToken) : undefined) ??
    (taskTypeToken ? resolveRoleArchetype(taskTypeToken) : undefined);

  if (resolvedFromHint === 'prose_writer' || resolvedFromHint === 'leader') {
    return false;
  }
  if (resolvedFromHint && ALLOWED_BACKGROUND_ROLES.has(resolvedFromHint)) {
    return true;
  }
  if (
    isExplicitlyAllowedBackgroundHint(roleIdToken) ||
    isExplicitlyAllowedBackgroundHint(taskTypeToken)
  ) {
    return true;
  }

  if (input.role === 'prose_writer' || input.role === 'leader') {
    return false;
  }
  return Boolean(input.role && ALLOWED_BACKGROUND_ROLES.has(input.role));
}

/** Returns `true` iff `preset` contains at least one enabled block surviving `break_only_rescue` filtering. */
export function presetHasBreakOnlyBlocks(preset: TavernPresetAsset): boolean {
  const { items } = resolvePromptOrder(preset);
  for (const { entry, enabled } of items) {
    if (!enabled) continue;
    if (Boolean(entry.marker) || BUILTIN_ST_MARKERS.has(entry.identifier)) continue;
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (!content.trim()) continue;
    const res = extractBreakOnlyRescueBlockContent(entry, content);
    if (res.allowed && res.content.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export type BreakOnlyPresetSource =
  | 'project_model_override'
  | 'global_model_override'
  | 'project_default'
  | 'global_default_current_track'
  | 'global_default_other_track'
  | 'library_first_valid';

export interface ResolveBreakOnlyRescuePresetInput {
  readonly assetStore: Pick<TavernAssetStore, 'isModuleUnlocked' | 'getPreset' | 'listPresets'>;
  readonly globalBinding: TavernProjectBinding | null | undefined;
  readonly projectBinding: TavernProjectBinding | null | undefined;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly targetModel?: TavernTargetModelRef | null;
}

export interface ResolvedBreakOnlyRescuePreset {
  readonly preset: TavernPresetAsset;
  readonly source: BreakOnlyPresetSource;
}

/**
 * Resolves the first user-imported preset containing valid break-only framing blocks,
 * independent of project/global Tavern master enable switches.
 * Strictly respects zero-bundled-content policy: returns `null` if module is locked or
 * no imported preset has valid break-only blocks.
 */
export function resolveBreakOnlyRescuePreset(
  input: ResolveBreakOnlyRescuePresetInput,
): ResolvedBreakOnlyRescuePreset | null {
  const { assetStore, globalBinding, projectBinding, policyTrack, targetModel } = input;
  if (!assetStore.isModuleUnlocked()) return null;

  const otherTrack: EnhancedPolicyTrack = policyTrack === 'r18' ? 'all_ages' : 'r18';
  const projectTrack = projectBinding
    ? resolveTavernTrackConfig(projectBinding, policyTrack)
    : null;
  const globalCurrentTrack = resolveTavernTrackConfig(globalBinding, policyTrack);
  const globalOtherTrack = resolveTavernTrackConfig(globalBinding, otherTrack);

  const candidates: Array<{ readonly presetId: string; readonly source: BreakOnlyPresetSource }> =
    [];
  const pushCandidate = (
    presetId: string | null | undefined,
    source: BreakOnlyPresetSource,
  ): void => {
    if (typeof presetId !== 'string') return;
    const trimmed = presetId.trim();
    if (!trimmed) return;
    candidates.push({ presetId: trimmed, source });
  };

  if (projectTrack) {
    const projectModelHit = matchTavernModelOverrideRule(projectTrack.modelOverrides, targetModel);
    pushCandidate(projectModelHit?.presetId, 'project_model_override');
  }

  const globalCurrentModelHit = matchTavernModelOverrideRule(
    globalCurrentTrack.modelOverrides,
    targetModel,
  );
  pushCandidate(globalCurrentModelHit?.presetId, 'global_model_override');

  const globalOtherModelHit = matchTavernModelOverrideRule(
    globalOtherTrack.modelOverrides,
    targetModel,
  );
  pushCandidate(globalOtherModelHit?.presetId, 'global_model_override');

  if (projectTrack) {
    pushCandidate(projectTrack.activePresetId, 'project_default');
  }
  pushCandidate(globalCurrentTrack.activePresetId, 'global_default_current_track');
  pushCandidate(globalOtherTrack.activePresetId, 'global_default_other_track');

  const summaries = assetStore.listPresets();
  for (const summary of summaries) {
    pushCandidate(summary.id, 'library_first_valid');
  }

  const checked = new Set<string>();
  for (const candidate of candidates) {
    if (checked.has(candidate.presetId)) continue;
    checked.add(candidate.presetId);
    let preset: TavernPresetAsset | null = null;
    try {
      preset = assetStore.getPreset(candidate.presetId);
    } catch {
      preset = null;
    }
    if (preset && presetHasBreakOnlyBlocks(preset)) {
      return { preset, source: candidate.source };
    }
  }
  return null;
}

/**
 * Compiles break-only framing blocks into a standalone system prefix without
 * passing original request messages through ST markers, macros, or post-processing.
 */
export function compileBreakOnlyHttpSystemPrefix(params: {
  readonly preset: TavernPresetAsset;
  readonly matrix: TavernRoleRoutingMatrix | null;
  readonly role: TavernRoleArchetype;
  readonly activeConditionTags: readonly string[];
  readonly binding: TavernProjectBinding;
  readonly isAgyCliProtocol: boolean;
}): {
  readonly prefix?: string;
  readonly l1ActivePromptCount: number;
  readonly strippedRpCount: number;
  readonly conditionalInjectedIds: string[];
} {
  const { preset, matrix, role, activeConditionTags, binding, isAgyCliProtocol } = params;
  const compiled = compileTavernPrompt(preset, {
    compileMode: 'break_only_rescue',
    markers: { chatHistory: [] },
    ...(matrix
      ? { roleRouting: { role, cells: matrix.cells, userOverrides: [], activeConditionTags } }
      : {}),
    autoStripRpInNovel: true,
    isRoleplayScene: false,
    macroVarOverrides: binding.macroVarOverrides,
    regexScripts: [],
    applyPromptRegex: false,
    squashSystemMessages: false,
    postProcessing: 'none',
  });
  let breakMsgs = compiled.messages.filter(
    (m) => !m.sourceIds.every((id) => id.startsWith('chatHistory:')) && m.content.trim().length > 0,
  );
  if (isAgyCliProtocol && breakMsgs.length > 0) {
    breakMsgs = sanitizeCompiledMessagesForAgy(
      breakMsgs,
      binding.agySanitizeJailbreakMarkers !== false,
    ).messages;
  }
  const prefix = breakMsgs
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join('\n\n');
  return {
    ...(prefix ? { prefix } : {}),
    l1ActivePromptCount: prefix
      ? compiled.enabledPromptIds.filter((id) => !BUILTIN_ST_MARKERS.has(id)).length
      : 0,
    strippedRpCount: compiled.strippedRpCount,
    conditionalInjectedIds: compiled.conditionalInjectedIds,
  };
}
