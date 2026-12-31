import {
  isSceneInEpisode,
  type ChapterChainProjectInput,
  type SceneCraftBlueprint,
  type SceneGraph,
  type SceneGraphAction,
  type SceneNode,
} from '@closure/shared-contracts';

export type DirectorSceneBlueprintTier =
  'tier0_author_locked' | 'tier1_legacy_enrich' | 'tier2_autonomous_breakdown';

export interface DirectorSceneBlueprintClassification {
  tier: DirectorSceneBlueprintTier;
  chapterNodes: SceneNode[];
  authorLockedSceneIds: string[];
  bareSceneIds: string[];
}

export interface DirectorSceneBlueprintProposal {
  tier: DirectorSceneBlueprintTier;
  episodeId: string;
  actions: SceneGraphAction[];
  notice: string;
}

const FORBIDDEN_SCENE_BYPASS_PREFIX = ['auto', 'ep', 'scene', ''].join('-');
const SKELETON_DEGRADED_SCENE_PREFIX = 'skeleton-degraded-scene-';

export function isForbiddenSyntheticSceneId(id: string): boolean {
  const lower = id.trim().toLowerCase();
  return (
    !lower ||
    lower.startsWith(FORBIDDEN_SCENE_BYPASS_PREFIX) ||
    lower.startsWith(SKELETON_DEGRADED_SCENE_PREFIX)
  );
}

export function hasSubstantiveCraftBlueprint(bp: SceneCraftBlueprint | undefined): boolean {
  if (!bp || typeof bp !== 'object') return false;
  return Boolean(
    bp.weight ||
      bp.goal?.trim() ||
      bp.obstacle?.trim() ||
      bp.tacticShift?.trim() ||
      bp.polarity ||
      bp.scenario3x3 ||
      bp.staging ||
      bp.cadenceAndAnchors ||
      bp.infoGapHook ||
      (bp.novelTranslationCues && bp.novelTranslationCues.length > 0),
  );
}

export function isAuthorLockedSceneBlueprint(node: SceneNode): boolean {
  const bp = node.craftBlueprint;
  if (!bp) return false;
  if (bp.authoredBy === 'author_discussion' || bp.authoredBy === 'manual_ui') return true;
  if (bp.authoredBy === 'director_auto') return false;
  return hasSubstantiveCraftBlueprint(bp);
}

export function isExpectedBlueprintSkipReason(reason: string): boolean {
  return /read[-_ ]?only|locked|track[-_ ]?blocked|denied|permission|unauthorized|not[-_ ]?allowed|confirmation|unregistered|suggest/i.test(
    reason,
  );
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

export function classifyChapterSceneBlueprintTier(
  sceneGraph: SceneGraph | undefined,
  episodeIdOrIds: string | readonly string[],
  episodeOutlines?: ChapterChainProjectInput['episode_outlines'],
): DirectorSceneBlueprintClassification {
  const epIds = Array.isArray(episodeIdOrIds) ? [...episodeIdOrIds] : [episodeIdOrIds];
  const epCtx =
    episodeOutlines && episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
  const chapterNodes = (sceneGraph?.nodes ?? []).filter(
    (n) =>
      !isForbiddenSyntheticSceneId(n.id) && epIds.some((epId) => isSceneInEpisode(n, epId, epCtx)),
  );
  if (chapterNodes.length === 0) {
    return {
      tier: 'tier2_autonomous_breakdown',
      chapterNodes: [],
      authorLockedSceneIds: [],
      bareSceneIds: [],
    };
  }
  const authorLockedSceneIds: string[] = [];
  const bareSceneIds: string[] = [];
  for (const node of chapterNodes) {
    if (isAuthorLockedSceneBlueprint(node)) authorLockedSceneIds.push(node.id);
    else if (!hasSubstantiveCraftBlueprint(node.craftBlueprint)) bareSceneIds.push(node.id);
  }
  const tier: DirectorSceneBlueprintTier =
    bareSceneIds.length > 0 ? 'tier1_legacy_enrich' : 'tier0_author_locked';
  return { tier, chapterNodes, authorLockedSceneIds, bareSceneIds };
}

export function hasUnsafeDirectorTimePlanMutation(
  baseSceneGraph: SceneGraph | undefined,
  actions: readonly SceneGraphAction[],
): boolean {
  const boundSceneIds = new Set(
    (baseSceneGraph?.nodes ?? []).filter((n) => n.timePlanRef !== undefined).map((n) => n.id),
  );
  return actions.some((a) => {
    const rec = a as Record<string, unknown>;
    if (Object.hasOwn(rec, 'timePlanRef') || Object.hasOwn(rec, 'narrativeTime')) return true;
    for (const k of ['scene', 'node', 'patch'] as const) {
      const sub = rec[k] && typeof rec[k] === 'object' ? (rec[k] as Record<string, unknown>) : null;
      if (sub && (Object.hasOwn(sub, 'timePlanRef') || Object.hasOwn(sub, 'narrativeTime')))
        return true;
    }
    const opName =
      typeof rec.op === 'string' ? rec.op : typeof rec.type === 'string' ? rec.type : '';
    if (opName === 'remove_scene') {
      const targetId =
        typeof rec.sceneId === 'string'
          ? rec.sceneId
          : typeof rec.id === 'string'
            ? rec.id
            : rec.scene &&
                typeof rec.scene === 'object' &&
                typeof (rec.scene as Record<string, unknown>).id === 'string'
              ? String((rec.scene as Record<string, unknown>).id)
              : '';
      if (targetId && boundSceneIds.has(targetId)) return true;
    }
    return false;
  });
}
