import type { FocusedRepairDiffEntry } from '@closure/shared-contracts';
import { Badge, Button, Checkbox } from '../../shared/components/fluent';
import {
  axisLabel,
  humanizeWorldPath,
  worldOpLabel,
  type Translate,
} from '../world-state/worldLabels';
import type { FocusedRepairProposal } from './useFocusedRepairController';

export interface FocusedRepairPatchPreviewProps {
  readonly proposal: FocusedRepairProposal;
  readonly selectedDiffIds: readonly string[];
  readonly isBusy: boolean;
  readonly isCommitting: boolean;
  readonly isSandbox: boolean;
  readonly t: Translate;
  readonly onToggleDiff: (diffId: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}

function formatDiffValue(value: unknown, emptyLabel: string): string {
  if (value === undefined || value === null || value === '') {
    return emptyLabel;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function diffRowTitle(diff: FocusedRepairDiffEntry, t: Translate): string {
  const subject = diff.subjectName?.trim() ? diff.subjectName : diff.subjectId;
  const field = humanizeWorldPath(diff.path, t, () => undefined);
  return `${subject} · ${field}`;
}

export function FocusedRepairPatchPreview({
  proposal,
  selectedDiffIds,
  isBusy,
  isCommitting,
  isSandbox,
  t,
  onToggleDiff,
  onCommit,
  onCancel,
}: FocusedRepairPatchPreviewProps) {
  const selectedSet = new Set(selectedDiffIds);
  const emptyLabel = t('sourceUpdates.focusedRepair.emptyValue');
  const commitDisabled = isSandbox || isBusy || selectedDiffIds.length === 0;

  return (
    <div className="focused-repair-preview" data-testid="focused-repair-preview">
      <div className="focused-repair-preview__head">
        <h4 className="focused-repair-preview__title">
          {t('sourceUpdates.focusedRepair.previewTitle')}
        </h4>
        <div className="focused-repair-preview__meta">
          <span>{t('sourceUpdates.focusedRepair.diffCount', { n: proposal.diffs.length })}</span>
          <span>
            {t('sourceUpdates.focusedRepair.selectedCount', { n: selectedDiffIds.length })}
          </span>
        </div>
      </div>

      {proposal.attempts > 1 && (
        <p className="focused-repair-attempts">
          {t('sourceUpdates.focusedRepair.attemptsNote', { n: proposal.attempts })}
        </p>
      )}

      {proposal.summary.trim().length > 0 && (
        <p className="focused-repair-summary">{proposal.summary}</p>
      )}

      <ul
        className="focused-repair-diff-list"
        aria-label={t('sourceUpdates.focusedRepair.previewTitle')}
      >
        {proposal.diffs.map((diff) => {
          const checked = selectedSet.has(diff.id);
          const heading = diffRowTitle(diff, t);
          return (
            <li
              key={diff.id}
              className="focused-repair-diff-card"
              data-selected={checked ? 'true' : 'false'}
              data-testid={`focused-repair-diff-${diff.id}`}
            >
              <div className="focused-repair-diff-card__top">
                <Checkbox
                  checked={checked}
                  disabled={isBusy}
                  label={heading}
                  title={diff.path}
                  onChange={() => onToggleDiff(diff.id)}
                />
                <div className="focused-repair-diff-card__badges">
                  <Badge appearance="tint" color="informative" size="small">
                    {axisLabel(diff.axis, t)}
                  </Badge>
                  <Badge appearance="tint" color="subtle" size="small">
                    {worldOpLabel(diff.op, diff.afterValue, t)}
                  </Badge>
                </div>
              </div>

              <div className="focused-repair-diff-values">
                <div className="focused-repair-diff-row focused-repair-diff-row--before">
                  <span className="focused-repair-diff-row__label">
                    {t('sourceUpdates.focusedRepair.beforeLabel')}
                  </span>
                  <code className="focused-repair-diff-row__value">
                    {formatDiffValue(diff.beforeValue, emptyLabel)}
                  </code>
                </div>
                <div className="focused-repair-diff-row focused-repair-diff-row--after">
                  <span className="focused-repair-diff-row__label">
                    {t('sourceUpdates.focusedRepair.afterLabel')}
                  </span>
                  <code className="focused-repair-diff-row__value">
                    {formatDiffValue(diff.afterValue, emptyLabel)}
                  </code>
                </div>
              </div>

              {diff.rationale.trim().length > 0 && (
                <p className="focused-repair-rationale">{diff.rationale}</p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="focused-repair-actions">
        <Button
          appearance="primary"
          size="small"
          disabled={commitDisabled}
          onClick={onCommit}
          data-testid="focused-repair-commit-btn"
        >
          {isCommitting
            ? t('sourceUpdates.focusedRepair.committing')
            : t('sourceUpdates.focusedRepair.commitButton')}
        </Button>
        <Button
          appearance="subtle"
          size="small"
          disabled={isBusy}
          onClick={onCancel}
          data-testid="focused-repair-cancel-btn"
        >
          {t('sourceUpdates.focusedRepair.cancelButton')}
        </Button>
      </div>
    </div>
  );
}
