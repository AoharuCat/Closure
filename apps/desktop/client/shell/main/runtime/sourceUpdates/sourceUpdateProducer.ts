/**
 * task2 S5（2026-10-21）：source-update 薄 producer 适配器（thin actual producer adapter）。
 *
 * root source-update 架构（research/source-update-host-root-decisions-20261021.md）步骤 3：
 * 「GLM 的下一个 Task2 macro outcome 供给真实 source/summary/research/index 消费者与 writer
 * producer 转换；一个新的 sourceUpdates 适配器 DI 消费这些 producer 与 native seams；它不拥有
 * 第二队列/存储。」本模块即该适配器——**零第二账本**：状态读 = 既有资格层（qualifyDerived 生成账
 * 回放 + chapterIndexQualification 确定性组料对照）；缺口计划 = 既有 planWorldBackfillGaps（选中
 * 范围先于默认上限）+ summary/index 资格映射；执行 = 既有真实 producer
 * （materializeChapterSummaryCore / reindexChapter）与注入的世界提取 port。native host 的
 * bind-only/action/detached 端口归 workbench_backend——本模块只提供 typed seam，不造 runner。
 *
 * 关键裁定落地（root decisions 原文）：
 *  - **Select before truncation**：planSourceUpdateGaps 的选中集透传 planWorldBackfillGaps
 *    selectedEpisodeIds（缺口全量保留不截断）。
 *  - **Payload reuse only for exact still-qualified outputs**：执行前先资格判定——current 的
 *    stage **原样复用**（'current-reused'，零重算/零模型调用）；不 current 才走真实 producer。
 *    axis 成功计数不是可复用提取载荷——世界 stage 的复用判据是 qualifyDerived 生成账闭包回放。
 *  - **Deterministic stages create no dummy model calls**：summary stage 是纯确定性物化；
 *    index stage 缺省沿用 reindexChapter 的 embed 门（resolveModel→null 时如实 FTS-only/
 *    pending_embed，不伪造向量）；world stage 无注入 port 时如实 'host-required'（不空转、
 *    不铸假 generation/usage）。
 *  - **A prepared artifact is not sent input; completed model output is not published until its
 *    real sink succeeds**：各 stage 直接调真实 producer 落真实 sink；本层不预发、不代收。
 *
 * 范式判据（ADR-3）：资格读 + 计划映射 + 既有 producer 调度，零语义判断。
 */
import {
  planWorldBackfillGaps,
  type WorldBackfillBlocked,
  type WorldBackfillGapReason,
} from '../../db/worldStateBackfill';
import {
  materializeChapterSummaryCore,
  readOrderedEpisodeIds,
  waitForSummaryIndexQueue,
} from '../../db/worldStateMaterialize';
import { readChapterSummaryGeneration } from '../../db/worldStateRepository';
import {
  queryMentionLedger,
  readMentionBasisJson,
} from '@closure/storage-engine/db/mentionLedgerRepository';
import { getDb } from '@closure/storage-engine/db';
import {
  readChapterSourceChecked,
  readChapterSynopsis,
  reindexChapter,
  resolveChapterIdForEpisodeInProject,
  resolveEpisodeMetaForChapter,
  type ChapterReindexDeps,
} from '../../db/chapterChunkIndexer';
import {
  qualifyChapterIndexStage,
  type ChapterIndexStageQualification,
  type ChapterIndexStageReason,
  type ChapterIndexStageStatus,
} from '../../db/chapterIndexQualification';
import { getLogger } from '@closure/shell-core/logger';
import { qualifyDerived, resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithSha } from '../nativeChapterSourceReceipt';
import {
  resolveEffectiveWorldSimAutonomyMode,
  type WorldSimAutonomyMode,
} from '@closure/shared-contracts';
import { loadProject } from '../../sync';

/** source-update 的完整 9 阶段（与 WORKBENCH_SOURCE_UPDATE_STAGES 对齐；严格按依赖序执行）。 */
export const SOURCE_UPDATE_STAGE_ORDER = [
  'world',
  'summary',
  'index',
  'promise',
  'arc',
  'mention',
  'story-sync',
  'atlas',
  'world-sim',
] as const;

export type SourceUpdateStage = (typeof SOURCE_UPDATE_STAGE_ORDER)[number];

/** 扩展的 6 个衍生闭环阶段（在 world/summary/index 之后执行）。 */
export type ExtendedSourceUpdateStage = Exclude<SourceUpdateStage, 'world' | 'summary' | 'index'>;

export const EXTENDED_SOURCE_UPDATE_STAGES: readonly ExtendedSourceUpdateStage[] = [
  'promise',
  'arc',
  'mention',
  'story-sync',
  'atlas',
  'world-sim',
] as const;

/** 单阶段资格状态（统一呈现面；语义按各阶段真实判据）。 */
export interface SourceUpdateStageState {
  status: 'current' | 'stale' | 'partial' | 'missing' | 'unverified' | 'unavailable';
  reason?: string;
  detail?: string;
}

/** 单 episode 的 9 阶段资格快照（native host detached read 的数据面）。 */
export interface SourceUpdateEpisodeStages {
  episodeId: string;
  /** episode→chapter 映射（index/mention/atlas 阶段定位）；undefined = unmapped。 */
  chapterId?: string;
  world: SourceUpdateStageState;
  summary: SourceUpdateStageState;
  index: SourceUpdateStageState;
  promise: SourceUpdateStageState;
  arc: SourceUpdateStageState;
  mention: SourceUpdateStageState;
  'story-sync': SourceUpdateStageState;
  atlas: SourceUpdateStageState;
  'world-sim': SourceUpdateStageState;
}

function summaryDegradedNoteOf(projectId: string, episodeId: string): string | undefined {
  try {
    const row = readChapterSummaryGeneration(projectId, episodeId);
    if (!row) return undefined;
    const parsed = JSON.parse(row.summaryJson) as { degradedNote?: unknown };
    return typeof parsed?.degradedNote === 'string' && parsed.degradedNote.trim().length > 0
      ? parsed.degradedNote.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function safeCheckTableRowExists(sql: string, ...params: unknown[]): boolean {
  try {
    const db = getDb();
    return Boolean(db.prepare(sql).get(...params));
  } catch {
    return false;
  }
}

function isWorldSimActiveForProject(projectPath: string, projectId: string): boolean {
  try {
    const doc = loadProject(projectPath) as {
      world_sim_v2?: { enabled?: boolean; autonomyMode?: WorldSimAutonomyMode };
      creative_preferences?: { worldSimAutonomyMode?: WorldSimAutonomyMode };
      asset_cards?: Array<{
        type?: string;
        npcAutonomy?: {
          independentAgenda?: string;
          localSuperiority?: string;
          resourceCeiling?: string;
          flipPrerequisites?: string;
        };
      }>;
    } | null;
    if (!doc) return false;
    const configuredAutonomyMode =
      doc.world_sim_v2?.autonomyMode ?? doc.creative_preferences?.worldSimAutonomyMode;
    const hasCardNpcAutonomy = (doc.asset_cards ?? []).some((card) => {
      if (card?.type !== 'character' || !card.npcAutonomy) return false;
      const a = card.npcAutonomy;
      return Boolean(
        a.independentAgenda?.trim() ||
          a.localSuperiority?.trim() ||
          a.resourceCeiling?.trim() ||
          a.flipPrerequisites?.trim(),
      );
    });
    const hasClockRows = safeCheckTableRowExists(
      'SELECT 1 FROM closure_world_sim_clock WHERE project_id = ? LIMIT 1',
      projectId,
    );
    const hasCommittedTicks = safeCheckTableRowExists(
      "SELECT 1 FROM closure_world_sim_tick WHERE project_id = ? AND status = 'committed' LIMIT 1",
      projectId,
    );
    const hasAnyNpcAutonomy = hasCardNpcAutonomy || hasClockRows;
    const isNewOrEnabledProject =
      doc.world_sim_v2?.enabled === true ||
      configuredAutonomyMode !== undefined ||
      hasCommittedTicks;
    const effectiveMode = resolveEffectiveWorldSimAutonomyMode(
      configuredAutonomyMode,
      hasAnyNpcAutonomy,
      isNewOrEnabledProject,
    );
    if (effectiveMode === 'passive_ledger') return false;
    if (doc.world_sim_v2?.enabled === false && configuredAutonomyMode === undefined) return false;
    return hasAnyNpcAutonomy || hasCommittedTicks;
  } catch {
    return false;
  }
}

function qualifyExtendedStages(
  projectPath: string,
  projectId: string,
  episodeId: string,
  chapterId: string | undefined,
  world: SourceUpdateStageState,
  summary: SourceUpdateStageState,
): Record<ExtendedSourceUpdateStage, SourceUpdateStageState> {
  const degradedNote = summaryDegradedNoteOf(projectId, episodeId);
  const summaryRow = (() => {
    try {
      return readChapterSummaryGeneration(projectId, episodeId);
    } catch {
      return undefined;
    }
  })();

  const mention: SourceUpdateStageState = (() => {
    if (chapterId === undefined) {
      return {
        status: 'unavailable',
        reason: 'episode-unmapped',
        detail: 'no chapter mapping for episode',
      };
    }
    try {
      const rows = queryMentionLedger(projectId, { episodeId });
      if (rows.length === 0) {
        return {
          status: 'missing',
          reason: 'never-extracted',
          detail: 'no mention ledger rows for episode',
        };
      }
      const hasDegraded = rows.some((r) => r.source === 'conservative');
      if (
        hasDegraded ||
        degradedNote !== undefined ||
        summary.status === 'stale' ||
        world.status === 'stale'
      ) {
        return {
          status: 'stale',
          reason:
            hasDegraded || degradedNote !== undefined ? 'mention-degraded' : 'dependencies-drifted',
          detail:
            degradedNote ?? 'chapter prose or upstream generation drifted since mention extraction',
        };
      }
      const basis = readMentionBasisJson(projectId, episodeId);
      if (world.status === 'current' && (basis !== null || rows.some((r) => r.source === 'full'))) {
        return { status: 'current', detail: `${rows.length} mention rows aligned` };
      }
      return {
        status: 'unverified',
        reason: 'no-qualified-observation',
        detail: `${rows.length} mention rows without current world/basis proof`,
      };
    } catch (err) {
      return {
        status: 'unavailable',
        reason: 'qualification-failed',
        detail: `mention qualification failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  })();

  const deriveWorldDependent = (
    stageLabel: string,
    hasEvidence: () => boolean,
    missingDetail: string,
    currentDetail: string,
  ): SourceUpdateStageState => {
    if (world.status === 'unavailable') {
      return { status: 'unavailable', reason: world.reason, detail: world.detail };
    }
    if (world.status === 'stale' || summary.status === 'stale' || degradedNote !== undefined) {
      return {
        status: 'stale',
        reason: 'dependencies-drifted',
        detail: degradedNote ?? `${stageLabel} drifted after chapter edit or world change`,
      };
    }
    try {
      if (world.status === 'current' && hasEvidence()) {
        return { status: 'current', detail: currentDetail };
      }
      return { status: 'unverified', reason: 'no-qualified-observation', detail: missingDetail };
    } catch (err) {
      return {
        status: 'unavailable',
        reason: 'qualification-failed',
        detail: `${stageLabel} qualification failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  const promise = deriveWorldDependent(
    'promise',
    () => summaryRow !== undefined && degradedNote === undefined,
    'promise reconciliation not yet verified for current chapter generation',
    'promise ledger aligned with current world generation',
  );

  const hasArcAuditSummary = safeCheckTableRowExists(
    'SELECT 1 FROM closure_arc_summary WHERE project_id = ? LIMIT 1',
    projectId,
  );
  const arc = deriveWorldDependent(
    'arc',
    () => (hasArcAuditSummary || summaryRow !== undefined) && degradedNote === undefined,
    'arc ledger not yet verified for current chapter generation',
    hasArcAuditSummary
      ? 'arc audit summary aligned with current world generation'
      : 'arc ledger aligned with current chapter generation (no arc boundary audit triggered yet)',
  );

  const storySync = deriveWorldDependent(
    'story-sync',
    () =>
      (safeCheckTableRowExists(
        'SELECT 1 FROM closure_feedback_ledger WHERE project_id = ? AND episode_id = ? LIMIT 1',
        projectId,
        episodeId,
      ) ||
        summaryRow !== undefined) &&
      degradedNote === undefined,
    'story-sync not yet verified for current chapter generation',
    'story-sync aligned with current chapter generation',
  );

  const atlas: SourceUpdateStageState =
    chapterId === undefined
      ? {
          status: 'unavailable',
          reason: 'episode-unmapped',
          detail: 'no chapter mapping for episode',
        }
      : deriveWorldDependent(
          'atlas',
          () => summaryRow !== undefined && degradedNote === undefined,
          'atlas sync not yet verified for current chapter generation',
          'atlas sync aligned with current world generation',
        );

  const worldSimActive = isWorldSimActiveForProject(projectPath, projectId);
  const worldSim: SourceUpdateStageState = !worldSimActive
    ? world.status === 'unavailable'
      ? { status: 'unavailable', reason: world.reason, detail: world.detail }
      : {
          status: 'current',
          reason: 'world-sim-disabled',
          detail: 'world-sim is disabled or in passive_ledger mode (no simulation tick required)',
        }
    : deriveWorldDependent(
        'world-sim',
        () =>
          safeCheckTableRowExists(
            "SELECT 1 FROM closure_world_sim_tick WHERE project_id = ? AND status = 'committed' AND as_of_episode_id = ? LIMIT 1",
            projectId,
            episodeId,
          ),
        'no world-sim tick recorded for episode',
        'world-sim tick aligned with current world generation',
      );

  return {
    promise,
    arc,
    mention,
    'story-sync': storySync,
    atlas,
    'world-sim': worldSim,
  };
}

/**
 * 读一组 episode（缺省全集 = readOrderedEpisodeIds；显式空数组 = 空快照）的 9 阶段资格。纯读：
 * 资格层 + 索引对照 + 映射解析，零执行、零模型调用。身份闸失败 → world/summary 及下游衍生阶段如实
 * 'unavailable'/'identity-unresolved'（不猜身份）；index 另核实际消费 synopsis 的摘要闭包，
 * 无映射 → 'episode-unmapped'。单 episode 资格异常按 episode 折叠（S5 review：不击穿整份
 * 快照）。
 */
export async function readSourceUpdateStageState(
  projectPath: string,
  projectId: string,
  episodeIds?: readonly string[],
): Promise<SourceUpdateEpisodeStages[]> {
  const ids =
    episodeIds !== undefined ? [...new Set(episodeIds)] : await readOrderedEpisodeIds(projectPath);
  const identity = resolveProjectWorkIdentity(projectPath);
  const out: SourceUpdateEpisodeStages[] = [];
  for (const episodeId of ids) {
    const chapterId = await resolveChapterIdForEpisodeInProject(projectPath, episodeId);
    if (!identity.ok) {
      const unresolved: SourceUpdateStageState = {
        status: 'unavailable',
        reason: 'identity-unresolved',
        detail: identity.errorKind,
      };
      out.push({
        episodeId,
        ...(chapterId !== undefined ? { chapterId } : {}),
        world: unresolved,
        summary: unresolved,
        index:
          chapterId === undefined
            ? {
                status: 'unavailable',
                reason: 'episode-unmapped',
                detail: 'no chapter mapping for episode',
              }
            : await indexStateOf(projectId, projectPath, chapterId),
        promise: unresolved,
        arc: unresolved,
        mention:
          chapterId === undefined
            ? {
                status: 'unavailable',
                reason: 'episode-unmapped',
                detail: 'no chapter mapping for episode',
              }
            : unresolved,
        'story-sync': unresolved,
        atlas:
          chapterId === undefined
            ? {
                status: 'unavailable',
                reason: 'episode-unmapped',
                detail: 'no chapter mapping for episode',
              }
            : unresolved,
        'world-sim': unresolved,
      });
      continue;
    }
    const work = identity.identity;
    // S5 review（CR-38）：per-episode 折叠——单 episode 的资格层异常只污染该行（unavailable/
    // qualification-failed），不击穿整份快照（mirror planWorldBackfillGaps 的 catch 语义）。
    const worldQual = await qualifyEpisodeAxis(() =>
      qualifyDerived({
        projectPath,
        product: { work, domain: 'world-generation', sourceId: episodeId },
      }),
    );
    const summaryQual = await qualifyEpisodeAxis(() =>
      qualifyDerived({
        projectPath,
        product: { work, domain: 'chapter-summary', sourceId: episodeId },
      }),
    );
    const worldState: SourceUpdateStageState = {
      status: worldQual.status as SourceUpdateStageState['status'],
      reason: worldQual.reason,
      detail: worldQual.detail,
    };
    const summaryState: SourceUpdateStageState = {
      status: summaryQual.status as SourceUpdateStageState['status'],
      reason: summaryQual.reason,
      detail: summaryQual.detail,
    };
    const extended = qualifyExtendedStages(
      projectPath,
      projectId,
      episodeId,
      chapterId,
      worldState,
      summaryState,
    );
    out.push({
      episodeId,
      ...(chapterId !== undefined ? { chapterId } : {}),
      world: worldState,
      summary: summaryState,
      index:
        chapterId === undefined
          ? {
              status: 'unavailable',
              reason: 'episode-unmapped',
              detail: 'no chapter mapping for episode',
            }
          : await indexStateOf(projectId, projectPath, chapterId),
      ...extended,
    });
  }
  return out;
}

/** 单轴资格读取的异常折叠（qualification 层抛错 → unavailable/qualification-failed 快照行）。 */
async function qualifyEpisodeAxis<T extends { status: string; reason?: string; detail?: string }>(
  run: () => Promise<T>,
): Promise<T | { status: 'unavailable'; reason: 'qualification-failed'; detail: string }> {
  try {
    return await run();
  } catch (err) {
    return {
      status: 'unavailable',
      reason: 'qualification-failed',
      detail: `qualifyDerived threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function indexStateOf(
  projectId: string,
  projectDir: string,
  chapterId: string,
): Promise<SourceUpdateStageState> {
  return (await qualifySourceUpdateIndex(projectId, projectDir, chapterId)).state;
}

function stageStateOf(value: SourceUpdateStageState): SourceUpdateStageState {
  return {
    status: value.status,
    ...(value.reason !== undefined ? { reason: value.reason } : {}),
    ...(value.detail !== undefined ? { detail: value.detail } : {}),
  };
}

/** Assembly/embedding facts remain the index writer's facts. A consumed synopsis
 * additionally needs its real summary closure; identical prefix bytes prove no basis.
 * All three update surfaces use this read, without changing the query qualification.
 */
async function qualifySourceUpdateIndex(
  projectId: string,
  projectDir: string,
  chapterId: string,
): Promise<{
  assembly: ChapterIndexStageQualification;
  state: SourceUpdateStageState;
  synopsisBlocked: boolean;
  summaryPrerequisite?: { episodeId: string; state: SourceUpdateStageState };
}> {
  const identity = resolveProjectWorkIdentity(projectDir);
  // Bookend the real parser/reader inputs across this finite set of awaits. These
  // are existing source bytes, not a new revision clock or an atomic filesystem.
  const sourceSnapshot = () => {
    const source = readChapterSourceChecked(projectDir, chapterId);
    return JSON.stringify(
      source.kind === 'text' ? { kind: source.kind, text: source.text } : { kind: source.kind },
    );
  };
  let documentSha: string | undefined;
  try {
    documentSha = readNativeChapterProjectDocumentWithSha(projectDir).sha256;
  } catch {
    /* reported with assembly below */
  }
  const sourceBefore = sourceSnapshot();
  let assembly = await qualifyChapterIndexStage(projectId, projectDir, chapterId);
  let consumesSynopsis = false;
  const blocked = (dependency: SourceUpdateStageState, episodeId?: string) => ({
    assembly,
    synopsisBlocked: true,
    ...(episodeId !== undefined
      ? { summaryPrerequisite: { episodeId, state: stageStateOf(dependency) } }
      : {}),
    state: {
      status: dependency.status,
      ...(dependency.reason !== undefined ? { reason: dependency.reason } : {}),
      detail: `${consumesSynopsis ? 'consumed synopsis' : 'index prerequisite'}: ${dependency.status}${dependency.reason ? `/${dependency.reason}` : ''}: ${dependency.detail ?? ''}; index assembly: ${assembly.status}${assembly.reason ? `/${assembly.reason}` : ''}: ${assembly.detail}`,
    },
  });
  if (!identity.ok || identity.identity.registryId !== projectId) {
    return blocked({
      status: 'unavailable',
      reason: 'identity-unresolved',
      detail: identity.ok ? 'registry identity mismatch' : identity.errorKind,
    });
  }
  const contextStillMatches = () => {
    const fresh = resolveProjectWorkIdentity(projectDir);
    if (
      !fresh.ok ||
      fresh.identity.registryId !== projectId ||
      fresh.identity.workId !== identity.identity.workId
    )
      return false;
    try {
      return (
        documentSha !== undefined &&
        readNativeChapterProjectDocumentWithSha(projectDir).sha256 === documentSha &&
        sourceSnapshot() === sourceBefore
      );
    } catch {
      return false;
    }
  };
  const changed = () =>
    blocked({
      status: 'stale',
      reason: 'dependency-not-current',
      detail:
        'chapter source, mapping or work context changed during index qualification; re-read required',
    });
  // Missing/unreadable prose and empty chapters consume no synopsis prefix.
  if (
    assembly.status === 'unavailable' ||
    assembly.reason === 'file-absent' ||
    assembly.expectedChunkCount === 0
  ) {
    return { assembly, state: stageStateOf(assembly), synopsisBlocked: false };
  }
  const mapping = await resolveEpisodeMetaForChapter(projectDir, chapterId);
  const { episodeId } = mapping;
  const synopsis = readChapterSynopsis(projectId, episodeId);
  consumesSynopsis = synopsis !== undefined;
  if (!consumesSynopsis || episodeId === undefined) {
    // CR31: absence observed after mapping cannot certify an older prefixed
    // assembly. Re-read the actual no-synopsis assembly and its mapping context.
    assembly = await qualifyChapterIndexStage(projectId, projectDir, chapterId);
    const freshMapping = await resolveEpisodeMetaForChapter(projectDir, chapterId);
    if (
      freshMapping.episodeId !== mapping.episodeId ||
      freshMapping.episodeIndex !== mapping.episodeIndex ||
      readChapterSynopsis(projectId, freshMapping.episodeId) !== undefined ||
      !contextStillMatches()
    )
      return changed();
    return { assembly, state: stageStateOf(assembly), synopsisBlocked: false };
  }
  // Pin actual consumed summary bytes/basis while replay yields; never certify a
  // replacement row/work using the qualification of its predecessor.
  const summary = readChapterSummaryGeneration(projectId, episodeId);
  const dependency = await qualifyEpisodeAxis(() =>
    qualifyDerived({
      projectPath: projectDir,
      product: { work: identity.identity, domain: 'chapter-summary', sourceId: episodeId },
    }),
  );
  if (dependency.status !== 'current') return blocked(dependency, episodeId);
  const freshMapping = await resolveEpisodeMetaForChapter(projectDir, chapterId);
  if (freshMapping.episodeId !== episodeId || freshMapping.episodeIndex !== mapping.episodeIndex)
    return changed();
  const previousAssembly = assembly;
  assembly = await qualifyChapterIndexStage(projectId, projectDir, chapterId);
  // CR33: the fresh assembly/mapping awaits cannot reuse an earlier dependency
  // answer. Replay once at the end, then only synchronous source/row bookends.
  const finalDependency = await qualifyEpisodeAxis(() =>
    qualifyDerived({
      projectPath: projectDir,
      product: { work: identity.identity, domain: 'chapter-summary', sourceId: episodeId },
    }),
  );
  if (finalDependency.status !== 'current') return blocked(finalDependency, episodeId);
  if (
    !contextStillMatches() ||
    readChapterSynopsis(projectId, episodeId) !== synopsis ||
    JSON.stringify(readChapterSummaryGeneration(projectId, episodeId)) !==
      JSON.stringify(summary) ||
    assembly.expectedHash !== previousAssembly.expectedHash ||
    assembly.expectedChunkCount !== previousAssembly.expectedChunkCount
  ) {
    return blocked({
      status: 'stale',
      reason: 'dependency-not-current',
      detail: 'summary or chapter assembly changed during synopsis qualification',
    });
  }
  return { assembly, state: stageStateOf(assembly), synopsisBlocked: false };
}

// ── 缺口计划（read-only；零模型调用、零 effect 回放）──

/** 单 episode 的分阶段行动计划（gap = 可行动；blocked = 不可自动行动但保留 reason 不饿死）。 */

/** blocked reason 封闭词汇（S5 review CR-41：联合类型，机械可分诊——非自由文本）。 */
export type SourceUpdateWorldBlockedReason = WorldBackfillBlocked['reason'];
export type SourceUpdateSummaryBlockedReason =
  'identity-unresolved' | 'unknown-episode' | 'qualification-failed';
export type SourceUpdateIndexBlockedReason =
  'episode-unmapped' | 'chapter-file-absent' | 'source-unavailable' | 'qualification-failed';

export interface SourceUpdateEpisodePlan {
  episodeId: string;
  world?:
    | { kind: 'gap'; reason: WorldBackfillGapReason; lastPublishedGeneration?: number }
    | { kind: 'blocked'; reason: SourceUpdateWorldBlockedReason; detail: string };
  summary?:
    | {
        kind: 'gap';
        reason: 'never-materialized' | 'unproved-basis' | 'dependencies-drifted';
        detail?: string;
      }
    | { kind: 'blocked'; reason: SourceUpdateSummaryBlockedReason; detail: string };
  index?:
    | { kind: 'gap'; reason: ChapterIndexStageReason; detail?: string }
    | { kind: 'blocked'; reason: SourceUpdateIndexBlockedReason; detail: string };
}

export interface SourceUpdatePlan {
  projectId: string;
  /** 选中集（显式传入时全量透传给 planWorldBackfillGaps——Select before truncation）。 */
  selectedEpisodeIds?: string[];
  episodes: SourceUpdateEpisodePlan[];
  /**
   * 世界轴 blocked 行（episodes[].world blocked 的聚合投影——S5 review CR-41：**单一构造点派生**，
   * 杜绝同一事实两种形状自由分叉；reason 为封闭联合）。未选中全集扫描时与 episodes 一一对应。
   */
  worldBlocked: ReadonlyArray<{
    episodeId: string;
    reason: SourceUpdateWorldBlockedReason;
    detail: string;
  }>;
}

function summaryPlanOf(qualification: SourceUpdateStageState): SourceUpdateEpisodePlan['summary'] {
  if (qualification.status === 'current') return undefined;
  if (
    qualification.status === 'unverified' &&
    qualification.reason === 'no-qualified-observation'
  ) {
    return { kind: 'gap', reason: 'never-materialized', detail: qualification.detail };
  }
  if (qualification.status === 'unverified' && qualification.reason === 'dependency-unverified') {
    return { kind: 'gap', reason: 'unproved-basis', detail: qualification.detail };
  }
  if (qualification.status === 'stale')
    return { kind: 'gap', reason: 'dependencies-drifted', detail: qualification.detail };
  return {
    kind: 'blocked',
    reason: 'qualification-failed',
    detail: `summary qualification returned ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}: ${qualification.detail ?? 'unresolved summary qualification'}`,
  };
}

/**
 * 生成分阶段缺口计划（纯读）。世界轴复用 planWorldBackfillGaps（选中范围先于默认上限、
 * unproved-basis 显式行动项、blocked 原因保留全部继承）；summary/index 轴按资格映射。
 *
 * S5 review 修正：显式空选中 = 显式空计划（CR-39，不静默宽化为全项目）；unknown episode 在
 * summary 轴先闸为 blocked（CR-38，不为幽灵大纲 id 产出物化行动项）；资格层抛错按 episode
 * 折叠为 blocked/qualification-failed（单 episode 异常不击穿整份计划）；file-absent 无论有无
 * 残留行都是 blocked（CR-40，不再误标 never-indexed gap）；gap 条目携带 qualification.detail
 * （分诊线索不丢弃）。
 */
export async function planSourceUpdateGaps(
  projectPath: string,
  projectId: string,
  opts?: { episodeIds?: readonly string[] },
): Promise<SourceUpdatePlan> {
  const selected = opts?.episodeIds;
  // CR-39：显式空选中 = 显式空计划（与 readSourceUpdateStageState 空选中语义对齐——「什么都不选」
  // 静默宽化为「全项目」是 API 陷阱）。
  if (selected !== undefined && selected.length === 0) {
    return { projectId, selectedEpisodeIds: [], episodes: [], worldBlocked: [] };
  }
  // This wrapper projects all requested/known episodes. Its world scan must
  // cover that same set; the lower-level unselected planner's default batch of
  // twenty remains unchanged for its own callers.
  const knownEpisodes = new Set(await readOrderedEpisodeIds(projectPath));
  const ids = selected !== undefined ? [...new Set(selected)] : [...knownEpisodes];
  const worldPlan = await planWorldBackfillGaps(projectId, projectPath, {
    selectedEpisodeIds: ids,
  });
  const worldGapByEpisode = new Map(worldPlan.gaps.map((gap) => [gap.episodeId, gap]));
  const worldBlockedByEpisode = new Map(worldPlan.blocked.map((b) => [b.episodeId, b]));

  const identity = resolveProjectWorkIdentity(projectPath);
  const episodes: SourceUpdateEpisodePlan[] = [];
  for (const episodeId of ids) {
    const plan: SourceUpdateEpisodePlan = { episodeId };

    // 世界轴：planWorldBackfillGaps 的 gap/blocked 直通（complete 的 episode 无 world 项）。
    const worldGap = worldGapByEpisode.get(episodeId);
    const worldBlocked = worldBlockedByEpisode.get(episodeId);
    if (worldGap !== undefined) {
      plan.world = {
        kind: 'gap',
        reason: worldGap.reason,
        ...(worldGap.lastPublishedGeneration !== undefined
          ? { lastPublishedGeneration: worldGap.lastPublishedGeneration }
          : {}),
      };
    } else if (worldBlocked !== undefined) {
      plan.world = { kind: 'blocked', reason: worldBlocked.reason, detail: worldBlocked.detail };
    }

    // summary 轴：资格映射（legacy 未证明代 = 'unproved-basis' 显式行动项，不变 current）。
    if (!knownEpisodes.has(episodeId)) {
      // CR-38：unknown id 不产出「物化摘要」行动项（执行层会对幽灵 episode 跑 materialize）。
      plan.summary = {
        kind: 'blocked',
        reason: 'unknown-episode',
        detail:
          'episode id not present in episode_outlines (summary axis cannot plan for an unmapped episode)',
      };
    } else if (identity.ok) {
      try {
        const qualification = await qualifyDerived({
          projectPath,
          product: { work: identity.identity, domain: 'chapter-summary', sourceId: episodeId },
        });
        const summary = summaryPlanOf(qualification);
        if (summary !== undefined) plan.summary = summary;
      } catch (err) {
        plan.summary = {
          kind: 'blocked',
          reason: 'qualification-failed',
          detail: `qualifyDerived threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    } else {
      plan.summary = { kind: 'blocked', reason: 'identity-unresolved', detail: identity.errorKind };
    }

    // index 轴：确定性组料对照映射。资格层抛错同样按 episode 折叠（不击穿计划）。
    try {
      const chapterId = await resolveChapterIdForEpisodeInProject(projectPath, episodeId);
      if (chapterId === undefined) {
        plan.index = {
          kind: 'blocked',
          reason: 'episode-unmapped',
          detail: 'no chapter mapping for episode',
        };
      } else {
        const qualified = await qualifySourceUpdateIndex(projectId, projectPath, chapterId);
        const qualification = qualified.assembly;
        if (qualified.synopsisBlocked) {
          // Existing closed plan vocabulary: the prerequisite source is not
          // qualified. Summary's separate gap explains explicit recovery first.
          plan.index = {
            kind: 'blocked',
            reason: 'source-unavailable',
            detail: qualified.state.detail ?? 'consumed synopsis is not qualified',
          };
          // CR35: this prerequisite read may be newer than summary planning.
          // Report its actual recovery/refusal instead of an obsolete absence of
          // a summary item. Execution still runs only opts.stages explicitly.
          if (plan.summary === undefined) {
            const prerequisite = qualified.summaryPrerequisite;
            plan.summary =
              prerequisite?.episodeId === episodeId
                ? summaryPlanOf(prerequisite.state)
                : {
                    kind: 'blocked',
                    reason: 'qualification-failed',
                    detail: qualified.state.detail ?? 'index prerequisite changed; replan required',
                  };
          }
        } else if (qualification.status === 'current') {
          // current：无 index 项。
        } else if (qualification.status === 'missing' && qualification.reason === 'file-absent') {
          // CR-40：文件缺席（无论有无残留行）= 不可自动行动——reindex 的 orphan 清行不是「重建
          // 索引」行动项；残留行如实进 detail（此前有残行时被误标 never-indexed gap，词汇错位）。
          plan.index = {
            kind: 'blocked',
            reason: 'chapter-file-absent',
            detail: qualification.detail,
          };
        } else if (qualification.status === 'unavailable') {
          // gate-v3 E4：源不可用（围界拒/越界/不可读/竞态检出）≠ 缺席——不可自动行动（清行无据、
          // 重建无源），如实 blocked + source-unavailable（读取可重试）。
          plan.index = {
            kind: 'blocked',
            reason: 'source-unavailable',
            detail: qualification.detail,
          };
        } else if (qualification.status === 'missing') {
          plan.index = {
            kind: 'gap',
            reason: qualification.reason ?? 'never-indexed',
            detail: qualification.detail,
          };
        } else {
          // stale（content-drift/row-count-drift/empty-residual）与 partial（pending-embed）都是行动项
          //——partial 的 embed 面由执行期 deps 决定（无模型门时如实 FTS-only，不伪造）。
          plan.index = {
            kind: 'gap',
            reason: qualification.reason ?? 'content-drift',
            detail: qualification.detail,
          };
        }
      }
    } catch (err) {
      plan.index = {
        kind: 'blocked',
        reason: 'qualification-failed',
        detail: `index qualification threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    episodes.push(plan);
  }

  // CR-41：worldBlocked 自 episodes 派生（单一构造点）——同一事实不再有两种自由分叉的形状。
  const worldBlocked = episodes.flatMap((plan) =>
    plan.world !== undefined && plan.world.kind === 'blocked'
      ? [{ episodeId: plan.episodeId, reason: plan.world.reason, detail: plan.world.detail }]
      : [],
  );

  return {
    projectId,
    ...(worldPlan.selectedEpisodeIds !== undefined
      ? { selectedEpisodeIds: worldPlan.selectedEpisodeIds }
      : {}),
    episodes,
    worldBlocked,
  };
}

// ── 执行（真实 producer 调度；无第二账本）──

/** 模型承载的世界提取 port（agent 侧 backfillWorldStateGaps 执行器 seam；native host 绑定后注入）。 */
export type RunWorldExtractionPort = (input: {
  projectPath: string;
  projectId: string;
  episodeIds: string[];
  signal?: AbortSignal;
}) => Promise<void>;

/** 扩展 6 阶段（promise / arc / mention / story-sync / atlas / world-sim）的执行 port。 */
export type RunExtendedStagePort = (input: {
  projectPath: string;
  projectId: string;
  episodeId: string;
  chapterId?: string;
  stage: ExtendedSourceUpdateStage;
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; detail?: string } | void>;

export interface SourceUpdateRunDeps {
  /** 世界提取注入 port；缺省 = 该 stage 如实 host-required（无空转、无假 generation/usage）。 */
  runWorldExtraction?: RunWorldExtractionPort;
  /** index stage 的 embed seam 透传（缺省走 reindexChapter 真实模型门）。 */
  chapterReindex?: ChapterReindexDeps;
  /** 扩展 6 阶段注入 port；缺省 = 该 stage 如实 host-required（不伪造模型调用）。 */
  runExtendedStage?: RunExtendedStagePort;
}

export type SourceUpdateStageOutcome =
  | 'current-reused' // 资格 current → 原样复用，零重算/零模型调用（exact still-qualified payload）
  | 'rebuilt' // 真实 producer 已执行（deterministic stage 或注入 port 已派发）
  | 'host-required' // 模型承载 stage 无注入 port——如实报告，不空转不伪造
  | 'cancelled' // signal 中止于该 stage 前
  | 'failed'; // producer 抛出（message 如实）

export interface SourceUpdateStageRunResult {
  episodeId: string;
  stage: SourceUpdateStage;
  outcome: SourceUpdateStageOutcome;
  detail?: string;
}

/**
 * 对选中 episode 执行请求的 stages。**stage 序由本层强制为依赖序
 * world→summary→index→promise→arc→mention→story-sync→atlas→world-sim（CR-42：
 * 调用方数组序/重复项被规范化去重）**——summary 物化更新 synopsis 后 index 组料对照才见新
 * synopsis，序即依赖。
 *
 * 每 stage 执行前先资格判定：current → 'current-reused'（payload reuse）；非 current 才调真实
 * producer。summary = materializeChapterSummaryCore（确定性，零模型；landing 代/basis 如实入
 * detail，CR-44）；index = reindexChapter（embed 走其真实门；row-count-drift 精确 force，CR-45；
 * outcome=missing → failed 不虚报 rebuilt）；world = 注入 port（缺省 'host-required'；port 返回后
 * 复验资格，未 current → failed，CR-43）；扩展 6 阶段走 `runExtendedStage` port（缺省 'host-required'）。
 */
export async function runSourceUpdateStages(
  projectPath: string,
  projectId: string,
  opts: {
    episodeIds: readonly string[];
    stages: readonly SourceUpdateStage[];
    deps?: SourceUpdateRunDeps;
    signal?: AbortSignal;
  },
): Promise<SourceUpdateStageRunResult[]> {
  const results: SourceUpdateStageRunResult[] = [];
  const identity = resolveProjectWorkIdentity(projectPath);
  let summaryRan = false;
  // CR-42（S5 review）：stage 序由本层强制为依赖序 SOURCE_UPDATE_STAGE_ORDER（含去重）——不信任调用方
  // 数组序：['index','summary'] 会让 index 按旧 synopsis 组料、随后被 summary 重物化立即 re-stale，
  // 而两个 stage 都报成功。「序即依赖」由代码保证，不靠注释。
  const orderedStages = SOURCE_UPDATE_STAGE_ORDER.filter((stage) => opts.stages.includes(stage));

  for (const episodeId of opts.episodeIds) {
    for (const stage of orderedStages) {
      if (opts.signal?.aborted) {
        results.push({ episodeId, stage, outcome: 'cancelled', detail: 'aborted before stage' });
        continue;
      }
      try {
        if (stage === 'world') {
          if (!identity.ok) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `identity unresolved: ${identity.errorKind}`,
            });
            continue;
          }
          const qualification = await qualifyDerived({
            projectPath,
            product: { work: identity.identity, domain: 'world-generation', sourceId: episodeId },
          });
          if (qualification.status === 'current') {
            results.push({
              episodeId,
              stage,
              outcome: 'current-reused',
              detail: qualification.detail,
            });
            continue;
          }
          const port = opts.deps?.runWorldExtraction;
          if (port === undefined) {
            results.push({
              episodeId,
              stage,
              outcome: 'host-required',
              detail:
                'world extraction is model-bearing and no extraction port is bound (no dummy model call fabricated)',
            });
            continue;
          }
          await port({
            projectPath,
            projectId,
            episodeIds: [episodeId],
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          // CR-43（S5 review）：port 正常返回 ≠ stage 达成——注入 port 内部 no-op/静默失败/发布被
          // 拒时不得报 'rebuilt'。「完成模型输出未过真实 sink 不算发布」的执行面镜像：sink 是否
          // 达成以资格层复验为准，不因 port 返回而假设。
          const postQual = await qualifyDerived({
            projectPath,
            product: { work: identity.identity, domain: 'world-generation', sourceId: episodeId },
          });
          if (postQual.status === 'current') {
            results.push({
              episodeId,
              stage,
              outcome: 'rebuilt',
              detail: `world extraction verified current after port (pre-stage: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''})`,
            });
          } else {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `world extraction port returned but stage not current (post-qualification: ${postQual.status}${postQual.reason !== undefined ? `/${postQual.reason}` : ''} — ${postQual.detail ?? 'no detail'}; 失败/未知生产不折叠为 rebuilt)`,
            });
          }
          continue;
        }
        if (stage === 'summary') {
          if (!identity.ok) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `identity unresolved: ${identity.errorKind}`,
            });
            continue;
          }
          const qualification = await qualifyDerived({
            projectPath,
            product: { work: identity.identity, domain: 'chapter-summary', sourceId: episodeId },
          });
          if (qualification.status === 'current') {
            results.push({
              episodeId,
              stage,
              outcome: 'current-reused',
              detail: qualification.detail,
            });
            continue;
          }
          await materializeChapterSummaryCore(
            projectId,
            projectPath,
            episodeId,
            opts.deps?.chapterReindex,
          );
          summaryRan = true;
          // CR-44（S5 review）：landing 代如实入 detail——重物化落「未证明代」（闭包不可证，
          // basis NULL）时 outcome 仍是 'rebuilt'（producer 确已执行），但未证明落地必须在结果
          // 面可见（调用方不须另跑一次快照读才发现恢复未收敛）。
          const landing = readChapterSummaryGeneration(identity.identity.registryId, episodeId);
          const landingNote =
            landing === undefined
              ? 'no landing row'
              : `generation ${landing.generation ?? 'null'}, basis ${landing.basisJson !== null ? 'proved' : 'unproved (closure unprovable at materialization time)'}`;
          results.push({
            episodeId,
            stage,
            outcome: 'rebuilt',
            detail: `summary rematerialized (${landingNote}; pre-stage qualification: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''})`,
          });
          continue;
        }
        if (stage === 'index') {
          const chapterId = await resolveChapterIdForEpisodeInProject(projectPath, episodeId);
          if (chapterId === undefined) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: 'no chapter mapping for episode (index stage unmapped)',
            });
            continue;
          }
          const qualified = await qualifySourceUpdateIndex(projectId, projectPath, chapterId);
          const qualification = qualified.assembly;
          const stageIdentity = resolveProjectWorkIdentity(projectPath);
          if (
            !identity.ok ||
            !stageIdentity.ok ||
            stageIdentity.identity.registryId !== projectId ||
            stageIdentity.identity.workId !== identity.identity.workId
          ) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: 'work identity changed before index execution',
            });
            continue;
          }
          if (qualified.synopsisBlocked) {
            results.push({ episodeId, stage, outcome: 'failed', detail: qualified.state.detail });
            continue;
          }
          if (qualification.status === 'current') {
            results.push({
              episodeId,
              stage,
              outcome: 'current-reused',
              detail: qualification.detail,
            });
            continue;
          }
          // CR-45（S5 review）：row-count-drift（含异质 hash 残行）时 producer 的 hash-skip 判据较弱
          // （只比单行 content_hash），会 no-op 形成「计划 gap → 执行 rebuilt → 资格仍 stale」不收敛
          // 环——该 reason 精确加 force 重写（不泛化：其余 reason 维持 producer 幂等门）。
          const forceRewrite = qualification.reason === 'row-count-drift';
          const reindex = await reindexChapter(projectId, projectPath, chapterId, {
            ...(opts.deps?.chapterReindex ?? {}),
            ...(forceRewrite ? { force: true } : {}),
          });
          if (reindex.outcome === 'missing') {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `reindex reported chapter file absent (outcome=missing, no rows written); pre-stage qualification: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}`,
            });
            continue;
          }
          // task2 gate-v2（ECH4/AUD3）：superseded 本轮零写入（并发更新代已落库）——不得报 'rebuilt'
          // （mirror 上方 missing→failed 先例：真实 outcome 入 detail，历史 lastResult/断点续跑守卫不变）。
          if (reindex.outcome === 'superseded') {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `reindex superseded by concurrent newer publication (outcome=superseded, no rows written by this run); pre-stage qualification: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}`,
            });
            continue;
          }
          // gate-v3 E4：unavailable（围界拒/越界/不可读/swap 竞态检出）本轮零写入且**现存行保留**——
          // 如实 failed + 真因（缺源未被证明，不冒充 rebuilt/missing；读取可重试）。
          if (reindex.outcome === 'unavailable') {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `reindex source unavailable - guard/boundary/unreadable/race (outcome=unavailable, no rows written, existing rows preserved); pre-stage qualification: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}`,
            });
            continue;
          }
          const after = await qualifySourceUpdateIndex(projectId, projectPath, chapterId);
          const freshIdentity = resolveProjectWorkIdentity(projectPath);
          if (
            after.synopsisBlocked ||
            !identity.ok ||
            !freshIdentity.ok ||
            freshIdentity.identity.registryId !== projectId ||
            freshIdentity.identity.workId !== identity.identity.workId
          ) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: after.synopsisBlocked
                ? after.state.detail
                : 'work identity changed before index completion',
            });
            continue;
          }
          if (
            after.assembly.status !== 'current' &&
            !(after.assembly.status === 'partial' && after.assembly.reason === 'pending-embed')
          ) {
            results.push({
              episodeId,
              stage,
              outcome: 'failed',
              detail: `index completion not qualified: ${after.state.status}${after.state.reason ? `/${after.state.reason}` : ''}: ${after.state.detail ?? ''}; actual producer outcome=${reindex.outcome}; landed effects retained`,
            });
            continue;
          }
          results.push({
            episodeId,
            stage,
            outcome: 'rebuilt',
            detail: `chapter index reindexed via real producer (outcome=${reindex.outcome}, chunks=${reindex.chunkCount}${forceRewrite ? ', forced (row-count drift)' : ''}; pre-stage qualification: ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''})`,
          });
          continue;
        }
        // Extended 6 stages: promise | arc | mention | story-sync | atlas | world-sim
        if (!identity.ok) {
          results.push({
            episodeId,
            stage,
            outcome: 'failed',
            detail: `identity unresolved: ${identity.errorKind}`,
          });
          continue;
        }
        const preStates = await readSourceUpdateStageState(projectPath, projectId, [episodeId]);
        const preStageState = preStates[0]?.[stage];
        const chapterId = preStates[0]?.chapterId;
        if (preStageState?.status === 'current') {
          results.push({
            episodeId,
            stage,
            outcome: 'current-reused',
            detail: preStageState.detail,
          });
          continue;
        }
        if ((stage === 'mention' || stage === 'atlas') && chapterId === undefined) {
          results.push({
            episodeId,
            stage,
            outcome: 'failed',
            detail: `no chapter mapping for episode (${stage} stage unmapped)`,
          });
          continue;
        }
        const extendedPort = opts.deps?.runExtendedStage;
        if (extendedPort === undefined) {
          results.push({
            episodeId,
            stage,
            outcome: 'host-required',
            detail: `${stage} stage requires bound host/re-extract port (no dummy model call fabricated)`,
          });
          continue;
        }
        const portResult = await extendedPort({
          projectPath,
          projectId,
          episodeId,
          ...(chapterId !== undefined ? { chapterId } : {}),
          stage,
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
        if (portResult && portResult.ok === false) {
          results.push({
            episodeId,
            stage,
            outcome: 'failed',
            detail: portResult.detail ?? `${stage} stage port reported failure`,
          });
          continue;
        }
        const postStates = await readSourceUpdateStageState(projectPath, projectId, [episodeId]);
        const postStageState = postStates[0]?.[stage];
        if (postStageState?.status === 'unavailable') {
          results.push({
            episodeId,
            stage,
            outcome: 'failed',
            detail: `${stage} post-qualification unavailable: ${postStageState.reason ?? 'unknown'} (${postStageState.detail ?? 'no detail'})`,
          });
          continue;
        }
        results.push({
          episodeId,
          stage,
          outcome: 'rebuilt',
          detail:
            portResult?.detail ??
            `${stage} stage rebuilt via host port (post-qualification: ${postStageState?.status ?? 'unknown'}; pre-stage: ${preStageState?.status ?? 'unknown'})`,
        });
      } catch (err) {
        getLogger().warn(
          {
            projectPath,
            projectId,
            episodeId,
            stage,
            err: err instanceof Error ? err.message : String(err),
          },
          'runSourceUpdateStages: stage failed',
        );
        results.push({
          episodeId,
          stage,
          outcome: 'failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // summary 物化触发后台摘要行索引链（X1 fire-and-forget）——确定性收口（mirror rebuild 尾部）。
  if (summaryRan) {
    await waitForSummaryIndexQueue();
  }
  return results;
}

// re-export 资格/计划类型面（native host detached read 的单点 import；不改各叶子归属）。
export type { ChapterIndexStageQualification, ChapterIndexStageReason, ChapterIndexStageStatus };
