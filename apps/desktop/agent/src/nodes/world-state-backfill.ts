import { createHash } from 'node:crypto';
import type {
  GenerateFallbackEntry,
  SceneGraph,
  ThinkingControl,
  WorldGenerationAxisOutcomes,
} from '@closure/shared-contracts';
import {
  mergeWorldEvents,
  type AxisExtraction,
  type MergedWorldWrite,
  type PerAxisEvents,
} from './world-state-merge';
import {
  createWorldExtractorNode,
  worldGenerationAnnotationCandidates,
  worldAxisOutcomeEntryFor,
  type AxisExtractionWithOutcome,
  type WorldGenerationPublisher,
  type WorldWriter,
} from './world-extractor-node';
import type { GenerateFn, LlmNodeDeps } from './llm-node';
import type { AgentNode, NodeRunInput, RunSnapshot } from '../contracts/run';
import type { WorldPatchAxis } from '@closure/shared-contracts';
import { logger } from '../logger';

// TODO（Phase 2 ripple-diagnosis 接线）：磁盘 → episode → prose 解析 + resetWorldState 触发
// 本模块的 backfillWorldState(input, deps) 接受**已解析**的 episode prose（caller 从磁盘读好）。
// 完整的「项目磁盘 → episode→chapter 映射 → prose 读取 → resetWorldState → backfill」orchestrator
// 属 Phase 2 ripple-diagnosis 节点（或 leader 侧诊断 precheck），因为：
// 1. **generate fn 来源**：extractor 需要 LLM generate。Phase 2 诊断节点有 generate deps（mirror
//    completeness-verify-node / Reader-Audit composite 节点的 deps 注入），自然能传给本函数。
// 2. **project 上下文**：诊断节点经 RunSnapshot.artifacts 已有 scene_graph；episode→chapter 映射
//    （resolveChapterIdForEpisode，chapter-integration.ts:231）+ chapters/*.md prose 读取在该层
//    组装（或经 scene_graph_read / chapter_read tool）。
// 3. **resetWorldState 触发**：shell db 函数，诊断节点经 write_world_events builtin 通道（registry）
//    无法直接调 resetWorldState；需 Phase 2 加一个 IPC 或在诊断前置检查（shell 侧）调。
//
// 拿不准的地方不瞎猜产坏 events：本核心函数只接受已解析的 episode prose + episodeId（机械组装），
// 不做磁盘解析推断。caller 保证 episodeId 与 prose 对齐（同一章）。

export type { WorldGenerationPublisher } from './world-extractor-node';

/** 5 轴顺序（mirror chapter-chain.ts CHAPTER_CHAIN_NODE_IDS 物理串行序）。 */
const BACKFILL_AXES: readonly WorldPatchAxis[] = [
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
];

/** 单个旧章的补提取输入（caller 从磁盘解析好）。 */
export interface BackfillEpisodeInput {
  /** 本章 episode id（稳定 slice.id 前缀 `${episodeId}:${storyTime}`；空串 → merge 返 [] 不写）。 */
  episodeId: string;
  /** 本章正文 prose（从 chapters/{chapterId}.md 读取）。空串 → extractor 产空 extraction。 */
  prose: string;
}

/** 补提取总输入。 */
export interface BackfillInput {
  /** 待补提取的旧章集合（已解析 episodeId + prose）。按 episode.index 升序传以保 storyTime 序。 */
  episodes: BackfillEpisodeInput[];
  /**
   * 项目级 scene_graph（所有 episode 共享；extractor 经 selectScenesForEpisode 按 episodeId 精选本章场）。
   * 缺省 → extractor 拿空 sceneGraph（prompt 注入「未提供」提示，仍能从 prose 提取，storyTime 退 0）。
   */
  sceneGraph?: SceneGraph;
}

/** 补提取 deps（mirror chapter-chain.ts llmDeps + writer 装配）。 */
export interface BackfillDeps {
  /** LLM 生成函数（createWorldExtractorNode 用）。 */
  generate: GenerateFn;
  /** 模型引用（optional，同 createLlmNode deps）。 */
  modelRef?: { keyId: string; modelId: string };
  /** S4b：档位思考策略（extraction assignment 整体，与 modelRef 同源）。 */
  thinking?: ThinkingControl;
  /** 09-12 子2 fallback chains（H2 透传面）：extraction 档回退链 → extractor 节点。 */
  fallbacks?: GenerateFallbackEntry[];
  /**
   * 09-12 usage-panel：任务档位/流程标签（workflow 装配传 'extraction'——与路由同
   * slot 名；透传 LlmNodeDeps.taskType 进 generate opts → ledger task_type 列）。
   */
  taskType?: string;
  /** 链段 abort 信号（optional，缺省建永不 abort controller，同 createLlmNode）。 */
  signal?: AbortSignal;
  /**
   * 世界状态写入器（mirror WorldWriter / chapter-chain.ts writeWorldEvents 装配）。
   * 生产：caller 注入「调 write_world_events builtin」（registry.get('write_world_events')）。
   * 缺省 → 只产 writes 摘要不落表（graceful，同 world-merge-node 测试用 / 工具未注册）。
   */
  writeWorldEvents?: WorldWriter;
  /**
   * task2 S4/F6 整章生成 publisher（可选）：注入 → per-episode envelope 单口发布（`{generation,
   * writes}` 整章替换 + 轴结局门 + 零事件合法发布语义）；缺省 → legacy per-write 落表（零回归）。
   * S6 durable 缺口游标以 shell generation 行为凭——publisher 路径下失败/零事件也产 durable 行。
   */
  publishWorldGeneration?: WorldGenerationPublisher;
  /** 单章全部 5 轴成功提取并完成落表后回调（用于增量落盘进度，中途第 15 章断网时保留 1..14 章进度）。 */
  onEpisodeCompleted?: (episode: BackfillEpisodeResult) => void;
}

/** 单个 episode 补提取结果。 */
export interface BackfillEpisodeResult {
  episodeId: string;
  /** merge 产出的 writes（每个 = 一个 slice 的 storyTime + patch 数 + subject 数）。 */
  writes: MergedWorldWrite[];
  /** merge 是否跳过（episodeId 空串 / 全空 patches → writes=[]）。 */
  skipped: boolean;
  /** 跳过/失败原因（skipped=true 或 error 时填）。 */
  reason?: string;
  /** 本章 5 轴提取是否全部成功（任一轴网络/解析报错降级为 failed 则为 false，供断点续传判定不误标完成）。 */
  allAxesSucceeded?: boolean;
  /**
   * task2 S4/F6 整章生成结局（publisher 注入时填）：published=true 含零事件合法发布；
   * failed/rejected = durable 行已记、membership 未动（诚实失败 ≠ 成功零事件）。
   */
  generation?: {
    published: boolean;
    generation?: number;
    generationStatus?: 'published' | 'failed' | 'rejected';
    detail?: string;
  };
}

/** 补提取总结果。 */
export interface BackfillResult {
  /** 处理的 episode 数（含跳过/失败的）。 */
  episodesProcessed: number;
  /** 有 writes 落表的 episode 数（非 skipped）。 */
  episodesWritten: number;
  /** 总 writes 数（跨 episode）。 */
  totalWrites: number;
  /** 总 patches 数（跨 writes）。 */
  totalPatches: number;
  /** 总 subjects 数（跨 writes）。 */
  totalSubjects: number;
  /** 逐 episode 结果。 */
  episodes: BackfillEpisodeResult[];
  /** 写入失败的 slice + 错误（writer 抛错时记；不崩，继续下一 write，mirror world-merge-node）。 */
  writeErrors: Array<{ episodeId: string; sliceId: string; error: string }>;
}

/**
 * 对旧章正文批量跑 5 轴 world-state 提取 + merge + 写表（standalone，chain 外）。
 *
 * 流程（per episode）：
 *  1. 构造 minimal RunSnapshot artifacts：`draft.initial={text: prose}` + `scene_graph` + `chapter_brief_input={episodeId}`。
 *     —— mirror extractor buildPrompt 读取的 3 artifact key（world-extractor-node.ts:232-241）。
 *  2. 5 轴顺序跑 createWorldExtractorNode(axis)（物理串行，mirror chapter-chain feedback-api-concurrency-no-parallel）。
 *  3. mergeWorldEvents(perAxis, episodeId) → MergedWorldWrite[]（机械组装，纯函数）。
 *  4. 逐 write 调 writeWorldEvents（若注入）；单 write 失败不崩（记 writeErrors 续跑，mirror world-merge-node）。
 *
 * **幂等**：重跑同 episode 产同 slice.id（`episodeId:storyTime`）→ insertWorldSlice(source='derived')
 * 替换不累积。全量 clean（orphan slices）caller 调 resetWorldState 先清。
 *
 * **graceful**：
 * - episodeId 空串 → merge 返 [] → skipped=true（CR-2 mirror，避 'unknown:storyTime' 跨章撞）。
 * - prose 空串 → extractor 产空 extraction（LLM 拿空 draftText）→ merge CR-E8 跳空组 → writes=[] skipped。
 * - writer 未注入 → 只产 writes 摘要（totalWrites 计数，但不落表）。
 *
 * @param input 旧章集合 + scene_graph。
 * @param deps  generate + writer。
 * @returns     总结果（逐 episode writes + 汇总计数 + writeErrors）。
 */
export async function backfillWorldState(
  input: BackfillInput,
  deps: BackfillDeps,
): Promise<BackfillResult> {
  const { episodes, sceneGraph } = input;
  const result: BackfillResult = {
    episodesProcessed: 0,
    episodesWritten: 0,
    totalWrites: 0,
    totalPatches: 0,
    totalSubjects: 0,
    episodes: [],
    writeErrors: [],
  };

  // 5 轴 extractor 节点（per-episode 复用同一组节点实例；buildPrompt 读 run.artifacts 故无状态）。
  const llmDeps: LlmNodeDeps = {
    generate: deps.generate,
    modelRef: deps.modelRef,
    ...(deps.thinking ? { thinking: deps.thinking } : {}),
    ...(deps.fallbacks?.length ? { fallbacks: deps.fallbacks } : {}),
    // 09-12 usage-panel：taskType 透传（未标注不占位）。
    ...(deps.taskType ? { taskType: deps.taskType } : {}),
    signal: deps.signal,
  };
  const extractorNodes: Record<WorldPatchAxis, AgentNode> = {
    physical: createWorldExtractorNode('physical', llmDeps),
    cognitive: createWorldExtractorNode('cognitive', llmDeps),
    emotional: createWorldExtractorNode('emotional', llmDeps),
    relational: createWorldExtractorNode('relational', llmDeps),
    factional: createWorldExtractorNode('factional', llmDeps),
  };

  for (const ep of episodes) {
    if (deps.signal?.aborted) break;
    result.episodesProcessed += 1;
    const epResult: BackfillEpisodeResult = { episodeId: ep.episodeId, writes: [], skipped: false };

    if (!ep.episodeId) {
      epResult.skipped = true;
      epResult.reason = 'episodeId empty (avoid cross-chapter slice.id collision)';
      result.episodes.push(epResult);
      continue;
    }

    // 构造 minimal RunSnapshot（extractor buildPrompt 读 draft.initial.text + scene_graph + chapter_brief_input.episodeId）。
    const run = makeBackfillRun(ep, sceneGraph);
    // extractor 节点只读 input.run.artifacts（不读 requirement），但 NodeRunInput 类型要求 requirement。
    const nodeInput: NodeRunInput = { run, requirement: 'backfill' };

    // 5 轴物理串行提取（mirror chapter-chain 顺序驱动）。
    const perAxis: PerAxisEvents = {};
    let episodeAborted = false;
    for (const axis of BACKFILL_AXES) {
      if (deps.signal?.aborted) {
        episodeAborted = true;
        break;
      }
      const node = extractorNodes[axis];
      try {
        const nodeResult = await node.run(nodeInput);
        const artifact = nodeResult.artifact as Partial<AxisExtraction> | undefined;
        if (
          artifact &&
          typeof artifact === 'object' &&
          'storyTime' in artifact &&
          Array.isArray(artifact.patches)
        ) {
          perAxis[axis] = artifact as AxisExtraction;
        }
      } catch (err) {
        if (deps.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          episodeAborted = true;
          break;
        }
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { episodeId: ep.episodeId, axis, err: msg },
          'backfillWorldState: extractor axis threw — skipping axis (continuing episode)',
        );
      }
    }

    if (episodeAborted) {
      epResult.skipped = true;
      epResult.allAxesSucceeded = false;
      epResult.reason = 'aborted mid-episode';
      result.episodes.push(epResult);
      break;
    }

    const axisOutcomes: WorldGenerationAxisOutcomes = {
      physical: worldAxisOutcomeEntryFor(
        'physical',
        perAxis.physical as AxisExtractionWithOutcome | undefined,
      ),
      cognitive: worldAxisOutcomeEntryFor(
        'cognitive',
        perAxis.cognitive as AxisExtractionWithOutcome | undefined,
      ),
      emotional: worldAxisOutcomeEntryFor(
        'emotional',
        perAxis.emotional as AxisExtractionWithOutcome | undefined,
      ),
      relational: worldAxisOutcomeEntryFor(
        'relational',
        perAxis.relational as AxisExtractionWithOutcome | undefined,
      ),
      factional: worldAxisOutcomeEntryFor(
        'factional',
        perAxis.factional as AxisExtractionWithOutcome | undefined,
      ),
    };
    const allAxesSucceeded = BACKFILL_AXES.every(
      (axis) => axisOutcomes[axis].outcome === 'succeeded',
    );
    epResult.allAxesSucceeded = allAxesSucceeded;

    // merge 5 轴 → writes（纯函数机械组装）。
    const writes = mergeWorldEvents(perAxis, ep.episodeId);
    epResult.writes = writes;

    // ── task2 S4/F6 envelope 发布路径（publisher 注入时；单口整章替换 + 轴结局门）──
    // 全轴 succeeded + 空 writes = 合法零事件发布（撤销旧 membership）——与 legacy「空=skipped」
    // 不同语义（S4/F3：成功零事件 ≠ 失败也不 ≠ 跳过）；轴不全 → shell 记 durable failed 行
    // （S6 缺口游标以 durable 行为凭）。工具未注册（publisher 返 undefined）→ skipped graceful。
    if (deps.publishWorldGeneration) {
      const basis =
        ep.prose.length > 0
          ? { draftSha256: createHash('sha256').update(ep.prose, 'utf8').digest('hex') }
          : undefined;
      let pubWriteFailed = false;
      try {
        const annotationCandidates = worldGenerationAnnotationCandidates(perAxis, ep.episodeId);
        const summary = await deps.publishWorldGeneration({
          ...(annotationCandidates.length
            ? { sourceAnnotationCandidates: annotationCandidates }
            : {}),
          generation: {
            episodeId: ep.episodeId,
            axisOutcomes,
            ...(basis !== undefined ? { basis } : {}),
          },
          writes: writes.map((write) => ({
            slice: {
              id: write.sliceId,
              episodeId: write.episodeId,
              storyTime: write.storyTime,
              ...(write.kind !== undefined && { kind: write.kind }),
              ...(write.summary !== undefined && { summary: write.summary }),
              title: write.title,
            },
            patches: write.patches,
            subjects: write.subjects,
          })),
        });
        if (summary !== undefined) {
          epResult.generation = {
            published: summary.published,
            ...(summary.generation !== undefined ? { generation: summary.generation } : {}),
            ...(summary.generationStatus !== undefined
              ? { generationStatus: summary.generationStatus }
              : {}),
            ...(summary.detail !== undefined ? { detail: summary.detail } : {}),
          };
          if (summary.published) {
            // 零事件发布也算「落表 episode」（membership 已替换）。
            result.episodesWritten += 1;
          }
        } else {
          epResult.skipped = true;
          epResult.reason =
            'generation publisher unavailable (tool not registered / graceful absent)';
        }
      } catch (err) {
        pubWriteFailed = true;
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { episodeId: ep.episodeId, err: msg },
          'backfillWorldState: generation publication failed (membership unchanged, continuing)',
        );
        result.writeErrors.push({ episodeId: ep.episodeId, sliceId: '(generation)', error: msg });
      }
      result.totalWrites += writes.length;
      for (const write of writes) {
        result.totalPatches += write.patches.length;
        result.totalSubjects += write.subjects.length;
      }
      result.episodes.push(epResult);
      if (
        !epResult.skipped &&
        epResult.generation?.published === true &&
        !pubWriteFailed &&
        allAxesSucceeded
      ) {
        deps.onEpisodeCompleted?.(epResult);
      }
      continue;
    }

    if (writes.length === 0) {
      // merge 跳过（全空 patches / 无非空轴 / episodeId 空）—— 非错误，标 skipped。
      epResult.skipped = true;
      epResult.reason = 'merge produced no writes (empty extractions / all axes failed gracefully)';
      result.episodes.push(epResult);
      continue;
    }

    result.episodesWritten += 1;
    result.totalWrites += writes.length;
    let episodeHasWriteError = false;
    for (const write of writes) {
      result.totalPatches += write.patches.length;
      result.totalSubjects += write.subjects.length;
      // 落表（writer 未注入 → skip，只计数）。
      if (deps.writeWorldEvents) {
        try {
          await deps.writeWorldEvents({
            slice: {
              id: write.sliceId,
              episodeId: write.episodeId,
              storyTime: write.storyTime,
              ...(write.kind !== undefined && { kind: write.kind }),
              ...(write.summary !== undefined && { summary: write.summary }),
              title: write.title,
            },
            patches: write.patches,
            subjects: write.subjects,
          });
        } catch (err) {
          episodeHasWriteError = true;
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(
            { episodeId: ep.episodeId, sliceId: write.sliceId, err: msg },
            'backfillWorldState: writeWorldEvents failed for slice (continuing)',
          );
          result.writeErrors.push({ episodeId: ep.episodeId, sliceId: write.sliceId, error: msg });
        }
      }
    }
    result.episodes.push(epResult);
    if (!episodeHasWriteError && allAxesSucceeded) {
      deps.onEpisodeCompleted?.(epResult);
    }
  }

  return result;
}

/**
 * 构造 standalone backfill 用的 minimal RunSnapshot（只填 extractor buildPrompt 读的 3 artifact key）。
 *
 * extractor buildPrompt（world-extractor-node.ts:232-241）读：
 * - `draft.initial`：{ text: prose }（scalarOf(draft?.text) 取正文）
 * - `scene_graph`：SceneGraph（selectScenesForEpisode + buildStoryTimeHint 用）
 * - `chapter_brief_input`：{ episodeId }（resolveEpisodeId 取 episode id）
 *
 * 其余 RunSnapshot 字段 extractor 不读，填机械默认（满足类型，mirror world-extractor.test.ts makeRun）。
 */
function makeBackfillRun(
  ep: BackfillEpisodeInput,
  sceneGraph: SceneGraph | undefined,
): RunSnapshot {
  return {
    runId: `backfill_${ep.episodeId}`,
    status: 'running',
    currentNodeId: null,
    projectPath: '/backfill',
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      'draft.initial': { text: ep.prose },
      ...(sceneGraph !== undefined ? { scene_graph: sceneGraph } : {}),
      chapter_brief_input: { episodeId: ep.episodeId },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

// ── task2 S6（ACS5/F3）：durable 缺口驱动的有界 batch 补提取（task3 workflow 接线的适配目标）──
//
// shell 侧 planWorldBackfillGaps（worldStateBackfill.ts）以 durable 生成行 + 资格层判定缺口；
// 本驱动把「计划 → 逐缺口读正文 → backfillWorldState 执行」组装为一个可注入调用。agent 纯编排
// （ADR-2）：计划/读正文/发布都是注入 port（生产经 IPC 由 shell 实现提供——适配请求见任务交付），
// 本模块零 db/磁盘直连。无状态可重启：重启后计划重扫 durable 行，已完成章不再入选（不重复
// 调用 LLM）；取消经 deps.signal 贯穿 extractor 节点；重试 = 再次调本函数（缺口仍在即重选）。

/** shell planWorldBackfillGaps 的注入 port 形状（生产：IPC → shell 实现）。 */
export type PlanWorldBackfillPort = (
  projectPath: string,
  opts?: { limit?: number },
) => Promise<{
  scannedEpisodes: number;
  completeCount: number;
  unverifiedCount: number;
  limit: number;
  gaps: Array<{
    episodeId: string;
    reason: 'never-extracted' | 'attempt-failed' | 'source-changed' | 'unproved-basis';
    lastPublishedGeneration?: number;
  }>;
}>;

/** shell readEpisodeProse 的注入 port 形状（生产：IPC → shell 实现）。 */
export type ReadEpisodeProsePort = (
  projectPath: string,
  episodeId: string,
) => Promise<{ episodeId: string; chapterId: string; prose: string } | undefined>;

/** 缺口驱动 deps：backfill deps + 两个 shell port。 */
export interface BackfillGapsDeps extends BackfillDeps {
  planWorldBackfill: PlanWorldBackfillPort;
  readEpisodeProse: ReadEpisodeProsePort;
}

/** 缺口驱动输入。 */
export interface BackfillGapsInput {
  projectPath: string;
  /** batch 上限（缺省沿用 shell 侧 20）。 */
  limit?: number;
  sceneGraph?: SceneGraph;
}

/** 缺口驱动结果。 */
export interface BackfillGapsResult {
  /** shell 计划原样回传（durable 账 + batch 选择）。 */
  plan: Awaited<ReturnType<PlanWorldBackfillPort>>;
  /** 执行结果（无可读正文缺口时 undefined——计划有缺口但全读不出 = 不空跑 LLM）。 */
  backfill?: BackfillResult;
  /** 计划内但正文不可读（映射失败/章文件缺失/空白正文）的 episode——诚实 skip 名单，不猜文。 */
  unreadableEpisodes: string[];
}

/**
 * durable 缺口驱动的有界 batch 补提取：计划（durable 行）→ 读正文（映射单源）→ 执行（S4 发布路径）。
 *
 * 流程：
 *  1. `planWorldBackfill(projectPath, {limit})`（shell durable 缺口选择——已完成/当前章不入选）。
 *  2. 逐 gap `readEpisodeProse`（episode→chapter 映射 + 章文件读取）；不可读/空白 → 记 skip 名单
 *     （不猜文、不空跑 5 轴 LLM）。
 *  3. `backfillWorldState` 执行（publisher 注入时走 S4 整章发布路径——失败/零事件 durable 行落账，
 *     下次计划重选；signal 贯穿取消）。
 *
 * 幂等/可重启：本函数无自身状态；重启后 step 1 重扫，已发布且 current 的章不再进入 batch。
 */
export async function backfillWorldStateGaps(
  input: BackfillGapsInput,
  deps: BackfillGapsDeps,
): Promise<BackfillGapsResult> {
  const plan = await deps.planWorldBackfill(input.projectPath, { limit: input.limit });
  if (plan.gaps.length === 0) {
    return { plan, unreadableEpisodes: [] };
  }
  const episodes: BackfillEpisodeInput[] = [];
  const unreadableEpisodes: string[] = [];
  for (const gap of plan.gaps) {
    const read = await deps.readEpisodeProse(input.projectPath, gap.episodeId);
    if (read === undefined || read.prose.trim().length === 0) {
      unreadableEpisodes.push(gap.episodeId);
      continue;
    }
    episodes.push({ episodeId: gap.episodeId, prose: read.prose });
  }
  if (episodes.length === 0) {
    return { plan, unreadableEpisodes };
  }
  const backfill = await backfillWorldState({ episodes, sceneGraph: input.sceneGraph }, deps);
  return { plan, backfill, unreadableEpisodes };
}
