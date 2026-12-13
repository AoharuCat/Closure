import { useState } from 'react';
import type {
  CardEvolutionStage,
  CharacterAssetCard,
  CharacterMasqueradeItem,
  VisualAssetRecord,
} from '@closure/shared-contracts';
import { FluentIcon } from '../../shared/components/fluent';
import type { GraphContext, GraphNode } from './domain/types';
import { studioMediaUrl } from '../editor/visualAssets/studio/studioMediaUrl';

export interface PolymorphicAvatarCardLike {
  id: string;
  type?: string;
  evolutionStages?: readonly CardEvolutionStage[];
  masqueradeIdentities?: readonly CharacterMasqueradeItem[];
}

export interface PolymorphicAvatarResolveInput {
  projectPath: string | undefined;
  mode: GraphContext['mode'];
  node: GraphNode;
  card?: PolymorphicAvatarCardLike;
  visualAssets?: readonly VisualAssetRecord[];
  storyOrdinal?: number;
  asOfEpisodeId?: string;
  orderedEpisodeIds?: readonly string[];
  povCharacterId?: string | null;
}

export interface ResolvedPolymorphicGraphAvatar {
  url: string | undefined;
  sourceKind:
    | 'authored'
    | 'history_stage'
    | 'belief_disguise'
    | 'belief_revealed_true'
    | 'suppressed_spoiler'
    | 'text_only';
  stageId?: string;
  personaId?: string;
  assetId?: string;
  relativePath?: string;
  sha256?: string;
  maskedForPov: boolean;
  maskLabel?: string;
}

function norm(value: string | undefined | null): string {
  return (value ?? '').trim().toLowerCase();
}

export function isPublicSafeAvatarAsset(asset: VisualAssetRecord): boolean {
  if (asset.deletedAt) return false;
  if (asset.blurOverride === 'force_blur') return false;
  if (asset.rail === 'adult_only') return false;
  return true;
}

function avatarCandidatePriority(asset: VisualAssetRecord): number {
  const hay = `${asset.assetId} ${asset.relativePath}`.toLowerCase();
  if (hay.includes('avatar')) return 4;
  if (hay.includes('portrait')) return 3;
  if (hay.includes('sheet') || hay.includes('turnaround') || hay.includes('identity')) return 2;
  if (hay.includes('blurred') || hay.includes('study') || hay.includes('draft')) return 0;
  return 1;
}

function pickBestAvatarAsset(candidates: readonly VisualAssetRecord[]): VisualAssetRecord | null {
  if (candidates.length === 0) return null;
  let best = candidates[0]!;
  let bestScore = avatarCandidatePriority(best);
  for (let i = 1; i < candidates.length; i++) {
    const item = candidates[i]!;
    const score = avatarCandidatePriority(item);
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

function findMatchingAsset(
  assets: readonly VisualAssetRecord[] | undefined,
  cardId: string,
  subToken?: string,
  excludeDisguise = false,
): VisualAssetRecord | null {
  if (!assets || assets.length === 0) return null;
  const normCard = norm(cardId);
  const normSub = norm(subToken);
  const active = assets.filter(isPublicSafeAvatarAsset);
  if (normSub) {
    const exactBoth = active.filter((a) => {
      const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
      return hay.includes(normCard) && hay.includes(normSub);
    });
    if (exactBoth.length > 0) return pickBestAvatarAsset(exactBoth);
    const bySub = active.filter((a) => {
      const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
      return hay.includes(normSub);
    });
    if (bySub.length > 0) return pickBestAvatarAsset(bySub);
    return null;
  }
  const byCard = active.filter((a) => {
    const hay = `${a.assetId} ${a.relativePath}`.toLowerCase();
    if (!hay.includes(normCard)) return false;
    if (
      excludeDisguise &&
      (hay.includes('disguise') || hay.includes('persona') || hay.includes('mask'))
    ) {
      return false;
    }
    return true;
  });
  return pickBestAvatarAsset(byCard);
}

function resolveEpisodeIndex(
  episodeId: string | undefined,
  orderedEpisodeIds: readonly string[] | undefined,
): number | undefined {
  if (!episodeId || !orderedEpisodeIds || orderedEpisodeIds.length === 0) return undefined;
  const idx = orderedEpisodeIds.indexOf(episodeId);
  return idx >= 0 ? idx : undefined;
}

function selectActivePublicStage(
  stages: readonly CardEvolutionStage[] | undefined,
  options: {
    asOfEpisodeId?: string;
    storyOrdinal?: number;
    orderedEpisodeIds?: readonly string[];
  },
): CardEvolutionStage | null {
  if (!stages || stages.length === 0) return null;
  const targetOrd =
    options.storyOrdinal ?? resolveEpisodeIndex(options.asOfEpisodeId, options.orderedEpisodeIds);

  let chosen: CardEvolutionStage | null = null;
  for (const stage of stages) {
    if (stage.visibility === 'author_only') continue;
    const fromEp = stage.phaseOrEpisodeAnchor?.fromEpisodeId ?? stage.effectiveFromChapterId;
    const toEp = stage.phaseOrEpisodeAnchor?.toEpisodeId ?? stage.effectiveToChapterId;

    if (options.asOfEpisodeId && fromEp && fromEp === options.asOfEpisodeId) {
      chosen = stage;
      continue;
    }

    const fromOrd = resolveEpisodeIndex(fromEp, options.orderedEpisodeIds);
    const toOrd = resolveEpisodeIndex(toEp, options.orderedEpisodeIds);

    if (targetOrd !== undefined) {
      // Anti-spoiler: strictly exclude future evolution stages.
      if (fromOrd !== undefined && fromOrd > targetOrd) continue;
      if (toOrd !== undefined && toOrd < targetOrd) continue;
      if (fromOrd !== undefined && fromOrd <= targetOrd) {
        chosen = stage;
      } else if (stage.status === 'active' && fromOrd === undefined) {
        chosen = stage;
      }
    } else if (stage.status === 'active') {
      chosen = stage;
    }
  }
  return chosen;
}

function findUnexposedMasqueradeForPov(
  card: PolymorphicAvatarCardLike | undefined,
  povCharacterId: string | null | undefined,
  options: {
    asOfEpisodeId?: string;
    storyOrdinal?: number;
    orderedEpisodeIds?: readonly string[];
  },
): CharacterMasqueradeItem | null {
  const items = card?.masqueradeIdentities;
  if (!card || !Array.isArray(items) || items.length === 0) return null;
  if (povCharacterId && povCharacterId === card.id) return null;

  const targetOrd =
    options.storyOrdinal ?? resolveEpisodeIndex(options.asOfEpisodeId, options.orderedEpisodeIds);

  for (const masq of items) {
    if (masq.status === 'feigned_death_retired') continue;
    if (masq.status === 'revealed') {
      const revealOrd = resolveEpisodeIndex(
        masq.plannedRevealEpisodeRef,
        options.orderedEpisodeIds,
      );
      if (targetOrd === undefined || revealOrd === undefined || targetOrd >= revealOrd) {
        continue;
      }
    }
    const knownBy = Array.isArray(masq.knownByCharacterIds) ? masq.knownByCharacterIds : [];
    if (povCharacterId && knownBy.includes(povCharacterId)) {
      continue;
    }
    return masq;
  }
  return null;
}

/**
 * Legacy 3-argument authored avatar URL helper.
 * Preserved unchanged for strict unqualified-avatar rejection in `history`/`belief` modes.
 */
export function graphAvatarUrl(
  projectPath: string | undefined,
  mode: GraphContext['mode'],
  node: GraphNode,
): string | undefined {
  if (
    !projectPath ||
    mode !== 'authored' ||
    node.type !== 'character' ||
    node.status !== 'available' ||
    !node.avatar
  ) {
    return;
  }
  return studioMediaUrl(projectPath, node.avatar.relativePath);
}

/**
 * Wave 9B polymorphic character-graph avatar resolver (`authored` / `history` / `belief`).
 * Enforces anti-spoiler invariants:
 * - `history`: selects latest public non-future evolution stage portrait (never `author_only` or future stages).
 * - `belief`: for uninformed POVs with an active hidden masquerade, shows disguise portrait if present
 *   or strictly suppresses true-form avatar (`suppressed_spoiler`, `url: undefined`) so true face never leaks.
 */
export function resolvePolymorphicGraphAvatar(
  input: PolymorphicAvatarResolveInput,
): ResolvedPolymorphicGraphAvatar {
  const {
    projectPath,
    mode,
    node,
    card,
    visualAssets,
    storyOrdinal,
    asOfEpisodeId,
    orderedEpisodeIds,
    povCharacterId,
  } = input;

  if (!projectPath || node.type !== 'character' || node.status !== 'available') {
    return { url: undefined, sourceKind: 'text_only', maskedForPov: false };
  }

  if (mode === 'authored') {
    if (node.avatar) {
      return {
        url: studioMediaUrl(projectPath, node.avatar.relativePath),
        sourceKind: 'authored',
        assetId: node.avatar.assetId,
        relativePath: node.avatar.relativePath,
        sha256: node.avatar.sha256,
        maskedForPov: false,
      };
    }
    const fallback = findMatchingAsset(visualAssets, node.assetCardId, undefined, true);
    if (fallback) {
      return {
        url: studioMediaUrl(projectPath, fallback.relativePath),
        sourceKind: 'authored',
        assetId: fallback.assetId,
        relativePath: fallback.relativePath,
        sha256: fallback.sha256,
        maskedForPov: false,
      };
    }
    return { url: undefined, sourceKind: 'text_only', maskedForPov: false };
  }

  if (mode === 'belief') {
    const activeMasq = findUnexposedMasqueradeForPov(card, povCharacterId, {
      asOfEpisodeId,
      storyOrdinal,
      orderedEpisodeIds,
    });
    if (activeMasq) {
      const disguiseAsset =
        findMatchingAsset(visualAssets, node.assetCardId, activeMasq.personaId) ??
        findMatchingAsset(visualAssets, node.assetCardId, activeMasq.codename);
      if (disguiseAsset) {
        return {
          url: studioMediaUrl(projectPath, disguiseAsset.relativePath),
          sourceKind: 'belief_disguise',
          personaId: activeMasq.personaId,
          assetId: disguiseAsset.assetId,
          relativePath: disguiseAsset.relativePath,
          sha256: disguiseAsset.sha256,
          maskedForPov: true,
          maskLabel: activeMasq.codename,
        };
      }
      // Anti-spoiler firewall: never fall back to true-form avatar for uninformed POV.
      return {
        url: undefined,
        sourceKind: 'suppressed_spoiler',
        personaId: activeMasq.personaId,
        maskedForPov: true,
        maskLabel: activeMasq.codename,
      };
    }

    const stage = selectActivePublicStage(card?.evolutionStages, {
      asOfEpisodeId,
      storyOrdinal,
      orderedEpisodeIds,
    });
    const stageAsset = stage
      ? findMatchingAsset(visualAssets, node.assetCardId, stage.stageId)
      : null;
    if (stageAsset) {
      return {
        url: studioMediaUrl(projectPath, stageAsset.relativePath),
        sourceKind: 'belief_revealed_true',
        stageId: stage?.stageId,
        assetId: stageAsset.assetId,
        relativePath: stageAsset.relativePath,
        sha256: stageAsset.sha256,
        maskedForPov: false,
      };
    }
    if (node.avatar) {
      return {
        url: studioMediaUrl(projectPath, node.avatar.relativePath),
        sourceKind: 'belief_revealed_true',
        assetId: node.avatar.assetId,
        relativePath: node.avatar.relativePath,
        sha256: node.avatar.sha256,
        maskedForPov: false,
      };
    }
    const baseAsset = findMatchingAsset(visualAssets, node.assetCardId, undefined, true);
    if (baseAsset) {
      return {
        url: studioMediaUrl(projectPath, baseAsset.relativePath),
        sourceKind: 'belief_revealed_true',
        assetId: baseAsset.assetId,
        relativePath: baseAsset.relativePath,
        sha256: baseAsset.sha256,
        maskedForPov: false,
      };
    }
    return { url: undefined, sourceKind: 'text_only', maskedForPov: false };
  }

  // mode === 'history'
  const stage = selectActivePublicStage(card?.evolutionStages, {
    asOfEpisodeId,
    storyOrdinal,
    orderedEpisodeIds,
  });
  const stageAsset = stage
    ? findMatchingAsset(visualAssets, node.assetCardId, stage.stageId)
    : null;
  if (stageAsset) {
    return {
      url: studioMediaUrl(projectPath, stageAsset.relativePath),
      sourceKind: 'history_stage',
      stageId: stage?.stageId,
      assetId: stageAsset.assetId,
      relativePath: stageAsset.relativePath,
      sha256: stageAsset.sha256,
      maskedForPov: false,
    };
  }
  if (node.avatar) {
    return {
      url: studioMediaUrl(projectPath, node.avatar.relativePath),
      sourceKind: 'history_stage',
      assetId: node.avatar.assetId,
      relativePath: node.avatar.relativePath,
      sha256: node.avatar.sha256,
      maskedForPov: false,
    };
  }
  const baseAsset = findMatchingAsset(visualAssets, node.assetCardId, undefined, true);
  if (baseAsset) {
    return {
      url: studioMediaUrl(projectPath, baseAsset.relativePath),
      sourceKind: 'history_stage',
      assetId: baseAsset.assetId,
      relativePath: baseAsset.relativePath,
      sha256: baseAsset.sha256,
      maskedForPov: false,
    };
  }
  return { url: undefined, sourceKind: 'text_only', maskedForPov: false };
}

export interface GraphAvatarProps {
  src: string | undefined;
  maskedForPov?: boolean;
  maskLabel?: string;
  suppressedSpoiler?: boolean;
}

/** Decorative beside the unchanged full character label; failed media stays text-only. */
export function GraphAvatar({
  src,
  maskedForPov = false,
  maskLabel,
  suppressedSpoiler = false,
}: GraphAvatarProps) {
  const [failed, setFailed] = useState<string>();

  if (suppressedSpoiler) {
    return (
      <span
        className="closure-character-graph__avatar-suppressed"
        data-avatar-masked="true"
        data-avatar-suppressed-spoiler="true"
        title={
          maskLabel
            ? `防剧透遮蔽（当前视角仅知马甲：${maskLabel}）`
            : '防剧透遮蔽（当前视角未知真容）'
        }
        aria-hidden="true"
      >
        <FluentIcon name="eye" width={14} height={14} />
      </span>
    );
  }

  if (!src || src === failed) return null;

  if (!maskedForPov) {
    return (
      <img
        className="closure-character-graph__avatar"
        src={src}
        alt=""
        aria-hidden="true"
        onError={() => setFailed(src)}
      />
    );
  }

  return (
    <span
      className="closure-character-graph__avatar-wrap is-masked"
      data-avatar-masked="true"
      title={maskLabel ? `当前视角马甲头像：${maskLabel}` : '当前视角马甲头像'}
    >
      <img
        className="closure-character-graph__avatar"
        src={src}
        alt=""
        aria-hidden="true"
        onError={() => setFailed(src)}
      />
    </span>
  );
}
