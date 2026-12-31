import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assembleChapterChainArtifacts,
  episodeOutlinesSchema,
  novelSchema,
  resolveEpisodeIdForChapter,
  selectScenesForEpisode,
  stripChapterFrontmatter,
  type ChapterChainProjectInput,
  type ReExtractChapterResult,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { getSession } from '../../agent/session';
import { ChainAbortedError, type RunSnapshot } from '../../contracts/run';
import { executeChainToolCall } from '../../gateway';
import { writeLintChapterLedger } from '../../lint/lintLedger';
import { logger } from '../../logger';
import { buildExtractionSegment } from '../../nodes/chapter-chain';
import { recountDraftWordCount } from '../../nodes/chapter-nodes';
import { FEEDBACK_LEDGER_NODE_ID } from '../../nodes/feedback-ledger-node';
import { type LlmNodeDeps } from '../../nodes/llm-node';
import { projectStorySyncArtifactForReExtract } from '../../nodes/story-sync-agent/settingMdBlindSync';
import { type WorldWriter } from '../../nodes/world-extractor-node';
import {
  getReExtractChapterHostBridge,
  runWithReExtractChapterScope,
} from '../../nodes/reExtractChapterScope';
import {
  ProjectYamlReadError,
  readProjectDocumentAssembled,
} from '../../tool/readShardedProjectYaml';
import { registry } from '../../tool/registry';
import { projectCharacterGraphEdges } from '../../tool/writeChapter/paramsAndProjectInput';
import { runChain, summarizeRunSnapshot } from '../chainRunner';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export const reExtractChapterImpl = (
  ctx: WorkflowRuntimeContext,
): WorkflowRuntime['reExtractChapter'] => {
  const { generateImpl, publishWorldGenerationOpt } = ctx;
  return async (parentSessionId, options): Promise<ReExtractChapterResult> => {
    const signal = options?.abort ?? new AbortController().signal;
    const session = getSession(parentSessionId);
    if (!session) return { ok: false, reason: 'session not found' };
    const projectPath = session.projectPath;
    const chapterId = options.chapterId;

    let obj: Record<string, unknown>;
    try {
      obj = await readProjectDocumentAssembled(projectPath);
    } catch (err) {
      if (err instanceof ProjectYamlReadError && err.kind === 'non_object') {
        return { ok: false, reason: 'project.yaml 内容无效', chapterId };
      }
      if (err instanceof ProjectYamlReadError && err.kind === 'malformed_yaml') {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath },
          'reExtractChapter: project.yaml malformed yaml',
        );
        return { ok: false, reason: 'project.yaml 格式损坏', chapterId };
      }
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'reExtractChapter: project.yaml unreadable',
      );
      return { ok: false, reason: 'project.yaml 不可读', chapterId };
    }

    const episodeOutlinesParse = episodeOutlinesSchema.safeParse(obj.episode_outlines);
    const episodeOutlines = episodeOutlinesParse.success ? episodeOutlinesParse.data : [];
    if (obj.episode_outlines !== undefined && !episodeOutlinesParse.success) {
      logger.warn(
        { err: episodeOutlinesParse.error.message, projectPath },
        'reExtractChapter: episode_outlines safeParse failed',
      );
    }
    const novelParse = novelSchema.safeParse(obj.novel);
    const novelChapters = novelParse.success ? novelParse.data.chapters : [];
    if (obj.novel !== undefined && !novelParse.success) {
      logger.warn(
        { err: novelParse.error.message, projectPath },
        'reExtractChapter: novel safeParse failed',
      );
    }
    const chapter = novelChapters.find((ch) => ch.id === chapterId);
    if (!chapter) {
      return {
        ok: false,
        reason: `章 ${chapterId} 未注册（novel.chapters 无此 id）——请先在工作台建章`,
        chapterId,
      };
    }
    const episodeId = resolveEpisodeIdForChapter(episodeOutlines, novelChapters, chapterId);
    if (!episodeId) {
      return {
        ok: false,
        reason: `章 ${chapterId} ↔ episode 映射失败（episode_outlines 缺 / index 歧义）——无法重提取`,
        chapterId,
      };
    }

    const section = chapter.sections[0];
    const contentFile =
      typeof section?.content_file === 'string' && section.content_file.length > 0
        ? section.content_file
        : `chapters/${chapterId}.md`;
    const resolvedProjectPath = path.resolve(projectPath);
    const resolvedContentPath = path.resolve(resolvedProjectPath, contentFile);
    if (
      resolvedContentPath !== resolvedProjectPath &&
      !resolvedContentPath.startsWith(resolvedProjectPath + path.sep)
    ) {
      logger.warn(
        { projectPath, contentFile, resolvedContentPath, chapterId },
        'reExtractChapter: content_file escapes project directory → reject (path traversal guard)',
      );
      return {
        ok: false,
        reason: `章文件路径越界（${contentFile}）——拒绝读取`,
        chapterId,
        episodeId,
      };
    }
    let fileRaw: string;
    try {
      fileRaw = decodeFileToUtf8(await readFile(resolvedContentPath));
    } catch (err) {
      logger.warn(
        {
          err: err instanceof Error ? err.message : String(err),
          projectPath,
          contentFile,
          chapterId,
        },
        'reExtractChapter: chapter prose unreadable',
      );
      return { ok: false, reason: `章正文文件不可读（${contentFile}）`, chapterId, episodeId };
    }
    const prose = stripChapterFrontmatter(fileRaw);
    if (prose.trim().length === 0) {
      return {
        ok: false,
        reason: '章正文为空（剥 frontmatter 后无内容）——无可提取',
        chapterId,
        episodeId,
      };
    }

    const initialArtifacts = assembleChapterChainArtifacts(
      obj as ChapterChainProjectInput,
      episodeId,
    );
    initialArtifacts['draft.initial'] = {
      title: chapter.title,
      text: prose,
      wordCount: recountDraftWordCount(prose),
      chapterId,
    };
    if (Array.isArray(obj.asset_cards)) initialArtifacts.asset_cards = obj.asset_cards;
    const outlineV2Obj =
      obj.outline_v2 && typeof obj.outline_v2 === 'object' && !Array.isArray(obj.outline_v2)
        ? (obj.outline_v2 as Record<string, unknown>)
        : obj.outline && typeof obj.outline === 'object' && !Array.isArray(obj.outline)
          ? (obj.outline as Record<string, unknown>)
          : undefined;
    const resolvedOutlinePhases = outlineV2Obj?.phases ?? obj.outline_phases;
    if (resolvedOutlinePhases !== undefined)
      initialArtifacts.outline_phases = resolvedOutlinePhases;
    if (outlineV2Obj?.story_units !== undefined)
      initialArtifacts.story_units = outlineV2Obj.story_units;
    if (obj.growth_curve !== undefined) initialArtifacts.growth_curve = obj.growth_curve;
    if (obj.relationship_graph && typeof obj.relationship_graph === 'object') {
      initialArtifacts.relationship_graph = obj.relationship_graph;
      const projectedEdges = projectCharacterGraphEdges(
        obj.relationship_graph as ChapterChainProjectInput['relationship_graph'],
      );
      if (projectedEdges.length > 0) initialArtifacts.character_graph_edges = projectedEdges;
    }

    const existingSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
    const episodeScenes = existingSceneGraph
      ? selectScenesForEpisode(existingSceneGraph, episodeId)
      : [];
    if (episodeScenes.length === 0) {
      const epOutline = episodeOutlines.find((ep) => ep.id === episodeId);
      const epIndex =
        typeof epOutline?.index === 'number' && Number.isFinite(epOutline.index)
          ? Math.max(0, Math.floor(epOutline.index))
          : 0;
      const existingLines = existingSceneGraph?.lines ?? [];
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
      initialArtifacts['scene_graph'] = {
        nodes: [
          ...(existingSceneGraph?.nodes ?? []),
          {
            id: `reextract-ep-window-${episodeId}`,
            episodeId,
            title: epOutline?.title || chapter.title || episodeId,
            summary: epOutline?.summary || epOutline?.core_event || epOutline?.purpose || '',
            storyTime: epIndex,
            presentationOrder: { chapter: epIndex, pos: 0 },
            placement: {
              status: 'scheduled',
              episodeIds: [episodeId],
              orderInChapter: 0,
              span: 'single',
            },
            role: 'core-anchor' as const,
            lineTags: [fallbackLineId],
          },
        ],
        edges: [...(existingSceneGraph?.edges ?? [])],
        lines,
        art_overrides: [...(existingSceneGraph?.art_overrides ?? [])],
        version: existingSceneGraph?.version ?? 1,
        updatedBy: existingSceneGraph?.updatedBy ?? 'agent',
        ...(existingSceneGraph?.narrativeTime
          ? { narrativeTime: existingSceneGraph.narrativeTime }
          : {}),
      } satisfies SceneGraph;
    }

    const extractionAssignment = resolveTaskModel('extraction');
    const extractionFallbacks = assignmentFallbackChain(extractionAssignment);
    const llmDeps: LlmNodeDeps = {
      generate: (msgs, sys, tls, abortSignal, opts) =>
        generateImpl(msgs, sys, tls, abortSignal, {
          ...opts,
          lane: 'background',
          sessionId: parentSessionId,
        }),
      modelRef: assignmentModelRef(extractionAssignment),
      thinking: assignmentThinkingControl(extractionAssignment),
      ...(extractionFallbacks?.length ? { fallbacks: extractionFallbacks } : {}),
      taskType: 'extraction',
      signal,
    };
    const writeWorldEvents: WorldWriter = async (req) => {
      const tool = registry.get('write_world_events');
      if (!tool) {
        throw new Error(
          `write_world_events tool not registered (cannot persist world-state slice ${req.slice.id})`,
        );
      }
      await executeChainToolCall({
        tool,
        toolId: 'write_world_events',
        params: req,
        ctx: { projectPath, sessionId: parentSessionId, abort: signal },
        grant: { workflowId: 'chapter-chain', stage: 'world-state-write' },
      });
    };
    const skipWorldExtraction = options.skipWorldExtraction === true;
    const chain = buildExtractionSegment({
      llmDeps,
      writeWorldEvents,
      ...(publishWorldGenerationOpt ? { publishWorldGeneration: publishWorldGenerationOpt } : {}),
      projectPath,
      sessionId: parentSessionId,
    }).filter(
      (n) =>
        n.id !== FEEDBACK_LEDGER_NODE_ID &&
        (!skipWorldExtraction ||
          (!n.id.startsWith('world-extractor-') && n.id !== 'world-merge-node')),
    );

    let snapshot: RunSnapshot;
    const hostCallbacks = getReExtractChapterHostBridge()?.forProject(
      projectPath,
      chapterId,
      episodeId,
    );
    if (
      skipWorldExtraction &&
      !initialArtifacts['world_state.events'] &&
      hostCallbacks?.loadEpisodeWorldEvents
    ) {
      try {
        const published = await hostCallbacks.loadEpisodeWorldEvents(episodeId);
        if (published && typeof published === 'object') {
          initialArtifacts['world_state.events'] = published;
        }
      } catch (err) {
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            projectPath,
            chapterId,
            episodeId,
          },
          'reExtractChapter: loadEpisodeWorldEvents failed (best-effort continue)',
        );
      }
    }
    try {
      snapshot = await runWithReExtractChapterScope(
        {
          projectPath,
          parentSessionId,
          chapterId,
          episodeId,
          draftText: prose,
          abort: signal,
          ...hostCallbacks,
        },
        () =>
          runChain(
            { chain, initialArtifacts, requirement: episodeId },
            { generate: generateImpl, sessionContext: session, signal },
          ),
      );
    } catch (err) {
      if (err instanceof ChainAbortedError) {
        return { ok: false, reason: '已中断（abort）', chapterId, episodeId };
      }
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: msg, projectPath, chapterId, episodeId },
        'reExtractChapter: runChain threw → graceful {ok:false}',
      );
      return { ok: false, reason: `重提取执行失败：${msg}`, chapterId, episodeId };
    }

    if (snapshot.status !== 'completed') {
      const reason =
        snapshot.status === 'blocked'
          ? 'E 段依赖缺失（blocked——装配级问题）'
          : 'E 段节点失败（error）——衍生状态未完整刷新，可重试重提取';
      return { ok: false, reason, chapterId, episodeId, errors: snapshot.errors ?? [] };
    }

    const worldEvents = snapshot.artifacts['world_state.events'] as
      | { writes?: unknown[]; totalPatches?: number; writeErrors?: unknown[] }
      | undefined;
    const worldWriteErrors = Array.isArray(worldEvents?.writeErrors)
      ? worldEvents!.writeErrors!.length
      : 0;
    const promiseEm = snapshot.artifacts['promise_emergence'] as
      | { gapsDetected?: number; actionsProduced?: number }
      | undefined;
    const arcEm = snapshot.artifacts['arc_emergence'] as { beats?: unknown[] } | undefined;
    const drift = snapshot.artifacts['storytime_drift'] as { warnings?: unknown[] } | undefined;
    const emotion = snapshot.artifacts['emotion_verify_result'] as
      | { degraded?: boolean }
      | undefined;
    const result: ReExtractChapterResult = {
      ok: worldWriteErrors === 0,
      ...(worldWriteErrors > 0
        ? { reason: `${worldWriteErrors} 个 world-state slice 写入失败（详见日志）——可重试重提取` }
        : {}),
      chapterId,
      episodeId,
      wordCount: recountDraftWordCount(prose),
      stats: {
        worldWrites: Array.isArray(worldEvents?.writes) ? worldEvents!.writes!.length : 0,
        worldPatches: typeof worldEvents?.totalPatches === 'number' ? worldEvents.totalPatches : 0,
        worldWriteErrors,
        promiseGaps: typeof promiseEm?.gapsDetected === 'number' ? promiseEm.gapsDetected : 0,
        promiseActions:
          typeof promiseEm?.actionsProduced === 'number' ? promiseEm.actionsProduced : 0,
        arcBeats: Array.isArray(arcEm?.beats) ? arcEm!.beats!.length : 0,
        driftWarnings: Array.isArray(drift?.warnings) ? drift!.warnings!.length : 0,
        ...(emotion?.degraded === true ? { emotionDegraded: true } : {}),
      },
      ...(snapshot.errors && snapshot.errors.length > 0 ? { errors: snapshot.errors } : {}),
    };
    const projectedStorySync = projectStorySyncArtifactForReExtract(
      snapshot.artifacts['story.sync'],
      snapshot.runId,
      chapterId,
    );
    if (projectedStorySync) result.storySync = projectedStorySync;
    if (result.ok && !signal.aborted) {
      try {
        await writeLintChapterLedger({ projectPath, chapterId, text: prose });
      } catch (err) {
        logger.warn(
          {
            projectPath,
            chapterId,
            episodeId,
            err: err instanceof Error ? err.message : String(err),
          },
          'reExtractChapter: writeLintChapterLedger failed (best-effort continue)',
        );
      }
    }
    return result;
  };
};
