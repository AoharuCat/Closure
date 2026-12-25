import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  emotionCurveSchema,
  episodeOutlinesSchema,
  infoReleaseMapSchema,
  novelSchema,
  outlineDepthAxisSchema,
  BALANCED_ASK_CATEGORIES_DEFAULT,
  isReadOnlyAgentCapability,
  participationGearSchema,
  promiseRegistrySchema,
  resolveAgentCapabilityMode,
  resolveEpisodeIdForChapter,
  sceneGraphSchema,
  type EmotionCurve,
  type InfoReleaseMap,
  type OutlineDepthAxis,
  type PromiseRegistry,
  type SceneGraph,
  type SceneWeightSignal,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { transformForeshadowToPromise } from '@closure/shared-contracts/server';
import { defineTool } from './define';
import { logger } from '../logger';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolContext } from '../types';
const batchApplied = (verifiedBy: string) => ({
  effectEvidence: { adapter: SHELL_EFFECT_EVIDENCE_ADAPTER, applied: true as const, verifiedBy },
});
const batchNoOp = (verifiedBy: string, reason: string) => ({
  effectEvidence: {
    adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
    applied: false as const,
    noEffect: true as const,
    verifiedBy,
    reason,
  },
});
const batchRefusal = (
  toolId: 'start_batch' | 'end_batch',
  output: string,
  reason: string,
  metadata?: Record<string, unknown>,
) => ({
  title: toolId,
  output,
  ...(metadata ? { metadata } : {}),
  ...batchNoOp(toolId, reason),
});
import {
  getSession,
  getSessionCapabilityMode,
  sessionExistsOnDisk,
  updateSessionParticipationGear,
} from '../agent/session';
import { fetchWorldPatchesViaTool } from '../nodes/world-state-query';
import { registry } from './registry';
import { executeChainToolCall } from '../gateway';
import { resolveAiReadinessSkipGate } from './readinessSkipChallenge';
import {
  buildPreWriteValveRemediationPlan,
  formatPreWriteValveFailureOutput,
} from './writeChapter/preWriteValveRemediation';
import {
  collectAgentPreWriteValveInput,
  shouldEnforceExtendedPreWriteValve,
  triggerMilestoneCheckpointBestEffort,
} from './writeChapter/preWriteValveInput';
import {
  clearActiveBatchStamp,
  loadBatchRuns,
  loadPendingStorySyncDraftNotices,
  markBatchStampReport,
  setActiveBatchStamp,
  upsertBatchRun,
} from './batch-state';
import {
  canPersistBatchInSession,
  chapterProseLanded,
  formatBatchWorldRadarLines,
  isChildBatchCaller,
  liveGearSuffix,
  ownedOrOrphanBatch,
  resolveForeignBatchForEnd,
  resolveForeignBatchForStatus,
  type LandableBatchChapter,
} from './batch-takeover';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import {
  BATCH_SCENE_CAP,
  groupScenesByChapter,
  resolveBatchScenePlan,
  sceneDisplayName,
} from './batch-planning';
import {
  assembleSceneWeightSignals,
  encodeBatchSignalsColumnarSnapshot,
  extractGenreCommitments,
} from './batch-signals';
import {
  resolveBatchEnhancedSafetyFallback,
  type BatchEnhancedSafetyFallbackHint,
} from './batch-safety-fallback';
export { resolveBatchEnhancedSafetyFallback, type BatchEnhancedSafetyFallbackHint };

// Leader-driven batch tools (scene ordering, weight signals, progress state).

const BOM_CHAR_CODE = 0xfeff;

type LandableChapter = LandableBatchChapter;

/** episode_outlines 完整条目（信号汇编丰富度计数需全字段；groupScenesByChapter 消费其 id/index 子集）。 */
type BatchEpisodeOutline = z.infer<typeof episodeOutlinesSchema>[number];

/** project.yaml 批量工具所需子集（mirror diagnose-impacts loadDiagnoseProjectInput 防御哲学）。 */
interface BatchProjectInput {
  rawDoc: Record<string, unknown>;
  sceneGraph: SceneGraph | undefined;
  episodeOutlines: BatchEpisodeOutline[];
  novelChapters: LandableChapter[];
  promiseRegistry?: PromiseRegistry;
  emotionCurve?: EmotionCurve;
  infoReleaseMap?: InfoReleaseMap;
  creativeBrief?: { commitments?: Array<{ type: string; content: string }> };
}

async function loadBatchProjectInput(projectPath: string): Promise<BatchProjectInput | null> {
  const filePath = path.join(projectPath, 'project.yaml');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'batch tools: project.yaml unreadable',
    );
    return null;
  }
  const bomStripped = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    // Match project YAML 1.2 scalars: persisted generated_at stays a string, while bool/number retain their types.
    parsed = yaml.parse(bomStripped, { schema: 'core' });
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'batch tools: project.yaml malformed yaml',
    );
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  // scene_graph：safeParse 降级 undefined（graceful，非崩）。
  let sceneGraph: SceneGraph | undefined;
  if (obj.scene_graph && typeof obj.scene_graph === 'object') {
    const sgResult = sceneGraphSchema.safeParse(obj.scene_graph);
    if (sgResult.success) {
      sceneGraph = sgResult.data;
    } else {
      logger.warn(
        { err: sgResult.error.message, projectPath },
        'batch tools: scene_graph safeParse failed',
      );
    }
  }

  const episodeOutlinesParse = episodeOutlinesSchema.safeParse(obj.episode_outlines);
  const episodeOutlines: BatchEpisodeOutline[] = episodeOutlinesParse.success
    ? episodeOutlinesParse.data
    : [];
  const novelParse = novelSchema.safeParse(obj.novel);
  const novelChapters: LandableChapter[] = novelParse.success ? novelParse.data.chapters : [];

  // promise_registry（foreshadow fallback mirror write-chapter loadChainProjectInput B3 fix）。
  let promiseRegistry: PromiseRegistry | undefined;
  if (obj.promise_registry && typeof obj.promise_registry === 'object') {
    const pr = promiseRegistrySchema.safeParse(obj.promise_registry);
    if (pr.success) promiseRegistry = pr.data;
  } else if (obj.foreshadow_registry && typeof obj.foreshadow_registry === 'object') {
    try {
      promiseRegistry = transformForeshadowToPromise(
        obj.foreshadow_registry as Parameters<typeof transformForeshadowToPromise>[0],
      );
    } catch {
      promiseRegistry = undefined; // graceful：坏 foreshadow 数据不阻批量（信号降级空 beats）
    }
  }

  // emotion_curve / info_release_map / creative_brief：safeParse 降级。
  const emptyInput: BatchProjectInput = {
    rawDoc: obj,
    sceneGraph,
    episodeOutlines,
    novelChapters,
  };
  const result: BatchProjectInput = { ...emptyInput };
  if (obj.emotion_curve && typeof obj.emotion_curve === 'object') {
    const ec = emotionCurveSchema.safeParse(obj.emotion_curve);
    if (ec.success) result.emotionCurve = ec.data;
  }
  if (obj.info_release_map && typeof obj.info_release_map === 'object') {
    const ir = infoReleaseMapSchema.safeParse(obj.info_release_map);
    if (ir.success) result.infoReleaseMap = ir.data;
  }
  if (obj.creative_brief && typeof obj.creative_brief === 'object') {
    result.creativeBrief = obj.creative_brief as BatchProjectInput['creativeBrief'];
  }
  return result;
}

/** 每场信号摘要（output 文本——leader LLM 消费的 L1 信号卡，判轻重的底料）。 */
export function formatSignalDigest(
  signal: SceneWeightSignal,
  graph: SceneGraph | undefined,
  episodeOutlines?: readonly BatchEpisodeOutline[],
): string {
  const node = graph?.nodes.find((n) => n.id === signal.sceneId);
  const parts: string[] = [];
  if (signal.anchorType) parts.push(`锚点=${signal.anchorType}`);
  parts.push(`因果边=${signal.causalEdgeCount}`);
  if (signal.outcomeType) parts.push(`结果=${signal.outcomeType}`);
  if (signal.pacingRole) parts.push(`张弛=${signal.pacingRole}`);
  const ep = node?.episodeId ? episodeOutlines?.find((e) => e.id === node.episodeId) : undefined;
  const epBudget = (ep as { dramaticBudget?: string } | undefined)?.dramaticBudget;
  if (epBudget) parts.push(`详略档位=${epBudget}`);
  const bp = node?.craftBlueprint;
  if (bp) {
    const bpTags: string[] = [];
    if (bp.weight) bpTags.push(`重=${bp.weight}`);
    if (bp.polarity)
      bpTags.push(`极性=${bp.polarity.entry}→${bp.polarity.turnPoint}→${bp.polarity.exit}`);
    if (bp.goal) bpTags.push(`目标=${bp.goal.slice(0, 24)}`);
    parts.push(`蓝图=${bpTags.length > 0 ? bpTags.join('/') : '已配置'}`);
  }
  if (signal.promiseBeats.length > 0)
    parts.push(
      `Promise节拍=${signal.promiseBeats.map((b) => `${b.kind}:${b.promiseTitle ?? b.promiseId}`).join('/')}`,
    );
  if (signal.promiseDueTitles.length > 0)
    parts.push(`Promise到期=${signal.promiseDueTitles.join('/')}`);
  if (signal.emotion)
    parts.push(
      `情绪目标=${signal.emotion.sceneMood ?? '-'}(${signal.emotion.characters.length}角色)`,
    );
  if (signal.infoRelease)
    parts.push(
      `信息释放=${signal.infoRelease.entryCount}条[${signal.infoRelease.modes.length > 0 ? signal.infoRelease.modes.join('/') : '-'}]`,
    );
  if (signal.worldStateSubjects.length > 0)
    parts.push(`world-state在场=${signal.worldStateSubjects.map((s) => s.subjectId).join('/')}`);
  parts.push(`大纲=${signal.outlineRichness}`);
  const linesLabel = signal.lineTags.length > 0 ? `线=${signal.lineTags.join('/')}` : '';
  return (
    `  · ${signal.sceneId}「${sceneDisplayName(node)}」` +
    `${signal.chapterId ? ` → 第${signal.chapterId}章` : '（未指派章）'}${linesLabel ? ` ${linesLabel}` : ''}\n    ${parts.join('；')}`
  );
}

export interface BatchWorldRadarDigest {
  worldStateEnabled: boolean;
  chapterSummaryCount: number;
  staleSummaryEpisodeIds: string[];
  missingDraftedEpisodeIds: string[];
  derivedPatchCount: number;
  activeAmendmentCount: number;
  recentAmendments: Array<{
    subjectId: string;
    path: string;
    op: string;
    value: unknown;
    storyTime?: number;
  }>;
  customTableCount: number;
  customTablesSummaryLines: string[];
}

/**
 * Wave 7 M6 & M7：统一拉取批量写作所需的真实 SQLite 世界切片（含作者修正覆盖层 `amendmentOverlay`）、
 * 已物化章节摘要（修复 `start_batch` 旧版传空 session 导致 0 摘要 / 死世界态的 bug）以及自定义系统表 Radar。
 */
export async function collectBatchWorldAndCustomTableRadar(
  ctx: ToolContext,
  project: BatchProjectInput,
): Promise<{
  worldStatePatchCounts: Map<string, number>;
  radar: BatchWorldRadarDigest;
}> {
  const worldStatePatchCounts = new Map<string, number>();
  const radar: BatchWorldRadarDigest = {
    worldStateEnabled: false,
    chapterSummaryCount: 0,
    staleSummaryEpisodeIds: [],
    missingDraftedEpisodeIds: [],
    derivedPatchCount: 0,
    activeAmendmentCount: 0,
    recentAmendments: [],
    customTableCount: 0,
    customTablesSummaryLines: [],
  };

  const queryCtx = {
    sessionId: ctx.sessionId,
    projectPath: ctx.projectPath,
    abort: ctx.abort,
    ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
    ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
  };

  // 1. 拉取派生 patches + 作者修正覆盖层（优先经 query_world_slice withPatches + includeAmendments，回退 fetchWorldPatchesViaTool 带真实 session）
  let gotSlicePatches = false;
  const sliceTool = registry.get('query_world_slice');
  if (sliceTool) {
    try {
      const sliceRes = await executeChainToolCall({
        tool: sliceTool,
        toolId: 'query_world_slice',
        params: { withPatches: true, includeAmendments: true },
        ctx: queryCtx,
      });
      const meta = sliceRes.metadata as Record<string, unknown> | undefined;
      if (meta?.ok === true) {
        radar.worldStateEnabled = true;
        gotSlicePatches = true;
        const rawPatches = Array.isArray(meta.patches)
          ? (meta.patches as Array<Record<string, unknown>>)
          : [];
        radar.derivedPatchCount = rawPatches.length;
        for (const p of rawPatches) {
          if (p && typeof p.subjectId === 'string') {
            worldStatePatchCounts.set(
              p.subjectId,
              (worldStatePatchCounts.get(p.subjectId) ?? 0) + 1,
            );
          }
        }
        const amendments = Array.isArray(meta.amendmentOverlay)
          ? (meta.amendmentOverlay as Array<Record<string, unknown>>)
          : [];
        radar.activeAmendmentCount = amendments.length;
        for (const a of amendments) {
          if (!a || typeof a !== 'object') continue;
          const subj = typeof a.subjectId === 'string' ? a.subjectId : '';
          if (subj) {
            worldStatePatchCounts.set(subj, (worldStatePatchCounts.get(subj) ?? 0) + 1);
          }
          if (radar.recentAmendments.length < 6 && subj) {
            radar.recentAmendments.push({
              subjectId: subj,
              path: typeof a.path === 'string' ? a.path : '',
              op: typeof a.op === 'string' ? a.op : 'replace',
              value: a.value,
              ...(typeof a.storyTime === 'number' ? { storyTime: a.storyTime } : {}),
            });
          }
        }
      }
    } catch {
      // fallback to fetchWorldPatchesViaTool below
    }
  }

  if (!gotSlicePatches) {
    try {
      const patches = await fetchWorldPatchesViaTool(ctx.projectPath, {
        sessionId: ctx.sessionId,
        abort: ctx.abort,
        ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
        ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
      });
      if (patches) {
        radar.worldStateEnabled = patches.length > 0;
        radar.derivedPatchCount = patches.length;
        for (const p of patches) {
          worldStatePatchCounts.set(p.subjectId, (worldStatePatchCounts.get(p.subjectId) ?? 0) + 1);
        }
      }
    } catch (err) {
      logger.warn(
        { projectPath: ctx.projectPath, err: err instanceof Error ? err.message : String(err) },
        'batch tools: fetchWorldPatchesViaTool threw unexpectedly → graceful degrade',
      );
    }
  }

  // 2. 拉取章节物化摘要，核验已落盘前序章节的摘要覆盖率与新鲜度（消灭 0 摘要盲飞）
  const summaryTool = registry.get('query_chapter_summary');
  if (summaryTool && project.episodeOutlines.length > 0) {
    try {
      const sumRes = await executeChainToolCall({
        tool: summaryTool,
        toolId: 'query_chapter_summary',
        params: { episodeIds: project.episodeOutlines.slice(0, 50).map((e) => e.id) },
        ctx: queryCtx,
      });
      const sumMeta = sumRes.metadata as Record<string, unknown> | undefined;
      if (sumMeta?.ok === true && Array.isArray(sumMeta.summaries)) {
        const summaries = sumMeta.summaries as Array<Record<string, unknown>>;
        radar.chapterSummaryCount = summaries.length;
        const summarizedEpSet = new Set<string>();
        for (const row of summaries) {
          if (!row || typeof row.episodeId !== 'string') continue;
          summarizedEpSet.add(row.episodeId);
          const isStale =
            row.generationStale === true ||
            (typeof (row.summary as { degradedNote?: unknown } | undefined)?.degradedNote ===
              'string' &&
              (row.summary as { degradedNote: string }).degradedNote.includes('stale'));
          if (isStale) radar.staleSummaryEpisodeIds.push(row.episodeId);
        }
        for (const ch of project.novelChapters) {
          if (!chapterProseLanded(ctx.projectPath, project.novelChapters, ch.id)) continue;
          const epId = resolveEpisodeIdForChapter(
            project.episodeOutlines as never,
            project.novelChapters as never,
            ch.id,
          );
          if (epId && !summarizedEpSet.has(epId)) {
            radar.missingDraftedEpisodeIds.push(epId);
          }
        }
        if (summaries.length > 0 || radar.missingDraftedEpisodeIds.length > 0) {
          radar.worldStateEnabled = true;
        }
      }
    } catch {
      // graceful skip when summary tool unavailable or readContext uninitialized
    }
  }

  // 3. 拉取自定义世界系统表 Radar（对齐 summarizeCustomWorldTablesForRadar）
  const worldTablesTool = registry.get('query_world_tables');
  if (worldTablesTool) {
    try {
      const tblRes = await executeChainToolCall({
        tool: worldTablesTool,
        toolId: 'query_world_tables',
        params: { renderMode: 'compact', includeRadar: true },
        ctx: queryCtx,
      });
      const tblMeta = tblRes.metadata as Record<string, unknown> | undefined;
      if (tblMeta?.ok === true) {
        const tables = Array.isArray(tblMeta.tables)
          ? (tblMeta.tables as Array<Record<string, unknown>>)
          : [];
        radar.customTableCount = tables.length;
        const shellRadar = tblMeta.radar as
          | { tableCount?: number; summaryLines?: string[]; formattedBlock?: string }
          | undefined;
        if (
          shellRadar &&
          Array.isArray(shellRadar.summaryLines) &&
          shellRadar.summaryLines.length > 0
        ) {
          radar.customTablesSummaryLines = shellRadar.summaryLines.slice(0, 8);
        } else {
          for (const t of tables.slice(0, 6)) {
            const name =
              typeof (t.def as { name?: unknown } | undefined)?.name === 'string'
                ? (t.def as { name: string }).name
                : String(t.tableId ?? 'custom');
            const hud =
              typeof t.hud === 'string' && t.hud.trim()
                ? t.hud.trim().replace(/\n+/g, ' | ')
                : '无增量';
            radar.customTablesSummaryLines.push(`${name}：${hud}`);
          }
        }
        if (radar.customTableCount > 0) {
          radar.worldStateEnabled = true;
        }
      }
    } catch {
      // graceful skip
    }
  }

  return { worldStatePatchCounts, radar };
}

const toWorldRadarCounts = (r: BatchWorldRadarDigest): Record<string, number> => ({
  chapterSummaries: r.chapterSummaryCount,
  derivedPatches: r.derivedPatchCount,
  activeAmendments: r.activeAmendmentCount,
  customTables: r.customTableCount,
});

// start_batch

const startBatchParams = z
  .object({
    lineTag: z
      .string()
      .min(1)
      .optional()
      .describe('沿哪条线批量（Line.id）——解析「到下一 typed 锚点（含）」的有序场列表'),
    targetAnchorSceneId: z
      .string()
      .min(1)
      .optional()
      .describe('显式目标锚点场（SceneNode.id）——批量截到此场（含）'),
    sceneIds: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe('显式场列表（全控边界；顺序仍解析为因果拓扑序）'),
    gear: participationGearSchema
      .optional()
      .describe('本批量参与档位（缺省用会话当前档位；提供则同步更新会话档位）'),
    outlineDepth: outlineDepthAxisSchema
      .optional()
      .describe('可选：大纲细度模式（skeleton 仅豁免多分卷阶段）'),
    usesSystemPanel: z
      .boolean()
      .optional()
      .describe('可选：显式指定是否使用系统面板（强制校验自定义系统表已定义）'),
    enforceReadinessValve: z.boolean().optional().describe('可选：显式强制启用完整五维写前总阀门'),
    skipReadinessValve: z
      .boolean()
      .optional()
      .describe('可选：显式跳过扩展写前总阀门（AI 首次传 true 须经二次确认挑战）'),
    skipReadinessConfirmToken: z
      .string()
      .min(1)
      .optional()
      .describe('可选：写前跳过二次确认一次性令牌'),
    skipReadinessConfirmReason: z
      .string()
      .min(1)
      .optional()
      .describe('可选：确认跳过写前就绪门禁的具体理由'),
    safetyRefusalFallback: z
      .boolean()
      .optional()
      .describe('可选：显式透传批量写章安全拒答兜底开关（缺省按项目写作规则与标签自动推断）'),
  })
  .refine((p) => Boolean(p.lineTag || p.targetAnchorSceneId || p.sceneIds), {
    message: 'lineTag / targetAnchorSceneId / sceneIds 至少提供一个',
  });

export const startBatchTool = defineTool({
  id: 'start_batch',
  description:
    'Start a multi-scene batch writing run along a storyline or up to a target anchor scene. Resolves causal scene order, assembles per-scene weight signals (anchors, promise beats, emotion targets, info release, world presence, outline detail), groups scenes into chapters, and persists resumable batch state. Follow the batch protocol to brief the author, decide key vs routine scenes, call write_chapter, and finish with end_batch.',
  parameters: startBatchParams,
  async execute(params, ctx) {
    if (isShowcaseSandboxPath(ctx.projectPath)) {
      return batchRefusal(
        'start_batch',
        '当前项目为只读演示沙盒（00000 / showcase-sandbox），严禁启动批量写作或写入批量状态文件。',
        'showcase-sandbox-readonly',
        { ok: false, reason: 'showcase-sandbox-readonly' },
      );
    }
    const session = getSession(ctx.sessionId);
    const permissionMode = session?.permissionMode ?? 'suggest';
    const behaviorMode = session?.behaviorMode ?? 'normal';
    const capabilityMode =
      getSessionCapabilityMode(ctx.sessionId) ??
      resolveAgentCapabilityMode({
        permissionMode,
        behaviorMode,
        hasActiveExecutionGrant: permissionMode === 'execution',
      });
    if (permissionMode === 'readonly' || capabilityMode === 'readonly') {
      return batchRefusal(
        'start_batch',
        '当前会话是只读（微操）模式，批量写作需要写权限（产章节候选 patch）。请作者切到建议/自动模式后再启动批量。',
        'readonly-mode',
        { ok: false, reason: 'readonly-mode' },
      );
    }
    if (
      behaviorMode === 'discuss' ||
      capabilityMode === 'discuss' ||
      isReadOnlyAgentCapability(capabilityMode)
    ) {
      return batchRefusal(
        'start_batch',
        '当前会话是讨论（discuss）行为模式——本轮只对话不写作，不能启动批量。请先切回 normal/plan 模式。',
        'discussion-mode',
        { ok: false, reason: 'discussion-mode' },
      );
    }

    const nonTerminalRuns = (loadBatchRuns(ctx.projectPath) ?? [])
      .filter((r) => r.status === 'running' || r.status === 'paused')
      .sort((a, b) => b.createdAt - a.createdAt);
    if (nonTerminalRuns.length > 0) {
      const r = nonTerminalRuns[0];
      const foreignAlive =
        r.sessionId !== undefined &&
        r.sessionId !== ctx.sessionId &&
        sessionExistsOnDisk(ctx.projectPath, r.sessionId);
      const guardOutput = foreignAlive
        ? `已有批量正在其他会话进行（batchId=${r.batchId}，status=${r.status}，${r.doneSceneIds.length}/${r.orderedSceneIds.length} 场）。到该会话继续或收口后再开新批量。`
        : r.sessionId !== undefined && r.sessionId !== ctx.sessionId
          ? `存在未收口的遗留批量（batchId=${r.batchId}，status=${r.status}，其所属会话已不存在）。本会话可调 batch_status 对账接管续跑，或 end_batch({outcome:"aborted"}) 收口后再开新批量。`
          : `已有活跃批量（batchId=${r.batchId}，${r.doneSceneIds.length}/${r.orderedSceneIds.length} 场，status=${r.status}）。先用 batch_status 对账续跑，或 end_batch 收口后再开新批量。`;
      return batchRefusal('start_batch', guardOutput, 'active-batch-exists');
    }

    const project = await loadBatchProjectInput(ctx.projectPath);
    if (!project) {
      return batchRefusal(
        'start_batch',
        `Cannot start batch: project.yaml at ${ctx.projectPath} is missing or unreadable.`,
        'project-unreadable',
      );
    }
    if (!project.sceneGraph || project.sceneGraph.nodes.length === 0) {
      if (project.episodeOutlines.length > 0) {
        const epIds = project.episodeOutlines.slice(0, 10).map((e) => e.id);
        return batchRefusal(
          'start_batch',
          `当前项目为仅有大纲/集纲（共 ${project.episodeOutlines.length} 集：${epIds.join(', ')}）而尚无 scene_graph 场节点。无需卡死，两条平滑路径任选其一：\n` +
            '1. 调 `screenwriting_blueprint_commit` 一次性提交结构化分场与 `craftBlueprint`（Tier 0/1 蓝图落盘）后再启 `start_batch`；\n' +
            '2. 直接按集调用 `write_chapter`（在 execution/auto 模式下，Director 将自动执行 Tier 1–2 自主分场并落盘 2–4 个真实 SceneNode 后无缝成稿）。',
          'empty-scene-graph-outline-only',
          {
            ok: false,
            reason: 'empty-scene-graph-outline-only',
            recommendedNextTools: ['screenwriting_blueprint_commit', 'write_chapter'],
            availableEpisodeIds: epIds,
          },
        );
      }
      return batchRefusal(
        'start_batch',
        'project.yaml 无有效 scene_graph（缺失或 schema 解析失败），无法解析批量场列表。请先生成大纲/分场（或通过 screenwriting_blueprint_commit 提交蓝图）后再试。',
        'missing-scene-graph',
      );
    }

    const plan = resolveBatchScenePlan({
      sceneGraph: project.sceneGraph,
      ...(params.lineTag ? { lineTag: params.lineTag } : {}),
      ...(params.targetAnchorSceneId ? { targetAnchorSceneId: params.targetAnchorSceneId } : {}),
      ...(params.sceneIds ? { sceneIds: params.sceneIds } : {}),
    });
    if (!plan.ok) {
      return batchRefusal(
        'start_batch',
        `批量边界无法机械解析（${plan.reason}）：${plan.detail}\n请与作者澄清批量边界后重试。`,
        `plan-${plan.reason}`,
      );
    }

    if (plan.orderedSceneIds.length > BATCH_SCENE_CAP) {
      return batchRefusal(
        'start_batch',
        `批量场数 ${plan.orderedSceneIds.length} 超过上限 ${BATCH_SCENE_CAP}。请换更近的锚点（targetAnchorSceneId）或显式传 sceneIds 缩小范围。`,
        'scene-cap-exceeded',
      );
    }

    const grouping = groupScenesByChapter(
      project.sceneGraph,
      plan.orderedSceneIds,
      project.episodeOutlines,
      project.novelChapters,
    );
    if (grouping.unmappedSceneIds.length > 0) {
      return batchRefusal(
        'start_batch',
        `以下场未指派承载章（episodeId / presentationSpans 缺失或对应章未注册），批量前需先指派：\n` +
          grouping.unmappedSceneIds
            .map(
              (id) =>
                `  · ${id}「${sceneDisplayName(project.sceneGraph!.nodes.find((n) => n.id === id))}」`,
            )
            .join('\n') +
          `\n可调 scene_graph_update 为这些场指派 episode（走 PatchReview 人审）。`,
        'unmapped-scenes',
      );
    }

    const batchValveParams = params as {
      enforceReadinessValve?: boolean;
      skipReadinessValve?: boolean;
      outlineDepth?: OutlineDepthAxis;
      usesSystemPanel?: boolean;
    };
    if (
      shouldEnforceExtendedPreWriteValve(
        project.rawDoc,
        { ...batchValveParams, skipReadinessValve: false },
        ctx.projectPath,
      )
    ) {
      const firstSceneId = plan.orderedSceneIds[0];
      const firstChapterId = firstSceneId ? grouping.chapterMap[firstSceneId] : undefined;
      const firstSceneNode = firstSceneId
        ? project.sceneGraph.nodes.find((n) => n.id === firstSceneId)
        : undefined;
      const targetEpisodeId =
        firstSceneNode?.episodeId ??
        (firstChapterId
          ? resolveEpisodeIdForChapter(
              project.episodeOutlines as never,
              project.novelChapters as never,
              firstChapterId,
            )
          : undefined) ??
        project.episodeOutlines[0]?.id ??
        'ep_batch_start';
      const targetEpisode = project.episodeOutlines.find((e) => e.id === targetEpisodeId);
      const syntheticBatchBrief = {
        goal:
          targetEpisode?.core_event?.trim() ||
          targetEpisode?.summary?.trim() ||
          targetEpisode?.purpose?.trim() ||
          `批量推进主线场 ${firstSceneId ?? ''}`.trim(),
      };
      const valveResult = evaluatePreWriteReadinessValve(
        await collectAgentPreWriteValveInput({
          projectPath: ctx.projectPath,
          targetEpisodeId,
          rawProjectDoc: project.rawDoc,
          chapterBrief: syntheticBatchBrief,
          outlineDepth: params.outlineDepth,
          usesSystemPanel: params.usesSystemPanel,
          ctx,
        }),
      );
      if (!valveResult.passed) {
        if (params.skipReadinessValve === true) {
          const skipDecision = resolveAiReadinessSkipGate({
            toolTitle: 'start_batch',
            sessionId: ctx.sessionId,
            projectPath: ctx.projectPath,
            episodeId: targetEpisodeId,
            chapterNumber: typeof targetEpisode?.index === 'number' ? targetEpisode.index + 1 : 1,
            isManualAuthorOrigin: false,
            skipReadinessValve: true,
            skipReadinessConfirmToken: params.skipReadinessConfirmToken,
            skipReadinessConfirmReason: params.skipReadinessConfirmReason,
            valveResult,
            missingSceneGate: false,
          });
          if (skipDecision.action === 'challenge')
            return {
              ...skipDecision.toolResult,
              ...batchNoOp('start_batch', 'readiness-skip-challenge'),
            };
        } else {
          const remediationPlan = buildPreWriteValveRemediationPlan(valveResult);
          return {
            title: 'start_batch',
            output: formatPreWriteValveFailureOutput(
              `start_batch(${targetEpisodeId}) 被写前总阀门拦截`,
              valveResult,
              remediationPlan,
            ),
            metadata: {
              type: 'prewrite-readiness-blocked',
              nextAction: valveResult.nextAction,
              readinessValve: { ...valveResult, ...remediationPlan },
            },
            ...batchNoOp('start_batch', 'prewrite-readiness-blocked'),
          };
        }
      }
    }

    // ── 信号汇编（L1 纯代码；合并派生切片 + 作者世界修正 + 章节摘要 + 自定义系统表雷达）──
    const { worldStatePatchCounts, radar: worldRadar } = await collectBatchWorldAndCustomTableRadar(
      ctx,
      project,
    );
    const signals = assembleSceneWeightSignals(
      {
        sceneGraph: project.sceneGraph,
        episodeOutlines: project.episodeOutlines,
        ...(project.promiseRegistry ? { promiseRegistry: project.promiseRegistry } : {}),
        ...(project.emotionCurve ? { emotionCurve: project.emotionCurve } : {}),
        ...(project.infoReleaseMap ? { infoReleaseMap: project.infoReleaseMap } : {}),
        worldStatePatchCounts,
      },
      plan.orderedSceneIds,
      grouping.chapterMap,
    );
    const genreCommitments = extractGenreCommitments(project.creativeBrief);

    // ── 档位（params.gear 提供则同步会话——「切到 X 档跑这条线」语义）──
    const gear = params.gear ?? session?.participationGear ?? 'smart';
    if (params.gear && session) {
      updateSessionParticipationGear(ctx.sessionId, params.gear);
    }

    // ── 落盘 + 盖章 registry（mid-turn 生效）──
    const now = Date.now();
    const batch = {
      batchId: `batch-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      updatedAt: now,
      ...(plan.lineTag ? { lineTag: plan.lineTag } : {}),
      ...(plan.targetAnchorSceneId ? { targetAnchorSceneId: plan.targetAnchorSceneId } : {}),
      orderedSceneIds: plan.orderedSceneIds,
      doneSceneIds: [] as string[],
      gear,
      status: 'running' as const,
      chapterMap: grouping.chapterMap,
      sessionId: ctx.sessionId,
    };
    upsertBatchRun(ctx.projectPath, batch);
    setActiveBatchStamp(ctx.projectPath, batch.batchId, ctx.sessionId);

    await triggerMilestoneCheckpointBestEffort(ctx, {
      category: 'batch',
      label: `批量写作启动（${batch.batchId}，共 ${plan.orderedSceneIds.length} 场）`,
    });

    const columnarKv = encodeBatchSignalsColumnarSnapshot({
      signals,
      genreCommitments,
      doneSceneIds: batch.doneSceneIds,
      worldRadarCounts: toWorldRadarCounts(worldRadar),
    });
    const chapterCount = new Set(Object.values(grouping.chapterMap)).size;
    const lines: string[] = [
      ...(columnarKv.stablePrefix ? [columnarKv.stablePrefix] : []),
      '有序场列表（因果拓扑序）+ 每场权重信号卡（L1 机械事实——判轻重归你，对照题材承诺与作者意图）：',
      ...signals.map((s) => formatSignalDigest(s, project.sceneGraph, project.episodeOutlines)),
    ];
    if (genreCommitments.length > 0) {
      lines.push('题材承诺（GenreContract，判「同信号在这个题材里算多重」的对照底料）：');
      for (const c of genreCommitments) lines.push(`  · [${c.type}] ${c.content}`);
    } else {
      lines.push(
        '题材承诺：本项目 creative_brief.commitments 为空（无承诺底料，判轻重靠上下文与作者意图）。',
      );
    }
    lines.push(
      `批量已启动（batchId=${batch.batchId}，档位=${gear}，${plan.orderedSceneIds.length} 场 / ${chapterCount} 章` +
        `${plan.targetAnchorSceneId ? `，目标锚点=${plan.targetAnchorSceneId}` : ''}）：`,
      ...formatBatchWorldRadarLines(worldRadar),
      ...(columnarKv.dynamicTail ? [columnarKv.dynamicTail] : []),
    );
    const enhancedSafetyFallback = resolveBatchEnhancedSafetyFallback(
      ctx.projectPath,
      project.rawDoc,
      params.safetyRefusalFallback,
    );
    if (enhancedSafetyFallback.enabled || enhancedSafetyFallback.requiresLowRefusalModel) {
      lines.push(
        `增强安全拒答兜底已透传（enabled=${enhancedSafetyFallback.enabled}，recommendedTags=${enhancedSafetyFallback.recommendedTags.join('/')}）：${enhancedSafetyFallback.guidanceSummary} 单章调用 write_chapter 遇商业模型安全拒答时由写章链自动走增强兜底，不误中止整批。`,
      );
    }
    lines.push(
      '下一步按你系统提示词中的「批量写作协议」执行：先向作者通报走向单（本档位是否等确认见协议），' +
        '然后逐场判轻重推进；每写完一章/一场用 batch_status 对账；到锚点或全部完成调 end_batch({outcome:"done"}) 收尾。',
    );

    return {
      title: `start_batch: ${plan.lineTag ?? plan.targetAnchorSceneId ?? `${plan.orderedSceneIds.length} scenes`}`,
      output: lines.join('\n'),
      metadata: {
        type: 'batch_started',
        batch,
        signals,
        worldRadar,
        columnarKv,
        enhancedSafetyFallback,
        ...(genreCommitments.length > 0 ? { genreCommitments } : {}),
      },
      ...batchApplied('start_batch'),
    };
  },
});

// batch_status

export const batchStatusTool = defineTool({
  id: 'batch_status',
  description:
    "Check or resume an active batch writing run: reconcile persisted batch progress against written chapters on disk, mark completed scenes, refresh remaining scene weight signals, and resume paused runs. Supports read-only inspection of another session's active batch in the same project, or explicit takeover when takeover=true.",
  parameters: z.object({
    takeover: z
      .boolean()
      .optional()
      .describe(
        'Set true to explicitly take over an active batch owned by another session in the same project and rebind it to this session.',
      ),
  }),
  async execute(params, ctx) {
    const canPersistBatchStatus = canPersistBatchInSession(ctx.projectPath, ctx.sessionId);
    const runs = loadBatchRuns(ctx.projectPath);
    const nonTerminal = (runs ?? [])
      .filter(
        (r) => (r.status === 'running' || r.status === 'paused') && ownedOrOrphanBatch(r, ctx),
      )
      .sort((a, b) => b.createdAt - a.createdAt);
    let batch = nonTerminal[0];
    let isForeignReadonlyView = false;
    let ownerSessionId: string | undefined;
    let tookOverFromSessionId: string | undefined;
    if (!batch) {
      const foreign = resolveForeignBatchForStatus({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
        takeover: params.takeover,
        canPersist: canPersistBatchStatus,
      });
      if (foreign.kind === 'none') {
        return {
          title: 'batch_status',
          output: '当前无活跃批量（无 running/paused 记录）。要开新批量用 start_batch。',
        };
      }
      if (foreign.kind === 'refused') {
        return { title: 'batch_status', output: foreign.output, metadata: foreign.metadata };
      }
      batch = foreign.batch;
      if (foreign.kind === 'readonly') {
        isForeignReadonlyView = true;
        ownerSessionId = foreign.ownerSessionId;
      } else {
        tookOverFromSessionId = foreign.previousSessionId;
      }
    }

    const project = await loadBatchProjectInput(ctx.projectPath);
    if (!project) {
      return {
        title: 'batch_status',
        output:
          `${isForeignReadonlyView ? `【只读查看 · 其他会话活跃批量】batchId=${batch.batchId}（原会话 ${ownerSessionId}，可传 takeover: true 接管）。` : ''}` +
          `project.yaml 不可读（${ctx.projectPath}），无法对账；批量状态：${batch.doneSceneIds.length}/${batch.orderedSceneIds.length} 场（disk 记录，未对账）。`,
        ...(isForeignReadonlyView
          ? { metadata: { ownedByOtherSession: true, ownerSessionId, batch } }
          : {}),
      };
    }

    const doneSet = new Set(batch.doneSceneIds);
    const newlyDone: string[] = [];
    for (const sceneId of batch.orderedSceneIds) {
      if (doneSet.has(sceneId)) continue;
      const chapterId = batch.chapterMap[sceneId];
      if (chapterId && chapterProseLanded(ctx.projectPath, project.novelChapters, chapterId)) {
        doneSet.add(sceneId);
        newlyDone.push(sceneId);
      }
    }
    const shouldPersist = canPersistBatchStatus && !isForeignReadonlyView;
    const statusChanged = newlyDone.length > 0 || batch.status === 'paused';
    if (statusChanged) {
      batch = {
        ...batch,
        doneSceneIds: batch.orderedSceneIds.filter((id) => doneSet.has(id)),
        status: shouldPersist ? 'running' : batch.status,
        updatedAt: Date.now(),
      };
      if (shouldPersist) upsertBatchRun(ctx.projectPath, batch);
    }
    if (shouldPersist) {
      setActiveBatchStamp(ctx.projectPath, batch.batchId, ctx.sessionId);
    }

    const suspendedActive = (batch.suspendedSceneIds ?? []).filter((id) => !doneSet.has(id));
    const remaining = batch.orderedSceneIds.filter(
      (id) => !doneSet.has(id) && !suspendedActive.includes(id),
    );
    const remainingSet = new Set(remaining);
    const { worldStatePatchCounts: statusWorldPatchCounts, radar: statusWorldRadar } =
      await collectBatchWorldAndCustomTableRadar(ctx, project);
    const allBatchSignals = project.sceneGraph
      ? assembleSceneWeightSignals(
          {
            sceneGraph: project.sceneGraph,
            episodeOutlines: project.episodeOutlines,
            ...(project.promiseRegistry ? { promiseRegistry: project.promiseRegistry } : {}),
            ...(project.emotionCurve ? { emotionCurve: project.emotionCurve } : {}),
            ...(project.infoReleaseMap ? { infoReleaseMap: project.infoReleaseMap } : {}),
            worldStatePatchCounts: statusWorldPatchCounts,
          },
          batch.orderedSceneIds,
          batch.chapterMap,
        )
      : [];
    const signals = allBatchSignals.filter((s) => remainingSet.has(s.sceneId));
    const statusColumnarKv = encodeBatchSignalsColumnarSnapshot({
      signals: allBatchSignals,
      genreCommitments: extractGenreCommitments(project.creativeBrief),
      doneSceneIds: batch.doneSceneIds,
      suspendedSceneIds: suspendedActive,
      worldRadarCounts: toWorldRadarCounts(statusWorldRadar),
    });

    const lines: string[] = [
      ...(isForeignReadonlyView
        ? [
            `【只读查看 · 其他会话活跃批量】batchId=${batch.batchId} 当前归属其他会话（sessionId=${ownerSessionId}），本会话仅只读查看；如需接管继续或收口，请传 takeover: true。`,
          ]
        : []),
      ...(tookOverFromSessionId
        ? [
            `已显式接管原会话（${tookOverFromSessionId}）的活跃批量（batchId=${batch.batchId}）并改绑至本会话。`,
          ]
        : []),
      ...(statusColumnarKv.stablePrefix ? [statusColumnarKv.stablePrefix] : []),
      `批量状态（batchId=${batch.batchId}，启动档位=${batch.gear}${liveGearSuffix(ctx, batch.gear)}）：${batch.doneSceneIds.length}/${batch.orderedSceneIds.length} 场已完成` +
        `${newlyDone.length > 0 ? `（对账新确认 ${newlyDone.length} 场：${newlyDone.join(', ')}）` : ''}。`,
      ...formatBatchWorldRadarLines(statusWorldRadar),
      ...(statusColumnarKv.dynamicTail ? [statusColumnarKv.dynamicTail] : []),
    ];
    if (remaining.length === 0 && suspendedActive.length === 0) {
      lines.push(
        '全部场已完成——请调 end_batch({outcome:"done"}) 收口，然后按协议收尾（present_result + L0 全景 + 验收项 + stale 引导）。',
      );
    } else {
      if (remaining.length > 0) {
        lines.push(`剩余 ${remaining.length} 场：`);
        for (const s of signals) {
          lines.push(formatSignalDigest(s, project.sceneGraph, project.episodeOutlines));
        }
        lines.push(
          '续跑：逐场判轻重（重点场停下问 / 非重点调 write_chapter 带 chapterId）——协议见系统提示词批量段。',
        );
      }
      if (suspendedActive.length > 0) {
        lines.push(
          `挂起 ${suspendedActive.length} 场（出发核查矛盾/超限被跳过，批量继续他章）：${suspendedActive.join(', ')}——待作者决断（改任务卡/改设定/维持原案）后重调 write_chapter 重写该章。`,
        );
      }
    }

    const pendingStorySyncDrafts = loadPendingStorySyncDraftNotices(ctx.projectPath);
    if (pendingStorySyncDrafts.length > 0) {
      const draftSummary = pendingStorySyncDrafts
        .slice(0, 4)
        .map((d) => `${d.chapterId ?? d.episodeId}（${d.patchCount} 条待审：${d.reason}）`)
        .join('；');
      lines.push(
        `【跨章反哺提醒】当前存在 ${pendingStorySyncDrafts.length} 章未落盘的 story-sync 草稿：${draftSummary}。建议先确认/合并上述反哺草稿再开下一章，避免后续章节丢失新出场角色与关系更新。`,
      );
    }

    const enhancedSafetyFallback = resolveBatchEnhancedSafetyFallback(
      ctx.projectPath,
      project.rawDoc,
    );
    if (enhancedSafetyFallback.enabled || enhancedSafetyFallback.requiresLowRefusalModel) {
      lines.push(
        `增强安全拒答兜底状态：enabled=${enhancedSafetyFallback.enabled}（recommendedTags=${enhancedSafetyFallback.recommendedTags.join('/')}）。`,
      );
    }

    return {
      title: `batch_status: ${batch.batchId}`,
      output: lines.join('\n'),
      metadata: {
        type: 'batch_status',
        batch,
        signals,
        worldRadar: statusWorldRadar,
        columnarKv: statusColumnarKv,
        enhancedSafetyFallback,
        ...(isForeignReadonlyView ? { ownedByOtherSession: true, ownerSessionId } : {}),
        ...(tookOverFromSessionId ? { tookOverFromSessionId } : {}),
        ...(pendingStorySyncDrafts.length > 0 ? { pendingStorySyncDrafts } : {}),
        ...(newlyDone.length > 0 ? { newlyDoneSceneIds: newlyDone } : {}),
      },
    };
  },
});

// end_batch

export const endBatchTool = defineTool({
  id: 'end_batch',
  description:
    'Close the active batch writing run (outcome="done" when reaching the anchor or finishing all scenes; outcome="aborted" if stopped by the author). Pass takeover=true to explicitly take over and close an active batch owned by another session in the same project.',
  parameters: z.object({
    outcome: z
      .enum(['done', 'aborted'])
      .describe('done when completed or at anchor; aborted when cancelled by the author'),
    takeover: z
      .boolean()
      .optional()
      .describe(
        'Set true to explicitly take over and close an active batch owned by another session in the same project',
      ),
  }),
  async execute(params, ctx) {
    if (isShowcaseSandboxPath(ctx.projectPath)) {
      return batchRefusal(
        'end_batch',
        '当前项目为只读演示沙盒（00000 / showcase-sandbox），严禁收口写入批量状态或触发 Git 检查点。',
        'showcase-sandbox-readonly',
        { ok: false, reason: 'showcase-sandbox-readonly' },
      );
    }
    if (!canPersistBatchInSession(ctx.projectPath, ctx.sessionId)) {
      if (isChildBatchCaller(ctx.sessionId)) {
        return batchRefusal(
          'end_batch',
          '子代理会话不允许接管或结束主会话批量任务。',
          'child-session-forbidden',
          { ok: false, reason: 'child-session-forbidden' },
        );
      }
      const session = getSession(ctx.sessionId);
      const modeDesc = session
        ? `${session.permissionMode ?? 'unknown'}/${session.sessionRole ?? 'primary'}`
        : 'session-missing';
      return batchRefusal(
        'end_batch',
        `当前会话处于受限模式（${modeDesc}，仅 execution/auto 主会话允许写入），禁止写入批量收口状态或触发 Git 检查点。`,
        'readonly-or-discussion-mode',
        { ok: false, reason: 'readonly-or-discussion-mode' },
      );
    }
    const runs = loadBatchRuns(ctx.projectPath);
    const nonTerminal = (runs ?? [])
      .filter(
        (r) => (r.status === 'running' || r.status === 'paused') && ownedOrOrphanBatch(r, ctx),
      )
      .sort((a, b) => b.createdAt - a.createdAt);
    let targetBatch = nonTerminal[0];
    let tookOverFromSessionId: string | undefined;
    if (!targetBatch) {
      const foreign = resolveForeignBatchForEnd({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
        outcome: params.outcome,
        takeover: params.takeover,
      });
      if (foreign.kind === 'none') {
        return batchRefusal('end_batch', '当前无活跃批量可收口。', 'no-active-batch');
      }
      if (foreign.kind === 'refused') {
        return batchRefusal('end_batch', foreign.output, foreign.reason, foreign.metadata);
      }
      targetBatch = foreign.batch;
      tookOverFromSessionId = foreign.previousSessionId;
    }
    const batch = {
      ...targetBatch,
      status: params.outcome === 'done' ? ('done' as const) : ('aborted' as const),
      updatedAt: Date.now(),
    };
    upsertBatchRun(ctx.projectPath, batch);

    const lines: string[] = [
      ...(tookOverFromSessionId
        ? [`已显式接管原会话（${tookOverFromSessionId}）的活跃批量并执行收口。`]
        : []),
      `批量已${params.outcome === 'done' ? '收口（done）' : '中止（aborted）'}（batchId=${batch.batchId}，完成 ${batch.doneSceneIds.length}/${batch.orderedSceneIds.length} 场）。`,
    ];
    const suspendedLeft = (batch.suspendedSceneIds ?? []).filter(
      (id) => !batch.doneSceneIds.includes(id),
    );
    if (suspendedLeft.length > 0) {
      lines.push(
        `其中 ${suspendedLeft.length} 场挂起未写（出发核查矛盾/超限，等待作者决断后重写该章）：${suspendedLeft.join(', ')}。`,
      );
    }
    if (params.outcome === 'done') {
      markBatchStampReport(ctx.projectPath, batch.batchId, batch.sessionId);
      await triggerMilestoneCheckpointBestEffort(ctx, {
        category: 'batch',
        label: `批量写作收官（${batch.batchId}，完成 ${batch.doneSceneIds.length}/${batch.orderedSceneIds.length} 场）`,
      });
      lines.push(
        '接下来按收尾协议执行：present_result 收尾 + L0 全景（各章 verdict 一行式）+ 待验收项清单 + 若批量写作产生了 stale 字段，引导作者调 diagnose_impacts。',
      );
    } else {
      clearActiveBatchStamp(ctx.projectPath);
    }
    return {
      title: `end_batch: ${batch.batchId}`,
      output: lines.join('\n'),
      metadata: {
        type: 'batch_ended',
        batch,
        ...(tookOverFromSessionId ? { tookOverFromSessionId } : {}),
      },
      ...batchApplied('end_batch'),
    };
  },
});

const setParticipationGearParams = z.object({
  gear: participationGearSchema.describe(
    'Target participation gear: smart (adaptive), steer (ask before each scene), balanced (confirm plan and ask on selected categories), or hands_off (minimal prompts with review checklist)',
  ),
  balancedAskCategories: z
    .array(z.enum(['protagonist_safety', 'information_gap', 'direction_turn']))
    .min(1)
    .optional()
    .describe(
      'Required question categories for balanced gear (defaults to all three; provide only to narrow)',
    ),
  trustAdjudication: z
    .boolean()
    .optional()
    .describe(
      'For hands_off gear: false stops to ask on gray-area findings (default); true trusts adjudicator to proceed. Hard blocking issues always stop.',
    ),
});

export const setParticipationGearTool = defineTool({
  id: 'set_participation_gear',
  description:
    'Set the author participation gear for the current session (smart, steer, balanced, or hands_off). Persists at the session level and takes effect on the next scene or turn without rewriting completed scenes.',
  parameters: setParticipationGearParams,
  async execute(params, ctx) {
    const session = getSession(ctx.sessionId);
    if (!session) {
      return { title: 'set_participation_gear', output: '会话不存在，无法设置档位。' };
    }
    if (isShowcaseSandboxPath(ctx.projectPath)) {
      return {
        title: 'set_participation_gear',
        output: '当前项目为只读演示沙盒（00000 / showcase-sandbox），禁止修改批量参与档位。',
        metadata: { ok: false, reason: 'showcase-sandbox-readonly' },
      };
    }
    const capabilityMode =
      getSessionCapabilityMode(ctx.sessionId) ??
      resolveAgentCapabilityMode({
        permissionMode: session.permissionMode,
        behaviorMode: session.behaviorMode,
        hasActiveExecutionGrant: session.permissionMode === 'execution',
      });
    if (session.permissionMode === 'readonly' || capabilityMode === 'readonly') {
      return {
        title: 'set_participation_gear',
        output: '当前会话为只读模式，禁止修改参与档位。',
        metadata: { ok: false, reason: 'readonly-mode' },
      };
    }
    // 直接字段更新（非 setSessionParticipationGear 的 running 拒绝路径——chat 工具天然在运行中调用；
    // gear 消费点在 prompt 构建/下场判轻重，mid-run 写入安全且正是「下一场生效」语义，design §2.1）。
    updateSessionParticipationGear(ctx.sessionId, params.gear, {
      ...(params.balancedAskCategories
        ? { balancedAskCategories: params.balancedAskCategories }
        : {}),
      ...(params.trustAdjudication !== undefined
        ? { trustAdjudication: params.trustAdjudication }
        : {}),
    });
    const liveSession = getSession(ctx.sessionId);
    const liveGear = liveSession?.participationGear ?? params.gear;
    const liveCats = liveSession?.balancedAskCategories ?? BALANCED_ASK_CATEGORIES_DEFAULT;
    const liveTrust = liveSession?.trustAdjudication ?? false;
    return {
      title: `set_participation_gear: ${liveGear}`,
      output:
        `参与档位已设置为 ${liveGear}（下一轮/下一场生效）。` +
        (liveGear === 'balanced' ? `balanced 圈定必问类别：${liveCats.join(' / ')}。` : '') +
        (liveGear === 'hands_off'
          ? `灰区处置 trustAdjudication=${liveTrust}${liveTrust ? '（信裁决器初审；BLOCK 硬违规仍必停）' : '（仍停下问，安全默认）'}。`
          : '') +
        '请向作者确认已切换。',
    };
  },
});
