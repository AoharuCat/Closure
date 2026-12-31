import type { AssetCardMutationActor } from './assetCardUnionSchema';

/**
 * Explicit actor identity required by all domain-field mutation boundaries so
 * author UI sovereignty is never conflated with AI tool / story-sync guardrails.
 */
export type DomainMutationActor = AssetCardMutationActor;

/**
 * Single-source registry of canonical `project-edit/*lock*` error codes emitted
 * by storage/domain write boundaries and consumed by shell/UI error mappers and
 * static quality gates.
 */
export const PROJECT_EDIT_LOCK_ERROR_CODES = [
  'project-edit/card-locked',
  'project-edit/field-locked',
  'project-edit/asset-cards-field-locked',
  'project-edit/relation-endpoint-locked',
  'project-edit/relation-edge-locked',
  'project-edit/relation-perspective-locked',
  'project-edit/perspective-card-locked',
  'project-edit/endpoint-card-locked',
  'project-edit/episode-locked',
] as const;

export type ProjectEditLockErrorCode = (typeof PROJECT_EDIT_LOCK_ERROR_CODES)[number];

/** Collect existing episodes with `status === 'locked'` targeted by update/remove actions. */
export function findLockedEpisodesTouchedByActions<
  TEpisode extends { readonly id: string; readonly title: string; readonly status?: string },
>(
  episodes: readonly TEpisode[],
  actions: readonly { readonly op: string; readonly episodeId?: string }[],
): TEpisode[] {
  const byId = new Map(episodes.map((ep) => [ep.id, ep]));
  const hit = new Map<string, TEpisode>();
  for (const action of actions) {
    if (action.op !== 'update_episode' && action.op !== 'remove_episode') continue;
    if (!action.episodeId) continue;
    const ep = byId.get(action.episodeId);
    if (ep?.status === 'locked') hit.set(ep.id, ep);
  }
  return [...hit.values()];
}
