import { useState } from 'react';
import type {
  EnhancedRuntimeRatingsResult,
  EnhancedRuntimeSourceRating,
  PersistedContentRatingTag,
} from '@closure/shared-contracts';
import {
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  type FluentIconName,
} from '../fluent';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import { ContentRatingPopover } from './ContentRatingPopover';
import './enhanced.css';

export type ContentRatingBadgeDensity = 'header' | 'row';

export interface ContentRatingBadgeProps {
  rating?: EnhancedRuntimeSourceRating | null;
  persistedTag?: PersistedContentRatingTag | null;
  sourceDomain?: string;
  isStale?: boolean;
  density?: ContentRatingBadgeDensity;
  locale?: string;
  className?: string;
}

type BadgeVisualState = {
  toneClass: string;
  icon: FluentIconName;
  label: string;
  stateKey: 'current-complete' | 'current-partial' | 'unknown' | 'stale' | 'error' | 'persisted';
};

/**
 * Lookup helper strictly scoped to source observations (`targetKind === 'source'`).
 * Never reads candidateSummaries, never extrapolates across chapters, and returns null when absent.
 */
export function findChapterSourceRating(
  ratings: EnhancedRuntimeRatingsResult | undefined,
  chapterId: string | null | undefined,
): EnhancedRuntimeSourceRating | null {
  if (!ratings || ratings.status !== 'available' || !chapterId) return null;
  const match = ratings.sources.find(
    (obs) =>
      obs.targetKind === 'source' &&
      obs.source.domain === 'chapter-file' &&
      obs.source.sourceId === chapterId,
  );
  return match ?? null;
}

function resolveBadgeState(
  rating: EnhancedRuntimeSourceRating,
  t: (key: string, vars?: Record<string, string | number>) => string,
): BadgeVisualState {
  if (rating.status === 'current' && rating.levels) {
    const { sex, violence } = rating.levels;
    if (!rating.complete) {
      return {
        toneClass: 'content-rating-badge--partial',
        icon: 'warning',
        label: t('enhancedRuntime.rating.badges.currentPartial', { sex, violence }),
        stateKey: 'current-partial',
      };
    }
    const isZero = sex === 'S0' && violence === 'V0';
    const isHigh = sex === 'S3' || sex === 'S4' || violence === 'V3';
    return {
      toneClass: isZero
        ? 'content-rating-badge--neutral'
        : isHigh
          ? 'content-rating-badge--elevated'
          : 'content-rating-badge--tinted',
      icon: 'shield',
      label: t('enhancedRuntime.rating.badges.currentComplete', { sex, violence }),
      stateKey: 'current-complete',
    };
  }

  if (rating.status === 'unknown') {
    return {
      toneClass: 'content-rating-badge--unknown',
      icon: 'info',
      label: t('enhancedRuntime.rating.badges.unknown'),
      stateKey: 'unknown',
    };
  }

  if (rating.status === 'stale') {
    return {
      toneClass: 'content-rating-badge--stale',
      icon: 'history',
      label: t('enhancedRuntime.rating.badges.stale'),
      stateKey: 'stale',
    };
  }

  return {
    toneClass: 'content-rating-badge--error',
    icon: 'warning',
    label: t('enhancedRuntime.rating.badges.error'),
    stateKey: 'error',
  };
}

function resolvePersistedBadgeState(
  tag: PersistedContentRatingTag,
  isStale: boolean,
  t: (key: string, vars?: Record<string, string | number>) => string,
): BadgeVisualState {
  const { sex, violence } = tag;
  const isZero = sex === 'S0' && violence === 'V0' && !tag.r18;
  const isHigh = tag.r18 || sex === 'S3' || sex === 'S4' || violence === 'V3';
  return {
    toneClass: isStale
      ? 'content-rating-badge--stale'
      : isZero
        ? 'content-rating-badge--neutral'
        : isHigh
          ? 'content-rating-badge--elevated'
          : 'content-rating-badge--tinted',
    icon: isStale ? 'history' : 'shield',
    label: t('enhancedRuntime.rating.badges.currentComplete', { sex, violence }),
    stateKey: isStale ? 'stale' : 'persisted',
  };
}

/**
 * Controlled read-only pill for automatic or persisted source content ratings.
 * Returns null when both runtime and persisted rating data are absent, preventing fake S0/Unrated labels.
 */
export function ContentRatingBadge({
  rating,
  persistedTag,
  sourceDomain = 'chapter-file',
  isStale = false,
  density = 'header',
  locale,
  className,
}: ContentRatingBadgeProps) {
  const storeLocale = useAppStore((s) => s.resolvedLocale);
  const activeLocale = locale ?? storeLocale;
  const { t } = useI18n(activeLocale);
  const [open, setOpen] = useState(false);

  const hasLiveRating = Boolean(rating && rating.targetKind === 'source');
  if (!hasLiveRating && !persistedTag) return null;

  if (hasLiveRating && rating) {
    if (density === 'row') {
      if (rating.status === 'unknown') return null;
      if (
        rating.status === 'current' &&
        rating.complete &&
        rating.levels?.sex === 'S0' &&
        rating.levels?.violence === 'V0'
      ) {
        return null;
      }
    }
  } else if (persistedTag && density === 'row') {
    if (
      !isStale &&
      persistedTag.sex === 'S0' &&
      persistedTag.violence === 'V0' &&
      !persistedTag.r18
    ) {
      return null;
    }
  }

  const visual =
    hasLiveRating && rating
      ? resolveBadgeState(rating, t)
      : resolvePersistedBadgeState(persistedTag!, isStale, t);
  const classes = ['content-rating-badge', visual.toneClass, className].filter(Boolean).join(' ');

  return (
    <Popover
      open={open}
      positioning={{ position: 'below', align: 'start', offset: { mainAxis: 6 } }}
      onOpenChange={(_, data) => setOpen(data.open)}
    >
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className={classes}
          data-testid="content-rating-badge"
          data-rating-state={visual.stateKey}
          data-rating-origin={hasLiveRating ? 'runtime' : (persistedTag?.origin ?? 'persisted')}
          aria-label={t('enhancedRuntime.rating.ariaLabel', { label: visual.label })}
        >
          <FluentIcon name={visual.icon} />
          <span>{visual.label}</span>
        </button>
      </PopoverTrigger>
      <PopoverSurface className="content-rating-popover">
        <ContentRatingPopover
          rating={hasLiveRating ? rating : null}
          persistedTag={!hasLiveRating ? persistedTag : null}
          sourceDomain={sourceDomain}
          isStale={isStale}
          locale={activeLocale}
        />
      </PopoverSurface>
    </Popover>
  );
}
