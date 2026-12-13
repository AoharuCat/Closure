import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import path from 'node:path';
import { getSession } from '../../agent/session';
import { assertProjectPersistenceWritable } from '../../agent/sessionTranscriptSink';
import { registry } from '../../tool/registry';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import type {
  ChapterChainProjectInput,
  ReExtractChapterResult,
  SceneGraph,
  WriteWorldStateRequest,
} from '@closure/shared-contracts';
import {
  assembleChapterChainArtifacts,
  episodeOutlinesSchema,
  novelSchema,
  resolveChapterIdForEpisode,
  resolveEpisodeIdForChapter,
  sceneGraphSchema,
  selectScenesForEpisode,
  stripChapterFrontmatter,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import * as yaml from 'yaml';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import { runChain, summarizeRunSnapshot } from '../chainRunner';
import { buildExtractionSegment } from '../../nodes/chapter-chain';
import { projectStorySyncArtifactForReExtract } from '../../nodes/story-sync-agent/settingMdBlindSync';
import { FEEDBACK_LEDGER_NODE_ID } from '../../nodes/feedback-ledger-node';
import { type LlmNodeDeps } from '../../nodes/llm-node';
import { backfillWorldState, type BackfillInput } from '../../nodes/world-state-backfill';
import { type WorldWriter } from '../../nodes/world-extractor-node';
import { recountDraftWordCount } from '../../nodes/chapter-nodes';
import { writeLintChapterLedger } from '../../lint/lintLedger';
import { projectCharacterGraphEdges, runArcAuditPostSettle } from '../../tool/write-chapter';
import { ChainAbortedError, type RunSnapshot } from '../../contracts/run';
import { YAML_BOM } from './eventsAndGuards';
import type { WorkflowRuntime, WorkflowRuntimeContext } from './types';

export function createBackfillAndReExtractRuntime(ctx: WorkflowRuntimeContext) {
  const { options, generateImpl, nativeDialogue, planWorldBackfillOpt, publishWorldGenerationOpt } =
    ctx;

  const methods: Pick<WorkflowRuntime, 'runBackfill' | 'reExtractChapter'> = {
    async runBackfill(parentSessionId, options) {
      const signal = options?.abort ?? new AbortController().signal;
      const session = getSession(parentSessionId);
      if (!session) {
        return { ok: false, reason: 'session not found' };
      }
      const projectPath = session.projectPath;

      // ── 1. 读 project.yaml（mirror diagnose-impacts loadDiagnoseProjectInput / write-chapter loadChainProjectInput）──
      // BOM-strip + malformed yaml → graceful {ok:false, reason}（不崩，diagnose_impacts 继续 degrade）。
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
      const bomStripped = raw.charCodeAt(0) === YAML_BOM ? raw.slice(1) : raw;
      let parsed: unknown;
      try {
        parsed = yaml.parse(bomStripped);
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
        if (!chapterId) continue; // episode 无对应已注册章 → 跳过（未写 / 映射失败）
        const chapter = novelChapters.find((ch) => ch.id === chapterId);
        if (!chapter) continue;
        // sections[0].content_file（相对路径，如 'chapters/ch_001.md'，mirror acceptChapterCandidateCore）。
        // BMad CR Fix 7（E4 多 section 核实）：acceptChapterCandidateCore（chapter-integration.ts:163）canonical
        // 写入路径也只读写 sections[0]——单 section 是当前规范。chapterSchema.sections 允许多个（z.array），
        // 但 producer（accept 写入）只产 sections[0]，故 reader 只读 sections[0] 对齐 canonical pattern。
        // 若未来 producer 支持多 section 写入，此处改读全 sections prose 拼接。
        const section = chapter.sections[0];
        const contentFile =
          typeof section?.content_file === 'string' ? section?.content_file : undefined;
        if (!contentFile || contentFile.length === 0) continue;

        // BMad CR Fix 2（E3 路径穿越）：readFile 前校验 contentFile 不逃逸 projectPath（mirror shell
        // pathGuard.ts assertWithinProject 的 lexical 等价——agent 包无 pathGuard 依赖，inline path.resolve
        // + startsWith projectPath 检查）。content_file 源自 project.yaml（非用户直传），但 project.yaml
        // 可被手编/外部工具写入 `../`，故防御性校验。越界 → skip episode + warn（不崩）。
        const resolvedProjectPath = path.resolve(projectPath);
        const resolvedContentPath = path.resolve(resolvedProjectPath, contentFile);
        const withinProject =
          resolvedContentPath === resolvedProjectPath ||
          resolvedContentPath.startsWith(resolvedProjectPath + path.sep);
        if (!withinProject) {
          logger.warn(
            { projectPath, contentFile, resolvedContentPath, episodeId: ep.id },
            'runBackfill: content_file escapes project directory → skip episode (path traversal guard)',
          );
          continue;
        }

        let prose: string;
        try {
          // 读侧归一单源（多 OS R3 / FS#15 同类点，check 批补）：runBackfill 章 prose 与
          // reExtractChapter 同走 decodeFileToUtf8——外部 CRLF/GBK 存盘不把 `\r`/乱码带进
          // 提取 prompt；app 恒写 LF 的常态路径字节不变（strict UTF-8 + LF 归一 = 恒等）。
          prose = decodeFileToUtf8(await readFile(resolvedContentPath));
        } catch {
          // prose 文件不在磁盘（已删 / 未生成）→ 跳过该 episode（不崩）。
          logger.warn(
            { projectPath, episodeId: ep.id, contentFile },
            'runBackfill: chapter prose unreadable → skip episode',
          );
          continue;
        }
        const draftSha256 = createHash('sha256').update(prose, 'utf8').digest('hex');
        episodes.push({ episodeId: ep.id, prose, draftSha256 });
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
            version?: number;
            contextKey?: string;
            episodes?: Record<
              string,
              { draftSha256?: string; contextKey?: string; updatedAt?: number }
            >;
          };
          if (
            !parsedProgress ||
            typeof parsedProgress.episodes !== 'object' ||
            parsedProgress.episodes === null
          )
            return {};
          const fileContextKey =
            typeof parsedProgress.contextKey === 'string' ? parsedProgress.contextKey : undefined;
          const map: Record<
            string,
            { draftSha256: string; contextKey?: string; updatedAt: number }
          > = {};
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
      let episodesToProcess: Array<BackfillInput['episodes'][number] & { draftSha256: string }> =
        [];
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
            !entry ||
            entry.draftSha256 !== ep.draftSha256 ||
            entry.contextKey !== backfillContextKey
          );
        });
        episodesToProcess = pendingEpisodes.slice(0, BACKFILL_EPISODE_CAP);
        episodesCapped = Math.max(0, pendingEpisodes.length - episodesToProcess.length);
      }

      if (episodesToProcess.length === 0) {
        return {
          ok: true,
          episodesProcessed: 0,
          episodesWritten: 0,
          totalPatches: 0,
        };
      }

      // ── 3. scene_graph（extractor 经 selectScenesForEpisode 按 episodeId 精选本章场）──
      let sceneGraph: import('@closure/shared-contracts').SceneGraph | undefined;
      if (obj.scene_graph && typeof obj.scene_graph === 'object') {
        const sgResult = sceneGraphSchema.safeParse(obj.scene_graph);
        if (sgResult.success) {
          sceneGraph = sgResult.data;
        } else {
          logger.warn(
            { err: sgResult.error.message, projectPath },
            'runBackfill: scene_graph safeParse failed → extractor gets empty graph',
          );
        }
      }

      // ── 4. 组装 BackfillDeps（mirror createChapterChainNodes chapter-chain.ts:148-172 generate/writer 装配）──
      // generate = generateImpl（runtime scope 闭包变量，mirror runChapterChain :859 传 generateImpl 给 createChapterChainNodes）。
      // writeWorldEvents = mirror chapter-chain.ts:158 writer（registry.get('write_world_events').execute，
      // handler 从 projectPath 解析 projectId）。runBackfill 无 child session，用 parent session 的 projectPath/id。
      // BMad CR Fix 1（E1 静默假成功）：tool 未注册时 **throw**（非静默 return），让 backfillWorldState 的
      // per-write try/catch（world-state-backfill.ts:227）捕获 → writeErrors 记录 → ok:false 反映写失败
      // （消「写了 0 条但 ok:true」的假成功）。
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

      // ── 5. 跑 backfillWorldState + 返摘要（context isolation——不灌全 writes，只汇总计数）──
      // TODO（跨层 orphan clean）：resetWorldStateForBackfill（worldStateBackfill.ts:47，shell db 函数）清
      // 已删 episode 的残留 slices。agent runtime 无直 db 访问（spec agent-tools.md「agent 是纯编排层」），
      // V1 靠 per-slice 幂等（同 slice.id 替换）免重复累积。orphan clean 需新 IPC 或 shell db 访问层接线，
      // 非本 backfill 接线 scope（design §3 标「caller 调 resetWorldState 先清」——caller = shell 侧入口）。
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
        // 仅记录全部 5 轴提取成功、实际成功落表且无写错误、未发布失败的章节进度，确保中途第 K 章报错/断网重跑直接从第 K 章接着跑。
        const writeErrorEpisodeIds = new Set(result.writeErrors.map((w) => w.episodeId));
        const succeededForProgress = result.episodes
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
          .filter((item) => item.draftSha256.length > 0);
        saveLocalBackfillProgress(succeededForProgress);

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

        // ── 5b. Story 8.1 Step 6：summary 重建 pass（重提取后逐 episode 物化，design §8）──
        // reset 语义下 checkpoint+summary 已被 resetWorldState 清空（shell 侧），重提取落表后此处对
        // **本次落表的 episodes**（!skipped = merge 产出了 writes → 有 slices）逐个 materialize（幂等
        // upsert + 机会式 checkpoint）。mirror writeWorldEvents 装配（registry.get + execute，ctx 同源）。
        // - 工具未注册（旧 wiring）→ warn 跳过整段且不加字段——返回形状零变（零回归）。
        // - handler never-throws（失败进 metadata.ok:false 非异常）——成功判定读 metadata（E1「静默假
        //   成功」教训：不把 metadata.ok:false 计成 materialized）；throw 只覆盖传输层异常。
        // - per-episode 容错：单章失败 warn 继续，不中断整批。
        // - summary 是二级 DERIVED 缓存：其失败**不**翻 ok/degraded/reason（重提取本体成功即 ok，
        //   diagnose_impacts 的成功门不被摘要缓存拖累），只经 additive 字段 summariesMaterialized /
        //   summaryFailed 透传给 caller。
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
              if (meta?.ok === true) {
                summariesMaterialized += 1;
              } else {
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
    },

    async reExtractChapter(parentSessionId, options): Promise<ReExtractChapterResult> {
      const signal = options?.abort ?? new AbortController().signal;
      const session = getSession(parentSessionId);
      if (!session) {
        return { ok: false, reason: 'session not found' };
      }
      const projectPath = session.projectPath;
      const chapterId = options.chapterId;

      // ── 1. 读 project.yaml（mirror runBackfill：BOM-strip + malformed → graceful）──
      let raw: string;
      try {
        raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8');
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath },
          'reExtractChapter: project.yaml unreadable',
        );
        return { ok: false, reason: 'project.yaml 不可读', chapterId };
      }
      const bomStripped = raw.charCodeAt(0) === YAML_BOM ? raw.slice(1) : raw;
      let parsed: unknown;
      try {
        parsed = yaml.parse(bomStripped);
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath },
          'reExtractChapter: project.yaml malformed yaml',
        );
        return { ok: false, reason: 'project.yaml 格式损坏', chapterId };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, reason: 'project.yaml 内容无效', chapterId };
      }
      const obj = parsed as Record<string, unknown>;

      // ── 2. chapterId → episodeId 反向映射（canonical 链取反单源，mirror mentionLedgerDegrade）──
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

      // ── 3. 读章正文（sections[0].content_file canonical，fallback chapters/<id>.md；路径穿越 guard）──
      // mirror runBackfill Fix 7（单 section canonical pattern）+ mentionLedgerDegrade 章文件约定。
      const section = chapter.sections[0];
      const contentFile =
        typeof section?.content_file === 'string' && section.content_file.length > 0
          ? section.content_file
          : `chapters/${chapterId}.md`;
      const resolvedProjectPath = path.resolve(projectPath);
      const resolvedContentPath = path.resolve(resolvedProjectPath, contentFile);
      const withinProject =
        resolvedContentPath === resolvedProjectPath ||
        resolvedContentPath.startsWith(resolvedProjectPath + path.sep);
      if (!withinProject) {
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
        // 读侧归一单源（多 OS task R3 / FS#15）：buffer → decodeFileToUtf8（BOM/UTF-16/GBK 检测 +
        // CRLF/单 CR 归一 LF）。frontmatter 解析面本就容忍 CRLF，此处归一读侧消 `\r` 残留进 prose；
        // app 恒写 LF 的常态路径字节不变。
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
      // frontmatter（order 登记载体）不是正文——stripChapterFrontmatter 还原 E 段消费形态
      //（链上 draft.initial.text 是纯正文）。无 frontmatter 的历史 body-only 章原样（零行为变化）。
      const prose = stripChapterFrontmatter(fileRaw);
      if (prose.trim().length === 0) {
        return {
          ok: false,
          reason: '章正文为空（剥 frontmatter 后无内容）——无可提取',
          chapterId,
          episodeId,
        };
      }

      // ── 4. initialArtifacts（assemble 基底 + draft.initial 覆写 + E 段 optional 源注入）──
      // assemble 产 scene_graph/chapter_brief_input{episodeId}/promise_registry/emotion_curve/
      // episode_outlines 等（全部防御性 safeParse）；E 段 required keys = draft.initial + scene_graph
      //（world-extractor/promise/arc/mention），其余 optional 源缺省节点内 graceful 降级。
      // asset_cards / outline_phases mirror write_chapter post-assemble 注入（emotion-verify τ 映射 /
      // arc-emergence 候选可选源）。promise_registry 取 project.yaml 现值——重提取语境下含本章前次
      // 登记（自然键 upsert 幂等覆盖，W0-2；emergence 段 2 另经 query_promise 对照避重复）。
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
        if (projectedEdges.length > 0) {
          initialArtifacts.character_graph_edges = projectedEdges;
        }
      }

      // Wave 2 / #44 #45：缺持久化 scene_graph（或本章尚无持久化分场）时，仅在独立重提取语境下按集大纲安全回退
      // 时间窗（绝不回退为写前伪分场 `auto-ep-scene-*`），确保已落盘历史章节 E 段重提取与 storyTime 漂移校验可用。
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
        const fallbackNode = {
          id: `reextract-ep-window-${episodeId}`,
          episodeId,
          title: epOutline?.title || chapter.title || episodeId,
          summary: epOutline?.summary || epOutline?.core_event || epOutline?.purpose || '',
          storyTime: epIndex,
          presentationOrder: { chapter: epIndex, pos: 0 },
          role: 'core-anchor' as const,
          lineTags: [fallbackLineId],
        };
        initialArtifacts['scene_graph'] = {
          nodes: [...(existingSceneGraph?.nodes ?? []), fallbackNode],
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

      // ── 5. E 段链装配（单源工厂）+ runChain 驱动 ──
      // generate 走 lane:'background' 包装（mirror runChapterChain 装配——runBackfill 裸 generateImpl
      // 无 lane 是已知欠账，新入口不复制）。writeWorldEvents mirror runBackfill Fix 1：工具未注册 →
      // throw（per-write catch 记 worldWriteErrors → ok:false，消静默假成功）。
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
        // 09-12 usage-panel：taskType = extraction 档（无条件携带——计量标注不随档位配置缺席）。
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
      // feedback-ledger（E10）filter：三输入含环终态 review.latest/completeness——重提取语境（链外
      // standalone）不存在，falsy 守卫跳过语义正确但节点在场徒增噪声；本段 = E1-E9。
      // Wave 2 / #44 #45：透传已注入的 publishWorldGenerationOpt（与主链 E 段同源发布世代）。
      const chain = buildExtractionSegment({
        llmDeps,
        writeWorldEvents,
        ...(publishWorldGenerationOpt ? { publishWorldGeneration: publishWorldGenerationOpt } : {}),
        projectPath,
        sessionId: parentSessionId,
      }).filter((n) => n.id !== FEEDBACK_LEDGER_NODE_ID);

      let snapshot: RunSnapshot;
      try {
        snapshot = await runChain(
          { chain, initialArtifacts, requirement: episodeId },
          { generate: generateImpl, sessionContext: session, signal },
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
        // blocked（required artifact 缺——装配 bug 级）/ error（E 节点 error artifact 中断）。E 段节点
        // 多数 graceful（增强节点空 artifact 不破链），走到 error 的是 write 类硬失败——如实上报。
        const reason =
          snapshot.status === 'blocked'
            ? 'E 段依赖缺失（blocked——装配级问题）'
            : 'E 段节点失败（error）——衍生状态未完整刷新，可重试重提取';
        return { ok: false, reason, chapterId, episodeId, errors: snapshot.errors ?? [] };
      }

      // ── 6. 统计 + story.sync 投影（context isolation：只汇总计数 + 反哺 patches，不灌全 artifacts）──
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
        // runBackfill Fix 1 同款：writeErrors 非空 → ok:false（写了部分但如实反映失败，非假成功）。
        ok: worldWriteErrors === 0,
        ...(worldWriteErrors > 0
          ? {
              reason: `${worldWriteErrors} 个 world-state slice 写入失败（详见日志）——可重试重提取`,
            }
          : {}),
        chapterId,
        episodeId,
        wordCount: recountDraftWordCount(prose),
        stats: {
          worldWrites: Array.isArray(worldEvents?.writes) ? worldEvents!.writes!.length : 0,
          worldPatches:
            typeof worldEvents?.totalPatches === 'number' ? worldEvents.totalPatches : 0,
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
      if (projectedStorySync) {
        result.storySync = projectedStorySync;
      }
      if (result.ok && !signal.aborted) {
        try {
          await writeLintChapterLedger({
            projectPath,
            chapterId,
            text: prose,
          });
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
        try {
          await runArcAuditPostSettle({
            summary: summarizeRunSnapshot(snapshot),
            ctx: { projectPath, sessionId: parentSessionId, abort: signal },
            episodeId,
            episodeOutlines,
            sceneGraph: initialArtifacts['scene_graph'] as SceneGraph | undefined,
            outlinePhases: initialArtifacts.outline_phases,
            storyUnits: initialArtifacts.story_units,
          });
        } catch (err) {
          logger.warn(
            {
              projectPath,
              chapterId,
              episodeId,
              err: err instanceof Error ? err.message : String(err),
            },
            'reExtractChapter: runArcAuditPostSettle failed (best-effort continue)',
          );
        }
      }

      logger.info(
        {
          projectPath,
          chapterId,
          episodeId,
          ok: result.ok,
          stats: result.stats,
          hasStorySync: result.storySync !== undefined,
        },
        'reExtractChapter: standalone E-segment rerun completed',
      );
      return result;
    },
  };

  return { methods };
}
