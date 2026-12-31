import { useRef, type ReactNode } from 'react';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { isShowcaseSandboxProject } from '../../../shared/store/projectSlice';
import { EightChapterPacingChart } from './EightChapterPacingChart';
import { InfoReleaseForbiddenCard } from './InfoReleaseForbiddenCard';
import { StyleExemplarAndPreferencesCard } from './StyleExemplarAndPreferencesCard';
import type { ExtendedNovelChapterMeta } from './referenceDrawerProjections';
import type { ChapterAlignedReferenceResult } from './useChapterAlignedReference';
import './directorReferenceCards.css';

type SectionKey = 'radar' | 'cast' | 'pacing' | 'infoRelease' | 'stylePrefs' | 'simVisual';

export interface DirectorReferenceTabProps {
  reference: ChapterAlignedReferenceResult;
  chapterId?: string;
  chapterTitle?: string;
  chapters?: readonly ExtendedNovelChapterMeta[];
  effectiveRatingTrack?: EffectiveRatingTrack;
  onSelectChapter?: (chapterId: string) => void;
  spatialRadarSlot?: ReactNode;
  worldSimSlot?: ReactNode;
  visualAnchorSlot?: ReactNode;
  t?: (key: string, vars?: Record<string, string | number>) => string;
}

export function DirectorReferenceTab({
  reference,
  chapterId,
  chapterTitle,
  chapters: chaptersProp,
  effectiveRatingTrack,
  onSelectChapter,
  spatialRadarSlot,
  worldSimSlot,
  visualAnchorSlot,
  t: tProp,
}: DirectorReferenceTabProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const storeChapters = useAppStore((s) => s.novelChapters) as ExtendedNovelChapterMeta[];
  const emotionCurve = useAppStore((s) => s.creativeFields?.emotion_curve);
  const pacingCurve = useAppStore((s) => s.creativeFields?.pacing_curve);
  const infoReleaseMap = useAppStore((s) => s.creativeFields?.info_release_map);
  const { t: i18nT } = useI18n(resolvedLocale);
  const t = tProp ?? i18nT;

  const sectionRefs = useRef<Partial<Record<SectionKey, HTMLDivElement | null>>>({});

  const chapters = chaptersProp ?? storeChapters;
  const activeChapter = chapterId
    ? (chapters.find((ch) => ch.id === chapterId) ?? null)
    : reference.chapterInfo
      ? (chapters.find((ch) => ch.id === reference.chapterInfo?.chapterId) ?? null)
      : null;

  const projectPath = currentProject?.path ?? null;
  const isSandbox = isShowcaseSandboxProject(currentProject);
  const allowAdult =
    !isSandbox &&
    (effectiveRatingTrack !== undefined
      ? doesEffectiveRatingTrackAllowAdult(effectiveRatingTrack)
      : reference.fullCanonMergeActive &&
        reference.effectiveRulesSummary.bookDistributionProfile !== 'public_serialized');

  const scrollToSection = (key: SectionKey) => {
    const el = sectionRefs.current[key];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  if (!reference.hasActiveChapter || !reference.chapterInfo) {
    return (
      <div className="director-ref-tab" data-testid="director-reference-empty">
        <p className="director-ref-empty">{t('writingPage.directorRef.emptyChapterHint')}</p>
      </div>
    );
  }

  const hasSimOrVisual = Boolean(worldSimSlot || visualAnchorSlot);
  const navItems: Array<{ key: SectionKey; labelKey: string }> = [
    ...(spatialRadarSlot
      ? [{ key: 'radar' as const, labelKey: 'writingPage.directorRef.navRadar' }]
      : []),
    { key: 'cast', labelKey: 'writingPage.directorRef.navCast' },
    { key: 'pacing', labelKey: 'writingPage.directorRef.navPacing' },
    { key: 'infoRelease', labelKey: 'writingPage.directorRef.navInfoRelease' },
    { key: 'stylePrefs', labelKey: 'writingPage.directorRef.navStylePrefs' },
    ...(hasSimOrVisual
      ? [{ key: 'simVisual' as const, labelKey: 'writingPage.directorRef.navSimVisual' }]
      : []),
  ];

  const handleSelectChapter = (nextChapterId: string) => {
    if (onSelectChapter) {
      onSelectChapter(nextChapterId);
      return;
    }
    useAppStore.getState().selectWritingChapter(nextChapterId);
  };

  const chapterHeading =
    chapterTitle?.trim() ||
    activeChapter?.title?.trim() ||
    t('writingPage.directorRef.chapterFallbackTitle', {
      num: reference.chapterInfo.displayNumber,
    });

  return (
    <div
      className="director-ref-tab"
      data-testid="director-reference-tab"
      data-chapter-id={activeChapter?.id ?? reference.chapterInfo.chapterId}
    >
      <nav
        className="director-ref-nav"
        aria-label={t('writingPage.directorRef.navAria')}
        data-testid="director-ref-nav"
      >
        {navItems.map((item) => (
          <Button
            key={item.key}
            appearance="transparent"
            size="small"
            className="director-ref-nav__btn"
            data-testid={`director-nav-${item.key}`}
            onClick={() => scrollToSection(item.key)}
          >
            {t(item.labelKey)}
          </Button>
        ))}
      </nav>

      {spatialRadarSlot && (
        <div
          ref={(el) => {
            sectionRefs.current.radar = el;
          }}
          className="director-ref-section"
          data-testid="director-sec-radar"
        >
          {spatialRadarSlot}
        </div>
      )}

      <div
        ref={(el) => {
          sectionRefs.current.cast = el;
        }}
        className="director-ref-section"
        data-testid="director-sec-cast"
      >
        <section className="director-ref-card" data-testid="director-sheet-card">
          <header className="director-ref-card__head">
            <FluentIcon name="people" width={14} height={14} />
            <h4 className="director-ref-card__title">{chapterHeading}</h4>
            <Badge size="small" appearance="tint" color="subtle">
              {t('writingPage.directorRef.castCountBadge', {
                count: reference.alignedCharacters.length,
              })}
            </Badge>
          </header>

          {reference.alignedCharacters.length === 0 ? (
            <p className="director-ref-empty">{t('writingPage.directorRef.castEmpty')}</p>
          ) : (
            <ul className="director-ref-list" data-testid="director-cast-list">
              {reference.alignedCharacters.map((char) => {
                const subtext = char.agendaSubtext;
                const blindSpotsText = subtext?.blindSpots?.slice(0, 2).join(' · ');
                const stanceParts = [subtext?.publicStance, subtext?.privateScheme]
                  .filter(Boolean)
                  .join(' / ');
                return (
                  <li key={char.id} className="director-ref-item" data-char-id={char.id}>
                    <div className="director-ref-item__head">
                      <span className="director-ref-item__title">{char.name}</span>
                      {subtext && subtext.blindSpots.length > 0 && (
                        <Badge size="small" appearance="tint" color="warning">
                          {t('writingPage.directorRef.blindSpotCountBadge', {
                            count: subtext.blindSpots.length,
                          })}
                        </Badge>
                      )}
                    </div>
                    {stanceParts && <span className="director-ref-item__desc">{stanceParts}</span>}
                    {blindSpotsText ? (
                      <span className="director-ref-item__desc">
                        {t('writingPage.directorRef.blindSpotLine', { items: blindSpotsText })}
                      </span>
                    ) : char.stateAtHorizon ? (
                      <span className="director-ref-item__desc">{char.stateAtHorizon}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {reference.pendingPromises.length > 0 && (
            <div data-testid="director-pending-promises">
              <p className="director-ref-group-label">
                {t('writingPage.directorRef.promisesGroup', {
                  count: reference.pendingPromises.length,
                })}
              </p>
              <ul className="director-ref-list">
                {reference.pendingPromises.slice(0, 4).map((pr) => (
                  <li key={pr.id} className="director-ref-item">
                    <span className="director-ref-item__desc">{pr.content}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>

      <div
        ref={(el) => {
          sectionRefs.current.pacing = el;
        }}
        className="director-ref-section"
        data-testid="director-sec-pacing"
      >
        <EightChapterPacingChart
          chapters={chapters}
          activeChapterId={activeChapter?.id ?? reference.chapterInfo.chapterId}
          emotionCurve={emotionCurve}
          pacingCurve={pacingCurve}
          onSelectChapter={handleSelectChapter}
          t={t}
        />
      </div>

      <div
        ref={(el) => {
          sectionRefs.current.infoRelease = el;
        }}
        className="director-ref-section"
        data-testid="director-sec-info"
      >
        <InfoReleaseForbiddenCard
          infoReleaseMap={infoReleaseMap}
          activeChapter={activeChapter}
          activeSuppressions={reference.activeSuppressions}
          allowAdult={allowAdult}
          t={t}
        />
      </div>

      <div
        ref={(el) => {
          sectionRefs.current.stylePrefs = el;
        }}
        className="director-ref-section"
        data-testid="director-sec-style"
      >
        <StyleExemplarAndPreferencesCard
          projectPath={projectPath}
          isSandbox={isSandbox}
          allowAdult={allowAdult}
          t={t}
        />
      </div>

      {hasSimOrVisual && (
        <div
          ref={(el) => {
            sectionRefs.current.simVisual = el;
          }}
          className="director-ref-section"
          data-testid="director-sec-sim-visual"
        >
          {worldSimSlot}
          {visualAnchorSlot}
        </div>
      )}
    </div>
  );
}
