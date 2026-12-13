import { useState } from 'react';
import { Button, FluentIcon } from '../../../../shared/components/fluent';
import { studioEvolutionBridge } from './studioEvolutionBridge';

export interface BatchPausedQueueBarProps {
  projectId: string;
  projectPath: string;
  queuePaused: boolean;
  pausedJobsCount: number;
  hasActiveJobs: boolean;
  stopAnlasInput: string;
  onRefreshAfterControl: (resumed: boolean) => Promise<void>;
  onNotice: (notice: { intent: 'success' | 'error'; message: string }) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Pause-before-run batch queue control bar (`BatchPausedQueueBar`):
 * Coordinates `queueBatchControl` (`pauseQueue` / `resumeQueue`) for accumulated paused items.
 */
export function BatchPausedQueueBar({
  projectId,
  projectPath,
  queuePaused,
  pausedJobsCount,
  hasActiveJobs,
  stopAnlasInput,
  onRefreshAfterControl,
  onNotice,
  t,
}: BatchPausedQueueBarProps) {
  const [busy, setBusy] = useState(false);

  if (!queuePaused && pausedJobsCount === 0 && !hasActiveJobs) return null;

  const handleControl = async (action: 'pauseQueue' | 'resumeQueue') => {
    setBusy(true);
    const stopFloor = Math.max(0, Math.floor(Number(stopAnlasInput) || 0));
    try {
      const res = await studioEvolutionBridge.queueBatchControl(
        action === 'resumeQueue'
          ? {
              action: 'resumeQueue',
              projectId,
              projectPath,
              authorActionId: `author-resume-queue-${Date.now()}`,
              stopAnlas: stopFloor,
            }
          : {
              action: 'pauseQueue',
              projectId,
              projectPath,
            },
      );
      if (!res.ok) {
        onNotice({ intent: 'error', message: res.error });
        return;
      }
      await onRefreshAfterControl(action === 'resumeQueue');
      onNotice({
        intent: 'success',
        message: t(
          action === 'resumeQueue'
            ? 'imageStudio.workbench.pausedQueue.resumedNotice'
            : 'imageStudio.workbench.pausedQueue.pausedNotice',
        ),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vs-surface-subtle vs-row-between" data-testid="vs-paused-queue-control-bar">
      <span className="vs-muted">
        {t('imageStudio.workbench.pausedQueue.pausedQueueBanner', { count: pausedJobsCount })}
      </span>
      <div className="vs-row vs-compact-row">
        {(queuePaused || pausedJobsCount > 0) && (
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="play" />}
            disabled={busy}
            data-testid="vs-queue-resume-all-btn"
            onClick={() => void handleControl('resumeQueue')}
          >
            {t('imageStudio.workbench.pausedQueue.resumeAllBtn')}
          </Button>
        )}
        {!queuePaused && (
          <Button
            size="small"
            appearance="subtle"
            disabled={busy}
            data-testid="vs-queue-pause-all-btn"
            onClick={() => void handleControl('pauseQueue')}
          >
            {t('imageStudio.workbench.pausedQueue.pauseAllBtn')}
          </Button>
        )}
      </div>
    </div>
  );
}
