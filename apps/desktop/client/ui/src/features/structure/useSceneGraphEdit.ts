/** One completed author gesture -> shared action projection -> acknowledged structural CAS.
 * The creative-fields slice owns committed source, retained draft, history and project epochs.
 */
import { useCallback } from 'react';
import {
  applySceneGraphActions,
  sceneGraphSchema,
  type SceneGraph,
  type SceneGraphAction,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { isSceneGraphLike } from './stream/sceneGraphGuards';

const EMPTY_SCENE_GRAPH: SceneGraph = sceneGraphSchema.parse({
  version: 2,
  nodes: [],
  lines: [],
  edges: [],
});

/**
 * 把一批 actions 投影到最新 scene_graph 并整写。
 * - 当项目尚未初始化 `scene_graph`（`undefined` / `null`）且作者主动新建首个场景或剧情线时，
 *   以标准空图起步走同一 `applySceneGraphActions` + `saveSceneGraph` 合法写通道；
 * - 若已有非空但畸形对象，保持静默 no-op——写通道永不因损坏读态崩溃。
 */
export function useSceneGraphEdit() {
  const saveSceneGraph = useAppStore((s) => s.saveSceneGraph);

  const applyActions = useCallback(
    async (actions: SceneGraphAction[]) => {
      if (actions.length === 0) return false;
      const raw = useAppStore.getState().creativeFields.scene_graph;
      const baseGraph =
        raw === undefined || raw === null ? EMPTY_SCENE_GRAPH : isSceneGraphLike(raw) ? raw : null;
      if (!baseGraph) return false;
      return saveSceneGraph(applySceneGraphActions(baseGraph, actions));
    },
    [saveSceneGraph],
  );

  return { applyActions };
}
