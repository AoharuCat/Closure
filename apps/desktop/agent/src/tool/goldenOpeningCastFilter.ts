import {
  resolveGenrePlotRulerPreset,
  type EpisodeOutlineForCompleteness,
  type GoldenOpeningCharacterCardInput,
  type PlotRulerProfile,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';

const CHARACTER_NAMESPACE_RE = /^(?:character|char|asset|npc):(.+)$/i;

const NON_CHARACTER_REF_RE =
  /^(?:loc|location|place|map|region|area|site|zone|city|town|village|building|room|school|academy|prop|item|artifact|weapon|gear|relic|tool|object|faction|org|organization|guild|sect|clan|group|team|club|squad|army|nation|empire|country|state|council|force|world|rule|system|lore|magic|power|skill|ability|tech|concept|event|history|culture|setting|term|glossary|clue|evidence|secret|creature|monster|species|race|beast|scene|sc|ep|episode|ch|chapter|vol|volume|unit|phase|arc|promise|foreshadow|beat|line)(?:[:_-]|$)/i;

const EXPLICIT_CHARACTER_PREFIX_RE =
  /^(?:char|character|c|npc|role|hero|protagonist|mc|lead)(?:[:_-])/i;

type StoryUnitLike = {
  id: string;
  functional_cast?: ReadonlyArray<
    | string
    | {
        characterId?: string;
        name?: string;
        functionalRole?: string;
      }
  >;
};

export interface NormalizedGoldenOpeningCastInput {
  episodes?: readonly EpisodeOutlineForCompleteness[];
  sceneGraph?: SceneGraph;
  storyUnits?: readonly StoryUnitLike[];
  assetCards?: readonly GoldenOpeningCharacterCardInput[];
  explicitCharacterIds?: readonly string[];
}

function cleanStr(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stripCharacterNamespace(ref: string): string {
  const match = CHARACTER_NAMESPACE_RE.exec(ref);
  return match?.[1]?.trim() ? match[1].trim() : ref;
}

function collectSceneLocationIds(sceneGraph?: SceneGraph): Set<string> {
  const locs = new Set<string>();
  for (const node of sceneGraph?.nodes ?? []) {
    if (!node || typeof node !== 'object') continue;
    const rawLocs = [
      ...(Array.isArray(node.location_refs) ? node.location_refs : []),
      ...((node as { locationRefs?: unknown[] }).locationRefs ?? []),
    ];
    for (const loc of rawLocs) {
      const clean = cleanStr(loc);
      if (clean) {
        locs.add(clean);
        locs.add(stripCharacterNamespace(clean));
      }
    }
  }
  return locs;
}

/**
 * Normalize and filter opening-cast inputs before calling `auditGoldenOpeningNamedCast`.
 *
 * Fixes false-positive `golden_opening_cast_overload` inflation caused by:
 * 1. Missing `assetCards` catalog allowing non-character `scene.assetRefs` (locations, props,
 *    factions, world rules, or `location_refs` duplicates) to be counted as named characters.
 * 2. Namespace-prefixed IDs (`character:c1` / `char:c1`) or `{ characterId, name }` pairs across
 *    `story_units.functional_cast`, `episode.character_progressions`, and `scene.assetRefs`
 *    double-counting the same character.
 */
export function normalizeGoldenOpeningCastInput(
  input: NormalizedGoldenOpeningCastInput,
): NormalizedGoldenOpeningCastInput {
  const hasAssetCards = Array.isArray(input.assetCards) && input.assetCards.length > 0;
  const knownLocationIds = collectSceneLocationIds(input.sceneGraph);
  const canonicalByKey = new Map<string, string>();
  const nonCharacterKeys = new Set<string>();

  const registerAlias = (key: string | undefined, canonicalId: string) => {
    const clean = cleanStr(key);
    if (!clean) return;
    if (!canonicalByKey.has(clean)) canonicalByKey.set(clean, canonicalId);
    const stripped = stripCharacterNamespace(clean);
    if (!canonicalByKey.has(stripped)) canonicalByKey.set(stripped, canonicalId);
  };

  for (const card of input.assetCards ?? []) {
    const id = cleanStr(card?.id);
    if (!id) continue;
    if (card.type !== undefined && card.type !== 'character') {
      nonCharacterKeys.add(id);
      nonCharacterKeys.add(stripCharacterNamespace(id));
      const name = cleanStr(card.name);
      if (name) nonCharacterKeys.add(name);
      for (const alias of card.basics?.aliases ?? []) {
        const cleanAlias = cleanStr(alias);
        if (cleanAlias) nonCharacterKeys.add(cleanAlias);
      }
      continue;
    }
    registerAlias(id, id);
    registerAlias(card.name, id);
    for (const alias of card.basics?.aliases ?? []) {
      registerAlias(alias, id);
    }
  }

  for (const unit of input.storyUnits ?? []) {
    if (!unit || !Array.isArray(unit.functional_cast)) continue;
    for (const member of unit.functional_cast) {
      if (!member || typeof member !== 'object') continue;
      const cid = cleanStr(member.characterId);
      const name = cleanStr(member.name);
      if (!cid && !name) continue;
      const existing =
        (cid
          ? (canonicalByKey.get(cid) ?? canonicalByKey.get(stripCharacterNamespace(cid)))
          : undefined) ?? (name ? canonicalByKey.get(name) : undefined);
      const canonical = existing ?? (cid ? stripCharacterNamespace(cid) : name!);
      registerAlias(cid, canonical);
      registerAlias(name, canonical);
    }
  }

  const isNonCharacter = (raw: string): boolean => {
    const stripped = stripCharacterNamespace(raw);
    return (
      nonCharacterKeys.has(raw) ||
      nonCharacterKeys.has(stripped) ||
      knownLocationIds.has(raw) ||
      knownLocationIds.has(stripped)
    );
  };

  const resolveRef = (raw: string): string => {
    const stripped = stripCharacterNamespace(raw);
    return canonicalByKey.get(raw) ?? canonicalByKey.get(stripped) ?? stripped;
  };

  const explicitKnownCharacters = new Set<string>();
  const registerExplicitChar = (raw: unknown) => {
    const clean = cleanStr(raw);
    if (!clean || isNonCharacter(clean)) return;
    explicitKnownCharacters.add(resolveRef(clean));
  };

  for (const ep of input.episodes ?? []) {
    for (const prog of ep.character_progressions ?? []) {
      registerExplicitChar(prog?.characterId);
    }
  }
  for (const unit of input.storyUnits ?? []) {
    for (const member of unit?.functional_cast ?? []) {
      if (typeof member === 'string') registerExplicitChar(member);
      else if (member && typeof member === 'object') {
        registerExplicitChar(member.characterId ?? member.name);
      }
    }
  }
  for (const node of input.sceneGraph?.nodes ?? []) {
    if (node && typeof node === 'object') {
      registerExplicitChar((node as { pov?: unknown }).pov);
    }
  }
  for (const id of input.explicitCharacterIds ?? []) {
    registerExplicitChar(id);
  }

  const hasExplicitCharPrefixInScenes = (input.sceneGraph?.nodes ?? []).some((node) =>
    (node?.assetRefs ?? []).some((ref) => {
      const clean = cleanStr(ref);
      return clean !== undefined && EXPLICIT_CHARACTER_PREFIX_RE.test(clean);
    }),
  );
  const hasStrongCharacterSignal =
    explicitKnownCharacters.size > 0 || hasExplicitCharPrefixInScenes;

  const episodes = input.episodes?.map((ep) => {
    if (!Array.isArray(ep.character_progressions)) return ep;
    const nextProgs = ep.character_progressions
      .map((prog) => {
        const clean = cleanStr(prog?.characterId);
        if (!clean || isNonCharacter(clean)) return null;
        return { ...prog, characterId: resolveRef(clean) };
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);
    return { ...ep, character_progressions: nextProgs };
  });

  const storyUnits = input.storyUnits?.map((unit) => {
    if (!unit || !Array.isArray(unit.functional_cast)) return unit;
    const nextCast = unit.functional_cast
      .map((member) => {
        if (typeof member === 'string') {
          const clean = cleanStr(member);
          if (!clean || isNonCharacter(clean)) return null;
          return resolveRef(clean);
        }
        if (member && typeof member === 'object') {
          const key = cleanStr(member.characterId) ?? cleanStr(member.name);
          if (!key || isNonCharacter(key)) return null;
          return { ...member, characterId: resolveRef(key) };
        }
        return null;
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    return { ...unit, functional_cast: nextCast };
  });

  const sceneGraph: SceneGraph | undefined = input.sceneGraph
    ? {
        ...input.sceneGraph,
        nodes: input.sceneGraph.nodes.map((node): SceneNode => {
          if (!node || typeof node !== 'object') return node;
          const nextRefs: string[] = [];
          const seenRefs = new Set<string>();
          for (const rawRef of node.assetRefs ?? []) {
            const clean = cleanStr(rawRef);
            if (!clean || isNonCharacter(clean)) continue;
            const stripped = stripCharacterNamespace(clean);
            const resolved = resolveRef(clean);
            if (!hasAssetCards) {
              if (!explicitKnownCharacters.has(resolved)) {
                if (NON_CHARACTER_REF_RE.test(clean) || NON_CHARACTER_REF_RE.test(stripped)) {
                  continue;
                }
                if (!EXPLICIT_CHARACTER_PREFIX_RE.test(clean) && hasStrongCharacterSignal) {
                  continue;
                }
              }
            }
            if (!seenRefs.has(resolved)) {
              seenRefs.add(resolved);
              nextRefs.push(resolved);
            }
          }
          const rawPov = cleanStr((node as { pov?: unknown }).pov);
          const nextPov = rawPov && !isNonCharacter(rawPov) ? resolveRef(rawPov) : undefined;
          return {
            ...node,
            ...(Array.isArray(node.assetRefs) ? { assetRefs: nextRefs } : {}),
            ...('pov' in node ? { pov: nextPov } : {}),
          } as SceneNode;
        }),
      }
    : undefined;

  const explicitCharacterIds = input.explicitCharacterIds
    ?.map((id) => {
      const clean = cleanStr(id);
      return clean && !isNonCharacter(clean) ? resolveRef(clean) : null;
    })
    .filter((id): id is string => id !== null);

  return {
    ...(episodes ? { episodes } : {}),
    ...(sceneGraph ? { sceneGraph } : {}),
    ...(storyUnits ? { storyUnits } : {}),
    ...(input.assetCards ? { assetCards: input.assetCards } : {}),
    ...(explicitCharacterIds ? { explicitCharacterIds } : {}),
  };
}

export function resolveGoldenOpeningBudgetLimit(
  input: {
    maxNamedCharacters?: number;
    creativeBrief?: {
      plot_ruler_profile?: PlotRulerProfile | null;
      genre_tags?: readonly string[];
      genre?: string;
    } | null;
  },
  defaultBudget: number,
): number {
  if (
    typeof input.maxNamedCharacters === 'number' &&
    Number.isFinite(input.maxNamedCharacters) &&
    input.maxNamedCharacters >= 1
  ) {
    return Math.floor(input.maxNamedCharacters);
  }
  const profileLimit = input.creativeBrief?.plot_ruler_profile?.goldenOpeningMaxNamedChars;
  if (typeof profileLimit === 'number' && Number.isFinite(profileLimit) && profileLimit >= 1) {
    return Math.floor(profileLimit);
  }
  if (input.creativeBrief) {
    const keys = [
      ...(Array.isArray(input.creativeBrief.genre_tags) ? input.creativeBrief.genre_tags : []),
      ...(typeof input.creativeBrief.genre === 'string' && input.creativeBrief.genre.trim()
        ? [input.creativeBrief.genre.trim()]
        : []),
    ];
    const presetLimit =
      keys.length > 0 ? resolveGenrePlotRulerPreset(keys)?.goldenOpeningMaxNamedChars : undefined;
    if (typeof presetLimit === 'number' && Number.isFinite(presetLimit) && presetLimit >= 1) {
      return Math.floor(presetLimit);
    }
  }
  return defaultBudget;
}
