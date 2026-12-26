import { useId } from 'react';
import {
  FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS,
  type FocusedRepairErrorCode,
} from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import {
  AlertBanner,
  InlineNotice,
  StatusIndicator,
  type AlertBannerIntent,
} from '../../shared/components/feedback';
import { Button, FluentIcon, Textarea } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { FocusedRepairPatchPreview } from './FocusedRepairPatchPreview';
import { useFocusedRepairController } from './useFocusedRepairController';
import './focused-repair.css';

export interface FocusedRepairSectionProps {
  readonly projectPath: string | undefined;
  readonly projectId: string | undefined;
  readonly chapterId: string | undefined;
  readonly isSandbox: boolean;
  readonly locale: string;
  readonly onWorldMutated?: () => void;
}

const ERROR_KEY_BY_CODE = {
  zero_effective_change: 'sourceUpdates.focusedRepair.errors.zero_effective_change',
  dry_run_rejected: 'sourceUpdates.focusedRepair.errors.dry_run_rejected',
  cas_conflict: 'sourceUpdates.focusedRepair.errors.cas_conflict',
  undo_cas_conflict: 'sourceUpdates.focusedRepair.errors.undo_cas_conflict',
  rating_track_blocked: 'sourceUpdates.focusedRepair.errors.rating_track_blocked',
  sandbox_blocked: 'sourceUpdates.focusedRepair.errors.sandbox_blocked',
  model_unavailable: 'sourceUpdates.focusedRepair.errors.model_unavailable',
  unknown: 'sourceUpdates.focusedRepair.errors.unknown',
} as const;

const WARNING_ERROR_CODES = new Set<FocusedRepairErrorCode>([
  'zero_effective_change',
  'cas_conflict',
  'proposal_expired',
  'proposal_not_found',
  'undo_cas_conflict',
  'undo_not_found',
  'sandbox_blocked',
  'rating_track_blocked',
]);

const REPREVIEW_ERROR_CODES = new Set<FocusedRepairErrorCode>([
  'cas_conflict',
  'proposal_expired',
  'proposal_not_found',
  'dry_run_rejected',
  'zero_effective_change',
]);

function resolveErrorKey(code: FocusedRepairErrorCode | 'unknown'): string {
  if (code in ERROR_KEY_BY_CODE) {
    return ERROR_KEY_BY_CODE[code as keyof typeof ERROR_KEY_BY_CODE];
  }
  if (code === 'proposal_expired' || code === 'proposal_not_found') {
    return ERROR_KEY_BY_CODE.cas_conflict;
  }
  if (code === 'undo_not_found') {
    return ERROR_KEY_BY_CODE.undo_cas_conflict;
  }
  return ERROR_KEY_BY_CODE.unknown;
}

function resolveErrorIntent(code: FocusedRepairErrorCode | 'unknown'): AlertBannerIntent {
  return code !== 'unknown' && WARNING_ERROR_CODES.has(code) ? 'warning' : 'error';
}

export function FocusedRepairSection({
  projectPath,
  projectId,
  chapterId,
  isSandbox,
  locale,
  onWorldMutated,
}: FocusedRepairSectionProps) {
  const { t } = useI18n(locale);
  const instructionId = useId();
  const ctrl = useFocusedRepairController({
    projectPath,
    projectId,
    chapterId,
    isSandbox,
    onWorldMutated,
  });

  if (!projectPath || !chapterId) {
    return null;
  }

  const canRunPreview = !isSandbox && !ctrl.isBusy && ctrl.instruction.trim().length > 0;
  const offerRepreview =
    ctrl.error !== null &&
    ctrl.error.code !== 'unknown' &&
    REPREVIEW_ERROR_CODES.has(ctrl.error.code) &&
    !isSandbox &&
    ctrl.instruction.trim().length > 0;

  return (
    <section
      className="focused-repair-section"
      aria-label={t('sourceUpdates.focusedRepair.title')}
      data-testid="focused-repair-section"
    >
      <Collapsible
        defaultOpen={false}
        className="closure-disclosure"
        headerClassName="closure-disclosure__trigger closure-disclosure__trigger--full focused-repair-section__trigger"
        bodyClassName="focused-repair-section__body"
        chevron="end"
        header={t('sourceUpdates.focusedRepair.title')}
      >
        <p className="focused-repair-subtitle">{t('sourceUpdates.focusedRepair.subtitle')}</p>

        {isSandbox && (
          <InlineNotice
            intent="info"
            compact
            locale={locale}
            data-testid="focused-repair-sandbox-notice"
          >
            {t('sourceUpdates.focusedRepair.sandboxReadonly')}
          </InlineNotice>
        )}

        <div className="focused-repair-field">
          <div className="focused-repair-field__head">
            <label htmlFor={instructionId} className="focused-repair-label">
              {t('sourceUpdates.focusedRepair.instructionLabel')}
            </label>
            <span className="focused-repair-counter" aria-hidden="true">
              {ctrl.instruction.length}/{FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS}
            </span>
          </div>
          <Textarea
            id={instructionId}
            rows={2}
            resize="vertical"
            maxLength={FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS}
            disableTypingReveal
            disabled={isSandbox || ctrl.isBusy}
            placeholder={t('sourceUpdates.focusedRepair.instructionPlaceholder')}
            value={ctrl.instruction}
            onChange={(_, data) => ctrl.setInstruction(data.value)}
            data-testid="focused-repair-instruction-input"
          />
        </div>

        {!ctrl.proposal && (
          <div className="focused-repair-actions">
            <Button
              appearance="primary"
              size="small"
              disabled={!canRunPreview}
              onClick={() => {
                void ctrl.runPreview();
              }}
              data-testid="focused-repair-preview-btn"
            >
              {ctrl.phase === 'previewing'
                ? t('sourceUpdates.focusedRepair.previewing')
                : t('sourceUpdates.focusedRepair.previewButton')}
            </Button>
          </div>
        )}

        {ctrl.phase === 'previewing' && (
          <InlineNotice
            intent="info"
            icon={null}
            compact
            locale={locale}
            data-testid="focused-repair-running-notice"
          >
            <StatusIndicator status="running" label={t('sourceUpdates.focusedRepair.previewing')} />
          </InlineNotice>
        )}

        {ctrl.error && (
          <AlertBanner
            intent={resolveErrorIntent(ctrl.error.code)}
            compact
            locale={locale}
            action={
              offerRepreview
                ? {
                    label: t('sourceUpdates.focusedRepair.repreviewButton'),
                    onClick: () => {
                      void ctrl.runPreview();
                    },
                    disabled: !canRunPreview,
                    'data-testid': 'focused-repair-repreview-btn',
                  }
                : undefined
            }
            onDismiss={ctrl.clearError}
            data-testid="focused-repair-error-banner"
          >
            {t(resolveErrorKey(ctrl.error.code))}
          </AlertBanner>
        )}

        {ctrl.proposal && (
          <FocusedRepairPatchPreview
            proposal={ctrl.proposal}
            selectedDiffIds={ctrl.selectedDiffIds}
            isBusy={ctrl.isBusy}
            isCommitting={ctrl.phase === 'committing'}
            isSandbox={isSandbox}
            t={t}
            onToggleDiff={ctrl.toggleDiff}
            onCommit={() => {
              void ctrl.runCommit();
            }}
            onCancel={ctrl.cancelPreview}
          />
        )}

        {(ctrl.phase === 'committed' || ctrl.phase === 'undoing') && ctrl.committed && (
          <InlineNotice
            intent="success"
            compact
            locale={locale}
            action={{
              label:
                ctrl.phase === 'undoing'
                  ? t('sourceUpdates.focusedRepair.undoing')
                  : t('sourceUpdates.focusedRepair.undoButton'),
              appearance: 'subtle',
              icon: <FluentIcon name="undo" />,
              disabled: isSandbox || ctrl.phase === 'undoing',
              onClick: () => {
                void ctrl.runUndo();
              },
              'data-testid': 'focused-repair-undo-btn',
            }}
            data-testid="focused-repair-committed-notice"
          >
            {t('sourceUpdates.focusedRepair.committedNotice', {
              n: ctrl.committed.appliedCount,
            })}
          </InlineNotice>
        )}

        {ctrl.phase === 'undone' && (
          <InlineNotice
            intent="neutral"
            compact
            locale={locale}
            data-testid="focused-repair-undone-notice"
          >
            {t('sourceUpdates.focusedRepair.undoneNotice')}
          </InlineNotice>
        )}
      </Collapsible>
    </section>
  );
}
