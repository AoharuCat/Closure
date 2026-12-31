import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { VisualOpportunityCandidate } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, makeStyles } from '../../shared/components/fluent';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import {
  STORAGE_KEYS,
  readTypedJsonStorage,
  writeTypedJsonStorage,
} from '../../shared/store/storage';

const useStyles = makeStyles({
  mainStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-3xs)',
    minWidth: 0,
    flex: '1 1 260px',
  },
  badgeRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 'var(--space-2xs)',
    minWidth: 0,
  },
  textRow: {
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    color: 'var(--on-surface-variant)',
    overflow: 'hidden',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    lineHeight: '1.45',
    maxWidth: '100%',
  },
});

function readDismissedCoverHintIds(projectId: string | undefined): Set<string> {
  if (!projectId) return new Set();
  const list = readTypedJsonStorage<string[]>(
    STORAGE_KEYS.dismissedOverviewCoverHints(projectId),
    [],
    {
      validate: (parsed) =>
        Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : null,
    },
  );
  return new Set(list);
}

export interface OverviewCoverStudioTriggerProps {
  hasCover: boolean;
}

/**
 * Compact book-cover visual anchor entry sitting beneath the Overview hero cover slot.
 * Routes directly to Visual Studio's Cover Studio tab (`cover`) with zero silent billing.
 */
export function OverviewCoverStudioTrigger({ hasCover }: OverviewCoverStudioTriggerProps) {
  useVisualHostHydration();
  const { resolvedLocale, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
    })),
  );
  const setVisualActiveStudioTab = useVisualStudioStore((s) => s.setVisualActiveStudioTab);
  const { t } = useI18n(resolvedLocale);

  return (
    <Button
      size="small"
      appearance="subtle"
      className="overview-cover-studio-btn"
      icon={<FluentIcon name="sparkle" />}
      data-testid="overview-open-cover-studio-btn"
      onClick={() => {
        setVisualActiveStudioTab('cover');
        setActivePage('image_gen');
      }}
    >
      {hasCover
        ? t('overviewSetup.coverVisual.triggerAdjustBtn')
        : t('overviewSetup.coverVisual.triggerOpenBtn')}
    </Button>
  );
}

export interface OverviewCoverDirectorBannerProps {
  projectId?: string;
  projectName?: string;
  hasCoverImage: boolean;
  chapterCount: number;
  /** M-P1-25: True once logline/synopsis/selling-point/genre-tags/outline/chapters exist. */
  hasPremiseInfo?: boolean;
  isSandboxShowcase?: boolean;
}

/**
 * Silent compact 2-line Milestone A / Milestone B book-cover Visual Director banner on OverviewPage.
 */
export function OverviewCoverDirectorBanner({
  projectId,
  projectName,
  hasCoverImage,
  chapterCount,
  hasPremiseInfo = false,
  isSandboxShowcase = false,
}: OverviewCoverDirectorBannerProps) {
  const styles = useStyles();
  useVisualHostHydration({ projectId: projectId ?? null });
  const { resolvedLocale, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
    })),
  );
  const {
    visualDirectorPlan,
    visualDirectorPolicy,
    visualStylePacks,
    setVisualActiveStudioTab,
    dismissVisualDirectorCandidate,
  } = useVisualStudioStore(
    useShallow((s) => ({
      visualDirectorPlan: s.visualDirectorPlan,
      visualDirectorPolicy: s.visualDirectorPolicy,
      visualStylePacks: s.visualStylePacks,
      setVisualActiveStudioTab: s.setVisualActiveStudioTab,
      dismissVisualDirectorCandidate: s.dismissVisualDirectorCandidate,
    })),
  );

  const effectiveProjectId = projectId ?? visualDirectorPlan?.projectId;
  const [dismissedState, setDismissedState] = useState<{
    projectId: string | undefined;
    ids: ReadonlySet<string>;
  }>(() => ({
    projectId: effectiveProjectId,
    ids: readDismissedCoverHintIds(effectiveProjectId),
  }));
  useEffect(() => {
    setDismissedState({
      projectId: effectiveProjectId,
      ids: readDismissedCoverHintIds(effectiveProjectId),
    });
  }, [effectiveProjectId]);
  const dismissedIds =
    dismissedState.projectId === effectiveProjectId
      ? dismissedState.ids
      : readDismissedCoverHintIds(effectiveProjectId);
  const { t } = useI18n(resolvedLocale);

  const coverCandidate = useMemo<VisualOpportunityCandidate | null>(() => {
    const list = visualDirectorPlan?.candidates ?? [];
    return list.find((c) => c.decision !== 'skip' && c.assetClass === 'book_cover') ?? null;
  }, [visualDirectorPlan?.candidates]);

  const lockedStylePack = useMemo(
    () => visualStylePacks.find((p) => p.lockedForBook) ?? null,
    [visualStylePacks],
  );

  if (visualDirectorPolicy === 'manual_only' || isSandboxShowcase) return null;

  const fallbackMilestone: 'milestone_a_concept' | 'milestone_b_launch_final' | null =
    coverCandidate
      ? null
      : !hasCoverImage && chapterCount >= 3
        ? 'milestone_b_launch_final'
        : !hasCoverImage && Boolean(projectName?.trim()) && hasPremiseInfo
          ? 'milestone_a_concept'
          : null;

  const milestone = coverCandidate?.coverSpec?.milestone ?? fallbackMilestone;
  const milestoneFallbackId = milestone ? `fallback:${milestone}` : null;
  const activeId = coverCandidate?.candidateId ?? milestoneFallbackId;
  if (
    !activeId ||
    dismissedIds.has(activeId) ||
    (milestoneFallbackId !== null && dismissedIds.has(milestoneFallbackId))
  ) {
    return null;
  }

  const milestoneBadge =
    milestone === 'milestone_b_launch_final'
      ? t('overviewSetup.coverVisual.milestoneB')
      : t('overviewSetup.coverVisual.milestoneA');

  const message =
    milestone === 'milestone_b_launch_final'
      ? t('overviewSetup.coverVisual.messageMilestoneB')
      : t('overviewSetup.coverVisual.messageMilestoneA');

  const showOpusFreeLabel = Boolean(
    coverCandidate && coverCandidate.opusZeroAnlasEligible && coverCandidate.estimatedAnlas === 0,
  );
  const specBadgeLabel = showOpusFreeLabel
    ? t('overviewSetup.coverVisual.specOpusFree')
    : t('overviewSetup.coverVisual.specPortrait');

  const handleOpenCoverStudio = () => {
    setVisualActiveStudioTab('cover');
    setActivePage('image_gen');
  };

  const handleOpenStyleExplore = () => {
    setVisualActiveStudioTab('style_explore');
    setActivePage('image_gen');
  };

  const handleDismiss = () => {
    const next = new Set(dismissedIds);
    next.add(activeId);
    if (milestoneFallbackId) {
      next.add(milestoneFallbackId);
    }
    setDismissedState({ projectId: effectiveProjectId, ids: next });
    if (effectiveProjectId) {
      writeTypedJsonStorage(
        STORAGE_KEYS.dismissedOverviewCoverHints(effectiveProjectId),
        Array.from(next),
      );
    }
    if (coverCandidate && effectiveProjectId) {
      void dismissVisualDirectorCandidate(effectiveProjectId, coverCandidate.candidateId);
    }
  };

  return (
    <section
      className="overview-cover-director"
      data-testid="overview-cover-director-hint"
      data-cover-milestone={milestone ?? 'milestone_a_concept'}
      role="note"
      aria-label={t('overviewSetup.coverVisual.bannerAriaLabel')}
    >
      <div className={styles.mainStack}>
        <div className={styles.badgeRow} data-testid="overview-cover-director-badges">
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color="brand"
            icon={<FluentIcon name="sparkle" width={12} height={12} />}
            className="overview-cover-director__badge"
          >
            {milestoneBadge}
          </Badge>
          <Badge
            size="small"
            shape="rounded"
            appearance="tint"
            color={showOpusFreeLabel ? 'success' : 'subtle'}
            className={showOpusFreeLabel ? 'overview-cover-director__opus' : undefined}
          >
            {specBadgeLabel}
          </Badge>
        </div>
        <span className={styles.textRow} title={message}>
          {message}
        </span>
      </div>

      <div className="overview-cover-director__actions">
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="image" />}
          data-testid="overview-cover-director-open-btn"
          onClick={handleOpenCoverStudio}
        >
          {t('overviewSetup.coverVisual.openCoverStudioBtn')}
        </Button>
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="sparkle" />}
          data-testid="overview-style-kit-btn"
          onClick={handleOpenStyleExplore}
        >
          {lockedStylePack
            ? t('overviewSetup.coverVisual.lockedStyleBtn', { name: lockedStylePack.name })
            : t('overviewSetup.coverVisual.lockStyleBtn')}
        </Button>
        <Button
          size="small"
          appearance="transparent"
          data-testid="overview-cover-director-dismiss-btn"
          onClick={handleDismiss}
        >
          {t('overviewSetup.coverVisual.dismissBtn')}
        </Button>
      </div>
    </section>
  );
}
