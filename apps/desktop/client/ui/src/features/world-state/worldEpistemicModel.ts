import { useEffect, useRef, useState } from 'react';
import type {
  EpistemicAcquisitionTier,
  WorldEpistemicSummaryResult,
  WorldPatch,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from '../../shared/api/callDesktop';
import { getEpistemicSummary } from '../../shared/api/worldState';
import { registerProjectReset } from '../../shared/store/resetRegistry';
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

const toSafeFactTitleKey = (raw: string) => normalizeFactPointer(raw).replace(/[./]+/g, '_');

const TECH_SLUG_RE = /^[a-z0-9_./-]+$/i;

function shortenTitle(text: string, maxLen = 20): string {
  const clean = text.trim().replace(/[。；，,.;]+$/, '');
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/**
 * Convert an internal epistemic factKey/factPath into a human-readable short title
 * without leaking raw dot-separated identifiers like `rumor.belltower_13th_chime`.
 */
export function resolveEpistemicFactTitle(
  factPath: string,
  factKey: string | undefined,
  summary: WorldEpistemicSummaryResult | null,
  tOr: EpistemicTranslateOr,
): string {
  const normPath = normalizeFactPointer(factPath || '');
  const normKey = normalizeFactPointer(factKey || '');

  // 1. Prefer explicit localized i18n title via dot-free safe leaf key (works across all 10 locales)
  const safeKey = toSafeFactTitleKey(factKey || '');
  if (safeKey) {
    const i18nKeyHit = tOr(`worldSandbox.epistemic.factTitles.${safeKey}`, '');
    if (i18nKeyHit) return i18nKeyHit;
  }
  const safePath = toSafeFactTitleKey(factPath || '');
  if (safePath && safePath !== safeKey) {
    const i18nPathHit = tOr(`worldSandbox.epistemic.factTitles.${safePath}`, '');
    if (i18nPathHit) return i18nPathHit;
  }

  // 2. If already human-readable prose (not a pure ASCII slug), keep concise
  const rawCandidate = (factPath || factKey || '').trim().replace(/^\/+/, '');
  if (rawCandidate && !TECH_SLUG_RE.test(rawCandidate)) return shortenTitle(rawCandidate);

  // 3. Derive concise human-readable title from matching conflict / outdated / entry summary (any language)
  if (summary) {
    const conflict = summary.conflictRumors.find(
      (r) =>
        normalizeFactPointer(r.factPath) === normPath ||
        normalizeFactPointer(r.factPath) === normKey,
    );
    if (conflict?.knownTruthSummary.trim()) {
      return shortenTitle(conflict.knownTruthSummary);
    }
    const outdated = summary.outdatedNpcAwareness.find(
      (o) =>
        normalizeFactPointer(o.predicate) === normKey ||
        normalizeFactPointer(o.predicate) === normPath,
    );
    if (outdated?.predicate.trim() && !TECH_SLUG_RE.test(outdated.predicate.trim())) {
      return shortenTitle(outdated.predicate);
    }
    const entry = summary.entries.find(
      (e) =>
        normalizeFactPointer(e.factPath) === normPath ||
        normalizeFactPointer(e.factKey) === normKey,
    );
    if (entry?.valuePreview.trim()) return shortenTitle(entry.valuePreview);
  }

  // 4. Clean raw identifier into readable spaced words (never raw dot-slug)
  const lastSeg = rawCandidate.split(/[./]/).filter(Boolean).pop() ?? rawCandidate;
  return lastSeg.replace(/[_-]+/g, ' ');
}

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

type CachedEpistemicEntry = {
  summary: WorldEpistemicSummaryResult;
  refreshKey: number | string | null;
  bridgeFn: unknown;
};
const epistemicSummaryCache = new Map<string, CachedEpistemicEntry>();
registerProjectReset(() => epistemicSummaryCache.clear());

export function useWorldEpistemicSummary(params: {
  projectPath: string | null;
  enabled: boolean;
  asOfStoryTime?: number | null;
  characterId?: string | null;
  refreshKey?: number | string | null;
}): {
  summary: WorldEpistemicSummaryResult | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const {
    projectPath,
    enabled,
    asOfStoryTime = null,
    characterId = null,
    refreshKey = null,
  } = params;
  const baseKey = `${projectPath ?? ''}|${asOfStoryTime ?? ''}|${characterId ?? ''}`;
  const getCurrentBridge = () =>
    typeof window !== 'undefined' ? getDesktopNamespace('world')?.getEpistemicSummary : undefined;
  const [summary, setSummary] = useState<WorldEpistemicSummaryResult | null>(() => {
    const bridgeFn = getCurrentBridge();
    const hit = projectPath && bridgeFn ? epistemicSummaryCache.get(baseKey) : undefined;
    return hit && hit.bridgeFn === bridgeFn ? hit.summary : null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const reqSeqRef = useRef(0);
  const cachedKeyRef = useRef<string | null>(null);
  const lastFetchRef = useRef<{
    baseKey: string;
    refreshKey: number | string | null;
    retryNonce: number;
    bridgeFn: unknown;
  } | null>(null);

  useEffect(() => {
    const bridgeFn = getCurrentBridge();
    if (cachedKeyRef.current !== baseKey) {
      cachedKeyRef.current = baseKey;
      const hit = projectPath && bridgeFn ? epistemicSummaryCache.get(baseKey) : undefined;
      setSummary(hit && hit.bridgeFn === bridgeFn ? hit.summary : null);
      setLoading(false);
      setError(null);
      lastFetchRef.current =
        hit && hit.bridgeFn === bridgeFn
          ? { baseKey, refreshKey: hit.refreshKey, retryNonce, bridgeFn }
          : null;
    }
    if (!projectPath || !enabled || !bridgeFn) return;
    const prev = lastFetchRef.current;
    if (
      prev &&
      prev.baseKey === baseKey &&
      prev.bridgeFn === bridgeFn &&
      prev.retryNonce === retryNonce
    ) {
      // Initial overview resolution transitions refreshKey null -> N: do NOT double-fire.
      if (prev.refreshKey === null && refreshKey !== null) {
        lastFetchRef.current = { baseKey, refreshKey, retryNonce, bridgeFn };
        const cached = epistemicSummaryCache.get(baseKey);
        if (cached && cached.bridgeFn === bridgeFn) cached.refreshKey = refreshKey;
        return;
      }
      if (prev.refreshKey === refreshKey) return;
    }
    lastFetchRef.current = { baseKey, refreshKey, retryNonce, bridgeFn };
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    void getEpistemicSummary({
      projectPath,
      ...(asOfStoryTime !== null ? { asOfStoryTime } : {}),
      ...(characterId ? { characterId } : {}),
    })
      .then((res) => {
        if (seq !== reqSeqRef.current) return;
        epistemicSummaryCache.set(baseKey, {
          summary: res,
          refreshKey: lastFetchRef.current?.refreshKey ?? refreshKey,
          bridgeFn,
        });
        setSummary(res);
      })
      .catch((err) => {
        if (seq === reqSeqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setLoading(false);
      });
  }, [baseKey, projectPath, enabled, asOfStoryTime, characterId, refreshKey, retryNonce]);

  return { summary, loading, error, retry: () => setRetryNonce((n) => n + 1) };
}
