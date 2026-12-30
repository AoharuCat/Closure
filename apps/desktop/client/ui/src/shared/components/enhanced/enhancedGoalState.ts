import {
  hasExplicitR18Tag,
  isEnhancedGenerationArmed,
  resolveEffectiveRatingTrack,
  resolveEnhancedGenerationForTrack,
  toEnhancedPolicyTrack,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type EnhancedRuntimeGoal,
  type ModelConfig,
} from '@closure/shared-contracts';
import { getEnhancedGoalProcessMeta } from '../../api/enhancedGenerationRuntime';
import { canonicalProjectPath } from '../../store/canonicalProjectPath';

export const KNOWN_ENHANCED_GOAL_FAMILIES = new Set<string>([
  'write',
  'revise',
  'world-extraction',
  'setting-summary',
  'chat',
  'research',
]);

export function isChapterEnhancedGoalFamily(family: EnhancedRuntimeGoal['family']): boolean {
  return family === 'write' || family === 'revise';
}

export type EnhancedGoalStateInput = Omit<EnhancedRuntimeGoal, 'running'> & {
  running?: boolean;
};

export interface DerivedEnhancedGoalState {
  isCompleted: boolean;
  isCancelled: boolean;
  hasOriginalWorkflowPending: boolean;
  canContinueOriginalWorkflow: boolean;
  isRunning: boolean;
  isTerminalGoalIncompleteAfterEffects: boolean;
  isPaused: boolean;
  isTerminalFailed: boolean;
}

/**
 * Pure presentation classification for a public EnhancedRuntimeGoal snapshot.
 * Never mutates host `stage`, invents `goalKey`, or latches `canContinue`.
 */
export function deriveEnhancedGoalState(
  goal: EnhancedGoalStateInput,
  busy: 'continue' | 'cancel' | null = null,
): DerivedEnhancedGoalState {
  const isCompleted = goal.completed === true;
  const isCancelled = !isCompleted && goal.stage === 'cancelled';
  const hasOriginalWorkflowPending =
    isCompleted &&
    goal.stage !== 'cancelled' &&
    goal.originalWorkflowPending === true &&
    goal.publication === 'confirmed' &&
    (isChapterEnhancedGoalFamily(goal.family) || goal.family === 'research');
  const canContinueOriginalWorkflow =
    hasOriginalWorkflowPending && (goal.canContinue === true || busy === 'continue');
  const isRunning =
    !isCompleted && !isCancelled && goal.stage !== 'resource-paused' && goal.running === true;
  // Native persists `stage: 'resource-paused'` with `publication: 'confirmed'`,
  // `reasonCode: 'goal-incomplete'`, `canContinue: false` when confirmed effects
  // fail the final goal without a qualified revision continuation.
  const isTerminalGoalIncompleteAfterEffects =
    !isCompleted &&
    !isCancelled &&
    goal.running !== true &&
    goal.stage === 'resource-paused' &&
    goal.publication === 'confirmed' &&
    goal.reasonCode === 'goal-incomplete' &&
    goal.canContinue !== true &&
    busy !== 'continue';
  const isPaused =
    !isCompleted &&
    !isCancelled &&
    !isTerminalGoalIncompleteAfterEffects &&
    (goal.stage === 'resource-paused' ||
      (!isRunning && (goal.canContinue === true || busy === 'continue')));
  const isTerminalFailed = !isCompleted && !isCancelled && !isRunning && !isPaused;

  return {
    isCompleted,
    isCancelled,
    hasOriginalWorkflowPending,
    canContinueOriginalWorkflow,
    isRunning,
    isTerminalGoalIncompleteAfterEffects,
    isPaused,
    isTerminalFailed,
  };
}

export function isEnhancedGoalTerminal(
  goal: EnhancedGoalStateInput,
  busy: 'continue' | 'cancel' | null = null,
): boolean {
  const state = deriveEnhancedGoalState(goal, busy);
  return (
    (state.isCompleted && !state.hasOriginalWorkflowPending) ||
    state.isCancelled ||
    state.isTerminalFailed
  );
}

export function resolveEnhancedModelDisplayName(
  rawLabel: string | undefined,
  modelConfig: ModelConfig | null | undefined,
): string | null {
  if (!rawLabel) return null;
  const trimmed = rawLabel.trim();
  if (!trimmed) return null;
  const keys = modelConfig?.keys ?? [];
  const slashIdx = trimmed.indexOf('/');
  const maybeKeyId = slashIdx > 0 ? trimmed.slice(0, slashIdx) : null;
  const maybeModelId = slashIdx > 0 ? trimmed.slice(slashIdx + 1) : trimmed;

  for (const key of keys) {
    if (maybeKeyId && key.id !== maybeKeyId && key.name !== maybeKeyId) {
      continue;
    }
    const found = (key.models ?? []).find(
      (m) => m.id === maybeModelId || m.id === trimmed || m.alias === trimmed,
    );
    if (found) {
      return found.alias && found.alias.length > 0
        ? found.alias
        : key.name
          ? `${key.name} / ${found.id}`
          : found.id;
    }
  }
  return maybeModelId || trimmed;
}

export type EnhancedModeCapsuleState =
  'standby' | 'direct' | 'tvd' | 'tavern' | 'running-direct' | 'running-tvd' | 'running-tavern';

function normalizeProjectKeyForTrack(projectPath: string | null | undefined): string {
  return canonicalProjectPath(projectPath);
}

/**
 * Resolve the current UI project onto the simplified dual-track enhanced policy axis
 * (`'all_ages' | 'r18'`), strictly aligned with `resolveEffectiveRatingTrack` (Fail-Closed).
 */
export type ProjectDistributionProfile =
  'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';

type ProjectTrackMetaInput =
  | {
      path?: string;
      contentMode?: string;
      projectContentMode?: string;
      projectContentRating?: string;
      contentRating?: { r18?: boolean; mode?: string };
      tags?: readonly string[];
    }
  | null
  | undefined;

type ProjectWritingRulesMap = Record<
  string,
  { bookDistributionProfile?: string | null } | null | undefined
>;

function extractRawDistributionProfile(
  currentProject: ProjectTrackMetaInput,
  projectWritingRulesByPath?: ProjectWritingRulesMap,
): ProjectDistributionProfile | undefined {
  if (!currentProject) return undefined;
  const rawPath = currentProject.path ?? '';
  const normKey = normalizeProjectKeyForTrack(rawPath);
  const rules =
    (normKey ? projectWritingRulesByPath?.[normKey] : undefined) ??
    (rawPath ? projectWritingRulesByPath?.[rawPath] : undefined);
  const profileFromRules = rules?.bookDistributionProfile?.trim();
  const profileFromProject = [
    currentProject.projectContentMode,
    currentProject.contentMode,
    currentProject.contentRating?.mode,
  ]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim();
  const candidate = profileFromRules || profileFromProject;
  if (!candidate) return undefined;
  if (candidate === 'adult_native_r18' || candidate === 'r18' || candidate === 'adult_only') {
    return 'adult_native_r18';
  }
  if (candidate === 'dual_track_hybrid') return 'dual_track_hybrid';
  if (candidate === 'public_serialized' || candidate === 'all_ages') return 'public_serialized';
  return undefined;
}

export function resolveProjectDistributionProfile(
  currentProject: ProjectTrackMetaInput,
  projectWritingRulesByPath?: ProjectWritingRulesMap,
): ProjectDistributionProfile {
  if (!currentProject) return 'public_serialized';
  const explicit = extractRawDistributionProfile(currentProject, projectWritingRulesByPath);
  if (explicit) return explicit;
  return resolveProjectEnhancedPolicyTrack(currentProject, projectWritingRulesByPath) === 'r18'
    ? 'adult_native_r18'
    : 'public_serialized';
}

export function resolveProjectEnhancedPolicyTrack(
  currentProject: ProjectTrackMetaInput,
  projectWritingRulesByPath?: ProjectWritingRulesMap,
  options?: { chapterDistributionMode?: string | null },
): EnhancedPolicyTrack {
  if (!currentProject) return 'all_ages';
  const bookDistributionProfile = extractRawDistributionProfile(
    currentProject,
    projectWritingRulesByPath,
  );
  const legacyBookAllowAdult =
    !bookDistributionProfile &&
    Boolean(
      currentProject.contentRating?.r18 === true ||
        currentProject.projectContentRating === 'r18' ||
        hasExplicitR18Tag(currentProject.tags, currentProject.projectContentRating),
    );
  const decision = resolveEffectiveRatingTrack({
    bookDistributionProfile,
    chapterDistributionMode: options?.chapterDistributionMode,
    legacyBookAllowAdult,
    inProjectContext: true,
  });
  return toEnhancedPolicyTrack(decision.track);
}

function isConfigEnhancedArmed(config: NonNullable<ModelConfig['enhancedGeneration']>): boolean {
  if (config.sexAuto && config.violenceAuto) return isEnhancedGenerationArmed(config);
  return Boolean(config.manualEnabled || config.sexAuto?.enabled || config.violenceAuto?.enabled);
}

export function deriveEnhancedModeCapsuleState(
  modelConfig: ModelConfig | null | undefined,
  activeGoals: readonly EnhancedGoalStateInput[] = [],
  track: EnhancedPolicyTrack | EffectiveRatingTrack = 'all_ages',
): EnhancedModeCapsuleState {
  const policyTrack = toEnhancedPolicyTrack(track);
  const rawEnh = modelConfig?.enhancedGeneration;
  const resolvedEnh = rawEnh ? resolveEnhancedGenerationForTrack(rawEnh, policyTrack) : undefined;
  const liveGoal = activeGoals.find((g) => {
    const s = deriveEnhancedGoalState(g, null);
    return s.isRunning || s.isPaused;
  });
  if (liveGoal) {
    const meta = getEnhancedGoalProcessMeta(liveGoal as EnhancedRuntimeGoal);
    if ((meta.executionMode as string | undefined) === 'tavern-compat') return 'running-tavern';
    if (meta.executionMode === 'tvd' || liveGoal.stage === 'tvd' || liveGoal.stage === 'validating')
      return 'running-tvd';
    if (meta.executionMode === 'tagged-direct' || liveGoal.stage === 'tagged')
      return 'running-direct';
    const mode = resolvedEnh?.executionMode ?? 'tvd';
    return mode === 'tavern-compat'
      ? 'running-tavern'
      : mode === 'tagged-direct'
        ? 'running-direct'
        : 'running-tvd';
  }
  if (!resolvedEnh) return 'standby';
  const resolvedMode = resolvedEnh.executionMode ?? 'tvd';
  const hasDirectTarget = Boolean(
    resolvedEnh.directModel ||
      (resolvedEnh.taggedRetry?.enabled && resolvedEnh.taggedRetry.models.length > 0) ||
      (resolvedEnh.tvdModel?.mode === 'specific' && resolvedEnh.tvdModel.model) ||
      (resolvedEnh.tvdModel?.mode === 'tagged' && resolvedEnh.tvdModel.models.length > 0),
  );
  const hasAnyTarget = Boolean(
    resolvedEnh.evaluator || hasDirectTarget || resolvedMode === 'tavern-compat',
  );
  const explicitlyArmed = isConfigEnhancedArmed(resolvedEnh);
  // All-ages projects remain calm neutral `standby` unless manual or auto S/V rules are explicitly enabled.
  // R18 projects surface active TVD / Direct / Tavern mode when `r18TagDirectTrigger` (with usable target) or explicit rules are on.
  const activeForTrack =
    policyTrack === 'r18'
      ? explicitlyArmed || (resolvedEnh.r18TagDirectTrigger && hasAnyTarget)
      : explicitlyArmed;
  if (!activeForTrack) return 'standby';
  if (resolvedMode === 'tavern-compat') return 'tavern';
  if (resolvedMode === 'tagged-direct') return 'direct';
  return 'tvd';
}

export const OPEN_WORKBENCH_TASK_CAPSULE_EVENT = 'closure:open-workbench-task-capsule';
export const SCROLL_WRITING_PHASE_TOP_EVENT = 'closure:scroll-writing-phase-top';

let pendingScrollWritingPhaseTop = false;

export function requestOpenWorkbenchTaskCapsule(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(OPEN_WORKBENCH_TASK_CAPSULE_EVENT));
}

export function requestScrollWritingPhaseTop(): void {
  pendingScrollWritingPhaseTop = true;
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SCROLL_WRITING_PHASE_TOP_EVENT));
}

export function consumePendingScrollWritingPhaseTop(): boolean {
  if (!pendingScrollWritingPhaseTop) return false;
  pendingScrollWritingPhaseTop = false;
  return true;
}

/**
 * Resolve the owning parent session ID for a chapter enhanced goal whose `goalKey`
 * encodes `chapter:{"sessionId":"<parentSid>","runId":"..."}` while `operation.sessionId`
 * points at a child chain session. Falls back to `goal.ref.operation.sessionId`.
 */
export function resolveEnhancedGoalParentSessionId(goal: Pick<EnhancedRuntimeGoal, 'ref'>): string {
  const goalKey = goal.ref.goalKey;
  if (typeof goalKey === 'string' && goalKey.startsWith('chapter:')) {
    try {
      const parsed = JSON.parse(goalKey.slice('chapter:'.length)) as { sessionId?: unknown };
      if (typeof parsed?.sessionId === 'string' && parsed.sessionId.trim().length > 0) {
        return parsed.sessionId.trim();
      }
    } catch {
      // Malformed goalKey falls back to operation.sessionId.
    }
  }
  return goal.ref.operation.sessionId;
}

/**
 * Check whether an enhanced runtime goal belongs to `sessionId`, accounting for chapter goals
 * whose `goalKey` references the parent session while `operation.sessionId` is a child session.
 */
export function doesEnhancedGoalMatchSession(
  goal: Pick<EnhancedRuntimeGoal, 'family' | 'ref'>,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false;
  if (sessionId === '*') return true;
  if (goal.ref.operation.sessionId === sessionId) return true;
  if (isChapterEnhancedGoalFamily(goal.family)) {
    return resolveEnhancedGoalParentSessionId(goal) === sessionId;
  }
  return false;
}

export interface EnhancedGoalNavigationActions {
  setActivePage?: (
    page: 'overview' | 'setting' | 'outline' | 'writing' | 'materials' | 'craft',
  ) => void;
  setWritingView?: (view: 'manuscript' | 'run') => void;
  setAgentExpanded?: (expanded: boolean) => void;
  setAgentPanelOpen?: (open: boolean) => void;
  setSelectedChainSessionId?: (sid: string | null) => void;
  showSourceUpdates?: (mode: 'detail' | 'batch', chapterId?: string) => void;
  diRequestOpenWorkbench?: (opts?: {
    mode?: 'inquiry' | 'read' | 'legacy';
    runId?: string;
  }) => void;
  switchAgentSession?: (sid: string) => Promise<void> | void;
  openTaskCapsule?: () => void;
  agentSessionId?: string | null;
}

/**
 * Route the author to the exact business workspace that owns the enhanced goal.
 */
export function navigateToEnhancedGoalWorkspace(
  goal: Pick<EnhancedRuntimeGoal, 'family' | 'ref'>,
  actions: EnhancedGoalNavigationActions,
): void {
  if (isChapterEnhancedGoalFamily(goal.family)) {
    const parentSessionId = resolveEnhancedGoalParentSessionId(goal);
    actions.setActivePage?.('writing');
    actions.setWritingView?.('run');
    actions.setAgentExpanded?.(false);
    actions.setSelectedChainSessionId?.(parentSessionId);
    if (
      parentSessionId &&
      actions.agentSessionId &&
      actions.agentSessionId !== parentSessionId &&
      actions.switchAgentSession
    ) {
      void actions.switchAgentSession(parentSessionId);
    }
    requestScrollWritingPhaseTop();
    return;
  }
  if (goal.family === 'world-extraction') {
    actions.setActivePage?.('writing');
    actions.showSourceUpdates?.('batch');
    return;
  }
  if (goal.family === 'setting-summary') {
    actions.setAgentPanelOpen?.(true);
    if (actions.openTaskCapsule) {
      actions.openTaskCapsule();
    } else {
      requestOpenWorkbenchTaskCapsule();
    }
    return;
  }
  if (goal.family === 'research') {
    actions.setAgentPanelOpen?.(true);
    actions.diRequestOpenWorkbench?.({ mode: 'inquiry' });
    return;
  }
  // Default / 'chat': open AgentPanel and keep current page.
  actions.setAgentPanelOpen?.(true);
  if (
    goal.ref.operation.sessionId &&
    actions.agentSessionId &&
    actions.agentSessionId !== goal.ref.operation.sessionId &&
    actions.switchAgentSession
  ) {
    void actions.switchAgentSession(goal.ref.operation.sessionId);
  }
}
