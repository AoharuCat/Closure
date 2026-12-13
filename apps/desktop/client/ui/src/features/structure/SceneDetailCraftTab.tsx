import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  DRAMATIC_BUDGETS,
  PERFORMANCE_MOTIVATION_SOURCES,
  type CanonicalCreativePhilosophyArchetype,
  type DramaticBudget,
  type PerformanceMotivationSource,
  type SceneAuthoredBy,
  type SceneCraftBlueprint,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  Select,
  Textarea,
  ToggleButton,
} from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import type { useAppStore } from '../../shared/store/appStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { SceneDetailSection } from './SceneDetailFields';
import type { SceneNode, Translate } from './sceneDetailHelpers';
import {
  CORE_TEXTAREA_SPECS,
  DRAFT_DEBOUNCE_MS,
  INFOGAP_SPECS,
  MAX_SCENE_LENS_ARCHETYPES,
  MAX_TRANSLATION_CUES,
  POLARITY_SPECS,
  SECONDARY_ACCORDIONS,
  authoredBadgeColor,
  buildCraftBlueprintFromDraft,
  countFilledValues,
  draftFromBlueprint,
  type CraftDraft,
  type CraftFieldSpec,
  type CraftStringFieldKey,
  type SecondaryGroupKey,
} from './sceneCraftBlueprintModel';

export { buildCraftBlueprintFromDraft };

type Locale = ReturnType<typeof useAppStore.getState>['resolvedLocale'];

export interface SceneDetailCraftTabProps {
  node: SceneNode;
  isSandboxShowcase: boolean;
  resolvedLocale: Locale;
  swallowEscape: (e: ReactKeyboardEvent) => void;
  onWriteScenePatch: (patch: Record<string, unknown>) => void;
  fieldId: (name: string) => string;
  t: Translate;
}

export const SceneDetailCraftTab = memo(function SceneDetailCraftTab({
  node,
  isSandboxShowcase,
  resolvedLocale,
  swallowEscape,
  onWriteScenePatch,
  fieldId,
  t,
}: SceneDetailCraftTabProps) {
  const localId = useId();
  const [draft, setDraft] = useState<CraftDraft>(() => draftFromBlueprint(node.craftBlueprint));
  const [cueInput, setCueInput] = useState('');
  const [lensOpen, setLensOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<SecondaryGroupKey, boolean>>({
    scenario3x3: false,
    staging: false,
    cadenceAndAnchors: false,
    novelTranslationCues: false,
  });

  const draftRef = useRef<CraftDraft>(draft);
  draftRef.current = draft;
  const existingRef = useRef<SceneCraftBlueprint | undefined>(node.craftBlueprint);
  existingRef.current = node.craftBlueprint;
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nodeIdRef = useRef(node.id);
  const writePatchRef = useRef(onWriteScenePatch);
  if (nodeIdRef.current === node.id) {
    writePatchRef.current = onWriteScenePatch;
  }

  const commitNow = useCallback((nextDraft: CraftDraft, authoredByOverride?: SceneAuthoredBy) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    dirtyRef.current = false;
    writePatchRef.current({
      craftBlueprint: buildCraftBlueprintFromDraft(
        nextDraft,
        existingRef.current,
        authoredByOverride,
      ),
    });
  }, []);

  const flushIfDirty = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    writePatchRef.current({
      craftBlueprint: buildCraftBlueprintFromDraft(draftRef.current, existingRef.current),
    });
  }, []);

  const scheduleCommit = useCallback(
    (nextDraft: CraftDraft) => {
      draftRef.current = nextDraft;
      dirtyRef.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => flushIfDirty(), DRAFT_DEBOUNCE_MS);
    },
    [flushIfDirty],
  );

  useEffect(() => {
    if (nodeIdRef.current !== node.id) {
      flushIfDirty();
      nodeIdRef.current = node.id;
      setCueInput('');
      setLensOpen(false);
    }
    if (!dirtyRef.current) {
      const synced = draftFromBlueprint(node.craftBlueprint);
      draftRef.current = synced;
      setDraft(synced);
    }
  }, [node.id, node.craftBlueprint, flushIfDirty]);

  useEffect(() => () => flushIfDirty(), [flushIfDirty]);

  const guardReadonly = useCallback((): boolean => {
    if (!isSandboxShowcase) return false;
    notifySandboxReadonly(resolvedLocale);
    return true;
  }, [isSandboxShowcase, resolvedLocale]);

  const nextManualAuth = (cur: SceneAuthoredBy | undefined): SceneAuthoredBy =>
    cur === 'author_discussion' ? 'author_discussion' : 'manual_ui';

  const updateTextField = useCallback(
    (key: CraftStringFieldKey, value: string) => {
      if (guardReadonly()) return;
      const next: CraftDraft = {
        ...draftRef.current,
        [key]: value,
        authoredBy: nextManualAuth(draftRef.current.authoredBy),
      };
      setDraft(next);
      scheduleCommit(next);
    },
    [guardReadonly, scheduleCommit],
  );

  const handleWeightChange = (raw: string) => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      weight: (raw || '') as DramaticBudget | '',
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const handleToggleLens = (arch: CanonicalCreativePhilosophyArchetype) => {
    if (guardReadonly()) return;
    const cur = draftRef.current.activePhilosophyLens ?? [];
    const exists = cur.includes(arch);
    if (!exists && cur.length >= MAX_SCENE_LENS_ARCHETYPES) return;
    const nextLens = exists ? cur.filter((item) => item !== arch) : [...cur, arch];
    const next: CraftDraft = {
      ...draftRef.current,
      activePhilosophyLens: nextLens,
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const handleClearLens = () => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      activePhilosophyLens: [],
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const handlePerfSourceChange = (raw: string) => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      perfSource: (raw || '') as PerformanceMotivationSource | '',
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const handlePerfHookChange = (value: string) => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      perfBeatHook: value,
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    setDraft(next);
    scheduleCommit(next);
  };

  const handlePerfRespectsChange = (checked: boolean) => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      perfRespectsStoryMotive: checked,
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const handlePromoteToAuthor = () => {
    if (guardReadonly()) return;
    const next: CraftDraft = { ...draftRef.current, authoredBy: 'manual_ui' };
    draftRef.current = next;
    setDraft(next);
    commitNow(next, 'manual_ui');
  };

  const handleAddCue = () => {
    if (guardReadonly()) return;
    const trimmed = cueInput.trim();
    if (!trimmed || draftRef.current.novelTranslationCues.length >= MAX_TRANSLATION_CUES) return;
    if (draftRef.current.novelTranslationCues.includes(trimmed)) {
      setCueInput('');
      return;
    }
    const next: CraftDraft = {
      ...draftRef.current,
      novelTranslationCues: [...draftRef.current.novelTranslationCues, trimmed],
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    setCueInput('');
    commitNow(next);
  };

  const handleRemoveCue = (index: number) => {
    if (guardReadonly()) return;
    const next: CraftDraft = {
      ...draftRef.current,
      novelTranslationCues: draftRef.current.novelTranslationCues.filter((_, i) => i !== index),
      authoredBy: nextManualAuth(draftRef.current.authoredBy),
    };
    draftRef.current = next;
    setDraft(next);
    commitNow(next);
  };

  const toggleGroup = (key: SecondaryGroupKey) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const activeLens = draft.activePhilosophyLens ?? [];
  const perfComplete = Boolean(draft.perfSource && draft.perfBeatHook?.trim());
  const perfIncomplete = Boolean(draft.perfSource) !== Boolean(draft.perfBeatHook?.trim());
  const polarityFilledCount = countFilledValues([
    draft.polarityEntry,
    draft.polarityTurnPoint,
    draft.polarityExit,
  ]);
  const polarityIncomplete = polarityFilledCount > 0 && polarityFilledCount < 3;

  const groupCounts = useMemo(
    () => ({
      scenario3x3: countFilledValues([
        draft.functionNeed,
        draft.physicalBlockingConstraint,
        draft.spatialSymbolism,
        draft.causalEcho,
      ]),
      staging:
        countFilledValues([
          draft.stageTonePermit,
          draft.physicalBlockingProps,
          draft.subtext,
          draft.imageReveal,
        ]) + (perfComplete ? 1 : 0),
      cadenceAndAnchors: countFilledValues([
        draft.rhythmWave,
        draft.foilNoiseBuffer,
        draft.doubleDutyBeat,
        draft.climaxFreezeFrame,
      ]),
      novelTranslationCues: draft.novelTranslationCues.length,
    }),
    [draft, perfComplete],
  );

  const renderInputField = (spec: CraftFieldSpec) => (
    <div key={spec.key} className="scene-detail-pane__field">
      <label className="scene-detail-pane__label" htmlFor={fieldId(spec.idSuffix)}>
        {t(spec.labelKey)}
      </label>
      <Input
        id={fieldId(spec.idSuffix)}
        size="small"
        maxLength={spec.maxLength}
        data-field={spec.dataField}
        readOnly={isSandboxShowcase}
        value={draft[spec.key]}
        placeholder={t(spec.placeholderKey)}
        onChange={(e) => updateTextField(spec.key, e.target.value)}
        onBlur={flushIfDirty}
        onKeyDown={swallowEscape}
      />
    </div>
  );

  return (
    <div className="scene-craft-tab" data-testid="scene-detail-craft-tab">
      {draft.authoredBy && (
        <div className="scene-craft-provenance" data-testid="scene-craft-provenance">
          <Badge
            size="small"
            appearance="tint"
            color={authoredBadgeColor(draft.authoredBy)}
            data-authored-by={draft.authoredBy}
          >
            {t(`sceneDetail.craft.authoredBy.${draft.authoredBy}`)}
          </Badge>
          {draft.authoredBy === 'director_auto' && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="check" />}
              disabled={isSandboxShowcase}
              data-testid="scene-craft-promote-author-btn"
              onClick={handlePromoteToAuthor}
            >
              {t('sceneDetail.craft.promoteAuthorBtn')}
            </Button>
          )}
        </div>
      )}

      <SceneDetailSection
        id="craft-core"
        title={t('sceneDetail.craft.coreTitle')}
        hint={t('sceneDetail.craft.coreHint')}
      >
        <div className="scene-detail-pane__field">
          <label className="scene-detail-pane__label" htmlFor={fieldId('craft-weight')}>
            {t('sceneDetail.craft.weightLabel')}
          </label>
          <Select
            id={fieldId('craft-weight')}
            size="small"
            data-field="craft-weight"
            disabled={isSandboxShowcase}
            value={draft.weight}
            onChange={(e) => handleWeightChange(e.target.value)}
          >
            <option value="">{t('sceneDetail.unset')}</option>
            {DRAMATIC_BUDGETS.map((tier) => (
              <option key={tier} value={tier}>
                {t(`sceneDetail.craft.weight.${tier}`)}
              </option>
            ))}
          </Select>
        </div>

        {/* Silent-by-Default per-scene activePhilosophyLens override */}
        <div className="scene-craft-lens" data-testid="scene-craft-lens">
          <div className="scene-craft-lens__head">
            <span className="scene-detail-pane__label">{t('sceneDetail.craft.lensLabel')}</span>
            <div className="scene-craft-lens__head-right">
              {activeLens.length === 0 ? (
                <span
                  className="scene-craft-lens__inherited"
                  data-testid="scene-craft-lens-inherited"
                >
                  {t('sceneDetail.craft.lensInherited')}
                </span>
              ) : !lensOpen ? (
                <Badge
                  size="small"
                  appearance="tint"
                  color="brand"
                  data-testid="scene-craft-lens-summary"
                >
                  {activeLens.map((a) => t(`overview.philosophy.archetype_${a}`)).join(' · ')}
                </Badge>
              ) : null}
              <Button
                size="small"
                appearance="subtle"
                aria-expanded={lensOpen}
                aria-controls={lensOpen ? `${localId}-lens` : undefined}
                data-testid="scene-craft-lens-toggle"
                onClick={() => setLensOpen((prev) => !prev)}
              >
                {lensOpen
                  ? t('sceneDetail.craft.lensCollapseBtn')
                  : t('sceneDetail.craft.lensOverrideBtn')}
              </Button>
            </div>
          </div>
          <SpringCollapse open={lensOpen} id={`${localId}-lens`}>
            <div className="scene-craft-lens__body">
              <div className="scene-craft-lens__meta">
                <span className="scene-craft-hint-note">
                  {t('sceneDetail.craft.lensCountHint', {
                    count: activeLens.length,
                    max: MAX_SCENE_LENS_ARCHETYPES,
                  })}
                </span>
                {activeLens.length > 0 && !isSandboxShowcase && (
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="scene-craft-lens-clear"
                    onClick={handleClearLens}
                  >
                    {t('sceneDetail.craft.lensClearBtn')}
                  </Button>
                )}
              </div>
              <div
                className="scene-craft-lens__chips"
                role="group"
                aria-label={t('sceneDetail.craft.lensLabel')}
              >
                {CREATIVE_PHILOSOPHY_ARCHETYPES.map((arch) => {
                  const active = activeLens.includes(arch);
                  const limitReached = !active && activeLens.length >= MAX_SCENE_LENS_ARCHETYPES;
                  return (
                    <ToggleButton
                      key={arch}
                      size="small"
                      checked={active}
                      appearance={active ? 'primary' : 'subtle'}
                      disabled={isSandboxShowcase || limitReached}
                      data-testid={`scene-craft-lens-${arch}`}
                      title={t(`overview.philosophy.archetype_${arch}_desc`)}
                      onClick={() => handleToggleLens(arch)}
                    >
                      {t(`overview.philosophy.archetype_${arch}`)}
                    </ToggleButton>
                  );
                })}
              </div>
            </div>
          </SpringCollapse>
        </div>

        {CORE_TEXTAREA_SPECS.map((spec) => (
          <div key={spec.key} className="scene-detail-pane__field">
            <label className="scene-detail-pane__label" htmlFor={fieldId(spec.idSuffix)}>
              {t(spec.labelKey)}
            </label>
            <Textarea
              id={fieldId(spec.idSuffix)}
              size="small"
              rows={2}
              maxLength={spec.maxLength}
              resize="vertical"
              data-field={spec.dataField}
              readOnly={isSandboxShowcase}
              value={draft[spec.key]}
              placeholder={t(spec.placeholderKey)}
              onChange={(e) => updateTextField(spec.key, e.target.value)}
              onBlur={flushIfDirty}
              onKeyDown={swallowEscape}
            />
          </div>
        ))}

        <div className="scene-craft-polarity" data-section="craft-polarity">
          <span className="scene-detail-pane__subheading">
            {t('sceneDetail.craft.polarityTitle')}
          </span>
          <div className="scene-craft-polarity__grid">{POLARITY_SPECS.map(renderInputField)}</div>
          {polarityIncomplete && (
            <p className="scene-craft-hint-note" data-testid="scene-craft-polarity-incomplete">
              {t('sceneDetail.craft.polarityIncompleteHint')}
            </p>
          )}
        </div>

        <div className="scene-craft-infogap" data-section="craft-infogap">
          <span className="scene-detail-pane__subheading">
            {t('sceneDetail.craft.infoGapTitle')}
          </span>
          {INFOGAP_SPECS.map(renderInputField)}
        </div>
      </SceneDetailSection>

      <div className="scene-craft-accordions">
        {SECONDARY_ACCORDIONS.map((acc) => {
          const isOpen = openGroups[acc.groupKey];
          const count = groupCounts[acc.groupKey];
          const bodyId = `${localId}-${acc.groupKey}`;
          return (
            <div key={acc.groupKey} className="scene-craft-group" data-craft-group={acc.groupKey}>
              <Button
                appearance="subtle"
                size="small"
                className="scene-craft-group__trigger"
                aria-expanded={isOpen}
                aria-controls={bodyId}
                data-testid={acc.testId}
                icon={
                  <FluentIcon
                    name="chevronDown"
                    className={`scene-craft-group__chevron${isOpen ? ' is-open' : ''}`}
                  />
                }
                iconPosition="after"
                onClick={() => toggleGroup(acc.groupKey)}
              >
                <span className="scene-craft-group__title">{t(acc.titleKey)}</span>
                {count > 0 && (
                  <Badge size="small" appearance="tint" color="informative">
                    {count}
                  </Badge>
                )}
              </Button>
              <SpringCollapse open={isOpen} id={bodyId}>
                <div className="scene-craft-group__body">
                  {acc.fields.map(renderInputField)}
                  {acc.groupKey === 'staging' && (
                    <div className="scene-craft-perf-motive" data-testid="scene-craft-perf-motive">
                      <span className="scene-detail-pane__subheading">
                        {t('sceneDetail.craft.perfMotiveTitle')}
                      </span>
                      <p className="scene-craft-hint-note">
                        {t('sceneDetail.craft.perfMotiveHint')}
                      </p>
                      <div className="scene-detail-pane__field">
                        <label
                          className="scene-detail-pane__label"
                          htmlFor={fieldId('craft-perf-source')}
                        >
                          {t('sceneDetail.craft.perfSourceLabel')}
                        </label>
                        <Select
                          id={fieldId('craft-perf-source')}
                          size="small"
                          data-field="craft-perf-source"
                          disabled={isSandboxShowcase}
                          value={draft.perfSource ?? ''}
                          onChange={(e) => handlePerfSourceChange(e.target.value)}
                        >
                          <option value="">{t('sceneDetail.craft.perfSourceUnset')}</option>
                          {PERFORMANCE_MOTIVATION_SOURCES.map((src) => (
                            <option key={src} value={src}>
                              {t(`sceneDetail.craft.perfSource_${src}`)}
                            </option>
                          ))}
                        </Select>
                      </div>
                      <div className="scene-detail-pane__field">
                        <label
                          className="scene-detail-pane__label"
                          htmlFor={fieldId('craft-perf-hook')}
                        >
                          {t('sceneDetail.craft.perfBeatHookLabel')}
                        </label>
                        <Input
                          id={fieldId('craft-perf-hook')}
                          size="small"
                          maxLength={300}
                          data-field="craft-perf-hook"
                          readOnly={isSandboxShowcase}
                          value={draft.perfBeatHook ?? ''}
                          placeholder={t('sceneDetail.craft.perfBeatHookPlaceholder')}
                          onChange={(e) => handlePerfHookChange(e.target.value)}
                          onBlur={flushIfDirty}
                          onKeyDown={swallowEscape}
                        />
                      </div>
                      <Checkbox
                        size="medium"
                        checked={draft.perfRespectsStoryMotive ?? true}
                        disabled={isSandboxShowcase}
                        data-testid="craft-perf-respects-motive"
                        label={t('sceneDetail.craft.perfRespectsStoryMotiveLabel')}
                        onChange={(_, data) => handlePerfRespectsChange(Boolean(data.checked))}
                      />
                      {perfIncomplete && (
                        <p
                          className="scene-craft-hint-note"
                          data-testid="scene-craft-perf-incomplete"
                        >
                          {t('sceneDetail.craft.perfIncompleteHint')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </SpringCollapse>
            </div>
          );
        })}

        <div className="scene-craft-group" data-craft-group="novelTranslationCues">
          <Button
            appearance="subtle"
            size="small"
            className="scene-craft-group__trigger"
            aria-expanded={openGroups.novelTranslationCues}
            aria-controls={`${localId}-cues`}
            data-testid="scene-craft-toggle-cues"
            icon={
              <FluentIcon
                name="chevronDown"
                className={`scene-craft-group__chevron${openGroups.novelTranslationCues ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            onClick={() => toggleGroup('novelTranslationCues')}
          >
            <span className="scene-craft-group__title">
              {t('sceneDetail.craft.translationCuesTitle')}
            </span>
            {groupCounts.novelTranslationCues > 0 && (
              <Badge size="small" appearance="tint" color="informative">
                {groupCounts.novelTranslationCues}/{MAX_TRANSLATION_CUES}
              </Badge>
            )}
          </Button>
          <SpringCollapse open={openGroups.novelTranslationCues} id={`${localId}-cues`}>
            <div className="scene-craft-group__body">
              {draft.novelTranslationCues.length === 0 ? (
                <p className="scene-detail-pane__empty">
                  {t('sceneDetail.craft.translationCuesEmpty')}
                </p>
              ) : (
                <ul className="scene-detail-pane__list" data-testid="scene-craft-cues-list">
                  {draft.novelTranslationCues.map((cue, idx) => (
                    <li key={`${idx}-${cue}`} className="scene-craft-cue-row">
                      <span className="scene-craft-cue-row__text">{cue}</span>
                      <Button
                        appearance="subtle"
                        size="small"
                        className="scene-craft-cue-row__remove"
                        icon={<FluentIcon name="close" />}
                        disabled={isSandboxShowcase}
                        aria-label={t('sceneDetail.craft.removeCueAria', { cue })}
                        onClick={() => handleRemoveCue(idx)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {!isSandboxShowcase && draft.novelTranslationCues.length < MAX_TRANSLATION_CUES && (
                <div className="scene-craft-cue-add">
                  <Input
                    size="small"
                    maxLength={300}
                    className="scene-craft-cue-add__input"
                    data-testid="scene-craft-cue-input"
                    value={cueInput}
                    placeholder={t('sceneDetail.craft.translationCuesPlaceholder')}
                    onChange={(e) => setCueInput(e.target.value)}
                    onKeyDown={(e) => {
                      swallowEscape(e);
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCue();
                      }
                    }}
                  />
                  <Button
                    size="small"
                    appearance="secondary"
                    data-testid="scene-craft-cue-add-btn"
                    disabled={!cueInput.trim()}
                    onClick={handleAddCue}
                  >
                    {t('sceneDetail.craft.addCueBtn')}
                  </Button>
                </div>
              )}
            </div>
          </SpringCollapse>
        </div>
      </div>
    </div>
  );
});
