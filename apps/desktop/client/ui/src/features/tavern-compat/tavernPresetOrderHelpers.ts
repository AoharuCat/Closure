import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptOrderGroup,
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

export function resolveOrderedPromptRows(
  preset: TavernPresetAsset | null,
  activeGroup: TavernPromptOrderGroup | null,
): ResolvedPromptRow[] {
  if (!preset || !activeGroup) return [];
  const byId = new Map(preset.prompts.map((entry) => [entry.identifier, entry]));
  const rows: ResolvedPromptRow[] = [];
  const seen = new Set<string>();
  for (const orderItem of activeGroup.order) {
    const entry = byId.get(orderItem.identifier);
    if (!entry) continue;
    seen.add(orderItem.identifier);
    rows.push({
      identifier: orderItem.identifier,
      enabled: orderItem.enabled,
      orderIndex: rows.length,
      entry,
    });
  }
  for (const entry of preset.prompts) {
    if (seen.has(entry.identifier)) continue;
    rows.push({
      identifier: entry.identifier,
      enabled: entry.enabled !== false,
      orderIndex: rows.length,
      entry,
    });
  }
  return rows;
}

export function filterPromptRows(
  allRows: readonly ResolvedPromptRow[],
  search: string,
  filterMode: PromptFilterMode,
): ResolvedPromptRow[] {
  const query = search.trim().toLowerCase();
  return allRows.filter((row) => {
    if (filterMode === 'enabled' && !row.enabled) return false;
    if (filterMode === 'marker' && !row.entry.marker) return false;
    if (filterMode === 'in_chat' && row.entry.injection_position !== 1) return false;
    if (!query) return true;
    return `${row.entry.name} ${row.identifier} ${row.entry.content ?? ''}`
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

export function downloadJsonBlob(exportedJson: string, filename: string): void {
  const blob = new Blob([exportedJson], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
