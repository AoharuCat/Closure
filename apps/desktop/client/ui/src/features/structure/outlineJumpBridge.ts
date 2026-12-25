import type { EpisodeOutline, ResolvedStoryUnit } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useOutlineViewStore } from '../../shared/store/outlineViewStore';
import type { StructureChapterFocusTarget } from '../../shared/store/structureStore';

export type StructureOutlineJumpTarget =
  | { section: 'storyUnit'; phaseId?: string; unitId: string }
  | { section: 'episode'; phaseId?: string; episodeId?: string; episodeIndex: number };

/**
 * Jump from the Structure page back to the Outline page using the shared
 * Wave 8A cross-slice contract (`outlineViewSlice.setOutlineJumpTarget` +
 * `panelsSlice.setActivePage('outline')`).
 */
export function jumpToOutlineFromStructure(target: StructureOutlineJumpTarget): void {
  const state = useAppStore.getState();
  if (typeof useOutlineViewStore.getState().setOutlineJumpTarget === 'function') {
    useOutlineViewStore.getState().setOutlineJumpTarget(target);
  }
  state.setActivePage('outline');
}

export function resolveOutlineJumpFromFocus(
  focus: StructureChapterFocusTarget,
  episodes: readonly EpisodeOutline[],
  units: readonly ResolvedStoryUnit[],
): StructureOutlineJumpTarget {
  if (focus.unitId) {
    const unit = units.find((u) => u.id === focus.unitId);
    return {
      section: 'storyUnit',
      phaseId: focus.phaseId ?? unit?.phase_ref,
      unitId: focus.unitId,
    };
  }
  const ep =
    (focus.episodeId ? episodes.find((e) => e.id === focus.episodeId) : undefined) ??
    episodes.find((e) => e.index === focus.chapterFrom);
  return {
    section: 'episode',
    phaseId: focus.phaseId ?? ep?.phase_ref,
    episodeId: focus.episodeId ?? ep?.id,
    episodeIndex: ep?.index ?? focus.chapterFrom,
  };
}
