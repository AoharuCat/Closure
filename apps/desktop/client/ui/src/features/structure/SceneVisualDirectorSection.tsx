import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  VisualAssetRecord,
  VisualOpportunityCandidate,
  VisualProductionPlan,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { studioMediaUrl } from '../editor/visualAssets/studio/studioMediaUrl';
import { formatVisualDirectorCandidateRationale } from '../editor/visualAssets/studio/visualDirectorI18n';

export interface SceneVisualMatchResult {
  adoptedAsset: VisualAssetRecord | null;
  directorCandidate: VisualOpportunityCandidate | null;
}

export function matchSceneVisualState(options: {
  nodeId: string;
  episodeId?: string;
  visualAssets: readonly VisualAssetRecord[];
  visualDirectorPlan: VisualProductionPlan | null | undefined;
}): SceneVisualMatchResult {
  const normNode = options.nodeId.trim().toLowerCase();
  const normEp = (options.episodeId ?? '').trim().toLowerCase();

  const activeAssets = options.visualAssets.filter(
    (a) => !a.deletedAt && a.blurOverride !== 'force_blur' && a.rail !== 'adult_only',
  );
  // Prefer explicit sceneId binding when present before falling back to path substring matching.
  const adoptedAsset =
    activeAssets.find(
      (a) => (a as VisualAssetRecord & { sceneId?: string }).sceneId === options.nodeId,
    ) ??
    activeAssets.find((a) => `${a.assetId} ${a.relativePath}`.toLowerCase().includes(normNode)) ??
    (normEp
      ? activeAssets.find((a) => {
          const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
          return (
            hay.includes(normEp) &&
            (hay.includes('scene') ||
              hay.includes('cg') ||
              hay.includes('illust') ||
              hay.includes('event'))
          );
        })
      : undefined) ??
    null;

  const candidates = options.visualDirectorPlan?.candidates ?? [];
  const matchingCandidates = candidates.filter((c) => {
    if (c.decision === 'skip') return false;
    if (
      c.assetClass !== 'event_cg' &&
      c.assetClass !== 'master_background' &&
      c.assetClass !== 'lighting_variant'
    ) {
      return false;
    }
    if (c.subjectId === options.nodeId) return true;
    if (options.episodeId && c.subjectId === options.episodeId) return true;
    for (const ev of c.evidence ?? []) {
      for (const src of ev.sourceIds ?? []) {
        if (src === options.nodeId || (options.episodeId && src === options.episodeId)) {
          return true;
        }
      }
    }
    return false;
  });

  const directorCandidate =
    matchingCandidates.find(
      (c) => c.assetClass === 'event_cg' && c.eventCgVariant === 'color_cg',
    ) ??
    matchingCandidates.find((c) => c.assetClass === 'event_cg') ??
    matchingCandidates[0] ??
    null;

  return { adoptedAsset, directorCandidate };
}

export interface SceneVisualDirectorSectionProps {
  nodeId: string;
  episodeId?: string;
  sceneTitle?: string;
  projectPath?: string;
  projectId?: string;
}

/**
 * Structure SceneDetailPane visual anchor & event CG director suggestion block.
 * Lives exclusively inside SceneDetailPane so SceneCard preserves 0px outer-box geometry.
 */
export function SceneVisualDirectorSection({
  nodeId,
  episodeId,
  sceneTitle,
  projectPath,
  projectId,
}: SceneVisualDirectorSectionProps) {
  useVisualHostHydration({ projectId: projectId ?? null, projectPath: projectPath ?? null });
  const { resolvedLocale, setActivePage } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
    })),
  );
  const {
    visualAssets,
    visualDirectorPlan,
    visualDirectorPolicy,
    setVisualActiveStudioTab,
    dismissVisualDirectorCandidate,
  } = useVisualStudioStore(
    useShallow((s) => ({
      visualAssets: s.visualAssets,
      visualDirectorPlan: s.visualDirectorPlan,
      visualDirectorPolicy: s.visualDirectorPolicy,
      setVisualActiveStudioTab: s.setVisualActiveStudioTab,
      dismissVisualDirectorCandidate: s.dismissVisualDirectorCandidate,
    })),
  );

  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const { t } = useI18n(resolvedLocale);

  const { adoptedAsset, directorCandidate } = useMemo(
    () =>
      matchSceneVisualState({
        nodeId,
        episodeId,
        visualAssets,
        visualDirectorPlan,
      }),
    [nodeId, episodeId, visualAssets, visualDirectorPlan],
  );

  const showDirectorCandidate =
    visualDirectorPolicy !== 'manual_only' &&
    Boolean(directorCandidate) &&
    !dismissedIds.has(directorCandidate!.candidateId);

  const effectiveProjectId = projectId ?? visualDirectorPlan?.projectId;
  const adoptedUrl =
    adoptedAsset && projectPath
      ? studioMediaUrl(projectPath, adoptedAsset.relativePath)
      : undefined;

  const handleOpenStudio = (tab: 'composer' | 'director' | 'gallery') => {
    setVisualActiveStudioTab(tab);
    setActivePage('image_gen');
  };

  const handleDismiss = () => {
    if (!directorCandidate) return;
    setDismissedIds((prev) => new Set(prev).add(directorCandidate.candidateId));
    if (effectiveProjectId) {
      void dismissVisualDirectorCandidate(effectiveProjectId, directorCandidate.candidateId);
    }
  };

  return (
    <div
      className="scene-detail-pane__visual"
      data-scene-detail-visual={nodeId}
      aria-label={t('sceneDetail.visualDirector.sectionTitle')}
    >
      <div className="scene-detail-pane__visual-head">
        <span className="scene-detail-pane__visual-title">
          <FluentIcon name="image" width={14} height={14} />
          <span>{t('sceneDetail.visualDirector.sectionTitle')}</span>
        </span>
        <Badge size="small" appearance="tint" color={adoptedAsset ? 'success' : 'subtle'}>
          {adoptedAsset
            ? t('sceneDetail.visualDirector.badgeAdopted')
            : showDirectorCandidate
              ? t('sceneDetail.visualDirector.badgeSuggestion')
              : t('sceneDetail.visualDirector.badgeUnassigned')}
        </Badge>
      </div>

      {adoptedAsset && adoptedUrl && (
        <div
          className="scene-detail-pane__visual-adopted"
          data-scene-detail-adopted-visual={adoptedAsset.assetId}
        >
          <img
            src={adoptedUrl}
            alt={sceneTitle || nodeId}
            className="scene-detail-pane__visual-thumb"
          />
          <div className="scene-detail-pane__visual-adopted-meta">
            <span className="scene-detail-pane__visual-adopted-name">{sceneTitle || nodeId}</span>
            <span className="scene-detail-pane__visual-dims">
              {adoptedAsset.width}×{adoptedAsset.height}
            </span>
          </div>
          <Button
            size="small"
            appearance="subtle"
            data-scene-detail-visual-open="adopted"
            onClick={() => handleOpenStudio('gallery')}
          >
            {t('sceneDetail.visualDirector.openStudioBtn')}
          </Button>
        </div>
      )}

      {showDirectorCandidate && directorCandidate && (
        <div
          className="scene-detail-pane__visual-director"
          data-scene-detail-director-hint={directorCandidate.candidateId}
          role="note"
        >
          <div className="scene-detail-pane__visual-director-top">
            <span className="scene-detail-pane__visual-director-kind">
              <FluentIcon name="sparkle" width={12} height={12} />
              <span>
                {directorCandidate.assetClass === 'event_cg'
                  ? directorCandidate.eventCgVariant === 'mono_sketch_plate'
                    ? t('sceneDetail.visualDirector.kindMonoSketch')
                    : t('sceneDetail.visualDirector.kindColorEventCg')
                  : t('sceneDetail.visualDirector.kindSceneBackdrop')}
              </span>
            </span>
            {directorCandidate.opusZeroAnlasEligible && directorCandidate.estimatedAnlas === 0 && (
              <Badge size="small" appearance="tint" className="scene-detail-pane__visual-opus">
                {t('sceneDetail.visualDirector.opusFreeBadge')}
              </Badge>
            )}
          </div>
          <p className="scene-detail-pane__visual-director-text">
            {formatVisualDirectorCandidateRationale(directorCandidate, t)}
          </p>
          <div className="scene-detail-pane__visual-director-actions">
            <Button
              size="small"
              appearance="subtle"
              data-scene-detail-director-open={directorCandidate.candidateId}
              onClick={() => handleOpenStudio('director')}
            >
              {t('sceneDetail.visualDirector.openBoardBtn')}
            </Button>
            <Button
              size="small"
              appearance="transparent"
              data-scene-detail-director-dismiss={directorCandidate.candidateId}
              onClick={handleDismiss}
            >
              {t('sceneDetail.visualDirector.dismissBtn')}
            </Button>
          </div>
        </div>
      )}

      {!adoptedAsset && !showDirectorCandidate && (
        <div className="scene-detail-pane__visual-empty">
          <span className="scene-detail-pane__visual-empty-text">
            {t('sceneDetail.visualDirector.emptyText')}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="sparkle" />}
            data-scene-detail-visual-open="composer"
            onClick={() => handleOpenStudio('composer')}
          >
            {t('sceneDetail.visualDirector.emptyStudioBtn')}
          </Button>
        </div>
      )}
    </div>
  );
}
