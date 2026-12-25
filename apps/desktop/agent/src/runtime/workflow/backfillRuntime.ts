import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  WORKSPACE_DIRECTORY_NAME,
  episodeOutlinesSchema,
  novelSchema,
  resolveChapterIdForEpisode,
  sceneGraphSchema,
  type SceneGraph,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { getSession } from '../../agent/session';
import { assertProjectPersistenceWritable } from '../../agent/sessionTranscriptSink';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import { backfillWorldState, type BackfillInput } from '../../nodes/world-state-backfill';
import { type WorldWriter } from '../../nodes/world-extractor-node';
import { registry } from '../../tool/registry';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import { YAML_BOM } from './eventsAndGuards';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export const runBackfillImpl = (ctx: WorkflowRuntimeContext): WorkflowRuntime['runBackfill'] => {
  const { generateImpl, nativeDialogue, planWorldBackfillOpt, publishWorldGenerationOpt } = ctx;
  return async (parentSessionId, options) => {
    const signal = options?.abort ?? new AbortController().signal;
    const session = getSession(parentSessionId);
    if (!session) return { ok: false, reason: 'session not found' };
    const projectPath = session.projectPath;

    let raw: string;
    try {
      raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8');
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'runBackfill: project.yaml unreadable',
      );
      return { ok: false, reason: 'project.yaml 不可读' };
    }
    let parsed: unknown;
    try {
      parsed = yaml.parse(raw.charCodeAt(0) === YAML_BOM ? raw.slice(1) : raw);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'runBackfill: project.yaml malformed yaml',
      );
      return { ok: false, reason: 'project.yaml 格式损坏' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'project.yaml 内容无效' };
    }
    const obj = parsed as Record<string, unknown>;

    const episodeOutlinesParse = episodeOutlinesSchema.safeParse(obj.episode_outlines);
    const episodeOutlines = episodeOutlinesParse.success
      ? episodeOutlinesParse.data
          .map((ep) => ({ id: ep.id, index: ep.index }))
          .sort((a, b) => a.index - b.index)
      : [];
    if (obj.episode_outlines !== undefined && !episodeOutlinesParse.success) {
      logger.warn(
        { err: episodeOutlinesParse.error.message, projectPath },
        'runBackfill: episode_outlines safeParse failed → no episodes to backfill',
      );
    }

    const novelParse = novelSchema.safeParse(obj.novel);
    const novelChapters = novelParse.success ? novelParse.data.chapters : [];
    if (obj.novel !== undefined && !novelParse.success) {
      logger.warn(
        { err: novelParse.error.message, projectPath },
        'runBackfill: novel safeParse failed → no chapters to map',
      );
    }

    const episodes: Array<BackfillInput['episodes'][number] & { draftSha256: string }> = [];
    for (const ep of episodeOutlines) {
      const chapterId = resolveChapterIdForEpisode(episodeOutlines, novelChapters, ep.id);
      if (!chapterId) continue;
      const chapter = novelChapters.find((ch) => ch.id === chapterId);
      const contentFile =
        typeof chapter?.sections[0]?.content_file === 'string'
          ? chapter.sections[0].content_file
          : undefined;
      if (!contentFile) continue;

      const resolvedProjectPath = path.resolve(projectPath);
      const resolvedContentPath = path.resolve(resolvedProjectPath, contentFile);
      if (
        resolvedContentPath !== resolvedProjectPath &&
        !resolvedContentPath.startsWith(resolvedProjectPath + path.sep)
      ) {
        logger.warn(
          { projectPath, contentFile, resolvedContentPath, episodeId: ep.id },
          'runBackfill: content_file escapes project directory → skip episode (path traversal guard)',
        );
        continue;
      }

      let prose: string;
      try {
        prose = decodeFileToUtf8(await readFile(resolvedContentPath));
      } catch {
        logger.warn(
          { projectPath, episodeId: ep.id, contentFile },
          'runBackfill: chapter prose unreadable → skip episode',
        );
        continue;
      }
      episodes.push({
        episodeId: ep.id,
        prose,
        draftSha256: createHash('sha256').update(prose, 'utf8').digest('hex'),
      });
    }

    if (episodes.length === 0) {
      return {
        ok: false,
        reason: '项目无可补提取的旧章正文（无 episode / 无 chapter / 无 prose 文件）',
      };
    }

    const BACKFILL_PROGRESS_SCHEMA_VERSION = 'v1';
    const extractionAssignment = resolveTaskModel('extraction');
    const extractionThinking = assignmentThinkingControl(extractionAssignment);
    const extractionRef = assignmentModelRef(extractionAssignment);
    const extractionFallbacks = assignmentFallbackChain(extractionAssignment);
    const backfillContextKey = `${BACKFILL_PROGRESS_SCHEMA_VERSION}:${extractionRef?.keyId ?? 'default'}:${extractionRef?.modelId ?? 'default'}`;
    const BACKFILL_EPISODE_CAP = 20;
    const totalEpisodeCount = episodes.length;
    const progressFilePath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'world-backfill-progress.json',
    );
    const loadLocalBackfillProgress = (): Record<
      string,
      { draftSha256: string; contextKey?: string; updatedAt: number }
    > => {
      try {
        if (!existsSync(progressFilePath)) return {};
        const rawProgress = readFileSync(progressFilePath, 'utf8');
        const parsedProgress = JSON.parse(
          rawProgress.charCodeAt(0) === YAML_BOM ? rawProgress.slice(1) : rawProgress,
        ) as {
          contextKey?: string;
          episodes?: Record<
            string,
            { draftSha256?: string; contextKey?: string; updatedAt?: number }
          >;
        };
        if (
          !parsedProgress ||
          typeof parsedProgress.episodes !== 'object' ||
          !parsedProgress.episodes
        )
          return {};
        const fileContextKey =
          typeof parsedProgress.contextKey === 'string' ? parsedProgress.contextKey : undefined;
        const map: Record<string, { draftSha256: string; contextKey?: string; updatedAt: number }> =
          {};
        for (const [epId, entry] of Object.entries(parsedProgress.episodes)) {
          if (entry && typeof entry.draftSha256 === 'string') {
            const entryCtx =
              typeof entry.contextKey === 'string' ? entry.contextKey : fileContextKey;
            map[epId] = {
              draftSha256: entry.draftSha256,
              ...(entryCtx ? { contextKey: entryCtx } : {}),
              updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
            };
          }
        }
        return map;
      } catch {
        return {};
      }
    };
    const saveLocalBackfillProgress = (
      completedEntries: Array<{ episodeId: string; draftSha256: string }>,
    ): void => {
      if (completedEntries.length === 0) return;
      try {
        assertProjectPersistenceWritable(projectPath);
        const current = loadLocalBackfillProgress();
        const now = Date.now();
        for (const item of completedEntries) {
          current[item.episodeId] = {
            draftSha256: item.draftSha256,
            contextKey: backfillContextKey,
            updatedAt: now,
          };
        }
        mkdirSync(path.dirname(progressFilePath), { recursive: true });
        atomicWriteFileSync(
          progressFilePath,
          JSON.stringify(
            { version: 1, contextKey: backfillContextKey, episodes: current },
            null,
            2,
          ),
        );
      } catch (err) {
        logger.warn(
          { projectPath, err: err instanceof Error ? err.message : String(err) },
          'runBackfill: failed to persist world-backfill-progress.json (best-effort)',
        );
      }
    };

    const planPort = options?.force
      ? undefined
      : (options?.planWorldBackfill ?? planWorldBackfillOpt ?? nativeDialogue?.planWorldBackfill);
    const publishGen = options?.publishWorldGeneration ?? publishWorldGenerationOpt;
    let episodesToProcess: Array<BackfillInput['episodes'][number] & { draftSha256: string }> = [];
    let episodesCapped = 0;

    if (planPort) {
      const gapPlan = await planPort(projectPath, { limit: BACKFILL_EPISODE_CAP });
      const episodeById = new Map(episodes.map((ep) => [ep.episodeId, ep]));
      for (const planned of gapPlan.gaps) {
        const diskEp = episodeById.get(planned.episodeId);
        if (diskEp) {
          episodesToProcess.push({
            episodeId: diskEp.episodeId,
            prose: diskEp.prose,
            draftSha256: diskEp.draftSha256,
          });
        }
        if (episodesToProcess.length >= BACKFILL_EPISODE_CAP) break;
      }
      const totalPendingFromPlan = Math.max(
        gapPlan.gaps.length,
        gapPlan.scannedEpisodes - gapPlan.completeCount,
      );
      episodesCapped = Math.max(0, totalPendingFromPlan - episodesToProcess.length);
    } else if (options?.force) {
      episodesToProcess = episodes.slice(0, BACKFILL_EPISODE_CAP);
      episodesCapped = Math.max(0, episodes.length - episodesToProcess.length);
    } else {
      const localProgress = loadLocalBackfillProgress();
      const pendingEpisodes = episodes.filter((ep) => {
        const entry = localProgress[ep.episodeId];
        return (
          !entry || entry.draftSha256 !== ep.draftSha256 || entry.contextKey !== backfillContextKey
        );
      });
      episodesToProcess = pendingEpisodes.slice(0, BACKFILL_EPISODE_CAP);
      episodesCapped = Math.max(0, pendingEpisodes.length - episodesToProcess.length);
    }

    if (episodesToProcess.length === 0) {
      return { ok: true, episodesProcessed: 0, episodesWritten: 0, totalPatches: 0 };
    }

    let sceneGraph: SceneGraph | undefined;
    if (obj.scene_graph && typeof obj.scene_graph === 'object') {
      const sgResult = sceneGraphSchema.safeParse(obj.scene_graph);
      if (sgResult.success) sceneGraph = sgResult.data;
      else
        logger.warn(
          { err: sgResult.error.message, projectPath },
          'runBackfill: scene_graph safeParse failed → extractor gets empty graph',
        );
    }

    const writeWorldEvents: WorldWriter = async (req: WriteWorldStateRequest) => {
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

    try {
      const processedDraftHashes = new Map(
        episodesToProcess.map((ep) => [ep.episodeId, ep.draftSha256]),
      );
      const result = await backfillWorldState(
        { episodes: episodesToProcess, ...(sceneGraph !== undefined ? { sceneGraph } : {}) },
        {
          generate: (msgs, sys, tls, abortSignal, opts) =>
            generateImpl(msgs, sys, tls, abortSignal, { ...opts, sessionId: parentSessionId }),
          writeWorldEvents,
          ...(publishGen ? { publishWorldGeneration: publishGen } : {}),
          onEpisodeCompleted: (ep) => {
            const sha = processedDraftHashes.get(ep.episodeId);
            if (sha) saveLocalBackfillProgress([{ episodeId: ep.episodeId, draftSha256: sha }]);
          },
          ...(extractionRef ? { modelRef: extractionRef } : {}),
          ...(extractionThinking ? { thinking: extractionThinking } : {}),
          ...(extractionFallbacks?.length ? { fallbacks: extractionFallbacks } : {}),
          taskType: 'extraction' as const,
          signal,
        },
      );
      const writeErrorEpisodeIds = new Set(result.writeErrors.map((w) => w.episodeId));
      saveLocalBackfillProgress(
        result.episodes
          .filter(
            (ep) =>
              !ep.skipped &&
              ep.allAxesSucceeded !== false &&
              ep.generation?.published !== false &&
              !writeErrorEpisodeIds.has(ep.episodeId),
          )
          .map((ep) => ({
            episodeId: ep.episodeId,
            draftSha256: processedDraftHashes.get(ep.episodeId) ?? '',
          }))
          .filter((item) => item.draftSha256.length > 0),
      );

      const hasWriteErrors = result.writeErrors.length > 0;
      const noWrites = result.episodesWritten === 0 && result.episodesProcessed > 0;
      const capped = episodesCapped > 0;
      const reasons: string[] = [];
      if (hasWriteErrors) reasons.push(`${result.writeErrors.length} write errors (see logs)`);
      if (capped) {
        reasons.push(
          `backfilled ${result.episodesWritten} of ${totalEpisodeCount} episodes (cap ${BACKFILL_EPISODE_CAP}, ${episodesCapped} remaining — re-run to continue)`,
        );
      }

      const writtenEpisodeIds = result.episodes
        .filter((ep) => !ep.skipped)
        .map((ep) => ep.episodeId);
      let summariesMaterialized = 0;
      const summaryFailed: Array<{ episodeId: string; error: string }> = [];
      const materializeTool = registry.get('materialize_chapter_summary');
      if (materializeTool === undefined) {
        logger.warn(
          { projectPath },
          'runBackfill: materialize_chapter_summary tool not registered → summary rebuild pass skipped',
        );
      } else {
        for (const episodeId of writtenEpisodeIds) {
          try {
            const res = await executeChainToolCall({
              tool: materializeTool,
              toolId: 'materialize_chapter_summary',
              params: { episodeId },
              ctx: { projectPath, sessionId: parentSessionId, abort: signal },
              grant: { workflowId: 'chapter-chain', stage: 'chapter-summary' },
            });
            const meta = res.metadata as { ok?: boolean; error?: string } | undefined;
            if (meta?.ok === true) summariesMaterialized += 1;
            else {
              const msg = meta?.error ?? 'materialize failed (no error surfaced)';
              logger.warn(
                { projectPath, episodeId, err: msg },
                'runBackfill: chapter summary materialize failed — continuing batch',
              );
              summaryFailed.push({ episodeId, error: msg });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              { projectPath, episodeId, err: msg },
              'runBackfill: chapter summary materialize threw — continuing batch',
            );
            summaryFailed.push({ episodeId, error: msg });
          }
        }
      }

      return {
        ok: result.episodesWritten > 0 && !hasWriteErrors,
        episodesProcessed: result.episodesProcessed,
        episodesWritten: result.episodesWritten,
        totalPatches: result.totalPatches,
        ...(materializeTool !== undefined ? { summariesMaterialized } : {}),
        ...(summaryFailed.length > 0 ? { summaryFailed } : {}),
        ...(noWrites || hasWriteErrors || capped ? { degraded: true } : {}),
        ...(reasons.length > 0 ? { reason: reasons.join('；') } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: msg, projectPath },
        'runBackfill: backfillWorldState threw → graceful {ok:false}',
      );
      return { ok: false, reason: `backfill 执行失败：${msg}` };
    }
  };
};
