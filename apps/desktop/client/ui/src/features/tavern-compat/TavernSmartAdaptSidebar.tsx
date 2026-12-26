import { useMemo, useState } from 'react';
import type {
  TavernDryRunEntry,
  TavernDryRunPresetResult,
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptSmartAnnotation,
  TavernRoleRoutingMatrix,
  TavernSmartRecommendationItem,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ProgressBar } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { AnimatedMetric } from '../../shared/components/motion';
import { requestConfirm } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { TavernCompileProgress } from '../../shared/store/tavernCompatStore';
import { TavernSmartDetailCard } from './TavernSmartDetailCard';
import { type ResolvedPromptRow } from './TavernPresetPromptRow';
import { isDisableRecommended, isPromptNoiseOrHidden } from './tavernPresetOrderHelpers';
import type { PromptFilterMode } from './TavernPresetToolbar';

export interface TavernSmartAdaptSidebarProps {
  preset: TavernPresetAsset | null;
  activeRows: readonly ResolvedPromptRow[];
  dryRun: TavernDryRunPresetResult | null;
  dryRunLoading: boolean;
  activeMatrix: TavernRoleRoutingMatrix | null;
  matrixLoading?: boolean;
  annotationById: ReadonlyMap<string, TavernPromptSmartAnnotation>;
  decisionModelAvailable: boolean | null;
  evaluatingPromptIds?: Record<string, boolean>;
  compileProgress: TavernCompileProgress | null;
  isSandboxShowcase: boolean;
  saving: boolean;
  hideDetailCard?: boolean;
  selectedRow: ResolvedPromptRow | null;
  selectedAnnotation?: TavernPromptSmartAnnotation;
  selectedDryRunEntry?: TavernDryRunEntry;
  activeFilterMode?: PromptFilterMode;
  onSelectFilterMode?: (mode: PromptFilterMode) => void;
  onRunSmartCompile: () => Promise<boolean> | void;
  onCancelSmartCompile: () => Promise<void> | void;
  onApplyRecommendations: (items: readonly TavernSmartRecommendationItem[]) => Promise<boolean>;
  onOpenDryRunDrawer: () => void;
  onOpenNovelizer: (promptId: string) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onToggleSingleEnabled: (identifier: string, checked: boolean) => void;
  onEvaluateSingleEntry?: (promptId: string) => void;
  onJumpToLocalModel?: () => void;
}

export function TavernSmartAdaptSidebar(props: TavernSmartAdaptSidebarProps) {
  const {
    preset,
    activeRows,
    dryRun,
    dryRunLoading,
    activeMatrix,
    matrixLoading = false,
    annotationById,
    decisionModelAvailable,
    evaluatingPromptIds,
    compileProgress,
    isSandboxShowcase,
    saving,
    hideDetailCard = false,
    selectedRow,
    selectedAnnotation,
    selectedDryRunEntry,
    activeFilterMode,
    onSelectFilterMode,
    onRunSmartCompile,
    onCancelSmartCompile,
    onApplyRecommendations,
    onOpenDryRunDrawer,
    onOpenNovelizer,
    onEditEntry,
    onToggleSingleEnabled,
    onEvaluateSingleEntry,
    onJumpToLocalModel,
  } = props;
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  const stats = useMemo(() => {
    let effective = 0;
    let recommendDisable = 0;
    let needsNovelize = 0;
    const dryRunById = new Map((dryRun?.entries ?? []).map((entry) => [entry.identifier, entry]));
    for (const row of activeRows) {
      const ann = annotationById.get(row.identifier);
      const dry = dryRunById.get(row.identifier);
      if (!isPromptNoiseOrHidden(row, ann, dry)) {
        effective += 1;
      }
      if (!row.enabled || !ann) continue;
      if (ann.effectiveness === 'needs_novelize') {
        needsNovelize += 1;
      } else if (isDisableRecommended(ann)) {
        recommendDisable += 1;
      }
    }
    const markerTotal = dryRun?.markerSources.length ?? 0;
    const markerHit = dryRun?.markerSources.filter((m) => m.hasData).length ?? 0;
    return { effective, recommendDisable, needsNovelize, markerHit, markerTotal };
  }, [activeRows, annotationById, dryRun?.entries, dryRun?.markerSources]);

  const pendingRecommendations = useMemo<TavernSmartRecommendationItem[]>(() => {
    const items: TavernSmartRecommendationItem[] = [];
    for (const row of activeRows) {
      const ann = annotationById.get(row.identifier);
      if (!ann || !row.enabled) continue;
      if (
        ann.effectiveness === 'pending_analysis' ||
        ann.effectiveness === 'st_native_slot' ||
        ann.effectiveness === 'inert_marker' ||
        ann.effectiveness === 'detached'
      ) {
        continue;
      }
      if (ann.recommendedEnabled !== undefined && ann.recommendedEnabled !== row.enabled) {
        items.push({ identifier: row.identifier, enabled: ann.recommendedEnabled });
      }
    }
    return items;
  }, [activeRows, annotationById]);

  const handleApplyWithConfirm = async () => {
    if (pendingRecommendations.length === 0 || isSandboxShowcase || saving) return;
    const disableCount = pendingRecommendations.filter((i) => !i.enabled).length;
    const enableCount = pendingRecommendations.length - disableCount;
    const nameById = new Map(activeRows.map((r) => [r.identifier, r.entry.name || r.identifier]));
    const preview = pendingRecommendations
      .slice(0, 6)
      .map((i) => `${i.enabled ? '+' : '-'} ${nameById.get(i.identifier) ?? i.identifier}`)
      .join(' / ');
    const confirmed = await requestConfirm({
      title: t('tavernCompat.smartAdapt.applyConfirmTitle'),
      message: t('tavernCompat.smartAdapt.applyConfirmDesc', {
        total: pendingRecommendations.length,
        disableCount,
        enableCount,
        preview,
      }),
      confirmLabel: t('tavernCompat.smartAdapt.applyConfirmBtn'),
      cancelLabel: t('tavernCompat.presets.cancel'),
      variant: 'primary',
    });
    if (confirmed) await onApplyRecommendations(pendingRecommendations);
  };

  const progressFraction =
    compileProgress && compileProgress.total > 0
      ? Math.min(1, compileProgress.completed / compileProgress.total)
      : undefined;
  const isDecisionBackend =
    activeMatrix?.compilerBackend === 'decision_model' &&
    activeMatrix.compileStatus !== 'heuristic_only';
  const showHeuristicNotice = !compileProgress && !isDecisionBackend;
  const isAnalyzing = Boolean(compileProgress) || matrixLoading;
  const canAutoCollapse =
    Boolean(activeMatrix) &&
    !isAnalyzing &&
    pendingRecommendations.length === 0 &&
    !showHeuristicNotice &&
    !summaryExpanded;

  const badgeColor = isAnalyzing
    ? 'brand'
    : isDecisionBackend
      ? 'success'
      : decisionModelAvailable
        ? 'informative'
        : 'warning';
  const badgeLabel = isAnalyzing
    ? t('tavernCompat.smartAdapt.statusRunning')
    : activeMatrix?.compileStatus === 'decision_partial'
      ? t('tavernCompat.smartAdapt.statusDecisionPartial')
      : isDecisionBackend
        ? t('tavernCompat.smartAdapt.statusDecisionReady')
        : decisionModelAvailable
          ? t('tavernCompat.smartAdapt.statusDecisionAvailable')
          : t('tavernCompat.smartAdapt.statusHeuristicMode');

  const hasProjectContext = dryRun?.hasProjectContext === true;

  return (
    <aside
      className="tavern-smart-sidebar"
      data-testid="tavern-smart-adapt-sidebar"
      aria-label={t('tavernCompat.smartAdapt.sidebarTitle')}
    >
      <div className="closure-surface--subtle tavern-smart-card">
        <div className="closure-row--between">
          <span className="tavern-smart-card__title">
            {t('tavernCompat.smartAdapt.sidebarTitle')}
          </span>
          <Badge
            appearance="tint"
            color={badgeColor}
            size="small"
            data-testid="tavern-smart-backend-badge"
          >
            {badgeLabel}
          </Badge>
        </div>

        {canAutoCollapse ? (
          <div className="tavern-smart-compact-row" data-testid="tavern-smart-compact-summary">
            <span className="closure-muted tavern-smart-compact-text">
              {t('tavernCompat.smartAdapt.compactCleanSummary', {
                effective: stats.effective,
              })}
            </span>
            <div className="closure-row--tight">
              <Button
                appearance="subtle"
                size="small"
                onClick={() => setSummaryExpanded(true)}
                data-testid="tavern-smart-expand-btn"
              >
                {t('tavernCompat.smartAdapt.expandSummaryBtn')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="eye" />}
                disabled={!preset || dryRunLoading}
                onClick={onOpenDryRunDrawer}
                data-testid="tavern-open-dry-run-btn"
              >
                {t('tavernCompat.smartAdapt.dryRunPreviewBtn')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="refresh" />}
                disabled={!preset || isSandboxShowcase || isAnalyzing}
                onClick={() => void onRunSmartCompile()}
                data-testid="tavern-smart-recompile-btn"
              >
                {t('tavernCompat.smartAdapt.reanalyzeBtn')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {compileProgress ? (
              <div className="tavern-smart-progress" data-testid="tavern-smart-progress">
                <div className="closure-row--between">
                  <span className="closure-mono closure-muted">
                    <AnimatedMetric value={compileProgress.completed} /> / {compileProgress.total}
                  </span>
                  <Button
                    appearance="subtle"
                    size="small"
                    onClick={() => void onCancelSmartCompile()}
                    data-testid="tavern-cancel-smart-compile-btn"
                  >
                    {t('tavernCompat.smartAdapt.cancelCompileBtn')}
                  </Button>
                </div>
                <ProgressBar thickness="medium" value={progressFraction} />
              </div>
            ) : showHeuristicNotice ? (
              <div className="tavern-smart-notice-stack">
                <InlineNotice
                  intent={decisionModelAvailable ? 'info' : 'warning'}
                  compact
                  animated={false}
                >
                  {t(
                    decisionModelAvailable
                      ? 'tavernCompat.smartAdapt.heuristicUpgradeHint'
                      : 'tavernCompat.smartAdapt.heuristicOnlyHint',
                  )}
                </InlineNotice>
                {decisionModelAvailable === false && onJumpToLocalModel ? (
                  <Button
                    appearance="outline"
                    size="small"
                    icon={<FluentIcon name="settings" />}
                    onClick={onJumpToLocalModel}
                    className="tavern-smart-config-btn"
                    data-testid="tavern-smart-config-model-btn"
                  >
                    {t('tavernCompat.matrix.configureDecisionModelAction')}
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="tavern-smart-kpi-grid tavern-smart-kpi-grid--3">
              <Button
                type="button"
                appearance="subtle"
                className="tavern-smart-kpi"
                data-active={activeFilterMode === 'effective' ? 'true' : undefined}
                data-testid="tavern-kpi-effective"
                onClick={() => onSelectFilterMode?.('effective')}
              >
                <span className="tavern-smart-kpi__val">{stats.effective}</span>
                <span className="tavern-smart-kpi__label">
                  {t('tavernCompat.smartAdapt.kpiEffective')}
                </span>
              </Button>
              <Button
                type="button"
                appearance="subtle"
                className="tavern-smart-kpi"
                data-active={activeFilterMode === 'disable' ? 'true' : undefined}
                data-testid="tavern-kpi-disable"
                onClick={() => onSelectFilterMode?.('disable')}
              >
                <span className="tavern-smart-kpi__val">{stats.recommendDisable}</span>
                <span className="tavern-smart-kpi__label">
                  {t('tavernCompat.smartAdapt.kpiRecommendDisable')}
                </span>
              </Button>
              <Button
                type="button"
                appearance="subtle"
                className="tavern-smart-kpi"
                data-active={activeFilterMode === 'novelize' ? 'true' : undefined}
                data-testid="tavern-kpi-novelize"
                onClick={() => onSelectFilterMode?.('novelize')}
              >
                <span className="tavern-smart-kpi__val">{stats.needsNovelize}</span>
                <span className="tavern-smart-kpi__label">
                  {t('tavernCompat.smartAdapt.kpiNeedsNovelize')}
                </span>
              </Button>
            </div>

            {stats.markerTotal > 0 ? (
              <div className="tavern-smart-marker-status" data-testid="tavern-smart-marker-status">
                {hasProjectContext
                  ? t('tavernCompat.smartAdapt.markerHitSummary', {
                      hit: stats.markerHit,
                      total: stats.markerTotal,
                    })
                  : t('tavernCompat.smartAdapt.markerNoProjectHint')}
              </div>
            ) : null}

            <div className="tavern-smart-actions">
              <Button
                appearance={pendingRecommendations.length > 0 ? 'primary' : 'secondary'}
                size="small"
                icon={<FluentIcon name="check" />}
                disabled={
                  !preset || isSandboxShowcase || saving || pendingRecommendations.length === 0
                }
                onClick={() => void handleApplyWithConfirm()}
                data-testid="tavern-apply-recommendations-btn"
              >
                {t('tavernCompat.smartAdapt.applyAllBtn', { count: pendingRecommendations.length })}
              </Button>
              <div className="tavern-smart-actions__row">
                <Button
                  appearance="secondary"
                  size="small"
                  icon={<FluentIcon name="sparkle" />}
                  disabled={!preset || isSandboxShowcase || isAnalyzing}
                  onClick={() => void onRunSmartCompile()}
                  data-testid="tavern-smart-recompile-btn"
                >
                  {t('tavernCompat.smartAdapt.reanalyzeBtn')}
                </Button>
                <Button
                  appearance="subtle"
                  size="small"
                  icon={<FluentIcon name="eye" />}
                  disabled={!preset || dryRunLoading}
                  onClick={onOpenDryRunDrawer}
                  data-testid="tavern-open-dry-run-btn"
                >
                  {t('tavernCompat.smartAdapt.dryRunPreviewBtn')}
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      {!hideDetailCard ? (
        <TavernSmartDetailCard
          preset={preset}
          activeMatrix={activeMatrix}
          selectedRow={selectedRow}
          selectedAnnotation={selectedAnnotation}
          selectedDryRunEntry={selectedDryRunEntry}
          decisionModelAvailable={decisionModelAvailable}
          evaluatingPromptIds={evaluatingPromptIds}
          isSandboxShowcase={isSandboxShowcase}
          saving={saving}
          onOpenNovelizer={onOpenNovelizer}
          onEditEntry={onEditEntry}
          onToggleSingleEnabled={onToggleSingleEnabled}
          onEvaluateSingleEntry={onEvaluateSingleEntry}
          t={t}
        />
      ) : null}
    </aside>
  );
}
