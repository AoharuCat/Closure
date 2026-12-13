import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CREATIVE_PHILOSOPHY_ARCHETYPES,
  OPENING_MODES,
  normalizeCreativePhilosophyArchetypes,
  type CanonicalCreativePhilosophyArchetype,
  type CreativePhilosophy,
  type CreativePhilosophyTriageNotes,
  type OpeningMode,
  type ProseScaleCalibration,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Textarea,
  ToggleButton,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { PhilosophyProseScaleSummary } from './PhilosophyProseScaleSummary';

export const MAX_PHILOSOPHY_ARCHETYPES = 3;
export const MAX_CORE_PROSE_RUBRICS = 2;

const TEXT_FIELD_LIMITS = {
  themePhrase: 200,
  controllingIdea: 800,
  rawColloquialSeed: 1200,
  targetClimaxAnchor: 800,
  emotionalRedline: 800,
  expressionLightSource: 600,
  volumeMixNotes: 1200,
} as const;

const TRIAGE_FIELD_LIMIT = 400;
const TRIAGE_KEYS = ['origin', 'enjoys', 'excels'] as const;

type PhilosophyTextKey = keyof typeof TEXT_FIELD_LIMITS;
type EditablePhilosophyTextKey = Exclude<PhilosophyTextKey, 'expressionLightSource'>;
type TriageKey = (typeof TRIAGE_KEYS)[number];
type DraftFieldKey = EditablePhilosophyTextKey | `triage_${TriageKey}`;

export function sanitizeCreativePhilosophy(
  raw: CreativePhilosophy | undefined,
): CreativePhilosophy | undefined {
  if (!raw) return undefined;
  const next: CreativePhilosophy = {};
  const normalizedArchetypes = normalizeCreativePhilosophyArchetypes(raw.archetypes).slice(
    0,
    MAX_PHILOSOPHY_ARCHETYPES,
  );
  if (normalizedArchetypes.length > 0) {
    next.archetypes = normalizedArchetypes;
  }
  if (raw.openingMode) {
    next.openingMode = raw.openingMode;
  }
  for (const key of Object.keys(TEXT_FIELD_LIMITS) as PhilosophyTextKey[]) {
    const val = raw[key]?.trim();
    if (val) {
      next[key] = val.slice(0, TEXT_FIELD_LIMITS[key]);
    }
  }
  if (raw.triageNotes && typeof raw.triageNotes === 'object') {
    const nextTriage: CreativePhilosophyTriageNotes = {};
    for (const key of TRIAGE_KEYS) {
      const val = raw.triageNotes[key]?.trim();
      if (val) {
        nextTriage[key] = val.slice(0, TRIAGE_FIELD_LIMIT);
      }
    }
    if (Object.keys(nextTriage).length > 0) {
      next.triageNotes = nextTriage;
    }
  }
  if (typeof raw.authorConfirmed === 'boolean') {
    next.authorConfirmed = raw.authorConfirmed;
  }
  if (raw.coreProseRubrics && raw.coreProseRubrics.length > 0) {
    const cleaned = raw.coreProseRubrics
      .map((item) => item.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, MAX_CORE_PROSE_RUBRICS);
    if (cleaned.length > 0) {
      next.coreProseRubrics = cleaned;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface CreativePhilosophySectionProps {
  philosophy?: CreativePhilosophy;
  proseScaleCalibration?: ProseScaleCalibration;
  projectPath?: string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  onChange: (next: CreativePhilosophy | undefined) => void;
  onOpenWritingRules?: () => void;
}

export function CreativePhilosophySection({
  philosophy,
  proseScaleCalibration,
  projectPath,
  isSandboxShowcase,
  resolvedLocale,
  onChange,
  onOpenWritingRules,
}: CreativePhilosophySectionProps) {
  const { t } = useI18n(resolvedLocale);
  const storeProseScale = useAppStore((s) =>
    projectPath
      ? s.projectWritingRulesByPath?.[normalizeProjectPathForCompare(projectPath)]
          ?.proseScaleCalibration
      : undefined,
  );
  const effectiveCalibration = proseScaleCalibration ?? storeProseScale;
  const [expanded, setExpanded] = useState(false);
  const [seedExpanded, setSeedExpanded] = useState(false);
  const [drafts, setDrafts] = useState<Record<DraftFieldKey, string>>(() => ({
    themePhrase: philosophy?.themePhrase ?? '',
    controllingIdea: philosophy?.controllingIdea ?? '',
    rawColloquialSeed: philosophy?.rawColloquialSeed ?? '',
    targetClimaxAnchor: philosophy?.targetClimaxAnchor ?? '',
    emotionalRedline: philosophy?.emotionalRedline ?? '',
    volumeMixNotes: philosophy?.volumeMixNotes ?? '',
    triage_origin: philosophy?.triageNotes?.origin ?? '',
    triage_enjoys: philosophy?.triageNotes?.enjoys ?? '',
    triage_excels: philosophy?.triageNotes?.excels ?? '',
  }));
  const focusedKeyRef = useRef<DraftFieldKey | null>(null);

  useEffect(() => {
    setExpanded(false);
    setSeedExpanded(false);
    focusedKeyRef.current = null;
  }, [projectPath]);

  useEffect(() => {
    setDrafts((prev) => ({
      themePhrase:
        focusedKeyRef.current === 'themePhrase'
          ? prev.themePhrase
          : (philosophy?.themePhrase ?? ''),
      controllingIdea:
        focusedKeyRef.current === 'controllingIdea'
          ? prev.controllingIdea
          : (philosophy?.controllingIdea ?? ''),
      rawColloquialSeed:
        focusedKeyRef.current === 'rawColloquialSeed'
          ? prev.rawColloquialSeed
          : (philosophy?.rawColloquialSeed ?? ''),
      targetClimaxAnchor:
        focusedKeyRef.current === 'targetClimaxAnchor'
          ? prev.targetClimaxAnchor
          : (philosophy?.targetClimaxAnchor ?? ''),
      emotionalRedline:
        focusedKeyRef.current === 'emotionalRedline'
          ? prev.emotionalRedline
          : (philosophy?.emotionalRedline ?? ''),
      volumeMixNotes:
        focusedKeyRef.current === 'volumeMixNotes'
          ? prev.volumeMixNotes
          : (philosophy?.volumeMixNotes ?? ''),
      triage_origin:
        focusedKeyRef.current === 'triage_origin'
          ? prev.triage_origin
          : (philosophy?.triageNotes?.origin ?? ''),
      triage_enjoys:
        focusedKeyRef.current === 'triage_enjoys'
          ? prev.triage_enjoys
          : (philosophy?.triageNotes?.enjoys ?? ''),
      triage_excels:
        focusedKeyRef.current === 'triage_excels'
          ? prev.triage_excels
          : (philosophy?.triageNotes?.excels ?? ''),
    }));
  }, [
    philosophy?.themePhrase,
    philosophy?.controllingIdea,
    philosophy?.rawColloquialSeed,
    philosophy?.targetClimaxAnchor,
    philosophy?.emotionalRedline,
    philosophy?.volumeMixNotes,
    philosophy?.triageNotes?.origin,
    philosophy?.triageNotes?.enjoys,
    philosophy?.triageNotes?.excels,
  ]);

  const selectedArchetypes = useMemo(
    () => normalizeCreativePhilosophyArchetypes(philosophy?.archetypes),
    [philosophy?.archetypes],
  );
  const selectedOpeningMode = philosophy?.openingMode;
  const seedTriageFilledCount = [
    philosophy?.rawColloquialSeed,
    philosophy?.triageNotes?.origin,
    philosophy?.triageNotes?.enjoys,
    philosophy?.triageNotes?.excels,
  ].reduce((n, val) => (val?.trim() ? n + 1 : n), 0);

  const commitPatch = (patch: Partial<CreativePhilosophy>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const merged: CreativePhilosophy = { ...(philosophy ?? {}), ...patch };
    onChange(sanitizeCreativePhilosophy(merged));
  };

  const handleToggleArchetype = (archetype: CanonicalCreativePhilosophyArchetype) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const exists = selectedArchetypes.includes(archetype);
    if (exists) {
      commitPatch({
        archetypes: selectedArchetypes.filter((item) => item !== archetype),
        authorConfirmed: true,
      });
      return;
    }
    if (selectedArchetypes.length >= MAX_PHILOSOPHY_ARCHETYPES) return;
    commitPatch({
      archetypes: [...selectedArchetypes, archetype],
      authorConfirmed: true,
    });
  };

  const handleSelectOpeningMode = (mode: OpeningMode) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    commitPatch({ openingMode: mode });
  };

  const handleClearOpeningMode = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    commitPatch({ openingMode: undefined });
  };

  const commitTextField = (key: EditablePhilosophyTextKey, raw: string) => {
    const trimmed = raw.trim().slice(0, TEXT_FIELD_LIMITS[key]);
    const current = (philosophy?.[key] ?? '').trim();
    if (trimmed === current) return;
    commitPatch({ [key]: trimmed || undefined });
  };

  const commitTriageField = (key: TriageKey, raw: string) => {
    const trimmed = raw.trim().slice(0, TRIAGE_FIELD_LIMIT);
    const current = (philosophy?.triageNotes?.[key] ?? '').trim();
    if (trimmed === current) return;
    const nextTriage: CreativePhilosophyTriageNotes = {
      ...(philosophy?.triageNotes ?? {}),
      [key]: trimmed || undefined,
    };
    commitPatch({ triageNotes: nextTriage });
  };

  const handleOpenWritingRules = () => {
    if (onOpenWritingRules) {
      onOpenWritingRules();
      return;
    }
    useAppStore.getState().setActivePage('writing_rules');
  };

  const archetypeSummaryText = selectedArchetypes
    .map((key) => t(`overview.philosophy.archetype_${key}`))
    .join(' · ');

  return (
    <section
      className="overview-philosophy closure-card"
      data-testid="overview-creative-philosophy"
    >
      <div className="overview-setup-deck__header">
        <div className="overview-setup-deck__title-wrap">
          <div className="overview-setup-deck__title-row">
            <h3 className="overview-section-title">{t('overview.philosophy.title')}</h3>
            {!expanded && archetypeSummaryText && (
              <Badge appearance="tint" color="brand" data-testid="philosophy-summary-archetypes">
                {archetypeSummaryText}
              </Badge>
            )}
            {!expanded && selectedOpeningMode && (
              <Badge
                appearance="outline"
                color="informative"
                data-testid="philosophy-summary-opening"
              >
                {t(`overview.philosophy.openingMode_${selectedOpeningMode}`)}
              </Badge>
            )}
          </div>
          {!expanded && (
            <p className="overview-setup-deck__subtitle">{t('overview.philosophy.subtitle')}</p>
          )}
        </div>
        <Button
          size="small"
          appearance="secondary"
          className="overview-deck-toggle-btn"
          data-testid="overview-philosophy-toggle-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? 'overview-philosophy-body' : undefined}
          icon={
            <FluentIcon
              name="chevronDown"
              className={`overview-chevron${expanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('overview.philosophy.collapse') : t('overview.philosophy.expand')}
        </Button>
      </div>

      <SpringCollapse
        open={expanded}
        id="overview-philosophy-body"
        className="overview-collapse-host"
      >
        <div className="overview-philosophy__body">
          {/* 1. Six Non-Exclusive Story Archetypes (multi-select, max 3) */}
          <div className="overview-philosophy__block">
            <div className="overview-philosophy__label-row">
              <span className="overview-contract-label">
                {t('overview.philosophy.archetypesLabel')}
              </span>
              <span
                className="overview-philosophy__count-hint"
                data-testid="philosophy-archetype-count"
              >
                {t('overview.philosophy.archetypesCount', {
                  count: selectedArchetypes.length,
                  max: MAX_PHILOSOPHY_ARCHETYPES,
                })}
              </span>
            </div>
            <div
              className="overview-philosophy__archetypes"
              role="group"
              aria-label={t('overview.philosophy.archetypesLabel')}
            >
              {CREATIVE_PHILOSOPHY_ARCHETYPES.map((arch) => {
                const active = selectedArchetypes.includes(arch);
                const limitReached =
                  !active && selectedArchetypes.length >= MAX_PHILOSOPHY_ARCHETYPES;
                return (
                  <ToggleButton
                    key={arch}
                    size="small"
                    checked={active}
                    appearance={active ? 'primary' : 'subtle'}
                    disabled={isSandboxShowcase || limitReached}
                    data-testid={`philosophy-archetype-${arch}`}
                    title={t(`overview.philosophy.archetype_${arch}_desc`)}
                    onClick={() => handleToggleArchetype(arch)}
                  >
                    {t(`overview.philosophy.archetype_${arch}`)}
                  </ToggleButton>
                );
              })}
            </div>
            <p className="overview-philosophy__hint">{t('overview.philosophy.nonExclusiveHint')}</p>
            {selectedArchetypes.length > 0 && (
              <div
                className="overview-philosophy__ops-box"
                data-testid="philosophy-operational-hints"
              >
                <span className="overview-philosophy__ops-title">
                  {t('overview.philosophy.operationalHintsLabel')}
                </span>
                <ul className="overview-philosophy__ops-list">
                  {selectedArchetypes.map((arch) => (
                    <li key={arch} data-testid={`philosophy-ops-${arch}`}>
                      {t(`overview.philosophy.archetype_${arch}_ops`)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* 2. Opening Mode */}
          <div className="overview-philosophy__block">
            <div className="overview-philosophy__label-row">
              <span className="overview-contract-label">
                {t('overview.philosophy.openingModeLabel')}
              </span>
              {selectedOpeningMode && !isSandboxShowcase && (
                <Button
                  size="small"
                  appearance="subtle"
                  data-testid="philosophy-opening-clear"
                  onClick={handleClearOpeningMode}
                >
                  {t('overview.philosophy.clearSelection')}
                </Button>
              )}
            </div>
            <SegmentedControl
              size="md"
              aria-label={t('overview.philosophy.openingModeLabel')}
              value={selectedOpeningMode}
              onChange={handleSelectOpeningMode}
              options={OPENING_MODES.map((mode) => ({
                value: mode,
                disabled: isSandboxShowcase,
                label: t(`overview.philosophy.openingMode_${mode}`),
                testId: `philosophy-opening-${mode}`,
              }))}
            />
            {selectedOpeningMode && (
              <p className="overview-philosophy__hint">
                {t(`overview.philosophy.openingMode_${selectedOpeningMode}_desc`)}
              </p>
            )}
          </div>

          {/* 3. Narrative Anchors Grid */}
          <div className="overview-philosophy__grid">
            <Field label={t('overview.philosophy.themePhraseLabel')}>
              <Input
                size="small"
                maxLength={TEXT_FIELD_LIMITS.themePhrase}
                disabled={isSandboxShowcase}
                data-testid="philosophy-theme-phrase"
                aria-label={t('overview.philosophy.themePhraseLabel')}
                placeholder={t('overview.philosophy.themePhrasePlaceholder')}
                value={drafts.themePhrase}
                onFocus={() => {
                  focusedKeyRef.current = 'themePhrase';
                }}
                onChange={(_, data) => setDrafts((prev) => ({ ...prev, themePhrase: data.value }))}
                onBlur={() => {
                  focusedKeyRef.current = null;
                  commitTextField('themePhrase', drafts.themePhrase);
                }}
              />
            </Field>

            <Field label={t('overview.philosophy.controllingIdeaLabel')}>
              <Textarea
                size="small"
                rows={2}
                maxLength={TEXT_FIELD_LIMITS.controllingIdea}
                disabled={isSandboxShowcase}
                aria-label={t('overview.philosophy.controllingIdeaLabel')}
                placeholder={t('overview.philosophy.controllingIdeaPlaceholder')}
                value={drafts.controllingIdea}
                onFocus={() => {
                  focusedKeyRef.current = 'controllingIdea';
                }}
                onChange={(_, data) =>
                  setDrafts((prev) => ({ ...prev, controllingIdea: data.value }))
                }
                onBlur={() => {
                  focusedKeyRef.current = null;
                  commitTextField('controllingIdea', drafts.controllingIdea);
                }}
              />
            </Field>

            <Field label={t('overview.philosophy.targetClimaxAnchorLabel')}>
              <Textarea
                size="small"
                rows={2}
                maxLength={TEXT_FIELD_LIMITS.targetClimaxAnchor}
                disabled={isSandboxShowcase}
                aria-label={t('overview.philosophy.targetClimaxAnchorLabel')}
                placeholder={t('overview.philosophy.targetClimaxAnchorPlaceholder')}
                value={drafts.targetClimaxAnchor}
                onFocus={() => {
                  focusedKeyRef.current = 'targetClimaxAnchor';
                }}
                onChange={(_, data) =>
                  setDrafts((prev) => ({ ...prev, targetClimaxAnchor: data.value }))
                }
                onBlur={() => {
                  focusedKeyRef.current = null;
                  commitTextField('targetClimaxAnchor', drafts.targetClimaxAnchor);
                }}
              />
            </Field>

            <Field label={t('overview.philosophy.emotionalRedlineLabel')}>
              <Textarea
                size="small"
                rows={2}
                maxLength={TEXT_FIELD_LIMITS.emotionalRedline}
                disabled={isSandboxShowcase}
                aria-label={t('overview.philosophy.emotionalRedlineLabel')}
                placeholder={t('overview.philosophy.emotionalRedlinePlaceholder')}
                value={drafts.emotionalRedline}
                onFocus={() => {
                  focusedKeyRef.current = 'emotionalRedline';
                }}
                onChange={(_, data) =>
                  setDrafts((prev) => ({ ...prev, emotionalRedline: data.value }))
                }
                onBlur={() => {
                  focusedKeyRef.current = null;
                  commitTextField('emotionalRedline', drafts.emotionalRedline);
                }}
              />
            </Field>

            <Field
              className="overview-philosophy__full"
              label={t('overview.philosophy.volumeMixNotesLabel')}
            >
              <Textarea
                size="small"
                rows={2}
                maxLength={TEXT_FIELD_LIMITS.volumeMixNotes}
                disabled={isSandboxShowcase}
                aria-label={t('overview.philosophy.volumeMixNotesLabel')}
                placeholder={t('overview.philosophy.volumeMixNotesPlaceholder')}
                value={drafts.volumeMixNotes}
                onFocus={() => {
                  focusedKeyRef.current = 'volumeMixNotes';
                }}
                onChange={(_, data) =>
                  setDrafts((prev) => ({ ...prev, volumeMixNotes: data.value }))
                }
                onBlur={() => {
                  focusedKeyRef.current = null;
                  commitTextField('volumeMixNotes', drafts.volumeMixNotes);
                }}
              />
            </Field>
          </div>

          {/* 4. Collapsible Raw Colloquial Seed & 3-Question Triage (Silent-by-Default) */}
          <div className="overview-philosophy__subcard" data-testid="philosophy-seed-triage-card">
            <div className="overview-philosophy__subcard-head">
              <div className="overview-philosophy__subcard-title-wrap">
                <span className="overview-contract-label">
                  {t('overview.philosophy.seedTriageTitle')}
                </span>
                {seedTriageFilledCount > 0 && (
                  <Badge
                    size="small"
                    appearance="tint"
                    color="informative"
                    data-testid="philosophy-seed-triage-badge"
                  >
                    {t('overview.philosophy.seedTriageFilledBadge', {
                      count: seedTriageFilledCount,
                    })}
                  </Badge>
                )}
              </div>
              <Button
                size="small"
                appearance="subtle"
                data-testid="philosophy-seed-triage-toggle"
                aria-expanded={seedExpanded}
                aria-controls={seedExpanded ? 'overview-philosophy-seed-body' : undefined}
                icon={
                  <FluentIcon
                    name="chevronDown"
                    className={`overview-chevron${seedExpanded ? ' is-open' : ''}`}
                  />
                }
                iconPosition="after"
                onClick={() => setSeedExpanded((prev) => !prev)}
              >
                {seedExpanded ? t('overview.philosophy.collapse') : t('overview.philosophy.expand')}
              </Button>
            </div>
            <SpringCollapse
              open={seedExpanded}
              id="overview-philosophy-seed-body"
              className="overview-collapse-host"
            >
              <div className="overview-philosophy__subcard-body">
                <p className="overview-philosophy__hint">
                  {t('overview.philosophy.seedTriageHint')}
                </p>
                <Field label={t('overview.philosophy.rawColloquialSeedLabel')}>
                  <Textarea
                    size="small"
                    rows={3}
                    maxLength={TEXT_FIELD_LIMITS.rawColloquialSeed}
                    disabled={isSandboxShowcase}
                    data-testid="philosophy-raw-seed"
                    aria-label={t('overview.philosophy.rawColloquialSeedLabel')}
                    placeholder={t('overview.philosophy.rawColloquialSeedPlaceholder')}
                    value={drafts.rawColloquialSeed}
                    onFocus={() => {
                      focusedKeyRef.current = 'rawColloquialSeed';
                    }}
                    onChange={(_, data) =>
                      setDrafts((prev) => ({ ...prev, rawColloquialSeed: data.value }))
                    }
                    onBlur={() => {
                      focusedKeyRef.current = null;
                      commitTextField('rawColloquialSeed', drafts.rawColloquialSeed);
                    }}
                  />
                </Field>
                <div className="overview-philosophy__triage-grid">
                  {TRIAGE_KEYS.map((triageKey) => {
                    const draftKey: DraftFieldKey = `triage_${triageKey}`;
                    const cap = `${triageKey[0]!.toUpperCase()}${triageKey.slice(1)}`;
                    const labelKey = `overview.philosophy.triage${cap}Label`;
                    const placeholderKey = `overview.philosophy.triage${cap}Placeholder`;
                    return (
                      <Field key={triageKey} label={t(labelKey)}>
                        <Input
                          size="small"
                          maxLength={TRIAGE_FIELD_LIMIT}
                          disabled={isSandboxShowcase}
                          data-testid={`philosophy-triage-${triageKey}`}
                          aria-label={t(labelKey)}
                          placeholder={t(placeholderKey)}
                          value={drafts[draftKey]}
                          onFocus={() => {
                            focusedKeyRef.current = draftKey;
                          }}
                          onChange={(_, data) =>
                            setDrafts((prev) => ({ ...prev, [draftKey]: data.value }))
                          }
                          onBlur={() => {
                            focusedKeyRef.current = null;
                            commitTriageField(triageKey, drafts[draftKey]);
                          }}
                        />
                      </Field>
                    );
                  })}
                </div>
              </div>
            </SpringCollapse>
          </div>

          {/* 5. Read-Only Synced Summary for Expression Light & Primary Rulers */}
          <PhilosophyProseScaleSummary
            calibration={effectiveCalibration}
            legacyExpressionLight={philosophy?.expressionLightSource}
            legacyRubrics={philosophy?.coreProseRubrics}
            onOpenWritingRules={handleOpenWritingRules}
            t={t}
          />
        </div>
      </SpringCollapse>
    </section>
  );
}
