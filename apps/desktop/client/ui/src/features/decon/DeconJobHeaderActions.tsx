import { memo } from 'react';
import { Button, FluentIcon } from '../../shared/components/fluent';
import type { DeconDetailData, DeconTranslateFn } from './DeconCanonBrowserView';

export type DeconHeaderJobData = DeconDetailData['job'];

export interface DeconJobHeaderActionsProps {
  job: DeconHeaderJobData | null;
  actionBusy: boolean;
  resumeNextChapter: number | null;
  onForceSkipFailed?: () => void;
  chapterText: (chapterIndex: number) => string;
  onPause: () => void;
  onStart: () => void;
  onToggleBudget: () => void;
  onCancel: () => void;
  onConfirmRerun: () => void;
  onDelete: () => void;
  t: DeconTranslateFn;
}

export const DeconJobHeaderActions = memo(function DeconJobHeaderActions({
  job,
  actionBusy,
  resumeNextChapter,
  onForceSkipFailed,
  chapterText,
  onPause,
  onStart,
  onToggleBudget,
  onCancel,
  onConfirmRerun,
  onDelete,
  t,
}: DeconJobHeaderActionsProps) {
  return (
    <span className="decon-jobpanel-actions">
      {job?.status === 'running' && (
        <Button
          size="small"
          appearance="secondary"
          disabled={actionBusy}
          onClick={onPause}
          data-decon-action="pause"
        >
          {t('decon.action.pause')}
        </Button>
      )}
      {(job?.status === 'pending' ||
        job?.status === 'paused' ||
        job?.status === 'capped' ||
        job?.status === 'failed') && (
        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="play" />}
          disabled={actionBusy}
          onClick={onStart}
          data-decon-action="resume"
        >
          {job?.status === 'pending'
            ? t('decon.wizard.start')
            : job?.status === 'failed'
              ? resumeNextChapter !== null
                ? t('decon.action.resumeFromChapter', { chapter: chapterText(resumeNextChapter) })
                : t('decon.action.resumeDecon')
              : t('decon.action.resume')}
        </Button>
      )}
      {job?.status === 'failed' && onForceSkipFailed && (
        <Button
          size="small"
          appearance="secondary"
          disabled={actionBusy}
          onClick={onForceSkipFailed}
          data-decon-action="force-skip"
        >
          {t('decon.quarantine.forceSkipAction')}
        </Button>
      )}
      {job?.status === 'capped' && (
        <Button
          size="small"
          appearance="secondary"
          disabled={actionBusy}
          onClick={onToggleBudget}
          data-decon-action="resume-budget"
        >
          {t('decon.action.resumeWithBudget')}
        </Button>
      )}
      {(job?.status === 'running' || job?.status === 'paused') && (
        <Button
          size="small"
          appearance="secondary"
          disabled={actionBusy}
          onClick={onCancel}
          data-decon-action="cancel"
        >
          {t('decon.action.cancel')}
        </Button>
      )}
      {job?.status === 'stale' && (
        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="refresh" />}
          disabled={actionBusy}
          onClick={onConfirmRerun}
          data-decon-action="confirm-rerun"
        >
          {t('decon.action.confirmRerun')}
        </Button>
      )}
      <Button
        size="small"
        appearance="subtle"
        icon={<FluentIcon name="delete" />}
        className="decon-action--secondary decon-action--danger"
        disabled={actionBusy}
        onClick={onDelete}
        data-decon-action="delete"
      >
        {t('decon.action.delete')}
      </Button>
    </span>
  );
});
