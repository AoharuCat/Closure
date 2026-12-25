import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_TITLE_PRESETS,
  createDefaultWritingRulesConfig,
  resolveEffectiveVolumeTitleRule,
  type TitleAntiCloneMode,
  type VolumeChapterTitleRule,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Select,
  ToggleButton,
} from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { ContentTransition, SpringCollapse } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { isR18UnlockedProfile } from '../writing-rules/builtInSuites';
import {
  getCachedWritingRules,
  loadProjectWritingRules,
  saveProjectWritingRules,
  setCachedWritingRules,
  subscribeWritingRulesCache,
} from '../writing-rules/writingRulesApi';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { OutlineHint } from './OutlineSectionHeading';
import {
  deriveVolumeRuleMode as deriveRuleMode,
  saveWritingRulesClearingPhase,
  shouldClearOverrideBeforeWrite,
  type VolumeTitleRuleMode,
} from './phaseTitleRuleHelpers';
import './outlineMirrorPrecheck.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;
export type { VolumeTitleRuleMode };

export interface PhaseTitleRuleQuickCardProps {
  phaseId: string;
  phaseTitle: string;
  phases?: ReadonlyArray<{ id: string; title: string }>;
  onSelectPhase?: (phaseId: string) => void;
  projectPath: string | null;
  locked: boolean;
  aiDisabled: boolean;
  onSendAiMessage: (message: string) => void;
  defaultExpanded?: boolean;
  t: Translate;
}

interface BuiltinGenreHookPresetMeta {
  presetCardId: string;
  isAdultR18Only: boolean;
  defaultSamples: readonly string[];
}

// Wave 10.2: 100% single-source derived from @closure/shared-contracts BUILTIN_TITLE_PRESETS
export const VOLUME_TITLE_PRESET_CARDS: readonly BuiltinGenreHookPresetMeta[] =
  BUILTIN_TITLE_PRESETS.map((preset) => ({
    presetCardId: preset.presetId,
    isAdultR18Only: Boolean(preset.isAdultR18Only),
    defaultSamples: preset.examples,
  }));

const SAVE_DEBOUNCE_MS = 350;
const RULE_MODE_ORDER: readonly VolumeTitleRuleMode[] = [
  'follow_default',
  'preset_hook',
  'custom_pattern',
];

/** 解析样题输入：仅按换行、中英文逗号、顿号或分号切分，绝不切碎样题内部的破折号 `——` 或冒号 `：/:`。 */
export function parseSampleTitlesInput(raw: string): string[] {
  return raw
    .split(/[\r\n,，、;；]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => (item.length > 60 ? item.slice(0, 60) : item))
    .slice(0, 5);
}

export function PhaseTitleRuleQuickCard({
  phaseId,
  phaseTitle,
  phases,
  onSelectPhase,
  projectPath,
  locked,
  aiDisabled,
  onSendAiMessage,
  defaultExpanded = true,
  t,
}: PhaseTitleRuleQuickCardProps) {
  const baseId = useId();
  const normProjectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
  const storeProjectRules = useAppStore((s) =>
    normProjectKey ? s.projectWritingRulesByPath?.[normProjectKey] : undefined,
  );

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [config, setConfig] = useState<WritingRulesConfig>(
    () =>
      getCachedWritingRules(projectPath) ?? storeProjectRules ?? createDefaultWritingRulesConfig(),
  );
  const [sampleInputText, setSampleInputText] = useState('');
  const [askAiNote, setAskAiNote] = useState('');
  const [savingState, setSavingState] = useState<'idle' | 'saving' | 'saved'>('idle');

  const userMutatedRef = useRef(false);
  const persistSeqRef = useRef(0);
  const inFlightCountRef = useRef(0);
  const lastSeenStoreRef = useRef<{ key: string; rules: WritingRulesConfig | undefined }>({
    key: normProjectKey,
    rules: storeProjectRules,
  });
  const ruleBodyId = useId();
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestConfigRef = useRef<WritingRulesConfig>(config);
  latestConfigRef.current = config;

  // Load & subscribe to shared writing-rules cache when projectPath changes
  useEffect(() => {
    let cancelled = false;
    userMutatedRef.current = false;
    if (!projectPath) {
      const fresh = createDefaultWritingRulesConfig();
      setConfig(fresh);
      latestConfigRef.current = fresh;
      return () => {
        cancelled = true;
      };
    }

    const cachedInitial = getCachedWritingRules(projectPath);
    if (cachedInitial) {
      setConfig(cachedInitial);
      latestConfigRef.current = cachedInitial;
    }

    void loadProjectWritingRules(projectPath).then((loaded) => {
      if (
        cancelled ||
        userMutatedRef.current ||
        inFlightCountRef.current > 0 ||
        saveTimerRef.current
      )
        return;
      setConfig(loaded);
      latestConfigRef.current = loaded;
    });

    const unsubscribeCache = subscribeWritingRulesCache(() => {
      if (cancelled || inFlightCountRef.current > 0 || saveTimerRef.current) return;
      const latestCached = getCachedWritingRules(projectPath);
      if (latestCached && latestCached !== latestConfigRef.current) {
        setConfig(latestCached);
        latestConfigRef.current = latestCached;
        const ov = latestCached.chapterTitlePolicy.volumeOverrides[phaseId];
        setSampleInputText(!ov || ov.enabled === false ? '' : (ov.exampleTitles ?? []).join(', '));
      }
    });

    return () => {
      cancelled = true;
      unsubscribeCache();
    };
  }, [phaseId, projectPath]);

  useEffect(() => {
    const prev = lastSeenStoreRef.current;
    if (prev.key === normProjectKey && prev.rules === storeProjectRules) return;
    lastSeenStoreRef.current = { key: normProjectKey, rules: storeProjectRules };
    if (!storeProjectRules || inFlightCountRef.current > 0 || saveTimerRef.current) return;
    if (storeProjectRules !== latestConfigRef.current) {
      setConfig(storeProjectRules);
      latestConfigRef.current = storeProjectRules;
      if (projectPath) {
        setCachedWritingRules(projectPath, storeProjectRules);
      }
      const ov = storeProjectRules.chapterTitlePolicy.volumeOverrides[phaseId];
      setSampleInputText(!ov || ov.enabled === false ? '' : (ov.exampleTitles ?? []).join(', '));
    }
  }, [normProjectKey, phaseId, projectPath, storeProjectRules]);

  const currentOverride = config.chapterTitlePolicy.volumeOverrides[phaseId];
  const activeMode = deriveRuleMode(currentOverride);

  // Sync sampleInputText when switching phaseId
  useEffect(() => {
    const ov = config.chapterTitlePolicy.volumeOverrides[phaseId];
    if (!ov || ov.enabled === false) {
      setSampleInputText('');
      return;
    }
    setSampleInputText((ov.exampleTitles ?? []).join(', '));
    // Only re-seed input text when phaseId changes or before manual edits
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phaseId]);

  // Also seed sampleInputText if initial async load arrives with examples for current phase
  const hydratedSamplesOnceRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${projectPath ?? ''}::${phaseId}`;
    const ov = config.chapterTitlePolicy.volumeOverrides[phaseId];
    if (
      hydratedSamplesOnceRef.current !== key &&
      ov?.exampleTitles?.length &&
      !userMutatedRef.current
    ) {
      hydratedSamplesOnceRef.current = key;
      setSampleInputText(ov.exampleTitles.join(', '));
    }
  }, [config, phaseId, projectPath]);

  const flushPersist = useCallback(
    async (nextConfig: WritingRulesConfig, seq: number, resetPhaseId?: string) => {
      if (!projectPath) return;
      inFlightCountRef.current += 1;
      setSavingState('saving');
      try {
        const saved = await saveWritingRulesClearingPhase(
          projectPath,
          nextConfig,
          resetPhaseId,
          () => seq === persistSeqRef.current,
        );
        if (saved && seq === persistSeqRef.current && !saveTimerRef.current) {
          setConfig(saved);
          latestConfigRef.current = saved;
          setSavingState('saved');
        }
      } catch {
        if (seq === persistSeqRef.current) {
          setSavingState('idle');
        }
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      }
    },
    [projectPath],
  );

  const schedulePersist = useCallback(
    (nextConfig: WritingRulesConfig, immediate = false, resetPhaseId?: string) => {
      userMutatedRef.current = true;
      const seq = ++persistSeqRef.current;
      setConfig(nextConfig);
      latestConfigRef.current = nextConfig;
      if (projectPath) {
        setCachedWritingRules(projectPath, nextConfig);
      }
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = undefined;
      }
      if (!projectPath) return;
      if (immediate) void flushPersist(nextConfig, seq, resetPhaseId);
      else {
        setSavingState('saving');
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = undefined;
          void flushPersist(latestConfigRef.current, seq, resetPhaseId);
        }, SAVE_DEBOUNCE_MS);
      }
    },
    [flushPersist, projectPath],
  );

  useEffect(
    () => () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = undefined;
        if (projectPath && userMutatedRef.current) {
          void saveProjectWritingRules(projectPath, latestConfigRef.current).catch(() => undefined);
        }
      }
    },
    [projectPath],
  );

  const updateVolumeOverride = (
    updater: (prev: VolumeChapterTitleRule | undefined) => VolumeChapterTitleRule | null,
    immediate = false,
  ) => {
    if (locked) return;
    const baseConfig =
      (projectPath ? getCachedWritingRules(projectPath) : null) ??
      storeProjectRules ??
      latestConfigRef.current;
    const prevOverrides = { ...baseConfig.chapterTitlePolicy.volumeOverrides };
    const prevRule = prevOverrides[phaseId];
    const nextRule = updater(prevRule);
    if (nextRule === null) delete prevOverrides[phaseId];
    else prevOverrides[phaseId] = nextRule;
    const nextConfig: WritingRulesConfig = {
      ...baseConfig,
      chapterTitlePolicy: { ...baseConfig.chapterTitlePolicy, volumeOverrides: prevOverrides },
    };
    schedulePersist(
      nextConfig,
      immediate,
      shouldClearOverrideBeforeWrite(prevRule, nextRule) ? phaseId : undefined,
    );
  };

  const handleModeSwitch = (mode: VolumeTitleRuleMode) => {
    if (locked) return;
    if (mode === 'follow_default') {
      setSampleInputText('');
      updateVolumeOverride(() => null, true);
      return;
    }
    if (mode === 'preset_hook') {
      const fallbackPreset = VOLUME_TITLE_PRESET_CARDS[0];
      const chosenId = currentOverride?.presetCardId ?? fallbackPreset.presetCardId;
      const presetMeta =
        VOLUME_TITLE_PRESET_CARDS.find((p) => p.presetCardId === chosenId) ?? fallbackPreset;
      setSampleInputText(presetMeta.defaultSamples.join(', '));
      updateVolumeOverride(
        (prev) => ({
          phaseId,
          volumeLabelSnapshot: phaseTitle,
          enabled: true,
          presetCardId: presetMeta.presetCardId,
          customRulePrompt: undefined,
          exampleTitles: [...presetMeta.defaultSamples],
          antiCloneMode: prev?.antiCloneMode ?? 'diverse_hooks',
        }),
        true,
      );
      return;
    }
    // custom_pattern
    const preservedSamples =
      currentOverride?.exampleTitles && currentOverride.exampleTitles.length > 0
        ? currentOverride.exampleTitles
        : parseSampleTitlesInput(sampleInputText);
    setSampleInputText(preservedSamples.join(', '));
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: undefined,
        customRulePrompt: prev?.customRulePrompt ?? '',
        exampleTitles: preservedSamples,
        antiCloneMode: prev?.antiCloneMode ?? 'diverse_hooks',
      }),
      true,
    );
  };

  const handleSelectPreset = (presetMeta: BuiltinGenreHookPresetMeta) => {
    if (locked) return;
    setSampleInputText(presetMeta.defaultSamples.join(', '));
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: presetMeta.presetCardId,
        customRulePrompt: undefined,
        exampleTitles: [...presetMeta.defaultSamples],
        antiCloneMode: prev?.antiCloneMode ?? 'diverse_hooks',
      }),
      true,
    );
  };

  const handleCustomPromptChange = (text: string) => {
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: undefined,
        customRulePrompt: text,
        exampleTitles: prev?.exampleTitles ?? parseSampleTitlesInput(sampleInputText),
        antiCloneMode: prev?.antiCloneMode ?? 'diverse_hooks',
      }),
      false,
    );
  };

  const handleSampleTitlesChange = (raw: string) => {
    if (locked) return;
    setSampleInputText(raw);
    const parsed = parseSampleTitlesInput(raw);
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: undefined,
        customRulePrompt: prev?.customRulePrompt ?? '',
        exampleTitles: parsed,
        antiCloneMode: prev?.antiCloneMode ?? 'diverse_hooks',
      }),
      false,
    );
  };

  const handleFillDemoSample = () => {
    if (locked) return;
    const demoRaw = '沉沦——The Revolution, 灰烬——The Awakening';
    setSampleInputText(demoRaw);
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: undefined,
        customRulePrompt: prev?.customRulePrompt || '',
        exampleTitles: parseSampleTitlesInput(demoRaw),
        antiCloneMode: 'fixed_pattern_vary_core',
      }),
      true,
    );
  };

  const handleAntiCloneSwitch = (antiCloneMode: TitleAntiCloneMode) => {
    if (locked) return;
    updateVolumeOverride(
      (prev) => ({
        phaseId,
        volumeLabelSnapshot: phaseTitle,
        enabled: true,
        presetCardId: prev?.presetCardId,
        customRulePrompt: prev?.customRulePrompt,
        exampleTitles: prev?.exampleTitles ?? [],
        antiCloneMode,
      }),
      true,
    );
  };

  const resolvedRule = useMemo(
    () => resolveEffectiveVolumeTitleRule(config.chapterTitlePolicy, phaseId),
    [config.chapterTitlePolicy, phaseId],
  );

  const allowAdultPresets = isR18UnlockedProfile(config.bookDistributionProfile);
  const visiblePresets = useMemo(
    () =>
      VOLUME_TITLE_PRESET_CARDS.filter(
        (p) =>
          !p.isAdultR18Only ||
          allowAdultPresets ||
          currentOverride?.presetCardId === p.presetCardId,
      ),
    [allowAdultPresets, currentOverride?.presetCardId],
  );

  const handleDispatchToAi = () => {
    if (aiDisabled || locked) return;
    const modeLabel = t(`outlineMirrorPrecheck.titleRule.modes.${activeMode}`);
    const antiCloneLabel = t(
      `outlineMirrorPrecheck.titleRule.antiClone.${resolvedRule.antiCloneMode}.code`,
    );
    let detailPart = '';
    if (activeMode === 'preset_hook' && resolvedRule.presetCardId) {
      detailPart = t('outlineMirrorPrecheck.titleRule.promptPresetPart', {
        preset: t(`outlineMirrorPrecheck.titleRule.presets.${resolvedRule.presetCardId}.label`),
      });
    } else if (activeMode === 'custom_pattern') {
      detailPart = t('outlineMirrorPrecheck.titleRule.promptCustomPart', {
        prompt: resolvedRule.customRulePrompt?.trim() || '—',
        samples: resolvedRule.exampleTitles.join(', ') || '—',
      });
    }
    const trimmedNote = askAiNote.trim();
    const message = trimmedNote
      ? t('outlineMirrorPrecheck.titleRule.askAiPromptWithNote', {
          phaseTitle,
          phaseId,
          modeLabel,
          antiClone: antiCloneLabel,
          detailPart,
          note: trimmedNote,
        })
      : t('outlineMirrorPrecheck.titleRule.askAiPromptDefault', {
          phaseTitle,
          phaseId,
          modeLabel,
          antiClone: antiCloneLabel,
          detailPart,
        });
    onSendAiMessage(message);
  };

  const lockedTitle = locked ? t('outlineMirrorPrecheck.titleRule.lockedHint') : undefined;

  return (
    <div
      className="outline-title-rule-card outline-toggle"
      data-section="phase-title-rule"
      data-bound-phase-id={phaseId}
    >
      <div className="outline-title-rule-head">
        <div className="outline-title-rule-head-left">
          <h3 className="outline-title-rule-heading">
            {t('outlineMirrorPrecheck.titleRule.cardTitle')}
          </h3>
          <OutlineHint text={t('outlineMirrorPrecheck.titleRule.cardHint')} />

          {phases && phases.length > 1 && onSelectPhase ? (
            <label className="outline-title-rule-phase-picker" htmlFor={`${baseId}-phase-select`}>
              <span>{t('outlineMirrorPrecheck.titleRule.boundPhaseLabel')}:</span>
              <Select
                id={`${baseId}-phase-select`}
                size="small"
                className="outline-title-rule-phase-dropdown"
                aria-label={t('outlineMirrorPrecheck.titleRule.phaseSelectAria')}
                value={phaseId}
                onChange={(e) => onSelectPhase(e.target.value)}
              >
                {phases.map((p, idx) => (
                  <option key={p.id} value={p.id}>
                    {idx + 1}. {p.title}
                  </option>
                ))}
              </Select>
            </label>
          ) : (
            <span className="outline-title-rule-phase-picker">
              {t('outlineMirrorPrecheck.titleRule.boundPhaseLabel')}: <strong>{phaseTitle}</strong>
            </span>
          )}

          <span className="outline-title-rule-badge-wrap" data-source={resolvedRule.source}>
            <Badge
              size="small"
              appearance="tint"
              color={resolvedRule.source === 'volume_override' ? 'brand' : 'informative'}
              className="outline-title-rule-badge"
            >
              {t(`outlineMirrorPrecheck.titleRule.sourceBadge.${resolvedRule.source}`)}
            </Badge>
          </span>
        </div>

        <div className="outline-title-rule-head-right">
          {savingState !== 'idle' && (
            <span className="outline-title-rule-save-state" data-save-state={savingState}>
              {savingState === 'saving'
                ? t('outlineMirrorPrecheck.titleRule.saveSaving')
                : t('outlineMirrorPrecheck.titleRule.saveSaved')}
            </span>
          )}
          <Button
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="openInNew" />}
            data-action="open-writing-rules-studio"
            onClick={() => useAppStore.getState().setActivePage('writing_rules')}
          >
            {t('outlineMirrorPrecheck.titleRule.openWritingRulesStudio')}
          </Button>
          <Button
            appearance="subtle"
            size="small"
            icon={
              <FluentIcon
                name="chevronDown"
                className={`outline-collapse-chevron-down${expanded ? ' is-open' : ''}`}
              />
            }
            aria-expanded={expanded}
            aria-controls={expanded ? ruleBodyId : undefined}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('outlineMirrorPrecheck.titleRule.collapseToggle')
              : t('outlineMirrorPrecheck.titleRule.expandToggle')}
          </Button>
        </div>
      </div>

      <SpringCollapse open={expanded} id={ruleBodyId} className="outline-collapse-motion">
        <div className="outline-title-rule-body">
          {/* 1. 三档本卷起名模式切换 */}
          <div className="outline-title-rule-row">
            <span className="outline-title-rule-label">
              {t('outlineMirrorPrecheck.titleRule.modeLabel')}
            </span>
            <SegmentedControl<VolumeTitleRuleMode>
              variant="pill"
              size="md"
              className="outline-title-rule-modes"
              activeOptionClassName="is-active"
              aria-label={t('outlineMirrorPrecheck.titleRule.modeLabel')}
              disabled={locked}
              value={activeMode}
              onChange={handleModeSwitch}
              options={RULE_MODE_ORDER.map((mode) => ({
                value: mode,
                label: t(`outlineMirrorPrecheck.titleRule.modes.${mode}`),
                title: lockedTitle,
                buttonProps: { 'data-rule-mode': mode },
              }))}
            />
          </div>

          <ContentTransition transitionKey={activeMode} className="outline-title-rule-transition">
            {/* 2A. 流派钩子模板（8 类内置钩子，R18 按项目尺度显隐） */}
            {activeMode === 'preset_hook' && (
              <div className="outline-title-rule-row">
                <span className="outline-title-rule-label">
                  {t('outlineMirrorPrecheck.titleRule.presetLabel')}
                </span>
                <div className="outline-title-rule-preset-grid">
                  {visiblePresets.map((preset) => {
                    const selected = currentOverride?.presetCardId === preset.presetCardId;
                    return (
                      <ToggleButton
                        key={preset.presetCardId}
                        size="small"
                        checked={selected}
                        appearance={selected ? 'outline' : 'subtle'}
                        data-preset-id={preset.presetCardId}
                        disabled={locked}
                        title={t(
                          `outlineMirrorPrecheck.titleRule.presets.${preset.presetCardId}.directive`,
                        )}
                        className={`outline-title-rule-preset-card${selected ? ' is-selected' : ''}`}
                        onClick={() => handleSelectPreset(preset)}
                      >
                        <span className="outline-title-rule-preset-top">
                          <span className="outline-title-rule-preset-name">
                            {t(
                              `outlineMirrorPrecheck.titleRule.presets.${preset.presetCardId}.label`,
                            )}
                          </span>
                          {preset.isAdultR18Only && (
                            <Badge
                              size="tiny"
                              appearance="tint"
                              color="danger"
                              className="outline-title-rule-r18-pill"
                            >
                              {t('outlineMirrorPrecheck.titleRule.r18Badge')}
                            </Badge>
                          )}
                        </span>
                        <span className="outline-title-rule-preset-samples">
                          {t(
                            `outlineMirrorPrecheck.titleRule.presets.${preset.presetCardId}.samples`,
                          )}
                        </span>
                      </ToggleButton>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 2B. 自然语言规律 + 示范样题（支持「沉沦——The Revolution」触发自动标点与长度豁免） */}
            {activeMode === 'custom_pattern' && (
              <div className="outline-title-rule-custom-grid">
                <div className="outline-title-rule-row">
                  <label className="outline-title-rule-label" htmlFor={`${baseId}-custom-prompt`}>
                    {t('outlineMirrorPrecheck.titleRule.customPromptLabel')}
                  </label>
                  <AutoGrowTextarea
                    id={`${baseId}-custom-prompt`}
                    rows={2}
                    size="small"
                    textareaClassName="outline-title-rule-prompt-input"
                    value={currentOverride?.customRulePrompt ?? ''}
                    readOnly={locked}
                    placeholder={t('outlineMirrorPrecheck.titleRule.customPromptPlaceholder')}
                    onChange={(e) => handleCustomPromptChange(e.target.value)}
                  />
                </div>

                <div className="outline-title-rule-row">
                  <div className="outline-title-rule-sample-head">
                    <label className="outline-title-rule-label" htmlFor={`${baseId}-sample-titles`}>
                      {t('outlineMirrorPrecheck.titleRule.sampleTitlesLabel')}
                    </label>
                    <Button
                      appearance="subtle"
                      size="small"
                      disabled={locked}
                      title={lockedTitle}
                      data-action="fill-demo-sample"
                      onClick={handleFillDemoSample}
                    >
                      {t('outlineMirrorPrecheck.titleRule.fillDemoSample')}
                    </Button>
                  </div>
                  <Input
                    id={`${baseId}-sample-titles`}
                    size="small"
                    input={{ className: 'outline-title-rule-samples-input' }}
                    value={sampleInputText}
                    readOnly={locked}
                    placeholder={t('outlineMirrorPrecheck.titleRule.sampleTitlesPlaceholder')}
                    onChange={(e) => handleSampleTitlesChange(e.target.value)}
                  />
                </div>
              </div>
            )}

            {/* 3. 双防重复策略切换：diverse_hooks vs fixed_pattern_vary_core */}
            <div className="outline-title-rule-row">
              <span className="outline-title-rule-label">
                {t('outlineMirrorPrecheck.titleRule.antiCloneLabel')}
              </span>
              <div className="outline-title-rule-anticlone-grid">
                {(['diverse_hooks', 'fixed_pattern_vary_core'] as const).map((antiMode) => {
                  const isActive = resolvedRule.antiCloneMode === antiMode;
                  return (
                    <ToggleButton
                      key={antiMode}
                      size="small"
                      checked={isActive}
                      appearance={isActive ? 'outline' : 'subtle'}
                      data-anti-clone-mode={antiMode}
                      disabled={locked}
                      title={lockedTitle}
                      className={`outline-title-rule-anticlone-btn${isActive ? ' is-active' : ''}`}
                      onClick={() => handleAntiCloneSwitch(antiMode)}
                    >
                      <span className="outline-title-rule-anticlone-title">
                        {t(`outlineMirrorPrecheck.titleRule.antiClone.${antiMode}.label`)}
                      </span>
                      <span className="outline-title-rule-anticlone-desc">
                        {t(`outlineMirrorPrecheck.titleRule.antiClone.${antiMode}.desc`, {
                          window: resolvedRule.recentTitlesAntiCloneWindow,
                        })}
                      </span>
                    </ToggleButton>
                  );
                })}
              </div>
            </div>

            {/* 4. 实时生效尺规与自动智能豁免徽章展示 */}
            <div className="outline-title-rule-effective" data-testid="phase-title-rule-effective">
              <span className="outline-title-rule-label">
                {t('outlineMirrorPrecheck.titleRule.effectivePreviewLabel')}:
              </span>
              <Badge
                size="small"
                appearance="outline"
                color="informative"
                className="outline-title-rule-badge"
              >
                {t('outlineMirrorPrecheck.titleRule.lengthRangeBadge', {
                  min: resolvedRule.minChars,
                  max: resolvedRule.maxChars,
                })}
              </Badge>
              {resolvedRule.autoExemptions.length > 0 ? (
                <>
                  <span className="outline-title-rule-save-state">
                    {t('outlineMirrorPrecheck.titleRule.exemptionsLabel')}
                  </span>
                  {resolvedRule.autoExemptions.map((ex) => (
                    <span
                      key={ex}
                      className="outline-title-rule-exemption-wrap"
                      data-exemption={ex}
                    >
                      <Badge
                        size="small"
                        appearance="tint"
                        color="success"
                        className="outline-title-rule-exemption-chip"
                      >
                        {t(`outlineMirrorPrecheck.titleRule.exemptions.${ex}`)}
                      </Badge>
                    </span>
                  ))}
                </>
              ) : (
                <span className="outline-title-rule-save-state">
                  {t('outlineMirrorPrecheck.titleRule.noExemptions')}
                </span>
              )}
            </div>

            {/* 5. 一句话发工作台 AI 拟题/校验 */}
          </ContentTransition>
          <div className="outline-title-rule-ai-bar">
            <Input
              size="small"
              className="outline-title-rule-ai-input"
              value={askAiNote}
              readOnly={locked}
              placeholder={t('outlineMirrorPrecheck.titleRule.askAiInputPlaceholder')}
              aria-label={t('outlineMirrorPrecheck.titleRule.askAiInputPlaceholder')}
              onChange={(e) => setAskAiNote(e.target.value)}
            />
            <Button
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="sparkle" />}
              disabled={aiDisabled || locked}
              title={lockedTitle}
              data-action="dispatch-title-rule-ai"
              onClick={handleDispatchToAi}
            >
              {t('outlineMirrorPrecheck.titleRule.askAiButton')}
            </Button>
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
