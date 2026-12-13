import { Button, FluentIcon } from '../../shared/components/fluent';
import { AnimatedMetric, StaggerGroup } from '../../shared/components/motion';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import type { z } from 'zod';
import type { outlineV2Schema } from '@closure/shared-contracts';

type OutlinePhase = NonNullable<z.infer<typeof outlineV2Schema>['phases']>[number];

export type OverviewProjectPhase = 'loading' | 'brief' | 'setting' | 'outline' | 'manuscript';

export function deriveOverviewProjectPhase(params: {
  documentHydrated: boolean;
  chapterCount: number;
  hasOutline: boolean;
  hasSettingProgress: boolean;
}): OverviewProjectPhase {
  if (!params.documentHydrated) return 'loading';
  if (params.chapterCount > 0) return 'manuscript';
  if (params.hasOutline) return 'outline';
  if (params.hasSettingProgress) return 'setting';
  return 'brief';
}

export interface OverviewPhaseAndStatsProps {
  t: (key: string, vars?: Record<string, string | number>) => string;
  resolvedLocale: string;
  projectPhase: OverviewProjectPhase;
  resumeChapter: NovelChapterMeta | undefined;
  firstChapter: NovelChapterMeta | undefined;
  resumeActionsClassName: string;
  healthStatus: 'ok' | 'warn' | 'error' | null;
  healthHint: string;
  totalChapters: number;
  totalWords: number;
  characterCount: number;
  locationCount: number;
  mappedLocationCount: number | null;
  phases: OutlinePhase[];
  documentHydrated: boolean;
  currentPhaseIndex: number;
  snapshotLoading: boolean;
  onOpenChapter: (chapter?: NovelChapterMeta) => void;
  onOpenOutline: () => void;
  onLeadGapDeepening: () => void;
  onOpenLivingGapTree: () => void;
  onJumpToSettingCards: (type: 'character' | 'location') => void;
  onOpenWorldMap: () => void;
  onOpenTimeline: () => void;
  onSaveSnapshot: () => void;
}

export function OverviewPhaseAndStats({
  t,
  resolvedLocale,
  projectPhase,
  resumeChapter,
  firstChapter,
  resumeActionsClassName,
  healthStatus,
  healthHint,
  totalChapters,
  totalWords,
  characterCount,
  locationCount,
  mappedLocationCount,
  phases,
  documentHydrated,
  currentPhaseIndex,
  snapshotLoading,
  onOpenChapter,
  onOpenOutline,
  onLeadGapDeepening,
  onOpenLivingGapTree,
  onJumpToSettingCards,
  onOpenWorldMap,
  onOpenTimeline,
  onSaveSnapshot,
}: OverviewPhaseAndStatsProps) {
  const heroShowsOpenOutline = projectPhase !== 'loading' && !resumeChapter && !firstChapter;

  return (
    <>
      <section
        className="overview-resume closure-reading-surface"
        aria-live="polite"
        data-phase={projectPhase}
      >
        <div>
          <h2>{t(`overview.phase_${projectPhase}`)}</h2>
          <p>
            {t(
              projectPhase === 'manuscript' && resumeChapter
                ? 'overview.resumeKnown'
                : `overview.phaseHint_${projectPhase}`,
            )}
          </p>
        </div>
        {projectPhase !== 'loading' && (
          <div className={resumeActionsClassName}>
            <Button
              appearance="primary"
              icon={<FluentIcon name={projectPhase === 'manuscript' ? 'edit' : 'book'} />}
              onClick={() => {
                if (resumeChapter || firstChapter) {
                  onOpenChapter(resumeChapter ?? firstChapter);
                } else {
                  onOpenOutline();
                }
              }}
            >
              {resumeChapter
                ? t('overview.continueWriting')
                : firstChapter
                  ? t('overview.openFirstChapter')
                  : t('overview.openOutline')}
            </Button>
            <Button
              appearance="secondary"
              icon={<FluentIcon name="sparkle" />}
              data-testid="overview-deep-inquiry-leader-btn"
              onClick={onLeadGapDeepening}
            >
              {t('overview.deepInquiryLeaderBtn')}
            </Button>
            <Button
              appearance="subtle"
              icon={<FluentIcon name="branch" />}
              data-testid="overview-living-gap-tree-btn"
              onClick={onOpenLivingGapTree}
            >
              {t('overview.livingGapTreeBtn')}
            </Button>
          </div>
        )}
      </section>

      <section className="overview-stat-strip" data-testid="overview-stat-strip">
        <StaggerGroup>
          {healthStatus && healthStatus !== 'ok' ? (
            <div
              key="health"
              className={`overview-stat overview-health overview-health--${healthStatus} closure-card`}
              title={healthHint}
            >
              {healthStatus === 'warn' ? (
                <FluentIcon name="warning" />
              ) : (
                <FluentIcon name="error" />
              )}
              <span className="overview-stat-label">{healthHint}</span>
            </div>
          ) : null}
          <div key="chapters" className="overview-stat closure-card">
            <FluentIcon name="book" />
            <AnimatedMetric
              className="overview-stat-value"
              value={totalChapters}
              locales={resolvedLocale}
              format={{ useGrouping: false }}
            />
            <span className="overview-stat-label">{t('overview.chapters')}</span>
          </div>
          <div
            key="words"
            className="overview-stat overview-stat--with-hint closure-card"
            title={t('overview.wordsTooltip')}
            data-testid="overview-stat-words"
          >
            <FluentIcon name="documentText" />
            <AnimatedMetric
              className="overview-stat-value"
              value={totalWords}
              locales={resolvedLocale}
            />
            <span className="overview-stat-label">{t('overview.words')}</span>
          </div>
          <div
            key="characters"
            className="overview-stat overview-stat--link closure-card"
            role="button"
            tabIndex={0}
            title={t('nav.setting')}
            data-overview-jump="character"
            onClick={() => onJumpToSettingCards('character')}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              if (!e.repeat) onJumpToSettingCards('character');
            }}
          >
            <FluentIcon name="people" />
            <AnimatedMetric
              className="overview-stat-value"
              value={characterCount}
              locales={resolvedLocale}
              format={{ useGrouping: false }}
            />
            <span className="overview-stat-label overview-stat-label--link">
              <span>{t('overview.characters')}</span>
              <FluentIcon name="chevronRight" className="overview-stat-link-arrow" />
            </span>
          </div>
          <div
            key="locations"
            className="overview-stat overview-stat--link closure-card"
            role="button"
            tabIndex={0}
            title={t('nav.setting')}
            data-overview-jump="location"
            onClick={() => onJumpToSettingCards('location')}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              if (!e.repeat) onJumpToSettingCards('location');
            }}
          >
            <FluentIcon name="pin" />
            <AnimatedMetric
              className="overview-stat-value"
              value={locationCount}
              locales={resolvedLocale}
              format={{ useGrouping: false }}
            />
            <span className="overview-stat-label overview-stat-label--link">
              <span>{t('overview.locations')}</span>
              <FluentIcon name="chevronRight" className="overview-stat-link-arrow" />
            </span>
            {mappedLocationCount !== null && locationCount > 0 && (
              <span className="overview-stat-sub" data-testid="overview-locations-mapped-sub">
                {t('overviewSetup.locationsMappedSub', {
                  mapped: mappedLocationCount,
                  total: locationCount,
                })}
              </span>
            )}
          </div>
        </StaggerGroup>
      </section>

      {phases.length > 0 && documentHydrated && (
        <Button className="overview-progress closure-card" onClick={onOpenOutline}>
          <span className="overview-progress-segments">
            {phases.map((p, i) => (
              <span
                key={p.id ?? i}
                className={`overview-progress-segment${currentPhaseIndex >= 0 && i <= currentPhaseIndex ? ' is-done' : ''}${i === currentPhaseIndex ? ' is-current' : ''}`}
                title={p.title}
              />
            ))}
          </span>
          <span className="overview-progress-label">
            {currentPhaseIndex < 0
              ? t('overview.outlineReady')
              : t('overview.phaseProgress', {
                  current: currentPhaseIndex + 1,
                  total: phases.length,
                  name: phases[currentPhaseIndex]?.title ?? '',
                })}
          </span>
        </Button>
      )}

      <section className="overview-actions" data-testid="overview-actions">
        {!heroShowsOpenOutline ? (
          <Button icon={<FluentIcon name="book" />} onClick={onOpenOutline}>
            {t('overview.openOutline')}
          </Button>
        ) : null}
        <Button
          icon={<FluentIcon name="globe" />}
          data-testid="overview-open-atlas-btn"
          onClick={onOpenWorldMap}
        >
          {t('overviewSetup.openWorldMapAction')}
        </Button>
        <Button icon={<FluentIcon name="history" />} onClick={onOpenTimeline}>
          {t('overview.openTimeline')}
        </Button>
        <Button
          icon={<FluentIcon name="save" />}
          onClick={onSaveSnapshot}
          disabled={snapshotLoading}
        >
          {snapshotLoading ? t('overview.snapshotSaving') : t('overview.saveSnapshot')}
        </Button>
      </section>
    </>
  );
}
