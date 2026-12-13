import type { CanonMemoryPolicy, ChapterKind, DistributionMode } from '@closure/shared-contracts';
import { Select } from '../../shared/components/fluent';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export interface ChapterDualTrackOverrideFieldsProps {
  visible: boolean;
  chapterKind: ChapterKind;
  distributionMode: DistributionMode;
  canonMemoryPolicy: CanonMemoryPolicy;
  onChange: (next: {
    chapterKind: ChapterKind;
    distributionMode: DistributionMode;
    canonMemoryPolicy: CanonMemoryPolicy;
  }) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Dual-track hybrid per-chapter distribution & canon-memory override controls (G5). */
export function ChapterDualTrackOverrideFields({
  visible,
  chapterKind,
  distributionMode,
  canonMemoryPolicy,
  onChange,
  t,
}: ChapterDualTrackOverrideFieldsProps) {
  if (!visible) return null;

  const isUnlocked = distributionMode === 'internal_unlocked';
  const effectiveCanonPolicy: CanonMemoryPolicy =
    isUnlocked && canonMemoryPolicy === 'full_canon_merge'
      ? 'facts_only_sanitized'
      : canonMemoryPolicy;

  return (
    <>
      <label className="writing-capsule-field">
        <span>{t('chapterRuleCapsule.fieldDistributionMode')}</span>
        <Select
          size="small"
          aria-label={t('chapterRuleCapsule.fieldDistributionMode')}
          data-testid="chapter-override-distribution-mode"
          value={distributionMode}
          onChange={(e) => {
            const nextDist = e.target.value as DistributionMode;
            const nextCanon: CanonMemoryPolicy =
              nextDist === 'internal_unlocked' && effectiveCanonPolicy === 'full_canon_merge'
                ? 'facts_only_sanitized'
                : effectiveCanonPolicy;
            const nextKind: ChapterKind =
              nextDist === 'internal_unlocked' && chapterKind === 'mainline'
                ? 'interlude_bonus'
                : chapterKind;
            onChange({
              chapterKind: nextKind,
              distributionMode: nextDist,
              canonMemoryPolicy: nextCanon,
            });
          }}
        >
          <option value="public_platform">{t('chapterRuleCapsule.distributionModePublic')}</option>
          <option value="internal_unlocked">
            {t('chapterRuleCapsule.distributionModeUnlocked')}
          </option>
        </Select>
      </label>

      <label className="writing-capsule-field">
        <span>{t('chapterRuleCapsule.fieldCanonMemoryPolicy')}</span>
        <Select
          size="small"
          aria-label={t('chapterRuleCapsule.fieldCanonMemoryPolicy')}
          data-testid="chapter-override-canon-policy"
          value={effectiveCanonPolicy}
          onChange={(e) => {
            const nextCanon = e.target.value as CanonMemoryPolicy;
            onChange({
              chapterKind,
              distributionMode,
              canonMemoryPolicy: nextCanon,
            });
          }}
        >
          {!isUnlocked && (
            <option value="full_canon_merge">{t('chapterRuleCapsule.canonPolicyFullMerge')}</option>
          )}
          <option value="facts_only_sanitized">
            {t('chapterRuleCapsule.canonPolicyFactsSanitized')}
          </option>
          <option value="isolated_if_branch">
            {t('chapterRuleCapsule.canonPolicyIsolatedBranch')}
          </option>
        </Select>
      </label>
    </>
  );
}
