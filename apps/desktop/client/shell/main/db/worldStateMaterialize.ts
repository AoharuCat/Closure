import path from 'node:path';
import {
  canonicalSourceRefJson,
  CHECKPOINT_MIN_PATCH_DELTA,
  assembleChapterStateSummary,
  episodeOutlineSchema,
  isSceneInEpisode,
  promiseBeatSchema,
  promiseEntrySchema,
  sceneNodeSchema,
  sourceLifecycleRefSchema,
  type ChapterSubjectActivityInput,
  type PromiseBeat,
  type PromiseEntry,
  type ReducedState,
  type SceneNode,
  type SourceRef,
  type WorldSlice,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { assertWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { getDb } from '@closure/storage-engine/db';
import { reindexChapterSummaryEntry } from './chapterSummaryIndexer';
import type { ChapterReindexDeps } from './chapterChunkIndexer';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  DERIVED_BASIS_REPLAY_DEPTH_CAP,
  REPLAY_BASIS_JSON_MAX_CHARS,
  REPLAY_TOTAL_REF_CAP,
  SOURCE_BASIS_MAX_REFS,
  backfillWorldSliceEpisodeIds,
  getWorldPatchRowidHigh,
  listWorldSlices,
  listWorldSubjects,
  parseEpisodeIdFromSliceId,
  readWorldSourceProjection,
  reduceWorldSubjectCheckpointed,
  upsertChapterSummaryWithCheckpoints,
  type CheckpointedReduceResult,
  type WorldCheckpointInsert,
} from './worldStateRepository';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
/**
 * gate-v5（root integration finding）+ gate-v6（root 两条记账边界修正）：发布前传递回放成本
 * 走查——**逐条镜像**消费侧 replayBasisClosure 的记账与遍历语义：
 *  - **root 序列化也计费**（gate-v6 2a）：消费侧对顶层 summary basis_json 与嵌套 basis 同一
 *    charsBudget 计费；走查同样先收 root 序列化字符（调用方传入 writer 同形序列化——
 *    `JSON.stringify({sourceRefs})`，与 upsertChapterSummary 落表字节一致，非估算开销），
 *    且 root 的 per-basis 信封（>4MiB / >4096）先于任何映射/分配执行（mirror 消费侧 pre-loop 闸）。
 *  - **前向 DFS + per-basis seen + 完成后 memo**（gate-v6 2b）：消费侧按 sourceRefs 正序逐条
 *    深度优先、per-basis 去重、memo 只在资格**完成时**写入——进行中的 ref 不算已完成，环会
 *    一直递归到深度帽（DERIVED_BASIS_REPLAY_DEPTH_CAP）被拒。走查同构：正序递归（深度帽使
 *    递归有界）、每 basis 一个 seen、全局 completed 集只在子树走完后加入——环与深菱形是否
 *    超界与消费侧**同序同判**（旧实现 stack.pop 逆序 + 入栈即标记会在环上提前终止、顺序敏感
 *    场景错位——两条都与消费侧分歧）。
 *  - raw 候选计费先于 schema 校验/去重（畸形/重复候选同样计数）；去重只省**走查**不省计费；
 *  - world-generation 行取最新代但**只在 status='published' 时回放其 basis**（mirror 消费侧
 *    superseded → stale 不进回放器、不产生字符计费）；chapter-summary 行 basis 非空即回放。
 * 纯 DB 读（生成/摘要行 basis_json），无 IO 活读、无资格判定——只回答「这个 basis 是否有
 * 任何一次请求能在共享预算内回放完」。producer 只比顶层 length ≠ 传递一致：顶层 ≤4096 的
 * basis（如 1500 个各带真实依赖的 world-generation ref）仍可传递超 4096——发布它就是又一个
 * 「永久不可证 → 重物化 → 同一 basis → 再不可证」的 rebuild 环种子。
 */
function transitiveReplayCostWithinEnvelope(
  projectId: string,
  rootBasisJson: string,
): { refs: number; chars: number; exceeded: 'refs' | 'chars' | 'depth' | null } {
  const db = getDb();
  const genStmt = db.prepare(
    'SELECT status, basis_json FROM closure_world_generation WHERE project_id = ? AND episode_id = ? ORDER BY generation DESC LIMIT 1',
  );
  const summaryStmt = db.prepare(
    'SELECT basis_json FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
  );
  let refs = 0;
  let chars = 0;
  // mirror 消费侧请求级 memo：只在子树**完成后**加入——进行中（递归栈上）的 ref 不在其中，
  // 环会继续递归至深度帽（与消费侧同判）。
  const completed = new Set<string>();
  // root per-basis 信封先于任何映射/分配（mirror 消费侧 pre-loop 闸），root 序列化本身计费
  //（消费侧顶层 basis_json 与嵌套同一 charsBudget——root 恰在信封下 + 嵌套近限的形状，
  // 只收嵌套的旧走查会放行而消费侧必拒）。
  if (rootBasisJson.length > REPLAY_BASIS_JSON_MAX_CHARS) return { refs, chars, exceeded: 'chars' };
  chars += rootBasisJson.length;
  if (chars > REPLAY_BASIS_JSON_MAX_CHARS) return { refs, chars, exceeded: 'chars' };
  // root 是调用方刚刚 JSON.stringify 的串（writer 同形）——parse 必成；防御分支保持同型。
  let rootParsed: { sourceRefs?: unknown };
  try {
    rootParsed = JSON.parse(rootBasisJson) as { sourceRefs?: unknown };
  } catch {
    return { refs, chars, exceeded: null };
  }
  if (!Array.isArray(rootParsed.sourceRefs)) return { refs, chars, exceeded: null };
  if (rootParsed.sourceRefs.length > SOURCE_BASIS_MAX_REFS)
    return { refs, chars, exceeded: 'refs' };

  /** 单个 basis 的正序遍历（mirror replayBasisClosure 循环体：计费→校验→per-basis 去重→memo→深度→嵌套）。 */
  const visitBasis = (
    rawRefs: readonly unknown[],
    depth: number,
  ): 'ok' | 'refs' | 'chars' | 'depth' => {
    const seen = new Set<string>(); // per-basis（mirror 消费侧每次回放调用的局部 seen）
    for (const raw of rawRefs) {
      refs += 1;
      if (refs > REPLAY_TOTAL_REF_CAP) return 'refs';
      const parsedRef = sourceLifecycleRefSchema.safeParse(raw);
      if (!parsedRef.success) continue; // 畸形：计费已收，无走查（mirror 消费侧 malformed 路径）
      const ref = parsedRef.data;
      const key = canonicalSourceRefJson(ref);
      if (seen.has(key)) continue; // per-basis 重复：计费已收，不重走
      seen.add(key);
      if (completed.has(key)) continue; // 请求 memo 命中：首度完成时已计费走查，不重走
      if (ref.domain !== 'world-generation' && ref.domain !== 'chapter-summary') {
        completed.add(key); // 非派生域：资格即活读即完成（mirror 消费侧 memo 写入点）
        continue;
      }
      // 深度帽：进行中的环在此终止（mirror 消费侧 replayDepth+1 > cap 的 fail-visible 拒）。
      if (depth + 1 > DERIVED_BASIS_REPLAY_DEPTH_CAP) return 'depth';
      let nested: { sourceRefs?: unknown } | null = null;
      let nestedOutcome: 'refs' | 'chars' | null = null;
      if (ref.domain === 'world-generation') {
        const row = genStmt.get(projectId, ref.sourceId) as
          | { status: string; basis_json: string | null }
          | undefined;
        // mirror 消费侧：最新代非 published（superseded/failed）→ stale 路径不进回放器、零字符。
        if (
          row !== undefined &&
          row.status === 'published' &&
          typeof row.basis_json === 'string' &&
          row.basis_json.length > 0
        ) {
          const r = parseNestedBasis(row.basis_json);
          nested = r.basis;
          nestedOutcome = r.exceeded;
        }
      } else {
        const row = summaryStmt.get(projectId, ref.sourceId) as
          | { basis_json: string | null }
          | undefined;
        if (row !== undefined && typeof row.basis_json === 'string' && row.basis_json.length > 0) {
          const r = parseNestedBasis(row.basis_json);
          nested = r.basis;
          nestedOutcome = r.exceeded;
        }
      }
      const outcome =
        nestedOutcome !== null
          ? nestedOutcome
          : nested === null
            ? 'ok'
            : visitBasis(nested.sourceRefs as readonly unknown[], depth + 1);
      completed.add(key); // memo 在资格完成后写入（成功或失败照写——mirror 消费侧 set 点）
      if (outcome !== 'ok') return outcome;
    }
    return 'ok';
  };
  /** 嵌套 basis 的 per-basis 闸 + 计费 + 解析（mirror replayBasisClosure 顶部三闸的同序执行）。 */
  const parseNestedBasis = (
    basisJson: string,
  ): { exceeded: 'refs' | 'chars' | null; basis: { sourceRefs?: unknown } | null } => {
    if (basisJson.length > REPLAY_BASIS_JSON_MAX_CHARS) return { exceeded: 'chars', basis: null };
    chars += basisJson.length;
    if (chars > REPLAY_BASIS_JSON_MAX_CHARS) return { exceeded: 'chars', basis: null };
    try {
      const parsed = JSON.parse(basisJson) as { sourceRefs?: unknown };
      if (!Array.isArray(parsed.sourceRefs)) return { exceeded: null, basis: null };
      if (parsed.sourceRefs.length > SOURCE_BASIS_MAX_REFS)
        return { exceeded: 'refs', basis: null };
      return { exceeded: null, basis: parsed };
    } catch {
      return { exceeded: null, basis: null }; // 不可解析：计费已收，无嵌套（mirror 消费侧 unreadable 路径）
    }
  };
  const outcome = visitBasis(rootParsed.sourceRefs as readonly unknown[], 0);
  return { refs, chars, exceeded: outcome === 'ok' ? null : outcome };
}

// ── Story 8.1（Step 3）：ChapterStateSummary 物化核心（design §2/§3.3/§5）──
//
// materialize_chapter_summary 的组装核心：db 单次全扫（slices+patches → 本章窗 / per-episode 归类 /
// per-subject 活动）+ project.yaml 三源（episode_outlines / promise_registry / scene_graph.nodes）
// → assembleChapterStateSummary 纯函数（shared-contracts 单源）→ 单 WAL 事务落 summary + 机会式
// checkpoint。
//
// **归属层（CR-8，8.1 修复批）**：本模块住 db 层（`main/db/`），非 ipc/toolHandlers——原实现放 handler
// 文件导致 db 层 worldStateBackfill 反向 import ipc 层（分层倒置）。IPC 壳（worldStateHandlers 的
// materializeChapterSummaryHandler）与 db 层消费者（worldStateBackfill 的 rebuildChapterSummaries）
// 都从本模块 import，函数签名零变。
//
// 范式判据（ADR-3）：六字段全部「查询/汇编/确定性计算」over 既有 LLM 已产结构化数据（patches/subjects/
// promise_registry）；project.yaml 读取遵守 db-repository.md「组装层 direct 字段抽取 + per-element
// safeParse」Convention（不 full parent schema safeParse——parent 含 required-no-default 字段如
// creativeBrief.rawRequirement，full parse 会因无关字段缺失失败丢全数据）。

/** project.yaml 直读源（direct 抽取 + per-element safeParse，db-repository.md Convention）。 */
interface ChapterProjectSources {
  /** episode_outlines 投影（id/index/title；坏条目丢好条目留）。空数组 = 源缺失。 */
  outlines: Array<{ id: string; index: number; title: string }>;
  /** promise_registry promises；null = 源缺失（③⑤⑥ degraded + degradedNote，design §5）。 */
  promises: PromiseEntry[] | null;
  /** promise_registry beats（per-element safeParse 后）。 */
  beats: PromiseBeat[];
  /** sceneRef → SceneNode（beat 场归属解析；dangling sceneRef 不进 map）。 */
  sceneById: Map<string, SceneNode>;
}

/**
 * 读 materialize 需要的三个 creative field（episode_outlines / promise_registry / scene_graph.nodes）。
 *
 * loader 复用 native 同 fd 只读文档 parser，不迁移或隔离正式源；本函数
 * 只做 **direct 字段抽取 + per-element safeParse**（不 full parent schema safeParse——parent 含
 * required-no-default 字段如 creativeBrief.rawRequirement，full parse 会因无关字段缺失失败丢全数据）。
 *
 * 缺源 graceful（design §5）：只读 parser 抛 → 全缺（outlines 空 + promises null）；单 field 缺 →
 * 该 field degraded，不阻断物化（summary 是 DERIVED，db 侧数据照常汇编）。
 */
async function readChapterProjectSources(projectDir: string): Promise<ChapterProjectSources> {
  let doc: Record<string, unknown> | null = null;
  try {
    doc = readNativeChapterProjectDocumentWithSha(projectDir).doc;
  } catch (err) {
    // Corrupt/unreadable formal input stays in place. Derived output is degraded.
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectDir },
      'materialize_chapter_summary: readonly project source unavailable',
    );
  }
  if (doc === null) {
    return { outlines: [], promises: null, beats: [], sceneById: new Map() };
  }

  // episode_outlines：direct 抽取 + per-element safeParse。
  const outlinesRaw = doc.episode_outlines;
  const outlines = Array.isArray(outlinesRaw)
    ? outlinesRaw.flatMap((o) => {
        const parsed = episodeOutlineSchema.safeParse(o);
        return parsed.success
          ? [{ id: parsed.data.id, index: parsed.data.index, title: parsed.data.title }]
          : [];
      })
    : [];

  // promise_registry：field 缺 → null（degraded）；有 → per-element safeParse promises/beats。
  const registryRaw = doc.promise_registry;
  let promises: PromiseEntry[] | null = null;
  let beats: PromiseBeat[] = [];
  if (registryRaw && typeof registryRaw === 'object') {
    const r = registryRaw as { promises?: unknown; beats?: unknown };
    promises = Array.isArray(r.promises)
      ? r.promises.flatMap((p) => {
          const parsed = promiseEntrySchema.safeParse(p);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    beats = Array.isArray(r.beats)
      ? r.beats.flatMap((b) => {
          const parsed = promiseBeatSchema.safeParse(b);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
  }

  // scene_graph.nodes：per-element safeParse → Map（beat 场归属解析用 episodeId/presentationSpans）。
  const sceneNodesRaw = (doc.scene_graph as { nodes?: unknown } | undefined)?.nodes;
  const sceneById = new Map<string, SceneNode>();
  if (Array.isArray(sceneNodesRaw)) {
    for (const node of sceneNodesRaw) {
      const parsed = sceneNodeSchema.safeParse(node);
      if (parsed.success) sceneById.set(parsed.data.id, parsed.data);
    }
  }

  return { outlines, promises, beats, sceneById };
}

/**
 * 读 episode_outlines 的已知 episode id 集（CR-13，8.1 修复批）：rebuildChapterSummaries 的幻影前缀
 * gate 用——slice.id 前缀解析出的 episode id 须在此集内才物化（'am-fix:200' 这类修补标签前缀不造
 * 幻影 summary 行）。源缺失 → 空集（caller 记 warn）。
 */
export async function readKnownEpisodeIds(projectDir: string): Promise<Set<string>> {
  const sources = await readChapterProjectSources(projectDir);
  return new Set(sources.outlines.map((o) => o.id));
}

/**
 * task2 S6（ACS5）：episode 全集的 index 升序序列（outlines safeParse 过滤，非 loose 形状过滤）——
 * durable world-generation 缺口选择的扫描序源。源缺失/为空 → 空数组（gap 计划如实空，不编造）。
 */
export async function readOrderedEpisodeIds(projectDir: string): Promise<string[]> {
  const sources = await readChapterProjectSources(projectDir);
  return [...sources.outlines].sort((a, b) => a.index - b.index).map((o) => o.id);
}

/** beat 的候选 episode ids（episodeId 直挂 + scene 单挂 + presentationSpans 全展开——M:N 场跨多章）。 */
function beatEpisodeCandidates(beat: PromiseBeat, sceneById: Map<string, SceneNode>): string[] {
  const out: string[] = [];
  if (beat.episodeId !== undefined) out.push(beat.episodeId);
  const scene = sceneById.get(beat.sceneRef);
  if (scene !== undefined) {
    if (scene.episodeId !== undefined) out.push(scene.episodeId);
    for (const span of scene.presentationSpans ?? []) out.push(span.episodeId);
  }
  return out;
}

/**
 * beat 是否归属某 episode：episodeId 直挂 OR scene 命中（isSceneInEpisode 单源——episodeId / spans M:N）。
 * chapterBeats / beatsNextEpisode 的 membership 判定（离散目标 episode 直判）。
 */
function beatInEpisode(
  beat: PromiseBeat,
  episodeId: string,
  sceneById: Map<string, SceneNode>,
): boolean {
  if (beat.episodeId === episodeId) return true;
  const scene = sceneById.get(beat.sceneRef);
  return scene !== undefined && isSceneInEpisode(scene, episodeId);
}

/**
 * beat 的归属 episode index（beatsBefore/beatsThrough 的序判定）：候选 episodes 的**最小** index
 * （多候选 = M:N 跨章场——取最早呈现章：beat 在读者首次见到的场发生；确定性归一）。候选全不可解析
 * （dangling sceneRef 且无 episodeId）→ null（序判定排除该 beat，机械跳过 mirror assemble ③ dangling）。
 */
function beatMinEpisodeIndex(
  beat: PromiseBeat,
  sceneById: Map<string, SceneNode>,
  indexById: Map<string, number>,
): number | null {
  let min: number | null = null;
  for (const epId of beatEpisodeCandidates(beat, sceneById)) {
    const idx = indexById.get(epId);
    if (idx !== undefined && (min === null || idx < min)) min = idx;
  }
  return min;
}

/**
 * slice 的 episode 归属：episode_id 列优先；存量行 NULL → slice.id 硬化前缀解析
 * （parseEpisodeIdFromSliceId 单源：最后一个 `:` 后缀为纯数字才归属，CR-13）。
 *
 * 导出供 `db/worldStateBackfill.ts` 复用（Story 8.1 Step 6）——backfill 的「有 slices 的 episode」归类
 * 与 materialize 内部归类必须同源（同一分类器两处漂移 = 漏物化/错归属）。
 */
export function worldSliceEpisodeId(slice: WorldSlice): string | undefined {
  if (slice.episodeId !== undefined) return slice.episodeId;
  return parseEpisodeIdFromSliceId(slice.id);
}

/** materialize 核心结果（handler 返回 + Step 6 backfill 复用形态）。 */
export interface MaterializeChapterSummaryResult {
  summary: ReturnType<typeof assembleChapterStateSummary>['summary'];
  tokenEstimate: number;
  /** 本次写入的 checkpoint 数（lazy 首建 + 阈值推进）。 */
  checkpointCount: number;
}

// ── task2 S5（2026-10-21）：章摘要物化的依赖闭包锚定 ─────────────────────────────
//
// chapter-summary 域资格判定需要**发布时锁定的依赖闭包**（mirror closure_world_generation.basis_json
// 语义）：本摘要消费了 project.yaml 三源（loadProject 读）与世界状态（slices/patches/subjects），闭包
// = project-document ref（contentHash = 原始字节 sha，版本时钟 meta.version 原义保留）+ world-
// projection ref（readNativeChapterWorldSource valueSha256）。qualifyDerived 逐依赖活读复验。
//
// **TOCTOU 安全序**（root 裁定方向：false stale 可接受、false current 不可）：闭包锚必须在**所有
// 数据读取之前**取——锚先于 listWorldSlices/loadProject，则锚后落盘的变更最多造成「锚比消费旧」的
// 假 stale（安全方向）；反序会在锚与消费读之间留窗口铸「summary 消费新态而锚指旧态」的假 current。
//
// **不可证降级**（诚实优先）：身份闸失败（未注册/meta.id 缺失/registryId 不配对）或世界投影读失败
//（readWorldSourceProjection 行/字节超窗抛出）→ 返回 undefined → basis_json 落 NULL → 行如实成
// 未证明代（unverified 'dependency-unverified'，显式缺口恢复），不伪造部分闭包冒充可证。
function readChapterSummaryBasisClosure(
  projectId: string,
  projectDir: string,
):
  | { work: { namespace: 'project'; workId: string; registryId: string }; sourceRefs: SourceRef[] }
  | undefined {
  // 身份闸（mirror sourceObserver.resolveProjectSource）：registration + meta.id + registryId 配对。
  const registration = getProject(path.resolve(projectDir));
  if (registration === undefined || registration.projectId !== projectId) return undefined;
  let documentSha256: string;
  let version = 0;
  let workId: string;
  try {
    // 单读变体（root 2026-10-21 producer-proof）：doc 解析与 contentHash 指纹同源同刻。
    const read = readNativeChapterProjectDocumentWithSha(projectDir);
    documentSha256 = read.sha256;
    const meta = (read.doc.meta as { id?: unknown; version?: unknown } | undefined) ?? undefined;
    workId = typeof meta?.id === 'string' && meta.id.length > 0 ? meta.id : '';
    if (typeof meta?.version === 'number' && Number.isFinite(meta.version) && meta.version >= 0) {
      version = meta.version;
    }
  } catch {
    return undefined;
  }
  if (workId === '') return undefined;
  const work = { namespace: 'project' as const, workId, registryId: projectId };
  let worldSha256: string;
  try {
    worldSha256 = canonicalJsonHash(
      JSON.parse(JSON.stringify(readWorldSourceProjection(projectId))),
    );
  } catch {
    return undefined;
  }
  return {
    work,
    sourceRefs: [
      {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: String(version),
        contentHash: documentSha256,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
      {
        work,
        domain: 'world-projection',
        sourceId: projectId,
        clock: 'world-projection-sha',
        revision: worldSha256,
        locator: { kind: 'world-projection', key: projectId },
      },
    ],
  };
}

/**
 * materialize 核心（handler 主体，导出供 Step 6 backfill「重提取后逐 episode 重建」复用）：
 * db 单次全扫（slices+patches → 本章窗 / per-episode 归类 / per-subject 活动）+ project.yaml 三源
 * → assembleChapterStateSummary 纯函数 → 单 WAL 事务落 summary + 机会式 checkpoint。
 *
 * 全扫选择（vs 前两章各查一次）：dormant 的 lastChangedEpisodeId 回溯锚需要每 subject 的**最后 patch
 * 所属 episode**（可能远早于 N-2），3 次 per-episode 查询盖不住；单次 in-process SQL 扫描（每章一次，
 * 物化是后台写路径）覆盖全部归类需求，一条代码路径。
 *
 * 机会式 checkpoint（design §3.1 增量阈值式）：本章触及 subject 中——miss 路径已被 endState fold 的
 * lazy 首建覆盖（reduceWorldSubjectCheckpointed writeCheckpoint 默认 true）；hit 且折叠增量
 * ≥ CHECKPOINT_MIN_PATCH_DELTA(25) 者推进到本章末（fold 窗上界 = 25/subject）。CR-10：推进行的
 * patchCountFolded 自**命中点**累计（fold.hitPatchCountFolded + 窗内数），不重查 latest 取基数。
 */
export async function materializeChapterSummaryCore(
  projectId: string,
  projectDir: string,
  episodeId: string,
  summaryReindexDeps?: ChapterReindexDeps,
): Promise<MaterializeChapterSummaryResult> {
  // ── task2 S5：依赖闭包锚定（TOCTOU 安全序——先于一切数据读取，见 readChapterSummaryBasisClosure）──
  const basisClosure = readChapterSummaryBasisClosure(projectId, projectDir);
  if (basisClosure === undefined) {
    getLogger().warn(
      { projectId, episodeId },
      'materialize_chapter_summary: basis closure unprovable (identity gate or world projection) — row lands as unproved generation',
    );
  }
  // ── task2（2026-10-22 channel fix，auditor1）：消费 episode 的 published 生成代锚 ──
  // 也在一切数据读取（backfill/listWorldSlices）之前取（TOCTOU 安全序同上——锚后新发布的代
  // 最多造成假 stale，安全方向）。summary 折叠的事实实际来自各消费 episode 的 published 世界
  // 代：本章（第 N 章）视角截断内、有 ≥1 patch 的 episode 即消费方；其生成代引用进 basis，
  // qualifyDerived 递归回放（章 20 编辑未重提取时 world 投影行未动，唯生成代闭包能看见章源
  // 已变——chapter100 的 summary 因此如实呈 stale）。
  const publishedGenerationByEpisode = new Map<string, number>();
  if (basisClosure !== undefined) {
    for (const row of getDb()
      .prepare(
        // gate-v2 ECH1 复核（root 追问的错代认证/重试环）：锚必须是该 episode 的 **MAX published
        // 代本身**且该行带 basis（basis_json 非空）。取「最新带 basis 的代」当锚会认证被更新
        // NULL-basis 代超越的旧事实（generationMovedOn 判 stale → 重物化又锚同一旧代 → 无限
        // 重试环）。MAX 代不带 basis（legacy 未证明）→ 该 episode 无锚 → basis undefined（显式
        // 不可证，恢复路径 = 该章重新提取发布带 basis 的新代）——不冒充、不猜测。
        `SELECT g.episode_id AS episode_id, g.generation AS g
         FROM closure_world_generation g
         JOIN (SELECT episode_id, MAX(generation) AS mg
               FROM closure_world_generation
               WHERE project_id = ? AND status = 'published'
               GROUP BY episode_id) m
           ON m.episode_id = g.episode_id AND m.mg = g.generation
         WHERE g.project_id = ? AND g.status = 'published' AND g.basis_json IS NOT NULL`,
      )
      .all(projectId, projectId) as Array<{ episode_id: string; g: number }>) {
      publishedGenerationByEpisode.set(row.episode_id, row.g);
    }
  }

  // ── 存量行 episode_id 懒补（design §4：一次性 backfill UPDATE，幂等——首跑补齐后常态返 0；
  //    CR-12 EXISTS 守卫使常态零 UPDATE 开销）──
  await assertWorkbenchWriteGuard(projectDir);
  backfillWorldSliceEpisodeIds(projectId);

  // ── db：单次全扫 ──
  const allSlices = listWorldSlices(projectId, { withPatches: true });

  // ── project.yaml 三源 ──
  const sources = await readChapterProjectSources(projectDir);
  await assertWorkbenchWriteGuard(projectDir);
  const indexById = new Map(sources.outlines.map((o) => [o.id, o.index]));
  const n = indexById.get(episodeId) ?? null;
  const nextEpisodeId =
    n === null ? null : (sources.outlines.find((o) => o.index === n + 1)?.id ?? null);

  // ── 本章窗 + 本章 patches ──
  const chapterSlices = allSlices.filter((s) => worldSliceEpisodeId(s) === episodeId);
  const storyTimeStart = chapterSlices.length > 0 ? chapterSlices[0].storyTime : null;
  const storyTimeEnd =
    chapterSlices.length > 0 ? chapterSlices[chapterSlices.length - 1].storyTime : null;
  const chapterPatches = chapterSlices.flatMap((s) => s.patches ?? []);
  const touched = new Set(chapterPatches.map((p) => p.subjectId));

  // ── per-subject 活动（cast/dormancy 判定 + dormant 回溯锚）──
  interface SubjectActivity {
    lastStoryTime: number;
    lastEpisodeId: string | undefined;
    maxEpisodeIndex: number | null;
  }
  const activity = new Map<string, SubjectActivity>();
  // The target's actual published generation also proves an empty extraction.
  // Other episodes enter only when their patches are consumed below.
  const consumedEpisodeIds = new Set<string>([episodeId]);
  for (const slice of allSlices) {
    const epId = worldSliceEpisodeId(slice);
    const epIndex = epId !== undefined ? (indexById.get(epId) ?? null) : null;
    // CR-4（8.1 修复批）：as-of-N 截断——物化第 N 章时表里可能已有 index > N 的 slices（backfill 先跑
    // 后章提取 / 非线性写作序）。cast/dormancy 判定与 lastChangedEpisodeId 回溯锚都以**本章视角**截断：
    // 未来章数据不进本章活动归类（endState fold 已按 storyTimeEnd 截断，此处补活动侧同界）。
    if (n !== null) {
      if (epIndex !== null) {
        if (epIndex > n) continue;
      } else {
        // episode 归属不可解析（outlines 缺该 episode 等）：有本章窗按 storyTime 截断；无窗（本章无
        // slices）保守不计——无法证明它属于 ≤ N 的过去。
        const withinWindow = storyTimeEnd !== null && slice.storyTime <= storyTimeEnd;
        if (!withinWindow) continue;
      }
    }
    if (epId !== undefined && (slice.patches ?? []).length > 0) consumedEpisodeIds.add(epId);
    for (const patch of slice.patches ?? []) {
      const cur = activity.get(patch.subjectId) ?? {
        lastStoryTime: Number.NEGATIVE_INFINITY,
        lastEpisodeId: undefined,
        maxEpisodeIndex: null,
      };
      // slices 已按 story_time 升序——同 storyTime 取首个（确定性）。
      if (patch.storyTime > cur.lastStoryTime) {
        cur.lastStoryTime = patch.storyTime;
        cur.lastEpisodeId = epId;
      }
      if (epIndex !== null && (cur.maxEpisodeIndex === null || epIndex > cur.maxEpisodeIndex)) {
        cur.maxEpisodeIndex = epIndex;
      }
      activity.set(patch.subjectId, cur);
    }
  }

  // 活跃 cast（assemble ① 的折叠集）：n 已知 = 本章 N 与前两章内有 patch 者；n null（outlines 缺 index）
  // = 仅本章触及者（assemble degraded 分支只收录已折叠 subject，不标 dormant）。
  const activeIds = new Set<string>();
  for (const [subjectId, act] of activity) {
    if (n !== null) {
      if (act.maxEpisodeIndex !== null && act.maxEpisodeIndex >= n - 2) activeIds.add(subjectId);
    } else if (touched.has(subjectId)) {
      activeIds.add(subjectId);
    }
  }

  // endState 折叠（checkpoint-backed；fold 结果留作机会式 checkpoint 判定）。at = 本章末（窗 null = 最新）。
  const foldById = new Map<string, CheckpointedReduceResult>();
  for (const subjectId of activeIds) {
    foldById.set(
      subjectId,
      reduceWorldSubjectCheckpointed(projectId, subjectId, storyTimeEnd ?? undefined),
    );
  }

  // ── assemble 输入：subjects（全量 + 活动注释 + 活跃者终态）──
  const subjectsAll = listWorldSubjects(projectId);
  const subjectInputs: ChapterSubjectActivityInput[] = subjectsAll.map((s) => {
    const act = activity.get(s.id);
    const fold = foldById.get(s.id);
    return {
      subjectId: s.id,
      type: s.type,
      ...(s.name !== undefined ? { name: s.name } : {}),
      ...(s.sourceCardId !== undefined ? { sourceCardId: s.sourceCardId } : {}),
      firstSeenStoryTime: s.firstSeenStoryTime,
      lastActiveEpisodeIndex: act?.maxEpisodeIndex ?? null,
      ...(act?.lastEpisodeId !== undefined ? { lastChangedEpisodeId: act.lastEpisodeId } : {}),
      ...(fold !== undefined ? { endState: fold.state as ReducedState } : {}),
    };
  });

  // ── assemble 输入：beats 四窗（episode 序判 min-index；chapter/next 离散直判）──
  const beatsBefore: PromiseBeat[] = [];
  const beatsThrough: PromiseBeat[] = [];
  const chapterBeats: PromiseBeat[] = [];
  const beatsNextEpisode: PromiseBeat[] = [];
  for (const beat of sources.beats) {
    if (beatInEpisode(beat, episodeId, sources.sceneById)) chapterBeats.push(beat);
    if (nextEpisodeId !== null && beatInEpisode(beat, nextEpisodeId, sources.sceneById)) {
      beatsNextEpisode.push(beat);
    }
    if (n !== null) {
      // n null 时 before/through 边界不可判 → 两窗皆空（③ stage 窗降级，assemble 另记 degradedNote）。
      const minIdx = beatMinEpisodeIndex(beat, sources.sceneById, indexById);
      if (minIdx !== null) {
        if (minIdx < n) beatsBefore.push(beat);
        if (minIdx <= n) beatsThrough.push(beat);
      }
    }
  }

  // ── 汇编（纯函数单源：六字段 + dormancy + cap/truncated/degradedNote）──
  const { summary, tokenEstimate } = assembleChapterStateSummary({
    episodeId,
    episodeIndex: n,
    storyTimeStart,
    storyTimeEnd,
    subjects: subjectInputs,
    chapterPatches,
    promises: sources.promises,
    beatsBefore,
    beatsThrough,
    chapterBeats,
    beatsNextEpisode,
    nextEpisodeId,
  });

  // ── 机会式 checkpoint（design §3.1；miss 首建已被 fold lazy 覆盖，此处只做阈值推进）──
  const checkpointRows: WorldCheckpointInsert[] = [];
  // lazy 首建计数扫全部 fold（active cast 的 miss fold 都会 lazy 建 checkpoint——含本章未触及但近两章
  // 活跃者；与实际写行一致），阈值推进只判本章触及者（增量从「上一 checkpoint 到本章末」，design §3.1）。
  let lazyBuilt = 0;
  for (const fold of foldById.values()) {
    if (!fold.checkpointHit && fold.patchesFolded > 0) lazyBuilt += 1;
  }
  if (storyTimeEnd !== null) {
    for (const subjectId of touched) {
      const fold = foldById.get(subjectId);
      if (fold === undefined) continue; // 理论不可达（touched ⊆ active）；防御
      if (!fold.checkpointHit) continue; // miss 路径：已 lazy 建（上方计数）
      if (fold.patchesFolded >= CHECKPOINT_MIN_PATCH_DELTA) {
        checkpointRows.push({
          subjectId,
          atStoryTime: storyTimeEnd,
          state: fold.state,
          issueCount: fold.issueCount,
          patchRowidHigh: getWorldPatchRowidHigh(projectId, subjectId, storyTimeEnd),
          // CR-10（8.1 修复批）：自**命中点**累计（hitPatchCountFolded + 本窗数）——不重查 latest 取
          // 基数：latest 与命中点不同步时（命中与重查之间有写）会双计窗内数。
          patchCountFolded: (fold.hitPatchCountFolded ?? 0) + fold.patchesFolded,
        });
      }
    }
  }

  // ── task2（2026-10-22 channel fix，auditor1）：basis 终值 = 三源闭包 + 消费 episode 生成引用 ──
  // 任一消费 episode 无 published 生成代（从未提取 / 仅失败尝试在案）→ 本摘要不可证（undefined，
  // 行如实成未证明代；恢复路径 = 该章重新提取后再物化）——绝不为无账事实伪造生成引用，也不把
  // 未消费的无关章虚列为因果依赖。超长篇（>256 消费 episode）：如实全量落引用（不截断消费
  // 事实），回放侧按页校验全部依赖（gate-v2 ECH1——producer/consumer 共识：长闭包可证）。
  let basis: { sourceRefs: SourceRef[] } | undefined =
    basisClosure === undefined ? undefined : { sourceRefs: basisClosure.sourceRefs };
  if (basisClosure !== undefined && consumedEpisodeIds.size > 0) {
    const generationRefs: SourceRef[] = [];
    let unprovable = false;
    for (const consumedEpisodeId of consumedEpisodeIds) {
      const generation = publishedGenerationByEpisode.get(consumedEpisodeId);
      if (generation === undefined) {
        getLogger().warn(
          { projectId, episodeId, consumedEpisodeId },
          'materialize_chapter_summary: consumed episode has no published world generation — summary basis unprovable (re-extract the episode to prove)',
        );
        unprovable = true;
        break;
      }
      generationRefs.push({
        work: basisClosure.work,
        domain: 'world-generation',
        sourceId: consumedEpisodeId,
        clock: 'source-generation',
        revision: `${generation}:published`,
        locator: { kind: 'world-generation', key: `${consumedEpisodeId}#${generation}` },
      });
    }
    basis = unprovable
      ? undefined
      : { sourceRefs: [...basisClosure.sourceRefs, ...generationRefs] };
  }
  // gate-v4 §2 + gate-v5/v6（root integration finding）：producer 信封校验。gate-v4 只比顶层
  // basis.sourceRefs.length ≤ 4096——但消费预算是**传递**的：root basis 里每个 world-generation/
  // chapter-summary ref 递归回放自带的 basis 也计入同一 4096 refs / 4MiB chars 请求预算（含
  // root 序列化本身——gate-v6 2a）。顶层 ≤4096 仍可传递超预算（如 1500 个各带真实依赖的生成
  // 引用）——那样的 basis 没有任何请求能 qualify，发布它就是「不可证 → 重物化 → 同一 basis →
  // 再不可证」的 rebuild 环种子。gate-v5 起发布前走 transitiveReplayCostWithinEnvelope（同常量
  // 同账本，worldStateRepository 单源；gate-v6 起遍历/标记序与消费侧逐条同构），顶层或传递任一
  // 超界都如实**不发布**（basis undefined → 行成未证明代，恢复 = 显式），绝不截断消费事实、
  // 不静默丢弃引用、不自动付费重提取。>256 长闭包照常支持（真实长闭包的传递成本远在预算内
  // ——由走查证明，不靠「4096 远超现实」的规模假设）。
  if (basis !== undefined) {
    // gate-v6 2a：走查输入 = writer 落表的**同一序列化**（upsertChapterSummary 同表达式
    // `JSON.stringify({sourceRefs})`）——root basis 字符与嵌套同账本计费，非估算开销。
    const rootBasisJson = JSON.stringify({ sourceRefs: basis.sourceRefs });
    const cost = transitiveReplayCostWithinEnvelope(projectId, rootBasisJson);
    if (cost.exceeded !== null) {
      getLogger().warn(
        {
          projectId,
          episodeId,
          topLevelRefs: basis.sourceRefs.length,
          transitiveRefs: cost.refs,
          transitiveChars: cost.chars,
          exceeded: cost.exceeded,
        },
        `materialize_chapter_summary: basis closure exceeds the supported transitive replay envelope (refs ${cost.refs}/${REPLAY_TOTAL_REF_CAP}, chars ${cost.chars}/${REPLAY_BASIS_JSON_MAX_CHARS}, ${cost.exceeded}) — summary lands as unproved generation (explicit recovery; consumed episodes are never truncated)`,
      );
      basis = undefined;
    }
  }

  // ── 落盘：单 WAL 事务（summary upsert + checkpoint 批；同 episode 重物化 last-wins 幂等，design §2）──
  upsertChapterSummaryWithCheckpoints(
    projectId,
    {
      episodeId,
      episodeIndex: n,
      storyTimeEnd,
      summary,
      tokenEstimate,
      truncated: summary.truncated,
      // 观测水印（非有效性判据——checkpoint 有效性归显式失效 + 水印，design §4）。
      patchRowidHigh: getWorldPatchRowidHigh(projectId),
      // task2 S5：依赖闭包（undefined = 不可证——行如实成未证明代，不伪造）。
      basis,
    },
    checkpointRows,
  );

  // ── Story 8.3 S3：章摘要检索行物化 + synopsis 联动（design §3，best-effort，X1 fire-and-forget）──
  //
  // X1（CR 2026-08-20）：S3 原实现 `await` 串行——物化链（写章 → materialize 循环）被每章一次的
  // 摘要行索引（embed 批调用 + 章文件重读）拖慢（worldStateScale 实测每章 +~52ms，400 章批 7s→21s
  // 级劣化）。**产品不预设 API 并发限制**（2026-08-20 用户裁决——「API 并发纪律」是开发过程的
  // subagent 约束，非产品约束），物化调用方不再等待：检索行索引任务进 module 级 promise 链**串行**
  // 执行（mirror chapterChunkWatcher enqueueWork 形态——批量任务的自然合并，同时避免 400 章循环
  // 瞬时踢出 400 个并发请求）。失败只 warn（摘要行已落库，检索行是 DERIVED，下次物化/watcher/
  // backfill 兜底）。确定性收口（rebuild 尾部 prune 前 / 测试）经 waitForSummaryIndexQueue。
  enqueueSummaryIndexWork(async () => {
    try {
      await reindexChapterSummaryEntry(projectId, projectDir, episodeId, summaryReindexDeps);
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectId, episodeId },
        'materialize_chapter_summary: derived summary-entry reindex failed - summary row stands',
      );
    }
  });

  return { summary, tokenEstimate, checkpointCount: lazyBuilt + checkpointRows.length };
}

// ── X1：摘要检索行索引的后台串行任务链（module 级单链——物化循环各章任务自然合并排队）──

let summaryIndexQueue: Promise<void> = Promise.resolve();

function enqueueSummaryIndexWork(task: () => Promise<void>): void {
  // task 自带 try/catch（带 projectId/episodeId 语境 warn），此处 catch 是结构性 belt——链永不
  // reject（一个任务失败不阻断后续任务，也绝不产生 unhandled rejection）。
  summaryIndexQueue = summaryIndexQueue.then(task).catch((err) => {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'materialize_chapter_summary: unexpected summary-entry index queue failure',
    );
  });
}

/**
 * 等待后台摘要检索行队列排空（X1）。消费者：`rebuildChapterSummaries` 尾部 orphan 清扫前
 * （prune 须看终态，防 queued 任务在其后复活刚清掉的行）+ 测试确定性收口。
 */
export function waitForSummaryIndexQueue(): Promise<void> {
  return summaryIndexQueue;
}
