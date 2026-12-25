import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { VisualOpportunityCandidate, VisualProductionPlan } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { formatVisualDirectorCandidateRationale } from '../editor/visualAssets/studio/visualDirectorI18n';

export function matchUnitVisualDirectorCandidate(
  plan: VisualProductionPlan | null | undefined,
  scope: {
    unitId: string;
    unitEpisodeIds?: ReadonlySet<string>;
  },
): VisualOpportunityCandidate | null {
  if (!plan || !Array.isArray(plan.candidates) || plan.candidates.length === 0) return null;
  const epSet = scope.unitEpisodeIds;
  const hits = plan.candidates.filter((c) => {
    if (c.decision === 'skip') return false;
    if (c.assetClass !== 'event_cg') return false;
    if (c.subjectId === scope.unitId) return true;
    if (epSet && epSet.has(c.subjectId)) return true;
    for (const ev of c.evidence ?? []) {
      for (const src of ev.sourceIds ?? []) {
        if (src === scope.unitId || (epSet && epSet.has(src))) return true;
      }
    }
    return false;
  });
  if (hits.length === 0) return null;
  return (
    hits.find((c) => c.eventCgVariant === 'color_cg') ??
    hits.find((c) => c.eventCgVariant === 'mono_sketch_plate') ??
    hits[0] ??
    null
  );
}

export function matchVolumeCoverDirectorCandidate(
  plan: VisualProductionPlan | null | undefined,
  phaseId: string | undefined,
): VisualOpportunityCandidate | null {
  if (!plan || !phaseId || !Array.isArray(plan.candidates)) return null;
  return (
    plan.candidates.find((c) => {
      if (c.decision === 'skip' || c.assetClass !== 'volume_cover') return false;
      if (c.subjectId === phaseId) return true;
      return (c.evidence ?? []).some((ev) => (ev.sourceIds ?? []).includes(phaseId));
    }) ?? null
  );
}

export interface OutlineVisualDirectorStripProps {
  candidate: VisualOpportunityCandidate | null;
  testId: string;
  className?: string;
}

/**
 * Silent 1-line Visual Director micro-prompt for Outline StoryUnit cards & Volume headers.
 * Strictly rendered outside `.outline-ep-form` so the episode-form 0-button invariant holds.
 */
export function OutlineVisualDirectorStrip({
  candidate,
  testId,
  className,
}: OutlineVisualDirectorStripProps) {
  useVisualHostHydration();
  const { resolvedLocale, projectId, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectId: s.currentProject?.projectId,
      setActivePage: s.setActivePage,
    })),
  );
  const {
    visualDirectorPolicy,
    visualDirectorPlan,
    setVisualActiveStudioTab,
    dismissVisualDirectorCandidate,
  } = useVisualStudioStore(
    useShallow((s) => ({
      visualDirectorPolicy: s.visualDirectorPolicy,
      visualDirectorPlan: s.visualDirectorPlan,
      setVisualActiveStudioTab: s.setVisualActiveStudioTab,
      dismissVisualDirectorCandidate: s.dismissVisualDirectorCandidate,
    })),
  );
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const { t } = useI18n(resolvedLocale);

  if (!candidate || visualDirectorPolicy === 'manual_only') return null;
  if (dismissedIds.has(candidate.candidateId)) return null;

  const effectiveProjectId = projectId ?? visualDirectorPlan?.projectId;

  const kindLabel =
    candidate.assetClass === 'volume_cover'
      ? t('outlinePage.visualDirector.kindVolumeCover')
      : candidate.eventCgVariant === 'mono_sketch_plate'
        ? t('outlinePage.visualDirector.kindMonoSketch')
        : t('outlinePage.visualDirector.kindColorEventCg');
  const rationaleText = formatVisualDirectorCandidateRationale(candidate, t);

  const handleOpenBoard = () => {
    setVisualActiveStudioTab(candidate.assetClass === 'volume_cover' ? 'cover' : 'director');
    setActivePage('image_gen');
  };

  const handleDismiss = () => {
    setDismissedIds((prev) => new Set(prev).add(candidate.candidateId));
    if (effectiveProjectId) {
      void dismissVisualDirectorCandidate(effectiveProjectId, candidate.candidateId);
    }
  };

  return (
    <div
      className={`outline-visual-director-strip${className ? ` ${className}` : ''}`}
      data-testid={testId}
      data-visual-director-candidate={candidate.candidateId}
      data-visual-asset-class={candidate.assetClass}
      data-event-cg-variant={candidate.eventCgVariant ?? undefined}
      role="note"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="outline-visual-director-strip__copy">
        <span className="outline-visual-director-strip__badge">
          <FluentIcon name="sparkle" width={12} height={12} />
          <span>{kindLabel}</span>
        </span>
        <span className="outline-visual-director-strip__text" title={rationaleText}>
          {rationaleText}
        </span>
        {candidate.opusZeroAnlasEligible && candidate.estimatedAnlas === 0 && (
          <Badge size="small" appearance="tint" className="outline-visual-director-strip__opus">
            {t('outlinePage.visualDirector.opusFreeBadge')}
          </Badge>
        )}
      </div>
      <div className="outline-visual-director-strip__actions">
        <Button
          size="small"
          appearance="subtle"
          data-testid={`${testId}-open`}
          onClick={handleOpenBoard}
        >
          {t('outlinePage.visualDirector.openBoardBtn')}
        </Button>
        <Button
          size="small"
          appearance="transparent"
          data-testid={`${testId}-dismiss`}
          onClick={handleDismiss}
        >
          {t('outlinePage.visualDirector.dismissBtn')}
        </Button>
      </div>
    </div>
  );
}
