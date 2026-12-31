import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  HINDSIGHT_DOMAINS,
  HINDSIGHT_SCOPES,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightMemoryUnit,
  type HindsightRatingScope,
  type HindsightScope,
} from '@closure/shared-contracts';
import {
  EMPTY_HINDSIGHT_LIST,
  hasHindsightBridge,
  hindsightApi,
  type HindsightListResult,
} from '../../shared/api/hindsightApi';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
  Switch,
  Tab,
  TabList,
  Textarea,
  type FluentIconName,
} from '../../shared/components/fluent';
import { AlertBanner, FieldError, InlineNotice } from '../../shared/components/feedback';
import { EmptyState, LoadingState, MarkdownView } from '../../shared/components/shells';
import { ContentTransition, SpringCollapse } from '../../shared/components/motion';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

type HindsightSubView = 'directives' | 'observations' | 'mentalModels' | 'selfEvolved' | 'history';

const NEXT_PROMOTE_SCOPE: Readonly<Record<HindsightScope, HindsightScope | null>> = {
  chapter: 'project',
  project: 'global',
  global: null,
};

export function resolveNextPromoteScope(
  currentScope: HindsightScope,
  ratingScope: HindsightRatingScope,
): HindsightScope | null {
  const next = NEXT_PROMOTE_SCOPE[currentScope];
  if (!next) return null;
  if (next === 'global' && ratingScope === 'adult_only') return null;
  return next;
}

export interface HindsightMemorySectionProps {
  projectPath?: string;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function HindsightMemorySection({
  projectPath,
  readOnly = false,
  t,
}: HindsightMemorySectionProps) {
  const bridgeReady = hasHindsightBridge();
  const [subView, setSubView] = useState<HindsightSubView>('directives');
  const [domainFilter, setDomainFilter] = useState<HindsightDomain | 'all'>('all');
  const [includeGlobal, setIncludeGlobal] = useState(true);
  const [data, setData] = useState<HindsightListResult>(EMPTY_HINDSIGHT_LIST);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [tombstoneNotice, setTombstoneNotice] = useState<string | null>(null);

  const [addFormOpen, setAddFormOpen] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [draftReplacement, setDraftReplacement] = useState('');
  const [draftDomain, setDraftDomain] = useState<HindsightDomain>('prose_style');
  const [draftScope, setDraftScope] = useState<HindsightScope>('project');
  const [draftRatingScope, setDraftRatingScope] = useState<HindsightRatingScope>('general');
  const [draftLocked, setDraftLocked] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const activeProjectPathRef = useRef(projectPath);
  activeProjectPathRef.current = projectPath;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setAddFormOpen(false);
    setDraftContent('');
    setDraftReplacement('');
    setDraftRatingScope('general');
    setFormError(null);
    setErrorMessage(null);
    setTombstoneNotice(null);
    setData(EMPTY_HINDSIGHT_LIST);
  }, [projectPath]);

  const loadMemory = useCallback(async () => {
    if (!projectPath || !bridgeReady) {
      setData(EMPTY_HINDSIGHT_LIST);
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await hindsightApi.list({
        projectPath,
        ...(domainFilter !== 'all' ? { domain: domainFilter } : {}),
        status: 'all',
        includeGlobal,
      });
      if (
        !mountedRef.current ||
        loadSeqRef.current !== seq ||
        !sameProjectPath(activeProjectPathRef.current, projectPath)
      ) {
        return;
      }
      setData(res);
      if (!res.effectiveAllowAdult) setDraftRatingScope('general');
    } catch (err) {
      if (
        !mountedRef.current ||
        loadSeqRef.current !== seq ||
        !sameProjectPath(activeProjectPathRef.current, projectPath)
      ) {
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) setLoading(false);
    }
  }, [projectPath, bridgeReady, domainFilter, includeGlobal]);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory]);

  // Cross-Module Hook #11: Auto-refresh on `hindsight:changed` via `closure:tool-event`.
  useEffect(() => {
    if (!projectPath) return;
    const onToolEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ type?: string; projectPath?: string }>).detail;
      if (detail?.type !== 'hindsight:changed') return;
      if (detail.projectPath && !sameProjectPath(detail.projectPath, projectPath)) return;
      void loadMemory();
    };
    window.addEventListener('closure:tool-event', onToolEvent);
    return () => window.removeEventListener('closure:tool-event', onToolEvent);
  }, [projectPath, loadMemory]);

  const isWriteDisabled = readOnly || data.sandboxShortCircuited || !bridgeReady || !projectPath;

  const activeDirectives = useMemo(
    () => data.directives.filter((item) => item.status === 'active'),
    [data.directives],
  );
  const observations = useMemo(
    () =>
      data.activeUnits.filter((u) => u.source !== 'self_revision_lesson' && u.status === 'active'),
    [data.activeUnits],
  );
  const selfEvolutionModel = useMemo(
    () => data.mentalModels.find((m) => m.modelKey === 'craft_evolution_ledger') ?? null,
    [data.mentalModels],
  );
  const supersededIds = useMemo(
    () => new Set(data.supersededUnits.map((u) => u.unitId)),
    [data.supersededUnits],
  );
  const historyEntries = useMemo(() => {
    const timelineItems = data.timeline.filter(
      (entry) => entry.status === 'superseded' || entry.status === 'retracted',
    );
    if (timelineItems.length > 0) return timelineItems;
    return data.supersededUnits.map((u) => ({
      unitId: u.unitId,
      supersededBy: u.supersededBy,
      canonicalKey: u.canonicalKey,
      domain: u.domain,
      scope: u.scope,
      ratingScope: u.ratingScope,
      status: u.status,
      content: u.content,
      proofCount: u.proofCount,
      locked: u.locked,
      updatedAtMs: u.updatedAtMs,
    }));
  }, [data.timeline, data.supersededUnits]);

  const runMutation = async <T extends { ok: true } | { ok: false; error: string }>(
    key: string,
    exec: () => Promise<T>,
    onSuccess?: (res: Extract<T, { ok: true }>) => void,
  ) => {
    if (isWriteDisabled || !projectPath) return;
    setBusyKey(key);
    setErrorMessage(null);
    try {
      const res = await exec();
      if (!res.ok) {
        if (mountedRef.current) setErrorMessage(res.error);
        return;
      }
      onSuccess?.(res as Extract<T, { ok: true }>);
      await loadMemory();
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleAddDirective = async () => {
    if (isWriteDisabled || !projectPath) return;
    const content = draftContent.trim();
    if (!content) {
      setFormError(t('writingRulesStudio.hindsight.contentRequired'));
      return;
    }
    const effectiveRating: HindsightRatingScope = data.effectiveAllowAdult
      ? draftRatingScope
      : 'general';
    const effectiveScope: HindsightScope =
      effectiveRating === 'adult_only' && draftScope === 'global' ? 'project' : draftScope;

    setFormError(null);
    await runMutation(
      'retain',
      () =>
        hindsightApi.retain({
          projectPath,
          content,
          positiveReplacement: draftReplacement.trim() || undefined,
          domain: draftDomain,
          scope: effectiveScope,
          ratingScope: effectiveRating,
          locked: draftLocked,
          asDirective: true,
        }),
      () => {
        setDraftContent('');
        setDraftReplacement('');
        setDraftLocked(false);
        setAddFormOpen(false);
      },
    );
  };

  const handleToggleLock = (target: { unitId?: string; directiveId?: string; locked: boolean }) =>
    runMutation(`lock:${target.directiveId ?? target.unitId ?? ''}`, () =>
      hindsightApi.toggleLock({
        projectPath: projectPath!,
        ...(target.unitId ? { unitId: target.unitId } : {}),
        ...(target.directiveId ? { directiveId: target.directiveId } : {}),
        locked: !target.locked,
      }),
    );

  const handleRetract = (target: { unitId?: string; directiveId?: string; label: string }) =>
    runMutation(
      `retract:${target.directiveId ?? target.unitId ?? ''}`,
      () =>
        hindsightApi.retract({
          projectPath: projectPath!,
          ...(target.unitId ? { unitId: target.unitId } : {}),
          ...(target.directiveId ? { directiveId: target.directiveId } : {}),
          recordAntiRelearnTombstone: true,
        }),
      (res) => {
        setTombstoneNotice(
          t('writingRulesStudio.hindsight.tombstoneNotice', {
            count: Math.max(1, res.result.recordedFingerprints.length),
            label: target.label.slice(0, 48),
          }),
        );
      },
    );

  const handlePromoteScope = (unitId: string, targetScope: HindsightScope) =>
    runMutation(`promote:${unitId}`, () =>
      hindsightApi.promoteScope({ projectPath: projectPath!, unitId, targetScope }),
    );

  const handleRestoreSuperseded = (unitId: string) =>
    runMutation(`restore:${unitId}`, () =>
      hindsightApi.restoreSuperseded({ projectPath: projectPath!, unitId }),
    );

  const handleReflectNow = () =>
    runMutation('reflect', () =>
      hindsightApi.reflectNow({ projectPath: projectPath!, forceRebuild: true, includeGlobal }),
    );

  const renderEmpty = (iconName: FluentIconName, titleKey: string, descKey: string) => (
    <EmptyState
      iconName={iconName}
      decorated={false}
      title={t(`writingRulesStudio.hindsight.${titleKey}`)}
      description={t(`writingRulesStudio.hindsight.${descKey}`)}
    />
  );

  const renderCardActions = (opts: {
    id: string;
    prefix: string;
    directiveId?: string;
    unitId?: string;
    locked: boolean;
    label: string;
    promoteTarget: HindsightScope | null;
  }) => {
    const disabled = isWriteDisabled || busyKey !== null;
    const { directiveId, unitId, locked, label, promoteTarget } = opts;
    const lockLabel = t(`writingRulesStudio.hindsight.${locked ? 'unlockBtn' : 'lockBtn'}`);
    const promoteLabel = promoteTarget
      ? t(`writingRulesStudio.hindsight.promoteTo_${promoteTarget}`)
      : '';
    const retractLabel = t('writingRulesStudio.hindsight.retractBtn');
    const snippet = label.trim().slice(0, 48);
    const withCtx = (action: string) => (snippet ? `${action}: ${snippet}` : action);
    return (
      <div className="wr-hindsight-card__actions">
        <Button
          size="small"
          appearance="subtle"
          disabled={disabled}
          aria-label={withCtx(lockLabel)}
          icon={<FluentIcon name="shield" filled={locked} />}
          data-testid={`${opts.prefix}-lock-${opts.id}`}
          onClick={() => void handleToggleLock({ directiveId, unitId, locked })}
        >
          {lockLabel}
        </Button>
        {unitId && promoteTarget && (
          <Button
            size="small"
            appearance="subtle"
            disabled={disabled}
            aria-label={withCtx(promoteLabel)}
            icon={<FluentIcon name="upload" />}
            data-testid={`${opts.prefix}-promote-${opts.id}`}
            onClick={() => void handlePromoteScope(unitId, promoteTarget)}
          >
            {promoteLabel}
          </Button>
        )}
        <Button
          size="small"
          appearance="subtle"
          disabled={disabled}
          aria-label={withCtx(retractLabel)}
          icon={<FluentIcon name="delete" />}
          data-testid={`${opts.prefix}-retract-${opts.id}`}
          onClick={() => void handleRetract({ directiveId, unitId, label })}
        >
          {retractLabel}
        </Button>
      </div>
    );
  };

  const renderDirectiveCard = (dir: HindsightDirective) => (
    <div
      key={dir.directiveId}
      className="wr-hindsight-card"
      data-testid={`hindsight-directive-${dir.directiveId}`}
    >
      <div className="wr-hindsight-card__top">
        <div className="wr-hindsight-card__badges">
          <Badge appearance="tint" color="brand">
            {t(`writingRulesStudio.hindsight.domain_${dir.domain}`)}
          </Badge>
          <Badge appearance="outline" color={dir.locked ? 'warning' : 'informative'}>
            {dir.locked
              ? t('writingRulesStudio.hindsight.lockedLabel')
              : t(`writingRulesStudio.hindsight.scope_${dir.scope}`)}
          </Badge>
        </div>
        {renderCardActions({
          id: dir.directiveId,
          prefix: 'hindsight',
          directiveId: dir.directiveId,
          unitId: dir.unitId ?? undefined,
          locked: dir.locked,
          label: dir.content,
          promoteTarget: dir.unitId ? resolveNextPromoteScope(dir.scope, dir.ratingScope) : null,
        })}
      </div>
      <p className="wr-hindsight-card__content">{dir.content}</p>
      {dir.positiveReplacement && (
        <p className="wr-hindsight-card__replacement">
          {t('writingRulesStudio.hindsight.replacementPrefix', { text: dir.positiveReplacement })}
        </p>
      )}
    </div>
  );

  const renderUnitCard = (unit: HindsightMemoryUnit, testPrefix: string) => (
    <div
      key={unit.unitId}
      className="wr-hindsight-card"
      data-testid={`${testPrefix}-${unit.unitId}`}
    >
      <div className="wr-hindsight-card__top">
        <div className="wr-hindsight-card__badges">
          <Badge appearance="tint" color="informative">
            {t('writingRulesStudio.hindsight.reinforceCount', { count: unit.proofCount })}
          </Badge>
          <Badge appearance="outline" color={unit.locked ? 'warning' : 'subtle'}>
            {t(`writingRulesStudio.hindsight.domain_${unit.domain}`)} ·{' '}
            {t(`writingRulesStudio.hindsight.scope_${unit.scope}`)}
          </Badge>
        </div>
        {renderCardActions({
          id: unit.unitId,
          prefix: 'hindsight-unit',
          unitId: unit.unitId,
          locked: unit.locked,
          label: unit.content,
          promoteTarget: resolveNextPromoteScope(unit.scope, unit.ratingScope),
        })}
      </div>
      <p className="wr-hindsight-card__content">{unit.content}</p>
      {unit.positiveReplacement && (
        <p className="wr-hindsight-card__replacement">
          {t('writingRulesStudio.hindsight.replacementPrefix', { text: unit.positiveReplacement })}
        </p>
      )}
    </div>
  );

  const subtabs: Array<{ value: HindsightSubView; testId: string; label: string }> = [
    {
      value: 'directives',
      testId: 'hindsight-subtab-directives',
      label: t('writingRulesStudio.hindsight.subtabDirectives', { count: activeDirectives.length }),
    },
    {
      value: 'observations',
      testId: 'hindsight-subtab-observations',
      label: t('writingRulesStudio.hindsight.subtabObservations', { count: observations.length }),
    },
    {
      value: 'mentalModels',
      testId: 'hindsight-subtab-models',
      label: t('writingRulesStudio.hindsight.subtabModels', { count: data.mentalModels.length }),
    },
    {
      value: 'selfEvolved',
      testId: 'hindsight-subtab-self-evolved',
      label: t('writingRulesStudio.hindsight.subtabSelfEvolved', {
        count: data.selfEvolutionLedger.length,
      }),
    },
    {
      value: 'history',
      testId: 'hindsight-subtab-history',
      label: t('writingRulesStudio.hindsight.subtabHistory', { count: historyEntries.length }),
    },
  ];

  return (
    <section className="wr-section" data-testid="hindsight-memory-section">
      <div className="wr-section-header">
        <div>
          <h3 className="wr-section-title">{t('writingRulesStudio.hindsight.sectionTitle')}</h3>
          <p className="wr-section-desc">{t('writingRulesStudio.hindsight.sectionDesc')}</p>
        </div>
        <div className="wr-hindsight-toolbar-actions">
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="add" />}
            disabled={isWriteDisabled}
            data-testid="hindsight-add-directive-toggle"
            onClick={() => setAddFormOpen((prev) => !prev)}
          >
            {t('writingRulesStudio.hindsight.addDirectiveBtn')}
          </Button>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            disabled={isWriteDisabled || busyKey === 'reflect'}
            data-testid="hindsight-reflect-now-btn"
            onClick={() => void handleReflectNow()}
          >
            {busyKey === 'reflect'
              ? t('writingRulesStudio.hindsight.reflecting')
              : t('writingRulesStudio.hindsight.reflectNowBtn')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="refresh" />}
            disabled={!bridgeReady || loading}
            aria-label={t('writingRulesStudio.hindsight.refreshBtn')}
            data-testid="hindsight-refresh-btn"
            onClick={() => void loadMemory()}
          />
        </div>
      </div>

      {!bridgeReady && (
        <InlineNotice intent="info" data-testid="hindsight-bridge-unavailable">
          {t('writingRulesStudio.hindsight.bridgeUnavailable')}
        </InlineNotice>
      )}
      {(readOnly || data.sandboxShortCircuited) && (
        <InlineNotice intent="warning" data-testid="hindsight-readonly-notice">
          {t('writingRulesStudio.hindsight.sandboxReadonlyNotice')}
        </InlineNotice>
      )}
      {errorMessage && (
        <AlertBanner
          intent="error"
          actions={[
            { label: t('writingRulesStudio.hindsight.retryBtn'), onClick: () => void loadMemory() },
          ]}
        >
          {errorMessage}
        </AlertBanner>
      )}
      {tombstoneNotice && (
        <InlineNotice intent="info" data-testid="hindsight-tombstone-notice">
          <span className="wr-hindsight-tombstone-row">
            <span>{tombstoneNotice}</span>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              aria-label={t('writingRulesStudio.hindsight.dismissNotice')}
              onClick={() => setTombstoneNotice(null)}
            />
          </span>
        </InlineNotice>
      )}

      <SpringCollapse open={addFormOpen} className="wr-hindsight-add-collapse">
        <div className="wr-Subpanel" data-testid="hindsight-add-directive-form">
          <Field label={t('writingRulesStudio.hindsight.directiveContentLabel')}>
            <Textarea
              size="small"
              rows={2}
              maxLength={1000}
              disabled={isWriteDisabled || busyKey === 'retain'}
              data-testid="hindsight-directive-content-input"
              placeholder={t('writingRulesStudio.hindsight.directiveContentPlaceholder')}
              value={draftContent}
              onChange={(_, d) => {
                setDraftContent(d.value);
                if (formError) setFormError(null);
              }}
            />
          </Field>
          <Field label={t('writingRulesStudio.hindsight.positiveReplacementLabel')}>
            <Input
              size="small"
              maxLength={600}
              disabled={isWriteDisabled || busyKey === 'retain'}
              data-testid="hindsight-directive-replacement-input"
              placeholder={t('writingRulesStudio.hindsight.positiveReplacementPlaceholder')}
              value={draftReplacement}
              onChange={(_, d) => setDraftReplacement(d.value)}
            />
          </Field>
          <div className="wr-hindsight-form-row">
            <Select
              size="small"
              disabled={isWriteDisabled || busyKey === 'retain'}
              aria-label={t('writingRulesStudio.hindsight.domainLabel')}
              data-testid="hindsight-directive-domain-select"
              value={draftDomain}
              onChange={(_, d) => setDraftDomain(d.value as HindsightDomain)}
            >
              {HINDSIGHT_DOMAINS.map((dom) => (
                <option key={dom} value={dom}>
                  {t(`writingRulesStudio.hindsight.domain_${dom}`)}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              disabled={isWriteDisabled || busyKey === 'retain'}
              aria-label={t('writingRulesStudio.hindsight.scopeLabel')}
              data-testid="hindsight-directive-scope-select"
              value={draftScope}
              onChange={(_, d) => setDraftScope(d.value as HindsightScope)}
            >
              {HINDSIGHT_SCOPES.filter(
                (sc) => !(sc === 'global' && draftRatingScope === 'adult_only'),
              ).map((sc) => (
                <option key={sc} value={sc}>
                  {t(`writingRulesStudio.hindsight.scope_${sc}`)}
                </option>
              ))}
            </Select>
            {data.effectiveAllowAdult && (
              <Select
                size="small"
                disabled={isWriteDisabled || busyKey === 'retain'}
                aria-label={t('writingRulesStudio.hindsight.ratingScopeLabel')}
                data-testid="hindsight-directive-rating-select"
                value={draftRatingScope}
                onChange={(_, d) => {
                  const nextRating = d.value as HindsightRatingScope;
                  setDraftRatingScope(nextRating);
                  if (nextRating === 'adult_only' && draftScope === 'global')
                    setDraftScope('project');
                }}
              >
                <option value="general">{t('writingRulesStudio.hindsight.ratingGeneral')}</option>
                <option value="adult_only">{t('writingRulesStudio.hindsight.ratingAdult')}</option>
              </Select>
            )}
            <Checkbox
              label={t('writingRulesStudio.hindsight.lockOnCreateLabel')}
              checked={draftLocked}
              disabled={isWriteDisabled || busyKey === 'retain'}
              onChange={(_, d) => setDraftLocked(Boolean(d.checked))}
            />
          </div>
          {formError && <FieldError>{formError}</FieldError>}
          <div className="wr-hindsight-form-actions">
            <Button
              size="small"
              appearance="primary"
              disabled={isWriteDisabled || busyKey === 'retain'}
              data-testid="hindsight-directive-submit-btn"
              onClick={() => void handleAddDirective()}
            >
              {t('writingRulesStudio.hindsight.saveDirectiveBtn')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => {
                setAddFormOpen(false);
                setFormError(null);
              }}
            >
              {t('writingRulesStudio.hindsight.cancelBtn')}
            </Button>
          </div>
        </div>
      </SpringCollapse>

      <div className="wr-hindsight-filters">
        <Select
          size="small"
          aria-label={t('writingRulesStudio.hindsight.filterDomainLabel')}
          data-testid="hindsight-domain-filter"
          value={domainFilter}
          onChange={(_, d) => setDomainFilter(d.value as HindsightDomain | 'all')}
        >
          <option value="all">{t('writingRulesStudio.hindsight.domainAll')}</option>
          {HINDSIGHT_DOMAINS.map((dom) => (
            <option key={dom} value={dom}>
              {t(`writingRulesStudio.hindsight.domain_${dom}`)}
            </option>
          ))}
        </Select>
        <Switch
          label={t('writingRulesStudio.hindsight.includeGlobalLabel')}
          checked={includeGlobal}
          onChange={(_, d) => setIncludeGlobal(d.checked)}
        />
      </div>

      <TabList
        size="small"
        selectedValue={subView}
        onTabSelect={(_, d) => setSubView(d.value as HindsightSubView)}
        aria-label={t('writingRulesStudio.hindsight.sectionTitle')}
      >
        {subtabs.map((tab) => (
          <Tab key={tab.value} value={tab.value} data-testid={tab.testId}>
            {tab.label}
          </Tab>
        ))}
      </TabList>

      {loading && data.directives.length === 0 && data.activeUnits.length === 0 ? (
        <LoadingState label={t('writingRulesStudio.hindsight.loading')} />
      ) : (
        <ContentTransition transitionKey={subView} className="wr-hindsight-list">
          {subView === 'directives' &&
            (activeDirectives.length > 0
              ? activeDirectives.map(renderDirectiveCard)
              : renderEmpty('pin', 'emptyDirectivesTitle', 'emptyDirectivesDesc'))}

          {subView === 'observations' &&
            (observations.length > 0
              ? observations.map((unit) => renderUnitCard(unit, 'hindsight-obs'))
              : renderEmpty('eye', 'emptyObservationsTitle', 'emptyObservationsDesc'))}

          {subView === 'mentalModels' &&
            (data.mentalModels.length > 0
              ? data.mentalModels.map((model) => (
                  <div
                    key={`${model.modelKey}:${model.ratingScope}`}
                    className="wr-hindsight-card"
                    data-testid={`hindsight-model-${model.modelKey}`}
                  >
                    <div className="wr-hindsight-card__top">
                      <span className="wr-subpanel-title">
                        {t(`writingRulesStudio.hindsight.model_${model.modelKey}`)}
                      </span>
                      <div className="wr-hindsight-card__badges">
                        <Badge appearance="outline" color="informative">
                          {t('writingRulesStudio.hindsight.modelVersion', {
                            version: model.version,
                          })}
                        </Badge>
                        {model.dirty && (
                          <Badge appearance="tint" color="warning">
                            {t('writingRulesStudio.hindsight.modelDirtyBadge')}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <MarkdownView content={model.markdown} />
                  </div>
                ))
              : renderEmpty('library', 'emptyModelsTitle', 'emptyModelsDesc'))}

          {subView === 'selfEvolved' && (
            <div className="wr-hindsight-list" data-testid="hindsight-self-evolved-view">
              <InlineNotice intent="info" data-testid="hindsight-subordinate-notice">
                {t('writingRulesStudio.hindsight.selfEvolvedSubordinateNotice')}
              </InlineNotice>
              {selfEvolutionModel && (
                <div className="wr-hindsight-card" data-testid="hindsight-evolution-ledger-model">
                  <div className="wr-hindsight-card__top">
                    <span className="wr-subpanel-title">
                      {t('writingRulesStudio.hindsight.model_craft_evolution_ledger')}
                    </span>
                    <Badge appearance="outline" color="subtle">
                      {t('writingRulesStudio.hindsight.subordinateBadge')}
                    </Badge>
                  </div>
                  <MarkdownView content={selfEvolutionModel.markdown} />
                </div>
              )}
              {data.selfEvolutionLedger.length > 0
                ? data.selfEvolutionLedger.map((unit) => renderUnitCard(unit, 'hindsight-evolved'))
                : !selfEvolutionModel &&
                  renderEmpty('sparkle', 'emptySelfEvolvedTitle', 'emptySelfEvolvedDesc')}
            </div>
          )}

          {subView === 'history' &&
            (historyEntries.length > 0
              ? historyEntries.map((entry) => {
                  const canRestore =
                    entry.status === 'superseded' || supersededIds.has(entry.unitId);
                  return (
                    <div
                      key={entry.unitId}
                      className="wr-hindsight-card"
                      data-testid={`hindsight-history-${entry.unitId}`}
                    >
                      <div className="wr-hindsight-card__top">
                        <div className="wr-hindsight-card__badges">
                          <Badge
                            appearance="outline"
                            color={entry.status === 'superseded' ? 'warning' : 'subtle'}
                          >
                            {t(`writingRulesStudio.hindsight.status_${entry.status}`)}
                          </Badge>
                          <Badge appearance="tint" color="informative">
                            {t(`writingRulesStudio.hindsight.domain_${entry.domain}`)}
                          </Badge>
                        </div>
                        {canRestore && (
                          <Button
                            size="small"
                            appearance="secondary"
                            disabled={isWriteDisabled || busyKey !== null}
                            icon={<FluentIcon name="undo" />}
                            data-testid={`hindsight-restore-${entry.unitId}`}
                            onClick={() => void handleRestoreSuperseded(entry.unitId)}
                          >
                            {t('writingRulesStudio.hindsight.restoreSupersededBtn')}
                          </Button>
                        )}
                      </div>
                      <p className="wr-hindsight-card__content">{entry.content}</p>
                    </div>
                  );
                })
              : renderEmpty('history', 'emptyHistoryTitle', 'emptyHistoryDesc'))}
        </ContentTransition>
      )}
    </section>
  );
}
