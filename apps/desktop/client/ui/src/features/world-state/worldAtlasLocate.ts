import type { WorldSubjectRow } from '@closure/shared-contracts';
import type { AtlasProjectSnapshot } from '../../shared/api/atlasEcosystem';
import type { WorldMapFocusTarget } from '../../shared/store/panelsSlice';
import { subjectDisplayName } from './worldLabels';

/**
 * Resolve the Atlas map focus target for a given L3 world subject (location, character trail,
 * faction territory, or fallback object binding).
 */
export function resolveWorldSubjectAtlasTarget(params: {
  selectedSubjectId: string | null;
  subjects: readonly WorldSubjectRow[];
  atlasSnapshot: AtlasProjectSnapshot | null;
}): WorldMapFocusTarget | null {
  const { selectedSubjectId, subjects, atlasSnapshot } = params;
  if (selectedSubjectId === null) return null;
  const subject = subjects.find((s) => s.id === selectedSubjectId);
  if (!subject) return null;
  const cardId =
    typeof subject.sourceCardId === 'string' && subject.sourceCardId.length > 0
      ? subject.sourceCardId
      : undefined;
  const displayName = subjectDisplayName(subject).trim().toLowerCase();

  if (subject.type === 'location') {
    const binding = atlasSnapshot?.locationBindings.find(
      (b) =>
        (cardId && b.locationId === cardId) ||
        b.locationId === subject.id ||
        b.objectId === subject.id ||
        b.title.trim().toLowerCase() === displayName,
    );
    if (binding) {
      if (binding.locationId) {
        return {
          kind: 'location-card',
          assetCardId: binding.locationId,
          ...(binding.mapId ? { mapId: binding.mapId } : {}),
        };
      }
      return {
        kind: 'object',
        objectId: binding.objectId,
        ...(binding.mapId ? { mapId: binding.mapId } : {}),
      };
    }
    return cardId ? { kind: 'location-card', assetCardId: cardId } : null;
  }

  if (subject.type === 'character') {
    const placement = atlasSnapshot?.characterPlacements.find(
      (p) =>
        (cardId && p.sourceCardId === cardId) ||
        p.characterId === subject.id ||
        p.name.trim().toLowerCase() === displayName,
    );
    if (placement) {
      const refId = placement.sourceCardId ?? cardId ?? placement.characterId;
      if (refId) return { kind: 'character-trail', assetCardId: refId };
      return {
        kind: 'object',
        objectId: placement.objectId,
        ...(placement.mapId ? { mapId: placement.mapId } : {}),
      };
    }
    return null;
  }

  if (subject.type === 'organization' || subject.type === 'faction') {
    const territory = atlasSnapshot?.territoryOverlays.find(
      (ov) =>
        (cardId && ov.controllingFactionId === cardId) ||
        ov.controllingFactionId === subject.id ||
        (ov.factionName && ov.factionName.trim().toLowerCase() === displayName),
    );
    if (territory) {
      return {
        kind: 'faction-territory',
        assetCardId: cardId ?? territory.controllingFactionId ?? subject.id,
      };
    }
    return null;
  }

  const fallbackBinding = atlasSnapshot?.locationBindings.find(
    (b) => (cardId && b.locationId === cardId) || b.objectId === subject.id,
  );
  return fallbackBinding
    ? {
        kind: 'object',
        objectId: fallbackBinding.objectId,
        ...(fallbackBinding.mapId ? { mapId: fallbackBinding.mapId } : {}),
      }
    : null;
}
