import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isStyleExemplarLibraryActive,
  isWritingStyleEstablished,
  resolveEpisodeIdForChapter,
  type ChapterBrief,
  type EpisodeOutline,
  type OutlineDepthAxis,
  type PreWriteCustomTableStatus,
  type PreWriteValveInput,
  type PreWriteWorkbenchDraftRef,
  type PriorDraftedChapterStatus,
  type SceneGraph,
} from '@closure/shared-contracts';
import { readAtlasDocument } from '@closure/shared-contracts/atlas';
import { getSession } from '../../agent/session';
import { resolveProjectAllowAdult } from '../../context/sharedStoryContext';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import { resolveChapterAllowAdult } from '../../nodes/multi-review-node';
import type { ToolContext } from '../../types';
import { loadProjectWritingRulesSync, readProjectStyleMarkdownSync } from '../../writing-rules';
import {
  filterStyleExemplarLibraryForRatingTrack,
  loadProjectStyleExemplarLibrarySync,
} from '../../writing-rules/styleExemplarCompiler';
import { registry } from '../registry';

export type TextModelReadinessProbe = (
  projectPath: string,
) => { configured: boolean; reason?: string } | null | undefined;
let _textModelReadinessProbe: TextModelReadinessProbe | undefined;

export function setTextModelReadinessProbe(fn: TextModelReadinessProbe | undefined): void {
  _textModelReadinessProbe = fn;
}
export function resolveSessionChapterAllowAdult(
  arts: Record<string, unknown>,
  projectPath: string,
  episodeId?: string,
  chapterId?: string,
  extra?: { creativeBrief?: unknown; novelChapters?: unknown },
): boolean {
  const b = arts['chapter_brief_input'];
  const merged = chapterId
    ? {
        ...(b && typeof b === 'object' ? (b as Record<string, unknown>) : { episodeId }),
        chapterId,
      }
    : b;
  return resolveChapterAllowAdult(
    {
      ...arts,
      ...(merged ? { chapter_brief_input: merged } : {}),
      ...(extra?.creativeBrief ? { creative_brief: extra.creativeBrief } : {}),
      ...(extra?.novelChapters ? { novel_chapters: extra.novelChapters } : {}),
    },
    episodeId,
    projectPath,
  );
}

const SYNTHETIC_USER_MSG_KINDS = new Set(
  'chain_completed_event,session_state_note,bg_completed_event,methodology_nudge'.split(','),
);

export function countRealAuthorUserTurns(sessionId: string): number {
  const msgs = getSession(sessionId)?.messages;
  return Array.isArray(msgs)
    ? msgs.filter((m) => m.role === 'user' && (!m.kind || !SYNTHETIC_USER_MSG_KINDS.has(m.kind)))
        .length
    : 0;
}

export function shouldEnforceExtendedPreWriteValve(
  rawProjectDoc: Record<string, unknown> | null | undefined,
  params?: {
    enforceReadinessValve?: boolean;
    skipReadinessValve?: boolean;
    outlineDepth?: OutlineDepthAxis;
    usesSystemPanel?: boolean;
  },
  projectPath?: string,
): boolean {
  if (params?.enforceReadinessValve === false || params?.skipReadinessValve === true) return false;
  if (params?.enforceReadinessValve === true) return true;
  if (params?.outlineDepth !== undefined || params?.usesSystemPanel !== undefined) return true;
  if (!rawProjectDoc) return false;
  const prefs = rawProjectDoc.creative_preferences as Record<string, unknown> | undefined;
  const brief = rawProjectDoc.creative_brief as Record<string, unknown> | undefined;
  if (
    rawProjectDoc.storyboard !== undefined ||
    rawProjectDoc.outline_depth !== undefined ||
    prefs?.outline_depth !== undefined ||
    brief?.outline_depth !== undefined
  )
    return true;
  const outlineV2 = rawProjectDoc.outline_v2 as Record<string, unknown> | undefined;
  if (
    outlineV2 &&
    ('main_goal' in outlineV2 ||
      (Array.isArray(outlineV2.phases) && outlineV2.phases.length > 0) ||
      (typeof outlineV2.central_conflict === 'string' && outlineV2.central_conflict.trim() === ''))
  )
    return true;
  const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object');
  if (
    Array.isArray(rawProjectDoc.asset_cards) &&
    rawProjectDoc.asset_cards.some(
      (c) => isRec(c) && (Boolean(c.characterTier) || c.type === 'golden_finger'),
    )
  )
    return true;
  const novel = rawProjectDoc.novel as Record<string, unknown> | undefined;
  if (
    (Array.isArray(novel?.story_decisions) &&
      novel.story_decisions.some((d) => isRec(d) && d.status === 'open')) ||
    (Array.isArray(rawProjectDoc.workbench_drafts) && rawProjectDoc.workbench_drafts.length > 0)
  )
    return true;
  return Boolean(
    projectPath?.trim() &&
      (existsSync(path.join(projectPath, 'settings', 'writing-rules.json')) ||
        existsSync(path.join(projectPath, 'settings', 'style-exemplars.json')) ||
        existsSync(path.join(projectPath, 'maps', 'atlas.json'))),
  );
}

const PREWRITE_PLACEHOLDER_TEXT_RE =
  /^(?:待定|待补|待填|暂无|略|无|tbd|todo|placeholder|\?+|_+|\.+|-+)$/i;

export function pickSubstantiveEpisodeText(...candidates: unknown[]): string | undefined {
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length > 0 && !PREWRITE_PLACEHOLDER_TEXT_RE.test(trimmed)) return trimmed;
  }
  return undefined;
}

export function buildSkeletonDegradedSceneGraph(
  baseSceneGraph: SceneGraph | undefined,
  episode: EpisodeOutline,
  derivedGoal: string,
  assetCards: readonly { id: string; type?: string }[] | undefined,
): SceneGraph {
  const existingLines = baseSceneGraph?.lines ?? [];
  const fallbackLineId = existingLines[0]?.id ?? 'line-main';
  const lines =
    existingLines.length > 0
      ? existingLines
      : [
          {
            id: fallbackLineId,
            name: '主线',
            topology_role: 'converging' as const,
            displacement: 'none' as const,
            visibility: { status: 'open' as const },
          },
        ];
  const epIndex = Number.isFinite(episode.index) ? Math.max(0, Math.floor(episode.index)) : 0;
  const assetRefs: string[] = [];
  const pushRef = (id: unknown) => {
    if (typeof id !== 'string') return;
    const trimmed = id.trim();
    if (trimmed && !assetRefs.includes(trimmed)) assetRefs.push(trimmed);
  };
  for (const prog of episode.character_progressions ?? []) pushRef(prog.characterId);
  for (const card of assetCards ?? [])
    if (card.type === 'character' && assetRefs.length < 4) pushRef(card.id);
  const degradedNode = {
    id: `skeleton-degraded-scene-${episode.id}`,
    episodeId: episode.id,
    title: pickSubstantiveEpisodeText(episode.title) ?? `第 ${epIndex + 1} 集（无分场降级）`,
    summary: derivedGoal,
    storyTime: epIndex,
    presentationOrder: { chapter: epIndex, pos: 0 },
    placement: {
      status: 'scheduled' as const,
      episodeIds: [episode.id],
      orderInChapter: 0,
      span: 'single' as const,
    },
    role: 'core-anchor' as const,
    lineTags: [fallbackLineId],
    ...(assetRefs.length > 0 ? { assetRefs } : {}),
  };
  return {
    nodes: [...(baseSceneGraph?.nodes ?? []), degradedNode],
    edges: [...(baseSceneGraph?.edges ?? [])],
    lines,
    art_overrides: [...(baseSceneGraph?.art_overrides ?? [])],
    version: baseSceneGraph?.version ?? 1,
    updatedBy: baseSceneGraph?.updatedBy ?? 'agent',
    ...(baseSceneGraph?.narrativeTime ? { narrativeTime: baseSceneGraph.narrativeTime } : {}),
  };
}

export async function collectAgentPreWriteValveInput(params: {
  projectPath: string;
  targetEpisodeId: string;
  rawProjectDoc?: Record<string, unknown> | null;
  chapterBrief?: ChapterBrief;
  sceneGraphOverride?: SceneGraph;
  allowEpisodeOutlineGracefulDerivation?: boolean;
  outlineDepth?: OutlineDepthAxis;
  skipReadinessValve?: boolean;
  usesSystemPanel?: boolean;
  protagonistCardId?: string;
  povCharacterIds?: readonly string[];
  explicitSkippedChapters?: readonly number[];
  settingsPresent?: boolean;
  hasConfiguredTextModel?: boolean;
  configuredTextModelReason?: string;
  ctx: Pick<
    ToolContext,
    'sessionId' | 'projectPath' | 'abort' | 'readContext' | 'nativeTurnReference'
  >;
}): Promise<PreWriteValveInput> {
  const { projectPath, targetEpisodeId, rawProjectDoc, ctx } = params;
  const doc = rawProjectDoc ?? {};
  const writingRulesInitialized = existsSync(
    path.join(projectPath, 'settings', 'writing-rules.json'),
  );
  const writingRules = loadProjectWritingRulesSync(projectPath) ?? undefined;
  const styleMdText = readProjectStyleMarkdownSync(projectPath);
  const filteredExemplarLib = filterStyleExemplarLibraryForRatingTrack(
    loadProjectStyleExemplarLibrarySync(projectPath),
    resolveProjectAllowAdult(doc, { projectPath }),
  ).library;
  const hasActiveStyleExemplars = isStyleExemplarLibraryActive(filteredExemplarLib);
  const writingStyleEstablished = isWritingStyleEstablished(
    writingRules,
    styleMdText,
    hasActiveStyleExemplars,
  );
  const probedTextModel =
    params.hasConfiguredTextModel === undefined && _textModelReadinessProbe
      ? _textModelReadinessProbe(projectPath)
      : undefined;
  const hasConfiguredTextModel = params.hasConfiguredTextModel ?? probedTextModel?.configured;
  const configuredTextModelReason = params.configuredTextModelReason ?? probedTextModel?.reason;
  const rawCreativeBrief = doc.creative_brief as PreWriteValveInput['creativeBrief'] | undefined;
  const metaObj = (doc.meta && typeof doc.meta === 'object' ? doc.meta : undefined) as
    | { genre?: unknown; logline?: unknown; synopsis?: unknown; type?: unknown }
    | undefined;
  const creativePrefs = doc.creative_preferences as
    | { outline_depth?: OutlineDepthAxis }
    | undefined;
  const resolvedOutlineDepth = (params.outlineDepth ??
    doc.outline_depth ??
    creativePrefs?.outline_depth ??
    (rawCreativeBrief as Record<string, unknown> | undefined)?.outline_depth) as
    | OutlineDepthAxis
    | undefined;

  const worldSetting = doc.world_setting as PreWriteValveInput['worldSetting'] | undefined;
  const rawEpisodes = Array.isArray(doc.episode_outlines)
    ? (doc.episode_outlines as EpisodeOutline[])
    : [];
  const targetEpisode = rawEpisodes.find((e) => e.id === targetEpisodeId);
  const derivedEpisodeGoal = targetEpisode
    ? pickSubstantiveEpisodeText(
        targetEpisode.core_event,
        targetEpisode.purpose,
        targetEpisode.summary,
      )
    : undefined;
  let creativeBrief = rawCreativeBrief;
  if (rawCreativeBrief || metaObj?.logline || metaObj?.synopsis || metaObj?.genre) {
    const nonEmpty = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
        : [];
    const existingGenre = pickSubstantiveEpisodeText(rawCreativeBrief?.genre);
    const existingTags = nonEmpty(rawCreativeBrief?.genre_tags);
    const fallbackPlotModes = nonEmpty(
      (rawCreativeBrief as Record<string, unknown> | undefined)?.primary_plot_modes,
    );
    const fallbackPremise = pickSubstantiveEpisodeText(
      rawCreativeBrief?.rawRequirement,
      worldSetting?.premise,
      metaObj?.logline,
      metaObj?.synopsis,
    );
    const canGracefullyDeriveGenre =
      params.allowEpisodeOutlineGracefulDerivation === true &&
      Boolean(derivedEpisodeGoal && fallbackPremise);
    const derivedGenre =
      existingGenre ??
      pickSubstantiveEpisodeText(metaObj?.genre) ??
      (existingTags.length === 0 && fallbackPlotModes.length === 0 && canGracefullyDeriveGenre
        ? (pickSubstantiveEpisodeText(rawCreativeBrief?.tone, rawCreativeBrief?.theme) ??
          (metaObj?.type === 'script' ? '剧本' : '小说'))
        : undefined);
    const derivedTags = existingTags.length
      ? existingTags
      : fallbackPlotModes.length
        ? fallbackPlotModes
        : undefined;
    if (
      rawCreativeBrief ||
      derivedGenre ||
      derivedTags ||
      (canGracefullyDeriveGenre && fallbackPremise)
    ) {
      creativeBrief = {
        ...(rawCreativeBrief ?? {}),
        ...(!pickSubstantiveEpisodeText(rawCreativeBrief?.rawRequirement) && fallbackPremise
          ? { rawRequirement: fallbackPremise }
          : {}),
        ...(!existingGenre && derivedGenre ? { genre: derivedGenre } : {}),
        ...(existingTags.length === 0 && derivedTags ? { genre_tags: derivedTags } : {}),
      };
    }
  }
  const effectiveChapterBrief: ChapterBrief | undefined =
    params.chapterBrief && pickSubstantiveEpisodeText(params.chapterBrief.goal)
      ? params.chapterBrief
      : params.allowEpisodeOutlineGracefulDerivation === true && derivedEpisodeGoal
        ? { ...(params.chapterBrief ?? {}), goal: derivedEpisodeGoal }
        : params.chapterBrief;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  const atlasFilePresent = existsSync(atlasPath);
  let atlasWorkspace: PreWriteValveInput['atlasWorkspace'];
  if (atlasFilePresent) {
    try {
      const m = doc.meta as { project_id?: unknown; id?: unknown } | undefined;
      const regId = typeof m?.project_id === 'string' ? m.project_id.trim() : '';
      const metaId = typeof m?.id === 'string' ? m.id.trim() : '';
      const rawAtlas = readFileSync(atlasPath, 'utf-8');
      let parsed = readAtlasDocument(rawAtlas, regId || metaId || 'project');
      if (parsed.status === 'project-mismatch' && regId && metaId && metaId !== regId)
        parsed = readAtlasDocument(rawAtlas, metaId);
      if (parsed.status === 'ok') atlasWorkspace = parsed.workspace;
    } catch {
      // leave undefined so valve detects corrupt/unreadable atlas
    }
  }
  const atlasEnabled =
    atlasFilePresent ||
    (worldSetting as Record<string, unknown> | undefined)?.atlas_enabled === true;

  const toolCtx: ToolContext = {
    sessionId: ctx.sessionId,
    projectPath,
    abort: ctx.abort,
    ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
    ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
  };
  let customSystemTables: PreWriteCustomTableStatus[] | undefined;
  const worldTablesTool = registry.get('query_world_tables');
  if (worldTablesTool) {
    try {
      const tblRes = await executeChainToolCall({
        tool: worldTablesTool,
        toolId: 'query_world_tables',
        params: { renderMode: 'compact', includeRadar: false },
        ctx: toolCtx,
      });
      if (tblRes.metadata?.ok === true && Array.isArray(tblRes.metadata.tables)) {
        customSystemTables = (tblRes.metadata.tables as Array<Record<string, unknown>>)
          .filter((t) => Boolean(t && typeof t === 'object' && t.def && typeof t.def === 'object'))
          .map((t) => ({
            def: t.def as PreWriteCustomTableStatus['def'],
            rowCount: Array.isArray(t.rows) ? t.rows.length : 0,
          }));
      }
    } catch {
      // graceful skip when tool unavailable in unit test context
    }
  }

  const novelObj = (doc.novel && typeof doc.novel === 'object' ? doc.novel : undefined) as
    | { chapters?: Array<Record<string, unknown>>; story_decisions?: unknown[] }
    | undefined;
  const rawChapters = Array.isArray(novelObj?.chapters) ? novelObj!.chapters : [];
  const summaryByEpisode = new Map<string, Record<string, unknown>>();
  const staleSummaryEpisodeIds: string[] = [];
  let summaryCheckState: 'skipped' | 'succeeded' | 'failed' = 'skipped';
  const summaryTool = registry.get('query_chapter_summary');
  const queryEpisodeIds = rawEpisodes
    .slice(0, 50)
    .map((e) => e.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  if (
    summaryTool &&
    rawChapters.length > 0 &&
    queryEpisodeIds.length > 0 &&
    ctx.readContext?.t.kind !== 'unknown'
  ) {
    try {
      const sumRes = await executeChainToolCall({
        tool: summaryTool,
        toolId: 'query_chapter_summary',
        params: { episodeIds: queryEpisodeIds },
        ctx: toolCtx,
      });
      if (sumRes.metadata?.ok === true && Array.isArray(sumRes.metadata.summaries)) {
        summaryCheckState = 'succeeded';
        for (const row of sumRes.metadata.summaries as Array<Record<string, unknown>>) {
          if (!row || typeof row.episodeId !== 'string') continue;
          summaryByEpisode.set(row.episodeId, row);
          const isStale =
            row.generationStale === true ||
            (typeof (row.summary as { degradedNote?: unknown } | undefined)?.degradedNote ===
              'string' &&
              (row.summary as { degradedNote: string }).degradedNote.includes('stale'));
          if (isStale) staleSummaryEpisodeIds.push(row.episodeId);
        }
      } else {
        const meta = sumRes.metadata as
          | { reason?: unknown; readContextStatus?: unknown; error?: unknown }
          | undefined;
        const isUninitBridge =
          typeof sumRes.output === 'string' &&
          sumRes.output.startsWith('Error:') &&
          sumRes.output.includes('executeTool not initialized');
        if (
          meta?.readContextStatus === 'unavailable' ||
          meta?.reason === 'project_not_registered' ||
          isUninitBridge
        )
          summaryCheckState = 'skipped';
        else {
          summaryCheckState = 'failed';
          logger.warn(
            {
              projectPath,
              targetEpisodeId,
              reason: typeof meta?.reason === 'string' ? meta.reason : 'unknown',
              error: typeof meta?.error === 'string' ? meta.error : undefined,
            },
            'write_chapter: pre-write valve query_chapter_summary failed; failing closed on prior derived freshness',
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('executeTool not initialized')) summaryCheckState = 'skipped';
      else {
        summaryCheckState = 'failed';
        logger.warn(
          { projectPath, targetEpisodeId, err: msg },
          'write_chapter: pre-write valve query_chapter_summary threw; failing closed on prior derived freshness',
        );
      }
    }
  }

  const priorDraftedChapters: PriorDraftedChapterStatus[] = [];
  for (let i = 0; i < rawChapters.length; i += 1) {
    const ch = rawChapters[i]!;
    const chId = typeof ch.id === 'string' ? ch.id : '';
    const chapterNumber = typeof ch.sort_order === 'number' ? ch.sort_order + 1 : i + 1;
    const epId = chId
      ? resolveEpisodeIdForChapter(rawEpisodes as never, rawChapters as never, chId)
      : undefined;
    const hasProse = (
      Array.isArray(ch.sections) ? (ch.sections as Array<{ content_file?: unknown }>) : []
    ).some((sec) => {
      if (typeof sec?.content_file !== 'string' || !sec.content_file.trim()) return false;
      const abs = path.resolve(projectPath, sec.content_file);
      if (!existsSync(abs)) return false;
      try {
        return readFileSync(abs, 'utf-8').trim().length > 0;
      } catch {
        return false;
      }
    });
    const isStale = epId ? staleSummaryEpisodeIds.includes(epId) : false;
    const derivedFresh =
      summaryCheckState === 'failed'
        ? false
        : summaryCheckState === 'skipped'
          ? true
          : params.allowEpisodeOutlineGracefulDerivation === true && !isStale
            ? true
            : Boolean(epId && summaryByEpisode.get(epId)) && !isStale;
    priorDraftedChapters.push({
      chapterNumber,
      ...(epId ? { episodeId: epId } : {}),
      hasProse,
      hasFreshSummary: derivedFresh,
      hasFreshWorldExtraction: derivedFresh,
    });
  }

  const fieldMeta = (
    doc.field_metadata && typeof doc.field_metadata === 'object' ? doc.field_metadata : undefined
  ) as Record<string, { stale?: boolean } | undefined> | undefined;
  const sceneGraph = (params.sceneGraphOverride ?? doc.scene_graph) as SceneGraph | undefined;
  const hasExistingChapters = priorDraftedChapters.some((c) => c.hasProse);
  const configuredSchools = creativeBrief?.creative_philosophy?.characterDesignSchools;
  const out: PreWriteValveInput = {
    targetEpisodeId,
    writingRulesInitialized,
    writingStyleEstablished,
    hasActiveStyleExemplars,
    hasExistingChapters,
    outlineMirrorStale: Boolean(fieldMeta?.outline_v2?.stale || fieldMeta?.outline?.stale),
    characterDesignSchoolEstablished:
      hasExistingChapters || (Array.isArray(configuredSchools) && configuredSchools.length > 0),
  };
  if (resolvedOutlineDepth) out.outlineDepth = resolvedOutlineDepth;
  if (params.skipReadinessValve !== undefined) out.skipReadinessValve = params.skipReadinessValve;
  if (creativeBrief) out.creativeBrief = creativeBrief;
  if (worldSetting) out.worldSetting = worldSetting;
  if (doc.outline_v2) out.outlineV2 = doc.outline_v2 as PreWriteValveInput['outlineV2'];
  if (rawEpisodes.length > 0) out.episodeOutlines = rawEpisodes;
  if (sceneGraph) out.sceneGraph = sceneGraph;
  if (Array.isArray(doc.asset_cards))
    out.assetCards = doc.asset_cards as PreWriteValveInput['assetCards'];
  if (effectiveChapterBrief) out.chapterBrief = effectiveChapterBrief;
  if (params.protagonistCardId) out.protagonistCardId = params.protagonistCardId;
  if (params.povCharacterIds) out.povCharacterIds = params.povCharacterIds;
  if (writingRules) out.writingRules = writingRules;
  if (hasConfiguredTextModel !== undefined) out.hasConfiguredTextModel = hasConfiguredTextModel;
  if (configuredTextModelReason) out.configuredTextModelReason = configuredTextModelReason;
  if (atlasEnabled) out.atlasEnabled = true;
  if (atlasWorkspace) out.atlasWorkspace = atlasWorkspace;
  if (params.usesSystemPanel !== undefined) out.usesSystemPanel = params.usesSystemPanel;
  if (customSystemTables) out.customSystemTables = customSystemTables;
  if (params.explicitSkippedChapters) out.explicitSkippedChapters = params.explicitSkippedChapters;
  if (priorDraftedChapters.length > 0) out.priorDraftedChapters = priorDraftedChapters;
  if (staleSummaryEpisodeIds.length > 0) out.staleSummaryEpisodeIds = staleSummaryEpisodeIds;
  if (Array.isArray(novelObj?.story_decisions))
    out.storyDecisions = novelObj!.story_decisions as PreWriteValveInput['storyDecisions'];
  if (Array.isArray(doc.workbench_drafts))
    out.workbenchDrafts = doc.workbench_drafts as PreWriteWorkbenchDraftRef[];
  if (params.settingsPresent !== undefined) out.settingsPresent = params.settingsPresent;
  return out;
}

export async function triggerMilestoneCheckpointBestEffort(
  ctx: Pick<ToolContext, 'sessionId' | 'projectPath' | 'abort' | 'skillExecutor'>,
  input: {
    category: 'chapter-settle' | 'batch' | 'milestone';
    label: string;
    message?: string;
    tag?: string;
    episodeId?: string;
    chapterId?: string;
  },
): Promise<void> {
  try {
    const callback = (
      ctx.skillExecutor as
        | { createMilestoneCheckpoint?: (payload: Record<string, unknown>) => Promise<unknown> }
        | undefined
    )?.createMilestoneCheckpoint;
    if (typeof callback === 'function') {
      await callback({ projectPath: ctx.projectPath, ...input });
      return;
    }
    const checkpointTool = registry.get('git_create_checkpoint');
    if (!checkpointTool) return;
    await checkpointTool.execute(
      {
        category: input.category,
        label: input.label,
        ...(input.message ? { message: input.message } : {}),
        ...(input.tag ? { tag: input.tag } : {}),
        ...(input.episodeId ? { episodeId: input.episodeId } : {}),
        ...(input.chapterId ? { chapterId: input.chapterId } : {}),
        allowEmpty: false,
      },
      { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
    );
  } catch (err) {
    logger.warn(
      {
        category: input.category,
        chapterId: input.chapterId,
        episodeId: input.episodeId,
        err: err instanceof Error ? err.message : String(err),
      },
      'triggerMilestoneCheckpointBestEffort: skipped non-blocking milestone checkpoint',
    );
  }
}
