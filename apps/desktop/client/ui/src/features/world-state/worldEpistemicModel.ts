import { useEffect, useRef, useState } from 'react';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicSummaryResult,
  WorldPatch,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from '../../shared/api/callDesktop';
import { getEpistemicSummary } from '../../shared/api/worldState';
import type { BadgeProps } from '../../shared/components/fluent';

export type EpistemicTranslateOr = (
  key: string,
  fallback: string,
  vars?: Record<string, string | number>,
) => string;

export interface EpistemicBadgeInfo {
  acquisitionTier: EpistemicAcquisitionTier;
  isDefaultTier?: boolean;
  conflictRumorCount?: number;
}

export const TIER_ORDER: readonly EpistemicAcquisitionTier[] = [
  'ACTOR',
  'WITNESS',
  'INFERRED',
  'HEARSAY',
  'RUMOR_FALSE',
];

export const TIER_META: Readonly<
  Record<
    EpistemicAcquisitionTier,
    { labelKey: string; fallback: string; color: NonNullable<BadgeProps['color']> }
  >
> = {
  ACTOR: { labelKey: 'worldState.epistemic.tier.actor', fallback: '亲历', color: 'success' },
  WITNESS: {
    labelKey: 'worldState.epistemic.tier.witness',
    fallback: '目击',
    color: 'informative',
  },
  INFERRED: { labelKey: 'worldState.epistemic.tier.inferred', fallback: '推断', color: 'brand' },
  HEARSAY: { labelKey: 'worldState.epistemic.tier.hearsay', fallback: '传闻', color: 'warning' },
  RUMOR_FALSE: {
    labelKey: 'worldState.epistemic.tier.rumorFalse',
    fallback: '失真谣言',
    color: 'danger',
  },
};

export function formatEpistemicTierLabel(
  tier: EpistemicAcquisitionTier,
  tOr: EpistemicTranslateOr,
): string {
  const meta = TIER_META[tier];
  return tOr(meta.labelKey, meta.fallback);
}

const normalizeFactPointer = (raw: string) => raw.trim().replace(/^\/+/, '').toLowerCase();

export function findEpistemicEntryForPatch(
  summary: WorldEpistemicSummaryResult | null,
  patch: WorldPatch,
): EpistemicBadgeInfo | null {
  if (patch.axis !== 'cognitive') return null;
  if (summary && summary.entries.length > 0) {
    const targetNorm = normalizeFactPointer(patch.path);
    const exact = summary.entries.find(
      (entry) =>
        entry.characterId === patch.subjectId &&
        (normalizeFactPointer(entry.factPath) === targetNorm ||
          normalizeFactPointer(entry.factKey) === targetNorm),
    );
    if (exact) {
      return {
        acquisitionTier: exact.acquisitionTier,
        isDefaultTier: exact.isDefaultTier,
        conflictRumorCount: exact.conflictRumorCount,
      };
    }
  }
  const inlineTier = patch.epistemicMeta?.acquisitionTier;
  return inlineTier && Object.hasOwn(TIER_META, inlineTier)
    ? { acquisitionTier: inlineTier }
    : null;
}

export function useWorldEpistemicSummary(params: {
  projectPath: string | null;
  enabled: boolean;
  asOfStoryTime?: number | null;
  characterId?: string | null;
  refreshKey?: number | string | null;
}): { summary: WorldEpistemicSummaryResult | null; loading: boolean } {
  const { projectPath, enabled, asOfStoryTime = null, characterId = null, refreshKey = 0 } = params;
  const [summary, setSummary] = useState<WorldEpistemicSummaryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const reqSeqRef = useRef(0);
  const cachedPathRef = useRef<string | null>(null);

  useEffect(() => {
    if (cachedPathRef.current !== projectPath) {
      cachedPathRef.current = projectPath;
      setSummary(null);
      setLoading(false);
    }
    if (!projectPath || !enabled) return;
    if (typeof window === 'undefined' || !getDesktopNamespace('world')?.getEpistemicSummary) {
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    void getEpistemicSummary({
      projectPath,
      ...(asOfStoryTime !== null ? { asOfStoryTime } : {}),
      ...(characterId ? { characterId } : {}),
    })
      .then((res) => {
        if (seq === reqSeqRef.current) setSummary(res);
      })
      .catch(() => {
        if (seq === reqSeqRef.current) setSummary(null);
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setLoading(false);
      });
  }, [projectPath, enabled, asOfStoryTime, characterId, refreshKey]);

  return { summary, loading };
}
