import { isSceneInEpisode } from '@closure/shared-contracts';
import type { SceneGraphSnapshot } from '../../shared/store/creativeFieldsSlice';
import {
  buildPromiseUiModel,
  promiseSceneAssociations,
  type PromiseUiModel,
} from '../foreshadow/promiseUiModel';

export interface PromiseSceneFilter {
  status: PromiseUiModel['status'];
  promises: { id: string; title: string }[];
  /** null means no promise filter; an unknown selection deliberately matches no scenes. */
  sceneIds: ReadonlySet<string> | null;
}

/** Author-plan associations from the store's locked, source-bound committed snapshot only.
 * No raw creativeFields, local draft, history or accepted-occurrence projection is substituted. */
export function buildPromiseSceneFilter(
  snapshot: SceneGraphSnapshot | null,
  selectedPromiseId: string | null = null,
): PromiseSceneFilter {
  const episodes = snapshot?.episodeOutlines ?? [];
  const nodes = snapshot?.graph?.nodes ?? [];
  const model = buildPromiseUiModel(
    !snapshot
      ? { status: 'unavailable' }
      : snapshot.promiseRegistry === undefined
        ? { status: 'absent' }
        : {
            status: 'available',
            registry: snapshot.promiseRegistry,
            authorPlans: true,
            sourceLabel: JSON.stringify(snapshot.source),
            scopeLabel: '',
            chapters: episodes.map((episode) => ({
              id: episode.id,
              title: episode.title,
              index: episode.index,
            })),
            scenes: nodes.map((node) => ({
              id: node.id,
              title: node.title ?? node.id,
              episodeIds: episodes
                .filter((episode) => isSceneInEpisode(node, episode.id))
                .map((episode) => episode.id),
            })),
          },
  );
  const selected = model.rows.filter((row) => row.id === selectedPromiseId);
  return {
    status: model.status,
    promises: model.rows.map((row) => ({ id: row.id, title: row.subject.title })),
    sceneIds:
      selectedPromiseId === null
        ? null
        : new Set(
            nodes
              .filter((node) =>
                promiseSceneAssociations(selected, node.id).some((link) => link.type === 'plan'),
              )
              .map((node) => node.id),
          ),
  };
}
