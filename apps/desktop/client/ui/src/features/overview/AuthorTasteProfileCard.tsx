import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BRIDGE_PREFERENCES,
  DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS,
  DUAL_CLIMAX_DEFAULT_STRATEGIES,
  OBSESSION_CADENCES,
  WRITING_ORIENTATIONS,
  type AuthorObsessionItem,
  type AuthorTabooEntry,
  type AuthorTasteProfile,
  type BridgePreference,
  type DualClimaxDefaultStrategy,
  type ObsessionCadence,
  type WritingOrientation,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { randomUUID } from '../../shared/util/id';
import { notifySandboxReadonly } from '../tour/sandboxGuard';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const DEFAULT_PROFILE: AuthorTasteProfile = {
  writingOrientation: 'living_human_default',
  originDrive: '',
  bridgePreference: 'balanced',
  dualClimaxDefaultStrategy: 'undecided',
  obsessions: [],
  structuredTaboos: [],
};

function pickEnum<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function readAuthorTasteProfile(rawBrief: unknown): AuthorTasteProfile {
  const brief =
    rawBrief && typeof rawBrief === 'object' ? (rawBrief as Record<string, unknown>) : null;
  const raw =
    brief?.author_taste_profile && typeof brief.author_taste_profile === 'object'
      ? (brief.author_taste_profile as Partial<AuthorTasteProfile>)
      : null;
  if (!raw) return DEFAULT_PROFILE;
  return {
    writingOrientation: pickEnum(
      WRITING_ORIENTATIONS,
      raw.writingOrientation,
      'living_human_default',
    ),
    originDrive: typeof raw.originDrive === 'string' ? raw.originDrive : '',
    bridgePreference: pickEnum(BRIDGE_PREFERENCES, raw.bridgePreference, 'balanced'),
    dualClimaxDefaultStrategy: pickEnum(
      DUAL_CLIMAX_DEFAULT_STRATEGIES,
      raw.dualClimaxDefaultStrategy,
      'undecided',
    ),
    obsessions: Array.isArray(raw.obsessions) ? raw.obsessions : [],
    structuredTaboos: Array.isArray(raw.structuredTaboos) ? raw.structuredTaboos : [],
    ...(typeof raw.updatedAtIso === 'string' ? { updatedAtIso: raw.updatedAtIso } : {}),
  };
}

export interface AuthorTasteProfileCardProps {
  projectPath?: string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  t: Translate;
}

/** Silent-by-default collapsible card for author orientation, obsessions, taboos, and dual-focus strategy. */
export function AuthorTasteProfileCard({
  projectPath,
  isSandboxShowcase,
  resolvedLocale,
  t,
}: AuthorTasteProfileCardProps) {
  const localId = useId();
  const rawBrief = useAppStore((s) => s.creativeFields.creative_brief);
  const updateField = useAppStore((s) => s.updateField);
  const profile = useMemo(() => readAuthorTasteProfile(rawBrief), [rawBrief]);

  const [expanded, setExpanded] = useState(false);
  const [originDraft, setOriginDraft] = useState(profile.originDrive);
  const originFocusedRef = useRef(false);
  const [newObsTitle, setNewObsTitle] = useState('');
  const [newObsMotive, setNewObsMotive] = useState('');
  const [newObsCadence, setNewObsCadence] = useState<ObsessionCadence>('opportunistic_treat');
  const [newTabooTitle, setNewTabooTitle] = useState('');
  const [newTabooDesc, setNewTabooDesc] = useState('');

  const [prevProjectPath, setPrevProjectPath] = useState(projectPath);
  if (prevProjectPath !== projectPath) {
    setPrevProjectPath(projectPath);
    setExpanded(false);
  }
  useEffect(() => {
    if (!originFocusedRef.current) setOriginDraft(profile.originDrive);
  }, [profile.originDrive]);

  const inferredCount = profile.obsessions.filter(
    (item) => item.confidence === 'inferred_low',
  ).length;
  const totalBadgeCount = profile.obsessions.length + profile.structuredTaboos.length;

  const commitProfile = (patch: Partial<AuthorTasteProfile>) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const baseBrief =
      rawBrief && typeof rawBrief === 'object' ? (rawBrief as Record<string, unknown>) : {};
    const nextProfile: AuthorTasteProfile = {
      ...profile,
      ...patch,
      updatedAtIso: new Date().toISOString(),
    };
    updateField('creative_brief', {
      ...baseBrief,
      rawRequirement: typeof baseBrief.rawRequirement === 'string' ? baseBrief.rawRequirement : '',
      author_taste_profile: nextProfile,
    });
  };

  const handleConfirmObsession = (id: string) =>
    commitProfile({
      obsessions: profile.obsessions.map((item) =>
        item.id === id ? { ...item, confidence: 'author_confirmed' } : item,
      ),
    });
  const handleRemoveObsession = (id: string) =>
    commitProfile({ obsessions: profile.obsessions.filter((item) => item.id !== id) });
  const handleAddObsession = () => {
    const title = newObsTitle.trim();
    if (!title) return;
    const item: AuthorObsessionItem = {
      id: `obs-${randomUUID()}`,
      kind: 'custom_obsession',
      title: title.slice(0, 120),
      motive: (newObsMotive.trim() || title).slice(0, 300),
      cadence: newObsCadence,
      confidence: 'author_confirmed',
      ratingScope: 'general',
    };
    commitProfile({ obsessions: [...profile.obsessions, item] });
    setNewObsTitle('');
    setNewObsMotive('');
  };

  const handleAddTaboo = () => {
    const title = newTabooTitle.trim();
    if (!title) return;
    const entry: AuthorTabooEntry = {
      id: `taboo-${randomUUID()}`,
      title: title.slice(0, 120),
      description: (newTabooDesc.trim() || title).slice(0, 400),
      ratingScope: 'general',
      enforcement: 'hard_on_endorsement',
    };
    commitProfile({ structuredTaboos: [...profile.structuredTaboos, entry] });
    setNewTabooTitle('');
    setNewTabooDesc('');
  };
  const handleRemoveTaboo = (id: string) =>
    commitProfile({ structuredTaboos: profile.structuredTaboos.filter((item) => item.id !== id) });

  const bodyId = `${localId}-taste-body`;

  return (
    <div className="overview-philosophy__subcard" data-testid="author-taste-profile-card">
      <div className="overview-philosophy__subcard-head">
        <div className="overview-philosophy__subcard-title-wrap">
          <span className="overview-contract-label">{t('overview.philosophy.taste.title')}</span>
          {totalBadgeCount > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color={inferredCount > 0 ? 'warning' : 'informative'}
              data-testid="author-taste-summary-badge"
            >
              {inferredCount > 0
                ? t('overview.philosophy.taste.pendingConfirmBadge', { count: inferredCount })
                : t('overview.philosophy.taste.countBadge', { count: totalBadgeCount })}
            </Badge>
          )}
        </div>
        <Button
          size="small"
          appearance="subtle"
          data-testid="author-taste-toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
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

      <SpringCollapse open={expanded} id={bodyId} className="overview-collapse-host">
        <div className="overview-philosophy__subcard-body">
          <p className="overview-philosophy__hint">{t('overview.philosophy.taste.subtitle')}</p>

          <Field label={t('overview.philosophy.taste.orientationLabel')}>
            <SegmentedControl
              size="md"
              aria-label={t('overview.philosophy.taste.orientationLabel')}
              value={profile.writingOrientation}
              onChange={(val) => commitProfile({ writingOrientation: val as WritingOrientation })}
              options={WRITING_ORIENTATIONS.map((opt) => ({
                value: opt,
                disabled: isSandboxShowcase,
                label: t(`overview.philosophy.taste.orientation_${opt}`),
                testId: `author-taste-orientation-${opt}`,
              }))}
            />
          </Field>

          <Field label={t('overview.philosophy.taste.originDriveLabel')}>
            <Textarea
              size="small"
              rows={2}
              maxLength={DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS}
              disabled={isSandboxShowcase}
              data-testid="author-taste-origin-drive"
              placeholder={t('overview.philosophy.taste.originDrivePlaceholder')}
              value={originDraft}
              onFocus={() => {
                originFocusedRef.current = true;
              }}
              onChange={(_, data) => setOriginDraft(data.value)}
              onBlur={() => {
                originFocusedRef.current = false;
                const trimmed = originDraft
                  .trim()
                  .slice(0, DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS);
                if (trimmed !== profile.originDrive.trim()) commitProfile({ originDrive: trimmed });
              }}
            />
          </Field>

          <Field label={t('overview.philosophy.taste.bridgeLabel')}>
            <SegmentedControl
              size="md"
              aria-label={t('overview.philosophy.taste.bridgeLabel')}
              value={profile.bridgePreference}
              onChange={(val) => commitProfile({ bridgePreference: val as BridgePreference })}
              options={BRIDGE_PREFERENCES.map((opt) => ({
                value: opt,
                disabled: isSandboxShowcase,
                label: t(`overview.philosophy.taste.bridge_${opt}`),
                testId: `author-taste-bridge-${opt}`,
              }))}
            />
          </Field>

          <Field label={t('overview.philosophy.taste.dualClimaxLabel')}>
            <Select
              size="small"
              disabled={isSandboxShowcase}
              data-testid="author-taste-dual-climax-select"
              value={profile.dualClimaxDefaultStrategy}
              onChange={(_, data) =>
                commitProfile({
                  dualClimaxDefaultStrategy: data.value as DualClimaxDefaultStrategy,
                })
              }
            >
              {DUAL_CLIMAX_DEFAULT_STRATEGIES.map((opt) => (
                <option key={opt} value={opt}>
                  {t(`overview.philosophy.taste.dualClimax_${opt}`)}
                </option>
              ))}
            </Select>
          </Field>
          <p className="overview-philosophy__hint">
            {t('overview.philosophy.taste.dualClimaxHint')}
          </p>

          <div className="overview-philosophy__block" data-testid="author-taste-obsessions">
            <span className="overview-contract-label">
              {t('overview.philosophy.taste.obsessionsLabel')}
            </span>
            {profile.obsessions.map((item) => {
              const isInferred = item.confidence === 'inferred_low';
              return (
                <div
                  key={item.id}
                  className="overview-contract-rule"
                  data-testid={`author-obsession-${item.id}`}
                >
                  <div className="overview-contract-rule__copy">
                    <div className="overview-contract-group__head">
                      <span className="overview-contract-rule__title">{item.title}</span>
                      <div className="overview-setup-deck__title-row">
                        <Badge size="small" appearance="outline" color="subtle">
                          {t(`overview.philosophy.taste.cadence_${item.cadence}`)}
                        </Badge>
                        {isInferred && (
                          <Badge
                            size="small"
                            appearance="tint"
                            color="warning"
                            data-testid={`author-obsession-inferred-${item.id}`}
                          >
                            {t('overview.philosophy.taste.inferredBadge')}
                          </Badge>
                        )}
                      </div>
                    </div>
                    {item.motive && <p className="overview-contract-rule-text">{item.motive}</p>}
                  </div>
                  {!isSandboxShowcase && (
                    <div className="overview-contract-card-actions">
                      {isInferred && (
                        <Button
                          size="small"
                          appearance="secondary"
                          icon={<FluentIcon name="check" />}
                          data-testid={`author-obsession-confirm-${item.id}`}
                          onClick={() => handleConfirmObsession(item.id)}
                        >
                          {t('overview.philosophy.taste.confirmBtn')}
                        </Button>
                      )}
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="close" />}
                        aria-label={t('overview.philosophy.taste.dismissAria', {
                          title: item.title,
                        })}
                        data-testid={`author-obsession-dismiss-${item.id}`}
                        onClick={() => handleRemoveObsession(item.id)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            {!isSandboxShowcase && (
              <div className="overview-philosophy__triage-grid">
                <Input
                  size="small"
                  maxLength={120}
                  data-testid="author-obsession-title-input"
                  placeholder={t('overview.philosophy.taste.obsessionTitlePlaceholder')}
                  value={newObsTitle}
                  onChange={(_, d) => setNewObsTitle(d.value)}
                />
                <Input
                  size="small"
                  maxLength={300}
                  data-testid="author-obsession-motive-input"
                  placeholder={t('overview.philosophy.taste.obsessionMotivePlaceholder')}
                  value={newObsMotive}
                  onChange={(_, d) => setNewObsMotive(d.value)}
                />
                <Select
                  size="small"
                  data-testid="author-obsession-cadence-select"
                  value={newObsCadence}
                  onChange={(_, d) => setNewObsCadence(d.value as ObsessionCadence)}
                >
                  {OBSESSION_CADENCES.map((c) => (
                    <option key={c} value={c}>
                      {t(`overview.philosophy.taste.cadence_${c}`)}
                    </option>
                  ))}
                </Select>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="add" />}
                  disabled={!newObsTitle.trim()}
                  data-testid="author-obsession-add-btn"
                  onClick={handleAddObsession}
                >
                  {t('overview.philosophy.taste.addObsessionBtn')}
                </Button>
              </div>
            )}
          </div>

          <div className="overview-philosophy__block" data-testid="author-taste-taboos">
            <span className="overview-contract-label">
              {t('overview.philosophy.taste.taboosLabel')}
            </span>
            {profile.structuredTaboos.map((entry) => (
              <div
                key={entry.id}
                className="overview-contract-rule"
                data-testid={`author-taboo-${entry.id}`}
              >
                <div className="overview-contract-rule__copy">
                  <span className="overview-contract-rule__title">{entry.title}</span>
                  {entry.description && (
                    <p className="overview-contract-rule-text">{entry.description}</p>
                  )}
                </div>
                {!isSandboxShowcase && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="close" />}
                    aria-label={t('overview.philosophy.taste.removeTabooAria', {
                      title: entry.title,
                    })}
                    data-testid={`author-taboo-remove-${entry.id}`}
                    onClick={() => handleRemoveTaboo(entry.id)}
                  />
                )}
              </div>
            ))}
            {!isSandboxShowcase && (
              <div className="overview-philosophy__triage-grid">
                <Input
                  size="small"
                  maxLength={120}
                  data-testid="author-taboo-title-input"
                  placeholder={t('overview.philosophy.taste.tabooTitlePlaceholder')}
                  value={newTabooTitle}
                  onChange={(_, d) => setNewTabooTitle(d.value)}
                />
                <Input
                  size="small"
                  maxLength={400}
                  data-testid="author-taboo-desc-input"
                  placeholder={t('overview.philosophy.taste.tabooDescPlaceholder')}
                  value={newTabooDesc}
                  onChange={(_, d) => setNewTabooDesc(d.value)}
                />
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="add" />}
                  disabled={!newTabooTitle.trim()}
                  data-testid="author-taboo-add-btn"
                  onClick={handleAddTaboo}
                >
                  {t('overview.philosophy.taste.addTabooBtn')}
                </Button>
              </div>
            )}
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
