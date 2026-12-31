import type { ReadContextH, ReadContextPov, ReadContextT } from '@closure/shared-contracts';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type { GraphContextOptions, GraphTranslator } from './uiTypes';

export interface CharacterLabelCandidate {
  readonly id: string;
  readonly name: string;
  readonly subtitle?: string;
}

/**
 * Build author-facing labels for character pickers (Focus dropdown, Pending
 * Admission checkboxes, Add Relationship target selector).
 *
 * - Unique character names render cleanly as the character's name (e.g. `东海帝皇`),
 *   never exposing random internal card IDs (`card-nwyp5e`).
 * - When multiple characters in the same work share the exact same name, disambiguate
 *   by role/faction subtitle first, falling back to a clean `#1` / `#2` ordinal.
 */
export function buildCharacterChoiceLabelMap(
  candidates: readonly CharacterLabelCandidate[],
  t: GraphTranslator,
): Map<string, string> {
  const uniqueById = new Map<string, CharacterLabelCandidate>();
  for (const item of candidates) {
    if (!uniqueById.has(item.id)) uniqueById.set(item.id, item);
  }

  const nameGroups = new Map<string, CharacterLabelCandidate[]>();
  for (const item of uniqueById.values()) {
    const normalizedName = item.name.trim();
    const group = nameGroups.get(normalizedName);
    if (group) group.push(item);
    else nameGroups.set(normalizedName, [item]);
  }

  const labels = new Map<string, string>();
  for (const [normalizedName, group] of nameGroups) {
    if (group.length === 1) {
      const only = group[0];
      labels.set(only.id, normalizedName || only.name);
      continue;
    }

    const subtitleCounts = new Map<string, number>();
    for (const item of group) {
      const sub = item.subtitle?.trim() ?? '';
      if (sub) subtitleCounts.set(sub, (subtitleCounts.get(sub) ?? 0) + 1);
    }

    const seenSubOrdinals = new Map<string, number>();
    let bareOrdinal = 0;
    for (const item of group) {
      const displayName = normalizedName || item.name;
      const sub = item.subtitle?.trim() ?? '';
      let disambiguator: string;
      if (sub && (subtitleCounts.get(sub) ?? 0) === 1) {
        disambiguator = sub;
      } else if (sub) {
        const nextOrd = (seenSubOrdinals.get(sub) ?? 0) + 1;
        seenSubOrdinals.set(sub, nextOrd);
        disambiguator = `${sub} · #${nextOrd}`;
      } else {
        bareOrdinal += 1;
        disambiguator = `#${bareOrdinal}`;
      }
      labels.set(item.id, t('characterChoice', { name: displayName, id: disambiguator }));
    }
  }
  return labels;
}

/**
 * Format an accessible action label for character row buttons (e.g.
 * `打开人物卡：东海帝皇` / `Open character card: Ada`), using clean author-facing
 * display labels from `buildCharacterChoiceLabelMap` so internal node UUIDs or
 * `card-xxxx` IDs never leak into `aria-label`.
 */
export function formatCharacterActionLabel(
  action: string,
  displayLabel: string,
  t: GraphTranslator,
): string {
  const formatted = t('actionForOperation', { action, operation: displayLabel });
  if (formatted && formatted !== 'actionForOperation') {
    return formatted;
  }
  const fallback = t('actionForCharacter', { action, name: displayLabel, id: '' });
  return fallback.replace(/\s*[（(]\s*[)）]\s*$/, '');
}

/** Map native graph bootstrap horizon/time/POV options into localized dropdown labels. */
export function buildQualifiedGraphLabels(
  bootstrap: Extract<CharacterGraphBootstrap, { status: 'available' }>,
  characters: CharacterGraphCharacterChoices,
  t: GraphTranslator,
  hasSelection: boolean,
): GraphContextOptions {
  const byId = new Map(characters.characters.map((i) => [i.card.id, i.card.name]));
  const horizon = (v: ReadContextH) =>
    v.kind === 'chapter-bounded'
      ? t(v.includeTargetPreEdit ? 'hChapterPreEdit' : 'hChapter', { ordinal: v.targetOrdinal })
      : v.kind === 'whole-book-author-plan'
        ? t('hAuthorPlan')
        : t('nativeUnavailableReason', { reason: v.reason });
  const time = (v: ReadContextT) =>
    v.kind === 'ordinal-bound'
      ? t(hasSelection ? 'recordOrderBound' : 'tOrdinal', { point: v.ceiling })
      : v.kind === 'actual-ordinal-bound'
        ? t('tActualOrdinal', { point: v.point })
        : v.reason === 'author-story-time-unspecified'
          ? t('tAuthorStoryTimeUnspecified')
          : t('tUnknown', { reason: v.reason });
  const pov = (v: ReadContextPov) =>
    v.kind === 'character'
      ? t('povCharacter', { name: (v.cardId ? byId.get(v.cardId) : undefined) ?? v.subjectId })
      : v.kind === 'unavailable'
        ? t('nativeUnavailableReason', { reason: v.reason })
        : t(`pov.${v.kind}`);
  return {
    horizons: bootstrap.options.horizons.map((i) => ({ value: i.ref, label: horizon(i.value) })),
    times: bootstrap.options.times.map((i) => ({ value: i.ref, label: time(i.value) })),
    viewpoints: bootstrap.options.viewpoints.map((i) => ({ value: i.ref, label: pov(i.value) })),
  };
}
