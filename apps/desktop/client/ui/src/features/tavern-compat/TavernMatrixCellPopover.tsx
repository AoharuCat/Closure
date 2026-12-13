import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type {
  TavernBlockAction,
  TavernMatrixCell,
  TavernMatrixUserOverride,
  TavernRoleArchetype,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  TAVERN_BLOCK_ACTIONS,
  TAVERN_CONDITION_TAGS,
  TAVERN_ROLE_ALLOWS_REPLACE,
  TAVERN_ROLE_NEGOTIABLE_SLOTS,
} from './tavernCompatConstants';
import {
  formatTavernDecisionReason,
  getTavernBlockActionLabel,
  getTavernBlockCategoryLabel,
  getTavernConditionTagLabel,
  getTavernConflictLevelLabel,
  getTavernRoleLabel,
  getTavernSlotLabel,
} from './tavernCompatI18n';

export interface TavernMatrixCellPopoverProps {
  cell: TavernMatrixCell;
  promptName: string;
  hasUserOverride: boolean;
  disabled?: boolean;
  renderTrigger: (triggerProps: Record<string, unknown>) => ReactElement;
  onSaveOverride: (override: TavernMatrixUserOverride) => Promise<void> | void;
  onResetDefault: (role: TavernRoleArchetype, promptId: string) => Promise<void> | void;
}

export function TavernMatrixCellPopover({
  cell,
  promptName,
  hasUserOverride,
  disabled = false,
  renderTrigger,
  onSaveOverride,
  onResetDefault,
}: TavernMatrixCellPopoverProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const [open, setOpen] = useState(false);
  const [draftAction, setDraftAction] = useState<TavernBlockAction>(cell.action);
  const [draftSlots, setDraftSlots] = useState<string[]>(cell.replacesSlots);
  const [draftTags, setDraftTags] = useState<string[]>(cell.conditionTags);
  const [saving, setSaving] = useState(false);

  const negotiableSlots = useMemo(() => TAVERN_ROLE_NEGOTIABLE_SLOTS[cell.role] ?? [], [cell.role]);
  const roleLabel = getTavernRoleLabel(t, cell.role);
  const formattedReason = useMemo(
    () => formatTavernDecisionReason(cell.reason, t),
    [cell.reason, t],
  );
  const replaceForbidden =
    !TAVERN_ROLE_ALLOWS_REPLACE[cell.role] || cell.conflictLevel === 'breaks_core';

  useEffect(() => {
    if (!open) return;
    setDraftAction(cell.action);
    setDraftSlots(cell.replacesSlots.filter((slot) => negotiableSlots.includes(slot)));
    setDraftTags([...cell.conditionTags]);
  }, [cell.action, cell.conditionTags, cell.replacesSlots, negotiableSlots, open]);

  const actionOptions = useMemo(
    () =>
      TAVERN_BLOCK_ACTIONS.map((action) => {
        const isReplace = action === 'replace';
        return {
          value: action,
          label: getTavernBlockActionLabel(t, action),
          disabled: isReplace && replaceForbidden,
          title:
            isReplace && replaceForbidden
              ? t('tavernCompat.matrix.replaceForbiddenTooltip', { role: roleLabel })
              : undefined,
          testId: `tavern-cell-action-${action}`,
        };
      }),
    [replaceForbidden, roleLabel, t],
  );

  const toggleSlot = useCallback((slot: string, checked: boolean) => {
    setDraftSlots((prev) => {
      if (checked) return prev.includes(slot) ? prev : [...prev, slot];
      return prev.filter((item) => item !== slot);
    });
  }, []);

  const toggleTag = useCallback((tag: string, checked: boolean) => {
    setDraftTags((prev) => {
      if (checked) return prev.includes(tag) ? prev : [...prev, tag];
      return prev.filter((item) => item !== tag);
    });
  }, []);

  const handleSave = useCallback(async () => {
    if (disabled || saving) return;
    const effectiveAction: TavernBlockAction =
      draftAction === 'replace' && replaceForbidden ? 'skip' : draftAction;
    setSaving(true);
    try {
      await onSaveOverride({
        role: cell.role,
        promptId: cell.promptId,
        action: effectiveAction,
        ...(effectiveAction === 'replace'
          ? { replacesSlots: draftSlots.filter((slot) => negotiableSlots.includes(slot)) }
          : {}),
        ...(effectiveAction === 'add_conditional' ? { conditionTags: draftTags } : {}),
      });
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }, [
    cell.promptId,
    cell.role,
    disabled,
    draftAction,
    draftSlots,
    draftTags,
    negotiableSlots,
    onSaveOverride,
    replaceForbidden,
    saving,
  ]);

  const handleReset = useCallback(async () => {
    if (disabled || saving) return;
    setSaving(true);
    try {
      await onResetDefault(cell.role, cell.promptId);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }, [cell.promptId, cell.role, disabled, onResetDefault, saving]);

  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning="below"
      trapFocus
    >
      <PopoverTrigger disableButtonEnhancement>
        {(triggerProps) => renderTrigger(triggerProps as unknown as Record<string, unknown>)}
      </PopoverTrigger>
      <PopoverSurface className="tavern-cell-popover" data-testid="tavern-matrix-cell-popover">
        <div className="closure-row--between">
          <strong className="closure-section-title closure-truncate">
            {t('tavernCompat.matrix.popoverHeader', { prompt: promptName, role: roleLabel })}
          </strong>
          {hasUserOverride ? (
            <Badge appearance="tint" color="brand" size="small">
              {t('tavernCompat.matrix.popoverUserOverrideBadge')}
            </Badge>
          ) : null}
        </div>

        <div className="closure-row--wrap">
          <span className="closure-chip">
            {t('tavernCompat.matrix.popoverCategoryLabel')}:{' '}
            {getTavernBlockCategoryLabel(t, cell.category)}
          </span>
          <span className="closure-chip">
            {t('tavernCompat.matrix.popoverConflictLabel')}:{' '}
            {getTavernConflictLevelLabel(t, cell.conflictLevel)}
          </span>
        </div>

        {cell.conflictLevel === 'breaks_core' ? (
          <InlineNotice intent="warning" compact animated={false}>
            {t('tavernCompat.matrix.popoverBreaksCoreWarning')}
          </InlineNotice>
        ) : null}

        {formattedReason ? (
          <div className="closure-stack--tight">
            <span className="closure-muted">{t('tavernCompat.matrix.popoverReasonLabel')}</span>
            <span className="tavern-diag-row__msg" data-testid="tavern-matrix-cell-reason">
              {formattedReason}
            </span>
          </div>
        ) : null}

        <div className="closure-stack--tight">
          <span className="closure-muted">{t('tavernCompat.matrix.popoverActionLabel')}</span>
          <SegmentedControl
            variant="compact"
            size="sm"
            options={actionOptions}
            value={draftAction}
            disabled={disabled || saving}
            onChange={setDraftAction}
          />
        </div>

        {draftAction === 'replace' && !replaceForbidden ? (
          <div className="closure-stack--tight">
            <span className="closure-muted">
              {t('tavernCompat.matrix.popoverReplaceSlotsLabel')}
            </span>
            <div className="tavern-cell-popover__slots">
              {negotiableSlots.map((slot) => (
                <Checkbox
                  key={slot}
                  size="medium"
                  label={getTavernSlotLabel(t, slot)}
                  checked={draftSlots.includes(slot)}
                  disabled={disabled || saving}
                  onChange={(_, data) => toggleSlot(slot, Boolean(data.checked))}
                />
              ))}
            </div>
          </div>
        ) : null}

        {draftAction === 'add_conditional' ? (
          <div className="closure-stack--tight">
            <span className="closure-muted">
              {t('tavernCompat.matrix.popoverConditionTagsLabel')}
            </span>
            <div className="tavern-cell-popover__slots">
              {TAVERN_CONDITION_TAGS.map((tag) => (
                <Checkbox
                  key={tag}
                  size="medium"
                  label={getTavernConditionTagLabel(t, tag)}
                  checked={draftTags.includes(tag)}
                  disabled={disabled || saving}
                  onChange={(_, data) => toggleTag(tag, Boolean(data.checked))}
                />
              ))}
            </div>
          </div>
        ) : null}

        <div className="closure-row--between">
          {hasUserOverride ? (
            <Button
              appearance="subtle"
              size="small"
              disabled={disabled || saving}
              onClick={() => void handleReset()}
              data-testid="tavern-matrix-reset-override-btn"
            >
              {t('tavernCompat.matrix.popoverResetDefault')}
            </Button>
          ) : (
            <span />
          )}
          <Button
            appearance="primary"
            size="small"
            disabled={disabled || saving}
            onClick={() => void handleSave()}
            data-testid="tavern-matrix-save-override-btn"
          >
            {t('tavernCompat.matrix.popoverSaveOverride')}
          </Button>
        </div>
      </PopoverSurface>
    </Popover>
  );
}
