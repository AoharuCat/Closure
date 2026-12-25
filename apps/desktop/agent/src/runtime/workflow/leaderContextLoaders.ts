import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../../logger';
import { resolveClosureConfigDir } from '../closureUserDirs';
import { getDefaultRunStateStore, RunStateStore } from '../runState';
import type {
  AssetCard,
  CommitmentEntry,
  CreativeFieldKey,
  CreativePreferences,
  EpisodeOutline,
  SceneGraphIssue,
  SettingCoverageGap,
  SettingPrefixInput,
  StoryDecision,
} from '@closure/shared-contracts';
import {
  assetCardsSchema,
  collectRelevantDecisions,
  compileSettingPrefix,
  creativeBriefSchema,
  creativeFieldKeys,
  creativePreferencesSchema,
  episodeOutlinesSchema,
  findArcCoverageGaps,
  readGrowthCurveSkipCount,
  sceneGraphSchema,
  storyDecisionSchema,
  validateSceneGraph,
} from '@closure/shared-contracts';
import {
  computePipelineStage,
  countCharacterCards,
  findSettingCoverageGaps,
} from '@closure/shared-contracts/agent-tools';
import * as yaml from 'yaml';
import { resolveEpisodeId } from '../../nodes/chapter-nodes';
import { MAX_BG_AUTO_RESUME_ATTEMPTS, type SessionState } from '../../types';
import { projectAssetCardSummaries } from '../researchRecommendation';
import {
  loadProjectCardSchemaSync,
  resolveProjectAllowAdult,
} from '../../context/sharedStoryContext';
import { getBgTaskRegistry } from '../bgTasks';
import { YAML_BOM } from './eventsAndGuards';
import type {
  ArcCoverageLeaderInfo,
  BgPendingResultInfo,
  InterruptedTaskLeaderInfo,
  MentionSignalsLeaderInfo,
  PipelineStageLeaderInfo,
  ProjectYamlReadResult,
} from './types/runtimeOptionsAndLeaderTypes';

export async function readProjectYamlOnce(projectPath: string): Promise<ProjectYamlReadResult> {
  let raw: string;
  try {
    raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8');
  } catch (err) {
    return { kind: 'unreadable', err };
  }
  const bomStripped = raw.charCodeAt(0) === YAML_BOM ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = yaml.parse(bomStripped);
  } catch (err) {
    return { kind: 'malformed_yaml', err };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'non_object' };
  }
  return { kind: 'ok', doc: parsed as Record<string, unknown> };
}

export function unwrapProjectYamlForLeader(
  projectPath: string,
  result: ProjectYamlReadResult,
  skipLabel: string,
): Record<string, unknown> | null {
  if (result.kind === 'unreadable') {
    logger.warn(
      { err: result.err instanceof Error ? result.err.message : String(result.err), projectPath },
      `appendSessionStateNote: project.yaml unreadable → skip ${skipLabel}`,
    );
    return null;
  }
  if (result.kind === 'malformed_yaml') {
    logger.warn(
      { err: result.err instanceof Error ? result.err.message : String(result.err), projectPath },
      `appendSessionStateNote: project.yaml malformed yaml → skip ${skipLabel}`,
    );
    return null;
  }
  if (result.kind === 'non_object') return null;
  return result.doc;
}

export async function loadStructureIssuesForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<{ top: SceneGraphIssue[]; total: number } | null> {
  const doc = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'structure issues',
  );
  if (!doc) return null;
  const sceneGraphRaw = doc.scene_graph;
  if (sceneGraphRaw === undefined) return { top: [], total: 0 };
  if (sceneGraphRaw === null || typeof sceneGraphRaw !== 'object' || Array.isArray(sceneGraphRaw)) {
    logger.warn(
      { projectPath },
      'appendSessionStateNote: project.yaml scene_graph malformed (non-object) → skip structure issues',
    );
    return null;
  }
  const sceneGraphParse = sceneGraphSchema.safeParse(sceneGraphRaw);
  if (!sceneGraphParse.success) {
    logger.warn(
      { projectPath },
      'appendSessionStateNote: project.yaml scene_graph schema parse failed → skip structure issues',
    );
    return null;
  }
  // Top 5 by severity（error > warning > info）防 prompt 撑大。返 total 供注入标截断（BMad CR Edge-002：
  // 避「修一条后第 6 条浮入看似回归」的幻影回归——leader 知道总数才不会低估/误报）。
  // BMad CR 组4：isolated-node 先聚合再参与 top 切片——40 场景新图的合法草稿态会产生
  // ~40 条同质 info 行，把真正的问题挤出前 5 还烧 token；聚合成单行计数摘要、尾置
  // （真实问题优先占位），leader 需要逐场景细节时走工作台/校验面板面。
  const issues = validateSceneGraph(sceneGraphParse.data);
  const isolatedCount = issues.filter((i) => i.code === 'isolated-node').length;
  const nonIsolated = issues.filter((i) => i.code !== 'isolated-node');
  const collapsed: SceneGraphIssue[] = [...nonIsolated];
  if (isolatedCount > 0) {
    collapsed.push({
      code: 'isolated-node',
      severity: 'info',
      message: `还有 ${isolatedCount} 个未连接场景（孤立悬在结构外，草稿期合法，不影响读者）。`,
      targets: [],
      suggestion: '作者要我接线时，用 scene_graph_update 补 CAUSAL/SUSPENSE 边即可。',
    });
  }
  const severityRank = { error: 0, warning: 1, info: 2 } as const;
  collapsed.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  return { top: collapsed.slice(0, 5), total: collapsed.length };
}

const INTERRUPTED_TASKS_TOP = 5;

export function loadInterruptedTasksForLeader(
  session: SessionState,
  runStateStore: RunStateStore = getDefaultRunStateStore(),
): { top: InterruptedTaskLeaderInfo[]; total: number } | null {
  try {
    const registryRef = getBgTaskRegistry();
    if (session.projectPath) {
      registryRef.hydrateProject(session.projectPath);
    }
    const candidates: InterruptedTaskLeaderInfo[] = [];
    const bgRecords = session.projectPath
      ? registryRef.listByProject(session.projectPath)
      : registryRef.listByParent(session.id);

    for (const record of bgRecords) {
      if (record.status !== 'interrupted' && record.status !== 'failed') continue;
      const autoResumeCount = record.autoResumeCount ?? 0;
      if (autoResumeCount >= MAX_BG_AUTO_RESUME_ATTEMPTS) continue;
      candidates.push({
        kind: 'bg-task',
        taskId: record.taskId,
        role: record.role,
        status: record.status,
        digest: record.promptDigest,
        autoResumeCount,
        updatedAt: record.updatedAt,
        parentSessionId: record.parentSessionId,
        fromOtherSession: record.parentSessionId !== session.id,
      });
    }

    const chainSnap = runStateStore.getChainSnapshot(session.id);
    if (
      chainSnap &&
      chainSnap.resumable === true &&
      (chainSnap.status === 'error' || chainSnap.status === 'aborted')
    ) {
      const epId = resolveEpisodeId(chainSnap.artifacts['chapter_brief_input']) ?? '当前章';
      candidates.push({
        kind: 'chapter-chain',
        taskId: chainSnap.runId,
        role: 'chapter-chain',
        status: chainSnap.status,
        digest: `${epId}（已完成 ${chainSnap.completedNodes.length} 步${chainSnap.failedNodeId ? `，停于 ${chainSnap.failedNodeId}` : ''}）`,
        autoResumeCount: 0,
        updatedAt: 0,
      });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      top: candidates.slice(0, INTERRUPTED_TASKS_TOP),
      total: candidates.length,
    };
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), sessionId: session.id },
      'loadInterruptedTasksForLeader: read failed → segment omitted',
    );
    return null;
  }
}

/** Per-category cap for pending/running background tasks in session state note. */
const BG_PENDING_RESULTS_TOP = 3;

/** Loads unclaimed completed toast tasks for current session plus running/unclaimed tasks from peer sessions in the same project. */
export function loadBgPendingResultsForLeader(
  parentSessionId: string,
  projectPath?: string,
): { top: BgPendingResultInfo[]; total: number } | null {
  try {
    const registry = getBgTaskRegistry();
    if (projectPath) registry.hydrateProject(projectPath);
    const ownPending = registry
      .listByParent(parentSessionId)
      .filter(
        (record) =>
          record.status === 'completed' && record.claimed !== true && record.notify === 'toast',
      )
      .sort((a, b) => a.updatedAt - b.updatedAt);
    const otherSessionTasks = projectPath
      ? registry
          .listByProject(projectPath)
          .filter(
            (record) =>
              record.parentSessionId !== parentSessionId &&
              (record.status === 'running' ||
                (record.status === 'completed' && record.claimed !== true)),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt)
      : [];
    const total = ownPending.length + otherSessionTasks.length;
    if (total === 0) return null;
    const mapEntry = (
      record: (typeof ownPending)[number],
      fromOtherSession: boolean,
    ): BgPendingResultInfo => ({
      taskId: record.taskId,
      role: record.role,
      childSessionId: record.childSessionId,
      digest: record.promptDigest,
      completedAt: record.updatedAt,
      parentSessionId: record.parentSessionId,
      status: record.status === 'running' ? 'running' : 'completed',
      ...(fromOtherSession ? { fromOtherSession: true } : {}),
    });
    const top = [
      ...ownPending.slice(0, BG_PENDING_RESULTS_TOP).map((r) => mapEntry(r, false)),
      ...otherSessionTasks.slice(0, BG_PENDING_RESULTS_TOP).map((r) => mapEntry(r, true)),
    ];
    return { top, total };
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), parentSessionId },
      'loadBgPendingResultsForLeader: registry read failed → segment omitted',
    );
    return null;
  }
}

// Read field_metadata from project.yaml to detect stale fields for leader state note.
export async function loadStaleFieldsForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<{ staleFields: CreativeFieldKey[]; total: number } | null> {
  const doc = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'stale fields',
  );
  if (!doc) return null;
  const fmRaw = doc.field_metadata;
  // field_metadata 缺/non-object → 视为无 stale（mirror listStaleFieldsHandler：meta = doc.field_metadata ?? {}
  // → 空 map → 无 stale）。project.yaml 可读但无 field_metadata = 合法「全最新」态，非降级。
  const fieldMetadata =
    fmRaw && typeof fmRaw === 'object' && !Array.isArray(fmRaw)
      ? (fmRaw as Record<string, { stale?: unknown } | undefined>)
      : {};
  // 按 creativeFieldKeys enum 序过滤 stale===true（mirror diagnose-impacts findStaleFields +
  // listStaleFieldsHandler——非 Object.entries 依赖 yaml 写入序，保序稳定）。
  const staleFields = creativeFieldKeys.filter((key) => fieldMetadata[key]?.stale === true);
  return { staleFields, total: staleFields.length };
}

// Read scene_graph + asset_cards from project.yaml to compute setting coverage gaps.
export async function loadSettingCoverageForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<{ top: SettingCoverageGap[]; total: number; characterCardCount: number } | null> {
  const obj = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'setting coverage',
  );
  if (!obj) return null;
  const sceneGraphRaw = obj.scene_graph;
  let parsedSceneGraph: ReturnType<typeof sceneGraphSchema.parse> | undefined;
  if (sceneGraphRaw !== undefined) {
    if (
      sceneGraphRaw === null ||
      typeof sceneGraphRaw !== 'object' ||
      Array.isArray(sceneGraphRaw)
    ) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml scene_graph malformed (non-object) → skip setting coverage',
      );
      return null;
    }
    const sceneGraphParse = sceneGraphSchema.safeParse(sceneGraphRaw);
    if (!sceneGraphParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml scene_graph schema parse failed → skip setting coverage',
      );
      return null;
    }
    parsedSceneGraph = sceneGraphParse.data;
  }
  let assetCards: AssetCard[] | undefined;
  if (obj.asset_cards !== undefined) {
    if (!Array.isArray(obj.asset_cards)) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml asset_cards malformed (non-array) → skip setting coverage',
      );
      return null;
    }
    const cardsParse = assetCardsSchema.safeParse(obj.asset_cards);
    if (!cardsParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml asset_cards schema parse failed → skip setting coverage',
      );
      return null;
    }
    assetCards = cardsParse.data;
  }
  if (!parsedSceneGraph) {
    return { top: [], total: 0, characterCardCount: countCharacterCards(assetCards) };
  }
  // Top 5 by 输出序（findSettingCoverageGaps 确定性排序：dangling_ref warning 先、scene_no_refs info 后）
  // 防 prompt 撑大。返 total 供注入标截断（mirror 结构 issues top-N + total 模式，BMad CR Edge-002）。
  const gaps = findSettingCoverageGaps(parsedSceneGraph, assetCards);
  // dogfood R2 #21B：零角色卡机械计数同载（「轻装上阵」跳过建卡时 coverage 闸因 refs 空而失明——
  // 场景不标 assetRefs 就零 dangling，写手设定供给空转无信号。计数是单源纯函数，非语义判定）。
  return {
    top: gaps.slice(0, 5),
    total: gaps.length,
    characterCardCount: countCharacterCards(assetCards),
  };
}

export async function loadOpenDecisionsForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<{ top: StoryDecision[]; total: number } | null> {
  const doc = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'open decisions',
  );
  if (!doc) return null;
  const novel = doc.novel;
  if (novel === undefined) return { top: [], total: 0 };
  if (novel === null || typeof novel !== 'object' || Array.isArray(novel)) return null;
  const rawDecisions = (novel as Record<string, unknown>).story_decisions;
  if (rawDecisions === undefined) return { top: [], total: 0 }; // 合法空（无决策）
  if (!Array.isArray(rawDecisions)) return null; // 形态坏 → 不可信不判
  const decisions = rawDecisions.flatMap((d) => {
    const r = storyDecisionSchema.safeParse(d);
    return r.success ? [r.data] : [];
  });
  const open = collectRelevantDecisions(decisions, {
    status: 'open',
    newestFirst: true,
    includeEpisodeScoped: true,
  });
  // Top 3 防 prompt 撑大；返 total 标截断（mirror top-N + total 模式）。
  return { top: open.slice(0, 3), total: open.length };
}

// Story 8.5（design §5.2）：读 project.yaml 的 growth_curve + episode_outlines + asset_cards 跑纯代码
// findArcCoverageGaps，产弧覆盖状态供 leader（buildInteractionModeSegment）注入。
// mirror loadSettingCoverageForLeader 防御三态（BOM-strip / malformed yaml → null；字段缺省 = 合法空）。
// 范式判据（ADR-3）：纯代码 id 集合存在性比对（零曲线计数 / 集纲 progression 悬空引用的机械事实），
// 永不判「该给谁建弧 / 弧设计得好不好」——那归 leader LLM 引导对话（假信心门红线，prd R1/R4）。
//
// 两态区分（mirror setting coverage 的 asset_cards 哲学）：episode_outlines / asset_cards **缺省** = 合法
// 空（无集纲 / 无卡项目——零曲线不构成缺口，无卡无可锚）；**存在但形态坏**（非数组 / schema fail）→ null
// （不可信数据不判，防误报）。growth_curve 坏形态条目由 readGrowthCurves 宽容归一跳过（好条目照常读），
// 跳过数经 readGrowthCurveSkipCount 透出（CR-002）——注入段「数据坏」态如实显示，非笼统归「零曲线」。
export async function loadArcCoverageForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<ArcCoverageLeaderInfo | null> {
  const obj = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'arc coverage',
  );
  if (!obj) return null;
  // asset_cards：只看有无可锚的**角色卡**（type='character'）——「零曲线 + 有角色卡」才构成值得提的缺口。
  let hasCharacterCards = false;
  if (obj.asset_cards !== undefined) {
    if (!Array.isArray(obj.asset_cards)) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml asset_cards malformed (non-array) → skip arc coverage',
      );
      return null;
    }
    const cardsParse = assetCardsSchema.safeParse(obj.asset_cards);
    if (!cardsParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml asset_cards schema parse failed → skip arc coverage',
      );
      return null;
    }
    hasCharacterCards = cardsParse.data.some((c) => c.type === 'character');
  }
  // episode_outlines：集纲 progression 悬空引用的检查源。缺省 = 无集纲（合法空，无可查，非降级）。
  let episodes: readonly EpisodeOutline[] | undefined;
  if (obj.episode_outlines !== undefined) {
    if (!Array.isArray(obj.episode_outlines)) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml episode_outlines malformed (non-array) → skip arc coverage',
      );
      return null;
    }
    const episodesParse = episodeOutlinesSchema.safeParse(obj.episode_outlines);
    if (!episodesParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml episode_outlines schema parse failed → skip arc coverage',
      );
      return null;
    }
    episodes = episodesParse.data;
  }
  // growth_curve raw 直传——三形态宽容归一在 findArcCoverageGaps / readGrowthCurves 单源内（arc-coverage.ts）。
  // CR-002：坏形态计数（readGrowthCurveSkipCount 单源）透出给注入段——数据坏时如实显示「N 条坏形态被忽略
  // （需手修）」而非「零曲线提议建弧」（同一份坏数据读侧归一为零曲线 + 写侧 corrupt 拒编辑会把作者夹死）。
  const report = findArcCoverageGaps(obj.growth_curve, episodes);
  return {
    totalCurves: report.totalCurves,
    characterIds: report.characterIds,
    gapTop: report.progressionsWithoutCurve.slice(0, 5),
    gapTotal: report.progressionsWithoutCurve.length,
    hasCharacterCards,
    skippedCurveCount: readGrowthCurveSkipCount(obj.growth_curve),
  };
}
