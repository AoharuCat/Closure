import type {
  EnhancedRuntimeSourceRating,
  PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import './enhanced.css';

const KNOWN_DOMAINS = new Set([
  'project-document',
  'creative-field',
  'chapter-file',
  'world-projection',
  'material',
  'craft',
  'research-source',
  'world-generation',
  'chapter-summary',
]);

const KNOWN_UNITS = new Set(['characters', 'pages', 'frames', 'milliseconds', 'records']);
const KNOWN_MODALITIES = new Set(['text', 'image', 'audio', 'video']);
const KNOWN_GAPS = new Set([
  'sampled',
  'truncated',
  'unsupported-modality',
  'image-omitted',
  'audio-omitted',
  'video-omitted',
  'context-limit',
  'unreadable-range',
]);

function computeCoveredUnits(ranges: readonly { start: number; end: number }[]): number {
  let sum = 0;
  for (const r of ranges) {
    if (r.end > r.start) sum += r.end - r.start;
  }
  return sum;
}

function formatObservedTime(iso: string, locale: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(parsed);
  } catch {
    return iso;
  }
}

export interface ContentRatingPopoverProps {
  rating?: EnhancedRuntimeSourceRating | null;
  persistedTag?: PersistedContentRatingTag | null;
  sourceDomain?: string;
  isStale?: boolean;
  locale?: string;
}

/**
 * Read-only source content rating inspection surface.
 * Strictly prohibits manual rating overrides or paid re-check triggers.
 */
export function ContentRatingPopover({
  rating,
  persistedTag,
  sourceDomain = 'chapter-file',
  isStale = false,
  locale,
}: ContentRatingPopoverProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale);
  const activeLocale = locale ?? storeLocale;
  const { t } = useI18n(activeLocale);

  if (!rating && persistedTag) {
    const domainLabel = KNOWN_DOMAINS.has(sourceDomain)
      ? t(`enhancedRuntime.rating.domains.${sourceDomain}`)
      : sourceDomain;
    const isManual = persistedTag.origin === 'manual';

    return (
      <div className="content-rating-popover__body" data-testid="content-rating-popover">
        <div className="content-rating-popover__head">
          <h4 className="content-rating-popover__title">
            {t('enhancedRuntime.rating.popoverTitle')}
          </h4>
          <span className="content-rating-popover__readonly">
            {t(
              isManual
                ? 'enhancedRuntime.rating.persistedManualTag'
                : 'enhancedRuntime.rating.persistedAutoTag',
            )}
          </span>
        </div>

        <p className="content-rating-popover__summary">
          {t(
            isManual
              ? 'enhancedRuntime.rating.persistedSummaryManual'
              : 'enhancedRuntime.rating.persistedSummaryAuto',
          )}
        </p>
        {isStale && (
          <p className="content-rating-popover__meta-line">
            {t('enhancedRuntime.rating.persistedStaleHint')}
          </p>
        )}
        <p className="content-rating-popover__meta-line">
          {t('enhancedRuntime.rating.sourceLabel', { domain: domainLabel })}
        </p>

        <div className="content-rating-popover__section">
          <span className="content-rating-popover__section-title">
            {t('enhancedRuntime.rating.axesTitle')}
          </span>
          <dl className="content-rating-popover__axes">
            <dt>{t('enhancedRuntime.rating.sexAxis')}</dt>
            <dd>{t(`enhancedRuntime.rating.sexLevels.${persistedTag.sex}`)}</dd>
            <dt>{t('enhancedRuntime.rating.violenceAxis')}</dt>
            <dd>{t(`enhancedRuntime.rating.violenceLevels.${persistedTag.violence}`)}</dd>
          </dl>
          {persistedTag.r18 && (
            <span className="content-rating-popover__gap-chip">
              {t('enhancedRuntime.rating.persistedR18Tag')}
            </span>
          )}
        </div>

        <div className="content-rating-popover__foot">
          {persistedTag.updatedAt && (
            <span>
              {t('enhancedRuntime.rating.persistedUpdatedAt', {
                time: formatObservedTime(persistedTag.updatedAt, activeLocale),
              })}
            </span>
          )}
          <span>
            {t('enhancedRuntime.rating.rubricDisclaimer', { rubric: persistedTag.rubricVersion })}
          </span>
        </div>
      </div>
    );
  }

  if (!rating) return null;

  const isCurrent = rating.status === 'current' && rating.levels !== undefined;
  const summaryKey = isCurrent
    ? rating.complete
      ? 'enhancedRuntime.rating.statusSummary.currentComplete'
      : 'enhancedRuntime.rating.statusSummary.currentPartial'
    : rating.status === 'unknown'
      ? 'enhancedRuntime.rating.statusSummary.unknown'
      : rating.status === 'stale'
        ? 'enhancedRuntime.rating.statusSummary.stale'
        : 'enhancedRuntime.rating.statusSummary.error';

  const domainLabel = KNOWN_DOMAINS.has(rating.source.domain)
    ? t(`enhancedRuntime.rating.domains.${rating.source.domain}`)
    : rating.source.domain;

  const covered = computeCoveredUnits(rating.coverage.ranges);
  const unitLabel = KNOWN_UNITS.has(rating.coverage.unit)
    ? t(`enhancedRuntime.rating.units.${rating.coverage.unit}`)
    : rating.coverage.unit;

  const coverageText = t(
    rating.coverage.complete
      ? 'enhancedRuntime.rating.coverageComplete'
      : 'enhancedRuntime.rating.coveragePartial',
    {
      covered: covered.toLocaleString(activeLocale),
      total: rating.coverage.totalUnits.toLocaleString(activeLocale),
      unit: unitLabel,
    },
  );

  const modalityLabels = rating.coverage.modalities.map((m) =>
    KNOWN_MODALITIES.has(m) ? t(`enhancedRuntime.rating.modalities.${m}`) : m,
  );

  const gapLabels = Array.from(
    new Set(
      rating.coverage.gaps.map((gap) =>
        KNOWN_GAPS.has(gap)
          ? t(`enhancedRuntime.rating.gapLabels.${gap}`)
          : t('enhancedRuntime.rating.gapLabels.fallback'),
      ),
    ),
  );

  return (
    <div className="content-rating-popover__body" data-testid="content-rating-popover">
      <div className="content-rating-popover__head">
        <h4 className="content-rating-popover__title">
          {t('enhancedRuntime.rating.popoverTitle')}
        </h4>
        <span className="content-rating-popover__readonly">
          {t('enhancedRuntime.rating.readOnlyTag')}
        </span>
      </div>

      <p className="content-rating-popover__summary">{t(summaryKey)}</p>
      <p className="content-rating-popover__meta-line">
        {t('enhancedRuntime.rating.sourceLabel', { domain: domainLabel })}
      </p>

      {isCurrent && rating.levels && (
        <div className="content-rating-popover__section">
          <span className="content-rating-popover__section-title">
            {t('enhancedRuntime.rating.axesTitle')}
          </span>
          <dl className="content-rating-popover__axes">
            <dt>{t('enhancedRuntime.rating.sexAxis')}</dt>
            <dd>{t(`enhancedRuntime.rating.sexLevels.${rating.levels.sex}`)}</dd>
            <dt>{t('enhancedRuntime.rating.violenceAxis')}</dt>
            <dd>{t(`enhancedRuntime.rating.violenceLevels.${rating.levels.violence}`)}</dd>
          </dl>
        </div>
      )}

      <div className="content-rating-popover__section">
        <span className="content-rating-popover__section-title">
          {t('enhancedRuntime.rating.coverageTitle')}
        </span>
        <p className="content-rating-popover__meta-line">{coverageText}</p>
        <p className="content-rating-popover__meta-line">
          {t('enhancedRuntime.rating.modalitiesTitle')}：{modalityLabels.join(' · ')}
        </p>
        {gapLabels.length > 0 && (
          <>
            <span className="content-rating-popover__meta-line">
              {t('enhancedRuntime.rating.gapsTitle')}
            </span>
            <ul className="content-rating-popover__gaps">
              {gapLabels.map((label) => (
                <li key={label} className="content-rating-popover__gap-chip">
                  {label}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <div className="content-rating-popover__foot">
        <span>
          {t('enhancedRuntime.rating.observedAt', {
            time: formatObservedTime(rating.observedAt, activeLocale),
          })}
        </span>
        <span>
          {t('enhancedRuntime.rating.rubricDisclaimer', { rubric: rating.rubricVersion })}
        </span>
      </div>
    </div>
  );
}
