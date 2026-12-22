import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  CONTENT_RATING_RUBRIC_VERSION,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  enhancedExecutionModeSchema,
  isCliProtocol,
  isEnhancedGenerationArmed,
  resolveEffectiveTavernEscalationFallback,
  resolveEnhancedGenerationForTrack,
  resolveTavernTrackConfig,
  sexContentLevelSchema,
  validateCustom,
  violenceContentLevelSchema,
  type EnhancedExecutionMode,
  type EnhancedGenerationConfig,
  type EnhancedModelAssignment,
  type EnhancedPolicyTrack,
  type ModelConfig,
  type ModelRef,
  type ThinkingKind,
  type TvdModelSelection,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  InfoLabel,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Radio,
  RadioGroup,
  Select,
  Switch,
  Tab,
  TabList,
} from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { ContentTransition } from '../../shared/components/motion';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
} from '../../shared/components/settings/SettingsCard';
import { useSettingsLeaveGuard } from '../../shared/components/settings/settingsLeaveGuard';
import {
  resolveProjectDistributionProfile,
  resolveProjectEnhancedPolicyTrack,
} from '../../shared/components/enhanced';
import { useAppStore } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { TavernDisclaimerDialog } from '../tavern-compat/TavernDisclaimerDialog';
import { TavernEnhancedModeSlot } from '../tavern-compat/TavernEnhancedModeSlot';
import { persistTavernScopedBindingPatch } from '../tavern-compat/tavernBindingOverrides';
import { RefusalRetryLadderCard } from './RefusalRetryLadderCard';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  PROVIDER_TAG_LABEL_KEYS,
  SEX_CONTENT_LEVEL_LABEL_KEYS,
  VIOLENCE_CONTENT_LEVEL_LABEL_KEYS,
  localizeEnhancedGenerationIssue,
} from './providerLabels';
import {
  THINKING_LEVEL_KEYS,
  UNIFIED_LEVELS,
  applyEnhancedTrackPatch,
  buildEnhancedModelOptions,
  cliModelCapabilities,
  enhancedGenerationDraft,
  entrySelectThinkingValue,
  evaluateEnhancedReadiness,
  extractAllAgesTrackPolicy,
  extractR18TrackPolicy,
  omitDraft,
  refValue,
  requestSettingsModelTabJump,
  slotThinkingInfo,
  staleOption,
  validateEnhancedGenerationDraft,
  withEnhancedGeneration,
  type RolesT,
  type SettingsModelTab,
} from './rolesModel';
import type { CliModelDiscoveries } from './useCliModelDiscovery';
import type { RolesSave } from './useRolesSave';

/**
 * 0.5.0 M-P1-42：在 UI 表现层润色工程/军事黑话，避免向普通作者暴露「未武装」「TVD 裁判闭环」等术语，
 * 同时保持底层 i18n 键与配置契约不变。
 */
function polishEnhancedCopy(text: string): string {
  return text
    .replace(/未武装/g, '尚未就绪')
    .replace(/Not armed/gi, 'Not ready')
    .replace(/TVD\s*测试驱动模式（硬需求成败裁判）/g, '严格达标模式（自动核验达标后交付）')
    .replace(/TVD\s*裁判闭环/g, '严格达标复核')
    .replace(/跳过普通盲试直接进入\s*TVD\s*断言工作区/g, '自动校验并修补直到满足章节要求');
}

type Props = {
  t: RolesT;
  modelConfig: ModelConfig;
  save: RolesSave;
  cliDiscoveries?: CliModelDiscoveries;
  bridgeAuthorized?: boolean;
};

function parseRefValue(raw: string): ModelRef | undefined {
  const sepIdx = raw.indexOf('::');
  if (sepIdx <= 0 || sepIdx + 2 >= raw.length) return undefined;
  return { keyId: raw.slice(0, sepIdx), modelId: raw.slice(sepIdx + 2) };
}

/**
 * 「增强生成与内容分级策略」配置组：
 * - 前置分级与拦截兜底：支持 R18 显式标签直触、落盘后自动分级缓存、流式安全拒答自动转增强。
 * - 内部执行模式切换：支持「无审查/低审查模型直出（免成败裁判）」(`tagged-direct`) 与「TVD 测试驱动模式（硬需求成败裁判）」(`tvd`)。
 * - `tagged-direct` 模式下不强制要求配置 `evaluator`；`tvd` 模式下启用增强时 `evaluator` 为硬需求。
 * - 当开启某项但必选裁判或候选列表尚未补齐时，保留本地草稿并内联提示缺口；补齐合法后自动串行保存，仅作用于后续新请求。
 */
export function RolesEnhancedGenerationGroup({
  t,
  modelConfig,
  save,
  cliDiscoveries = {},
  bridgeAuthorized = false,
}: Props) {
  const manualSwitchId = useId();
  const r18TagSwitchId = useId();
  const postTaggingSwitchId = useId();
  const directModelSelectId = useId();
  const evaluatorSelectId = useId();
  const classifierSelectId = useId();
  const taggedRetrySwitchId = useId();
  const tvdModeSelectId = useId();

  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProjectPath = currentProject?.path ?? null;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const currentProjectTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const projectDistributionProfile = useMemo(
    () =>
      resolveProjectDistributionProfile(
        currentProject as Parameters<typeof resolveProjectDistributionProfile>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const isDualTrackProject = projectDistributionProfile === 'dual_track_hybrid';
  const projectPermitsR18 =
    projectDistributionProfile === 'adult_native_r18' ||
    projectDistributionProfile === 'dual_track_hybrid';
  const [selectedTrack, setSelectedTrack] = useState<EnhancedPolicyTrack>(
    () => currentProjectTrack,
  );

  const [draft, setDraft] = useState<EnhancedGenerationConfig>(() =>
    enhancedGenerationDraft(modelConfig),
  );
  const [hasUnpersistedEdit, setHasUnpersistedEdit] = useState(false);
  const [customDrafts, setCustomDrafts] = useState<Record<string, string>>({});
  const tavernOverviewLoaded = useTavernCompatStore((s) => s.overviewLoaded);
  const [tavernDisclaimerOpen, setTavernDisclaimerOpen] = useState(false);

  useEffect(() => {
    if (!isSandboxShowcase && !tavernOverviewLoaded) {
      void useTavernCompatStore.getState().loadOverview(currentProjectPath);
    }
  }, [currentProjectPath, isSandboxShowcase, tavernOverviewLoaded]);

  // 记忆用户在当前会话曾配过的列表/单模草稿，便于在模式间来回切换时不丢刚选好的模型。
  const rememberedDirectModelRef = useRef<EnhancedModelAssignment | null>(
    draft.directModel ? structuredClone(draft.directModel) : null,
  );
  const rememberedTaggedRetryRef = useRef<EnhancedModelAssignment[]>(
    draft.taggedRetry.enabled ? structuredClone(draft.taggedRetry.models) : [],
  );
  const rememberedTvdSpecificRef = useRef<EnhancedModelAssignment | null>(
    draft.tvdModel.mode === 'specific' ? structuredClone(draft.tvdModel.model) : null,
  );
  const rememberedTvdTaggedRef = useRef<EnhancedModelAssignment[]>(
    draft.tvdModel.mode === 'tagged' ? structuredClone(draft.tvdModel.models) : [],
  );

  // 串行写防线（与 RolesPoolGroup 同源：防快速连续拨开关时旧闭包快照互相覆盖）。
  const latestConfigRef = useRef(modelConfig);
  const pendingWriteRef = useRef<ModelConfig | null>(null);
  if (pendingWriteRef.current === null) {
    latestConfigRef.current = modelConfig;
  } else if (modelConfig === pendingWriteRef.current) {
    pendingWriteRef.current = null;
    latestConfigRef.current = modelConfig;
  }
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  const persistedSignature = JSON.stringify(modelConfig.enhancedGeneration ?? null);
  useEffect(() => {
    if (pendingWriteRef.current !== null) return;
    const synced = enhancedGenerationDraft(modelConfig);
    setDraft(synced);
    setHasUnpersistedEdit(false);
    if (synced.directModel) {
      rememberedDirectModelRef.current = structuredClone(synced.directModel);
    }
    if (synced.taggedRetry.enabled) {
      rememberedTaggedRetryRef.current = structuredClone(synced.taggedRetry.models);
    }
    if (synced.tvdModel.mode === 'specific') {
      rememberedTvdSpecificRef.current = structuredClone(synced.tvdModel.model);
    } else if (synced.tvdModel.mode === 'tagged') {
      rememberedTvdTaggedRef.current = structuredClone(synced.tvdModel.models);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistedSignature]);

  const decisionOptions = useMemo(
    () => buildEnhancedModelOptions(modelConfig, 'decision', cliDiscoveries, bridgeAuthorized),
    [modelConfig, cliDiscoveries, bridgeAuthorized],
  );
  const taggedOptions = useMemo(
    () => buildEnhancedModelOptions(modelConfig, 'tagged', cliDiscoveries, bridgeAuthorized),
    [modelConfig, cliDiscoveries, bridgeAuthorized],
  );
  const textOptions = useMemo(
    () => buildEnhancedModelOptions(modelConfig, 'text', cliDiscoveries, bridgeAuthorized),
    [modelConfig, cliDiscoveries, bridgeAuthorized],
  );
  const untaggedTextOptions = useMemo(
    () => textOptions.filter((opt) => !opt.providerTag),
    [textOptions],
  );

  function enqueueSave(nextConfig: ModelConfig) {
    const prev = latestConfigRef.current;
    latestConfigRef.current = nextConfig;
    pendingWriteRef.current = nextConfig;
    writeChainRef.current = writeChainRef.current
      .then(async () => {
        const ok = await save(nextConfig, prev);
        if (ok) {
          setHasUnpersistedEdit(false);
        }
      })
      .finally(() => {
        pendingWriteRef.current = null;
      });
  }

  function applyDraft(nextDraft: EnhancedGenerationConfig) {
    setDraft(nextDraft);
    if (nextDraft.directModel?.keyId && nextDraft.directModel.modelId) {
      rememberedDirectModelRef.current = structuredClone(nextDraft.directModel);
    }
    if (nextDraft.taggedRetry.enabled && nextDraft.taggedRetry.models.length > 0) {
      rememberedTaggedRetryRef.current = structuredClone(nextDraft.taggedRetry.models);
    }
    if (nextDraft.tvdModel.mode === 'specific' && nextDraft.tvdModel.model.keyId) {
      rememberedTvdSpecificRef.current = structuredClone(nextDraft.tvdModel.model);
    } else if (nextDraft.tvdModel.mode === 'tagged' && nextDraft.tvdModel.models.length > 0) {
      rememberedTvdTaggedRef.current = structuredClone(nextDraft.tvdModel.models);
    }

    const currentConfig = latestConfigRef.current;
    const check = validateEnhancedGenerationDraft(currentConfig, nextDraft);
    if (!check.ok) {
      setHasUnpersistedEdit(true);
      return;
    }

    // 若原本未持久化任何增强生成字段，且用户拨回全关默认态，则保持缺席不落盘冗余默认块。
    if (
      currentConfig.enhancedGeneration === undefined &&
      JSON.stringify(check.value) === JSON.stringify(DEFAULT_ENHANCED_GENERATION_CONFIG)
    ) {
      setHasUnpersistedEdit(false);
      return;
    }

    if (JSON.stringify(currentConfig.enhancedGeneration) === JSON.stringify(check.value)) {
      setHasUnpersistedEdit(false);
      return;
    }

    enqueueSave(withEnhancedGeneration(currentConfig, check.value));
  }

  function discardUnpersistedDraft() {
    setDraft(enhancedGenerationDraft(latestConfigRef.current));
    setHasUnpersistedEdit(false);
    setCustomDrafts({});
  }

  const syncDisableTavernTrack = useCallback(
    async (track: EnhancedPolicyTrack) => {
      if (isSandboxShowcase) return;
      const store = useTavernCompatStore.getState();
      if (store.globalBinding && resolveTavernTrackConfig(store.globalBinding, track).enabled) {
        await persistTavernScopedBindingPatch({
          scope: 'global',
          projectPath: currentProjectPath,
          isSandboxShowcase,
          track,
          saveGlobalBinding: store.saveGlobalBinding,
          saveProjectBinding: store.saveProjectBinding,
          t,
          buildTrackPatch: () => ({ enabled: false }),
        });
      }
      const latestStore = useTavernCompatStore.getState();
      const canDisableProjectOverride = Boolean(
        currentProjectPath &&
          latestStore.hasProjectOverride &&
          isSameCanonicalProjectPath(latestStore.boundProjectPath, currentProjectPath) &&
          latestStore.projectBinding &&
          resolveTavernTrackConfig(latestStore.projectBinding, track).enabled &&
          !(track === 'r18' && !projectPermitsR18),
      );
      if (canDisableProjectOverride) {
        await persistTavernScopedBindingPatch({
          scope: 'project',
          projectPath: currentProjectPath,
          isSandboxShowcase,
          track,
          saveGlobalBinding: latestStore.saveGlobalBinding,
          saveProjectBinding: latestStore.saveProjectBinding,
          t,
          buildTrackPatch: () => ({ enabled: false }),
        });
      }
    },
    [currentProjectPath, isSandboxShowcase, projectPermitsR18, t],
  );

  function resetToAllOff() {
    const prevAllAgesMode = extractAllAgesTrackPolicy(draft).executionMode;
    const resetDraft = structuredClone(DEFAULT_ENHANCED_GENERATION_CONFIG);
    setDraft(resetDraft);
    setHasUnpersistedEdit(false);
    setCustomDrafts({});
    if (
      latestConfigRef.current.enhancedGeneration !== undefined &&
      JSON.stringify(latestConfigRef.current.enhancedGeneration) !== JSON.stringify(resetDraft)
    ) {
      enqueueSave(withEnhancedGeneration(latestConfigRef.current, resetDraft));
    }
    if (prevAllAgesMode === 'tavern-compat') {
      void syncDisableTavernTrack('all_ages');
    }
  }

  const allAgesPolicy = useMemo(() => extractAllAgesTrackPolicy(draft), [draft]);
  const r18Policy = useMemo(() => extractR18TrackPolicy(draft), [draft]);
  const activeTrackPolicy = selectedTrack === 'r18' ? r18Policy : allAgesPolicy;
  const executionMode: EnhancedExecutionMode = activeTrackPolicy.executionMode;
  const allAgesResolved = useMemo(
    () => resolveEnhancedGenerationForTrack(draft, 'all_ages'),
    [draft],
  );
  const r18Resolved = useMemo(() => resolveEnhancedGenerationForTrack(draft, 'r18'), [draft]);
  const neitherTrackUsesTvd =
    allAgesPolicy.executionMode !== 'tvd' &&
    r18Policy.executionMode !== 'tvd' &&
    !(
      allAgesPolicy.executionMode === 'tavern-compat' &&
      allAgesPolicy.tavernEscalationFallback === 'tvd'
    ) &&
    !(r18Policy.executionMode === 'tavern-compat' && r18Policy.tavernEscalationFallback === 'tvd');
  const validation = validateEnhancedGenerationDraft(modelConfig, draft);
  const autoArmed =
    allAgesPolicy.sexAuto.enabled ||
    allAgesPolicy.violenceAuto.enabled ||
    r18Policy.sexAuto.enabled ||
    r18Policy.violenceAuto.enabled;
  const trackNeedsEvaluator = (resolved: EnhancedGenerationConfig) =>
    isEnhancedGenerationArmed(resolved) &&
    (resolved.executionMode === 'tvd' ||
      (resolved.executionMode === 'tavern-compat' && resolved.tavernEscalationFallback === 'tvd'));
  const evaluatorRequired =
    trackNeedsEvaluator(allAgesResolved) || trackNeedsEvaluator(r18Resolved);
  const canResetToAllOff =
    JSON.stringify(draft) !== JSON.stringify(DEFAULT_ENHANCED_GENERATION_CONFIG) ||
    (modelConfig.enhancedGeneration !== undefined &&
      JSON.stringify(modelConfig.enhancedGeneration) !==
        JSON.stringify(DEFAULT_ENHANCED_GENERATION_CONFIG));

  const updateActiveTrack = (patch: Partial<typeof r18Policy>) => {
    applyDraft(applyEnhancedTrackPatch(draft, selectedTrack, patch));
  };

  function thinkingInfoOf(entry: EnhancedModelAssignment) {
    if (!entry.keyId || !entry.modelId) return null;
    const key = modelConfig.keys.find((item) => item.id === entry.keyId);
    return slotThinkingInfo(
      entry,
      key?.protocol,
      cliModelCapabilities(key, entry.modelId, cliDiscoveries),
    );
  }

  function updateAssignmentThinking(
    entry: EnhancedModelAssignment,
    draftKey: string,
    nextValue: string,
    commitEntry: (updated: EnhancedModelAssignment) => void,
  ) {
    const info = thinkingInfoOf(entry);
    if (
      nextValue !== 'auto' &&
      (!info ||
        !info.protocolSupported ||
        (nextValue === 'custom'
          ? info.customHint === 'none'
          : !info.levels.some((level) => level === nextValue)))
    ) {
      return;
    }
    const base: EnhancedModelAssignment = { keyId: entry.keyId, modelId: entry.modelId };
    if (nextValue === 'custom') {
      setCustomDrafts((prev) => ({ ...prev, [draftKey]: entry.thinkingCustom ?? '' }));
      return;
    }
    setCustomDrafts((prev) => omitDraft(prev, draftKey));
    if (nextValue === 'auto') {
      commitEntry(base);
      return;
    }
    const level = UNIFIED_LEVELS.find((item) => item === nextValue);
    if (!level) return;
    commitEntry({ ...base, thinking: level });
  }

  function updateAssignmentThinkingCustom(
    entry: EnhancedModelAssignment,
    draftKey: string,
    raw: string,
    kind: ThinkingKind | undefined,
    commitEntry: (updated: EnhancedModelAssignment) => void,
  ) {
    setCustomDrafts((prev) => ({ ...prev, [draftKey]: raw }));
    if (!kind || thinkingInfoOf(entry)?.customHint === 'none') return;
    const base: EnhancedModelAssignment = { keyId: entry.keyId, modelId: entry.modelId };
    const trimmed = raw.trim();
    if (!trimmed) {
      if (entry.thinkingCustom || entry.thinking) commitEntry(base);
      return;
    }
    const result = validateCustom(kind, trimmed);
    if (!result.ok) return;
    commitEntry({ ...base, thinkingCustom: result.value });
  }

  function renderAssignmentThinkingControls(
    entry: EnhancedModelAssignment,
    draftKey: string,
    commitEntry: (updated: EnhancedModelAssignment) => void,
  ) {
    const info = thinkingInfoOf(entry);
    if (!info) return null;
    const keyProtocol = modelConfig.keys.find((k) => k.id === entry.keyId)?.protocol;
    const entryProtocolBlocked = info.levels.length > 0 && !info.protocolSupported;
    const editingCustom = customDrafts[draftKey];
    const selectValue = entrySelectThinkingValue(entry, info, editingCustom);
    const customRaw = editingCustom ?? entry.thinkingCustom;
    const customInvalid =
      selectValue === 'custom' &&
      customRaw !== undefined &&
      customRaw.trim() !== '' &&
      (!info.kind || !validateCustom(info.kind, customRaw.trim()).ok);

    return (
      <>
        <label className="form-field-input-row model-fallback-entry-thinking">
          <span className="form-field-input-label">{t('settings.thinkingLevel')}</span>
          <Select
            className="form-field-input"
            value={selectValue}
            onChange={(e) => updateAssignmentThinking(entry, draftKey, e.target.value, commitEntry)}
          >
            <option value="auto">{t('settings.thinkingAuto')}</option>
            {entryProtocolBlocked ? null : (
              <>
                {info.levels.map((level) => (
                  <option key={level} value={level} disabled={level === 'off' && !info.offLegal}>
                    {t(THINKING_LEVEL_KEYS[level])}
                  </option>
                ))}
                {info.customHint !== 'none' ? (
                  <option value="custom">{t('settings.thinkingCustom')}</option>
                ) : null}
              </>
            )}
          </Select>
        </label>
        {selectValue === 'custom' && info.customHint !== 'none' ? (
          <label className="form-field-input-row model-fallback-entry-custom">
            <span className="form-field-input-label">{t('settings.thinkingCustomLabel')}</span>
            {info.customHint === 'numeric' ? (
              <Input
                type="number"
                className="form-field-input form-field-input-narrow"
                min={info.numericRange?.[0]}
                max={info.numericRange?.[1]}
                step={1}
                value={customRaw ?? ''}
                onChange={(e) =>
                  updateAssignmentThinkingCustom(
                    entry,
                    draftKey,
                    e.target.value,
                    info.kind,
                    commitEntry,
                  )
                }
              />
            ) : (
              <Input
                type="text"
                className="form-field-input"
                value={customRaw ?? ''}
                onChange={(e) =>
                  updateAssignmentThinkingCustom(
                    entry,
                    draftKey,
                    e.target.value,
                    info.kind,
                    commitEntry,
                  )
                }
              />
            )}
          </label>
        ) : null}
        {customInvalid ? (
          <p className="model-task-slot-meta is-invalid">{t('settings.thinkingCustomInvalid')}</p>
        ) : null}
        {info.cliCapabilitiesKnown === false ? (
          <p className="model-task-slot-meta">{t('settings.cliParameterCapabilitiesUnknown')}</p>
        ) : null}
        {!entryProtocolBlocked &&
        isCliProtocol(keyProtocol ?? '') &&
        (entry.thinkingCustom ||
          (entry.thinking !== undefined &&
            entry.thinking !== 'auto' &&
            !info.levels.includes(entry.thinking))) ? (
          <p className="model-task-slot-meta">
            {t(
              info.cliCapabilitiesKnown
                ? 'settings.cliStoredPolicyUnsupported'
                : 'settings.cliStoredPolicyUnverified',
            )}
          </p>
        ) : null}
      </>
    );
  }

  function renderOrderedCandidateList(
    scope: 'taggedRetry' | 'tvdTagged',
    entries: EnhancedModelAssignment[],
    options: Array<{ value: string; label: string; ref: ModelRef }>,
    commitList: (nextEntries: EnhancedModelAssignment[]) => void,
  ) {
    const takenAll = new Set(entries.map(refValue));
    const nextCandidate = options.find((opt) => !takenAll.has(opt.value));

    const handleModelChange = (index: number, event: ChangeEvent<HTMLSelectElement>) => {
      const parsed = parseRefValue(event.target.value);
      if (!parsed) return;
      if (
        entries.some(
          (item, i) =>
            i !== index && item.keyId === parsed.keyId && item.modelId === parsed.modelId,
        )
      ) {
        return;
      }
      const next = [...entries];
      next[index] = { keyId: parsed.keyId, modelId: parsed.modelId };
      setCustomDrafts((prev) => omitDraft(prev, `${scope}::${index}`));
      commitList(next);
    };

    const handleMove = (index: number, dir: -1 | 1) => {
      const target = index + dir;
      if (target < 0 || target >= entries.length) return;
      const next = [...entries];
      [next[index], next[target]] = [next[target]!, next[index]!];
      const keyA = `${scope}::${index}`;
      const keyB = `${scope}::${target}`;
      setCustomDrafts((prev) => {
        if (!(keyA in prev) && !(keyB in prev)) return prev;
        const swapped = { ...prev };
        if (keyB in prev) swapped[keyA] = prev[keyB]!;
        else delete swapped[keyA];
        if (keyA in prev) swapped[keyB] = prev[keyA]!;
        else delete swapped[keyB];
        return swapped;
      });
      commitList(next);
    };

    const handleRemove = (index: number) => {
      if (entries.length <= 1) return;
      const next = entries.filter((_, i) => i !== index);
      setCustomDrafts((prev) => {
        const updated = { ...prev };
        for (let i = index; i < entries.length - 1; i += 1) {
          const src = prev[`${scope}::${i + 1}`];
          if (src !== undefined) updated[`${scope}::${i}`] = src;
          else delete updated[`${scope}::${i}`];
        }
        delete updated[`${scope}::${entries.length - 1}`];
        return updated;
      });
      commitList(next);
    };

    const handleAdd = () => {
      if (!nextCandidate) return;
      commitList([...entries, { ...nextCandidate.ref }]);
    };

    return (
      <div className="model-fallback-chain model-roles-fallback">
        {entries.length === 0 ? (
          <p className="model-fallback-chain-hint">{t('modelRoles.noTaggedModelsHint')}</p>
        ) : (
          entries.map((entry, index) => {
            const value = refValue(entry);
            const takenByOthers = new Set(entries.filter((_, i) => i !== index).map(refValue));
            const stale = !options.some((opt) => opt.value === value)
              ? staleOption(t, entry)
              : null;
            const draftKey = `${scope}::${index}`;
            return (
              <div className="model-fallback-entry" key={`${value}::${index}`}>
                <span className="model-fallback-entry-order">{index + 1}</span>
                <label className="form-field-input-row model-fallback-entry-model">
                  <span className="form-field-input-label">{t('settings.fallbackEntryModel')}</span>
                  <Select
                    className="form-field-input"
                    aria-label={`${t('settings.fallbackEntryModel')} ${index + 1}`}
                    value={value}
                    onChange={(e) => handleModelChange(index, e)}
                  >
                    {stale ? <option value={stale.value}>{stale.label}</option> : null}
                    {options.map((opt) => (
                      <option
                        key={opt.value}
                        value={opt.value}
                        disabled={takenByOthers.has(opt.value)}
                      >
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                </label>
                {renderAssignmentThinkingControls(entry, draftKey, (updated) => {
                  const next = [...entries];
                  next[index] = updated;
                  commitList(next);
                })}
                <span className="model-fallback-entry-actions">
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    disabled={index === 0}
                    title={t('settings.fallbackMoveUp')}
                    aria-label={t('settings.fallbackMoveUp')}
                    icon={<FluentIcon name="chevronUp" />}
                    onClick={() => handleMove(index, -1)}
                  />
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    disabled={index === entries.length - 1}
                    title={t('settings.fallbackMoveDown')}
                    aria-label={t('settings.fallbackMoveDown')}
                    icon={<FluentIcon name="chevronDown" />}
                    onClick={() => handleMove(index, 1)}
                  />
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="model-fallback-entry-action"
                    disabled={entries.length <= 1}
                    title={t('settings.fallbackRemove')}
                    aria-label={t('settings.fallbackRemove')}
                    icon={<FluentIcon name="delete" />}
                    onClick={() => handleRemove(index)}
                  />
                </span>
              </div>
            );
          })
        )}
        <Button
          type="button"
          appearance="subtle"
          size="small"
          className="model-roles-add"
          icon={<FluentIcon name="add" />}
          disabled={!nextCandidate}
          onClick={handleAdd}
        >
          {t('modelRoles.enhancedAddCandidate')}
        </Button>
      </div>
    );
  }

  const directModelValue = draft.directModel ? refValue(draft.directModel) : '';
  const directModelStale =
    draft.directModel && !textOptions.some((opt) => opt.value === directModelValue)
      ? staleOption(t, draft.directModel)
      : null;

  const evaluatorValue = draft.evaluator ? refValue(draft.evaluator) : '';
  const evaluatorStale =
    draft.evaluator && !decisionOptions.some((opt) => opt.value === evaluatorValue)
      ? staleOption(t, draft.evaluator)
      : null;

  const classifierValue = draft.classifier ? refValue(draft.classifier) : '';
  const classifierStale =
    draft.classifier && !decisionOptions.some((opt) => opt.value === classifierValue)
      ? staleOption(t, draft.classifier)
      : null;

  const handleExecutionModeChange = (rawMode: string) => {
    const parsed = enhancedExecutionModeSchema.safeParse(rawMode);
    if (!parsed.success || parsed.data === executionMode) return;
    if (parsed.data === 'tavern-compat') {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (!useTavernCompatStore.getState().moduleUnlocked) {
        setTavernDisclaimerOpen(true);
        return;
      }
      applyDraft(applyEnhancedTrackPatch(draft, selectedTrack, { executionMode: 'tavern-compat' }));
      return;
    }
    if (executionMode === 'tavern-compat') {
      void syncDisableTavernTrack(selectedTrack);
    }
    if (parsed.data === 'tagged-direct') {
      const hasTaggedChannel = draft.taggedRetry.enabled || draft.tvdModel.mode !== 'original';
      const seededDirect =
        draft.directModel ??
        (rememberedDirectModelRef.current
          ? structuredClone(rememberedDirectModelRef.current)
          : taggedOptions[0]
            ? { ...taggedOptions[0].ref }
            : !hasTaggedChannel && textOptions[0]
              ? { ...textOptions[0].ref }
              : undefined);
      const next = applyEnhancedTrackPatch(draft, selectedTrack, {
        executionMode: 'tagged-direct',
      });
      applyDraft({
        ...next,
        ...(seededDirect ? { directModel: seededDirect } : {}),
      });
      return;
    }
    applyDraft(applyEnhancedTrackPatch(draft, selectedTrack, { executionMode: 'tvd' }));
  };

  const handleDirectModelChange = (raw: string) => {
    if (!raw) {
      rememberedDirectModelRef.current = null;
      setCustomDrafts((prev) => omitDraft(prev, 'directModel'));
      const next = { ...draft };
      delete next.directModel;
      applyDraft(next);
      return;
    }
    const parsed = parseRefValue(raw);
    if (!parsed) return;
    setCustomDrafts((prev) => omitDraft(prev, 'directModel'));
    applyDraft({
      ...draft,
      directModel: { keyId: parsed.keyId, modelId: parsed.modelId },
    });
  };

  const handleJudgeChange = (role: 'evaluator' | 'classifier', raw: string) => {
    if (!raw) {
      const next = { ...draft };
      delete next[role];
      applyDraft(next);
      return;
    }
    const parsed = parseRefValue(raw);
    if (!parsed) return;
    applyDraft({ ...draft, [role]: parsed });
  };

  const handleTaggedRetryToggle = (enabled: boolean) => {
    if (!enabled) {
      applyDraft({ ...draft, taggedRetry: { enabled: false } });
      return;
    }
    const seedModels =
      rememberedTaggedRetryRef.current.length > 0
        ? structuredClone(rememberedTaggedRetryRef.current)
        : taggedOptions[0]
          ? [{ ...taggedOptions[0].ref }]
          : [];
    applyDraft({ ...draft, taggedRetry: { enabled: true, models: seedModels } });
  };

  const handleTvdModeChange = (rawMode: string) => {
    if (rawMode === 'original') {
      applyDraft({ ...draft, tvdModel: { mode: 'original' } });
      return;
    }
    if (rawMode === 'specific') {
      const seedModel = rememberedTvdSpecificRef.current
        ? structuredClone(rememberedTvdSpecificRef.current)
        : textOptions[0]
          ? { ...textOptions[0].ref }
          : { keyId: '', modelId: '' };
      const tvdModel: TvdModelSelection = { mode: 'specific', model: seedModel };
      applyDraft({ ...draft, tvdModel });
      return;
    }
    if (rawMode === 'tagged') {
      const seedModels =
        rememberedTvdTaggedRef.current.length > 0
          ? structuredClone(rememberedTvdTaggedRef.current)
          : draft.taggedRetry.enabled && draft.taggedRetry.models.length > 0
            ? structuredClone(draft.taggedRetry.models)
            : taggedOptions[0]
              ? [{ ...taggedOptions[0].ref }]
              : [];
      const tvdModel: TvdModelSelection = { mode: 'tagged', models: seedModels };
      applyDraft({ ...draft, tvdModel });
    }
  };

  const uniqueIssueMessages = validation.ok
    ? []
    : Array.from(
        new Set(validation.issues.map((issue) => localizeEnhancedGenerationIssue(issue, t))),
      );

  const readiness = useMemo(
    () => evaluateEnhancedReadiness(modelConfig, draft, cliDiscoveries, bridgeAuthorized),
    [modelConfig, draft, cliDiscoveries, bridgeAuthorized],
  );

  const leaveGuard = useMemo(() => {
    if (!hasUnpersistedEdit) return null;
    return async () => {
      const ok = await useConfirmStore.getState().requestConfirm({
        title: t('modelRoles.enhancedLeaveDiscardTitle'),
        message: t('modelRoles.enhancedLeaveDiscardBody'),
        confirmLabel: t('modelRoles.enhancedLeaveDiscardAction'),
        cancelLabel: t('settings.keepEditing'),
        variant: 'danger',
      });
      if (ok) {
        discardUnpersistedDraft();
      }
      return ok;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasUnpersistedEdit, t]);
  useSettingsLeaveGuard(leaveGuard);

  const jumpToModelTab = useCallback((tab: SettingsModelTab) => {
    if (requestSettingsModelTabJump(tab)) return;
    useAppStore.getState().openSettingsSection('model');
  }, []);

  const rubricScopeNote = t('modelRoles.enhancedScopeNote', {
    rubric: draft.rubricVersion || CONTENT_RATING_RUBRIC_VERSION,
  });

  return (
    <SettingsGroup
      id="roles-enhanced-generation-section"
      className="model-roles-enhanced"
      aria-label={t('modelRoles.enhancedTitle')}
      title={
        <InfoLabel weight="semibold" info={rubricScopeNote}>
          {t('modelRoles.enhancedTitle')}
        </InfoLabel>
      }
      description={t('modelRoles.enhancedDescription')}
      actions={
        canResetToAllOff ? (
          <Button type="button" appearance="subtle" size="small" onClick={resetToAllOff}>
            {t('modelRoles.enhancedResetDefault')}
          </Button>
        ) : undefined
      }
    >
      {readiness.missingItems.length > 0 ? (
        <AlertBanner
          intent="warning"
          title={t('modelRoles.enhancedReadinessMissingHeading')}
          data-testid="enhanced-readiness-card"
          data-readiness-state={readiness.overallState}
          actions={[
            {
              label: t('modelRoles.enhancedReadinessJumpApi'),
              appearance: 'secondary',
              icon: <FluentIcon name="cloud" />,
              'data-testid': 'enhanced-jump-api-btn',
              onClick: () => jumpToModelTab('api'),
            },
            {
              label: t('modelRoles.enhancedReadinessJumpLocal'),
              appearance: 'secondary',
              icon: <FluentIcon name="bot" />,
              'data-testid': 'enhanced-jump-local-btn',
              onClick: () => jumpToModelTab('local'),
            },
          ]}
        >
          <ul className="model-roles-issue-list" data-testid="enhanced-readiness-missing">
            {readiness.missingItems.map((item) => (
              <li key={item.code}>{t(item.labelKey)}</li>
            ))}
          </ul>
        </AlertBanner>
      ) : null}

      {!validation.ok ? (
        <MessageBar layout="multiline" intent="warning" role="alert">
          <MessageBarBody>
            <span>{t('modelRoles.enhancedValidationPending')}</span>
            <ul className="model-roles-issue-list">
              {uniqueIssueMessages.map((msg) => (
                <li key={msg}>{msg}</li>
              ))}
            </ul>
          </MessageBarBody>
          {hasUnpersistedEdit ? (
            <MessageBarActions>
              <Button
                type="button"
                size="small"
                appearance="secondary"
                onClick={discardUnpersistedDraft}
              >
                {t('modelRoles.enhancedDiscardDraft')}
              </Button>
            </MessageBarActions>
          ) : null}
        </MessageBar>
      ) : hasUnpersistedEdit ? (
        <MessageBar layout="multiline" intent="info" role="status">
          <MessageBarBody>{t('modelRoles.enhancedReadyToSaveHint')}</MessageBarBody>
          <MessageBarActions>
            <Button
              type="button"
              size="small"
              appearance="primary"
              onClick={() => applyDraft(draft)}
            >
              {t('settings.save')}
            </Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}

      <h5 className="model-roles-subheading">{t('modelRoles.enhancedDualTrackHeading')}</h5>

      <TabList
        size="small"
        appearance="subtle"
        aria-label={t('modelRoles.enhancedDualTrackHeading')}
        className="enhanced-track-switcher"
        selectedValue={selectedTrack}
        onTabSelect={(_, data) => {
          if (data.value === 'all_ages' || data.value === 'r18') {
            setSelectedTrack(data.value);
          }
        }}
      >
        <Tab
          value="all_ages"
          data-testid="enhanced-track-tab-all-ages"
          className={`enhanced-track-switcher__tab${selectedTrack === 'all_ages' ? ' is-active' : ''}`}
        >
          <span className="enhanced-track-switcher__inner">
            <span className="enhanced-track-switcher__title">
              <FluentIcon name="book" />
              <span>{t('modelRoles.enhancedTrackAllAgesTitle')}</span>
            </span>
            <span className="enhanced-track-switcher__badges">
              {currentProjectPath &&
              (projectDistributionProfile === 'public_serialized' || isDualTrackProject) ? (
                <Badge
                  appearance="tint"
                  color="brand"
                  size="small"
                  data-testid="enhanced-track-tab-all-ages-project-badge"
                >
                  {t(
                    isDualTrackProject
                      ? 'modelRoles.enhancedTrackCurrentMainlineBadge'
                      : 'modelRoles.enhancedTrackCurrentProjectBadge',
                  )}
                </Badge>
              ) : null}
              <Badge
                appearance="outline"
                color={
                  allAgesPolicy.executionMode === 'tagged-direct'
                    ? 'success'
                    : allAgesPolicy.executionMode === 'tavern-compat'
                      ? 'brand'
                      : 'informative'
                }
                size="small"
              >
                {t(
                  allAgesPolicy.executionMode === 'tagged-direct'
                    ? 'modelRoles.enhancedTrackBadgeDirect'
                    : allAgesPolicy.executionMode === 'tavern-compat'
                      ? 'modelRoles.enhancedTrackBadgeTavern'
                      : 'modelRoles.enhancedTrackBadgeTvd',
                )}
              </Badge>
            </span>
          </span>
        </Tab>

        <Tab
          value="r18"
          data-testid="enhanced-track-tab-r18"
          className={`enhanced-track-switcher__tab${selectedTrack === 'r18' ? ' is-active' : ''}`}
        >
          <span className="enhanced-track-switcher__inner">
            <span className="enhanced-track-switcher__title">
              <FluentIcon name="shield" />
              <span>{t('modelRoles.enhancedTrackR18Title')}</span>
            </span>
            <span className="enhanced-track-switcher__badges">
              {currentProjectPath && projectPermitsR18 ? (
                <Badge
                  appearance="tint"
                  color="brand"
                  size="small"
                  data-testid="enhanced-track-tab-r18-project-badge"
                >
                  {t(
                    isDualTrackProject
                      ? 'modelRoles.enhancedTrackCurrentExtraBadge'
                      : 'modelRoles.enhancedTrackCurrentProjectBadge',
                  )}
                </Badge>
              ) : null}
              <Badge
                appearance="outline"
                color={
                  r18Policy.executionMode === 'tagged-direct'
                    ? 'success'
                    : r18Policy.executionMode === 'tavern-compat'
                      ? 'brand'
                      : 'informative'
                }
                size="small"
              >
                {t(
                  r18Policy.executionMode === 'tagged-direct'
                    ? 'modelRoles.enhancedTrackBadgeDirect'
                    : r18Policy.executionMode === 'tavern-compat'
                      ? 'modelRoles.enhancedTrackBadgeTavern'
                      : 'modelRoles.enhancedTrackBadgeTvd',
                )}
              </Badge>
            </span>
          </span>
        </Tab>
      </TabList>

      <ContentTransition transitionKey={selectedTrack}>
        <p className="enhanced-track-panel-desc" data-testid="enhanced-track-panel-desc">
          {t(
            selectedTrack === 'r18'
              ? 'modelRoles.enhancedTrackR18Desc'
              : 'modelRoles.enhancedTrackAllAgesDesc',
          )}
        </p>

        <div
          role="tabpanel"
          data-testid="enhanced-track-panel"
          data-enhanced-track={selectedTrack}
          className="enhanced-track-panel"
        >
          <h5 className="model-roles-subheading">{t('modelRoles.enhancedExecutionHeading')}</h5>

          <SettingsCard
            icon={<FluentIcon name="sparkle" />}
            header={t('modelRoles.executionModeTitle')}
            description={t('modelRoles.executionModeDesc')}
            layout="stacked"
          >
            <RadioGroup
              className="enhanced-execution-mode-group"
              aria-label={t('modelRoles.executionModeTitle')}
              value={executionMode}
              onChange={(_, data) => handleExecutionModeChange(data.value)}
            >
              <div
                className={`enhanced-execution-mode-card${executionMode === 'tagged-direct' ? ' is-selected' : ''}`}
              >
                <Radio
                  value="tagged-direct"
                  label={
                    <span className="enhanced-execution-mode-card__body">
                      <span className="enhanced-execution-mode-card__title-row">
                        <span className="enhanced-execution-mode-card__title">
                          {t('modelRoles.executionModeTaggedDirectTitle')}
                        </span>
                        <Badge appearance="tint" color="success" size="small">
                          {t('modelRoles.executionModeTaggedDirectBadge')}
                        </Badge>
                      </span>
                      <span className="enhanced-execution-mode-card__desc">
                        {t('modelRoles.executionModeTaggedDirectDesc')}
                      </span>
                    </span>
                  }
                />
              </div>

              <div
                data-testid="enhanced-mode-card-tavern-compat"
                className={`enhanced-execution-mode-card${executionMode === 'tavern-compat' ? ' is-selected' : ''}${isSandboxShowcase ? ' is-disabled' : ''}`}
                onClick={() => {
                  if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
                }}
              >
                <Radio
                  value="tavern-compat"
                  disabled={isSandboxShowcase}
                  label={
                    <span className="enhanced-execution-mode-card__body">
                      <span className="enhanced-execution-mode-card__title-row">
                        <span className="enhanced-execution-mode-card__title">
                          {t('modelRoles.executionModeTavernTitle')}
                        </span>
                        <Badge appearance="tint" color="brand" size="small">
                          {t('modelRoles.executionModeTavernBadge')}
                        </Badge>
                      </span>
                      <span className="enhanced-execution-mode-card__desc">
                        {t('modelRoles.executionModeTavernDesc')}
                      </span>
                    </span>
                  }
                />
              </div>

              <div
                className={`enhanced-execution-mode-card${executionMode === 'tvd' ? ' is-selected' : ''}`}
              >
                <Radio
                  value="tvd"
                  label={
                    <span className="enhanced-execution-mode-card__body">
                      <span className="enhanced-execution-mode-card__title-row">
                        <span className="enhanced-execution-mode-card__title">
                          {polishEnhancedCopy(t('modelRoles.executionModeTvdTitle'))}
                        </span>
                        <Badge appearance="tint" color="warning" size="small">
                          {polishEnhancedCopy(t('modelRoles.executionModeTvdBadge'))}
                        </Badge>
                      </span>
                      <span className="enhanced-execution-mode-card__desc">
                        {polishEnhancedCopy(t('modelRoles.executionModeTvdDesc'))}
                      </span>
                    </span>
                  }
                />
              </div>
            </RadioGroup>
            {isSandboxShowcase ? (
              <InlineNotice intent="info" iconName="shield" compact animated={false}>
                {t('tavernCompat.mode.showcaseLockedBanner')}
              </InlineNotice>
            ) : null}
          </SettingsCard>
          {executionMode === 'tavern-compat' ? (
            <TavernEnhancedModeSlot
              selectedTrack={selectedTrack}
              currentProjectTrack={currentProjectTrack}
              isDualTrackProject={isDualTrackProject}
              projectPermitsR18={projectPermitsR18}
              escalationFallback={activeTrackPolicy.tavernEscalationFallback ?? 'none'}
              onEscalationFallbackChange={(fallback) =>
                updateActiveTrack({ tavernEscalationFallback: fallback })
              }
              projectPath={currentProjectPath}
              isSandboxShowcase={isSandboxShowcase}
              modelConfig={modelConfig}
              onRequestModuleUnlock={() => setTavernDisclaimerOpen(true)}
            />
          ) : null}

          <h5 className="model-roles-subheading">{t('modelRoles.enhancedPreflightHeading')}</h5>

          {selectedTrack === 'r18' ? (
            <SettingsCard
              icon={<FluentIcon name="pin" />}
              header={t('modelRoles.r18TagDirectTriggerTitle')}
              description={t('modelRoles.r18TagDirectTriggerDesc')}
              labelFor={r18TagSwitchId}
              action={
                <Switch
                  id={r18TagSwitchId}
                  checked={r18Policy.r18TagDirectTrigger}
                  onChange={(_, data) => updateActiveTrack({ r18TagDirectTrigger: data.checked })}
                />
              }
            />
          ) : null}

          <RefusalRetryLadderCard
            t={t}
            track={selectedTrack}
            executionMode={executionMode}
            safetyRefusalFallback={activeTrackPolicy.safetyRefusalFallback}
            refusalSameModelRetries={activeTrackPolicy.refusalSameModelRetries}
            effectiveEscalationFallback={resolveEffectiveTavernEscalationFallback(
              selectedTrack === 'r18' ? r18Resolved : allAgesResolved,
            )}
            hasValidDirectTarget={readiness.hasValidDirectTarget}
            isSandboxShowcase={isSandboxShowcase}
            projectPermitsR18={projectPermitsR18}
            onToggleSafetyFallback={(checked) =>
              updateActiveTrack({ safetyRefusalFallback: checked })
            }
            onSameModelRetriesChange={(retries) =>
              updateActiveTrack({ refusalSameModelRetries: retries })
            }
            onEscalationFallbackChange={(fallback) =>
              updateActiveTrack({ tavernEscalationFallback: fallback })
            }
          />

          <SettingsCard
            icon={<FluentIcon name="save" />}
            header={t('modelRoles.postGenerationTaggingTitle')}
            description={t('modelRoles.postGenerationTaggingDesc')}
            labelFor={postTaggingSwitchId}
            action={
              <Switch
                id={postTaggingSwitchId}
                checked={activeTrackPolicy.postGenerationTagging}
                onChange={(_, data) => updateActiveTrack({ postGenerationTagging: data.checked })}
              />
            }
          />

          <h5 className="model-roles-subheading">{t('modelRoles.enhancedTriggersHeading')}</h5>

          <SettingsCard
            icon={<FluentIcon name="sparkle" />}
            header={t('modelRoles.enhancedManualTitle')}
            description={polishEnhancedCopy(t('modelRoles.enhancedManualDesc'))}
            labelFor={manualSwitchId}
            action={
              <Switch
                id={manualSwitchId}
                checked={activeTrackPolicy.manualEnabled}
                onChange={(_, data) => updateActiveTrack({ manualEnabled: data.checked })}
              />
            }
          />

          <SettingsCard
            icon={<FluentIcon name="shield" />}
            header={t('modelRoles.sexAutoTitle')}
            description={t('modelRoles.sexAutoDesc')}
            action={
              <div className="model-roles-inline-controls">
                <Select
                  className="model-roles-threshold-select"
                  aria-label={t('modelRoles.sexAutoThresholdLabel')}
                  value={activeTrackPolicy.sexAuto.threshold}
                  onChange={(e) => {
                    const parsed = sexContentLevelSchema.safeParse(e.target.value);
                    if (!parsed.success) return;
                    updateActiveTrack({
                      sexAuto: {
                        enabled: activeTrackPolicy.sexAuto.enabled,
                        threshold: parsed.data,
                      },
                    });
                  }}
                >
                  {sexContentLevelSchema.options.map((level) => (
                    <option key={level} value={level}>
                      {t(SEX_CONTENT_LEVEL_LABEL_KEYS[level])}
                    </option>
                  ))}
                </Select>
                <Switch
                  aria-label={t('modelRoles.sexAutoTitle')}
                  checked={activeTrackPolicy.sexAuto.enabled}
                  onChange={(_, data) =>
                    updateActiveTrack({
                      sexAuto: {
                        enabled: data.checked,
                        threshold: activeTrackPolicy.sexAuto.threshold,
                      },
                    })
                  }
                />
              </div>
            }
          />

          <SettingsCard
            icon={<FluentIcon name="shield" />}
            header={t('modelRoles.violenceAutoTitle')}
            description={t('modelRoles.violenceAutoDesc')}
            action={
              <div className="model-roles-inline-controls">
                <Select
                  className="model-roles-threshold-select"
                  aria-label={t('modelRoles.violenceAutoThresholdLabel')}
                  value={activeTrackPolicy.violenceAuto.threshold}
                  onChange={(e) => {
                    const parsed = violenceContentLevelSchema.safeParse(e.target.value);
                    if (!parsed.success) return;
                    updateActiveTrack({
                      violenceAuto: {
                        enabled: activeTrackPolicy.violenceAuto.enabled,
                        threshold: parsed.data,
                      },
                    });
                  }}
                >
                  {violenceContentLevelSchema.options.map((level) => (
                    <option key={level} value={level}>
                      {t(VIOLENCE_CONTENT_LEVEL_LABEL_KEYS[level])}
                    </option>
                  ))}
                </Select>
                <Switch
                  aria-label={t('modelRoles.violenceAutoTitle')}
                  checked={activeTrackPolicy.violenceAuto.enabled}
                  onChange={(_, data) =>
                    updateActiveTrack({
                      violenceAuto: {
                        enabled: data.checked,
                        threshold: activeTrackPolicy.violenceAuto.threshold,
                      },
                    })
                  }
                />
              </div>
            }
          />
        </div>

        {(() => {
          const sharedModelsBody = (
            <div
              data-testid="enhanced-shared-models-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-sm)' }}
            >
              <h5 className="model-roles-subheading">
                {t('modelRoles.enhancedSharedModelsHeading')}
              </h5>
              <p
                className="enhanced-shared-models-subtitle"
                data-testid="enhanced-shared-models-subtitle"
              >
                {t('modelRoles.enhancedSharedModelsDesc')}
              </p>

              <SettingsCard
                icon={<FluentIcon name="send" />}
                header={t('modelRoles.directModelTitle')}
                description={t('modelRoles.directModelDesc')}
                labelFor={directModelSelectId}
                action={
                  <Select
                    id={directModelSelectId}
                    aria-label={t('modelRoles.directModelTitle')}
                    className="model-roles-slot-select"
                    value={directModelValue}
                    onChange={(e) => handleDirectModelChange(e.target.value)}
                  >
                    <option value="">{t('modelRoles.directModelUnassigned')}</option>
                    {directModelStale ? (
                      <option value={directModelStale.value}>{directModelStale.label}</option>
                    ) : null}
                    {taggedOptions.length > 0 && untaggedTextOptions.length > 0 ? (
                      <>
                        <optgroup label={t('modelRoles.directModelTaggedGroup')}>
                          {taggedOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.providerTag
                                ? `${opt.label} · ${t(PROVIDER_TAG_LABEL_KEYS[opt.providerTag])}`
                                : opt.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label={t('modelRoles.otherModelsGroup')}>
                          {untaggedTextOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </optgroup>
                      </>
                    ) : (
                      textOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.providerTag
                            ? `${opt.label} · ${t(PROVIDER_TAG_LABEL_KEYS[opt.providerTag])}`
                            : opt.label}
                        </option>
                      ))
                    )}
                  </Select>
                }
              >
                {draft.directModel ? (
                  <div className="model-roles-slot-body">
                    <div className="model-fallback-entry">
                      {renderAssignmentThinkingControls(
                        draft.directModel,
                        'directModel',
                        (updated) => applyDraft({ ...draft, directModel: updated }),
                      )}
                    </div>
                  </div>
                ) : null}
              </SettingsCard>

              <h5 className="model-roles-subheading">{t('modelRoles.enhancedJudgesHeading')}</h5>

              {decisionOptions.length === 0 ? (
                <SettingsCard
                  icon={<FluentIcon name="info" />}
                  description={t('modelRoles.enhancedNoDecisionModelsHint')}
                  layout="stacked"
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-xs)' }}>
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="cloud" />}
                      onClick={() => jumpToModelTab('api')}
                    >
                      {t('modelRoles.enhancedReadinessJumpApi')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="bot" />}
                      onClick={() => jumpToModelTab('local')}
                    >
                      {t('modelRoles.enhancedReadinessJumpLocal')}
                    </Button>
                  </div>
                </SettingsCard>
              ) : null}

              <SettingsCard
                icon={<FluentIcon name="review" />}
                header={
                  <>
                    {t('modelRoles.evaluatorTitle')}
                    {evaluatorRequired ? (
                      <>
                        {' '}
                        <Badge
                          appearance="tint"
                          color={draft.evaluator ? 'informative' : 'warning'}
                          size="small"
                        >
                          {t('modelRoles.judgeRequiredBadge')}
                        </Badge>
                      </>
                    ) : neitherTrackUsesTvd ? (
                      <>
                        {' '}
                        <Badge appearance="outline" color="success" size="small">
                          {t('modelRoles.judgeOptionalDirectBadge')}
                        </Badge>
                      </>
                    ) : null}
                  </>
                }
                description={t(
                  neitherTrackUsesTvd
                    ? 'modelRoles.evaluatorDescDirect'
                    : 'modelRoles.evaluatorDesc',
                )}
                labelFor={evaluatorSelectId}
                action={
                  <Select
                    id={evaluatorSelectId}
                    aria-label={t('modelRoles.evaluatorTitle')}
                    className="model-roles-slot-select"
                    value={evaluatorValue}
                    onChange={(e) => handleJudgeChange('evaluator', e.target.value)}
                  >
                    <option value="">{t('modelRoles.judgeUnassigned')}</option>
                    {evaluatorStale ? (
                      <option value={evaluatorStale.value}>{evaluatorStale.label}</option>
                    ) : null}
                    {decisionOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                }
              />

              <SettingsCard
                icon={<FluentIcon name="search" />}
                header={
                  <>
                    {t('modelRoles.classifierTitle')}
                    {autoArmed ? (
                      <>
                        {' '}
                        <Badge
                          appearance="tint"
                          color={draft.classifier ? 'informative' : 'warning'}
                          size="small"
                        >
                          {t('modelRoles.judgeRequiredBadge')}
                        </Badge>
                      </>
                    ) : null}
                  </>
                }
                description={t('modelRoles.classifierDesc')}
                labelFor={classifierSelectId}
                action={
                  <Select
                    id={classifierSelectId}
                    aria-label={t('modelRoles.classifierTitle')}
                    className="model-roles-slot-select"
                    value={classifierValue}
                    onChange={(e) => handleJudgeChange('classifier', e.target.value)}
                  >
                    <option value="">{t('modelRoles.judgeUnassigned')}</option>
                    {classifierStale ? (
                      <option value={classifierStale.value}>{classifierStale.label}</option>
                    ) : null}
                    {decisionOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                }
              />

              <h5 className="model-roles-subheading">{t('modelRoles.enhancedRoutingHeading')}</h5>

              <SettingsCard
                icon={<FluentIcon name="refresh" />}
                header={t('modelRoles.taggedRetryTitle')}
                description={t('modelRoles.taggedRetryDesc')}
                labelFor={taggedRetrySwitchId}
                action={
                  <Switch
                    id={taggedRetrySwitchId}
                    checked={draft.taggedRetry.enabled}
                    onChange={(_, data) => handleTaggedRetryToggle(data.checked)}
                  />
                }
              >
                {draft.taggedRetry.enabled
                  ? renderOrderedCandidateList(
                      'taggedRetry',
                      draft.taggedRetry.models,
                      taggedOptions,
                      (nextModels) =>
                        applyDraft({
                          ...draft,
                          taggedRetry: { enabled: true, models: nextModels },
                        }),
                    )
                  : null}
              </SettingsCard>

              {(() => {
                const tvdCard = (
                  <SettingsCard
                    icon={<FluentIcon name="edit" />}
                    header={t('modelRoles.tvdModelTitle')}
                    description={t('modelRoles.tvdModelDesc')}
                    labelFor={tvdModeSelectId}
                    action={
                      <Select
                        id={tvdModeSelectId}
                        className="model-roles-slot-select"
                        value={draft.tvdModel.mode}
                        onChange={(e) => handleTvdModeChange(e.target.value)}
                      >
                        <option value="original">{t('modelRoles.tvdModeOriginal')}</option>
                        <option value="specific">{t('modelRoles.tvdModeSpecific')}</option>
                        <option value="tagged">{t('modelRoles.tvdModeTagged')}</option>
                      </Select>
                    }
                  >
                    {draft.tvdModel.mode === 'specific'
                      ? (() => {
                          const current = draft.tvdModel.model;
                          const currentVal =
                            current.keyId && current.modelId ? refValue(current) : '';
                          const specificStale =
                            currentVal && !textOptions.some((opt) => opt.value === currentVal)
                              ? staleOption(t, current)
                              : null;
                          return (
                            <div className="model-roles-slot-body">
                              <div className="model-fallback-entry">
                                <label className="form-field-input-row model-fallback-entry-model">
                                  <span className="form-field-input-label">
                                    {t('modelRoles.tvdSpecificModelLabel')}
                                  </span>
                                  <Select
                                    className="form-field-input"
                                    aria-label={t('modelRoles.tvdSpecificModelLabel')}
                                    value={currentVal}
                                    onChange={(e) => {
                                      const parsed = parseRefValue(e.target.value);
                                      if (!parsed) return;
                                      setCustomDrafts((prev) => omitDraft(prev, 'tvdSpecific'));
                                      applyDraft({
                                        ...draft,
                                        tvdModel: {
                                          mode: 'specific',
                                          model: { keyId: parsed.keyId, modelId: parsed.modelId },
                                        },
                                      });
                                    }}
                                  >
                                    {!currentVal ? (
                                      <option value="">{t('modelRoles.judgeUnassigned')}</option>
                                    ) : null}
                                    {specificStale ? (
                                      <option value={specificStale.value}>
                                        {specificStale.label}
                                      </option>
                                    ) : null}
                                    {textOptions.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </Select>
                                </label>
                                {renderAssignmentThinkingControls(
                                  current,
                                  'tvdSpecific',
                                  (updated) =>
                                    applyDraft({
                                      ...draft,
                                      tvdModel: { mode: 'specific', model: updated },
                                    }),
                                )}
                              </div>
                            </div>
                          );
                        })()
                      : null}

                    {draft.tvdModel.mode === 'tagged'
                      ? (() => {
                          const taggedRetryCopySource =
                            draft.taggedRetry.enabled && draft.taggedRetry.models.length > 0
                              ? draft.taggedRetry.models
                              : null;
                          return (
                            <div className="model-roles-slot-body">
                              <p className="model-task-slot-meta">
                                {t('modelRoles.tvdTaggedIndependentHint')}
                              </p>
                              {taggedRetryCopySource ? (
                                <div>
                                  <Button
                                    type="button"
                                    appearance="secondary"
                                    size="small"
                                    icon={<FluentIcon name="copy" />}
                                    onClick={() =>
                                      applyDraft({
                                        ...draft,
                                        tvdModel: {
                                          mode: 'tagged',
                                          models: structuredClone(taggedRetryCopySource),
                                        },
                                      })
                                    }
                                  >
                                    {t('modelRoles.tvdCopyFromTaggedRetry')}
                                  </Button>
                                </div>
                              ) : null}
                              {renderOrderedCandidateList(
                                'tvdTagged',
                                draft.tvdModel.models,
                                taggedOptions,
                                (nextModels) =>
                                  applyDraft({
                                    ...draft,
                                    tvdModel: { mode: 'tagged', models: nextModels },
                                  }),
                              )}
                            </div>
                          );
                        })()
                      : null}
                  </SettingsCard>
                );

                if (neitherTrackUsesTvd) {
                  return (
                    <SettingsExpander
                      data-testid="tvd-direct-mode-expander"
                      icon={<FluentIcon name="edit" />}
                      header={t('modelRoles.tvdExpanderDirectTitle')}
                      description={t('modelRoles.tvdExpanderDirectDesc')}
                      defaultExpanded={false}
                    >
                      {tvdCard}
                    </SettingsExpander>
                  );
                }
                return tvdCard;
              })()}
            </div>
          );
          if (
            executionMode === 'tavern-compat' &&
            resolveEffectiveTavernEscalationFallback(
              selectedTrack === 'r18' ? r18Resolved : allAgesResolved,
            ) === 'none'
          ) {
            return (
              <SettingsExpander
                data-testid="tavern-fallback-models-expander"
                icon={<FluentIcon name="settings" />}
                header={t('tavernCompat.mode.fallbackSlotsExpanderTitle')}
                description={t('modelRoles.enhancedSharedModelsDesc')}
                defaultExpanded={false}
              >
                {sharedModelsBody}
              </SettingsExpander>
            );
          }
          return sharedModelsBody;
        })()}
      </ContentTransition>

      <TavernDisclaimerDialog
        open={tavernDisclaimerOpen}
        scope="module_unlock"
        onAccepted={() => {
          setTavernDisclaimerOpen(false);
          applyDraft(
            applyEnhancedTrackPatch(draft, selectedTrack, { executionMode: 'tavern-compat' }),
          );
        }}
        onCancel={() => setTavernDisclaimerOpen(false)}
      />
    </SettingsGroup>
  );
}
