import {
  assertScenePlanStateUnchanged,
  collectAllStoryUnits,
  hasScenePlanState,
  mergeSceneCraftBlueprint,
  normalizeCreativePhilosophyArchetypes,
  normalizeStoryUnitSixSteps,
  resolveEffectivePhilosophyLens,
  resolveEpisodeUnitRef,
  resolveSceneLocationIds,
  type SceneNodeAccessorInput,
  retainScenePlanState,
  sceneCraftBlueprintSchema,
  structureOnlyProjection,
  type AssetCard,
  type BoxScriptBudget,
  type ChapterChainProjectInput,
  type CreativePhilosophy,
  type SceneCraftBlueprint,
  type SceneGraph,
  type SceneGraphAction,
} from '@closure/shared-contracts';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import { extractJson } from '../../nodes/extract-json';
import type { ToolContext } from '../../types';
import { formatCompactPromptKv } from '../../utils/compactPromptKv';
import { registry } from '../registry';
import {
  hasUnsafeDirectorTimePlanMutation,
  isExpectedBlueprintSkipReason,
  isForbiddenSyntheticSceneId,
  stableJson,
  type DirectorSceneBlueprintClassification,
  type DirectorSceneBlueprintProposal,
  type DirectorSceneBlueprintTier,
} from './directorBlueprintHelpers';

export {
  classifyChapterSceneBlueprintTier,
  isAuthorLockedSceneBlueprint,
  isForbiddenSyntheticSceneId,
  type DirectorSceneBlueprintClassification,
  type DirectorSceneBlueprintProposal,
  type DirectorSceneBlueprintTier,
} from './directorBlueprintHelpers';

export function buildDirectorBlueprintAuthorityContext(input: {
  classification: DirectorSceneBlueprintClassification;
  episodeId: string;
  episodeOutlines?: ChapterChainProjectInput['episode_outlines'];
  initialArtifacts: Record<string, unknown>;
  autoApplyFlag: boolean;
}): string {
  const { classification, episodeId, episodeOutlines, initialArtifacts, autoApplyFlag } = input;
  const ep = episodeOutlines?.find((e) => e.id === episodeId);
  const creativeBrief = initialArtifacts['creative_brief'] as Record<string, unknown> | undefined;
  const creativePhilosophy = creativeBrief?.creative_philosophy as CreativePhilosophy | undefined;
  const outlineV2 = initialArtifacts['outline_v2'] as
    | {
        phases?: Array<{ id?: string; boxScriptBudget?: BoxScriptBudget }>;
        story_units?: Array<Record<string, unknown>>;
      }
    | undefined;
  const unitRef = ep ? resolveEpisodeUnitRef(ep) : undefined;
  const matchedUnit =
    unitRef && outlineV2
      ? collectAllStoryUnits(outlineV2).find((u) => u.id === unitRef)
      : undefined;
  const matchedPhase = outlineV2?.phases?.find(
    (p) =>
      (ep?.phase_ref && p.id === ep.phase_ref) ||
      (matchedUnit?.phase_ref && p.id === matchedUnit.phase_ref),
  );
  const unitBudget = (matchedUnit as { boxScriptBudget?: BoxScriptBudget } | undefined)
    ?.boxScriptBudget;
  const activePhaseBudget = unitBudget?.activePhilosophyLens?.length
    ? unitBudget
    : matchedPhase?.boxScriptBudget;
  const aggregatedSceneLenses = normalizeCreativePhilosophyArchetypes(
    classification.chapterNodes.flatMap((n) => n.craftBlueprint?.activePhilosophyLens ?? []),
  );
  const effectivePhilosophyLens = resolveEffectivePhilosophyLens({
    book: creativePhilosophy,
    phaseBudget: activePhaseBudget,
    episodeBudget: ep,
    scene:
      aggregatedSceneLenses.length > 0
        ? { activePhilosophyLens: aggregatedSceneLenses }
        : undefined,
  });
  const sixSteps = matchedUnit ? normalizeStoryUnitSixSteps(matchedUnit) : undefined;
  const antiBlockLock = (matchedUnit as { anti_block_lock?: unknown } | undefined)?.anti_block_lock;
  const cards = Array.isArray(initialArtifacts['asset_cards'])
    ? (initialArtifacts['asset_cards'] as AssetCard[])
    : [];
  const dramaticBones = cards
    .filter(
      (c): c is Extract<AssetCard, { type: 'character' }> =>
        c.type === 'character' && Boolean((c as { dramaticBone?: unknown }).dramaticBone),
    )
    .slice(0, 6)
    .map((c) => ({
      characterId: c.id,
      name: c.name,
      dramaticBone: (c as { dramaticBone?: unknown }).dramaticBone,
    }));

  const ruleText =
    classification.tier === 'tier0_author_locked'
      ? 'Tier 0（作者已锁定蓝图）：本章场次已有作者编剧蓝图，100% 尊重作者主权，严禁输出覆写或推翻 scenePlanActions（请返空数组）。'
      : classification.tier === 'tier1_legacy_enrich'
        ? `Tier 1（旧分场蓝图富化）：仅可对 bareSceneIds=[${classification.bareSceneIds.join(', ')}] 输出 update_scene 补齐 craftBlueprint（authoredBy="director_auto"）；严禁触碰 authorLockedSceneIds=[${classification.authorLockedSceneIds.join(', ')}] 或任何 timePlanRef。`
        : `Tier 2（无分场自主拆场）：当前集无持久化分场，请将本章拆分为 2-4 个真实结构化 SceneNode（add_scene，authoredBy="director_auto"，严禁使用伪场前缀），对齐全书哲学、单元六步与角色根骨。${autoApplyFlag ? '（execution/auto 态将原子落盘）' : '（当前非直写态仅作瞬态蓝图提案，不落盘）'}`;

  return formatCompactPromptKv({
    tier: classification.tier,
    authorityRule: ruleText,
    authorLockedSceneIds: classification.authorLockedSceneIds,
    bareSceneIds: classification.bareSceneIds,
    ...(ep
      ? {
          episodeSpec: {
            id: ep.id,
            index: ep.index,
            title: ep.title,
            ...(ep.purpose ? { purpose: ep.purpose } : {}),
            ...(ep.core_event ? { core_event: ep.core_event } : {}),
            ...(ep.emotional_beats?.length ? { emotional_beats: ep.emotional_beats } : {}),
            ...(ep.pacing_beats?.length ? { pacing_beats: ep.pacing_beats } : {}),
          },
        }
      : {}),
    ...(creativePhilosophy ? { creativePhilosophy } : {}),
    ...(effectivePhilosophyLens.effectiveArchetypes.length > 0 ? { effectivePhilosophyLens } : {}),
    ...(sixSteps ? { storyUnitSixSteps: sixSteps } : {}),
    ...(antiBlockLock ? { antiBlockLock } : {}),
    ...(dramaticBones.length > 0 ? { characterDramaticBones: dramaticBones } : {}),
  });
}

export function parseDirectorScenePlanDirectives(
  directorContent: string,
  options: {
    classification: DirectorSceneBlueprintClassification;
    episodeId: string;
    episodeIndex?: number;
    defaultLineId?: string;
    existingSceneGraph?: SceneGraph;
  },
): {
  scenePlanActions: SceneGraphAction[];
  antiClicheBlacklist: string[];
  sceneVoiceAndSensoryLens: Record<string, unknown> | null;
} {
  const empty = { scenePlanActions: [], antiClicheBlacklist: [], sceneVoiceAndSensoryLens: null };
  let rawObj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(extractJson(directorContent));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      rawObj = parsed as Record<string, unknown>;
  } catch {
    return empty;
  }
  if (!rawObj) return empty;
  const antiClicheBlacklist = Array.isArray(rawObj.antiClicheBlacklist)
    ? rawObj.antiClicheBlacklist
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim())
        .slice(0, 12)
    : [];
  const rawLens = rawObj.sceneVoiceAndSensoryLens;
  const sceneVoiceAndSensoryLens =
    rawLens &&
    typeof rawLens === 'object' &&
    !Array.isArray(rawLens) &&
    Object.keys(rawLens).length > 0
      ? (rawLens as Record<string, unknown>)
      : null;

  const { classification, episodeId } = options;
  if (classification.tier === 'tier0_author_locked') {
    return { scenePlanActions: [], antiClicheBlacklist, sceneVoiceAndSensoryLens };
  }
  const rawActions = Array.isArray(rawObj.scenePlanActions) ? rawObj.scenePlanActions : [];
  if (rawActions.length === 0) {
    return { scenePlanActions: [], antiClicheBlacklist, sceneVoiceAndSensoryLens };
  }

  const lockedSet = new Set(classification.authorLockedSceneIds);
  const bareSet = new Set(classification.bareSceneIds);
  const existingNodesById = new Map(
    (options.existingSceneGraph?.nodes ?? []).map((n) => [n.id, n] as const),
  );
  const fallbackLineId =
    options.defaultLineId || options.existingSceneGraph?.lines?.[0]?.id || 'line-main';
  const epIndex =
    typeof options.episodeIndex === 'number' && Number.isFinite(options.episodeIndex)
      ? Math.max(0, Math.floor(options.episodeIndex))
      : 0;
  const epSlug = episodeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || `ep${epIndex + 1}`;
  const out: SceneGraphAction[] = [];
  const seenIds = new Set<string>();

  for (const item of rawActions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const op = typeof rec.op === 'string' ? rec.op.trim() : '';
    const sceneRaw =
      rec.scene && typeof rec.scene === 'object' && !Array.isArray(rec.scene)
        ? (rec.scene as Record<string, unknown>)
        : undefined;
    if (!sceneRaw) continue;
    const { timePlanRef: _omitPlanRef, narrativeTime: _omitNt, ...cleanScene } = sceneRaw;
    void _omitPlanRef;
    void _omitNt;
    const rawBp =
      cleanScene.craftBlueprint ??
      (rec.patch && typeof rec.patch === 'object'
        ? (rec.patch as Record<string, unknown>).craftBlueprint
        : undefined);
    const parsedBp = rawBp ? sceneCraftBlueprintSchema.safeParse(rawBp) : null;
    const normalizedBp: SceneCraftBlueprint | undefined = parsedBp?.success
      ? { ...parsedBp.data, authoredBy: 'director_auto' }
      : undefined;

    if (classification.tier === 'tier1_legacy_enrich' && op === 'update_scene') {
      const targetId = typeof cleanScene.id === 'string' ? cleanScene.id.trim() : '';
      if (!targetId || lockedSet.has(targetId) || !bareSet.has(targetId) || seenIds.has(targetId))
        continue;
      if (!normalizedBp) continue;
      const existingBp = existingNodesById.get(targetId)?.craftBlueprint;
      const mergedBp = mergeSceneCraftBlueprint(existingBp, normalizedBp);
      if (!mergedBp) continue;
      const nextBp: SceneCraftBlueprint = { ...mergedBp, authoredBy: 'director_auto' };
      if (existingBp && stableJson(existingBp) === stableJson(nextBp)) continue;
      seenIds.add(targetId);
      out.push({
        op: 'update_scene',
        scene: { id: targetId, craftBlueprint: nextBp },
      });
    } else if (classification.tier === 'tier2_autonomous_breakdown' && op === 'add_scene') {
      if (out.length >= 4) break;
      let candidateId = typeof cleanScene.id === 'string' ? cleanScene.id.trim() : '';
      if (
        !candidateId ||
        isForbiddenSyntheticSceneId(candidateId) ||
        existingNodesById.has(candidateId) ||
        seenIds.has(candidateId)
      ) {
        candidateId = `sc-${epSlug}-${out.length + 1}`;
      }
      if (isForbiddenSyntheticSceneId(candidateId) || seenIds.has(candidateId)) continue;
      seenIds.add(candidateId);
      const strList = (v: unknown) =>
        Array.isArray(v)
          ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
      const lineTags = strList(cleanScene.lineTags);
      const assetRefs = strList(cleanScene.assetRefs);
      const locationRefs = resolveSceneLocationIds(cleanScene as SceneNodeAccessorInput, {
        locationCardIds: new Set(),
      });
      const role =
        cleanScene.role === 'core-anchor' ||
        cleanScene.role === 'secondary-anchor' ||
        cleanScene.role === 'fork-point'
          ? cleanScene.role
          : out.length === 0
            ? 'core-anchor'
            : 'normal';
      const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const [title, summary, storyTimeLabel, outcomeType, pacingRole] = [
        optStr(cleanScene.title) ?? `场 ${out.length + 1}`,
        optStr(cleanScene.summary),
        optStr(cleanScene.storyTimeLabel),
        optStr(cleanScene.outcomeType),
        optStr(cleanScene.pacingRole),
      ];
      out.push({
        op: 'add_scene',
        scene: {
          id: candidateId,
          episodeId,
          title,
          ...(summary ? { summary } : {}),
          storyTime:
            typeof cleanScene.storyTime === 'number' &&
            Number.isInteger(cleanScene.storyTime) &&
            cleanScene.storyTime >= 0
              ? cleanScene.storyTime
              : epIndex * 10 + out.length,
          ...(storyTimeLabel ? { storyTimeLabel } : {}),
          presentationOrder: { chapter: epIndex, pos: out.length },
          placement: {
            status: 'scheduled',
            episodeIds: [episodeId],
            orderInChapter: out.length,
            span: 'single',
          },
          role,
          lineTags: lineTags.length > 0 ? lineTags : [fallbackLineId],
          ...(outcomeType ? { outcomeType } : {}),
          ...(pacingRole ? { pacingRole } : {}),
          ...(assetRefs.length > 0 ? { assetRefs } : {}),
          ...(locationRefs.length > 0
            ? { location_refs: locationRefs, locationIds: locationRefs }
            : {}),
          craftBlueprint: normalizedBp ?? { authoredBy: 'director_auto', weight: 'standard' },
        },
      });
    }
  }
  return { scenePlanActions: out, antiClicheBlacklist, sceneVoiceAndSensoryLens };
}

export async function applyDirectorSceneBlueprintGate(input: {
  baseSceneGraph: SceneGraph | undefined;
  actions: readonly SceneGraphAction[];
  tier: DirectorSceneBlueprintTier;
  episodeId: string;
  autoApply: boolean;
  ctx: ToolContext;
}): Promise<{
  persisted: boolean;
  sceneGraphRefreshed: SceneGraph | null;
  proposal: DirectorSceneBlueprintProposal | null;
}> {
  const { baseSceneGraph, actions, tier, episodeId, autoApply, ctx } = input;
  const transient = (notice: string) => ({
    persisted: false,
    sceneGraphRefreshed: null,
    proposal: { tier, episodeId, actions: [...actions], notice },
  });
  if (tier === 'tier0_author_locked' || actions.length === 0) {
    return { persisted: false, sceneGraphRefreshed: null, proposal: null };
  }
  if (!autoApply) {
    return transient(
      '当前处于只读/讨论/建议模式，导演场次蓝图仅作为瞬态提案保留，不修改磁盘 project.yaml。',
    );
  }
  const tool = registry.get('scene_graph_update');
  if (!tool) return transient('scene_graph_update 未注册，降级保留瞬态场次蓝图提案。');
  if (hasUnsafeDirectorTimePlanMutation(baseSceneGraph, actions)) {
    logger.warn(
      { episodeId, tier },
      'write_chapter: applyDirectorSceneBlueprintGate rejected action touching timePlanRef/narrativeTime/bound scene',
    );
    return {
      persisted: false,
      sceneGraphRefreshed: null,
      proposal: {
        tier,
        episodeId,
        actions: [...actions],
        notice: '导演场次蓝图触及受保护的作者时间规划状态，已拒绝落盘并降级保留瞬态提案。',
      },
    };
  }
  try {
    const res = await executeChainToolCall({
      tool,
      toolId: 'scene_graph_update',
      params: { actions: [...actions], autoApply: true },
      ctx: { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
      grant: { workflowId: 'chapter-chain', stage: 'director-scene-blueprint' },
    });
    const meta = res.metadata as
      | { applied?: boolean; data?: SceneGraph; reason?: string }
      | undefined;
    if (meta?.applied === true && meta.data) {
      const refreshed: SceneGraph = !baseSceneGraph
        ? meta.data
        : hasScenePlanState(meta.data)
          ? (assertScenePlanStateUnchanged(baseSceneGraph, meta.data), meta.data)
          : retainScenePlanState(baseSceneGraph, structureOnlyProjection(meta.data));
      return { persisted: true, sceneGraphRefreshed: refreshed, proposal: null };
    }
    const skipReason = typeof meta?.reason === 'string' ? meta.reason : '';
    if (skipReason && isExpectedBlueprintSkipReason(skipReason)) {
      logger.debug(
        { episodeId, tier, reason: skipReason },
        'write_chapter: applyDirectorSceneBlueprintGate skipped by policy; keeping transient proposal',
      );
    } else if (skipReason) {
      logger.info(
        { episodeId, tier, reason: skipReason },
        'write_chapter: applyDirectorSceneBlueprintGate did not persist; keeping transient proposal',
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isExpectedBlueprintSkipReason(message)) {
      logger.info(
        { episodeId, tier, reason: message },
        'write_chapter: applyDirectorSceneBlueprintGate skipped by policy/readonly guard; keeping transient proposal',
      );
    } else {
      logger.warn(
        { episodeId, tier, err: message },
        'write_chapter: applyDirectorSceneBlueprintGate failed → graceful fallback to transient proposal',
      );
    }
  }
  return {
    persisted: false,
    sceneGraphRefreshed: null,
    proposal: {
      tier,
      episodeId,
      actions: [...actions],
      notice: '导演场次蓝图未能直落盘，保留为瞬态提案。',
    },
  };
}
