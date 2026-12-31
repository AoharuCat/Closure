import { memo, useEffect, useRef, type ReactNode } from 'react';
import {
  EyeOffRegular,
  EyeRegular,
  PanelLeftRegular,
  PanelRightRegular,
} from '@fluentui/react-icons';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { EmptyState } from '../../shared/components/EmptyState';
import {
  consumePendingScrollWritingPhaseTop,
  EnhancedGoalStripList,
  EnhancedRuntimeErrorBanner,
  SCROLL_WRITING_PHASE_TOP_EVENT,
} from '../../shared/components/enhanced';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { ChainOutcome } from './ChainOutcome';
import { ChainSessionBar, PostWriteModeOverrideStrip } from './ChainSessionBar';
import { ChainRunMetaBar, ChainTimelineFeed } from './ChainTimeline';
import { modelChipView } from './chainTimelineView';
import { WritingPausedRun, WritingPreparingBanner } from './WritingPausedRun';
import type {
  WritingStageDescriptor,
  WritingStageId,
  WritingStageState,
} from './writingDirectorTypes';

export interface WritingTopStageBarProps {
  resolvedLocale: string;
  stages: readonly WritingStageDescriptor[];
  activeStageId: WritingStageId;
  focusMode: boolean;
  onToggleFocusMode: () => void;
  onSelectStage: (stage: WritingStageDescriptor) => void;
  showChaptersButton: boolean;
  chaptersOpen: boolean;
  onToggleChapters: () => void;
  showDirectorButton: boolean;
  directorOpen: boolean;
  directorAlert?: 'waiting' | 'running' | 'error' | null;
  onToggleDirector: () => void;
}

const STAGE_LABEL_KEYS: Record<WritingStageId, string> = {
  contract: 'writing.stageBar.contract',
  drafting: 'writing.stageBar.drafting',
  review: 'writing.stageBar.review',
  postwrite: 'writing.stageBar.postwrite',
};

function mapStageStateToIndicator(
  state: WritingStageState,
): 'running' | 'warning' | 'success' | 'error' | 'idle' {
  switch (state) {
    case 'active':
      return 'running';
    case 'waiting':
      return 'warning';
    case 'done':
      return 'success';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

export const WritingTopStageBar = memo(function WritingTopStageBar({
  resolvedLocale,
  stages,
  activeStageId,
  focusMode,
  onToggleFocusMode,
  onSelectStage,
  showChaptersButton,
  chaptersOpen,
  onToggleChapters,
  showDirectorButton,
  directorOpen,
  directorAlert = null,
  onToggleDirector,
}: WritingTopStageBarProps) {
  const { t } = useI18n(resolvedLocale);

  return (
    <div
      className="writing-top-stage-bar"
      role="region"
      aria-label={t('writing.stageBar.ariaLabel')}
      data-testid="writing-top-stage-bar"
      data-focus-mode={focusMode ? 'true' : 'false'}
    >
      <div className="writing-top-stage-bar__left">
        {showChaptersButton && !focusMode ? (
          <Tooltip label={t('writing.stageBar.toggleChapters')}>
            <Button
              appearance={chaptersOpen ? 'subtle' : 'secondary'}
              size="small"
              className="writing-stage-rail-btn"
              aria-pressed={chaptersOpen}
              aria-label={t('writing.stageBar.toggleChapters')}
              data-testid="writing-toggle-chapters-btn"
              icon={<PanelLeftRegular aria-hidden="true" width={14} height={14} />}
              onClick={onToggleChapters}
            >
              <span className="writing-stage-rail-btn__label">{t('writing.chapters.title')}</span>
            </Button>
          </Tooltip>
        ) : null}

        <nav className="writing-stage-steps" aria-label={t('writing.stageBar.stepsAriaLabel')}>
          {stages.map((stage, index) => {
            const isSelected = stage.id === activeStageId;
            const showDot = stage.state !== 'idle';
            const label = t(STAGE_LABEL_KEYS[stage.id]);
            return (
              <div key={stage.id} className="writing-stage-step-wrap">
                {index > 0 ? (
                  <span className="writing-stage-sep" aria-hidden="true">
                    <FluentIcon name="chevronRight" width={12} height={12} />
                  </span>
                ) : null}
                <Tooltip label={stage.detail ? `${label} · ${stage.detail}` : label}>
                  <Button
                    appearance={isSelected ? 'subtle' : 'transparent'}
                    size="small"
                    className={`writing-stage-step${isSelected ? ' is-selected' : ''}`}
                    data-stage-id={stage.id}
                    data-stage-state={stage.state}
                    data-testid={`writing-stage-${stage.id}`}
                    aria-current={isSelected ? 'step' : undefined}
                    onClick={() => onSelectStage(stage)}
                  >
                    {showDot ? (
                      <StatusIndicator
                        status={mapStageStateToIndicator(stage.state)}
                        static={stage.state !== 'active'}
                        className="writing-stage-step__dot"
                        aria-hidden="true"
                      />
                    ) : (
                      <span className="writing-stage-step__index" aria-hidden="true">
                        {index + 1}
                      </span>
                    )}
                    <span className="writing-stage-step__label">{label}</span>
                  </Button>
                </Tooltip>
              </div>
            );
          })}
        </nav>
      </div>

      <div className="writing-top-stage-bar__right">
        <Tooltip
          label={t(
            focusMode ? 'writing.stageBar.exitFocusTooltip' : 'writing.stageBar.enterFocusTooltip',
          )}
        >
          <Button
            appearance={focusMode ? 'primary' : 'subtle'}
            size="small"
            className="writing-focus-mode-btn"
            aria-pressed={focusMode}
            data-testid="writing-focus-mode-toggle"
            icon={
              focusMode ? (
                <EyeOffRegular aria-hidden="true" width={14} height={14} />
              ) : (
                <EyeRegular aria-hidden="true" width={14} height={14} />
              )
            }
            onClick={onToggleFocusMode}
          >
            <span className="writing-stage-rail-btn__label">
              {t(focusMode ? 'writing.stageBar.exitFocus' : 'writing.stageBar.focusMode')}
            </span>
          </Button>
        </Tooltip>

        {showDirectorButton && !focusMode ? (
          <Tooltip label={t('writing.stageBar.toggleDirector')}>
            <Button
              appearance={directorOpen ? 'primary' : 'secondary'}
              size="small"
              className="writing-stage-rail-btn"
              aria-pressed={directorOpen}
              aria-label={t('writing.stageBar.toggleDirector')}
              data-testid="writing-toggle-director-btn"
              icon={<PanelRightRegular aria-hidden="true" width={14} height={14} />}
              onClick={onToggleDirector}
            >
              <span className="writing-stage-rail-btn__label">
                {t('writing.director.shortTitle')}
              </span>
              {directorAlert ? (
                <Badge
                  size="small"
                  shape="rounded"
                  appearance="tint"
                  color={
                    directorAlert === 'error'
                      ? 'danger'
                      : directorAlert === 'waiting'
                        ? 'warning'
                        : 'brand'
                  }
                  className="writing-stage-alert-badge"
                  data-director-alert={directorAlert}
                >
                  {t(`writing.director.alert.${directorAlert}`)}
                </Badge>
              ) : null}
            </Button>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
});

export type WritingChainHostProps = {
  observedChainId: string | null;
  projectPath: string;
  chapterTitle: string | null;
  resolvedLocale: string;
  writingEnhancedError: boolean;
  writingEnhancedGoalsCount: number;
  hasPausedChapterEnhancedGoal: boolean;
  suppressStaleRun?: boolean;
  onRetryEnhanced: () => void;
  enhancedGoalsNode: ReactNode;
  createFirstChapterButton: ReactNode;
  emptyStateNode: ReactNode;
};

/** Shared live chapter-chain host mounted in either the Run main view or the Director live tab. */
export const WritingChainHost = memo(function WritingChainHost({
  observedChainId,
  chapterTitle,
  resolvedLocale,
  writingEnhancedError,
  writingEnhancedGoalsCount,
  hasPausedChapterEnhancedGoal,
  suppressStaleRun = false,
  onRetryEnhanced,
  enhancedGoalsNode,
  createFirstChapterButton,
  emptyStateNode,
}: WritingChainHostProps) {
  const run = useAppStore((s) =>
    observedChainId !== null ? s.chainRunBySession[observedChainId] : undefined,
  );
  const timeline = useAppStore((s) =>
    observedChainId !== null ? s.chainTimelineBySession[observedChainId] : undefined,
  );
  const observedSessionActiveModel = useAppStore((s) =>
    observedChainId !== null ? s.activeModelBySession?.[observedChainId] : undefined,
  );
  const modelConfig = useAppStore(
    (s) => s.modelConfig as import('@closure/shared-contracts').ModelConfig | undefined,
  );
  const { t } = useI18n(resolvedLocale);
  const modelChip = modelChipView(
    run,
    run
      ? run.status === 'completed'
        ? { modelConfig }
        : { sessionActiveModel: observedSessionActiveModel, modelConfig }
      : undefined,
  );
  const isTerminalIssue =
    run !== undefined &&
    (run.status === 'error' || run.status === 'aborted' || run.status === 'interrupted');
  const outcomeNode =
    observedChainId !== null && run !== undefined ? (
      <ChainOutcome sessionId={observedChainId} run={run} timeline={timeline} />
    ) : null;
  const timelineNode =
    observedChainId !== null && run !== undefined ? (
      <ChainTimelineFeed timeline={timeline} run={run} />
    ) : null;

  const phaseRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let rafId: number | null = null;
    const scrollPhaseToTop = () => {
      const el = phaseRef.current;
      if (!el) return;
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: 0, behavior: 'auto' });
      } else {
        el.scrollTop = 0;
      }
      const anchor = el.querySelector('[data-writing-paused-anchor]');
      if (anchor && typeof (anchor as HTMLElement).scrollIntoView === 'function') {
        try {
          (anchor as HTMLElement).scrollIntoView({ block: 'start', behavior: 'auto' });
        } catch {
          (anchor as HTMLElement).scrollIntoView();
        }
      }
    };
    const handleScrollEvent = () => {
      consumePendingScrollWritingPhaseTop();
      scrollPhaseToTop();
    };
    if (consumePendingScrollWritingPhaseTop()) {
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          scrollPhaseToTop();
        });
      } else {
        scrollPhaseToTop();
      }
    }
    window.addEventListener(SCROLL_WRITING_PHASE_TOP_EVENT, handleScrollEvent);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      window.removeEventListener(SCROLL_WRITING_PHASE_TOP_EVENT, handleScrollEvent);
    };
  }, [observedChainId]);

  return (
    <>
      {observedChainId === null ? (
        <PostWriteModeOverrideStrip />
      ) : (
        <ChainSessionBar observedChainId={observedChainId} suppressStaleRun={suppressStaleRun} />
      )}
      {observedChainId !== null ? createFirstChapterButton : null}
      {observedChainId !== null && !suppressStaleRun ? (
        <ChainRunMetaBar
          run={run}
          timeline={timeline}
          chapterTitle={chapterTitle}
          modelChip={modelChip}
        />
      ) : null}
      <div className="writing-phase" data-writing-phase="run" ref={phaseRef}>
        <div className="enhanced-writing-run-stack">
          {writingEnhancedError ? (
            <div className="enhanced-goal-strip-stack enhanced-goal-strip-stack--writing-run">
              <EnhancedRuntimeErrorBanner locale={resolvedLocale} onRetry={onRetryEnhanced} />
            </div>
          ) : null}
          {enhancedGoalsNode}
          {suppressStaleRun ? (
            <InlineNotice
              intent="info"
              compact
              className="writing-preparing-notice"
              iconName="sparkle"
              data-testid="writing-chain-preparing-banner"
            >
              {t('agent.chainPreparing')}
            </InlineNotice>
          ) : observedChainId !== null && run !== undefined ? (
            <>
              <WritingPreparingBanner run={run} t={t} />
              <WritingPausedRun
                sessionId={observedChainId}
                run={run}
                suppressedByEnhancedGoal={hasPausedChapterEnhancedGoal}
              />
              {isTerminalIssue ? outcomeNode : timelineNode}
              {isTerminalIssue ? timelineNode : outcomeNode}
            </>
          ) : writingEnhancedGoalsCount === 0 ? (
            emptyStateNode
          ) : null}
        </div>
      </div>
    </>
  );
});

export function WritingRunEmptyState({
  resolvedLocale,
  hasChapters,
  outlineVolumeCount,
  createFirstChapterButton,
  onOpenRecent,
  onViewOutline,
  onDiscuss,
}: {
  resolvedLocale: string;
  hasChapters: boolean;
  outlineVolumeCount: number;
  createFirstChapterButton: ReactNode;
  onOpenRecent: () => void;
  onViewOutline: () => void;
  onDiscuss: (draft: string) => void;
}) {
  const { t } = useI18n(resolvedLocale);
  const title = hasChapters
    ? t('writing.empty.idleTitle')
    : outlineVolumeCount > 0
      ? t('writing.empty.plannedTitle', { n: outlineVolumeCount })
      : t('writing.empty.title');
  const description = hasChapters
    ? t('writing.empty.idleBody')
    : outlineVolumeCount > 0
      ? t('writing.empty.plannedBody')
      : t('writing.empty.body');
  return (
    <EmptyState
      className="writing-empty"
      data-writing-empty={hasChapters ? 'no-chain' : 'no-chapters'}
      iconName="dataUsage"
      decorated={!hasChapters}
      title={title}
      description={description}
      primaryAction={
        hasChapters
          ? { label: t('writing.empty.openRecent'), onClick: onOpenRecent }
          : { label: t('writing.empty.viewOutline'), onClick: onViewOutline }
      }
      actions={createFirstChapterButton}
      secondaryAction={{
        label: t(hasChapters ? 'writing.empty.discussNext' : 'writing.empty.discussFirst'),
        onClick: () =>
          onDiscuss(
            t(hasChapters ? 'writing.empty.discussNextDraft' : 'writing.empty.discussFirstDraft'),
          ),
      }}
    />
  );
}

export function WritingEnhancedGoalStack({
  className,
  testId,
  showError,
  locale,
  onRetry,
  entries,
  projectPath,
  fallbackPersistedRatings,
}: {
  className: string;
  testId?: string;
  showError?: boolean;
  locale: string;
  onRetry?: () => void;
  entries: Parameters<
    typeof import('../../shared/components/enhanced').EnhancedGoalStripList
  >[0]['entries'];
  projectPath?: string;
  fallbackPersistedRatings?: Parameters<
    typeof import('../../shared/components/enhanced').EnhancedGoalStripList
  >[0]['fallbackPersistedRatings'];
}) {
  if (!showError && entries.length === 0) return null;
  return (
    <div className={`enhanced-goal-strip-stack ${className}`} data-testid={testId}>
      {showError && onRetry ? (
        <EnhancedRuntimeErrorBanner locale={locale} onRetry={onRetry} />
      ) : null}
      {entries.length > 0 ? (
        <EnhancedGoalStripList
          entries={entries}
          projectPath={projectPath}
          fallbackPersistedRatings={fallbackPersistedRatings}
          locale={locale}
        />
      ) : null}
    </div>
  );
}
