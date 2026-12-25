import type {
  TavernDryRunEntry,
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptOrderGroup,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';
import type { PromptFilterMode } from './TavernPresetToolbar';

export function pickDefaultOrderGroupIndex(groups: readonly TavernPromptOrderGroup[]): number {
  const i1 = groups.findIndex((g) => g.character_id === 100001);
  if (i1 >= 0) return i1;
  const i0 = groups.findIndex((g) => g.character_id === 100000);
  return i0 >= 0 ? i0 : 0;
}

export function buildEffectiveGroups(preset: TavernPresetAsset): TavernPromptOrderGroup[] {
  if (preset.prompt_order.length > 0) return preset.prompt_order;
  return [
    {
      character_id: 100001,
      order: preset.prompts.map((p) => ({
        identifier: p.identifier,
        enabled: p.enabled !== false,
      })),
    },
  ];
}

/**
 * Strictly mirrors SillyTavern `PromptManager.getPromptsForCharacter()`:
 * renders ONLY prompts explicitly mounted inside `activeGroup.order` in exact ST order.
 * Detached prompts are NEVER appended here (use `resolveDetachedPromptEntries` for the bottom pool).
 */
export function resolveOrderedPromptRows(
  preset: TavernPresetAsset | null,
  activeGroup: TavernPromptOrderGroup | null,
): ResolvedPromptRow[] {
  if (!preset || !activeGroup) return [];
  const byId = new Map(preset.prompts.map((entry) => [entry.identifier, entry]));
  const rows: ResolvedPromptRow[] = [];
  for (const orderItem of activeGroup.order) {
    const entry = byId.get(orderItem.identifier);
    if (!entry) continue;
    rows.push({
      identifier: orderItem.identifier,
      enabled: orderItem.enabled,
      orderIndex: rows.length,
      entry,
    });
  }
  return rows;
}

/** Returns prompts absent from `activeGroup.order` for the collapsible detached pool. */
export function resolveDetachedPromptEntries(
  preset: TavernPresetAsset | null,
  activeGroup: TavernPromptOrderGroup | null,
): TavernPresetPromptEntry[] {
  if (!preset || !activeGroup) return [];
  const mounted = new Set(activeGroup.order.map((item) => item.identifier));
  return preset.prompts.filter((entry) => !mounted.has(entry.identifier));
}

export function isPromptIsolatedOrInvalid(
  _row: ResolvedPromptRow,
  annotation?: TavernPromptSmartAnnotation,
  dryRunEntry?: TavernDryRunEntry,
): boolean {
  if (
    dryRunEntry?.status === 'pruned_xml_shell' ||
    dryRunEntry?.status === 'empty_marker' ||
    dryRunEntry?.status === 'detached'
  ) {
    return true;
  }
  if (!annotation) return false;
  if (
    annotation.functionalCategory === 'rp_only' ||
    annotation.functionalCategory === 'xml_shell' ||
    annotation.functionalCategory === 'broken_extension' ||
    annotation.functionalCategory === 'note_comment'
  ) {
    return true;
  }
  return (
    annotation.effectiveness === 'recommend_disable' ||
    annotation.effectiveness === 'inert_extension' ||
    annotation.effectiveness === 'inert_shell' ||
    annotation.effectiveness === 'detached'
  );
}

export function filterPromptRows(
  allRows: readonly ResolvedPromptRow[],
  search: string,
  filterMode: PromptFilterMode,
  annotationById?: ReadonlyMap<string, TavernPromptSmartAnnotation>,
  dryRunById?: ReadonlyMap<string, TavernDryRunEntry>,
): ResolvedPromptRow[] {
  const query = search.trim().toLowerCase();
  return allRows.filter((row) => {
    const ann = annotationById?.get(row.identifier);
    const dry = dryRunById?.get(row.identifier);
    if (filterMode === 'enabled' && !row.enabled) return false;
    if (filterMode === 'marker' && !row.entry.marker) return false;
    if (filterMode === 'effective' && isPromptIsolatedOrInvalid(row, ann, dry)) return false;
    if (filterMode === 'isolated' && !isPromptIsolatedOrInvalid(row, ann, dry)) return false;
    if (!query) return true;
    const reason = ann?.reason ?? '';
    return `${row.entry.name} ${row.identifier} ${row.entry.content ?? ''} ${reason}`
      .toLowerCase()
      .includes(query);
  });
}

export function buildSavedPromptPatch(
  preset: TavernPresetAsset,
  effectiveGroups: readonly TavernPromptOrderGroup[],
  safeGroupIdx: number,
  nextEntry: TavernPresetPromptEntry,
  isNew: boolean,
  originalId: string,
): { prompts: TavernPresetPromptEntry[]; prompt_order: TavernPromptOrderGroup[] } {
  const prompts = isNew
    ? [...preset.prompts, nextEntry]
    : preset.prompts.map((item) => (item.identifier === originalId ? nextEntry : item));
  const prompt_order = effectiveGroups.map((grp, idx) => {
    if (isNew) {
      return idx === safeGroupIdx
        ? { ...grp, order: [...grp.order, { identifier: nextEntry.identifier, enabled: true }] }
        : grp;
    }
    if (originalId === nextEntry.identifier) return grp;
    return {
      ...grp,
      order: grp.order.map((o) =>
        o.identifier === originalId ? { ...o, identifier: nextEntry.identifier } : o,
      ),
    };
  });
  return { prompts, prompt_order };
}

export function createBlankCustomPrompt(): TavernPresetPromptEntry {
  return {
    identifier: `custom_${Date.now()}`,
    name: '',
    role: 'system',
    content: '',
    injection_position: 0,
  };
}

export function buildDeletedPromptPatch(
  preset: TavernPresetAsset,
  effectiveGroups: readonly TavernPromptOrderGroup[],
  identifier: string,
): { prompts: TavernPresetPromptEntry[]; prompt_order: TavernPromptOrderGroup[] } {
  return {
    prompts: preset.prompts.filter((p) => p.identifier !== identifier),
    prompt_order: effectiveGroups.map((grp) => ({
      ...grp,
      order: grp.order.filter((o) => o.identifier !== identifier),
    })),
  };
}

export function buildAttachDetachedPromptPatch(
  effectiveGroups: readonly TavernPromptOrderGroup[],
  safeGroupIdx: number,
  identifier: string,
): TavernPromptOrderGroup[] {
  return effectiveGroups.map((grp, idx) => {
    if (idx !== safeGroupIdx) return grp;
    if (grp.order.some((item) => item.identifier === identifier)) return grp;
    return {
      ...grp,
      order: [...grp.order, { identifier, enabled: false }],
    };
  });
}

export function downloadJsonBlob(exportedJson: string, filename: string): void {
  const blob = new Blob([exportedJson], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
