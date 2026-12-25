import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { VisualAssetRecord, VisualOpportunityCandidate } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { useVisualHostHydration } from '../../../shared/hooks/useVisualHostHydration';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../shared/store/visualStudioStore';
import { studioMediaUrl } from '../../editor/visualAssets/studio/studioMediaUrl';
import { formatVisualDirectorCandidateRationale } from '../../editor/visualAssets/studio/visualDirectorI18n';
import type {
  AlignedCharacterCardView,
  AlignedPropOrLocationView,
} from './referenceDrawerProjections';

export interface WritingVisualAnchorCardProps {
  projectPath: string | null;
  projectId: string | null;
  chapterId?: string;
  alignedCharacters: readonly AlignedCharacterCardView[];
  alignedPropsAndLocations: readonly AlignedPropOrLocationView[];
}

function findSubjectAsset(
  assets: readonly VisualAssetRecord[],
  subjectId: string,
  subId?: string,
): VisualAssetRecord | null {
  const normId = subjectId.trim().toLowerCase();
  const normSub = (subId ?? '').trim().toLowerCase();
  const active = assets.filter(
    (a) => !a.deletedAt && a.blurOverride !== 'force_blur' && a.rail !== 'adult_only',
  );
  if (normSub) {
    const exact = active.find((a) => {
      const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
      return hay.includes(normId) && hay.includes(normSub);
    });
    if (exact) return exact;
    const bySub = active.find((a) =>
      `${a.assetId} ${a.relativePath}`.toLowerCase().includes(normSub),
    );
    if (bySub) return bySub;
  }
  const sheetFirst = active.find((a) => {
    const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
    return (
      hay.includes(normId) &&
      (hay.includes('sheet') || hay.includes('turnaround') || hay.includes('master'))
    );
  });
  if (sheetFirst) return sheetFirst;
  return (
    active.find((a) => `${a.assetId} ${a.relativePath}`.toLowerCase().includes(normId)) ?? null
  );
}

/**
 * WritingReferenceDrawer-only visual anchor card:
 * - Present character turnaround/portrait thumbnails
 * - Current location concept art thumbnails
 * - At most 1-line silent Visual Director micro-prompt
 * Strictly lives inside WritingReferenceDrawer (NEVER in TiptapEditor / manuscript body).
 */
export function WritingVisualAnchorCard({
  projectPath,
  projectId,
  chapterId,
  alignedCharacters,
  alignedPropsAndLocations,
}: WritingVisualAnchorCardProps) {
  useVisualHostHydration({ projectId, projectPath });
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

  const characterAnchors = useMemo(() => {
    const sorted = [...alignedCharacters].sort(
      (a, b) => Number(b.inText || b.inOutline) - Number(a.inText || a.inOutline),
    );
    return sorted.slice(0, 6).map((ch) => {
      const hiddenMask = ch.masquerades.find((m) => !m.isExposedAtHorizon);
      const maskAsset = hiddenMask ? findSubjectAsset(visualAssets, ch.id, hiddenMask.id) : null;
      const baseAsset = findSubjectAsset(visualAssets, ch.id);
      const picked = maskAsset ?? baseAsset;
      const url =
        picked && projectPath ? studioMediaUrl(projectPath, picked.relativePath) : undefined;
      return {
        id: ch.id,
        name: ch.name,
        maskCodename: maskAsset && hiddenMask ? hiddenMask.codename : undefined,
        assetId: picked?.assetId,
        url,
      };
    });
  }, [alignedCharacters, visualAssets, projectPath]);

  const locationAnchors = useMemo(() => {
    const locs = alignedPropsAndLocations.filter((item) => item.cardType === 'location');
    return locs.slice(0, 3).map((loc) => {
      const asset = findSubjectAsset(visualAssets, loc.id);
      const url =
        asset && projectPath ? studioMediaUrl(projectPath, asset.relativePath) : undefined;
      return {
        id: loc.id,
        name: loc.name,
        assetId: asset?.assetId,
        url,
      };
    });
  }, [alignedPropsAndLocations, visualAssets, projectPath]);

  const directorHint = useMemo<VisualOpportunityCandidate | null>(() => {
    if (visualDirectorPolicy === 'manual_only') return null;
    const candidates = (visualDirectorPlan?.candidates ?? []).filter(
      (c) => c.decision !== 'skip' && !dismissedIds.has(c.candidateId),
    );
    if (candidates.length === 0) return null;

    const charIds = new Set(alignedCharacters.map((c) => c.id));
    const locIds = new Set(
      alignedPropsAndLocations.filter((i) => i.cardType === 'location').map((i) => i.id),
    );

    if (chapterId) {
      const chapterEvent = candidates.find(
        (c) =>
          c.assetClass === 'event_cg' &&
          (c.subjectId === chapterId ||
            (c.evidence ?? []).some((ev) => (ev.sourceIds ?? []).includes(chapterId))),
      );
      if (chapterEvent) return chapterEvent;
    }

    const charHit = candidates.find(
      (c) =>
        (c.assetClass === 'character_sheet_multi_view' || c.assetClass === 'character_portrait') &&
        charIds.has(c.subjectId),
    );
    if (charHit) return charHit;

    const locHit = candidates.find(
      (c) =>
        (c.assetClass === 'master_background' || c.assetClass === 'lighting_variant') &&
        locIds.has(c.subjectId),
    );
    return locHit ?? null;
  }, [
    visualDirectorPolicy,
    visualDirectorPlan?.candidates,
    dismissedIds,
    chapterId,
    alignedCharacters,
    alignedPropsAndLocations,
  ]);

  const hasAnyThumb =
    characterAnchors.some((a) => Boolean(a.url)) || locationAnchors.some((a) => Boolean(a.url));
  const hasAnyAnchorEntry = characterAnchors.length > 0 || locationAnchors.length > 0;

  if (!hasAnyAnchorEntry && !directorHint) {
    return null;
  }

  const effectiveProjectId = projectId ?? visualDirectorPlan?.projectId;
  const directorRationale = directorHint
    ? formatVisualDirectorCandidateRationale(directorHint, t)
    : '';

  const openStudio = (tab: 'gallery' | 'director' | 'composer') => {
    setVisualActiveStudioTab(tab);
    setActivePage('image_gen');
  };

  const handleDismiss = () => {
    if (!directorHint) return;
    setDismissedIds((prev) => new Set(prev).add(directorHint.candidateId));
    if (effectiveProjectId) {
      void dismissVisualDirectorCandidate(effectiveProjectId, directorHint.candidateId);
    }
  };

  return (
    <section
      className={`writing-ref-card writing-ref-visual-card${hasAnyThumb ? '' : ' is-compact-empty'}`}
      data-testid="ref-card-visual-anchors"
      aria-label={t('writingReferenceDrawer.visualAnchors.ariaLabel')}
    >
      <header className="writing-ref-card-head">
        <FluentIcon name="image" width={14} height={14} />
        <h4 className="writing-ref-card-title">
          {t('writingReferenceDrawer.visualAnchors.title')}
        </h4>
        <Button
          size="small"
          appearance="subtle"
          data-testid="writing-ref-open-visual-studio"
          onClick={() => openStudio(hasAnyThumb ? 'gallery' : 'composer')}
        >
          {t('writingReferenceDrawer.visualAnchors.studioBtn')}
        </Button>
      </header>

      {hasAnyThumb ? (
        <>
          {characterAnchors.length > 0 && (
            <div className="writing-ref-visual-group" data-testid="writing-ref-character-anchors">
              <span className="writing-ref-visual-label">
                {t('writingReferenceDrawer.visualAnchors.presentCharacters')}
              </span>
              <div className="writing-ref-visual-thumbs">
                {characterAnchors.map((item) => (
                  <Button
                    appearance="transparent"
                    size="small"
                    key={item.id}
                    type="button"
                    className="writing-ref-visual-tile"
                    data-writing-visual-character={item.id}
                    onClick={() => openStudio(item.url ? 'gallery' : 'composer')}
                    title={
                      item.maskCodename
                        ? t('writingReferenceDrawer.visualAnchors.maskTooltip', {
                            name: item.name,
                            codename: item.maskCodename,
                          })
                        : item.name
                    }
                  >
                    {item.url ? (
                      <img
                        src={item.url}
                        alt={item.name}
                        loading="lazy"
                        decoding="async"
                        className="writing-ref-visual-tile__avatar"
                      />
                    ) : (
                      <span className="writing-ref-visual-tile__placeholder" aria-hidden="true">
                        <FluentIcon name="people" width={14} height={14} />
                      </span>
                    )}
                    <span className="writing-ref-visual-tile__name">{item.name}</span>
                  </Button>
                ))}
              </div>
            </div>
          )}

          {locationAnchors.length > 0 &&
            (() => {
              const boundLocationAnchors = locationAnchors.filter((loc) => Boolean(loc.url));
              const unboundLocationAnchors = locationAnchors.filter((loc) => !loc.url);
              return (
                <div
                  className="writing-ref-visual-group"
                  data-testid="writing-ref-location-anchors"
                >
                  <span className="writing-ref-visual-label">
                    {t('writingReferenceDrawer.visualAnchors.locationConceptArt')}
                  </span>
                  {boundLocationAnchors.length > 0 && (
                    <div className="writing-ref-visual-locations">
                      {boundLocationAnchors.map((loc) => (
                        <Button
                          appearance="transparent"
                          size="small"
                          key={loc.id}
                          type="button"
                          className="writing-ref-visual-loc-tile"
                          data-writing-visual-location={loc.id}
                          onClick={() => openStudio('gallery')}
                          title={loc.name}
                        >
                          <img
                            src={loc.url}
                            alt={loc.name}
                            loading="lazy"
                            decoding="async"
                            className="writing-ref-visual-loc-tile__img"
                          />
                          <span className="writing-ref-visual-loc-tile__name">{loc.name}</span>
                        </Button>
                      ))}
                    </div>
                  )}
                  {unboundLocationAnchors.length > 0 && (
                    <div className="writing-ref-visual-loc-empty-list">
                      {unboundLocationAnchors.map((loc) => (
                        <Button
                          key={loc.id}
                          appearance="subtle"
                          size="small"
                          className="writing-ref-visual-loc-empty-row"
                          data-writing-visual-location={loc.id}
                          onClick={() => openStudio('composer')}
                          title={loc.name}
                          icon={<FluentIcon name="pin" width={12} height={12} />}
                        >
                          <span className="writing-ref-visual-loc-empty-row__name">{loc.name}</span>
                          <span className="writing-ref-visual-loc-empty-row__hint">
                            {t('writingReferenceDrawer.visualAnchors.locationArtUnbound')}
                          </span>
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
        </>
      ) : (
        <div className="writing-ref-visual-compact-row">
          {characterAnchors.length > 0 && (
            <div
              className="writing-ref-visual-chip-group"
              data-testid="writing-ref-character-anchors"
            >
              {characterAnchors.map((item) => (
                <Button
                  appearance="transparent"
                  size="small"
                  key={item.id}
                  type="button"
                  className="writing-ref-visual-chip"
                  data-writing-visual-character={item.id}
                  onClick={() => openStudio('composer')}
                  title={
                    item.maskCodename
                      ? t('writingReferenceDrawer.visualAnchors.maskTooltip', {
                          name: item.name,
                          codename: item.maskCodename,
                        })
                      : item.name
                  }
                >
                  <FluentIcon name="people" width={12} height={12} />
                  <span>{item.name}</span>
                </Button>
              ))}
            </div>
          )}
          {locationAnchors.length > 0 && (
            <div
              className="writing-ref-visual-chip-group"
              data-testid="writing-ref-location-anchors"
            >
              {locationAnchors.map((loc) => (
                <Button
                  appearance="transparent"
                  size="small"
                  key={loc.id}
                  type="button"
                  className="writing-ref-visual-chip"
                  data-writing-visual-location={loc.id}
                  onClick={() => openStudio('composer')}
                  title={loc.name}
                >
                  <FluentIcon name="pin" width={12} height={12} />
                  <span>{loc.name}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      )}

      {directorHint && (
        <div
          className="writing-ref-visual-director"
          data-testid="writing-ref-visual-director-hint"
          data-director-candidate={directorHint.candidateId}
          role="note"
        >
          <span className="writing-ref-visual-director__lead" title={directorRationale}>
            <FluentIcon name="sparkle" width={12} height={12} />
            <span className="writing-ref-visual-director__text">{directorRationale}</span>
          </span>
          <div className="writing-ref-visual-director__actions">
            {directorHint.opusZeroAnlasEligible && directorHint.estimatedAnlas === 0 && (
              <Badge size="small" appearance="tint" className="writing-ref-visual-opus">
                {t('writingReferenceDrawer.visualAnchors.opusFreeShort')}
              </Badge>
            )}
            <Button
              size="small"
              appearance="subtle"
              data-testid="writing-ref-visual-director-open"
              onClick={() => openStudio('director')}
            >
              {t('writingReferenceDrawer.visualAnchors.boardBtn')}
            </Button>
            <Button
              size="small"
              appearance="transparent"
              data-testid="writing-ref-visual-director-dismiss"
              onClick={handleDismiss}
            >
              {t('writingReferenceDrawer.visualAnchors.dismissBtn')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
