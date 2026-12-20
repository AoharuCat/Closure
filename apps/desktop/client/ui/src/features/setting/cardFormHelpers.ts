import type { AnchorSuggestionItem } from './EvolutionStagesSection';
import type { FieldSpecEntry } from './fieldSpec';
import type { EndpointGapReason } from './relationshipProjection';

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
