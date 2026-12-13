/** 「模型分工」页共享纯函数与静态表（思考能力、协议注入合法性、回退链回显、CLI 选项源）。 */
import type {
  ModelConfig,
  ApiKeyEntry,
  CliCapabilities,
  DecisionRoutingConfig,
  GeminiThinkingFamily,
  ModelLimits,
  ModelProtocol,
  ModelRef,
  ProviderTag,
  SlotAssignment,
  SlotFallbackEntry,
  TaskModelSlot,
  ThinkingKind,
  UnifiedLevel,
  EnhancedAllAgesTrackPolicy,
  EnhancedExecutionMode,
  EnhancedGenerationConfig,
  EnhancedPolicyTrack,
  EnhancedR18TrackPolicy,
} from '@closure/shared-contracts';
import {
  classifyGeminiThinkingFamily,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  isCliProtocol,
  isGoogleProtocol,
  resolveGoogleThinkingConfig,
  resolveModelInfo,
  resolveModelInfoWithDefaults,
  THINKING_PROFILES,
  decisionRoutingConfigIssues,
  decisionRoutingConfigSchema,
  enhancedGenerationConfigSchema,
  enhancedGenerationConfigIssues,
  resolveEnhancedGenerationForTrack,
} from '@closure/shared-contracts';
import { listNovelTextModelRefs } from '../../shared/model/novelModel';
import { PROTOCOL_LABEL_KEYS } from './providerLabels';
import type { CliModelDiscoveries } from './useCliModelDiscovery';

const HARD_CLI_UNAVAILABLE_DETAIL_RE =
  /^(?:cli-provider-not-installed(?::|$)|cli-tool-isolation-qualification-required$|cli-login-required$|cli-auth-|claude-cli-auth-|cli-native-auth-)/i;

/** 过滤明确未安装/未认证/硬故障 CLI，保留尚未探测、瞬态失败或已桥授权的已保存 CLI 条目。 */
export function isCliKeyAuthenticatedForAssignment(
  key: ApiKeyEntry,
  discoveries?: CliModelDiscoveries,
  options?: { bridgeAuthorized?: boolean },
): boolean {
  if (!isCliProtocol(key.protocol)) return true;
  const discovery = discoveries?.[key.id];
  if (!discovery || discovery.protocol !== key.protocol) return true;
  if (discovery.status === 'ready' || discovery.status === 'catalog') return true;
  if (discovery.status === 'unavailable') {
    const detail = (discovery.detail ?? '').trim();
    if (detail && HARD_CLI_UNAVAILABLE_DETAIL_RE.test(detail)) return false;
    if (!detail || detail === 'cli-catalog-discovery-failed') return true;
    return key.protocol === 'antigravity-cli' && options?.bridgeAuthorized === true;
  }
  if (
    key.protocol === 'antigravity-cli' &&
    options?.bridgeAuthorized === true &&
    discovery.status === 'not-authenticated'
  ) {
    return true;
  }
  return false;
}

/** Only the requested connection/model's reported capability face may configure a CLI. */
export function cliModelCapabilities(
  key: ApiKeyEntry | undefined,
  modelId: string,
  discoveries: CliModelDiscoveries,
): CliCapabilities | undefined {
  if (!key || !isCliProtocol(key.protocol)) return undefined;
  const result = discoveries[key.id];
  if (
    !result ||
    result.protocol !== key.protocol ||
    !['ready', 'catalog', 'not-authenticated'].includes(result.status)
  )
    return undefined;
  const model = result.models.find((entry) => entry.id === modelId);
  return model?.availability !== 'unavailable' ? model?.capabilities : undefined;
}

export function retrievalModelKeys(
  keys: readonly ApiKeyEntry[],
  capability: 'embedding' | 'rerank' | 'vision',
  discoveries: CliModelDiscoveries,
  bridgeAuthorized = false,
): ApiKeyEntry[] {
  return keys.flatMap((key) => {
    if (key.decision) return [];
    if (key.protocol === 'codex-cli') return [];
    if (!isCliProtocol(key.protocol)) return [key];
    // No CLI embedding/rerank contract exists. Text membership cannot admit those requests.
    if (capability !== 'vision') return [];
    if (!isCliKeyAuthenticatedForAssignment(key, discoveries, { bridgeAuthorized })) return [];
    const models = key.models.filter((model) => {
      const capabilities = cliModelCapabilities(key, model.id, discoveries);
      if (!capabilities) return false;
      const vision = resolveModelInfoWithDefaults(model.id, model.defaults).vision;
      return vision === true || (vision === undefined && capabilities.vision === true);
    });
    return models.length > 0 ? [{ ...key, models }] : [];
  });
}

export type RolesT = (key: string, vars?: Record<string, string | number>) => string;

/** Detached settings draft only; native operations keep their own frozen settings. */
export function enhancedGenerationDraft(config: ModelConfig): EnhancedGenerationConfig {
  return config.enhancedGeneration
    ? enhancedGenerationConfigSchema.parse(structuredClone(config.enhancedGeneration))
    : structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG);
}

export type EnhancedGenerationDraftIssue = { path: readonly PropertyKey[]; message: string };
export type EnhancedGenerationDraftValidation =
  | { ok: true; value: EnhancedGenerationConfig | undefined; issues: readonly [] }
  | { ok: false; issues: readonly EnhancedGenerationDraftIssue[] };

export function validateEnhancedGenerationDraft(
  config: ModelConfig,
  value: unknown,
): EnhancedGenerationDraftValidation {
  if (value === undefined) return { ok: true, value: undefined, issues: [] };
  const parsed = enhancedGenerationConfigSchema.safeParse(value);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues };
  const issues = enhancedGenerationConfigIssues(parsed.data, config.keys);
  return issues.length
    ? { ok: false, issues: issues.map((message) => ({ path: ['enhancedGeneration'], message })) }
    : { ok: true, value: parsed.data, issues: [] };
}

/** Explicit reset writes shared all-off defaults: IPC omission would preserve the saved setting. */
export function withEnhancedGeneration(
  config: ModelConfig,
  value: EnhancedGenerationConfig | undefined,
): ModelConfig {
  return {
    ...config,
    enhancedGeneration:
      value === undefined
        ? structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG)
        : structuredClone(value),
  };
}

export type EnhancedOccupiedRole =
  | 'directModel'
  | 'classifier'
  | 'evaluator'
  | 'taggedRetry'
  | 'tvdModel';

const ENHANCED_ROLE_ORDER: readonly EnhancedOccupiedRole[] = [
  'directModel',
  'classifier',
  'evaluator',
  'taggedRetry',
  'tvdModel',
];

export const ENHANCED_ROLE_LABEL_KEYS: Record<EnhancedOccupiedRole, string> = {
  directModel: 'modelRoles.enhancedRoleDirectModel',
  classifier: 'modelRoles.enhancedRoleClassifier',
  evaluator: 'modelRoles.enhancedRoleEvaluator',
  taggedRetry: 'modelRoles.enhancedRoleTaggedRetry',
  tvdModel: 'modelRoles.enhancedRoleTvdModel',
};

export function findEnhancedOccupiedRoles(
  issues: readonly EnhancedGenerationDraftIssue[],
): EnhancedOccupiedRole[] {
  const found = new Set<EnhancedOccupiedRole>();
  for (const issue of issues) {
    const colon = issue.message.indexOf(':');
    if (colon > 0) {
      const prefix = issue.message.slice(0, colon).trim() as EnhancedOccupiedRole;
      if (prefix in ENHANCED_ROLE_LABEL_KEYS) {
        found.add(prefix);
      }
    }
    const pathHead = String(issue.path[0] ?? '') as EnhancedOccupiedRole;
    if (pathHead in ENHANCED_ROLE_LABEL_KEYS) {
      found.add(pathHead);
    }
  }
  return ENHANCED_ROLE_ORDER.filter((role) => found.has(role));
}

export function formatEnhancedGenerationRejection(
  issues: readonly EnhancedGenerationDraftIssue[],
  t: RolesT,
): string {
  const roles = findEnhancedOccupiedRoles(issues);
  if (roles.length === 0) {
    return t('modelRoles.enhancedGenerationInvalid');
  }
  const sepRaw = t('modelRoles.enhancedRoleSeparator');
  const sep = sepRaw === 'modelRoles.enhancedRoleSeparator' ? ', ' : sepRaw;
  const roleLabels = roles.map((role) => t(ENHANCED_ROLE_LABEL_KEYS[role]));
  const detailed = t('modelRoles.enhancedGenerationInvalidRoles', {
    roles: roleLabels.join(sep),
  });
  if (detailed !== 'modelRoles.enhancedGenerationInvalidRoles' && !detailed.includes('{roles}')) {
    return detailed;
  }
  return t('modelRoles.enhancedGenerationInvalid');
}

export function extractAllAgesTrackPolicy(
  config: EnhancedGenerationConfig,
): EnhancedAllAgesTrackPolicy {
  const resolved = resolveEnhancedGenerationForTrack(config, 'all_ages');
  return {
    manualEnabled: resolved.manualEnabled,
    sexAuto: { ...resolved.sexAuto },
    violenceAuto: { ...resolved.violenceAuto },
    executionMode: resolved.executionMode,
    postGenerationTagging: resolved.postGenerationTagging,
    safetyRefusalFallback: resolved.safetyRefusalFallback,
    ...(resolved.tavernEscalationFallback !== undefined
      ? { tavernEscalationFallback: resolved.tavernEscalationFallback }
      : {}),
  };
}

export function extractR18TrackPolicy(config: EnhancedGenerationConfig): EnhancedR18TrackPolicy {
  const resolved = resolveEnhancedGenerationForTrack(config, 'r18');
  return {
    r18TagDirectTrigger: resolved.r18TagDirectTrigger,
    manualEnabled: resolved.manualEnabled,
    sexAuto: { ...resolved.sexAuto },
    violenceAuto: { ...resolved.violenceAuto },
    executionMode: resolved.executionMode,
    postGenerationTagging: resolved.postGenerationTagging,
    safetyRefusalFallback: resolved.safetyRefusalFallback,
    ...(resolved.tavernEscalationFallback !== undefined
      ? { tavernEscalationFallback: resolved.tavernEscalationFallback }
      : {}),
  };
}

export function applyEnhancedTrackPatch(
  draft: EnhancedGenerationConfig,
  track: EnhancedPolicyTrack,
  patch: Partial<EnhancedR18TrackPolicy>,
): EnhancedGenerationConfig {
  const currentAllAges = extractAllAgesTrackPolicy(draft);
  const currentR18 = extractR18TrackPolicy(draft);
  const nextAllAgesFallback =
    track === 'all_ages'
      ? 'tavernEscalationFallback' in patch
        ? patch.tavernEscalationFallback
        : currentAllAges.tavernEscalationFallback
      : currentAllAges.tavernEscalationFallback;
  const nextR18Fallback =
    track === 'r18'
      ? 'tavernEscalationFallback' in patch
        ? patch.tavernEscalationFallback
        : currentR18.tavernEscalationFallback
      : currentR18.tavernEscalationFallback;
  const nextAllAges: EnhancedAllAgesTrackPolicy =
    track === 'all_ages'
      ? {
          manualEnabled: patch.manualEnabled ?? currentAllAges.manualEnabled,
          sexAuto: patch.sexAuto ? { ...patch.sexAuto } : { ...currentAllAges.sexAuto },
          violenceAuto: patch.violenceAuto
            ? { ...patch.violenceAuto }
            : { ...currentAllAges.violenceAuto },
          executionMode: patch.executionMode ?? currentAllAges.executionMode,
          postGenerationTagging:
            patch.postGenerationTagging ?? currentAllAges.postGenerationTagging,
          safetyRefusalFallback:
            patch.safetyRefusalFallback ?? currentAllAges.safetyRefusalFallback,
          ...(nextAllAgesFallback !== undefined
            ? { tavernEscalationFallback: nextAllAgesFallback }
            : {}),
        }
      : currentAllAges;
  const nextR18: EnhancedR18TrackPolicy =
    track === 'r18'
      ? {
          r18TagDirectTrigger: patch.r18TagDirectTrigger ?? currentR18.r18TagDirectTrigger,
          manualEnabled: patch.manualEnabled ?? currentR18.manualEnabled,
          sexAuto: patch.sexAuto ? { ...patch.sexAuto } : { ...currentR18.sexAuto },
          violenceAuto: patch.violenceAuto
            ? { ...patch.violenceAuto }
            : { ...currentR18.violenceAuto },
          executionMode: patch.executionMode ?? currentR18.executionMode,
          postGenerationTagging: patch.postGenerationTagging ?? currentR18.postGenerationTagging,
          safetyRefusalFallback: patch.safetyRefusalFallback ?? currentR18.safetyRefusalFallback,
          ...(nextR18Fallback !== undefined ? { tavernEscalationFallback: nextR18Fallback } : {}),
        }
      : currentR18;
  const edited = track === 'all_ages' ? nextAllAges : nextR18;
  const nextDraft: EnhancedGenerationConfig = {
    ...draft,
    manualEnabled: edited.manualEnabled,
    sexAuto: { ...edited.sexAuto },
    violenceAuto: { ...edited.violenceAuto },
    executionMode: edited.executionMode,
    r18TagDirectTrigger: nextR18.r18TagDirectTrigger,
    postGenerationTagging: edited.postGenerationTagging,
    safetyRefusalFallback: edited.safetyRefusalFallback,
    tracks: { allAges: nextAllAges, r18: nextR18 },
  };
  if (edited.tavernEscalationFallback !== undefined) {
    nextDraft.tavernEscalationFallback = edited.tavernEscalationFallback;
  } else {
    delete nextDraft.tavernEscalationFallback;
  }
  return nextDraft;
}

export type EnhancedOverallState = 'forced' | 'standby' | 'not-armed';
export type EnhancedFeatureReadiness = 'ready' | 'missing-target' | 'off';

export type EnhancedMissingItem = {
  code: 'direct' | 'evaluator' | 'classifier';
  labelKey: string;
  jumpTab: 'api' | 'local';
};

export type EnhancedReadinessReport = {
  overallState: EnhancedOverallState;
  executionMode: EnhancedExecutionMode;
  allAgesExecutionMode: EnhancedExecutionMode;
  r18ExecutionMode: EnhancedExecutionMode;
  hasValidDirectTarget: boolean;
  hasValidEvaluator: boolean;
  hasValidClassifier: boolean;
  hasAnyDecisionModel: boolean;
  hasAnyTaggedTextModel: boolean;
  r18Status: EnhancedFeatureReadiness;
  safetyFallbackStatus: EnhancedFeatureReadiness;
  autoRatingStatus: EnhancedFeatureReadiness;
  r18ReadyForAdultMode: boolean;
  missingItems: EnhancedMissingItem[];
};

export function evaluateEnhancedReadiness(
  config: ModelConfig,
  draft?: EnhancedGenerationConfig,
  cliDiscoveries?: CliModelDiscoveries,
  bridgeAuthorized = false,
): EnhancedReadinessReport {
  const effective = draft ?? enhancedGenerationDraft(config);
  const allAges = resolveEnhancedGenerationForTrack(effective, 'all_ages');
  const r18 = resolveEnhancedGenerationForTrack(effective, 'r18');
  const allAgesExecutionMode = allAges.executionMode ?? 'tvd';
  const r18ExecutionMode = r18.executionMode ?? 'tvd';
  const executionMode = r18ExecutionMode;
  const decisionOptions = buildEnhancedModelOptions(
    config,
    'decision',
    cliDiscoveries,
    bridgeAuthorized,
  );
  const taggedOptions = buildEnhancedModelOptions(
    config,
    'tagged',
    cliDiscoveries,
    bridgeAuthorized,
  );
  const textOptions = buildEnhancedModelOptions(config, 'text', cliDiscoveries, bridgeAuthorized);
  const decisionSet = new Set(decisionOptions.map((o) => o.value));
  const taggedSet = new Set(taggedOptions.map((o) => o.value));
  const textSet = new Set(textOptions.map((o) => o.value));

  const hasValidEvaluator = Boolean(
    effective.evaluator && decisionSet.has(refValue(effective.evaluator)),
  );
  const hasValidClassifier = Boolean(
    effective.classifier && decisionSet.has(refValue(effective.classifier)),
  );
  const hasValidDirectModel = Boolean(
    effective.directModel && textSet.has(refValue(effective.directModel)),
  );
  const hasValidTaggedRetry =
    effective.taggedRetry.enabled &&
    effective.taggedRetry.models.some((m) => taggedSet.has(refValue(m)));
  const hasValidTvdSpecific =
    effective.tvdModel.mode === 'specific' && textSet.has(refValue(effective.tvdModel.model));
  const hasValidTvdTagged =
    effective.tvdModel.mode === 'tagged' &&
    effective.tvdModel.models.some((m) => taggedSet.has(refValue(m)));
  const hasValidDirectTarget =
    hasValidDirectModel || hasValidTaggedRetry || hasValidTvdSpecific || hasValidTvdTagged;

  const requiresDirectFor = (trackCfg: EnhancedGenerationConfig) => {
    const mode = trackCfg.executionMode ?? 'tvd';
    return (
      mode === 'tagged-direct' ||
      (mode === 'tavern-compat' && trackCfg.tavernEscalationFallback === 'tagged-direct')
    );
  };
  const requiresEvaluatorFor = (trackCfg: EnhancedGenerationConfig) => {
    const mode = trackCfg.executionMode ?? 'tvd';
    return (
      mode === 'tvd' || (mode === 'tavern-compat' && trackCfg.tavernEscalationFallback === 'tvd')
    );
  };
  const hasAnyTextModel = textOptions.length > 0;
  const executionTargetReadyFor = (trackCfg: EnhancedGenerationConfig) => {
    const mode = trackCfg.executionMode ?? 'tvd';
    if (mode === 'tavern-compat') {
      if (trackCfg.tavernEscalationFallback === 'tagged-direct') return hasValidDirectTarget;
      if (trackCfg.tavernEscalationFallback === 'tvd')
        return hasValidEvaluator || hasValidDirectTarget;
      return hasAnyTextModel;
    }
    return mode === 'tagged-direct'
      ? hasValidDirectTarget
      : hasValidEvaluator || hasValidDirectTarget;
  };

  const r18Status: EnhancedFeatureReadiness = !r18.r18TagDirectTrigger
    ? 'off'
    : executionTargetReadyFor(r18)
      ? 'ready'
      : 'missing-target';

  const anySafetyEnabled = allAges.safetyRefusalFallback || r18.safetyRefusalFallback;
  const safetyFallbackReady =
    (!allAges.safetyRefusalFallback || executionTargetReadyFor(allAges)) &&
    (!r18.safetyRefusalFallback || executionTargetReadyFor(r18));
  const safetyFallbackStatus: EnhancedFeatureReadiness = !anySafetyEnabled
    ? 'off'
    : safetyFallbackReady
      ? 'ready'
      : 'missing-target';

  const allAgesAutoEnabled = allAges.sexAuto.enabled || allAges.violenceAuto.enabled;
  const r18AutoEnabled = r18.sexAuto.enabled || r18.violenceAuto.enabled;
  const autoEnabled = allAgesAutoEnabled || r18AutoEnabled;
  const autoReadyFor = (trackCfg: EnhancedGenerationConfig) => {
    if (!hasValidClassifier) return false;
    const mode = trackCfg.executionMode ?? 'tvd';
    if (mode === 'tavern-compat') {
      if (trackCfg.tavernEscalationFallback === 'tagged-direct') return hasValidDirectTarget;
      if (trackCfg.tavernEscalationFallback === 'tvd') return hasValidEvaluator;
      return hasAnyTextModel;
    }
    return mode === 'tagged-direct' ? hasValidDirectTarget : hasValidEvaluator;
  };
  const autoRatingReady =
    (!allAgesAutoEnabled || autoReadyFor(allAges)) && (!r18AutoEnabled || autoReadyFor(r18));
  const autoRatingStatus: EnhancedFeatureReadiness = !autoEnabled
    ? 'off'
    : autoRatingReady
      ? 'ready'
      : 'missing-target';

  const forcedReadyFor = (trackCfg: EnhancedGenerationConfig) => {
    if (!trackCfg.manualEnabled) return false;
    const mode = trackCfg.executionMode ?? 'tvd';
    if (mode === 'tavern-compat') {
      if (trackCfg.tavernEscalationFallback === 'tagged-direct') return hasValidDirectTarget;
      if (trackCfg.tavernEscalationFallback === 'tvd') return hasValidEvaluator;
      return hasAnyTextModel;
    }
    return mode === 'tagged-direct' ? hasValidDirectTarget : hasValidEvaluator;
  };
  const forcedReady = forcedReadyFor(allAges) || forcedReadyFor(r18);
  const overallState: EnhancedOverallState = forcedReady
    ? 'forced'
    : r18Status === 'ready' || safetyFallbackStatus === 'ready' || autoRatingStatus === 'ready'
      ? 'standby'
      : 'not-armed';

  const missingItems: EnhancedMissingItem[] = [];
  if ((requiresDirectFor(allAges) || requiresDirectFor(r18)) && !hasValidDirectTarget) {
    missingItems.push({
      code: 'direct',
      labelKey: 'modelRoles.enhancedReadinessMissingDirect',
      jumpTab: 'api',
    });
  }
  if ((requiresEvaluatorFor(allAges) || requiresEvaluatorFor(r18)) && !hasValidEvaluator) {
    missingItems.push({
      code: 'evaluator',
      labelKey: 'modelRoles.enhancedReadinessMissingEvaluator',
      jumpTab: 'local',
    });
  }
  if (autoEnabled && !hasValidClassifier) {
    missingItems.push({
      code: 'classifier',
      labelKey: 'modelRoles.enhancedReadinessMissingClassifier',
      jumpTab: 'local',
    });
  }

  return {
    overallState,
    executionMode,
    allAgesExecutionMode,
    r18ExecutionMode,
    hasValidDirectTarget,
    hasValidEvaluator,
    hasValidClassifier,
    hasAnyDecisionModel: decisionOptions.length > 0,
    hasAnyTaggedTextModel: taggedOptions.length > 0,
    r18Status,
    safetyFallbackStatus,
    autoRatingStatus,
    r18ReadyForAdultMode: forcedReadyFor(r18) || r18Status === 'ready',
    missingItems,
  };
}

export type SettingsModelTab = 'api' | 'local';
type ModelTabJumpListener = (tab: SettingsModelTab) => void;
const modelTabJumpListeners = new Set<ModelTabJumpListener>();
let pendingModelTabJump: SettingsModelTab | null = null;
let pendingEnhancedFocus = false;

export function requestSettingsModelTabJump(tab: SettingsModelTab): boolean {
  if (modelTabJumpListeners.size > 0) {
    for (const listener of modelTabJumpListeners) listener(tab);
    return true;
  }
  pendingModelTabJump = tab;
  return false;
}

export function subscribeSettingsModelTabJump(listener: ModelTabJumpListener): () => void {
  modelTabJumpListeners.add(listener);
  return () => {
    modelTabJumpListeners.delete(listener);
  };
}

export function consumePendingSettingsModelTabJump(): SettingsModelTab | null {
  const tab = pendingModelTabJump;
  pendingModelTabJump = null;
  return tab;
}

export function requestEnhancedGenerationFocus(): void {
  pendingEnhancedFocus = true;
}

export function consumePendingEnhancedGenerationFocus(): boolean {
  const value = pendingEnhancedFocus;
  pendingEnhancedFocus = false;
  return value;
}

export function decisionRoutingDraft(config: ModelConfig): DecisionRoutingConfig {
  return decisionRoutingConfigSchema.parse(structuredClone(config.decisionRouting ?? {}));
}

export type DecisionRoutingDraftValidation =
  | { ok: true; value: DecisionRoutingConfig | undefined; issues: readonly [] }
  | { ok: false; issues: readonly EnhancedGenerationDraftIssue[] };

export function validateDecisionRoutingDraft(
  config: ModelConfig,
  value: unknown,
): DecisionRoutingDraftValidation {
  if (value === undefined) return { ok: true, value: undefined, issues: [] };
  const parsed = decisionRoutingConfigSchema.safeParse(value);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues };
  const issues = decisionRoutingConfigIssues(parsed.data, config.keys);
  return issues.length
    ? { ok: false, issues: issues.map((message) => ({ path: ['decisionRouting'], message })) }
    : { ok: true, value: parsed.data, issues: [] };
}

export function withDecisionRouting(
  config: ModelConfig,
  value: DecisionRoutingConfig | undefined,
): ModelConfig {
  return {
    ...config,
    decisionRouting:
      value === undefined ? decisionRoutingConfigSchema.parse({}) : structuredClone(value),
  };
}

export function buildEnhancedModelOptions(
  config: ModelConfig,
  kind: 'decision' | 'tagged' | 'text',
  cliDiscoveries?: CliModelDiscoveries,
  bridgeAuthorized = false,
): Array<{ value: string; label: string; ref: ModelRef; providerTag?: ProviderTag }> {
  return config.keys.flatMap((key) => {
    if (
      kind === 'decision'
        ? !key.decision
        : !!key.decision || (kind === 'tagged' && !key.providerTag)
    )
      return [];
    if (
      kind !== 'decision' &&
      !isCliKeyAuthenticatedForAssignment(key, cliDiscoveries, { bridgeAuthorized })
    )
      return [];
    return key.models
      .filter(
        (model) =>
          model.enabled && model.capability === (kind === 'decision' ? 'decision' : 'text'),
      )
      .map((model) => ({
        value: refValue({ keyId: key.id, modelId: model.id }),
        label: `${key.name} · ${model.alias}`,
        ref: { keyId: key.id, modelId: model.id },
        ...(key.providerTag ? { providerTag: key.providerTag } : {}),
      }));
  });
}

export type SlotDef = { slot: TaskModelSlot; labelKey: string; descKey: string };

/**
 * 写作流程各环节（C3.2 任务型路由 + 09-13 R1b 审核族细档）。标签沿用 `settings.taskSlot*`
 * （下拉的可访问名称 = 环节名，测试与旧页一致）；一句话说明是本页新文案。细档保持「自动」
 * 时回落 review-judge（taskModelRouting TASK_SLOT_FALLBACK 单源）。
 */
function def(slot: TaskModelSlot, labelKey: string): SlotDef {
  return { slot, labelKey: `settings.${labelKey}`, descKey: `modelRoles.slotDesc.${slot}` };
}

export const DIALOGUE_SLOTS: readonly SlotDef[] = [
  def('dialogue', 'taskSlotDialogue'),
  def('dispatch', 'taskSlotDispatch'),
];
export const WRITING_SLOTS: readonly SlotDef[] = [
  def('writer-selfcheck', 'taskSlotWriterSelfcheck'),
  def('writer-draft', 'taskSlotWriterDraft'),
  def('extraction', 'taskSlotExtraction'),
];
export const REVIEW_MAIN_SLOT: SlotDef = def('review-judge', 'taskSlotReviewJudge');
export const REVIEW_FINE_SLOTS: readonly SlotDef[] = [
  def('plan-review', 'taskSlotPlanReview'),
  def('multi-review', 'taskSlotMultiReview'),
  def('route-judge', 'taskSlotRouteJudge'),
  def('revision-guard', 'taskSlotRevisionGuard'),
];

export const PRIMARY_TASK_SLOTS: readonly TaskModelSlot[] = [
  'dialogue',
  'dispatch',
  'writer-selfcheck',
  'writer-draft',
  'extraction',
  'review-judge',
];

/**
 * 首次保存有效聊天供应商（API 或已认证 CLI，且至少启用 1 个文本模型）时：
 * 若主写作 / Agent 核心角色槽位仍处于完全空白未指派状态，自动用该供应商的首个启用文本模型填充空白主槽位；
 * 任何已有指派或已接入过其他有效聊天供应商的配置一律原样保留、绝不覆盖。
 */
export function autoFillBlankPrimaryTaskSlots(
  config: ModelConfig,
  savedKey: ApiKeyEntry,
  options?: { cliReady?: boolean; previousKeys?: readonly ApiKeyEntry[] },
): ModelConfig {
  if (savedKey.decision || savedKey.protocol === 'codex-cli') return config;
  if (isCliProtocol(savedKey.protocol) && options?.cliReady !== true) return config;
  const firstEnabledText = savedKey.models.find((m) => m.enabled && m.capability === 'text');
  if (!firstEnabledText) return config;

  const hadEnabledChatProviderBefore = (options?.previousKeys ?? []).some(
    (k) =>
      k.id !== savedKey.id &&
      !k.decision &&
      k.protocol !== 'codex-cli' &&
      k.models.some((m) => m.enabled && m.capability === 'text'),
  );
  if (hadEnabledChatProviderBefore || config.activePreset) return config;

  const existingTaskModels = config.taskModels ?? {};
  const allPrimaryBlank = PRIMARY_TASK_SLOTS.every((slot) => !existingTaskModels[slot]);
  if (!allPrimaryBlank) return config;

  const nextTaskModels: Partial<Record<TaskModelSlot, SlotAssignment>> = { ...existingTaskModels };
  for (const slot of PRIMARY_TASK_SLOTS) {
    if (!nextTaskModels[slot]) {
      nextTaskModels[slot] = { keyId: savedKey.id, modelId: firstEnabledText.id };
    }
  }
  return { ...config, taskModels: nextTaskModels };
}

export function refValue(ref: ModelRef): string {
  return `${ref.keyId}::${ref.modelId}`;
}

/** CR-006：失效指派的显式选项文案（不让下拉看起来像「自动」）。 */
export function staleOption(t: RolesT, ref: ModelRef): { value: string; label: string } {
  return {
    value: refValue(ref),
    label: `${t('settings.taskModelStale')}: ${ref.keyId} / ${ref.modelId}`,
  };
}

/**
 * 写作环节 / 回退链 / 模型池的选项源：已启用**文本**模型（含已认证 CLI）。U7：CLI 选项按桥授权态
 * 带两态徽标（已授权 = 工具经 MCP 桥；否则 = 无工具调用）。未完成认证（待登录）的 CLI 不提前冒充可用选项。
 */
export function buildTaskModelOptions(
  config: ModelConfig,
  t: RolesT,
  bridgeAuthorized: boolean,
  cliDiscoveries?: CliModelDiscoveries,
): Array<{ value: string; label: string }> {
  const eligibleKeys = cliDiscoveries
    ? config.keys.filter((key) =>
        isCliKeyAuthenticatedForAssignment(key, cliDiscoveries, { bridgeAuthorized }),
      )
    : config.keys;
  return listNovelTextModelRefs(eligibleKeys, { includeCli: true }).map((opt) => ({
    value: refValue(opt.ref),
    label:
      opt.protocol === 'antigravity-cli'
        ? `${opt.label} · ${t(bridgeAuthorized ? 'settings.cliBridgeToolsBadge' : 'settings.cliNoToolsBadge')}`
        : isCliProtocol(opt.protocol)
          ? `${opt.label} · ${t(PROTOCOL_LABEL_KEYS[opt.protocol])}`
          : opt.label,
  }));
}

/** Unified 档位 → i18n label key（统一词表：自动/关/低/中/高/顶格）。 */
export const THINKING_LEVEL_KEYS: Record<UnifiedLevel, string> = {
  off: 'settings.thinkingOff',
  low: 'settings.thinkingLow',
  medium: 'settings.thinkingMedium',
  high: 'settings.thinkingHigh',
  max: 'settings.thinkingMax',
};

export const UNIFIED_LEVELS: readonly UnifiedLevel[] = ['off', 'low', 'medium', 'high', 'max'];

/**
 * 输出上限缩写：binary K/M 值（131,072→128K、1,048,576→1M）用 1024 基缩写；十进制整千
 * （100,000→100K）用 1000 基；其余千分位。
 */
export function formatTokenCount(n: number): string {
  if (n >= 1_048_576 && n % 1_048_576 === 0) return `${n / 1_048_576}M`;
  if (n >= 1024 && n % 1024 === 0) return `${n / 1024}K`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`;
  return n.toLocaleString('en-US');
}

/** 档位的当前思考 select 显示值：custom 编辑态 > 已存 custom > 统一档 > auto。 */
export function thinkingSelectValue(
  assignment: SlotAssignment,
  editingCustom: string | undefined,
): string {
  if (editingCustom !== undefined) return 'custom';
  if (assignment.thinkingCustom) return 'custom';
  return assignment.thinking ?? 'auto';
}

export type SlotThinkingInfo = {
  kind?: ThinkingKind;
  limits?: ModelLimits;
  levels: readonly UnifiedLevel[];
  offLegal: boolean;
  customHint: 'enum' | 'numeric' | 'none';
  customEnumValues?: string[];
  numericRange?: [number, number];
  /** 外显形态归并为三态展示：none=不返回 / reasoning-field|thinking-blocks=返回 / unknown=不标。 */
  externalBadge: 'returns' | 'none' | null;
  /**
   * CR-006（UI 半）：所指 key 的协议能否承载该 kind 的思考参数。key 失联（stale 指派）时
   * 宽容为 true——协议不可知时不假拦，模型 select 已标「已失效」。
   */
  protocolSupported: boolean;
  /** Absent for HTTP; a CLI capability snapshot is independent of authentication/readiness. */
  cliCapabilitiesKnown?: boolean;
  outputSupported?: boolean;
};

/**
 * 回退链条目的思考 select 显示值（mirror thinkingSelectValue + 主指派的 CR-016 回显兜底——
 * 存量非法 / 协议拦截回显 auto）。
 */
export function entrySelectThinkingValue(
  entry: SlotFallbackEntry,
  info: SlotThinkingInfo,
  editingCustom: string | undefined,
): string {
  if (editingCustom !== undefined) return 'custom';
  const storedIllegal =
    entry.thinking !== undefined &&
    entry.thinking !== 'auto' &&
    !(info.levels.includes(entry.thinking) && (entry.thinking !== 'off' || info.offLegal));
  const storedCustomIllegal = !!entry.thinkingCustom && info.customHint === 'none';
  if (info.levels.length > 0 && !info.protocolSupported) return 'auto';
  if (storedIllegal || storedCustomIllegal) return 'auto';
  if (entry.thinkingCustom) return 'custom';
  return entry.thinking ?? 'auto';
}

/**
 * CR-006（UI 半）：kind × protocol 注入合法性，mirror model-protocols applyThinkingControls
 * 的协议分派表——claude 族只在 Anthropic 路径有字段面，glm/kimi/openai 系只在 OpenAI 路径，
 * deepseek-v4 双路径，gemini 开放 Google/Vertex 及兼容路径思考控制。按族规则而非 kind 全枚举。
 */
export function protocolSupportsThinking(
  kind: ThinkingKind | undefined,
  protocol: ModelProtocol,
  capabilities?: CliCapabilities,
): boolean {
  if (isCliProtocol(protocol)) return (capabilities?.thinkingLevels?.length ?? 0) > 0;
  if (!kind) return false;
  const claudeFamily = kind.startsWith('claude-');
  if (protocol === 'anthropic-compatible') return claudeFamily || kind === 'deepseek-v4';
  return !claudeFamily;
}

export interface ModelSwitchCompatibilityResult {
  readonly compatible: boolean;
  readonly requiresNewSession: boolean;
  readonly reason?: 'chatgpt-plan-into-existing-history' | 'chatgpt-plan-binding-switch';
}

/** 纯函数：供 UI 判断跨模型切换是否触及 ChatGPT Plan provenance 边界（保持 chatgptPlanNative 强校验不松动）。 */
export function checkModelSwitchSessionCompatibility(params: {
  readonly hasAssistantHistory: boolean;
  readonly previousProtocol?: ModelProtocol;
  readonly previousRef?: ModelRef;
  readonly nextProtocol?: ModelProtocol;
  readonly nextRef?: ModelRef;
}): ModelSwitchCompatibilityResult {
  if (!params.hasAssistantHistory || params.nextProtocol !== 'openai-chatgpt') {
    return { compatible: true, requiresNewSession: false };
  }
  if (params.previousProtocol !== 'openai-chatgpt') {
    return {
      compatible: false,
      requiresNewSession: true,
      reason: 'chatgpt-plan-into-existing-history',
    };
  }
  if (
    params.previousRef &&
    params.nextRef &&
    (params.previousRef.keyId !== params.nextRef.keyId ||
      params.previousRef.modelId !== params.nextRef.modelId)
  ) {
    return { compatible: false, requiresNewSession: true, reason: 'chatgpt-plan-binding-switch' };
  }
  return { compatible: true, requiresNewSession: false };
}

/** Single-source Gemini thinking capability resolution backed by Wave A3 shared-contracts. */
export function resolveGeminiThinkingSupport(modelId: string): {
  family: GeminiThinkingFamily;
  supported: boolean;
  offLegal: boolean;
  levels: readonly UnifiedLevel[];
  customHint: SlotThinkingInfo['customHint'];
  numericRange?: [number, number];
} {
  const baseId = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
  const family = classifyGeminiThinkingFamily(baseId);
  if (family === 'legacy-no-thinking')
    return { family, supported: false, offLegal: false, levels: [], customHint: 'none' };
  const profile = THINKING_PROFILES.gemini;
  const offWire = resolveGoogleThinkingConfig({ level: 'off' }, baseId, { thinkingKind: 'gemini' });
  const isBudget25 = family === 'budget-25-pro' || family === 'budget-25-flash';
  return {
    family,
    supported: true,
    offLegal: family === 'unknown-future' || offWire !== undefined,
    levels: profile.levels,
    customHint: isBudget25 ? profile.customHint : 'none',
    ...(isBudget25 ? { numericRange: profile.numericRange } : {}),
  };
}

/** 按所指模型解析思考能力（registry + Gemini Wave A3 单源）+ 所指 key 协议匹配；无档案/无指派 → null。 */
export function slotThinkingInfo(
  assignment: SlotAssignment | SlotFallbackEntry | undefined,
  keyProtocol: ModelProtocol | undefined,
  capabilities?: CliCapabilities,
): SlotThinkingInfo | null {
  if (!assignment) return null;
  const info = resolveModelInfo(assignment.modelId);
  if (keyProtocol !== undefined && isCliProtocol(keyProtocol)) {
    const levels =
      capabilities?.thinkingLevels?.filter((level): level is UnifiedLevel => level !== 'custom') ??
      [];
    return {
      levels,
      offLegal: levels.includes('off'),
      customHint: 'none',
      externalBadge: null,
      protocolSupported: protocolSupportsThinking(info.thinking, keyProtocol, capabilities),
      cliCapabilitiesKnown: capabilities !== undefined,
      outputSupported: capabilities?.outputTokenLimit === true,
    };
  }
  const baseId = assignment.modelId.includes('/')
    ? assignment.modelId.slice(assignment.modelId.lastIndexOf('/') + 1)
    : assignment.modelId;
  const geminiFamily = classifyGeminiThinkingFamily(baseId);
  const isGemini =
    info.thinking === 'gemini' ||
    geminiFamily === 'level-3plus' ||
    (keyProtocol !== undefined &&
      isGoogleProtocol(keyProtocol) &&
      !info.thinking &&
      geminiFamily !== 'legacy-no-thinking');
  const kind = isGemini ? 'gemini' : info.thinking;
  if (!kind) return null;
  const profile = THINKING_PROFILES[kind];
  if (!profile) return null;
  if (kind === 'gemini') {
    const gemini = resolveGeminiThinkingSupport(assignment.modelId);
    if (!gemini.supported) return null;
    return {
      kind: 'gemini',
      limits: info.limits,
      levels: gemini.levels,
      offLegal: gemini.offLegal,
      customHint: gemini.customHint,
      numericRange: gemini.numericRange,
      externalBadge: 'returns',
      protocolSupported:
        keyProtocol === undefined || protocolSupportsThinking('gemini', keyProtocol),
    };
  }
  return {
    kind,
    limits: info.limits,
    levels: profile.levels,
    offLegal: profile.offLegal,
    customHint: profile.customHint,
    customEnumValues: profile.customEnumValues,
    numericRange: profile.numericRange,
    externalBadge:
      profile.externalForm === 'none'
        ? 'none'
        : profile.externalForm === 'reasoning-field' || profile.externalForm === 'thinking-blocks'
          ? 'returns'
          : null,
    protocolSupported: keyProtocol === undefined || protocolSupportsThinking(kind, keyProtocol),
  };
}

export function removeTaskSlot(
  record: Partial<Record<TaskModelSlot, SlotAssignment>>,
  slot: TaskModelSlot,
): Partial<Record<TaskModelSlot, SlotAssignment>> {
  const next: Partial<Record<TaskModelSlot, SlotAssignment>> = { ...record };
  delete next[slot];
  return next;
}

export function omitDraft(drafts: Record<string, string>, key: string): Record<string, string> {
  if (!(key in drafts)) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}
