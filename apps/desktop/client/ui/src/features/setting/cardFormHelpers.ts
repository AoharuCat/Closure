import type { AnchorSuggestionItem } from './EvolutionStagesSection';
import type { FieldSpecEntry } from './fieldSpec';
import type { EndpointGapReason } from './relationshipProjection';
import type { TimelineEpisodeMeta } from './timeline/buildCardEvolutionTimelineModel';

export const STANDARD_RELATION_TYPES = new Set([
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
]);

export function formatRelationTypeBadge(
  relationType: string,
  originalRelationType: string | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (relationType === 'custom') {
    const label = t('settingPage.relationships.type.custom');
    return originalRelationType ? `${label} · ${originalRelationType}` : `${label} (custom)`;
  }
  return STANDARD_RELATION_TYPES.has(relationType)
    ? `${t(`settingPage.relationships.type.${relationType}`)} (${relationType})`
    : relationType;
}

export function endpointGapLabel(
  reason: EndpointGapReason | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (reason) {
    case 'ambiguous-node':
      return t('settingPage.relationships.endpointGap.ambiguousNode');
    case 'missing-card':
      return t('settingPage.relationships.endpointGap.missingCard');
    case 'ambiguous-card-node':
      return t('settingPage.relationships.endpointGap.ambiguousCardNode');
    case 'missing-node':
    default:
      return t('settingPage.relationships.endpointGap.missingNode');
  }
}

export function conflictReasonLabel(
  reason: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (reason) {
    case 'ambiguous-source-card-node':
      return t('settingPage.relationships.conflictReason.ambiguousSource');
    case 'unresolved-or-ambiguous-target-card':
    case 'unresolved-or-ambiguous-node-endpoint':
      return t('settingPage.relationships.conflictReason.unresolvedTarget');
    case 'legacy-card-relationship-conflict':
      return t('settingPage.relationships.conflictReason.legacyMismatch');
    default:
      return t('settingPage.relationships.conflictReason.other');
  }
}

/** 短身份/感官属性可并排，叙述、标签集合与长文本保留整行；仅影响展示，不改变字段规格。 */
export function isFullWidthField(entry: FieldSpecEntry): boolean {
  if (entry.control === 'textarea' || entry.control === 'string[]' || entry.control === 'kv')
    return true;
  if (entry.control !== 'text') return false;
  const group = entry.path.split('.')[0];
  return !['basics', 'environment', 'appearance', 'sensoryDetails'].includes(group);
}

export function coercePhaseSuggestions(raw: unknown): AnchorSuggestionItem[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  const phases = Array.isArray(obj.phases) ? obj.phases : Array.isArray(obj.acts) ? obj.acts : [];
  return phases.flatMap((p, i) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return [];
    const rec = p as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `phase-${i + 1}`;
    const rawName =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.title === 'string' && rec.title.trim()
          ? rec.title.trim()
          : '';
    return [{ value: id, gloss: rawName ? `${id} · ${rawName}` : id }];
  });
}

/** 角色卡轻量结构字段占位提示键映射。 */
export const CHARACTER_FIELD_PLACEHOLDER_KEYS: Readonly<Record<string, string>> = {
  'personality.socialMask': 'settingLocksTimeline.characterCraft.socialMaskPlaceholder',
  'appearance.ironicProp': 'settingLocksTimeline.characterCraft.ironicPropPlaceholder',
};

/** 性格三层剥洋葱阅读序（表层钩子 → 中层社交假面 → 底层内核）轻量视觉提示。 */
export const CHARACTER_ONION_LAYER_META: Readonly<
  Record<string, { tierClass: string; hintKey: string; layerKey: 'outer' | 'mask' | 'core' }>
> = {
  'personality.surface': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--outer',
    hintKey: 'settingLocksTimeline.characterCraft.onionOuterHint',
    layerKey: 'outer',
  },
  'personality.socialMask': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--mask',
    hintKey: 'settingLocksTimeline.characterCraft.onionMaskHint',
    layerKey: 'mask',
  },
  'personality.innerTruth': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--core',
    hintKey: 'settingLocksTimeline.characterCraft.onionCoreHint',
    layerKey: 'core',
  },
};

export function coerceEpisodeMetaAndSuggestions(raw: unknown): {
  episodes: TimelineEpisodeMeta[];
  suggestions: Array<{ value: string; gloss: string }>;
} {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)
      ? (raw as { episodes: unknown[] }).episodes
      : [];
  const episodes: TimelineEpisodeMeta[] = [];
  const suggestions: Array<{ value: string; gloss: string }> = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : '';
    if (!id) continue;
    const index = typeof rec.index === 'number' && Number.isFinite(rec.index) ? rec.index : i + 1;
    const title =
      typeof rec.title === 'string' && rec.title.trim().length > 0 ? rec.title.trim() : undefined;
    episodes.push({ id, index, ...(title ? { title } : {}) });
    suggestions.push({
      value: id,
      gloss: title ? `${id} · ${title}` : id,
    });
  }
  return { episodes, suggestions };
}
