import { useMemo } from 'react';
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
import { TAVERN_ROLE_ORDER } from './tavernCompatConstants';
import {
  getTavernBlockActionLabel,
  getTavernDryRunStatusLabel,
  getTavernEffectivenessLabel,
  getTavernFunctionalCategoryLabel,
  getTavernRoleLabel,
} from './tavernCompatI18n';
import { formatTokenCount, type ResolvedPromptRow } from './TavernPresetPromptRow';

export interface TavernSmartAdaptSidebarProps {
  preset: TavernPresetAsset | null;
  activeRows: readonly ResolvedPromptRow[];
  dryRun: TavernDryRunPresetResult | null;
  dryRunLoading: boolean;
  activeMatrix: TavernRoleRoutingMatrix | null;
  annotationById: ReadonlyMap<string, TavernPromptSmartAnnotation>;
  decisionModelAvailable: boolean | null;
  compileProgress: TavernCompileProgress | null;
  isSandboxShowcase: boolean;
  saving: boolean;
  selectedRow: ResolvedPromptRow | null;
  selectedAnnotation?: TavernPromptSmartAnnotation;
  selectedDryRunEntry?: TavernDryRunEntry;
  onRunSmartCompile: () => Promise<boolean> | void;
  onCancelSmartCompile: () => Promise<void> | void;
  onApplyRecommendations: (items: readonly TavernSmartRecommendationItem[]) => Promise<boolean>;
  onOpenDryRunDrawer: () => void;
  onOpenNovelizer: (promptId: string) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onToggleSingleEnabled: (identifier: string, checked: boolean) => void;
  onJumpToLocalModel?: () => void;
}

export function TavernSmartAdaptSidebar(props: TavernSmartAdaptSidebarProps) {
  const {
    preset,
    activeRows,
    dryRun,
    dryRunLoading,
    activeMatrix,
    annotationById,
    decisionModelAvailable,
    compileProgress,
    isSandboxShowcase,
    saving,
    selectedRow,
    selectedAnnotation,
    selectedDryRunEntry,
    onRunSmartCompile,
    onCancelSmartCompile,
    onApplyRecommendations,
    onOpenDryRunDrawer,
    onOpenNovelizer,
    onEditEntry,
    onToggleSingleEnabled,
    onJumpToLocalModel,
  } = props;
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const stats = useMemo(() => {
    let effective = 0;
    let recommendDisable = 0;
    let needsNovelize = 0;
    for (const row of activeRows) {
      const ann = annotationById.get(row.identifier);
      if (!ann) continue;
      if (ann.effectiveness === 'effective') effective += 1;
      else if (ann.effectiveness === 'needs_novelize') {
        effective += 1;
        needsNovelize += 1;
      } else if (
        ann.effectiveness === 'recommend_disable' ||
        ann.effectiveness === 'inert_extension' ||
        ann.effectiveness === 'inert_shell'
      ) {
        recommendDisable += 1;
      }
    }
    const markerTotal = dryRun?.markerSources.length ?? 0;
    const markerHit = dryRun?.markerSources.filter((m) => m.hasData).length ?? 0;
    return { effective, recommendDisable, needsNovelize, markerHit, markerTotal };
  }, [activeRows, annotationById, dryRun?.markerSources]);

  const pendingRecommendations = useMemo<TavernSmartRecommendationItem[]>(() => {
    const items: TavernSmartRecommendationItem[] = [];
    for (const row of activeRows) {
      const ann = annotationById.get(row.identifier);
      if (ann?.recommendedEnabled !== undefined && ann.recommendedEnabled !== row.enabled) {
        items.push({ identifier: row.identifier, enabled: ann.recommendedEnabled });
      }
    }
    return items;
  }, [activeRows, annotationById]);

  const selectedRoleSummary = useMemo(() => {
    if (!selectedRow || !activeMatrix || activeMatrix.presetId !== preset?.id) return [];
    const byRole = new Map<string, string>();
    for (const cell of activeMatrix.cells) {
      if (cell.promptId === selectedRow.identifier && cell.action !== 'skip') {
        byRole.set(cell.role, getTavernBlockActionLabel(t, cell.action));
      }
    }
    return TAVERN_ROLE_ORDER.filter((r) => byRole.has(r)).map((r) => ({
      role: r,
      label: getTavernRoleLabel(t, r),
      actionLabel: byRole.get(r)!,
    }));
  }, [activeMatrix, preset?.id, selectedRow, t]);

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
  const isDecisionBackend = activeMatrix?.compilerBackend === 'decision_model';
  const showHeuristicNotice = !compileProgress && !isDecisionBackend;
  const badgeColor = compileProgress
    ? 'brand'
    : isDecisionBackend
      ? 'success'
      : decisionModelAvailable
        ? 'informative'
        : 'warning';
  const badgeLabel = compileProgress
    ? t('tavernCompat.smartAdapt.statusRunning')
    : isDecisionBackend
      ? t('tavernCompat.smartAdapt.statusDecisionReady')
      : decisionModelAvailable
        ? t('tavernCompat.smartAdapt.statusDecisionAvailable')
        : t('tavernCompat.smartAdapt.statusHeuristicMode');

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
          <InlineNotice
            intent={decisionModelAvailable ? 'info' : 'warning'}
            compact
            animated={false}
            action={
              decisionModelAvailable === false && onJumpToLocalModel
                ? {
                    label: t('tavernCompat.matrix.configureDecisionModelAction'),
                    onClick: onJumpToLocalModel,
                  }
                : undefined
            }
          >
            {t(
              decisionModelAvailable
                ? 'tavernCompat.smartAdapt.heuristicUpgradeHint'
                : 'tavernCompat.smartAdapt.heuristicOnlyHint',
            )}
          </InlineNotice>
        ) : null}

        <div className="tavern-smart-kpi-grid">
          <div className="tavern-smart-kpi">
            <span className="tavern-smart-kpi__val">{stats.effective}</span>
            <span className="tavern-smart-kpi__label">
              {t('tavernCompat.smartAdapt.kpiEffective')}
            </span>
          </div>
          <div className="tavern-smart-kpi">
            <span className="tavern-smart-kpi__val">{stats.recommendDisable}</span>
            <span className="tavern-smart-kpi__label">
              {t('tavernCompat.smartAdapt.kpiRecommendDisable')}
            </span>
          </div>
          <div className="tavern-smart-kpi">
            <span className="tavern-smart-kpi__val">{stats.needsNovelize}</span>
            <span className="tavern-smart-kpi__label">
              {t('tavernCompat.smartAdapt.kpiNeedsNovelize')}
            </span>
          </div>
          <div className="tavern-smart-kpi">
            <span className="tavern-smart-kpi__val">{`${stats.markerHit}/${stats.markerTotal}`}</span>
            <span className="tavern-smart-kpi__label">
              {t('tavernCompat.smartAdapt.kpiMarkerHits')}
            </span>
          </div>
        </div>

        <div className="tavern-smart-actions">
          <Button
            appearance="primary"
            size="small"
            icon={<FluentIcon name="sparkle" />}
            disabled={!preset || isSandboxShowcase || Boolean(compileProgress)}
            onClick={() => void onRunSmartCompile()}
            data-testid="tavern-smart-recompile-btn"
          >
            {t('tavernCompat.smartAdapt.reanalyzeBtn')}
          </Button>
          <Button
            appearance="secondary"
            size="small"
            icon={<FluentIcon name="check" />}
            disabled={!preset || isSandboxShowcase || saving || pendingRecommendations.length === 0}
            onClick={() => void handleApplyWithConfirm()}
            data-testid="tavern-apply-recommendations-btn"
          >
            {t('tavernCompat.smartAdapt.applyAllBtn', { count: pendingRecommendations.length })}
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

      <div
        className="closure-surface--subtle tavern-smart-card tavern-smart-detail"
        data-testid="tavern-smart-selected-detail"
      >
        <span className="tavern-smart-card__title">{t('tavernCompat.smartAdapt.detailTitle')}</span>
        {!selectedRow ? (
          <p className="tavern-smart-detail__empty">
            {t('tavernCompat.smartAdapt.detailEmptyHint')}
          </p>
        ) : (
          <div className="tavern-smart-detail__body">
            <div className="closure-row--between">
              <strong className="closure-truncate tavern-smart-detail__name">
                {selectedRow.entry.name || selectedRow.identifier}
              </strong>
              <span className="closure-mono closure-muted">
                {formatTokenCount(selectedDryRunEntry?.realTokens)}
              </span>
            </div>
            <span className="closure-mono closure-muted closure-truncate">
              {selectedRow.identifier}
            </span>
            <div className="tavern-preset-row__badges">
              {selectedAnnotation ? (
                <>
                  <Badge appearance="tint" color="brand" size="small">
                    {getTavernFunctionalCategoryLabel(t, selectedAnnotation.functionalCategory)}
                  </Badge>
                  <Badge appearance="outline" color="subtle" size="small">
                    {getTavernEffectivenessLabel(t, selectedAnnotation.effectiveness)}
                  </Badge>
                </>
              ) : null}
              {selectedDryRunEntry ? (
                <Badge appearance="tint" color="informative" size="small">
                  {getTavernDryRunStatusLabel(t, selectedDryRunEntry.status)}
                </Badge>
              ) : null}
            </div>
            {selectedAnnotation?.reason ? (
              <p className="tavern-smart-detail__reason">{selectedAnnotation.reason}</p>
            ) : null}
            {selectedDryRunEntry?.mappedSourceLabel ? (
              <div className="tavern-smart-detail__meta">
                <span className="closure-muted">
                  {t('tavernCompat.smartAdapt.markerSourceLabel', {
                    source: selectedDryRunEntry.mappedSourceLabel,
                  })}
                </span>
                {selectedDryRunEntry.previewText ? (
                  <pre className="tavern-smart-detail__preview">
                    {selectedDryRunEntry.previewText}
                  </pre>
                ) : null}
              </div>
            ) : null}
            {selectedRoleSummary.length > 0 ? (
              <div className="tavern-smart-detail__roles">
                <span className="closure-muted">
                  {t('tavernCompat.smartAdapt.roleRoutingLabel')}
                </span>
                <div className="tavern-preset-row__badges">
                  {selectedRoleSummary.map((item) => (
                    <Badge key={item.role} appearance="outline" color="informative" size="small">
                      {`${item.label}: ${item.actionLabel}`}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="tavern-smart-actions">
              {!selectedRow.entry.marker ? (
                <Button
                  appearance="secondary"
                  size="small"
                  icon={<FluentIcon name="sparkle" />}
                  disabled={isSandboxShowcase}
                  onClick={() => onOpenNovelizer(selectedRow.identifier)}
                  data-testid="tavern-sidebar-novelize-btn"
                >
                  {t('tavernCompat.smartAdapt.novelizeSingleBtn')}
                </Button>
              ) : null}
              {selectedAnnotation?.recommendedEnabled !== undefined &&
              selectedAnnotation.recommendedEnabled !== selectedRow.enabled ? (
                <Button
                  appearance="primary"
                  size="small"
                  disabled={isSandboxShowcase || saving}
                  onClick={() =>
                    onToggleSingleEnabled(
                      selectedRow.identifier,
                      Boolean(selectedAnnotation.recommendedEnabled),
                    )
                  }
                  data-testid="tavern-sidebar-apply-single-btn"
                >
                  {t(
                    selectedAnnotation.recommendedEnabled
                      ? 'tavernCompat.smartAdapt.adoptEnableBtn'
                      : 'tavernCompat.smartAdapt.adoptDisableBtn',
                  )}
                </Button>
              ) : null}
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="edit" />}
                onClick={() => onEditEntry(selectedRow.entry)}
                data-testid="tavern-sidebar-edit-btn"
              >
                {t('tavernCompat.smartAdapt.jumpEditBtn')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
