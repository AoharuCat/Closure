import { z } from 'zod';
import {
  resolveCardAtChapter,
  visualPosterExportSpecSchema,
  type AssetCard,
  type CardEvolutionStage,
  type CharacterMasqueradeItem,
  type VisualPosterExportSpec,
} from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphDiagnostic,
  GraphNode,
  GraphNodeAvatar,
} from '@closure/shared-contracts/contracts/character-graph';
import { mediaUseSchema } from '@closure/shared-contracts/contracts/image-studio';
import {
  getVisualAsset,
  listAllVisualAssetUses,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { readImageAssetFile } from '../fs/imageAssetSource';
import { readManagedStudioImage } from '@closure/media-research/imageStudio/imageStudioFiles';
import { loadStudioState, StudioError, type StudioStorePorts } from '@closure/media-research/imageStudio/store';

export type CharacterGraphAvatarCard = Pick<AssetCard, 'id' | 'type'> & {
  name?: string;
  evolutionStages?: readonly CardEvolutionStage[];
  masqueradeIdentities?: readonly CharacterMasqueradeItem[];
};

export interface PolymorphicVisualAvatarBinding {
  targetKind:
    | 'character-avatar'
    | 'character-portrait'
    | 'character-stage-portrait'
    | 'character-disguise-portrait';
  subjectId: string;
  slot: string;
  stageId?: string | null;
  personaId?: string | null;
  assetId: string;
  version: number;
  useRevision: number;
  relativePath: string;
  sha256: string;
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
}

export interface CharacterGraphAvatarTemporalContext {
  /** Story ordinal / chapter index for `history` & `belief` as-of evaluation. */
  storyOrdinal?: number;
  chapterId?: string;
  episodeId?: string;
  orderedEpisodeIds?: readonly string[];
  chapterOrdinalById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  /** Observing character card ID for `belief` POV blind-spot checks. */
  povCharacterId?: string | null;
  /** Optional explicit polymorphic bindings (e.g. from unified visual registry or tests). */
  visualUses?: readonly PolymorphicVisualAvatarBinding[];
  /** When false, skips disk FD verification for injected test bindings. Defaults to true when projectPath file exists. */
  verifyFilesOnDisk?: boolean;
}

/** Main supplies these from the already-open actual Graph context, never IPC. */
export interface CharacterGraphAvatarSource {
  context: GraphContext;
  projectPath: string;
  workId: string;
  cards: readonly CharacterGraphAvatarCard[];
  temporal?: CharacterGraphAvatarTemporalContext;
}

export type CharacterGraphAvatarStudio = Pick<
  StudioStorePorts,
  'novelId' | 'registryId' | 'assertCurrent' | 'readState' | 'decodeImage'
>;

export interface PolymorphicAvatarResolution {
  nodeId: string;
  assetCardId: string;
  mode: GraphContext['mode'];
  sourceKind:
    | 'authored'
    | 'history_stage'
    | 'belief_disguise'
    | 'belief_revealed_true'
    | 'suppressed_spoiler'
    | 'text_only';
  stageId?: string;
  personaId?: string;
  maskedForPov: boolean;
  avatar?: GraphNodeAvatar;
}

export interface CharacterGraphAvatarResult {
  nodes: readonly GraphNode[];
  diagnostics: readonly GraphDiagnostic[];
  resolutions?: readonly PolymorphicAvatarResolution[];
  /** Call after the producer's final await, beside its existing source guards. */
  assertCurrent(): void;
}

export interface CharacterGraphPosterAvatarEntry {
  nodeId: string;
  assetCardId: string;
  label: string;
  sourceKind: PolymorphicAvatarResolution['sourceKind'];
  stageId?: string;
  personaId?: string;
  maskedForPov: boolean;
  avatar: GraphNodeAvatar | null;
}

export interface CharacterGraphPosterMetadata {
  posterKind: 'character_graph';
  projectId: string;
  bookTitle: string;
  mode: GraphContext['mode'];
  storyTimeRef: string;
  povRef: string;
  povCharacterId: string | null;
  spec: VisualPosterExportSpec;
  avatarEntries: readonly CharacterGraphPosterAvatarEntry[];
  maskedCount: number;
  suppressedSpoilerCount: number;
  generatedAt: string;
}

const id = z.string().min(1).max(200);
const useSchema = z.object({
  target: mediaUseSchema,
  assetId: id,
  revision: z.number().int().positive(),
});
const mediaSchema = z.object({
  assetId: id,
  version: z.number().int().positive(),
  novelId: id,
  registryId: id,
  relativePath: z.string().max(200),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  stage: z.enum(['received', 'imported', 'indexed', 'bound', 'notified']),
  error: z.string().nullable(),
});

function lookupOrdinal(
  marker: string | undefined,
  temporal?: CharacterGraphAvatarTemporalContext,
): number | undefined {
  if (!marker || !temporal) return undefined;
  const trimmed = marker.trim();
  if (!trimmed) return undefined;
  const mapOrRec = temporal.chapterOrdinalById;
  if (mapOrRec instanceof Map) {
    const v = mapOrRec.get(trimmed);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  } else if (mapOrRec && Object.prototype.hasOwnProperty.call(mapOrRec, trimmed)) {
    const v = (mapOrRec as Readonly<Record<string, number>>)[trimmed];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  if (temporal.orderedEpisodeIds) {
    const idx = temporal.orderedEpisodeIds.indexOf(trimmed);
    if (idx >= 0) return idx;
  }
  return undefined;
}

function resolveCurrentStoryOrdinal(
  temporal?: CharacterGraphAvatarTemporalContext,
): number | undefined {
  if (!temporal) return undefined;
  if (typeof temporal.storyOrdinal === 'number' && Number.isFinite(temporal.storyOrdinal)) {
    return temporal.storyOrdinal;
  }
  const byChapter = lookupOrdinal(temporal.chapterId, temporal);
  if (byChapter !== undefined) return byChapter;
  return lookupOrdinal(temporal.episodeId, temporal);
}

/**
 * Selects the latest non-future, public evolution stage active as-of the current story point.
 * Enforces anti-spoiler invariant: never returns `author_only` or future stages.
 */
function resolveActiveStageForHistory(
  card: CharacterGraphAvatarCard,
  temporal?: CharacterGraphAvatarTemporalContext,
): CardEvolutionStage | null {
  const stages = Array.isArray(card.evolutionStages) ? card.evolutionStages : [];
  if (stages.length === 0) return null;

  const targetOrdinal = resolveCurrentStoryOrdinal(temporal);

  // Use shared-contracts pure resolver when we have a full AssetCard shape and temporal anchor
  if (temporal && (targetOrdinal !== undefined || temporal.chapterId || temporal.episodeId)) {
    try {
      const syntheticCard = {
        id: card.id,
        type: 'character' as const,
        name: card.name ?? card.id,
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active' as const,
        evolutionStages: [...stages],
      } as AssetCard;
      const resolved = resolveCardAtChapter(syntheticCard, {
        targetOrdinal,
        targetChapterId: temporal.chapterId,
        targetEpisodeId: temporal.episodeId,
        orderedEpisodeIds: temporal.orderedEpisodeIds,
        chapterOrdinalById: temporal.chapterOrdinalById,
        pov: 'reader',
      });
      if (resolved.activeStages.length > 0) {
        return resolved.activeStages[resolved.activeStages.length - 1] ?? null;
      }
    } catch {
      // Fall through to deterministic stage anchor matching below
    }
  }

  let matched: CardEvolutionStage | null = null;
  for (const stage of stages) {
    if (stage.visibility === 'author_only') continue;
    const fromMarker = stage.effectiveFromChapterId ?? stage.phaseOrEpisodeAnchor?.fromEpisodeId;
    const toMarker = stage.effectiveToChapterId ?? stage.phaseOrEpisodeAnchor?.toEpisodeId;

    if (
      temporal?.chapterId &&
      stage.effectiveFromChapterId &&
      stage.effectiveFromChapterId === temporal.chapterId
    ) {
      matched = stage;
      continue;
    }

    const fromOrd = lookupOrdinal(fromMarker, temporal);
    const toOrd = lookupOrdinal(toMarker, temporal);

    if (targetOrdinal !== undefined) {
      if (fromOrd !== undefined && fromOrd > targetOrdinal) {
        // Strictly reject future stage (anti-spoiler)
        continue;
      }
      if (toOrd !== undefined && toOrd < targetOrdinal) {
        continue;
      }
      if (fromOrd !== undefined && fromOrd <= targetOrdinal) {
        matched = stage;
      } else if (stage.status === 'active' && fromOrd === undefined) {
        matched = stage;
      }
    } else if (stage.status === 'active') {
      matched = stage;
    }
  }
  return matched;
}

/**
 * Evaluates whether the observing character (`povCharacterId`) is in a blind spot
 * for a character's `masqueradeIdentities` at the current story point.
 * Returns the active masquerade that hides the true identity, or `null` if the observer knows the truth.
 */
function resolveBlindSpotMasquerade(
  card: CharacterGraphAvatarCard,
  temporal?: CharacterGraphAvatarTemporalContext,
): CharacterMasqueradeItem | null {
  const masks = Array.isArray(card.masqueradeIdentities) ? card.masqueradeIdentities : [];
  if (masks.length === 0) return null;

  const povCharacterId = temporal?.povCharacterId ?? null;
  if (povCharacterId && povCharacterId === card.id) {
    // Character always knows their own true identity
    return null;
  }

  const targetOrdinal = resolveCurrentStoryOrdinal(temporal);
  const activeHiddenMasks: CharacterMasqueradeItem[] = [];

  for (const mask of masks) {
    if (mask.status === 'feigned_death_retired') continue;
    if (mask.status === 'revealed') continue;

    // Check if the reveal episode has already passed as-of current story point
    if (mask.plannedRevealEpisodeRef && targetOrdinal !== undefined) {
      const revealOrd = lookupOrdinal(mask.plannedRevealEpisodeRef, temporal);
      if (revealOrd !== undefined && revealOrd <= targetOrdinal) {
        continue;
      }
    }

    // Check if this POV observer explicitly knows the truth behind this mask
    const knownBy = Array.isArray(mask.knownByCharacterIds) ? mask.knownByCharacterIds : [];
    if (povCharacterId && knownBy.includes(povCharacterId)) {
      continue;
    }

    activeHiddenMasks.push(mask);
  }

  if (activeHiddenMasks.length === 0) return null;

  // Prefer surface_mundane / mid_alias tightly_hidden mask as the public face shown to uninformed POVs
  const priorityOrder = (m: CharacterMasqueradeItem): number => {
    const statusScore = m.status === 'tightly_hidden' ? 0 : 10;
    const layerScore = m.layer === 'surface_mundane' ? 0 : m.layer === 'mid_alias' ? 1 : 2;
    return statusScore + layerScore;
  };
  activeHiddenMasks.sort((a, b) => priorityOrder(a) - priorityOrder(b));
  return activeHiddenMasks[0] ?? null;
}

function loadPolymorphicRegistryBindings(projectId: string): PolymorphicVisualAvatarBinding[] {
  try {
    const uses = listAllVisualAssetUses(projectId);
    if (uses.length === 0) return [];
    const bindings: PolymorphicVisualAvatarBinding[] = [];
    for (const u of uses) {
      if (
        u.targetKind !== 'character-avatar' &&
        u.targetKind !== 'character-portrait' &&
        u.targetKind !== 'character-stage-portrait' &&
        u.targetKind !== 'character-disguise-portrait'
      ) {
        continue;
      }
      const asset = getVisualAsset(projectId, u.assetId);
      if (!asset || asset.deletedAt) continue;
      bindings.push({
        targetKind: u.targetKind,
        subjectId: u.subjectId,
        slot: u.slot,
        stageId: u.stageId,
        personaId: u.personaId,
        assetId: asset.assetId,
        version: 1,
        useRevision: u.revision,
        relativePath: asset.relativePath,
        sha256: asset.sha256,
        mimeType: asset.mimeType,
      });
    }
    return bindings;
  } catch {
    return [];
  }
}

/**
 * Read-only qualified avatar resolver for CharacterGraph across all three modes:
 * - `authored`: current author-assigned avatar from Studio (existing strict FD/hash checks).
 * - `history`: as-of-T evolutionary stage portrait matching (`evolutionStages` -> `character-stage-portrait`),
 *   strictly preventing future stages or `author_only` stages from leaking.
 * - `belief`: observer POV blind-spot resolution (`masqueradeIdentities` -> `character-disguise-portrait`),
 *   strictly suppressing true-form avatars whenever the POV does not know the hidden identity.
 *
 * When `mode !== 'authored'` and no polymorphic stage/masquerade metadata or temporal bindings exist,
 * performs zero current Studio reads (preserving legacy isolation invariants).
 */
export function readCharacterGraphAvatars(
  current: CharacterGraphAvatarSource,
  nodes: readonly GraphNode[],
  studio: CharacterGraphAvatarStudio,
  work: { readonly signal: AbortSignal; read<T>(operation: () => T): T },
): CharacterGraphAvatarResult {
  const textNodes = nodes.map((node) => {
    const value = { ...node };
    delete value.avatar;
    return value;
  });
  const diagnostics: GraphDiagnostic[] = [];
  const result: CharacterGraphAvatarResult = {
    nodes: textNodes,
    diagnostics,
    assertCurrent() {
      work.signal.throwIfAborted();
    },
  };

  if (current.context.mode !== 'authored') {
    const cardById = new Map(
      current.cards.filter((c) => c.type === 'character').map((c) => [c.id, c]),
    );
    const eligible = textNodes.filter(
      (node) =>
        node.type === 'character' && node.status === 'available' && cardById.has(node.assetCardId),
    );
    if (!eligible.length) return result;

    const hasCardPolymorphicMeta = eligible.some((node) => {
      const card = cardById.get(node.assetCardId);
      return Boolean(
        (card?.evolutionStages && card.evolutionStages.length > 0) ||
          (card?.masqueradeIdentities && card.masqueradeIdentities.length > 0),
      );
    });
    const injectedBindings = current.temporal?.visualUses ?? [];
    const registryBindings =
      injectedBindings.length > 0
        ? []
        : hasCardPolymorphicMeta || current.temporal !== undefined
          ? loadPolymorphicRegistryBindings(current.context.projectId)
          : [];
    const hasPolymorphicBindings = injectedBindings.length > 0 || registryBindings.length > 0;

    // Zero current Studio/media/decoder reads when neither temporal context nor polymorphic metadata exists.
    if (!current.temporal && !hasCardPolymorphicMeta && !hasPolymorphicBindings) {
      return result;
    }

    work.signal.throwIfAborted();
    const allBindings: PolymorphicVisualAvatarBinding[] =
      injectedBindings.length > 0 ? [...injectedBindings] : [...registryBindings];

    const resolutions: PolymorphicAvatarResolution[] = [];
    const verifyDisk = current.temporal?.verifyFilesOnDisk === true;

    const toVerifiedAvatar = (
      nodeId: string,
      binding: PolymorphicVisualAvatarBinding | undefined,
    ): GraphNodeAvatar | undefined => {
      if (!binding) return undefined;
      if (verifyDisk) {
        try {
          const read = work.read(() =>
            readImageAssetFile(current.projectPath, binding.relativePath),
          );
          if (read.identity.sha256 !== binding.sha256) {
            diagnostics.push({
              code: 'avatar-media-changed',
              message: 'avatar-media-changed',
              nodeId,
            });
            return undefined;
          }
        } catch (err) {
          const code = err instanceof Error && 'code' in err ? String(err.code) : 'identity';
          diagnostics.push({
            code: 'avatar-media-unavailable',
            message: `avatar-media-unavailable:${code}`,
            nodeId,
          });
          return undefined;
        }
      }
      return {
        assetId: binding.assetId,
        version: binding.version,
        useRevision: binding.useRevision,
        relativePath: binding.relativePath,
        sha256: binding.sha256,
      };
    };

    for (const node of eligible) {
      const card = cardById.get(node.assetCardId)!;
      const cardBindings = allBindings.filter((b) => b.subjectId === card.id);

      if (current.context.mode === 'belief') {
        const blindSpotMask = resolveBlindSpotMasquerade(card, current.temporal);
        if (blindSpotMask) {
          const disguiseBinding = cardBindings.find(
            (b) =>
              b.targetKind === 'character-disguise-portrait' &&
              (b.personaId === blindSpotMask.personaId || b.slot === blindSpotMask.personaId),
          );
          const disguiseAvatar = toVerifiedAvatar(node.id, disguiseBinding);
          if (disguiseAvatar) {
            node.avatar = disguiseAvatar;
            resolutions.push({
              nodeId: node.id,
              assetCardId: card.id,
              mode: 'belief',
              sourceKind: 'belief_disguise',
              personaId: blindSpotMask.personaId,
              maskedForPov: true,
              avatar: disguiseAvatar,
            });
          } else {
            // ANTI-SPOILER: Never reveal true face when POV is in a blind spot without a disguise portrait!
            diagnostics.push({
              code: 'avatar-masquerade-true-form-suppressed',
              message: 'avatar-masquerade-true-form-suppressed',
              nodeId: node.id,
            });
            resolutions.push({
              nodeId: node.id,
              assetCardId: card.id,
              mode: 'belief',
              sourceKind: 'suppressed_spoiler',
              personaId: blindSpotMask.personaId,
              maskedForPov: true,
            });
          }
          continue;
        }

        // POV knows true identity (or character has no active hidden masquerade)
        const activeStage = resolveActiveStageForHistory(card, current.temporal);
        const stageBinding = activeStage
          ? cardBindings.find(
              (b) =>
                b.targetKind === 'character-stage-portrait' &&
                (b.stageId === activeStage.stageId || b.slot === activeStage.stageId),
            )
          : undefined;
        const trueBinding =
          stageBinding ??
          cardBindings.find((b) => b.targetKind === 'character-avatar') ??
          cardBindings.find((b) => b.targetKind === 'character-portrait');
        const trueAvatar = toVerifiedAvatar(node.id, trueBinding);
        if (trueAvatar) {
          node.avatar = trueAvatar;
          resolutions.push({
            nodeId: node.id,
            assetCardId: card.id,
            mode: 'belief',
            sourceKind: 'belief_revealed_true',
            ...(activeStage && stageBinding ? { stageId: activeStage.stageId } : {}),
            maskedForPov: false,
            avatar: trueAvatar,
          });
        } else {
          resolutions.push({
            nodeId: node.id,
            assetCardId: card.id,
            mode: 'belief',
            sourceKind: 'text_only',
            maskedForPov: false,
          });
        }
        continue;
      }

      // mode === 'history': resolve evolutionary stage portrait as-of current story time
      const activeStage = resolveActiveStageForHistory(card, current.temporal);
      const stageBinding = activeStage
        ? cardBindings.find(
            (b) =>
              b.targetKind === 'character-stage-portrait' &&
              (b.stageId === activeStage.stageId || b.slot === activeStage.stageId),
          )
        : undefined;
      const chosenBinding =
        stageBinding ??
        cardBindings.find((b) => b.targetKind === 'character-avatar') ??
        cardBindings.find((b) => b.targetKind === 'character-portrait');
      const chosenAvatar = toVerifiedAvatar(node.id, chosenBinding);
      if (chosenAvatar) {
        node.avatar = chosenAvatar;
        resolutions.push({
          nodeId: node.id,
          assetCardId: card.id,
          mode: 'history',
          sourceKind: 'history_stage',
          ...(activeStage ? { stageId: activeStage.stageId } : {}),
          maskedForPov: false,
          avatar: chosenAvatar,
        });
      } else {
        resolutions.push({
          nodeId: node.id,
          assetCardId: card.id,
          mode: 'history',
          sourceKind: 'text_only',
          ...(activeStage ? { stageId: activeStage.stageId } : {}),
          maskedForPov: false,
        });
      }
    }

    result.resolutions = resolutions;
    result.assertCurrent();
    return result;
  }

  // ── Authored mode (strict current Studio use consumption & FD/hash qualification) ──
  work.signal.throwIfAborted();
  studio.assertCurrent();
  if (studio.novelId !== current.workId || studio.registryId !== current.context.projectId) {
    throw new StudioError('conflict', 'graph avatar work identity differs');
  }
  const characters = new Set(
    current.cards.filter((card) => card.type === 'character').map((card) => card.id),
  );
  const eligible = textNodes.filter(
    (node) =>
      node.type === 'character' && node.status === 'available' && characters.has(node.assetCardId),
  );
  if (!eligible.length) return result;
  let loaded: ReturnType<typeof loadStudioState>;
  try {
    loaded = work.read(() => loadStudioState(studio));
  } catch (error) {
    studio.assertCurrent();
    work.signal.throwIfAborted();
    if (
      !(error instanceof SyntaxError) &&
      !(error instanceof StudioError && ['invalid_input', 'conflict'].includes(error.code))
    ) {
      throw error;
    }
    diagnostics.push({ code: 'avatar-state-unavailable', message: 'avatar-state-unavailable' });
    return result;
  }
  result.assertCurrent = () => {
    work.signal.throwIfAborted();
    studio.assertCurrent();
    if (work.read(() => studio.readState()) !== loaded.raw) {
      throw new StudioError('conflict', 'graph avatar use source changed');
    }
  };
  const uses = z.array(useSchema).safeParse(loaded.state.uses);
  const media = z.array(mediaSchema).safeParse(loaded.state.media);
  if (!uses.success || !media.success) {
    diagnostics.push({ code: 'avatar-state-unavailable', message: 'avatar-state-unavailable' });
    result.assertCurrent();
    return result;
  }
  let cachedRegistryBindings: PolymorphicVisualAvatarBinding[] | null = null;
  const getRegistryBindings = (): PolymorphicVisualAvatarBinding[] => {
    if (cachedRegistryBindings === null) {
      cachedRegistryBindings = loadPolymorphicRegistryBindings(current.context.projectId);
    }
    return cachedRegistryBindings;
  };
  for (const node of eligible) {
    const selected = uses.data.filter(
      (use) =>
        use.target.kind === 'character-avatar' &&
        use.target.slot === 'avatar' &&
        use.target.subjectId === node.assetCardId,
    );
    if (!selected.length) {
      const registryForCard = getRegistryBindings().filter((b) => b.subjectId === node.assetCardId);
      const fallbackBinding =
        registryForCard.find((b) => b.targetKind === 'character-avatar') ??
        registryForCard.find((b) => b.targetKind === 'character-portrait');
      if (!fallbackBinding) continue;
      try {
        studio.assertCurrent();
        const read = work.read(() =>
          readImageAssetFile(current.projectPath, fallbackBinding.relativePath),
        );
        if (read.identity.sha256 !== fallbackBinding.sha256) {
          diagnostics.push({
            code: 'avatar-media-changed',
            message: 'avatar-media-changed',
            nodeId: node.id,
          });
          continue;
        }
      } catch (error) {
        studio.assertCurrent();
        work.signal.throwIfAborted();
        const code = error instanceof Error && 'code' in error ? String(error.code) : '';
        if (
          !(error instanceof Error && error.message.startsWith('image-asset/')) &&
          !['ENOENT', 'EACCES', 'EPERM'].includes(code)
        ) {
          throw error;
        }
        diagnostics.push({
          code: 'avatar-media-unavailable',
          message: `avatar-media-unavailable:${code || 'identity'}`,
          nodeId: node.id,
        });
        continue;
      }
      node.avatar = {
        assetId: fallbackBinding.assetId,
        version: fallbackBinding.version,
        useRevision: fallbackBinding.useRevision,
        relativePath: fallbackBinding.relativePath,
        sha256: fallbackBinding.sha256,
      };
      continue;
    }
    const candidates = media.data.filter((asset) => asset.assetId === selected[0]!.assetId);
    const asset = candidates.length === 1 ? candidates[0] : undefined;
    const extension =
      asset && { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[asset.mimeType];
    if (
      selected.length !== 1 ||
      !asset ||
      asset.novelId !== current.workId ||
      asset.registryId !== current.context.projectId ||
      asset.error !== null ||
      !['indexed', 'bound', 'notified'].includes(asset.stage) ||
      asset.relativePath !== `assets/images/studio-${asset.sha256}.${extension}`
    ) {
      diagnostics.push({
        code: 'avatar-use-unavailable',
        message: 'avatar-use-unavailable',
        nodeId: node.id,
      });
      continue;
    }
    try {
      studio.assertCurrent();
      work.read(() =>
        readManagedStudioImage(
          current.projectPath,
          {
            ...studio,
            readState: () => work.read(() => studio.readState()),
            decodeImage: (bytes) => studio.decodeImage(bytes),
          },
          { assetId: asset.assetId, version: asset.version, contentHash: asset.sha256 },
        ),
      );
      const read = work.read(() => readImageAssetFile(current.projectPath, asset.relativePath));
      if (read.identity.sha256 !== asset.sha256) {
        diagnostics.push({
          code: 'avatar-media-changed',
          message: 'avatar-media-changed',
          nodeId: node.id,
        });
        continue;
      }
    } catch (error) {
      studio.assertCurrent();
      work.signal.throwIfAborted();
      if (
        error instanceof StudioError &&
        ['invalid_input', 'not_found', 'conflict'].includes(error.code)
      ) {
        const code =
          error.code === 'conflict' ? 'avatar-media-changed' : 'avatar-media-unavailable';
        diagnostics.push({ code, message: `${code}:${error.code}`, nodeId: node.id });
        continue;
      }
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (
        !(error instanceof Error && error.message.startsWith('image-asset/')) &&
        !['ENOENT', 'EACCES', 'EPERM'].includes(code)
      ) {
        throw error;
      }
      diagnostics.push({
        code: 'avatar-media-unavailable',
        message: `avatar-media-unavailable:${code || 'identity'}`,
        nodeId: node.id,
      });
      continue;
    }
    const avatar: GraphNodeAvatar = {
      assetId: asset.assetId,
      version: asset.version,
      useRevision: selected[0]!.revision,
      relativePath: asset.relativePath,
      sha256: asset.sha256,
    };
    node.avatar = avatar;
  }
  result.assertCurrent();
  return result;
}

/**
 * Builds structured poster export metadata for CharacterGraph poster exports,
 * preserving polymorphic `history`/`belief` avatar resolutions and anti-spoiler masking.
 */
export function buildCharacterGraphPosterMetadata(input: {
  projectId: string;
  bookTitle: string;
  context: GraphContext;
  nodes: readonly GraphNode[];
  resolutions?: readonly PolymorphicAvatarResolution[];
  povCharacterId?: string | null;
  spec?: Partial<VisualPosterExportSpec>;
}): CharacterGraphPosterMetadata {
  const spec = visualPosterExportSpecSchema.parse({
    posterKind: 'character_graph',
    format: input.spec?.format ?? 'png',
    width: input.spec?.width ?? 2048,
    height: input.spec?.height ?? 1440,
    includeAvatars: input.spec?.includeAvatars ?? true,
    includeFactionEmblems: input.spec?.includeFactionEmblems ?? true,
    includeDualTrackLegend: input.spec?.includeDualTrackLegend ?? false,
    metadataPolicy: input.spec?.metadataPolicy ?? 'wipe_all_for_public_release',
    publicOnlyRedaction: input.spec?.publicOnlyRedaction ?? true,
  });

  const resolutionByNodeId = new Map((input.resolutions ?? []).map((r) => [r.nodeId, r]));

  let maskedCount = 0;
  let suppressedSpoilerCount = 0;
  const avatarEntries: CharacterGraphPosterAvatarEntry[] = [];

  for (const node of input.nodes) {
    const res = resolutionByNodeId.get(node.id);
    const sourceKind: PolymorphicAvatarResolution['sourceKind'] =
      res?.sourceKind ?? (node.avatar ? 'authored' : 'text_only');
    const maskedForPov = res?.maskedForPov ?? false;
    if (maskedForPov) maskedCount += 1;
    if (sourceKind === 'suppressed_spoiler') suppressedSpoilerCount += 1;

    avatarEntries.push({
      nodeId: node.id,
      assetCardId: node.assetCardId,
      label: node.label,
      sourceKind,
      ...(res?.stageId ? { stageId: res.stageId } : {}),
      ...(res?.personaId ? { personaId: res.personaId } : {}),
      maskedForPov,
      avatar: spec.includeAvatars ? (node.avatar ?? null) : null,
    });
  }

  return {
    posterKind: 'character_graph',
    projectId: input.projectId,
    bookTitle: input.bookTitle,
    mode: input.context.mode,
    storyTimeRef: input.context.storyTimeRef,
    povRef: input.context.povRef,
    povCharacterId: input.povCharacterId ?? null,
    spec,
    avatarEntries,
    maskedCount,
    suppressedSpoilerCount,
    generatedAt: new Date().toISOString(),
  };
}
