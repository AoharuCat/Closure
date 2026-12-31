import {
  latestPublishedWorldGeneration,
  latestWorldGeneration,
  listWorldSlices,
  resetWorldState,
} from './worldStateRepository';
import { sourceLifecycleRefSchema } from '@closure/shared-contracts';
import { sendWorldChanged } from '@closure/shell-core/core/worldNotify';
// materialize 组装函数 + episode 归类器自 worldStateMaterialize 复用（CR-8，8.1 修复批：该核心已从
// ipc/toolHandlers/worldStateHandlers 下潜到 db 层——本模块不再反向 import ipc 层；Step 3 特意导出的
// 复用点不变，本模块只做「归类 + 逐 episode 容错循环」，不复制任何汇编逻辑）。
import {
  materializeChapterSummaryCore,
  readKnownEpisodeIds,
  readOrderedEpisodeIds,
  waitForSummaryIndexQueue,
  worldSliceEpisodeId,
} from './worldStateMaterialize';
import { pruneOrphanChapterSummaryEntries } from './chapterSummaryIndexer';
import { readChapterSource, resolveChapterIdForEpisodeInProject } from './chapterChunkIndexer';
import { qualifyDerived, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { getLogger } from '@closure/shell-core/logger';

// ── Story 3.4（C-A1）：旧章 world-state 补提取 shell 侧 helpers（design §3 / implement.md 1.1）──
//
// backfillWorldState（agent 侧）已实现「对旧章正文跑 extractor + merge + writer」核心，幂等（per-slice
// idempotency，稳定 slice.id 替换不累积）。本模块补 shell 侧两块：
//
// 1. **hasAnyWorldState(projectId)**：诊断前置检查——查项目是否已有 world state slices。涟漪诊断（Phase 2）
//    先调此判断：无 slices 且有旧章正文 → 触发 backfill（design §3「诊断前置检查：若无 world state 则触发」）。
//
// 2. **resetWorldStateForBackfill(projectId)**：resetWorldState 的首个 caller（worldStateRepository.ts:476
//    零生产 caller）。全量 clean backfill 前清 orphan slices（删已删章的残留 derived + amendment）。per-slice
//    idempotency 只保证重跑同 slice.id 替换，不删已删 episode 的 orphan——全量 clean 需 reset 先清。
//    subject 身份保留（resetWorldState 语义：删 patches + slices，保 subject 登记）。
//
// **范式判据（ADR-3）**：纯 db 查询/删除（listWorldSlices 计数 / resetWorldState 删），无语义判断。
//
// **触发接线（TODO Phase 2）**：本模块只提供 helpers；何时调（open-project 全量 / 诊断按需）由 Phase 2
//    ripple-diagnosis 前置检查或 project-open 钩子决定。mirror assetCardsIndexer open-project backfill 模式
//    （asset_cards reindex on save + open），但 world-state backfill 成本高（N 章 × LLM 提取），故 design
//    选「诊断按需」非 open 全量。

/**
 * 项目是否已有 world state slices（诊断前置检查）。
 *
 * 读 closure_world_slice 计数（不取 patches，轻量）。count > 0 = 有实际轨数据（涟漪诊断可查累积状态）。
 * count === 0 = 无数据（旧章未补提取 / 新项目）→ 涟漪诊断 graceful 标 degraded，建议触发 backfill。
 *
 * @param projectId 5 位 registry id（mirror worldStateHandlers.resolveProjectId）
 * @returns         true = 已有 slices；false = 空。
 */
export function hasAnyWorldState(projectId: string): boolean {
  // listWorldSlices 不带 withPatches，只取 slice 行（轻量）。空项目返 []。
  return listWorldSlices(projectId, {}).length > 0;
}

/**
 * 全量 clean backfill 前清 world state（resetWorldState 的首个 caller，C-A1）。
 *
 * 删项目全部 patches（derived + amendment）+ cascade slices，**保留 subject 身份**（subject-lifecycle §6
 * 稳定登记）。design §3 重跑流：resetWorldStateForBackfill → backfillWorldState 重建 derived（amendment
 * 随 reset 清零——修补临时性依附当时派生快照）。
 *
 * 仅清——不重建。重建归 backfillWorldState（agent 侧，caller 接线 Phase 2）。mirror resetWorldState 语义。
 */
export function resetWorldStateForBackfill(projectId: string): void {
  getLogger().info(
    { projectId },
    'resetWorldStateForBackfill: clearing derived + amendment (subjects preserved) before full backfill',
  );
  resetWorldState(projectId);
  // dogfood R2 #92：world:changed 发射（reset 事务提交后——resetWorldState 同步事务，返回即已清）。
  // 发射埋**函数内**而非调用点：本函数是 resetWorldState 的唯一生产 caller 且 Phase 2 接线未定
  // （触发入口未来才挂），埋函数内保证任何未来调用点自动带通知（#77「改了但 UI 不知道」防线）。
  // kind='backfill'（contract worldChangedKindSchema 注释绑定：全量重提取 reset；'reset' 留给未来
  // 非 backfill 语义的 reset 调用来源）。不带 sliceT/subjectIds（全量清空——L2/L3 保守全重拉）。
  // best-effort：sendWorldChanged never throws。
  sendWorldChanged({ projectId, kind: 'backfill' });
}

// ── Story 8.1（Step 6）：ChapterStateSummary 重建 pass（design §8「backfill 扩展」）──
//
// 两条调用语义共用同一引擎（操作本身完全相同——见 rebuildChapterSummaries doc「仅补 summary」段）：
// 1. **重提取后重建**：resetWorldState 已事务内清全 checkpoint + summary（Step 2）→ 重提取落表新
//    slices → 本 pass 对所有有 slices 的 episode 全量重建 summary + 机会式 checkpoint。
// 2. **「仅补 summary」手动刷新**：不 reset、不触发重提取、不动 patch/slice 行——只重算 summary
//    （幂等 upsert 覆盖）。用途：用户改 promise_registry（project.yaml）后手动刷新前情摘要。
//
// 调用入口（无新 IPC 面）：语义 1 经既有 backfill 命令路径（agent WorkflowRuntime.runBackfill，Step 6
// 追加 pass——agent 侧经统一 toolExecution 调 materialize_chapter_summary 工具逐 episode）；本导出函数
// 是两条语义共用的 shell 侧引擎，语义 2 的手动入口直接调它（未来 UI/dogfood 入口同点挂接，零新通道）。
//
// 范式判据（ADR-3）：episode 归类（episode_id 列 + legacy 前缀）+ 逐 episode 调 materialize 组装函数
// （其本身 = 查询/汇编/确定性计算 over 既有结构化数据），零语义判断——与 6.6 merge 机械组装同范式。

/** rebuildChapterSummaries 报告（context isolation——汇总计数 + failed 列表，不灌 per-episode summary 全文）。 */
export interface ChapterSummaryRebuildReport {
  /** 全部 episode 物化成功；false = 有 per-episode 失败（容错已跑完其余，见 failed）。 */
  ok: boolean;
  /** 有 slices 的 episode 数（episode_id 列 + legacy slice.id 前缀归类）。 */
  episodesFound: number;
  /** 成功物化（含幂等覆盖重建）数。 */
  materialized: number;
  /** per-episode 失败明细（warn 继续、最后汇总——单章失败不中断整批，DERIVED 缓存重跑本 pass 即补）。 */
  failed: Array<{ episodeId: string; error: string }>;
}

/**
 * 对项目内**所有有 slices 的 episode** 逐个物化 ChapterStateSummary（+ 机会式 checkpoint），幂等。
 *
 * episode 集合 = slices 的 episode 归类去重（storyTime 升序首现序）：episode_id 列优先，存量行 NULL →
 * slice.id 硬化前缀解析（worldSliceEpisodeId 单源，与 materialize 内部归类一致）；CR-13（8.1 修复批）
 * **幻影前缀排除**——归类出的 episode id 须在 episode_outlines 真实存在才物化（'am-fix:200' 这类修补
 * 标签前缀不造幻影 summary 行；列归属与前缀归属同 gate——backfill 懒补会把可解析前缀写进列，若只 gate
 * 前缀则幻影经列洗白回归）。outlines 源缺失/为空 → 无可物化 episode（记 warn；链上正向物化
 * materialize_chapter_summary {episodeId} 不走本 gate，显式指定不受影响）。storyTime 升序逐章物化让
 * 机会式 checkpoint 链式生效（章 N 的 fold 命中章 N-1 物化时建的 checkpoint）。
 *
 * **「仅补 summary」语义（不动 patches）**：本函数只调 materializeChapterSummaryCore——不 reset、不触发
 * 重提取、不写/删任何 patch/slice 行；物化自身的机会式 checkpoint 写入（幂等 upsert）是物化语义的
 * 一部分（含在两条调用语义中）。取全 episode 重物化而非「缺行/过期才补」——summary 行的 patch_rowid_high
 * 水印只看得见 patch 漂移，看不见 promise_registry（project.yaml）漂移，而 yaml 变更正是手动刷新的主
 * 用例；按水印过滤会漏掉主用例，全量幂等覆盖既简单又对主用例正确（手动刷新是偶发操作，O(episodes ×
 * 汇编) 成本可接受）。
 *
 * per-episode 容错：单章物化抛错 → warn + 记 failed + 继续下一章（不中断整批）。
 *
 * @param projectId 5 位 registry id（mirror worldStateHandlers.resolveProjectId）。
 * @param projectDir 项目目录（materialize 读 project.yaml 三源 + outlines gate 用；与 projectId 同一项目）。
 */
export async function rebuildChapterSummaries(
  projectId: string,
  projectDir: string,
): Promise<ChapterSummaryRebuildReport> {
  const knownEpisodeIds = await readKnownEpisodeIds(projectDir);
  if (knownEpisodeIds.size === 0) {
    getLogger().warn(
      { projectId },
      'rebuildChapterSummaries: episode_outlines 缺失或为空——无可物化 episode（补 outlines 后重跑本 pass）',
    );
  }
  const episodeIds: string[] = [];
  const seen = new Set<string>();
  // listWorldSlices 不带 withPatches（归类只需 slice 行，轻量；materialize 自取全量）。
  for (const slice of listWorldSlices(projectId, {})) {
    const episodeId = worldSliceEpisodeId(slice);
    if (episodeId === undefined || seen.has(episodeId)) continue;
    if (!knownEpisodeIds.has(episodeId)) continue; // CR-13：幻影前缀排除（outlines 存在性 gate）
    seen.add(episodeId);
    episodeIds.push(episodeId);
  }

  getLogger().info(
    { projectId, episodes: episodeIds.length },
    'rebuildChapterSummaries: materializing per-episode chapter summaries (idempotent upsert)',
  );

  let materialized = 0;
  const failed: Array<{ episodeId: string; error: string }> = [];
  for (const episodeId of episodeIds) {
    try {
      await materializeChapterSummaryCore(projectId, projectDir, episodeId);
      materialized += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      getLogger().warn(
        { projectId, episodeId, err: msg },
        'rebuildChapterSummaries: episode materialize failed — continuing batch',
      );
      failed.push({ episodeId, error: msg });
    }
  }

  // ── Story 8.3 S3：摘要检索行 orphan 清扫（best-effort）──
  // 循环内每章物化经 materializeChapterSummaryCore 内 hook 重索引摘要检索行 + synopsis 联动
  // chunk（X1 起 fire-and-forget 后台串行链）——**prune 前先排空队列**：清扫要看终态，防 queued
  // 任务在 prune 之后复活刚清掉的行（确定性收口，mirror watcher flush 语义）。本清扫兜「物化集
  // 之外」的 stale 行——级联失效（insertWorldSlice 删 summary 行）/ resetWorldState 清库后未重
  // 物化 episode 的遗留 entry 行。失败只 warn（DERIVED 可重建）。
  await waitForSummaryIndexQueue();
  try {
    const pruned = pruneOrphanChapterSummaryEntries(projectId);
    if (pruned > 0) {
      getLogger().info(
        { projectId, pruned },
        'rebuildChapterSummaries: pruned orphan chapter_summary retrieval entries',
      );
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'rebuildChapterSummaries: orphan summary-entry prune failed - continuing',
    );
  }

  return { ok: failed.length === 0, episodesFound: episodeIds.length, materialized, failed };
}

// ── task2 S6（ACS5/F3）：durable world-generation 缺口选择 + episode 正文读取 ──
//
// 补建进度不靠位置游标，也不靠「summary 行存在」估算（F3：durable source+recipe+axis completion
// facts）。缺口判定 = 生成账（closure_world_generation durable 行）× 资格层（qualifyDerived basis
// 闭包）双轴：
//   - 无 published 行 → never-extracted（首次提取待做；此前失败/拒绝尝试不改此判定——首次成功
//     仍 pending，正是「第 27 章失败只补缺口」的重试来源）。
//   - 最新尝试行 failed/rejected 且晚于最新 published 行 → attempt-failed（该次代际未完成，pending
//     retry；rejected = 提取后源已漂移被门 2 拒——重提即对齐新源）。
//   - 最新 published 且 basis 闭包 live 判 stale（dependency-not-current）→ source-changed（源变
//     更后需重提）。
//   - 最新 published 且 basis current → complete（「已完成前 20 章不重复调用」的排除依据）。
//   - published 但 basis 空/无 sourceRefs（legacy 未证明代）→ unproved-basis（root 2026-10-21
//     producer-proof：无证明闭包不再诚实挂起为「非缺口」——显式用户缺口恢复的行动项，truthful
//     reason 指明；计划只是列出，不自动重放旧成功/未知动作）。
//   - published 但身份不可解析/资格层自身失败 → unverified（诚实挂起，不强迫重提——durable
//     成功事实存在，资格缺口在消费侧呈现，见 F2）。
//
// 事件/摘要/检索索引/用量是**独立阶段**（F3 分阶段）：本计划只覆盖事件轴（world-generation）的
// 缺口；summary 行（closure_chapter_summary，rebuildChapterSummaries）、chunk/检索行（chapterChunk
// -Indexer）、用量（native receipt）各自有独立 durable 行，不由本函数合并判定。
//
// 无状态可重启：每次全量扫描 durable 行（45 章 O(N) db 读 + 资格层文件读，廉价），batch 只是
// 「取前 limit 个缺口」（episode index 升序）——重启/换批次零游标迁移。取消经 caller 的
// AbortSignal 传入执行器（backfillWorldStateGaps deps.signal），计划本身无异步执行。
//
// 范式判据（ADR-3）：durable 行查询 + 资格层既有纯查询复用，零语义判断。

/** 缺口原因（durable 行 + 资格层双轴判定的枚举输出）。unproved-basis = published 但 basis 无证明
 * 闭包的 legacy 代（空 sourceRefs **或** 非空但全无版本绑定/全畸形——root 2026-10-21
 * post-review：两类同属「从未可证明提取」）——显式用户缺口恢复的行动项（计划只列出，不自动重放）。 */
export type WorldBackfillGapReason =
  'never-extracted' | 'attempt-failed' | 'source-changed' | 'unproved-basis';

/** 单个待补提取 episode。 */
export interface WorldBackfillGap {
  episodeId: string;
  reason: WorldBackfillGapReason;
  /** attempt-failed/source-changed 时给最新 published 代序号（重提成功后 supersede 的对象）。 */
  lastPublishedGeneration?: number;
}

/** 不可自动行动但**不得隐身饿死**的行（task2 S5：retained actionable reasons）。 */
export interface WorldBackfillBlocked {
  episodeId: string;
  /** blocked/unmapped/unreadable/unknown 的封闭原因词汇（机械可分诊，非自由文本）。 */
  reason:
    | 'unknown-episode' // 作者选中的 id 不在 episode_outlines（unmapped——outlines 修复后可解）
    | 'work-identity-unresolved' // 项目身份闸失败（资格层无法构建 product；注册/yaml 修复后可解）
    | 'bound-closure-unverified' // 带绑定闭包但活读失败折叠进 dependency-not-current 之外的不可判态
    | 'qualification-failed'; // qualifyDerived 抛出（资格层自身异常——分层上报，不静默丢）
  /** 人读明细（分诊线索；判定以 reason 为准）。 */
  detail: string;
}

/** durable 缺口计划（扫描全集的诚实账 + 有界 batch）。 */
export interface WorldBackfillPlan {
  projectId: string;
  /** 扫描的已知 episode 总数（episode_outlines safeParse 过滤后全集）。 */
  scannedEpisodes: number;
  /** published 且 basis current 的 episode 数（无需动作）。 */
  completeCount: number;
  /** published 但资格不可判（身份不可解析/资格层失败）的 episode 数——诚实挂起非缺口（basis
   *  无证明闭包的 legacy 代不在此列：入 gaps 作 'unproved-basis' 行动项）。 */
  unverifiedCount: number;
  /** batch 上限（gaps 截断前的选择上限；返回 gaps.length ≤ limit）。**显式选中集存在时 gaps
   *  不按 limit 截断**（选中范围先于默认上限——immutable author selection 不被 batch 饿死）。 */
  limit: number;
  /** 作者显式选中集（selectedEpisodeIds 非空时）；未选中规划为 undefined。 */
  selectedEpisodeIds?: string[];
  /** 待补提取 batch（episode index 升序；未选中时取前 limit 个缺口，选中时全量保留）。 */
  gaps: WorldBackfillGap[];
  /** 不可自动行动的行（含 unmapped/unknown/资格层失败）——reason 保留可分诊，不静默饿死。 */
  blocked: WorldBackfillBlocked[];
}

/** 默认 batch 上限（F3：bounded batch，20 可接受——45 章 = 3 批收敛）。 */
export const WORLD_BACKFILL_DEFAULT_BATCH = 20;

/**
 * 扫描项目的 world-generation durable 缺口并返回有界 batch（episode index 升序）。
 *
 * **选中范围先于默认上限（task2 S5，root source-update 裁定 "Select before truncation"）**：
 * `selectedEpisodeIds` 非空时只扫选中集（index 升序去重），其缺口**全量保留**不按 limit 截断——
 * 不可变作者选中集不得被 batch 上限饿死；limit 只约束未选中规划。选中集里不在 episode_outlines
 * 的 id 入 blocked（'unknown-episode'，unmapped 可分诊），不静默丢弃。
 *
 * @param projectId 5 位 registry id（mirror worldStateHandlers.resolveProjectId）。
 * @param projectDir 项目目录（outlines 扫描 + 资格层 live 观察用；与 projectId 同一项目）。
 * @param opts      limit：batch 上限（缺省 20；≤0 归 1）；selectedEpisodeIds：作者显式选中集。
 */
export async function planWorldBackfillGaps(
  projectId: string,
  projectDir: string,
  opts?: { limit?: number; selectedEpisodeIds?: readonly string[] },
): Promise<WorldBackfillPlan> {
  const limit = Math.max(1, opts?.limit ?? WORLD_BACKFILL_DEFAULT_BATCH);
  const orderedIds = await readOrderedEpisodeIds(projectDir);
  const selected = opts?.selectedEpisodeIds;
  const hasSelection = selected !== undefined && selected.length > 0;

  // 选中集：先于一切截断应用（unknown id → blocked，不静默丢）；扫描序仍按 index 升序（确定性）。
  const knownSet = new Set(orderedIds);
  let episodeIds: string[];
  const blocked: WorldBackfillBlocked[] = [];
  let selectedResolved: string[] | undefined;
  if (hasSelection) {
    const seenSelected = new Set<string>();
    selectedResolved = [];
    for (const id of selected!) {
      if (seenSelected.has(id)) continue; // 重复选中幂等
      seenSelected.add(id);
      if (!knownSet.has(id)) {
        blocked.push({
          episodeId: id,
          reason: 'unknown-episode',
          detail: `selected episode id not present in episode_outlines (unmapped; fix outlines or selection)`,
        });
        continue;
      }
      selectedResolved.push(id);
    }
    const selectedSet = new Set(selectedResolved);
    episodeIds = orderedIds.filter((id) => selectedSet.has(id));
  } else {
    episodeIds = orderedIds;
  }

  // 身份解析一次（资格层 product.work 用；失败 → 已发布章全记 unverified + blocked，不猜测身份）。
  const identityResult = resolveProjectWorkIdentity(projectDir);
  const work = identityResult.ok ? identityResult.identity : undefined;
  if (!identityResult.ok) {
    getLogger().warn(
      { projectId, errorKind: identityResult.errorKind },
      'planWorldBackfillGaps: work identity unresolved — published episodes accounted unverified',
    );
  }

  const gaps: WorldBackfillGap[] = [];
  let completeCount = 0;
  let unverifiedCount = 0;
  for (const episodeId of episodeIds) {
    const published = latestPublishedWorldGeneration(projectId, episodeId);
    if (published === undefined) {
      // 从未成功发布（含此前 failed/rejected 尝试）——首次成功 pending。
      gaps.push({ episodeId, reason: 'never-extracted' });
      continue;
    }
    const latest = latestWorldGeneration(projectId, episodeId);
    if (
      latest !== undefined &&
      latest.generation > published.generation &&
      latest.status !== 'published'
    ) {
      // 最新尝试 failed/rejected 且晚于最新 published：该次代际未完成，pending retry。
      gaps.push({
        episodeId,
        reason: 'attempt-failed',
        lastPublishedGeneration: published.generation,
      });
      continue;
    }
    const refs = published.basis?.sourceRefs;
    if (!identityResult.ok) {
      // 身份不可解析——计划层无法构建资格 product（不猜测身份），消费侧诚实挂起（blocked 保留
      // 可分诊 reason，不隐身饿死）。
      unverifiedCount += 1;
      blocked.push({
        episodeId,
        reason: 'work-identity-unresolved',
        detail: `work identity unresolved (${identityResult.errorKind}) — qualification impossible until registration/project.yaml identity is repaired`,
      });
      continue;
    }
    if (refs === undefined || refs.length === 0) {
      // published 但 basis 无证明闭包（legacy 未证明代）——显式用户缺口恢复的行动项（root
      // 2026-10-21 producer-proof 裁定）；计划只列出 truthful reason，不自动重放旧成功/未知动作。
      gaps.push({
        episodeId,
        reason: 'unproved-basis',
        lastPublishedGeneration: published.generation,
      });
      continue;
    }
    try {
      const qualification = await qualifyDerived({
        projectPath: projectDir,
        product: { work: identityResult.identity, domain: 'world-generation', sourceId: episodeId },
      });
      if (qualification.status === 'current') {
        completeCount += 1;
      } else if (
        qualification.status === 'stale' &&
        qualification.reason === 'dependency-not-current'
      ) {
        gaps.push({
          episodeId,
          reason: 'source-changed',
          lastPublishedGeneration: published.generation,
        });
      } else if (
        qualification.status === 'stale' &&
        qualification.reason === 'dependency-unverified'
      ) {
        // CR-4 恢复资格一致性（root 2026-10-21 post-review）：非空但**全无版本绑定/全畸形**的
        // legacy 证明闭包 = 从未可证明提取（与空闭包同类，root 裁定可进显式 selected 新鲜缺口
        // 恢复——不是定时器自动重放旧 effects）。带绑定闭包的活读失败（外来/未知 work、身份不
        // 配、源缺席、不可读输入）**不在此分支**：qualifyDerived 按冻结理由词汇把它们折叠为
        // dependency-not-current → 标准 source-changed 重提道（重提以当下 handler 锚重建正确闭包
        // supersede legacy 坏 basis；不可读 prose 由 S6 host readEpisodeProse 记 skip——两者都不
        // 标 complete、也非永久不可恢复）。
        const allLegacyUnprovable =
          refs.length > 0 &&
          refs.every((ref) => {
            const parsed = sourceLifecycleRefSchema.safeParse(ref);
            return (
              !parsed.success ||
              parsed.data.clock === undefined ||
              parsed.data.revision === undefined
            );
          });
        if (allLegacyUnprovable) {
          gaps.push({
            episodeId,
            reason: 'unproved-basis',
            lastPublishedGeneration: published.generation,
          });
        } else {
          unverifiedCount += 1;
          blocked.push({
            episodeId,
            reason: 'bound-closure-unverified',
            detail: `published generation ${published.generation} qualification returned ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}${qualification.detail !== undefined ? `: ${qualification.detail}` : ''}`,
          });
        }
      } else {
        // generation-superseded（此处不可能——latest 已 published 分支排除）/ 身份面 unverified 等。
        unverifiedCount += 1;
        blocked.push({
          episodeId,
          reason: 'bound-closure-unverified',
          detail: `published generation ${published.generation} qualification returned ${qualification.status}${qualification.reason !== undefined ? `/${qualification.reason}` : ''}${qualification.detail !== undefined ? `: ${qualification.detail}` : ''}`,
        });
      }
    } catch (err) {
      getLogger().warn(
        { projectId, episodeId, err: err instanceof Error ? err.message : String(err) },
        'planWorldBackfillGaps: qualifyDerived threw — episode accounted unverified',
      );
      unverifiedCount += 1;
      blocked.push({
        episodeId,
        reason: 'qualification-failed',
        detail: `qualifyDerived threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return {
    projectId,
    scannedEpisodes: episodeIds.length,
    completeCount,
    unverifiedCount,
    limit,
    ...(selectedResolved !== undefined ? { selectedEpisodeIds: selectedResolved } : {}),
    // 选中集缺口全量保留（Select before truncation）；未选中规划按 limit 截断（既有语义）。
    gaps: hasSelection ? gaps : gaps.slice(0, limit),
    blocked,
  };
}

/**
 * 读 episode 正文（episode→chapter 映射 + chapters/{chapterId}.md 读取，两步都单源复用）。
 *
 * gap 执行器（agent 侧 backfillWorldStateGaps）经注入 port 调本函数。映射失败（outlines 缺/
 * episode 无对应章）/章文件缺失/读取异常 → undefined（诚实不可读，caller 记 skip 名单不猜文）。
 */
export async function readEpisodeProse(
  projectDir: string,
  episodeId: string,
): Promise<{ episodeId: string; chapterId: string; prose: string } | undefined> {
  try {
    const chapterId = await resolveChapterIdForEpisodeInProject(projectDir, episodeId);
    if (chapterId === undefined) return undefined;
    const prose = readChapterSource(projectDir, chapterId);
    if (prose === undefined) return undefined;
    return { episodeId, chapterId, prose };
  } catch (err) {
    getLogger().warn(
      { projectDir, episodeId, err: err instanceof Error ? err.message : String(err) },
      'readEpisodeProse: episode prose unreadable (mapping/file failure)',
    );
    return undefined;
  }
}
