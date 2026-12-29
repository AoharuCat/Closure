import {
  assembleChapterChainArtifacts,
  estimateSettingsSegments,
  isSceneInEpisode,
  resolveChapterIdForEpisode,
  resolveEffectiveRatingTrack,
  selectWriterScenePlanForChapter,
  type ArcRegistry,
  type ChapterBrief,
  type EpisodeOutline,
  type NarrativePov,
  type NativeReadContext,
  type OutlineDepthAxis,
  type SceneGraph,
  type SceneSpanBinding,
} from '@closure/shared-contracts';
import { compileSettingContext } from '@closure/shared-contracts/agent-tools';
import {
  loadProjectCardSchemaSync,
  resolveProjectAllowAdult,
} from '../../context/sharedStoryContext';
import { logger } from '../../logger';
import { isChapterChainAcpByteBudgetEnabled } from '../../nodes/acpChainBudget';
import type { ChapterChainPostWriteMode } from '../../nodes/compactChapterChain';
import type { SessionPermissionMode } from '../../runtime/toolPolicy';
import type { TavernSovereigntyRuntimeOptions } from '../../runtime/tavernSovereignty';
import type { ToolContext } from '../../types';
import { extractChapterRuleOverrides, loadProjectWritingRulesSync } from '../../writing-rules';
import { applySessionPostWriteModeArtifact } from '../writeChapterPostWriteSupport';
import type { dispatchDirectorAndAuthorInfoRelease } from './directorDispatch';
import {
  loadChainProjectInput,
  projectCharacterGraphEdges,
  type LoadedChainProjectInput,
} from './paramsAndProjectInput';
import { buildSkeletonDegradedSceneGraph, pickSubstantiveEpisodeText } from './preWriteValveInput';
import type { assessChapterImportance } from '../batch-signals';

export interface PreparedChapterChainBase {
  project: LoadedChainProjectInput;
  initialArtifacts: Record<string, unknown>;
  mountedEpisodeIds: string[];
  baseSceneGraph: SceneGraph | undefined;
  sceneGraph: SceneGraph | undefined;
  effectiveLeaderBrief: ChapterBrief;
  gateEpisode: EpisodeOutline | undefined;
  derivedEpisodeGoal: string | undefined;
  allowGoalGracefulDerivation: boolean;
  degradedWithoutSceneGraph: boolean;
  degradationNotice?: string;
  settingsPresent: boolean;
  scopedArcRegistry: ArcRegistry | undefined;
  preLandingChapterId: string | undefined;
}

export interface PrepareChapterChainSessionInput {
  projectPath: string;
  sessionId: string;
  episodeId: string;
  chapterId?: string;
  episodeRefs?: readonly string[];
  chapterBrief?: ChapterBrief;
  sceneIds?: readonly string[];
  sceneSpanBindings?: readonly SceneSpanBinding[];
  spanFilter?:
    | readonly string[]
    | {
        sceneIds?: readonly string[];
        spanRoles?: readonly ('start' | 'continue' | 'close')[];
      };
  outlineDepth?: OutlineDepthAxis;
  skipReadinessValve?: boolean;
  enforceReadinessValve?: boolean;
  frozenProject?: Readonly<Record<string, unknown>>;
  readContext?: NativeReadContext;
  permissionMode?: SessionPermissionMode;
  continuation?: boolean;
  landingTarget?: string;
  ctx?: ToolContext;
  runDirector?: boolean;
  includeStyleContext?: boolean;
  postWriteMode?: ChapterChainPostWriteMode;
  tavernSovereignty?: TavernSovereigntyRuntimeOptions | null;
  beforeDirector?: (
    base: PreparedChapterChainBase,
  ) => Promise<{ stop?: boolean; continuation?: boolean; landingTarget?: string } | void>;
}

export interface PrepareChapterChainSessionResult extends PreparedChapterChainBase {
  stoppedByBeforeDirector?: true;
  directorPermissionMode: SessionPermissionMode;
  directorAutoApplyFlag: boolean;
  directorResult: Awaited<ReturnType<typeof dispatchDirectorAndAuthorInfoRelease>>;
  pendingSceneGraphPatch: unknown;
  pendingPromisePatch: unknown;
  chapterImportance?: ReturnType<typeof assessChapterImportance>;
  beforeDagStart?: (args: {
    artifacts: Record<string, unknown>;
    emitPhase?: (
      phaseLabel: import('../chainConsultationGuards').PrewriteConsultationPhaseLabel,
    ) => void;
  }) => Promise<void>;
  styleSource?: import('@closure/shared-contracts').PiNativeChapterSourceBasis['style'];
}

export async function buildPreparedChapterChainBase(
  input: PrepareChapterChainSessionInput,
): Promise<{
  base: PreparedChapterChainBase;
  briefInputTarget: Record<string, unknown> | undefined;
} | null> {
  const project = await loadChainProjectInput(input.projectPath, input.frozenProject);
  if (!project) return null;

  const readContextQualified = input.readContext;
  const chapterSettingPov: NarrativePov =
    readContextQualified?.pov.kind === 'character'
      ? 'character'
      : readContextQualified?.pov.kind === 'reader'
        ? 'reader'
        : 'author';
  const povActiveCardIds: string[] = [];
  if (readContextQualified?.pov.kind === 'character') {
    if (readContextQualified.pov.cardId) povActiveCardIds.push(readContextQualified.pov.cardId);
    if (readContextQualified.pov.subjectId)
      povActiveCardIds.push(readContextQualified.pov.subjectId);
  }

  const preLandingChapterId = resolveChapterIdForEpisode(
    project.episode_outlines,
    project.novelChapters,
    input.episodeId,
    input.chapterId,
  );
  const matchedNovelChapter = preLandingChapterId
    ? project.novelChapters?.find((ch) => ch.id === preLandingChapterId)
    : undefined;
  const explicitEpRefs = Array.isArray(input.episodeRefs)
    ? input.episodeRefs.map((id) => id.trim()).filter((id) => id.length > 0)
    : [];
  const chapterEpRefs = Array.isArray(matchedNovelChapter?.episodeRefs)
    ? matchedNovelChapter.episodeRefs.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];
  const mountedEpisodeIds = Array.from(
    new Set([input.episodeId, ...explicitEpRefs, ...chapterEpRefs]),
  );
  const resolvedSceneSpanBindings =
    Array.isArray(input.sceneSpanBindings) && input.sceneSpanBindings.length > 0
      ? [...input.sceneSpanBindings]
      : Array.isArray(matchedNovelChapter?.sceneSpanBindings) &&
          matchedNovelChapter.sceneSpanBindings.length > 0
        ? matchedNovelChapter.sceneSpanBindings
        : undefined;
  const explicitSceneIds = Array.isArray(input.sceneIds)
    ? input.sceneIds.map((id) => id.trim()).filter((id) => id.length > 0)
    : [];
  const spanFilterObj =
    input.spanFilter && !Array.isArray(input.spanFilter)
      ? (input.spanFilter as {
          sceneIds?: readonly string[];
          spanRoles?: readonly ('start' | 'continue' | 'close')[];
        })
      : undefined;
  const spanFilterSceneIds = Array.isArray(input.spanFilter)
    ? input.spanFilter.map((id) => id.trim()).filter((id) => id.length > 0)
    : Array.isArray(spanFilterObj?.sceneIds)
      ? spanFilterObj.sceneIds.map((id) => id.trim()).filter((id) => id.length > 0)
      : [];
  const spanFilterRoles = Array.isArray(spanFilterObj?.spanRoles)
    ? [...spanFilterObj.spanRoles]
    : [];
  const mergedFilterSceneIds = Array.from(new Set([...explicitSceneIds, ...spanFilterSceneIds]));
  const mountedEpisodeSet = new Set(mountedEpisodeIds);

  const projectRulesConfig = loadProjectWritingRulesSync(input.projectPath);
  const targetChapterOverrides = extractChapterRuleOverrides(
    {},
    {
      projectPath: input.projectPath,
      chapterId: preLandingChapterId ?? input.chapterId,
      episodeId: input.episodeId,
    },
  );
  const matchedChapterRec = matchedNovelChapter as Record<string, unknown> | undefined;
  const matchedChapterDistMode =
    typeof matchedChapterRec?.distributionMode === 'string'
      ? matchedChapterRec.distributionMode
      : typeof matchedChapterRec?.distribution_mode === 'string'
        ? matchedChapterRec.distribution_mode
        : undefined;
  const chapterAllowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: projectRulesConfig?.bookDistributionProfile,
    chapterDistributionMode:
      targetChapterOverrides?.distributionPolicy?.distributionMode ?? matchedChapterDistMode,
    legacyBookAllowAdult: projectRulesConfig
      ? false
      : resolveProjectAllowAdult(input.frozenProject as Record<string, unknown> | undefined, {
          projectPath: input.projectPath,
          targetChapterId: preLandingChapterId ?? input.chapterId,
          targetEpisodeId: input.episodeId,
        }),
    inProjectContext: true,
  }).allowAdult;
  const projectCardSchema = loadProjectCardSchemaSync(input.projectPath);

  const initialArtifacts = assembleChapterChainArtifacts(
    project,
    input.episodeId,
    input.chapterBrief,
    {
      pov: chapterSettingPov,
      ...(povActiveCardIds.length > 0 ? { activeCardIds: povActiveCardIds } : {}),
      allowAdult: chapterAllowAdult,
      ...(projectCardSchema ? { cardSchema: projectCardSchema } : {}),
    },
  );

  applySessionPostWriteModeArtifact(
    initialArtifacts,
    input.postWriteMode,
    project.creativePreferences,
  );
  if (project.relationship_graph !== undefined) {
    initialArtifacts['relationship_graph'] = project.relationship_graph;
    const projectedEdges = projectCharacterGraphEdges(project.relationship_graph);
    if (projectedEdges.length > 0) {
      initialArtifacts['character_graph_edges'] = projectedEdges;
    }
  }

  const briefInputTarget =
    initialArtifacts['chapter_brief_input'] &&
    typeof initialArtifacts['chapter_brief_input'] === 'object' &&
    !Array.isArray(initialArtifacts['chapter_brief_input'])
      ? (initialArtifacts['chapter_brief_input'] as Record<string, unknown>)
      : undefined;
  if (briefInputTarget) {
    if (mountedEpisodeIds.length > 1 || explicitEpRefs.length > 0)
      briefInputTarget.episodeIds = mountedEpisodeIds;
    if (input.chapterId) briefInputTarget.chapterId = input.chapterId;
    if (resolvedSceneSpanBindings) briefInputTarget.sceneSpanBindings = resolvedSceneSpanBindings;
    if (mergedFilterSceneIds.length > 0) briefInputTarget.sceneIds = mergedFilterSceneIds;
    if (input.spanFilter !== undefined) briefInputTarget.spanFilter = input.spanFilter;
  }
  if (
    explicitEpRefs.length > 0 ||
    resolvedSceneSpanBindings !== undefined ||
    mergedFilterSceneIds.length > 0 ||
    input.spanFilter !== undefined
  ) {
    const baseWriterScenePlan = selectWriterScenePlanForChapter(
      initialArtifacts['scene_graph'] as SceneGraph | undefined,
      {
        episodeIds: mountedEpisodeIds,
        ...(project.episode_outlines && project.episode_outlines.length > 0
          ? { episodeContext: { episodes: project.episode_outlines } }
          : {}),
        ...(resolvedSceneSpanBindings ? { sceneSpanBindings: resolvedSceneSpanBindings } : {}),
      },
    );
    const filterSceneSet = new Set(mergedFilterSceneIds);
    const filterRoleSet = new Set(spanFilterRoles);
    initialArtifacts['writer_scene_plan'] = baseWriterScenePlan.filter((digest) => {
      if (filterSceneSet.size > 0 && !filterSceneSet.has(digest.id)) return false;
      if (filterRoleSet.size > 0 && (!digest.spanRole || !filterRoleSet.has(digest.spanRole)))
        return false;
      return true;
    });
  }

  const boundedTargetOrdinal =
    readContextQualified?.h.kind === 'chapter-bounded'
      ? readContextQualified.h.targetOrdinal
      : undefined;
  const scopedArcRegistry: ArcRegistry | undefined = project.arcRegistry
    ? boundedTargetOrdinal !== undefined
      ? {
          ...project.arcRegistry,
          beats: project.arcRegistry.beats.filter(
            (b) => typeof b.episodeIndex !== 'number' || b.episodeIndex <= boundedTargetOrdinal,
          ),
        }
      : project.arcRegistry
    : undefined;
  if (scopedArcRegistry) initialArtifacts['arc_registry'] = scopedArcRegistry;

  if (chapterSettingPov === 'author' && readContextQualified?.h.kind === 'chapter-bounded') {
    const boundedSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
    const boundedActiveIds = new Set<string>(povActiveCardIds);
    const epContext =
      project.episode_outlines && project.episode_outlines.length > 0
        ? { episodes: project.episode_outlines }
        : undefined;
    if (boundedSceneGraph) {
      for (const node of boundedSceneGraph.nodes) {
        if (!mountedEpisodeIds.some((epId) => isSceneInEpisode(node, epId, epContext))) continue;
        for (const ref of node.assetRefs ?? []) {
          if (typeof ref === 'string' && ref.trim().length > 0) boundedActiveIds.add(ref.trim());
        }
      }
    }
    for (const ep of project.episode_outlines ?? []) {
      if (!mountedEpisodeSet.has(ep.id)) continue;
      for (const prog of ep.character_progressions ?? []) {
        if (typeof prog.characterId === 'string' && prog.characterId.trim().length > 0) {
          boundedActiveIds.add(prog.characterId.trim());
        }
      }
    }
    const orderedEpisodeIds = readContextQualified.presentationOrder.orderedEpisodeIds;
    const chapterOrdinalById = new Map<string, number>();
    for (const ep of project.episode_outlines ?? []) {
      const chId = resolveChapterIdForEpisode(
        project.episode_outlines as never,
        project.novelChapters as never,
        ep.id,
      );
      if (!chId) continue;
      const ord = orderedEpisodeIds.indexOf(ep.id);
      if (ord >= 0) chapterOrdinalById.set(chId, ord);
    }
    const { stablePrefix: boundedPrefixItems } = compileSettingContext(
      project,
      undefined,
      undefined,
      {
        pov: 'author',
        targetOrdinal: readContextQualified.h.targetOrdinal,
        orderedEpisodeIds,
        ...(chapterOrdinalById.size > 0 ? { chapterOrdinalById } : {}),
        ...(boundedActiveIds.size > 0 ? { activeCardIds: [...boundedActiveIds] } : {}),
        allowAdult: chapterAllowAdult,
        ...(projectCardSchema ? { cardSchema: projectCardSchema } : {}),
      },
    );
    initialArtifacts['settings_context'] =
      boundedPrefixItems.length === 0
        ? ''
        : boundedPrefixItems.map((item) => `${item.label}：\n${item.content}`).join('\n\n');
    initialArtifacts['settings_context_report'] = estimateSettingsSegments(boundedPrefixItems);
  }
  if (isChapterChainAcpByteBudgetEnabled()) initialArtifacts['acp_byte_budget'] = true;

  const baseSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const settingsContext = initialArtifacts['settings_context'];
  const settingsPresent = typeof settingsContext === 'string' && settingsContext.trim().length > 0;
  const rawLeaderBrief = input.chapterBrief ?? {};
  const gateEpisode = project.episode_outlines?.find((e) => e.id === input.episodeId);
  const derivedEpisodeGoal = gateEpisode
    ? pickSubstantiveEpisodeText(gateEpisode.core_event, gateEpisode.purpose, gateEpisode.summary)
    : undefined;
  const allowGoalGracefulDerivation =
    input.enforceReadinessValve !== true && Boolean(gateEpisode && derivedEpisodeGoal);
  const effectiveLeaderBrief: ChapterBrief =
    !pickSubstantiveEpisodeText(rawLeaderBrief.goal) &&
    allowGoalGracefulDerivation &&
    derivedEpisodeGoal
      ? { ...rawLeaderBrief, goal: derivedEpisodeGoal }
      : rawLeaderBrief;
  if (briefInputTarget && effectiveLeaderBrief !== rawLeaderBrief) {
    briefInputTarget.brief = effectiveLeaderBrief;
  }

  const epMatchContext =
    project.episode_outlines && project.episode_outlines.length > 0
      ? { episodes: project.episode_outlines }
      : undefined;
  const hasExistingEpisodeScene = Boolean(
    baseSceneGraph?.nodes?.some((node) => isSceneInEpisode(node, input.episodeId, epMatchContext)),
  );
  const explicitNoSceneDegradationAllowed =
    input.enforceReadinessValve !== true &&
    (input.outlineDepth === 'skeleton' || input.skipReadinessValve === true);
  let degradedWithoutSceneGraph = false;
  let degradationNotice: string | undefined;
  let sceneGraph: SceneGraph | undefined = baseSceneGraph;
  if (
    !hasExistingEpisodeScene &&
    explicitNoSceneDegradationAllowed &&
    gateEpisode &&
    derivedEpisodeGoal
  ) {
    sceneGraph = buildSkeletonDegradedSceneGraph(
      baseSceneGraph,
      gateEpisode,
      derivedEpisodeGoal,
      project.asset_cards,
    );
    degradedWithoutSceneGraph = true;
    degradationNotice =
      `【无分场降级告警】当前集（${input.episodeId}）尚未持久化真实分场（scene_graph），因显式启用 ` +
      `${input.outlineDepth === 'skeleton' ? "outlineDepth='skeleton'" : 'skipReadinessValve=true'} ` +
      '已按无分场降级模式开写；信息释放、伏笔场景锚点与 Atlas 空间绑定精度将受限，建议后续通过 scene_graph_update 补齐真实分场。';
    initialArtifacts['scene_graph'] = sceneGraph;
    initialArtifacts['scene_graph_degraded_notice'] = degradationNotice;
    if (briefInputTarget) {
      briefInputTarget.degradedWithoutSceneGraph = true;
      briefInputTarget.degradationNotice = degradationNotice;
    }
    logger.warn(
      {
        episodeId: input.episodeId,
        reason:
          input.outlineDepth === 'skeleton' ? 'skeleton-outline-depth' : 'skip-readiness-valve',
      },
      'prepareChapterChainSession: explicit no-scene degradation enabled (no persisted scene_graph)',
    );
  }

  return {
    base: {
      project,
      initialArtifacts,
      mountedEpisodeIds,
      baseSceneGraph,
      sceneGraph,
      effectiveLeaderBrief,
      gateEpisode,
      derivedEpisodeGoal,
      allowGoalGracefulDerivation,
      degradedWithoutSceneGraph,
      ...(degradationNotice ? { degradationNotice } : {}),
      settingsPresent,
      scopedArcRegistry,
      preLandingChapterId,
    },
    briefInputTarget,
  };
}
