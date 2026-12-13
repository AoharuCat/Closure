/** The original setting linked_entities lookup, shared by publication and replay. */
export const SETTING_LINK_RECIPE =
  'setting-links:id-name-alias:last-win:first-target:document-completion:v3';

export interface SettingLinkCard {
  id: string;
  name?: string;
  basics?: { aliases?: string[] };
}

export function buildSettingCardLookup(cards: readonly SettingLinkCard[]): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const card of cards) {
    lookup.set(card.id, card.id);
    if (card.name?.trim()) lookup.set(card.name.trim(), card.id);
    for (const alias of card.basics?.aliases ?? []) {
      if (alias.trim()) lookup.set(alias.trim(), card.id);
    }
  }
  return lookup;
}

export function resolveSettingLinkTargets(
  linked: readonly string[] | undefined,
  lookup: ReadonlyMap<string, string>,
  unresolved?: (raw: string) => void,
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of linked ?? []) {
    const target = lookup.get(raw);
    if (!target) unresolved?.(raw);
    else if (!seen.has(target)) {
      seen.add(target);
      resolved.push(target);
    }
  }
  return resolved;
}

export function settingLinkRows(projectId: string, entryId: string, targets: readonly string[]) {
  return targets.map((target) => ({
    relation_id: `setting_link:${entryId}:${target}`,
    project_id: projectId,
    src_entry_id: entryId,
    tgt_entry_id: target,
    relation_type: 'setting_link' as const,
    polarity: null,
    visibility: null,
    strength: null,
    source_refs: null,
    source: 'setting_link' as const,
  }));
}
