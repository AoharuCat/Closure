import type { ReactNode } from 'react';
import { InlineNotice } from '../../shared/components/feedback';
import { Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import type { ChainTimelineState, FiveSignalAuditSummary } from '../../shared/store/chainTimeline';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { ChainRunMetaBar, ChainTimelineFeed } from './ChainTimeline';
import type { ModelChipView } from './chainTimelineView';
import { FiveSignalAuditPanel } from './FiveSignalAuditPanel';
import { ChapterAutonomyControl } from './ChapterAutonomyControl';
import { WritingPausedRun } from './WritingPausedRun';
import './writingReviewCards.css';

export interface LiveDirectorRunTabProps {
  sessionId: string | null;
  run?: ChainRunState;
  timeline?: ChainTimelineState;
  chapterTitle?: string | null;
  modelChip?: ModelChipView | null;
  enterReview?: { label: string; onClick: () => void } | null;
  fiveSignalAudit?: FiveSignalAuditSummary | null;
  onFocusAnnotation?: (annotationId: string) => void;
  onStartStandaloneReview?: () => void;
  standaloneReviewBusy?: boolean;
  canStartStandaloneReview?: boolean;
  readOnlySandbox?: boolean;
  hasChapter?: boolean;
  hideTimelineWhenMainShowsRun?: boolean;
  suppressStaleRun?: boolean;
  emptyNotice?: ReactNode;
  className?: string;
}

export function LiveDirectorRunTab({
  sessionId,
  run,
  timeline,
  chapterTitle = null,
  modelChip = null,
  enterReview = null,
  fiveSignalAudit,
  onFocusAnnotation,
  onStartStandaloneReview,
  standaloneReviewBusy = false,
  canStartStandaloneReview = true,
  readOnlySandbox: readOnlyProp,
  hasChapter = true,
  hideTimelineWhenMainShowsRun = false,
  suppressStaleRun = false,
  emptyNotice,
  className,
}: LiveDirectorRunTabProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const reviewResuming = useChapterReviewStore((s) =>
    Boolean(sessionId && s.reviewResumingBySession[sessionId]),
  );
  const { t } = useI18n(resolvedLocale);

  const effectiveSandbox = readOnlyProp ?? isSandboxShowcaseMeta(currentProject);
  const effectiveAudit =
    fiveSignalAudit !== undefined ? fiveSignalAudit : timeline?.fiveSignalAudit;
  const hasTimelineSurface = Boolean(run || timeline);
  const reviewBusy = standaloneReviewBusy || reviewResuming;
  const reviewDisabled =
    !hasChapter ||
    !canStartStandaloneReview ||
    effectiveSandbox ||
    reviewBusy ||
    !onStartStandaloneReview;

  const rootClass = ['director-run-tab', className].filter(Boolean).join(' ');

  return (
    <div className={rootClass} data-testid="live-director-run-tab">
      <div className="director-run-tab__actions">
        <ChapterAutonomyControl compact readOnlySandbox={effectiveSandbox} />
        {onStartStandaloneReview ? (
          <Button
            appearance="secondary"
            size="small"
            type="button"
            disabled={reviewDisabled}
            icon={
              reviewBusy ? (
                <Spinner size="tiny" />
              ) : (
                <FluentIcon name="review" width={14} height={14} />
              )
            }
            data-testid="director-start-standalone-review-btn"
            onClick={onStartStandaloneReview}
          >
            {t(
              reviewBusy
                ? 'writingPage.directorReview.runningReviewBtn'
                : 'writingPage.directorReview.startReviewBtn',
            )}
          </Button>
        ) : null}
        {effectiveSandbox && onStartStandaloneReview ? (
          <InlineNotice intent="warning" compact>
            {t('writingPage.directorReview.sandboxReadonlyHint')}
          </InlineNotice>
        ) : null}
      </div>

      {suppressStaleRun ? (
        <InlineNotice
          intent="info"
          compact
          iconName="sparkle"
          data-testid="director-run-preparing-notice"
        >
          {t('agent.chainPreparing')}
        </InlineNotice>
      ) : hideTimelineWhenMainShowsRun && hasTimelineSurface ? (
        <InlineNotice intent="neutral" compact data-testid="director-run-in-main-notice">
          {run?.status
            ? `${t('writing.view.run')} · ${t(`writing.run.status.${run.status}`)}`
            : t('writing.view.run')}
        </InlineNotice>
      ) : hasTimelineSurface ? (
        <div className="director-run-tab__timeline">
          <ChainRunMetaBar
            run={run}
            timeline={timeline}
            chapterTitle={chapterTitle}
            modelChip={modelChip}
            enterReview={enterReview}
          />
          {sessionId && run ? <WritingPausedRun sessionId={sessionId} run={run} /> : null}
          <ChainTimelineFeed timeline={timeline} run={run} />
        </div>
      ) : emptyNotice ? (
        emptyNotice
      ) : (
        <InlineNotice intent="neutral" compact data-testid="director-run-empty-notice">
          {t('writingPage.directorReview.idleRunHint')}
        </InlineNotice>
      )}

      <FiveSignalAuditPanel audit={effectiveAudit} onFocusAnnotation={onFocusAnnotation} />
    </div>
  );
}
