import { useMemo } from 'react';
import type {
  TavernDryRunEntry,
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptSmartAnnotation,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { TAVERN_ROLE_ORDER } from './tavernCompatConstants';
import {
  getTavernBlockActionLabel,
  getTavernDryRunStatusLabel,
  getTavernEffectivenessLabel,
  getTavernFunctionalBadgeColor,
  getTavernFunctionalCategoryLabel,
  getTavernRoleLabel,
} from './tavernCompatI18n';
import { formatTokenCount, type ResolvedPromptRow } from './TavernPresetPromptRow';

export interface TavernSmartDetailCardProps {
  preset: TavernPresetAsset | null;
  activeMatrix: TavernRoleRoutingMatrix | null;
  selectedRow: ResolvedPromptRow | null;
  selectedAnnotation?: TavernPromptSmartAnnotation;
  selectedDryRunEntry?: TavernDryRunEntry;
  decisionModelAvailable?: boolean | null;
  evaluatingPromptIds?: Record<string, boolean>;
  isSandboxShowcase: boolean;
  saving: boolean;
  onOpenNovelizer: (promptId: string) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onToggleSingleEnabled: (identifier: string, checked: boolean) => void;
  onEvaluateSingleEntry?: (promptId: string) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Right-sidebar detail card: deduplicated <=2 badges, hidden UUID, 2–3 line content preview. */
export function TavernSmartDetailCard({
  preset,
  activeMatrix,
  selectedRow,
  selectedAnnotation,
  selectedDryRunEntry,
  decisionModelAvailable = null,
  evaluatingPromptIds,
  isSandboxShowcase,
  saving,
  onOpenNovelizer,
  onEditEntry,
  onToggleSingleEnabled,
  onEvaluateSingleEntry,
  t,
}: TavernSmartDetailCardProps) {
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

  const detailBadges = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{
      label: string;
      color: 'brand' | 'success' | 'warning' | 'danger' | 'informative' | 'subtle';
      neutral?: boolean;
    }> = [];
    const push = (
      label: string,
      color: 'brand' | 'success' | 'warning' | 'danger' | 'informative' | 'subtle',
      neutral = false,
    ) => {
      const trimmed = label.trim();
      if (!trimmed || seen.has(trimmed) || out.length >= 2) return;
      seen.add(trimmed);
      out.push({ label: trimmed, color, neutral: neutral || color === 'subtle' });
    };
    if (selectedAnnotation) {
      const isPending = selectedAnnotation.effectiveness === 'pending_analysis';
      const isStNative =
        selectedAnnotation.functionalCategory === 'st_system_slot' ||
        selectedAnnotation.effectiveness === 'st_native_slot';
      if (isPending) {
        push(getTavernEffectivenessLabel(t, selectedAnnotation.effectiveness), 'informative', true);
      } else if (isStNative) {
        push(
          getTavernFunctionalCategoryLabel(t, selectedAnnotation.functionalCategory),
          'informative',
          true,
        );
      } else if (!selectedRow?.enabled) {
        if (
          selectedAnnotation.source === 'decision_model' &&
          selectedAnnotation.functionalCategory !== 'general_instruction'
        ) {
          push(
            getTavernFunctionalCategoryLabel(t, selectedAnnotation.functionalCategory),
            'informative',
            true,
          );
        }
      } else {
        push(
          getTavernFunctionalCategoryLabel(t, selectedAnnotation.functionalCategory),
          getTavernFunctionalBadgeColor(selectedAnnotation.functionalCategory),
        );
        push(getTavernEffectivenessLabel(t, selectedAnnotation.effectiveness), 'informative', true);
      }
    }
    if (selectedDryRunEntry && out.length < 2) {
      push(getTavernDryRunStatusLabel(t, selectedDryRunEntry.status), 'informative', true);
    }
    return out;
  }, [selectedAnnotation, selectedDryRunEntry, selectedRow?.enabled, t]);

  const isStNativeSlot = Boolean(
    selectedAnnotation?.functionalCategory === 'st_system_slot' ||
      selectedAnnotation?.effectiveness === 'st_native_slot' ||
      (selectedRow?.entry.system_prompt && !selectedRow.entry.marker),
  );
  const isPendingAnalysis = selectedAnnotation?.effectiveness === 'pending_analysis';
  const isStructuralInert = Boolean(
    selectedRow?.entry.marker ||
      isStNativeSlot ||
      selectedAnnotation?.functionalCategory === 'st_marker' ||
      selectedAnnotation?.functionalCategory === 'xml_shell' ||
      selectedAnnotation?.effectiveness === 'inert_shell' ||
      selectedAnnotation?.functionalCategory === 'note_comment' ||
      selectedAnnotation?.functionalCategory === 'broken_extension' ||
      selectedAnnotation?.effectiveness === 'inert_extension',
  );
  const canEvaluateSingle = Boolean(
    selectedRow &&
      onEvaluateSingleEntry &&
      !isStructuralInert &&
      (!selectedAnnotation || isPendingAnalysis || selectedAnnotation.source !== 'decision_model'),
  );
  const isEvaluatingSingle = Boolean(selectedRow && evaluatingPromptIds?.[selectedRow.identifier]);
  const detailReasonText = !selectedRow
    ? ''
    : isStNativeSlot
      ? t('tavernCompat.smartAdapt.stNativeSlotDesc')
      : isPendingAnalysis
        ? t(
            selectedRow.enabled
              ? 'tavernCompat.smartAdapt.pendingAnalysisEnabledDesc'
              : 'tavernCompat.smartAdapt.pendingAnalysisDisabledDesc',
          )
        : (selectedAnnotation?.reason ?? '');
  const canAdoptRecommended = Boolean(
    selectedRow?.enabled &&
      selectedAnnotation?.recommendedEnabled !== undefined &&
      selectedAnnotation.recommendedEnabled !== selectedRow.enabled &&
      !isPendingAnalysis &&
      !isStNativeSlot,
  );

  const selectedTokens =
    selectedDryRunEntry && selectedDryRunEntry.realTokens > 0
      ? formatTokenCount(selectedDryRunEntry.realTokens)
      : selectedDryRunEntry?.estimatedTokens && selectedDryRunEntry.estimatedTokens > 0
        ? formatTokenCount(selectedDryRunEntry.estimatedTokens, '~')
        : '—';
  const rawPreviewText =
    selectedDryRunEntry?.previewText?.trim() || selectedRow?.entry.content?.trim() || '';

  return (
    <div
      className="closure-surface--subtle tavern-smart-card tavern-smart-detail"
      data-testid="tavern-smart-selected-detail"
    >
      <span className="tavern-smart-card__title">{t('tavernCompat.smartAdapt.detailTitle')}</span>
      {!selectedRow ? (
        <p className="tavern-smart-detail__empty">{t('tavernCompat.smartAdapt.detailEmptyHint')}</p>
      ) : (
        <div className="tavern-smart-detail__body">
          <div className="closure-row--between">
            <strong className="closure-truncate tavern-smart-detail__name">
              {selectedRow.entry.name || t('tavernCompat.smartAdapt.untitledEntry')}
            </strong>
            <span className="closure-mono closure-muted">{selectedTokens}</span>
          </div>
          {detailBadges.length > 0 ? (
            <div className="tavern-preset-row__badges" data-testid="tavern-smart-detail-badges">
              {detailBadges.map((b) => (
                <Badge
                  key={b.label}
                  appearance="tint"
                  color={b.color}
                  size="small"
                  className={b.neutral ? 'tavern-badge-neutral' : undefined}
                >
                  {b.label}
                </Badge>
              ))}
            </div>
          ) : null}
          <p
            className={`tavern-smart-detail__content-preview${rawPreviewText ? '' : ' closure-muted'}`}
            data-testid="tavern-smart-detail-preview"
          >
            {rawPreviewText || t('tavernCompat.smartAdapt.emptyContentPlaceholder')}
          </p>
          {detailReasonText ? (
            <p className="tavern-smart-detail__reason" data-testid="tavern-smart-detail-reason">
              {detailReasonText}
            </p>
          ) : null}
          {selectedDryRunEntry?.mappedSourceLabel ? (
            <div className="tavern-smart-detail__meta">
              <span className="closure-muted">
                {t('tavernCompat.smartAdapt.markerSourceLabel', {
                  source: selectedDryRunEntry.mappedSourceLabel,
                })}
              </span>
            </div>
          ) : null}
          {selectedRoleSummary.length > 0 ? (
            <div className="tavern-smart-detail__roles">
              <span className="closure-muted">{t('tavernCompat.smartAdapt.roleRoutingLabel')}</span>
              <div className="tavern-preset-row__badges">
                {selectedRoleSummary.map((item) => (
                  <Badge
                    key={item.role}
                    appearance="tint"
                    color="informative"
                    size="small"
                    className="tavern-badge-neutral"
                  >
                    {`${item.label}: ${item.actionLabel}`}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}
          <div className="tavern-smart-actions__row">
            <Button
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="edit" />}
              onClick={() => onEditEntry(selectedRow.entry)}
              data-testid="tavern-sidebar-edit-btn"
            >
              {t('tavernCompat.smartAdapt.jumpEditBtn')}
            </Button>
            {!selectedRow.entry.marker ? (
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="sparkle" />}
                disabled={isSandboxShowcase}
                onClick={() => onOpenNovelizer(selectedRow.identifier)}
                data-testid="tavern-sidebar-novelize-btn"
              >
                {t('tavernCompat.smartAdapt.novelizeSingleBtn')}
              </Button>
            ) : null}
          </div>
          {canEvaluateSingle ? (
            <Button
              appearance="secondary"
              size="small"
              icon={isEvaluatingSingle ? <Spinner size="tiny" /> : <FluentIcon name="sparkle" />}
              disabled={isSandboxShowcase || isEvaluatingSingle || !decisionModelAvailable}
              title={
                !decisionModelAvailable
                  ? t('tavernCompat.smartAdapt.analyzeSingleUnavailableHint')
                  : undefined
              }
              onClick={() => onEvaluateSingleEntry?.(selectedRow.identifier)}
              data-testid="tavern-sidebar-analyze-single-btn"
            >
              {t(
                isEvaluatingSingle
                  ? 'tavernCompat.smartAdapt.analyzingSingleBtn'
                  : 'tavernCompat.smartAdapt.analyzeSingleBtn',
              )}
            </Button>
          ) : null}
          {canEvaluateSingle && decisionModelAvailable === false ? (
            <span className="closure-muted tavern-smart-compact-text">
              {t('tavernCompat.smartAdapt.analyzeSingleUnavailableHint')}
            </span>
          ) : null}
          {canAdoptRecommended && selectedAnnotation ? (
            <Button
              appearance="secondary"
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
        </div>
      )}
    </div>
  );
}
