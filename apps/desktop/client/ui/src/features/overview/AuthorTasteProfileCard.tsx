import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BRIDGE_PREFERENCES,
  DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS,
  DUAL_CLIMAX_DEFAULT_STRATEGIES,
  WRITING_ORIENTATIONS,
  type AuthorObsessionItem,
  type AuthorTabooEntry,
  type AuthorTasteProfile,
  type BridgePreference,
  type DualClimaxDefaultStrategy,
  type ObsessionCadence,
  type WritingOrientation,
} from '@closure/shared-contracts';
import { Badge, Button, Field, FluentIcon, Select, Textarea } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { randomUUID } from '../../shared/util/id';
import { resolveUiAllowAdult } from '../craft/craftHubNavigation';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { type TasteEntityOption } from './AuthorTasteFineTunePanels';
import { AuthorTasteObsessionsBlock, AuthorTasteTaboosBlock } from './AuthorTasteListItems';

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

function readEntityOptions(rawCards: unknown): TasteEntityOption[] {
  if (!Array.isArray(rawCards)) return [];
  const options: TasteEntityOption[] = [];
  const seen = new Set<string>();
  for (const card of rawCards) {
    if (!card || typeof card !== 'object') continue;
    const rec = card as { id?: unknown; name?: unknown; type?: unknown };
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const type = typeof rec.type === 'string' ? rec.type.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    options.push({ id, name, type });
  }
  return options.sort(
    (a, b) => (a.type === 'character' ? 0 : 1) - (b.type === 'character' ? 0 : 1),
  );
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
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const updateField = useAppStore((s) => s.updateField);

  const profile = useMemo(() => readAuthorTasteProfile(rawBrief), [rawBrief]);
  const allowAdult = useMemo(
    () => resolveUiAllowAdult(currentProject, projectWritingRulesByPath),
    [currentProject, projectWritingRulesByPath],
  );
  const entityOptions = useMemo(() => readEntityOptions(rawAssetCards), [rawAssetCards]);
  const entityNameById = useMemo(
    () => new Map(entityOptions.map((opt) => [opt.id, opt.name])),
    [entityOptions],
  );

  // Fail-closed: hide adult_only items completely with zero existence hint on public-only books.
  const visibleObsessions = useMemo(
    () =>
      allowAdult
        ? profile.obsessions
        : profile.obsessions.filter((item) => item.ratingScope !== 'adult_only'),
    [allowAdult, profile.obsessions],
  );
  const visibleTaboos = useMemo(
    () =>
      allowAdult
        ? profile.structuredTaboos
        : profile.structuredTaboos.filter((entry) => entry.ratingScope !== 'adult_only'),
    [allowAdult, profile.structuredTaboos],
  );

  const [expanded, setExpanded] = useState(false);
  const [expandedObsId, setExpandedObsId] = useState<string | null>(null);
  const [expandedTabooId, setExpandedTabooId] = useState<string | null>(null);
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
    setExpandedObsId(null);
    setExpandedTabooId(null);
  }
  useEffect(() => {
    if (!originFocusedRef.current) setOriginDraft(profile.originDrive);
  }, [profile.originDrive]);

  const inferredCount = visibleObsessions.filter(
    (item) => item.confidence === 'inferred_low',
  ).length;
  const totalBadgeCount = visibleObsessions.length + visibleTaboos.length;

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

  const handlePatchObsession = (id: string, patch: Partial<AuthorObsessionItem>) =>
    commitProfile({
      obsessions: profile.obsessions.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  const handleRemoveObsession = (id: string) => {
    if (expandedObsId === id) setExpandedObsId(null);
    commitProfile({ obsessions: profile.obsessions.filter((item) => item.id !== id) });
  };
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

  const handlePatchTaboo = (id: string, patch: Partial<AuthorTabooEntry>) =>
    commitProfile({
      structuredTaboos: profile.structuredTaboos.map((entry) =>
        entry.id === id ? { ...entry, ...patch } : entry,
      ),
    });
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
  const handleRemoveTaboo = (id: string) => {
    if (expandedTabooId === id) setExpandedTabooId(null);
    commitProfile({ structuredTaboos: profile.structuredTaboos.filter((item) => item.id !== id) });
  };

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

          <AuthorTasteObsessionsBlock
            localId={localId}
            items={visibleObsessions}
            expandedId={expandedObsId}
            onToggleExpand={(id) => setExpandedObsId((cur) => (cur === id ? null : id))}
            entityOptions={entityOptions}
            entityNameById={entityNameById}
            allowAdult={allowAdult}
            isSandboxShowcase={isSandboxShowcase}
            newTitle={newObsTitle}
            newMotive={newObsMotive}
            newCadence={newObsCadence}
            onNewTitleChange={setNewObsTitle}
            onNewMotiveChange={setNewObsMotive}
            onNewCadenceChange={setNewObsCadence}
            onAdd={handleAddObsession}
            onConfirm={(id) => handlePatchObsession(id, { confidence: 'author_confirmed' })}
            onRemove={handleRemoveObsession}
            onPatch={handlePatchObsession}
            t={t}
          />

          <AuthorTasteTaboosBlock
            localId={localId}
            entries={visibleTaboos}
            expandedId={expandedTabooId}
            onToggleExpand={(id) => setExpandedTabooId((cur) => (cur === id ? null : id))}
            allowAdult={allowAdult}
            isSandboxShowcase={isSandboxShowcase}
            newTitle={newTabooTitle}
            newDesc={newTabooDesc}
            onNewTitleChange={setNewTabooTitle}
            onNewDescChange={setNewTabooDesc}
            onAdd={handleAddTaboo}
            onRemove={handleRemoveTaboo}
            onPatch={handlePatchTaboo}
            t={t}
          />
        </div>
      </SpringCollapse>
    </div>
  );
}
