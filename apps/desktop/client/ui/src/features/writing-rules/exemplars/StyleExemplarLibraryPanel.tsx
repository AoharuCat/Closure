import { useMemo, useState } from 'react';
import {
  STYLE_EXEMPLAR_DENSITY_PRESETS,
  STYLE_EXEMPLAR_DENSITY_TIERS,
  STYLE_EXEMPLAR_SCENE_TYPES,
  resolveStyleExemplarBudget,
  type DeconStyleProperNoun,
  type StyleExemplarDensityTier,
  type StyleExemplarItem,
  type StyleExemplarSceneType,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Switch } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { Collapsible } from '../../../shared/components/Collapsible';
import { InlineNotice } from '../../../shared/components/feedback';
import { EmptyState } from '../../../shared/components/shells';
import { PanelShell } from '../../../shared/components/panel';
import { AbstractStyleMutedNotice } from './AbstractStyleMutedNotice';
import { MaterialPassagePickerDialog } from './MaterialPassagePickerDialog';
import { StyleExemplarCard } from './StyleExemplarCard';
import './styleExemplars.css';

type SceneFilter = 'all' | 'pinned' | StyleExemplarSceneType;

export interface StyleExemplarLibraryPanelProps {
  mode: 'decon' | 'project';
  bookTitle: string | null;
  materialRef?: string;
  jobId?: string;
  projectPath?: string;
  currentProjectName?: string | null;
  hiddenByTrack?: boolean;
  enabled?: boolean;
  muteAbstractStyleRules?: boolean;
  densityTier?: StyleExemplarDensityTier;
  customBudget?: { pinnedCount: number; dynamicCount: number; totalCharBudget: number };
  exemplars: readonly StyleExemplarItem[];
  prohibitions?: readonly string[];
  sourceProperNouns: readonly DeconStyleProperNoun[];
  readOnly?: boolean;
  binding?: boolean;
  onBindToProject?: () => void | Promise<void>;
  onToggleEnabled?: (next: boolean) => void;
  onChangeDensityTier?: (next: StyleExemplarDensityTier) => void;
  onChangeCustomBudget?: (next: {
    pinnedCount: number;
    dynamicCount: number;
    totalCharBudget: number;
  }) => void;
  onTogglePin?: (id: string, nextPinned: boolean) => void;
  onExclude?: (id: string) => void;
  onRestore?: (id: string) => void;
  onChangeDeconPage?: () => void;
  onRefreshAfterPick?: () => void | Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function StyleExemplarLibraryPanel({
  mode,
  bookTitle,
  materialRef,
  jobId,
  projectPath,
  currentProjectName,
  hiddenByTrack = false,
  enabled = true,
  muteAbstractStyleRules = true,
  densityTier = 'deep',
  customBudget,
  exemplars,
  prohibitions = [],
  sourceProperNouns,
  readOnly = false,
  binding = false,
  onBindToProject,
  onToggleEnabled,
  onChangeDensityTier,
  onChangeCustomBudget,
  onTogglePin,
  onExclude,
  onRestore,
  onChangeDeconPage,
  onRefreshAfterPick,
  t,
}: StyleExemplarLibraryPanelProps) {
  const [filter, setFilter] = useState<SceneFilter>('all');
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pickerState, setPickerState] = useState<{
    open: boolean;
    replaceExemplarId?: string;
    defaultSceneType?: StyleExemplarSceneType;
    defaultTitle?: string;
  }>({ open: false });

  const activeExemplars = useMemo(() => exemplars.filter((item) => !item.excluded), [exemplars]);
  const excludedExemplars = useMemo(() => exemplars.filter((item) => item.excluded), [exemplars]);
  const pinnedExemplars = useMemo(
    () => activeExemplars.filter((item) => item.pinned),
    [activeExemplars],
  );
  const pinnedChars = useMemo(
    () => pinnedExemplars.reduce((sum, item) => sum + item.charCount, 0),
    [pinnedExemplars],
  );
  const resolvedBudget = useMemo(
    () => resolveStyleExemplarBudget(densityTier, customBudget),
    [customBudget, densityTier],
  );

  const visibleExemplars = useMemo(() => {
    if (filter === 'all') return activeExemplars;
    if (filter === 'pinned') return pinnedExemplars;
    return activeExemplars.filter(
      (item) => item.sceneType === filter || item.secondarySceneTypes.includes(filter),
    );
  }, [activeExemplars, filter, pinnedExemplars]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openPicker = (item?: StyleExemplarItem) => {
    if (!materialRef || readOnly) return;
    setPickerState({
      open: true,
      replaceExemplarId: item?.id,
      defaultSceneType: item?.sceneType ?? 'daily_dialogue',
      defaultTitle: item?.title,
    });
  };

  if (hiddenByTrack) {
    return (
      <PanelShell
        as="div"
        surface="layer"
        className="se-root"
        data-testid="style-exemplar-hidden-by-track"
      >
        <InlineNotice intent="warning" title={t('writingRulesStudio.exemplars.hiddenByTrackTitle')}>
          {t('writingRulesStudio.exemplars.hiddenByTrackDesc')}
        </InlineNotice>
      </PanelShell>
    );
  }

  const filterOptions = [
    { value: 'all' as SceneFilter, label: t('writingRulesStudio.exemplars.filterAll') },
    {
      value: 'pinned' as SceneFilter,
      label: t('writingRulesStudio.exemplars.filterPinned', {
        count: pinnedExemplars.length,
        limit: resolvedBudget.pinnedCount,
      }),
    },
    ...STYLE_EXEMPLAR_SCENE_TYPES.map((st) => ({
      value: st as SceneFilter,
      label: t(`writingRulesStudio.exemplars.scene.${st}`),
    })),
  ];

  const densityOptions = STYLE_EXEMPLAR_DENSITY_TIERS.map((tier) => ({
    value: tier,
    label: t(`writingRulesStudio.exemplars.density.${tier}`),
  }));

  const safeBudget = customBudget ?? {
    pinnedCount: STYLE_EXEMPLAR_DENSITY_PRESETS.deep.pinnedCount,
    dynamicCount: STYLE_EXEMPLAR_DENSITY_PRESETS.deep.dynamicCount,
    totalCharBudget: STYLE_EXEMPLAR_DENSITY_PRESETS.deep.totalCharBudget,
  };

  return (
    <PanelShell
      as="div"
      surface="layer"
      className="se-root"
      data-testid={`style-exemplar-library-${mode}`}
    >
      <div className="se-toolbar">
        <div className="se-toolbar-meta">
          <FluentIcon name="book" />
          <span className="se-source-title">
            {bookTitle || t('writingRulesStudio.exemplars.untitledSource')}
          </span>
          <span className="se-stat-text" data-testid="style-exemplar-stats">
            {t('writingRulesStudio.exemplars.statsSummary', {
              total: activeExemplars.length,
              pinned: pinnedExemplars.length,
              chars: pinnedChars.toLocaleString(),
            })}
          </span>
        </div>

        <div className="se-toolbar-actions">
          {mode === 'decon' ? (
            <>
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="sparkle" />}
                disabled={readOnly || binding || !projectPath || activeExemplars.length === 0}
                data-testid="decon-bind-exemplars-btn"
                onClick={() => {
                  void onBindToProject?.();
                }}
              >
                {currentProjectName
                  ? t('decon.exemplars.bindToProjectNamed', { project: currentProjectName })
                  : t('decon.exemplars.bindToProject')}
              </Button>
              {materialRef && (
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="add" />}
                  disabled={readOnly}
                  data-testid="exemplar-pick-material-btn"
                  onClick={() => openPicker()}
                >
                  {t('writingRulesStudio.exemplars.pickFromMaterial')}
                </Button>
              )}
            </>
          ) : (
            <>
              <Switch
                checked={enabled}
                disabled={readOnly}
                label={t('writingRulesStudio.exemplars.enableSwitchLabel')}
                data-testid="exemplar-enabled-switch"
                onChange={(_, data) => onToggleEnabled?.(data.checked)}
              />
              <SegmentedControl
                size="sm"
                variant="compact"
                aria-label={t('writingRulesStudio.exemplars.densityAria')}
                options={densityOptions}
                value={densityTier}
                disabled={readOnly || !enabled}
                data-testid="exemplar-density-control"
                onChange={(next) => onChangeDensityTier?.(next)}
              />
              {materialRef && (
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="add" />}
                  disabled={readOnly}
                  data-testid="exemplar-pick-material-btn"
                  onClick={() => openPicker()}
                >
                  {t('writingRulesStudio.exemplars.pickFromMaterial')}
                </Button>
              )}
              {onChangeDeconPage && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="openInNew" />}
                  onClick={onChangeDeconPage}
                  data-testid="exemplar-change-book-btn"
                >
                  {t('writingRulesStudio.exemplars.changeSourceBook')}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {mode === 'project' && enabled && densityTier === 'custom' && (
        <div className="se-custom-budget" data-testid="exemplar-custom-budget">
          <label className="se-custom-budget-field">
            <span>{t('writingRulesStudio.exemplars.customPinnedLabel')}</span>
            <Input
              size="small"
              type="number"
              className="se-custom-budget-input"
              value={String(safeBudget.pinnedCount)}
              disabled={readOnly}
              onChange={(_, data) => {
                const n = Number(data.value);
                if (Number.isFinite(n)) {
                  onChangeCustomBudget?.({
                    ...safeBudget,
                    pinnedCount: Math.max(1, Math.min(5, Math.round(n))),
                  });
                }
              }}
            />
          </label>
          <label className="se-custom-budget-field">
            <span>{t('writingRulesStudio.exemplars.customDynamicLabel')}</span>
            <Input
              size="small"
              type="number"
              className="se-custom-budget-input"
              value={String(safeBudget.dynamicCount)}
              disabled={readOnly}
              onChange={(_, data) => {
                const n = Number(data.value);
                if (Number.isFinite(n)) {
                  onChangeCustomBudget?.({
                    ...safeBudget,
                    dynamicCount: Math.max(0, Math.min(4, Math.round(n))),
                  });
                }
              }}
            />
          </label>
          <label className="se-custom-budget-field">
            <span>{t('writingRulesStudio.exemplars.customTotalCharsLabel')}</span>
            <Input
              size="small"
              type="number"
              className="se-custom-budget-input"
              value={String(safeBudget.totalCharBudget)}
              disabled={readOnly}
              onChange={(_, data) => {
                const n = Number(data.value);
                if (Number.isFinite(n)) {
                  onChangeCustomBudget?.({
                    ...safeBudget,
                    totalCharBudget: Math.max(1500, Math.min(18000, Math.round(n))),
                  });
                }
              }}
            />
          </label>
        </div>
      )}

      {mode === 'project' && enabled && muteAbstractStyleRules && activeExemplars.length > 0 && (
        <AbstractStyleMutedNotice t={t} compact testId="exemplar-abstract-muted-notice" />
      )}

      <div className="se-filter-row">
        <SegmentedControl
          size="sm"
          variant="compact"
          aria-label={t('writingRulesStudio.exemplars.filterAria')}
          options={filterOptions}
          value={filter}
          data-testid="exemplar-scene-filter"
          onChange={setFilter}
        />
      </div>

      {visibleExemplars.length === 0 ? (
        <EmptyState
          iconName="book"
          decorated={false}
          title={t('writingRulesStudio.exemplars.emptyFiltered')}
        />
      ) : (
        <div className="se-card-list" role="list">
          {visibleExemplars.map((item) => (
            <StyleExemplarCard
              key={item.id}
              item={item}
              expanded={expandedIds.has(item.id)}
              canPickFromMaterial={Boolean(materialRef)}
              readOnly={readOnly}
              onToggleExpand={toggleExpand}
              onTogglePin={onTogglePin}
              onReplace={openPicker}
              onExclude={onExclude}
              t={t}
            />
          ))}
        </div>
      )}

      {excludedExemplars.length > 0 && (
        <Collapsible
          className="se-collapsible"
          headerClassName="se-collapsible-trigger"
          bodyClassName="se-collapsible-body"
          header={t('writingRulesStudio.exemplars.excludedSectionTitle', {
            count: excludedExemplars.length,
          })}
          data-testid="exemplar-excluded-section"
        >
          {excludedExemplars.map((item) => (
            <div key={item.id} className="se-excluded-row">
              <span className="se-card-meta">
                {item.title} ·{' '}
                {t('writingRulesStudio.exemplars.charCount', { chars: item.charCount })}
              </span>
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="undo" />}
                disabled={readOnly}
                data-testid={`exemplar-restore-${item.id}`}
                onClick={() => onRestore?.(item.id)}
              >
                {t('writingRulesStudio.exemplars.restoreBtn')}
              </Button>
            </div>
          ))}
        </Collapsible>
      )}

      <Collapsible
        className="se-collapsible"
        headerClassName="se-collapsible-trigger"
        bodyClassName="se-collapsible-body"
        header={t('writingRulesStudio.exemplars.properNounsSectionTitle', {
          count: sourceProperNouns.length,
        })}
        data-testid="exemplar-proper-nouns-section"
      >
        {sourceProperNouns.length === 0 ? (
          <span className="se-card-meta">{t('writingRulesStudio.exemplars.properNounsEmpty')}</span>
        ) : (
          <div className="se-noun-grid">
            {sourceProperNouns.slice(0, 120).map((noun) => (
              <Badge
                key={`${noun.type}:${noun.term}`}
                size="small"
                shape="rounded"
                appearance="outline"
              >
                {noun.term}
              </Badge>
            ))}
          </div>
        )}
      </Collapsible>

      {prohibitions.length > 0 && (
        <Collapsible
          className="se-collapsible"
          headerClassName="se-collapsible-trigger"
          bodyClassName="se-collapsible-body"
          header={t('writingRulesStudio.exemplars.prohibitionsSectionTitle', {
            count: prohibitions.length,
          })}
        >
          <ul className="se-prohibitions-list" data-testid="exemplar-prohibitions-list">
            {prohibitions.map((rule, idx) => (
              <li key={`${idx}:${rule}`}>{rule}</li>
            ))}
          </ul>
        </Collapsible>
      )}

      {materialRef && (
        <MaterialPassagePickerDialog
          open={pickerState.open}
          onClose={() => setPickerState({ open: false })}
          target={mode === 'decon' ? 'decon_job' : 'project'}
          projectPath={projectPath}
          jobId={jobId}
          materialRef={materialRef}
          replaceExemplarId={pickerState.replaceExemplarId}
          defaultSceneType={pickerState.defaultSceneType}
          defaultTitle={pickerState.defaultTitle}
          onPicked={async () => {
            await onRefreshAfterPick?.();
          }}
          t={t}
        />
      )}
    </PanelShell>
  );
}
