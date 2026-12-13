import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  applyPatches,
  assembleWorldSnapshot,
  buildWorldStateSnapshot,
  parseSubjectRef,
  reduceSubject,
  worldGenerationBasisSchema,
  worldPatchInputSchema,
  type AppearancePatchFact,
  type BuildWorldStateSnapshotOptions,
  type ChapterStateSummary,
  type EpisodeStoryTimeWindow,
  type ReducedState,
  type RippleSourceImpact,
  type SourceBoundAnnotation,
  type SourceRef,
  type SubjectCheckpoint,
  type WorldGenerationAxisOutcomes,
  type WorldGenerationBasis,
  type WorldGenerationRecipe,
  type WorldGenerationWrite,
  type WorldIssue,
  type WorldKindResolver,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldPatchInput,
  type WorldPatchOp,
  type WorldPatchSource,
  type WorldSlice,
  type WorldStateSnapshot,
  type WorldSubject,
  type WorldSubjectReduceEntry,
} from '@closure/shared-contracts';
import {
  captureWorldRippleImpact,
  rippleSourceImpactSchema,
} from '@closure/shared-contracts/agent-tools';
import {
  sourceBoundAnnotationsSchema,
  worldPublicationEvidenceSchema,
} from '@closure/shared-contracts/server';
import { getDb } from './index';
import { canonicalJsonHash } from '../runtime/storeRuntimeCore';
import { invalidateSdkNwmProject } from './sdkNwmSchema';
import { buildProjectChapterTrackMap } from '../ipc/showcaseExecutionPolicy';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '../ipc/toolHandlers/restrictedBlockSanitizer';
import { rewriteSubjectRefsInValue } from './worldSubjectIdMigration';
import { decodeEpistemicMetaJson, encodeEpistemicMetaJson } from './worldPatchEpistemicCodec';
import {
  DERIVED_BASIS_REPLAY_DEPTH_CAP,
  REPLAY_BASIS_JSON_MAX_CHARS,
  REPLAY_TOTAL_REF_CAP,
  SOURCE_BASIS_MAX_REFS,
  readChapterSummaryGeneration,
  type ChapterSummaryGenerationRow,
} from './worldStateBasisConstants';

export {
  DERIVED_BASIS_REPLAY_DEPTH_CAP,
  REPLAY_BASIS_JSON_MAX_CHARS,
  REPLAY_TOTAL_REF_CAP,
  SOURCE_BASIS_MAX_REFS,
  readChapterSummaryGeneration,
  type ChapterSummaryGenerationRow,
};

export function scheduleEpistemicVectorSync(projectId: string): void {
  if (!projectId.trim() || projectId.trim() === '00000') return;
  void (async () => {
    const { getProjectById } = await import('./projectRepository');
    const rec = getProjectById(projectId);
    if (!rec?.path || rec.deletedAt || !existsSync(rec.path)) return;
    const { resolveProductionThreeWayEmbedder } = await import(
      '../graphRag/threeWayProductionBridge'
    );
    const embedder = await resolveProductionThreeWayEmbedder(projectId);
    if (!embedder) return;
    const { openProjectSqliteDatabase } = await import('./projectDatabase');
    const { syncEpistemicBeliefVectors } = await import('./epistemicDistortedVectorIndex');
    const { resolveEquivalentSpaceKeys } = await import('./vectorSpaceProbe');
    const projectDb = openProjectSqliteDatabase(rec.path);
    await syncEpistemicBeliefVectors({
      db: projectDb,
      projectId,
      projectDir: rec.path,
      modelSig: embedder.modelSig,
      equivalentModelSigs: resolveEquivalentSpaceKeys(projectDb, embedder.modelSig),
      worldDb: getDb(),
      adultEpisodeIds: collectAdultProjectEpisodeIds(rec.path),
      embedTexts: ({ texts, signal }) => embedder.embedDocuments(texts, signal),
    });
  })().catch(() => undefined);
}
//
// reduce 逻辑不在此重写——调用 shared-contracts `reduceSubject` 纯函数（ADR-3 纯代码 utility，DRY
// 跨包：shell 查询 + agent 提取器测试共用）。本 repository 只做 db 读写 + JOIN slice 填充 patch.storyTime
// 反范式字段（Phase A WorldPatch.storyTime 注释）+ 调 reduceSubject。
//
// project_id = registry `getProject(path).projectId` 5 位 id（mirror 2.7/2.3，非 meta.id UUID）——
// handler 层解析后传入；repository 信任类型化输入（db-repository.md：Zod 校验在 IPC 层一次）。
//
// 全 DERIVED（可 drop 重建，prose 是唯一文件真相源 ADR-1/ADR-14）。value TEXT(JSON) 列：写时
// JSON.stringify、读时 JSON.parse（mirror 既有 JSON 列惯例 closureCraftIndexer tagsJson）。

// ── 写入时 patch 输入（提取器/修补 Agent 语义输出，无 infra 字段）──
// 复用 shared-contracts `WorldPatchInput`（world-state.ts，handler 入参 + repository 写入共用单源）。
// id/sliceId/storyTime/source 由 insertWorldSlice 注入（infra）：id = randomUUID、sliceId = 所属
// slice.id、storyTime = 反范式自 slice.storyTime（Phase A WorldPatch.storyTime 注释）、source = 调用
// 方指定（write_world_events='derived' / amend_world_state='amendment'，handler 强制，防误标）。
// （WorldPatchInput type 自 shared-contracts 导入，不再本地重定义——DRY。）

// ── 列名常量（SELECT 用，避免 SELECT * 漂移）──
const SUBJECT_COLS = 'id, project_id, type, name, source_card_id, first_seen_story_time';
const SLICE_COLS = 'id, project_id, story_time, kind, title, summary, episode_id';
// patch 反范式读：JOIN slice 取 story_time（patch 表无 story_time 列，design §4 归一化）。
const PATCH_WITH_TIME_COLS =
  'p.id AS id, p.slice_id AS slice_id, p.project_id AS project_id, p.subject_id AS subject_id, ' +
  'p.path AS path, p.op AS op, p.value AS value, p.axis AS axis, p.source AS source, p.summary AS summary, ' +
  'p.evidence_scene_id AS evidence_scene_id, p.epistemic_meta_json AS epistemic_meta_json, s.story_time AS story_time';
// Story 8.1 checkpoint 窗口读：额外取 p.rowid（水印 patch_rowid_high 计算用；patchRowToRecord 忽略此键）。
const PATCH_WINDOW_COLS = PATCH_WITH_TIME_COLS + ', p.rowid AS _rowid';

// ── LIKE 模式工具（CR-7，8.1 修复批）──
// episode/subject id 约定 [\w-]+ 含 `_`——未转义的 LIKE 模式里 `_` 是单字符通配符：`ep_1:%` 会误匹配
// `epX1:...`。凡把 id 拼进 LIKE 模式的查询（episode LIKE fallback / findWorldRefs needle）须经此转义并
// 配 `ESCAPE '\'` 子句（反斜杠自身一并转义——先替换 `\\` 再 `%`/`_`，顺序保证前缀不重复转义）。
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// ── snake_case row ↔ camelCase Record 映射 ──

type AnyRow = Record<string, unknown>;

function subjectRowToRecord(row: AnyRow): WorldSubject {
  return {
    id: row.id as string,
    type: row.type as string,
    name: (row.name as string | null) ?? undefined,
    sourceCardId: (row.source_card_id as string | null) ?? undefined,
    firstSeenStoryTime: row.first_seen_story_time as number,
  };
}

function sliceRowToRecord(row: AnyRow): WorldSlice {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    storyTime: row.story_time as number,
    kind: (row.kind as string | null) ?? undefined,
    title: row.title as string,
    summary: (row.summary as string | null) ?? undefined,
    // Story 8.1：episode 归属列（调用方未提供 / 存量行 → NULL → undefined；查询侧 legacy LIKE fallback）。
    episodeId: (row.episode_id as string | null) ?? undefined,
  };
}

function patchRowToRecord(row: AnyRow): WorldPatch {
  const rawValue = row.value as string | null;
  let value: unknown;
  if (rawValue != null) {
    try {
      value = JSON.parse(rawValue);
    } catch {
      value = undefined;
    }
  }
  const epistemicMeta = decodeEpistemicMetaJson(row.epistemic_meta_json);
  return {
    id: row.id as string,
    sliceId: row.slice_id as string,
    subjectId: row.subject_id as string,
    path: row.path as string,
    op: row.op as WorldPatchOp,
    value,
    axis: row.axis as WorldPatchAxis,
    source: row.source as WorldPatchSource,
    summary: (row.summary as string | null) ?? undefined,
    evidenceSceneId: (row.evidence_scene_id as string | null) ?? undefined,
    ...(epistemicMeta ? { epistemicMeta } : {}),
    storyTime: row.story_time as number,
  };
}

// ── subject CRUD ──

/**
 * Upsert 一个 subject（composite PK (project_id, id)，跨项目隔离）。首次插入记 firstSeenStoryTime；
 * 已存在则刷新 type/name，source_card_id 取 COALESCE（首次写入的非空卡引用不丢，避 clobber）。
 *
 * CR-E2：type/name 也走 COALESCE（非空不覆盖）——避 slice 写入时传 null name（patch-only slice 无 subject
 * name）clobber 已有真实 name，及 entity stub（linkReferencedSubjects 兜底 type='entity'）覆盖真实 type。
 * 首次写入的非空 type/name 不被后续空值覆盖；caller 想显式改 type/name 时传非空值即可（COALESCE 取 excluded）。
 */
export function upsertWorldSubject(projectId: string, subject: WorldSubject): void {
  const db = getDb();
  db.transaction(() => {
    invalidateSdkNwmProject(db, projectId, Date.now());
    db.prepare(
      `INSERT INTO closure_world_subject (id, project_id, type, name, source_card_id, first_seen_story_time)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, id) DO UPDATE SET
       type = COALESCE(excluded.type, closure_world_subject.type),
       name = COALESCE(excluded.name, closure_world_subject.name),
       source_card_id = COALESCE(excluded.source_card_id, closure_world_subject.source_card_id)`,
    ).run(
      subject.id,
      projectId,
      subject.type,
      subject.name ?? null,
      subject.sourceCardId ?? null,
      subject.firstSeenStoryTime,
    );
  })();
}

/** 查单个 subject（按 composite PK）。未注册返 undefined。 */
export function getWorldSubject(projectId: string, subjectId: string): WorldSubject | undefined {
  const db = getDb();
  const row = db
    .prepare(`SELECT ${SUBJECT_COLS} FROM closure_world_subject WHERE project_id = ? AND id = ?`)
    .get(projectId, subjectId) as AnyRow | undefined;
  return row ? subjectRowToRecord(row) : undefined;
}

/** 列出项目内全部 subject（可选 type 过滤），按 id 稳定排序。 */
export function listWorldSubjects(projectId: string, type?: string): WorldSubject[] {
  const db = getDb();
  if (type) {
    const rows = db
      .prepare(
        `SELECT ${SUBJECT_COLS} FROM closure_world_subject WHERE project_id = ? AND type = ? ORDER BY id`,
      )
      .all(projectId, type) as AnyRow[];
    return rows.map(subjectRowToRecord);
  }
  const rows = db
    .prepare(`SELECT ${SUBJECT_COLS} FROM closure_world_subject WHERE project_id = ? ORDER BY id`)
    .all(projectId) as AnyRow[];
  return rows.map(subjectRowToRecord);
}

// ── dogfood R2 #91：提取器写入面 subject 身份解析（查重复用，防新分身）──
//
// Identity is exact/explicit. Card links are not aliases; names and slug forms
// never authorize merging independent or hidden subjects.

/** 身份解析结果（handler 消费 + 观测）。 */
export interface WorldSubjectIdentityResolution {
  /** 解析后 subjects（id 已收敛 canonical/既有；同 id 登记已 COALESCE 合并）。 */
  subjects: WorldSubject[];
  /** 解析后 patches（subjectId 与 value 内 subject:// ref 已同步改写）。 */
  patches: WorldPatchInput[];
  /** id 改写明细（from → to；空 = 请求已全规范且无变体）。 */
  remaps: Array<{ from: string; to: string }>;
  /** 复用既有主体数（= 挂到既有 subject；其余为新登记）。 */
  reusedCount: number;
}

/** Resolve exact stable IDs and explicit unique sourceCardId links only. */
export function resolveWorldSubjectIdentity(
  projectId: string,
  subjects: WorldSubject[],
  patches: WorldPatchInput[],
): WorldSubjectIdentityResolution {
  const existing = listWorldSubjects(projectId);
  const byId = new Map(existing.map((subject) => [subject.id, subject]));
  const byCard = new Map<string, WorldSubject[]>();
  for (const subject of existing)
    if (subject.sourceCardId) {
      const bucket = byCard.get(subject.sourceCardId) ?? [];
      bucket.push(subject);
      byCard.set(subject.sourceCardId, bucket);
    }
  const remaps = new Map<string, string>(),
    output = new Map<string, WorldSubject>();
  let reusedCount = 0;
  for (const subject of subjects) {
    const linked = subject.sourceCardId ? (byCard.get(subject.sourceCardId) ?? []) : [];
    if (linked.length > 1) throw new Error('world-subject-card-identity-ambiguous');
    const exact = byId.get(subject.id);
    if (exact?.sourceCardId && subject.sourceCardId && exact.sourceCardId !== subject.sourceCardId)
      throw new Error('world-subject-card-identity-conflict');
    if (linked[0] && exact && linked[0].id !== exact.id)
      throw new Error('world-subject-identity-conflict');
    // Opaque identity or an explicit unique card link. Never name/slug/alias matching.
    const id = linked[0]?.id ?? subject.id;
    if (id !== subject.id) remaps.set(subject.id, id);
    const previous = output.get(id) ?? byId.get(id);
    if (previous) reusedCount++;
    const next = {
      ...subject,
      id,
      ...(subject.type === 'entity' && previous ? { type: previous.type } : {}),
      ...(previous?.sourceCardId ? { sourceCardId: previous.sourceCardId } : {}),
      firstSeenStoryTime: Math.min(
        subject.firstSeenStoryTime,
        previous?.firstSeenStoryTime ?? subject.firstSeenStoryTime,
      ),
    };
    output.set(id, next);
    byId.set(id, next);
    if (next.sourceCardId) byCard.set(next.sourceCardId, [next]);
  }
  const mapped = (id: string) => remaps.get(id);
  const normalized = patches.map((patch) => {
    const value =
      patch.value === undefined ? undefined : rewriteSubjectRefsInValue(patch.value, mapped).value;
    return {
      ...patch,
      subjectId: remaps.get(patch.subjectId) ?? patch.subjectId,
      ...(patch.value === undefined ? {} : { value }),
    };
  });
  return {
    subjects: [...output.values()],
    patches: normalized,
    remaps: [...remaps].map(([from, to]) => ({ from, to })),
    reusedCount,
  };
}

// ── slice + patch 写入（事务包裹，crash-consistency）──

/**
 * 写入一个 slice + 其 patches + 涉及的 subjects（单 WAL 事务，mirror closureIndexer 事务模式）。
 * source 由调用方强制传入（write_world_events='derived' / amend_world_state='amendment'）——patches
 * 输入不带 source，本函数注入，防误标。patch id = randomUUID；sliceId = slice.id；storyTime 反范式
 * 自 slice.storyTime；project_id 冗余填（reduce 查询主路径避 JOIN slice）。
 *
 * slice ON CONFLICT(id) DO UPDATE（idempotent 重写同 slice）；同 slice 的旧 patches 先删再插（per-slice
 * idempotency：重提取同 slice.id 时替换其 patches，不重复累积——调用方用稳定 slice.id 启用干净重提取）。
 * episode_id COALESCE（Story 8.1，mirror subject COALESCE CR-E2）：调用方未携带（amendment 锚 slice /
 * 旧 caller）→ 保留既有列不回写 NULL——slice.id 前缀已固定归属，episode 不会真变。
 * subjects 先于 patches upsert（首次提取自动建 subject，firstSeenStoryTime 缺省取 slice.storyTime）。
 */
export function insertWorldSlice(
  projectId: string,
  slice: Omit<WorldSlice, 'projectId'>,
  patches: WorldPatchInput[],
  subjects: WorldSubject[],
  source: WorldPatchSource,
  captureSource = false,
): { before: WorldSourceProjection; after: WorldSourceProjection } | undefined {
  const db = getDb();
  const res = db.transaction(() => {
    const before = captureSource ? readWorldSourceProjection(projectId) : undefined;
    const oldSliceRow = db
      .prepare(
        'SELECT project_id, story_time, episode_id FROM closure_world_slice WHERE id = ? AND project_id = ?',
      )
      .get(slice.id, projectId) as AnyRow | undefined;
    const oldPatchSubjects = (
      db
        .prepare(
          'SELECT DISTINCT subject_id FROM closure_world_patch WHERE slice_id = ? AND project_id = ?',
        )
        .all(slice.id, projectId) as AnyRow[]
    ).map((r) => r.subject_id as string);

    db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, id) DO UPDATE SET
         story_time = excluded.story_time,
         kind = excluded.kind,
         title = excluded.title,
         summary = excluded.summary,
         episode_id = COALESCE(excluded.episode_id, closure_world_slice.episode_id)`,
    ).run(
      slice.id,
      projectId,
      slice.storyTime,
      slice.kind ?? null,
      slice.title,
      slice.summary ?? null,
      slice.episodeId ?? null,
    );

    db.prepare(
      'DELETE FROM closure_world_patch WHERE slice_id = ? AND project_id = ? AND source = ?',
    ).run(slice.id, projectId, source);

    for (const subject of subjects) {
      db.prepare(
        `INSERT INTO closure_world_subject (id, project_id, type, name, source_card_id, first_seen_story_time)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET
           type = COALESCE(excluded.type, closure_world_subject.type),
           name = COALESCE(excluded.name, closure_world_subject.name),
           source_card_id = COALESCE(excluded.source_card_id, closure_world_subject.source_card_id)`,
      ).run(
        subject.id,
        projectId,
        subject.type,
        subject.name ?? null,
        subject.sourceCardId ?? null,
        // 首次出现的故事时间；调用方未提供则取 slice.storyTime（主体登记是稳定登记，subject-lifecycle §6）。
        subject.firstSeenStoryTime ?? slice.storyTime,
      );
    }

    const insertPatch = db.prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id, epistemic_meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const patch of patches) {
      insertPatch.run(
        randomUUID(),
        slice.id,
        projectId,
        patch.subjectId,
        patch.path,
        patch.op,
        patch.value !== undefined ? JSON.stringify(patch.value) : null,
        patch.axis,
        source,
        patch.summary ?? null,
        patch.evidenceSceneId ?? null,
        encodeEpistemicMetaJson(patch.epistemicMeta),
      );
    }

    // Explicit checkpoint/summary invalidation for touched subjects starting at min(old, new) storyTime.
    const touchedSubjects = new Set<string>(oldPatchSubjects);
    for (const patch of patches) touchedSubjects.add(patch.subjectId);
    const invalidFrom =
      oldSliceRow !== undefined
        ? Math.min(oldSliceRow.story_time as number, slice.storyTime)
        : slice.storyTime;
    const affectedEpisodeIds = new Set<string>();
    const oldEpisodeId = (oldSliceRow?.episode_id as string | null | undefined) ?? null;
    if (oldEpisodeId !== null) affectedEpisodeIds.add(oldEpisodeId);
    else if (oldSliceRow !== undefined) {
      const parsed = parseEpisodeIdFromSliceId(slice.id);
      if (parsed !== undefined) affectedEpisodeIds.add(parsed);
    }
    if (slice.episodeId !== undefined) affectedEpisodeIds.add(slice.episodeId);
    else {
      const parsed = parseEpisodeIdFromSliceId(slice.id);
      if (parsed !== undefined) affectedEpisodeIds.add(parsed);
    }

    invalidateWorldDerivedCaches(projectId, touchedSubjects, invalidFrom, affectedEpisodeIds);
    invalidateSdkNwmProject(db, projectId, Date.now());
    return before === undefined
      ? undefined
      : { before, after: readWorldSourceProjection(projectId) };
  })();
  if (patches.some((p) => p.axis === 'cognitive')) scheduleEpistemicVectorSync(projectId);
  return res;
}

function invalidateWorldDerivedCaches(
  projectId: string,
  touchedSubjects: ReadonlySet<string>,
  invalidFrom: number,
  affectedEpisodeIds: ReadonlySet<string>,
): void {
  const db = getDb();
  if (touchedSubjects.size > 0) {
    const placeholders = [...touchedSubjects].map(() => '?').join(',');
    db.prepare(
      `DELETE FROM closure_world_checkpoint
       WHERE project_id = ? AND subject_id IN (${placeholders}) AND at_story_time >= ?`,
    ).run(projectId, ...touchedSubjects, invalidFrom);
  }

  if (affectedEpisodeIds.size === 0) {
    deleteChapterSummaryRetrievalRows(projectId, 'project_id = ?', [projectId]);
    db.prepare('DELETE FROM closure_chapter_summary WHERE project_id = ?').run(projectId);
    return;
  }
  let minIndex: number | null = null;
  let allResolved = true;
  for (const epId of affectedEpisodeIds) {
    const row = db
      .prepare(
        'SELECT episode_index FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, epId) as { episode_index: number | null } | undefined;
    if (row === undefined || row.episode_index === null) {
      allResolved = false;
      break;
    }
    if (minIndex === null || row.episode_index < minIndex) minIndex = row.episode_index;
  }
  if (allResolved && minIndex !== null) {
    // E4A7：检索行先于 summary 行删（从 summary 行反查 episode_id 构 entry_id）。
    deleteChapterSummaryRetrievalRows(projectId, 'project_id = ? AND episode_index >= ?', [
      projectId,
      minIndex,
    ]);
    db.prepare(
      'DELETE FROM closure_chapter_summary WHERE project_id = ? AND episode_index >= ?',
    ).run(projectId, minIndex);
  } else {
    deleteChapterSummaryRetrievalRows(
      projectId,
      'project_id = ? AND story_time_end IS NOT NULL AND story_time_end >= ?',
      [projectId, invalidFrom],
    );
    db.prepare(
      'DELETE FROM closure_chapter_summary WHERE project_id = ? AND story_time_end IS NOT NULL AND story_time_end >= ?',
    ).run(projectId, invalidFrom);
  }
}

// ── task2 source lifecycle（S4/F3，2026-10-21）：整章生成代（whole-chapter generation）──
//
// 旧 per-slice 路径只有 insertWorldSlice：单轴失败被 CR-E3 兜底成空 AxisExtraction 与真零事件不可
// 区分、无整章发布事实（membership 无撤销、重跑吞 amendment、S6 补建无「完整成功代」游标）。本段 =
// envelope 发布路径的 repository 面（handler 侧判定/来源校验见 worldStateHandlers.ts；schema 见
// shared-contracts world-state.ts publishWorldGenerationRequestSchema）。

/** closure_world_generation 行 → record（axisOutcomes/basis/recipe JSON 列容错：坏 JSON → null 字段）。 */
export interface WorldGenerationRecord {
  sourceEvidence?: {
    annotations: SourceBoundAnnotation[];
    patchBindings: NativeWorldPatchBinding[];
  };
  projectId: string;
  episodeId: string;
  generation: number;
  status: 'published' | 'superseded' | 'failed' | 'rejected';
  zeroEvent: boolean;
  axisOutcomes: WorldGenerationAxisOutcomes | null;
  basis: WorldGenerationBasis | null;
  /** Output-only stored extension, kept outside the public extraction basis. */
  rippleImpact?: RippleSourceImpact;
  recipe: WorldGenerationRecipe | null;
  withdrawnSliceCount: number | null;
  amendmentsPreserved: number | null;
  detail: string | null;
  createdAtMs: number;
}

function generationRowToRecord(row: AnyRow): WorldGenerationRecord {
  let axisOutcomes: WorldGenerationAxisOutcomes | null;
  let basis: WorldGenerationBasis | null = null;
  let rippleImpact: RippleSourceImpact | undefined;
  let sourceEvidence: WorldGenerationRecord['sourceEvidence'];
  let recipe: WorldGenerationRecipe | null = null;
  try {
    axisOutcomes = JSON.parse(row.axis_outcomes_json as string);
  } catch {
    axisOutcomes = null; // CR-E6 模式：坏 JSON 不崩，资格层按 null → unverified 处理
  }
  if (typeof row.basis_json === 'string') {
    try {
      const {
        rippleImpact: storedImpact,
        sourceEvidence: storedEvidence,
        ...publicBasis
      } = JSON.parse(row.basis_json);
      const parsedBasis = worldGenerationBasisSchema.safeParse(publicBasis);
      basis = parsedBasis.success ? parsedBasis.data : null;
      const parsedImpact = rippleSourceImpactSchema.safeParse(storedImpact);
      rippleImpact = parsedImpact.success ? parsedImpact.data : undefined;
      if (storedEvidence) sourceEvidence = worldPublicationEvidenceSchema.parse(storedEvidence);
    } catch {
      basis = null;
    }
  }
  if (typeof row.recipe_json === 'string') {
    try {
      recipe = JSON.parse(row.recipe_json);
    } catch {
      recipe = null;
    }
  }
  return {
    projectId: row.project_id as string,
    episodeId: row.episode_id as string,
    generation: row.generation as number,
    status: row.status as WorldGenerationRecord['status'],
    zeroEvent: row.zero_event === 1,
    axisOutcomes,
    basis,
    ...(rippleImpact ? { rippleImpact } : {}),
    ...(sourceEvidence ? { sourceEvidence } : {}),
    recipe,
    withdrawnSliceCount:
      row.withdrawn_slice_count == null ? null : (row.withdrawn_slice_count as number),
    amendmentsPreserved:
      row.amendments_preserved == null ? null : (row.amendments_preserved as number),
    detail: (row.detail as string | null) ?? null,
    createdAtMs: row.created_at_ms as number,
  };
}

/**
 * 发布一整章成功代：单事务内 supersede 旧 published → 撤销不在新 write 集内的旧 derived membership
 * → 逐 write 身份解析 + derived 替换（amendment 保留）→ 缓存失效 → 落 published 生成行。
 *
 * membership 撤销语义（F3「替换该章全部旧派生归属」）：该 episode 的旧 slices（episode_id 列命中 +
 * NULL 列经 parseEpisodeIdFromSliceId 单源解析，不用 LIKE 免转义）不在 keep 集 → 删其 derived
 * patches；剩 amendment patches 的 slice 行保留（审计 + 覆盖层继续生效），全空则删行。成功零事件发布
 * （writes=[]）= 撤销该章全部旧 membership + zero_event 落行。
 *
 * 调用方（worldStateHandlers）已保证：5 轴全 succeeded、basis sourceRefs 已在项目锁内校验 current。
 * 事务中途抛错 → 整体回滚（无半发布状态）。
 */
/**
 * task2 gate-v2（2026-10-22，AUD1）：单 slice 写入许可守卫——publishWorldGeneration Step-0 的
 * episode/重复/归属检查抽为**两路共用**（canonical envelope + legacy per-slice derived 路由），
 * 任何 membership 变更之前调用；抛错 → 调用侧零写入（envelope 路径整事务回滚，legacy 路径
 * insertWorldSlice 之前拒）。语义（与 Step-0 原文一致）：
 *  - 批内重复 slice.id（seenSliceIds 跨批维护，单 slice 调用侧传空集）；
 *  - slice 自带 episodeId 与所属 episode 不符（foreign-episode-slice）；
 *  - slice-id 前缀解析出的 episode 与所属 episode 不符（foreign-episode-slice-id）；
 *  - DB 现存行归属（episode_id 列或前缀解析）他章（foreign-episode-slice-row）——**含所属
 *    episode 无法证明（undefined）而已有归属**的情形：无主 legacy 写不得覆写他章事实。
 *  episode_id NULL 且前缀解析不出（不属于任何 episode）→ 放行（无主 slice 归并，不误伤）。
 */
export function assertWorldSliceAdmissibleForEpisode(
  projectId: string,
  sliceId: string,
  sliceEpisodeId: string | undefined,
  episodeId: string | undefined,
  seenSliceIds: Set<string>,
): void {
  if (seenSliceIds.has(sliceId)) {
    throw new Error(`world-generation-publish/duplicate-slice: ${sliceId}`);
  }
  seenSliceIds.add(sliceId);
  if (sliceEpisodeId !== undefined && episodeId !== undefined && sliceEpisodeId !== episodeId) {
    throw new Error(
      `world-generation-publish/foreign-episode-slice: ${sliceId} declares episode ${sliceEpisodeId}, envelope declares ${episodeId}`,
    );
  }
  const prefixEpisode = parseEpisodeIdFromSliceId(sliceId);
  if (prefixEpisode !== undefined && episodeId !== undefined && prefixEpisode !== episodeId) {
    throw new Error(
      `world-generation-publish/foreign-episode-slice-id: ${sliceId} addresses episode ${prefixEpisode}, envelope declares ${episodeId}`,
    );
  }
  const existingRow = getDb()
    .prepare('SELECT episode_id FROM closure_world_slice WHERE project_id = ? AND id = ?')
    .get(projectId, sliceId) as { episode_id: string | null } | undefined;
  if (existingRow !== undefined) {
    const owner = existingRow.episode_id ?? parseEpisodeIdFromSliceId(sliceId);
    if (owner !== undefined && owner !== episodeId) {
      throw new Error(
        `world-generation-publish/foreign-episode-slice-row: ${sliceId} is owned by episode ${owner}, envelope declares ${episodeId}`,
      );
    }
  }
}

export interface NativeWorldPatchBinding {
  sliceId: string;
  patchIndex: number;
  patchId: string;
  inputSha256: string;
  publishedSha256: string;
}

export function publishWorldGeneration(
  projectId: string,
  episodeId: string,
  writes: readonly WorldGenerationWrite[],
  axisOutcomes: WorldGenerationAxisOutcomes,
  opts: {
    basis?: WorldGenerationBasis;
    recipe?: WorldGenerationRecipe;
    /** native 章源 mutation receipt 输入（mirror insertWorldSlice captureSource）。 */
    captureSource?: boolean;
    capturePatchPositions?: readonly Omit<NativeWorldPatchBinding, 'patchId' | 'publishedSha256'>[];
    sourceAnnotations?: readonly SourceBoundAnnotation[];
  } = {},
): WorldGenerationRecord & {
  transition?: { before: WorldSourceProjection; after: WorldSourceProjection };
  patchBindings?: readonly NativeWorldPatchBinding[];
} {
  const db = getDb();
  const published = db.transaction(() => {
    const patchBindings: NativeWorldPatchBinding[] = [];
    const before = opts.captureSource === true ? readWorldSourceProjection(projectId) : undefined;
    const previousPublication =
      before === undefined ? undefined : latestPublishedWorldGeneration(projectId, episodeId);
    const nextGeneration =
      ((
        db
          .prepare(
            'SELECT MAX(generation) AS g FROM closure_world_generation WHERE project_id = ? AND episode_id = ?',
          )
          .get(projectId, episodeId) as { g: number | null }
      ).g ?? 0) + 1;

    const seenSliceIds = new Set<string>();
    for (const write of writes) {
      // gate-v2 AUD1：守卫抽为 assertWorldSliceAdmissibleForEpisode（envelope + legacy derived 两路共用）。
      assertWorldSliceAdmissibleForEpisode(
        projectId,
        write.slice.id,
        write.slice.episodeId,
        episodeId,
        seenSliceIds,
      );
    }

    // ── 1. 撤销旧 membership：收集该 episode 旧 slices + 其 derived patches 的 subjects（失效输入，
    //    必须在任何 DELETE 之前读）。 NULL episode_id 行经 parseEpisodeIdFromSliceId 单源解析（免 LIKE
    //    转义；解析不出 = 不属于任何 episode，不误撤）。 ──
    const episodeSliceRows = db
      .prepare(
        'SELECT id, story_time, episode_id FROM closure_world_slice WHERE project_id = ? AND (episode_id = ? OR episode_id IS NULL)',
      )
      .all(projectId, episodeId) as AnyRow[];
    const oldSliceRows = episodeSliceRows.filter(
      (r) => r.episode_id === episodeId || parseEpisodeIdFromSliceId(r.id as string) === episodeId,
    );
    const keepSliceIds = new Set(writes.map((w) => w.slice.id));
    const withdrawnIds: string[] = [];
    const touchedSubjects = new Set<string>();
    let invalidFrom: number | null = null;
    const considerStoryTime = (t: number): void => {
      if (invalidFrom === null || t < invalidFrom) invalidFrom = t;
    };
    const affectedEpisodeIds = new Set<string>([episodeId]);
    // task2（2026-10-22 channel fix，blind3）：保留（keep 集内）slice 若在新写入中移动 story_time，
    // 其被保留的 amendment patches 随之改挂到新时间位——只出现在 amendment 里的 subject 的 checkpoint
    // 是按旧时间折叠的，必须失效。此处先在 DELETE 之前收集每个 kept slice 的 amendment subjects
    // 与旧 story_time（must-read-before-mutation 同 derived 收集）。
    const amendmentSubjectsByKeptSlice = new Map<
      string,
      { subjects: string[]; oldStoryTime: number }
    >();
    for (const row of oldSliceRows) {
      considerStoryTime(row.story_time as number);
      if ((row.episode_id as string | null) !== null)
        affectedEpisodeIds.add(row.episode_id as string);
      const derivedSubjects = (
        db
          .prepare(
            "SELECT DISTINCT subject_id FROM closure_world_patch WHERE project_id = ? AND slice_id = ? AND source = 'derived'",
          )
          .all(projectId, row.id) as AnyRow[]
      ).map((r) => r.subject_id as string);
      for (const s of derivedSubjects) touchedSubjects.add(s);
      if (keepSliceIds.has(row.id as string)) {
        const amendmentSubjects = (
          db
            .prepare(
              "SELECT DISTINCT subject_id FROM closure_world_patch WHERE project_id = ? AND slice_id = ? AND source = 'amendment'",
            )
            .all(projectId, row.id) as AnyRow[]
        ).map((r) => r.subject_id as string);
        amendmentSubjectsByKeptSlice.set(row.id as string, {
          subjects: amendmentSubjects,
          oldStoryTime: row.story_time as number,
        });
      } else {
        withdrawnIds.push(row.id as string);
      }
    }
    // 撤退行：删 derived patches（amendment 保留）；剩零 patch 的 slice 行删除（membership 语义 =
    // 该章派生事实完全撤出）。amendment 行保留计数进生成行（preserved-unrebased 审计事实）。
    let amendmentsPreserved = 0;
    for (const sliceId of withdrawnIds) {
      db.prepare(
        "DELETE FROM closure_world_patch WHERE project_id = ? AND slice_id = ? AND source = 'derived'",
      ).run(projectId, sliceId);
      const remaining = db
        .prepare(
          'SELECT COUNT(*) AS n FROM closure_world_patch WHERE project_id = ? AND slice_id = ?',
        )
        .get(projectId, sliceId) as { n: number };
      amendmentsPreserved += remaining.n;
      if (remaining.n === 0) {
        db.prepare('DELETE FROM closure_world_slice WHERE project_id = ? AND id = ?').run(
          projectId,
          sliceId,
        );
      }
    }

    // ── 2. 逐 write 身份解析 + derived 替换（mirror insertWorldSlice 路径语义：resolve → upsert slice
    //    → 删本 slice 旧 derived → subjects upsert → patches insert；amendment 保留）。
    //    task2（2026-10-22 channel fix，blind3）：kept slice 的 story_time 移动时，其保留 amendment
    //    patches 的折叠位置随之改变——amendment-only subject 必须进失效集（checkpoint 按旧时间折叠
    //    已失真）。invalidFrom 已由步骤 1/2 双侧 considerStoryTime 覆盖 min(旧,新) 边界。未移动时间
    //    的 amendment 行为不变（patches 不删不插不变化，无需失效）。 ──
    for (const write of writes) {
      considerStoryTime(write.slice.storyTime);
      const keptAmendments = amendmentSubjectsByKeptSlice.get(write.slice.id);
      if (
        keptAmendments !== undefined &&
        keptAmendments.oldStoryTime !== write.slice.storyTime &&
        keptAmendments.subjects.length > 0
      ) {
        for (const s of keptAmendments.subjects) touchedSubjects.add(s);
      }
      if (write.slice.episodeId !== undefined && write.slice.episodeId !== null) {
        affectedEpisodeIds.add(write.slice.episodeId);
      }
      const identity = resolveWorldSubjectIdentity(projectId, write.subjects, write.patches);
      for (const s of identity.subjects) {
        touchedSubjects.add(s.id);
      }
      for (const p of identity.patches) touchedSubjects.add(p.subjectId);

      db.prepare(
        `INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET
           story_time = excluded.story_time,
           kind = excluded.kind,
           title = excluded.title,
           summary = excluded.summary,
           episode_id = COALESCE(excluded.episode_id, closure_world_slice.episode_id)`,
      ).run(
        write.slice.id,
        projectId,
        write.slice.storyTime,
        write.slice.kind ?? null,
        write.slice.title,
        write.slice.summary ?? null,
        write.slice.episodeId ?? null,
      );
      db.prepare(
        "DELETE FROM closure_world_patch WHERE slice_id = ? AND project_id = ? AND source = 'derived'",
      ).run(write.slice.id, projectId);
      for (const subject of identity.subjects) {
        db.prepare(
          `INSERT INTO closure_world_subject (id, project_id, type, name, source_card_id, first_seen_story_time)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, id) DO UPDATE SET
             type = COALESCE(excluded.type, closure_world_subject.type),
             name = COALESCE(excluded.name, closure_world_subject.name),
             source_card_id = COALESCE(excluded.source_card_id, closure_world_subject.source_card_id)`,
        ).run(
          subject.id,
          projectId,
          subject.type,
          subject.name ?? null,
          subject.sourceCardId ?? null,
          subject.firstSeenStoryTime ?? write.slice.storyTime,
        );
      }
      const insertPatch = db.prepare(
        `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id, epistemic_meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const [patchIndex, patch] of identity.patches.entries()) {
        const patchId = randomUUID();
        insertPatch.run(
          patchId,
          write.slice.id,
          projectId,
          patch.subjectId,
          patch.path,
          patch.op,
          patch.value !== undefined ? JSON.stringify(patch.value) : null,
          patch.axis,
          'derived',
          patch.summary ?? null,
          patch.evidenceSceneId ?? null,
          encodeEpistemicMetaJson(patch.epistemicMeta),
        );
        const position = opts.capturePatchPositions?.find(
          (item) => item.sliceId === write.slice.id && item.patchIndex === patchIndex,
        );
        if (position)
          patchBindings.push({
            ...position,
            patchId,
            publishedSha256: canonicalJsonHash(
              JSON.parse(JSON.stringify(worldPatchInputSchema.parse(patch))),
            ),
          });
      }
    }

    // ── 3. 缓存失效（checkpoint + summary 级联，共用单源）。全空集（无旧 slice 无新 write）跳过。 ──
    if (touchedSubjects.size > 0 && invalidFrom !== null) {
      invalidateWorldDerivedCaches(projectId, touchedSubjects, invalidFrom, affectedEpisodeIds);
    }

    // ── 4. 生成行：旧 published 翻 superseded，本代落 published。 ──
    const after = before === undefined ? undefined : readWorldSourceProjection(projectId);
    const rippleImpact =
      before && after
        ? captureWorldRippleImpact(
            projectId,
            episodeId,
            nextGeneration,
            previousPublication,
            opts.basis?.sourceRefs,
            before,
            after,
          )
        : undefined;
    // Incoming basis remains the strict extraction input. Only this actual transaction can add the output extension.
    const publicBasis =
      opts.basis === undefined
        ? null
        : {
            ...(opts.basis.draftSha256 === undefined
              ? {}
              : { draftSha256: opts.basis.draftSha256 }),
            ...(opts.basis.sourceRefs === undefined ? {} : { sourceRefs: opts.basis.sourceRefs }),
          };
    const sourceEvidence = opts.sourceAnnotations?.length
      ? { annotations: sourceBoundAnnotationsSchema.parse(opts.sourceAnnotations), patchBindings }
      : undefined;
    const storedBasis =
      publicBasis === null
        ? null
        : {
            ...publicBasis,
            ...(rippleImpact ? { rippleImpact } : {}),
            ...(sourceEvidence ? { sourceEvidence } : {}),
          };
    db.prepare(
      "UPDATE closure_world_generation SET status = 'superseded' WHERE project_id = ? AND episode_id = ? AND status = 'published'",
    ).run(projectId, episodeId);
    const createdAtMs = Date.now();
    db.prepare(
      `INSERT INTO closure_world_generation
         (project_id, episode_id, generation, status, zero_event, axis_outcomes_json, basis_json, recipe_json,
          withdrawn_slice_count, amendments_preserved, detail, created_at_ms)
       VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      projectId,
      episodeId,
      nextGeneration,
      writes.length === 0 ? 1 : 0,
      JSON.stringify(axisOutcomes),
      storedBasis === null ? null : JSON.stringify(storedBasis),
      opts.recipe !== undefined ? JSON.stringify(opts.recipe) : null,
      withdrawnIds.length,
      amendmentsPreserved,
      createdAtMs,
    );
    // Zero-event publications also replace a generation witness.
    invalidateSdkNwmProject(db, projectId, createdAtMs);
    const record: WorldGenerationRecord = {
      projectId,
      episodeId,
      generation: nextGeneration,
      status: 'published',
      zeroEvent: writes.length === 0,
      axisOutcomes,
      basis: publicBasis,
      ...(sourceEvidence ? { sourceEvidence } : {}),
      ...(rippleImpact ? { rippleImpact } : {}),
      recipe: opts.recipe ?? null,
      withdrawnSliceCount: withdrawnIds.length,
      amendmentsPreserved,
      detail: null,
      createdAtMs,
    };
    const result =
      before === undefined ? record : { ...record, transition: { before, after: after! } };
    return patchBindings.length ? { ...result, patchBindings } : result;
  })();
  if (writes.some((w) => w.patches.some((p) => p.axis === 'cognitive'))) {
    scheduleEpistemicVectorSync(projectId);
  }
  return published;
}

/**
 * 落一次非发布生成尝试（failed/rejected）：不动 membership、不 supersede 既有 published（先前成功代
 * 仍是该章当前派生事实——其自身新鲜度由资格层按 basis 判，失败尝试不改变它）。durable 轴结局事实供
 * S6 缺口补建（已完成章不重复调用）与诊断呈现。
 */
export function recordWorldGenerationAttempt(
  projectId: string,
  episodeId: string,
  axisOutcomes: WorldGenerationAxisOutcomes,
  status: 'failed' | 'rejected',
  opts: { basis?: WorldGenerationBasis; recipe?: WorldGenerationRecipe; detail?: string } = {},
): WorldGenerationRecord {
  const db = getDb();
  const nextGeneration =
    ((
      db
        .prepare(
          'SELECT MAX(generation) AS g FROM closure_world_generation WHERE project_id = ? AND episode_id = ?',
        )
        .get(projectId, episodeId) as { g: number | null }
    ).g ?? 0) + 1;
  const createdAtMs = Date.now();
  db.prepare(
    `INSERT INTO closure_world_generation
       (project_id, episode_id, generation, status, zero_event, axis_outcomes_json, basis_json, recipe_json,
        withdrawn_slice_count, amendments_preserved, detail, created_at_ms)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(
    projectId,
    episodeId,
    nextGeneration,
    status,
    JSON.stringify(axisOutcomes),
    opts.basis !== undefined ? JSON.stringify(opts.basis) : null,
    opts.recipe !== undefined ? JSON.stringify(opts.recipe) : null,
    opts.detail ?? null,
    createdAtMs,
  );
  return {
    projectId,
    episodeId,
    generation: nextGeneration,
    status,
    zeroEvent: false,
    axisOutcomes,
    basis: opts.basis ?? null,
    recipe: opts.recipe ?? null,
    withdrawnSliceCount: null,
    amendmentsPreserved: null,
    detail: opts.detail ?? null,
    createdAtMs,
  } satisfies WorldGenerationRecord;
}

/** 最新 published 生成代（该章当前派生事实的权威行；无成功代返 undefined）。 */
export function latestPublishedWorldGeneration(
  projectId: string,
  episodeId: string,
): WorldGenerationRecord | undefined {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT * FROM closure_world_generation WHERE project_id = ? AND episode_id = ? AND status = 'published' ORDER BY generation DESC LIMIT 1",
    )
    .get(projectId, episodeId) as AnyRow | undefined;
  return row === undefined ? undefined : generationRowToRecord(row);
}

/**
 * 最新生成行（任意 status：published / failed / rejected）。资格层（sourceObserver qualifyDerived）
 * 与 S6 缺口判断用：最新 failed/rejected 行不改变既有 published membership，但标志最新尝试未成功——
 * 「该章当前派生事实」仍取 latestPublishedWorldGeneration，本函数只暴露最新尝试的存在与结局。
 */
export function latestWorldGeneration(
  projectId: string,
  episodeId: string,
): WorldGenerationRecord | undefined {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT * FROM closure_world_generation WHERE project_id = ? AND episode_id = ? ORDER BY generation DESC LIMIT 1',
    )
    .get(projectId, episodeId) as AnyRow | undefined;
  return row === undefined ? undefined : generationRowToRecord(row);
}

export interface WorldSourceProjection {
  readonly subjects: readonly WorldSubject[];
  readonly slices: readonly WorldSlice[];
  readonly patches: readonly WorldPatch[];
}

export const WORLD_SOURCE_ROW_LIMIT = 200_000;
export const WORLD_SOURCE_BYTE_LIMIT = 16 * 1024 * 1024;

/** Exact source content, including replacement/deletion and patch tie order. */
export function readWorldSourceProjection(projectId: string): WorldSourceProjection {
  const db = getDb();
  return db.transaction(() => {
    const count = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM closure_world_subject WHERE project_id = ?) +
              (SELECT COUNT(*) FROM closure_world_slice WHERE project_id = ?) +
              (SELECT COUNT(*) FROM closure_world_patch WHERE project_id = ?) AS total`,
      )
      .get(projectId, projectId, projectId) as { total: number };
    if (count.total > WORLD_SOURCE_ROW_LIMIT)
      throw new Error('native-chapter-source-world-window-exhausted');
    const textColumns = [
      ['closure_world_subject', ['id', 'type', 'name', 'source_card_id']],
      ['closure_world_slice', ['id', 'kind', 'title', 'summary', 'episode_id']],
      [
        'closure_world_patch',
        [
          'id',
          'slice_id',
          'subject_id',
          'path',
          'op',
          'value',
          'axis',
          'source',
          'summary',
          'evidence_scene_id',
          'epistemic_meta_json',
        ],
      ],
    ] as const;
    const byteQuery = textColumns
      .map(
        ([table, columns]) =>
          `(SELECT COALESCE(SUM(${columns.map((column) => `COALESCE(LENGTH(CAST(${column} AS BLOB)), 0)`).join(' + ')}), 0) FROM ${table} WHERE project_id = ?)`,
      )
      .join(' + ');
    const textBytes = db
      .prepare(`SELECT ${byteQuery} AS total`)
      .get(projectId, projectId, projectId) as { total: number };
    if (textBytes.total > WORLD_SOURCE_BYTE_LIMIT)
      throw new Error('native-chapter-source-world-byte-window-exhausted');
    const subjects = (
      db
        .prepare(
          `SELECT ${SUBJECT_COLS} FROM closure_world_subject WHERE project_id = ? ORDER BY id`,
        )
        .all(projectId) as AnyRow[]
    ).map(subjectRowToRecord);
    const slices = (
      db
        .prepare(`SELECT ${SLICE_COLS} FROM closure_world_slice WHERE project_id = ? ORDER BY id`)
        .all(projectId) as AnyRow[]
    ).map(sliceRowToRecord);
    const patches = (
      db
        .prepare(
          `SELECT ${PATCH_WITH_TIME_COLS} FROM closure_world_patch p
       JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
       WHERE p.project_id = ? ORDER BY p.rowid`,
        )
        .all(projectId) as AnyRow[]
    ).map(patchRowToRecord);
    // An orphan patch cannot be hidden by the JOIN and accepted as empty source.
    if (subjects.length + slices.length + patches.length !== count.total) {
      throw new Error('native-chapter-source-world-projection-damaged');
    }
    const projection = { subjects, slices, patches };
    if (Buffer.byteLength(JSON.stringify(projection), 'utf8') > WORLD_SOURCE_BYTE_LIMIT) {
      throw new Error('native-chapter-source-world-byte-window-exhausted');
    }
    return projection;
  })();
}

export function readWithWorldSourceProjection<T>(
  projectId: string,
  read: () => T,
): { result: T; source: WorldSourceProjection } {
  return getDb().transaction(() => ({
    result: read(),
    source: readWorldSourceProjection(projectId),
  }))();
}

// ── patch 读取（reduce 查询用）──

/**
 * 列出项目内 patches（JOIN slice 取 story_time），可选 subjectId 过滤、可选 at 截断（story_time <= at）。
 * 按 story_time 升序、同 story_time 时 derived 先于 amendment（CR-4：CASE 显式定序，与 reduceSubject
 * SOURCE_ORDER 一致——reduce 内再稳定排序一次，幂等）。返 WorldPatch[]（含 storyTime 反范式字段）。
 *
 * `axis` 可传单轴或多轴（Story 8.3 S5 / 6.4 E4）：多轴走 `IN`（一次扫描）——presence 投影需
 * cognitive+physical 双轴同取（buildPresenceSignal 两轴都消费），单轴调用面（6.4 D4 起）零变化。
 */
export function listWorldPatches(
  projectId: string,
  subjectId?: string,
  at?: number,
  axis?: string | readonly string[],
): WorldPatch[] {
  const db = getDb();
  const conditions = ['p.project_id = ?'];
  const params: unknown[] = [projectId];
  if (subjectId) {
    conditions.push('p.subject_id = ?');
    params.push(subjectId);
  }
  if (axis !== undefined) {
    // Story 6.4 D4（6.1 DW）：axis filter——cognitive 轴查询不扫全轴（规模耐受，memory 6.1 DW 延 6.4）。
    if (typeof axis === 'string') {
      if (axis.length > 0) {
        conditions.push('p.axis = ?');
        params.push(axis);
      }
    } else if (axis.length > 0) {
      // 空数组 = 无过滤（与 undefined 同义；空 IN 是 SQL 语法错误）。
      conditions.push(`p.axis IN (${axis.map(() => '?').join(',')})`);
      params.push(...axis);
    }
  }
  if (at !== undefined) {
    conditions.push('s.story_time <= ?');
    params.push(at);
  }
  const sql =
    `SELECT ${PATCH_WITH_TIME_COLS} FROM closure_world_patch p ` +
    'JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id ' +
    `WHERE ${conditions.join(' AND ')} ` +
    // CR-4：同 storyTime 时 derived 先于 amendment（与 reduceSubject SOURCE_ORDER 一致——derived(0) 先于
    // amendment(1)，amendment 是覆盖层应用于 derived 之上）。p.source ASC 字母序误使 amendment<'derived' 反序，
    // 用 CASE 显式定序。reduce 内再稳定排序一次（storyTime + source），幂等。
    "ORDER BY s.story_time ASC, CASE WHEN p.source = 'derived' THEN 0 ELSE 1 END, p.rowid ASC";
  const rows = db.prepare(sql).all(...params) as AnyRow[];
  return rows.map(patchRowToRecord);
}

/**
 * 列出项目内 slices，可选过滤：subjectIds（slices 其 patches 触及任一这些 subject）/ type（slices 触及
 * 该 type subject）/ at（story_time <= at）/ episodeId（Story 8.1：episode 归属过滤——episode_id 列命中
 * OR 存量行 NULL 时 slice_id LIKE '<episodeId>:%' legacy fallback，design §4）。withPatches=true 时每
 * slice 附 patches[]（同 listWorldPatches 映射）。按 story_time 升序。Mirror NeuroBook world.slice.list 收窄契约。
 */
export function listWorldSlices(
  projectId: string,
  opts: {
    subjectIds?: string[];
    type?: string;
    withPatches?: boolean;
    at?: number;
    /** BMad CR #1+#200：storyTime **精确**匹配（面板 L2 slice-detail 按时点收窄——只拉该时点 slices+patches）。`at` 是 `<=` 累计截断，二者语义不同可并用。 */
    storyTime?: number;
    axis?: string;
    episodeId?: string;
  } = {},
): Array<WorldSlice & { patches?: WorldPatch[] }> {
  const db = getDb();
  const conditions = ['s.project_id = ?'];
  const params: unknown[] = [projectId];
  if (opts.at !== undefined) {
    conditions.push('s.story_time <= ?');
    params.push(opts.at);
  }
  if (opts.storyTime !== undefined) {
    conditions.push('s.story_time = ?');
    params.push(opts.storyTime);
  }
  if (opts.episodeId) {
    // Story 8.1：episode_id 列优先（新写入显式落列）；存量行 NULL → slice_id LIKE '<episodeId>:%' 解析
    // fallback（slice.id = `${episodeId}:${storyTime}`，冒号定界防前缀误匹配 ep-1 vs ep-12）。CR-7：
    // episodeId 含 `_` 时模式须转义（`ep_1:%` 的 `_` 是单字符通配符会误匹配 `epX1:...`）——escapeLike +
    // ESCAPE '\' 子句。
    conditions.push("(s.episode_id = ? OR (s.episode_id IS NULL AND s.id LIKE ? ESCAPE '\\'))");
    params.push(opts.episodeId, `${escapeLike(opts.episodeId)}:%`);
  }
  if (opts.subjectIds && opts.subjectIds.length > 0) {
    const placeholders = opts.subjectIds.map(() => '?').join(',');
    conditions.push(
      `s.id IN (SELECT DISTINCT slice_id FROM closure_world_patch WHERE project_id = ? AND subject_id IN (${placeholders}))`,
    );
    params.push(projectId, ...opts.subjectIds);
  }
  if (opts.type) {
    conditions.push(
      `s.id IN (SELECT DISTINCT p.slice_id FROM closure_world_patch p ` +
        'JOIN closure_world_subject sub ON sub.id = p.subject_id AND sub.project_id = p.project_id ' +
        'WHERE p.project_id = ? AND sub.type = ?)',
    );
    params.push(projectId, opts.type);
  }
  // 外层 FROM 仅 closure_world_slice s（subjectIds/type 过滤是标量子查询 IN，不引入歧义）——非限定列名
  // 直取 SLICE_COLS 常量（防 SELECT 列漂移，mirror SUBJECT_COLS 用法；Step 2 曾内联致常量悬空 lint warning）。
  const sliceSql =
    `SELECT ${SLICE_COLS} FROM closure_world_slice s WHERE ${conditions.join(' AND ')} ` +
    'ORDER BY s.story_time ASC, s.id ASC';
  const sliceRows = db.prepare(sliceSql).all(...params) as AnyRow[];
  const slices = sliceRows.map((row) => ({
    ...sliceRowToRecord(row),
    patches: undefined,
  })) as Array<WorldSlice & { patches?: WorldPatch[] }>;

  if (opts.withPatches && slices.length > 0) {
    const sliceIds = slices.map((s) => s.id);
    const placeholders = sliceIds.map(() => '?').join(',');
    const patchConditions = ['p.project_id = ?', `p.slice_id IN (${placeholders})`];
    const patchParams: unknown[] = [projectId, ...sliceIds];
    if (opts.axis) {
      // Story 6.4 D4（6.1 DW）：axis filter——withPatches 时只取该轴 patches（规模耐受）。
      patchConditions.push('p.axis = ?');
      patchParams.push(opts.axis);
    }
    const patchRows = db
      .prepare(
        `SELECT ${PATCH_WITH_TIME_COLS} FROM closure_world_patch p ` +
          'JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id ' +
          `WHERE ${patchConditions.join(' AND ')} ` +
          // CR-4：同 storyTime 时 derived 先于 amendment（mirror listWorldPatches 排序 + reduceSubject SOURCE_ORDER）。
          "ORDER BY s.story_time ASC, CASE WHEN p.source = 'derived' THEN 0 ELSE 1 END, p.rowid ASC",
      )
      .all(...patchParams) as AnyRow[];
    const patchesBySlice = new Map<string, WorldPatch[]>();
    for (const row of patchRows) {
      const patch = patchRowToRecord(row);
      const list = patchesBySlice.get(patch.sliceId) ?? [];
      list.push(patch);
      patchesBySlice.set(patch.sliceId, list);
    }
    for (const slice of slices) {
      slice.patches = patchesBySlice.get(slice.id) ?? [];
    }
  }
  return slices;
}

/**
 * slice.id → episode id 硬化前缀解析（CR-13，8.1 修复批）：要求**最后一个 `:` 的后缀为纯数字**
 * （storyTime 整数契约）才归属，否则返 undefined（列保持 NULL / 调用方跳过——显式 episode_id 列归属
 * 优先）。挡结构性噪声：无 ':' / episode 段为空 / 后缀非数字（'dz'、'a:b:c'、'foo:bar'）。
 *
 * ⚠️ 'am-fix:200' 这类形态上合法的 id 仍会解析出 'am-fix'——前缀是否**真实 episode**（vs 修补标签等
 * 幻影前缀）不是字符串形态可判的，过滤归 rebuildChapterSummaries 的 episode_outlines 存在性 gate
 * （worldStateMaterialize.ts）。本函数只做「形态上可信的归属」。
 *
 * 最后一个 ':'（非首个）：`${episodeId}:${storyTime}` 契约里 storyTime 是数字后缀；episodeId 本身
 * 约定无 ':'（[\w-]+），但硬化解析按结构判（末段数字）而非假设调用方守约。
 */
export function parseEpisodeIdFromSliceId(sliceId: string): string | undefined {
  const sep = sliceId.lastIndexOf(':');
  if (sep <= 0) return undefined; // 无 ':' 或 episode 段为空
  const suffix = sliceId.slice(sep + 1);
  if (!/^-?\d+$/.test(suffix)) return undefined; // 后缀须为整数（storyTime 契约；容负序数）
  return sliceId.slice(0, sep);
}

/**
 * 存量 slice 行的 episode_id 懒补（Story 8.1 design §4「一次性 backfill UPDATE 在 materialize handler
 * 首跑时懒补」）：对 episode_id IS NULL 且 id 含 ':' 的行，以硬化前缀解析（parseEpisodeIdFromSliceId
 * 单源——与查询侧 worldSliceEpisodeId / insertWorldSlice 失效归类同一分类器，防 SQL/JS 两套解析漂移）
 * 回填列。幂等（只触 NULL 行）；解析不过的行不动（列保持 NULL，显式归属优先，CR-13）。
 *
 * CR-12（8.1 修复批）：入口 EXISTS 守卫——无 NULL 行直接跳过（每章物化都调本函数，旧实现每次白跑
 * 全表 UPDATE 扫描；常态〔首跑补齐后〕零 UPDATE 开销）。
 *
 * @returns 回填行数（0 = 无需补——首跑后常态）。
 */
export function backfillWorldSliceEpisodeIds(projectId: string): number {
  const db = getDb();
  const pending = db
    .prepare(
      'SELECT EXISTS(SELECT 1 FROM closure_world_slice WHERE project_id = ? AND episode_id IS NULL) AS has',
    )
    .get(projectId) as { has: number } | undefined;
  if (pending?.has !== 1) return 0;

  const rows = db
    .prepare(
      "SELECT id FROM closure_world_slice WHERE project_id = ? AND episode_id IS NULL AND instr(id, ':') > 1",
    )
    .all(projectId) as Array<{ id: string }>;
  const updates = rows.flatMap((r) => {
    const episodeId = parseEpisodeIdFromSliceId(r.id);
    return episodeId !== undefined ? [{ id: r.id, episodeId }] : [];
  });
  if (updates.length === 0) return 0;
  const stmt = db.prepare(
    'UPDATE closure_world_slice SET episode_id = ? WHERE id = ? AND project_id = ?',
  );
  db.transaction(() => {
    for (const u of updates) stmt.run(u.episodeId, u.id, projectId);
  })();
  return updates.length;
}

// ── reduce（调 shared-contracts 纯函数 + attrs 投影）──

/**
 * reduce 一个 subject 在给定虚构时刻的状态。读 patches（JOIN slice 取 storyTime）→ 调 shared-contracts
 * `reduceSubject` 纯函数 → 可选 attrs 投影（只留顶层属性 + issues 跟随收窄，NeuroBook §8）。
 * 返 { state, issues }。at 缺省取最新（全叠加）。
 */
export function reduceWorldSubject(
  projectId: string,
  subjectId: string,
  at?: number,
  options?: { attrs?: string[]; kindResolver?: WorldKindResolver },
): { state: ReducedState; issues: WorldIssue[] } {
  const patches = listWorldPatches(projectId, subjectId, at);
  const result = reduceSubject(patches, subjectId, at, {
    kindResolver: options?.kindResolver,
  });

  if (options?.attrs && options.attrs.length > 0) {
    const attrSet = new Set(options.attrs);
    const projected: ReducedState = {};
    for (const key of Object.keys(result.state)) {
      if (attrSet.has(key)) projected[key] = result.state[key];
    }
    // issues 跟随投影收窄：只留 path 顶层段在 attrs 内的（查 hp 不带回 location 的 dangling 噪音）。
    const narrowedIssues = result.issues.filter((issue) => {
      const firstSeg = issue.path.replace(/^\//, '').split('/')[0];
      return firstSeg !== '' && attrSet.has(firstSeg);
    });
    return { state: projected, issues: narrowedIssues };
  }
  return result;
}

// ── ref 反查 ──

export type WorldRefHit = {
  /** 引用方 subject id（谁的属性指向目标）。 */
  subjectId: string;
  /** 引用发生的 JSON Pointer path（如 /equipment/weapon）。 */
  path: string;
  sliceId: string;
  storyTime: number;
  /** 引用值本身（通常 `subject://<id>` 字符串，但调用方可见完整结构）。 */
  value: unknown;
};

/**
 * 反查所有指向 `subjectId` 的引用（NeuroBook §5：关系只存一边，反查找谁引用我）。LIKE 预筛
 * `subject://<id>` + JSON.parse 精确匹配（避前缀误匹配，如 subject://erina vs subject://erina2）。
 * 返 WorldRefHit[]（引用方 subjectId/path/sliceId/storyTime/value）。跨轴全 source（derived + amendment）。
 */
export function findWorldRefs(projectId: string, subjectId: string): WorldRefHit[] {
  const db = getDb();
  // LIKE 预筛：value 文本含 subject://<id>。id 是 [\w-]+（无引号/反斜杠）；CR-7：`_` 须转义（未转义的
  // needle 会以单字符通配误预筛 `subject://epX1` 这类值——精确匹配虽兜底排除，预筛过宽既是 perf 损
  // 也违背构造即正确），配 ESCAPE '\' 子句。JSON.parse 精确匹配（避前缀误匹配，如 subject://erina vs
  // subject://erina2）。
  const needle = `%${escapeLike(`subject://${subjectId}`)}%`;
  const rows = db
    .prepare(
      `SELECT ${PATCH_WITH_TIME_COLS} FROM closure_world_patch p ` +
        'JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id ' +
        "WHERE p.project_id = ? AND p.value LIKE ? ESCAPE '\\'",
    )
    .all(projectId, needle) as AnyRow[];
  const targetRef = `subject://${subjectId}`;
  const hits: WorldRefHit[] = [];
  for (const row of rows) {
    const rawValue = row.value as string | null;
    if (rawValue == null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawValue);
    } catch {
      continue;
    }
    if (containsSubjectRef(parsed, targetRef)) {
      hits.push({
        // row 键是 snake_case（PATCH_WITH_TIME_COLS `p.subject_id AS subject_id`）——8.1 fixture 漂移修
        // 暴露的 6.6 拼写 bug：原 `row.subjectId` 恒 undefined，find_world_refs 输出的引用方 id 一直丢失。
        subjectId: row.subject_id as string,
        path: row.path as string,
        sliceId: row.slice_id as string,
        storyTime: row.story_time as number,
        value: parsed,
      });
    }
  }
  return hits;
}

/** 递归检测 value 内是否含目标 ref 串（string 直接比；array/object 递归扫元素/值）。 */
function containsSubjectRef(value: unknown, targetRef: string): boolean {
  if (typeof value === 'string') return value === targetRef;
  if (Array.isArray(value)) return value.some((el) => containsSubjectRef(el, targetRef));
  if (value && typeof value === 'object') {
    return Object.values(value).some((v) => containsSubjectRef(v, targetRef));
  }
  return false;
}

// ── 重跑提取清理 ──

/**
 * 删 chapter_summary 检索行（closure_entry + entry_vec），范围为「即将被级联删除的
 * closure_chapter_summary 行」（`summaryWhere` 与后随的 summary DELETE 同条件）。
 *
 * E4A7（CR 2026-08-20）：级联失效三档 / resetWorldState 删 closure_chapter_summary 行时，对应
 * 检索行（source_kind='chapter_summary'）若不同步清，链中止（pause/reject）后的旧 synopsis 会跨
 * 会话被 query_story 搜到。**必须在 summary 行删除之前调用**（episode_id 反查自 summary 行）。
 * entry_id = `${projectId}:${episodeId}#summary`——构串 mirror chapterSummaryIndexer.
 * chapterSummaryEntryId（⚠️ 两处同步纪律；本模块不 import indexer——反向 import 成环，indexer
 * 依赖本模块的 listChapterSummaries，故删除 SQL 内联于此）。entry_vec 点删按 entry_id 等值（vec0
 * DELETE 支持面），gated 扩展可用（扩展缺失时 entry_vec 表不存在）。
 */
function deleteChapterSummaryRetrievalRows(
  projectId: string,
  summaryWhere: string,
  summaryParams: unknown[],
): void {
  const db = getDb();
  const rows = db
    .prepare(`SELECT episode_id FROM closure_chapter_summary WHERE ${summaryWhere}`)
    .all(...summaryParams) as Array<{ episode_id: string }>;
  if (rows.length === 0) return;
  const delEntry = db.prepare(
    "DELETE FROM closure_entry WHERE project_id=? AND source_kind='chapter_summary' AND entry_id=?",
  );

  for (const { episode_id } of rows) {
    // source_kind guard：病理态下同 entry_id 被非 chapter_summary 行占据时不误删（mirror F9）。
    delEntry.run(projectId, `${projectId}:${episode_id}#summary`);
  }
}

/**
 * 删项目的全部 patches（derived + amendment）+ cascade slices，**保留 subject 身份**（subject-lifecycle
 * §6 稳定登记——删切面不删 subject，同 id 后续继续写入复用原 type/name）。design §2 重跑流：重提取前
 * resetWorldState → write_world_events 重建 derived（amendment 随 reset 清零，修补临时性依附当时派生快照）。
 * 事务包裹（patch + slice 一致删除）。
 */
export function resetWorldState(projectId: string): void {
  const db = getDb();
  db.transaction(() => {
    invalidateSdkNwmProject(db, projectId, Date.now());
    // 显式删 patches（按冗余 project_id，belt-and-suspenders——即便 slice cascade 链断也不留 orphan）。
    db.prepare('DELETE FROM closure_world_patch WHERE project_id = ?').run(projectId);
    // 删 slices（patch 已清空，cascade 无操作，但保留以清 slice 行本身）。
    db.prepare('DELETE FROM closure_world_slice WHERE project_id = ?').run(projectId);
    // subject 身份保留（不删 closure_world_subject）。
    //
    // ── Story 8.1：二级派生缓存同步清零（design §2「失效」）──
    // patches/slices 全删后，checkpoint（fold 结果）与 chapter_summary（章末摘要）全部失去依据——
    // 留着即 stale。重跑提取后由物化路径（lazy checkpoint / backfill summary 重建 pass）重建。
    db.prepare('DELETE FROM closure_world_checkpoint WHERE project_id = ?').run(projectId);
    // E4A7：summary 检索行先于 summary 行删（mirror 上方级联三档同点位——reset 清库后旧 synopsis
    // 检索行跨会话存活同样违 DERIVED 契约）。
    deleteChapterSummaryRetrievalRows(projectId, 'project_id = ?', [projectId]);
    db.prepare('DELETE FROM closure_chapter_summary WHERE project_id = ?').run(projectId);
    // ── Story 8.2：弧摘要级联清理（mirror 8.1 summary 级联点位，design §4）──
    // 正文重写（reset = 全量重提取）则弧审读的正文失真 → 摘要/findings 全失依据，保守清弧摘要行
    // （DERIVED 可重跑大审重建）。beats 本体住 project.yaml arc_registry——归用户/写手管理，不自动清。
    db.prepare('DELETE FROM closure_arc_summary WHERE project_id = ?').run(projectId);
    // ── Story 8.7：mention 账级联清理（mirror 8.1 summary / 8.2 弧摘要同点位）──
    // patches/slices 全删 → 在场升格/状态对拍两通道依据清零（申报通道本就章级，重提取后下次写章重收）
    // → 留着即 stale。保守清全账（DERIVED：record_episode_mentions 保守重扫 / 下次写章重收重建）。
    db.prepare('DELETE FROM closure_mention WHERE project_id = ?').run(projectId);
    // S9：信号行同点位级联清（信号对照系 = 申报 × 旧正文，重提取后全部失效）。
    db.prepare('DELETE FROM closure_mention_signals WHERE project_id = ?').run(projectId);
    // ── task2 S4：整章生成代账同步清零（membership 已全撤，published 行失去事实依据——reset 后由
    // 重跑发布重建；mirror patches/slices 同点位显式删）。 ──
    db.prepare('DELETE FROM closure_world_generation WHERE project_id = ?').run(projectId);
  })();
}

// ── Story 8.1：checkpoint 缓存 + ChapterStateSummary（design §3.1/§3.2/§4，百万字长程有界化）──
//
// checkpoint = per-subject 折叠态缓存（reduce 从最近 checkpoint 起算免全量重放，conclusions §3.1）。等价性
// （design §3.2）：reduce 是纯折叠——applyPatches(ckpt.state, (ckpt.at, at] 窗) ≡ 全量 fold（排序键不变：
// storyTime 升序 + derived 先 amendment + rowid 稳定序；checkpoint at 点是 storyTime 边界——窗 (at, at']
// 与 checkpoint fold [−∞, at] 不重不漏）。seeded reduce 原语 = shared-contracts `applyPatches`（Step 1 已落，
// 内部深拷 seed/state，db JSON.parse 出的 state 直接传无污染风险）。
//
// 有效性双保险（design §7）：
// 1. 显式失效（主保险）：insertWorldSlice / resetWorldState 事务内 DELETE（上方已接）——覆盖删除路径
//   （重写 slice 产零 patch / 清 amendment），删除不留 rowid 痕迹，水印判不了。
// 2. 水印 belt：getLatestWorldCheckpoint 校验「不存在 patch: rowid > patchRowidHigh 且 story_time <=
//   ckpt.at_story_time」——覆盖显式失效漏网的路径（手动改库等）。校验失败 → 弃该 checkpoint（试更早的），
//   全部失败 → miss 全 fold。正确性优先，性能次之。

/** checkpoint 写入输入（insertWorldCheckpoints 用；projectId 由函数参数注入）。 */
export interface WorldCheckpointInsert {
  subjectId: string;
  /** 截断点（某章末 storyTime）。 */
  atStoryTime: number;
  /** 该点折叠态（含 amendment 叠加）。 */
  state: ReducedState;
  /** reduce 至该点累计 issue 数（checkpoint 不存 issue 明细——issueCount 合并语义见 reduceWorldSubjectCheckpointed）。 */
  issueCount: number;
  /** 水印：已折叠的最大 patch rowid。 */
  patchRowidHigh: number;
  /** 观测：折叠的 patch 数。 */
  patchCountFolded: number;
}

/** checkpoint row → SubjectCheckpoint（state JSON 列容错：坏 JSON / 非 object 返 null = 该行不可用）。 */
function checkpointRowToRecord(row: AnyRow): SubjectCheckpoint | null {
  let state: unknown;
  try {
    state = JSON.parse(row.state as string);
  } catch {
    return null; // CR-E6 模式：坏 JSON 不崩，弃该 checkpoint（DERIVED 可重建）
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  return {
    projectId: row.project_id as string,
    subjectId: row.subject_id as string,
    atStoryTime: row.at_story_time as number,
    state: state as ReducedState,
    issueCount: row.issue_count as number,
    patchRowidHigh: row.patch_rowid_high as number,
    patchCountFolded: row.patch_count_folded as number,
  };
}

/**
 * 取 subject 在 at 截断点前（at_story_time <= at；at undefined = 任意）**最新且有效**的 checkpoint。
 *
 * 有效性（双 belt，design §3.1）：
 * 1. rowid 回卷 belt（CR-11，8.1 修复批）：候选的 patchRowidHigh > 该 subject **现存全部** patches 的
 *    MAX(rowid) → 证伪——checkpoint 声称折叠过的行已不存在（SQLite 删最高 rowid 行后新插入会复用更低
 *    rowid；手动清库 / 直接 DELETE 后重插即此形态，此时 state 是虚历史）。覆盖纯删除路径（水印「rowid >
 *    high 的新行」检查对删除无感知）。
 * 2. 水印 belt：对每个候选（at_story_time 降序）校验「不存在 patch: rowid > patchRowidHigh 且
 *    story_time <= 候选自身 at_story_time 且 subject 匹配」——checkpoint 声称是「fold 至 at_story_time
 *    的完整结果」，其后出现（rowid 更大）却落在该点之前的 patch 即证伪。注意校验上限是候选**自身的**
 *    at_story_time 而非查询 at：查询窗 (ckpt.at, at] 内的新 patch 本就该经窗叠加，不是证伪信号。
 * 候选无效则试更早的（checkpoint 行数 = O(总 patches / 25)，迭代有界）；state JSON 坏 → 同样弃。
 *
 * @returns 最新有效 SubjectCheckpoint；无候选 / 全部无效 → undefined（caller 走 miss 全 fold）。
 */
export function getLatestWorldCheckpoint(
  projectId: string,
  subjectId: string,
  at?: number,
): SubjectCheckpoint | undefined {
  const db = getDb();
  const conditions = ['project_id = ?', 'subject_id = ?'];
  const params: unknown[] = [projectId, subjectId];
  if (at !== undefined) {
    conditions.push('at_story_time <= ?');
    params.push(at);
  }
  const rows = db
    .prepare(
      `SELECT project_id, subject_id, at_story_time, state, issue_count, patch_rowid_high, patch_count_folded
       FROM closure_world_checkpoint
       WHERE ${conditions.join(' AND ')}
       ORDER BY at_story_time DESC`,
    )
    .all(...params) as AnyRow[];

  // CR-11 回卷 belt 输入（循环外一次算——subject 全集 MAX 不随候选变）。无 patch → 0（任何
  // patchRowidHigh > 0 的候选即证伪：其折叠过的行已全部不存在）。
  const maxRowidRow = db
    .prepare(
      'SELECT MAX(rowid) AS max FROM closure_world_patch WHERE project_id = ? AND subject_id = ?',
    )
    .get(projectId, subjectId) as { max: number | null } | undefined;
  const subjectMaxRowid = maxRowidRow?.max ?? 0;

  for (const row of rows) {
    const ckpt = checkpointRowToRecord(row);
    if (ckpt === null) continue;
    // 回卷 belt：声称折叠过的 rowid 已不存在（高于现存最大 rowid）→ 证伪，试更早候选。
    if (ckpt.patchRowidHigh > subjectMaxRowid) continue;
    // 水印 belt：该 checkpoint fold 完成后又有 rowid 更大的 patch 落在它声称的截断点内 → 证伪。
    const violating = db
      .prepare(
        `SELECT 1 FROM closure_world_patch p
         JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
         WHERE p.project_id = ? AND p.subject_id = ? AND p.rowid > ? AND s.story_time <= ?
         LIMIT 1`,
      )
      .get(projectId, subjectId, ckpt.patchRowidHigh, ckpt.atStoryTime);
    if (violating === undefined) return ckpt;
  }
  return undefined;
}

/**
 * 写入一批 checkpoint（单 WAL 事务；composite PK (project_id, subject_id, at_story_time) upsert——同点
 * 重写 last-wins，幂等）。行级字段见 WorldCheckpointInsert。空数组 no-op。
 */
export function insertWorldCheckpoints(projectId: string, rows: WorldCheckpointInsert[]): void {
  if (rows.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO closure_world_checkpoint
       (project_id, subject_id, at_story_time, state, issue_count, patch_rowid_high, patch_count_folded)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, subject_id, at_story_time) DO UPDATE SET
       state = excluded.state,
       issue_count = excluded.issue_count,
       patch_rowid_high = excluded.patch_rowid_high,
       patch_count_folded = excluded.patch_count_folded`,
  );
  db.transaction(() => {
    for (const r of rows) {
      stmt.run(
        projectId,
        r.subjectId,
        r.atStoryTime,
        JSON.stringify(r.state),
        r.issueCount,
        r.patchRowidHigh,
        r.patchCountFolded,
      );
    }
  })();
}

/**
 * checkpoint 窗口 patch 读取（私有）：单 subject，storyTime ∈ (afterExclusive, at]（边界皆可缺省），
 * 同 listWorldPatches 排序（CR-4 CASE：story_time 升序 + derived 先 amendment + rowid 稳定序）。
 * 额外返回窗内最大 patch rowid（miss 路径建 checkpoint 的水印）与最大 storyTime（miss 且 at undefined
 * 时的 checkpoint 截断点）；窗空时两者无意义（caller 已保证非空才用）。
 */
function listWorldPatchWindow(
  projectId: string,
  subjectId: string,
  afterExclusive: number | undefined,
  at: number | undefined,
): { patches: WorldPatch[]; maxRowid: number; maxStoryTime: number } {
  const db = getDb();
  const conditions = ['p.project_id = ?', 'p.subject_id = ?'];
  const params: unknown[] = [projectId, subjectId];
  if (afterExclusive !== undefined) {
    conditions.push('s.story_time > ?');
    params.push(afterExclusive);
  }
  if (at !== undefined) {
    conditions.push('s.story_time <= ?');
    params.push(at);
  }
  const rows = db
    .prepare(
      `SELECT ${PATCH_WINDOW_COLS} FROM closure_world_patch p ` +
        'JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id ' +
        `WHERE ${conditions.join(' AND ')} ` +
        // CR-4：mirror listWorldPatches 排序（reduce 内 applyPatches 会再稳定排序一次，幂等）。
        "ORDER BY s.story_time ASC, CASE WHEN p.source = 'derived' THEN 0 ELSE 1 END, p.rowid ASC",
    )
    .all(...params) as AnyRow[];
  let maxRowid = 0;
  let maxStoryTime = Number.NEGATIVE_INFINITY;
  const patches: WorldPatch[] = [];
  for (const row of rows) {
    const rowid = (row._rowid as number) ?? 0;
    if (rowid > maxRowid) maxRowid = rowid;
    const storyTime = row.story_time as number;
    if (storyTime > maxStoryTime) maxStoryTime = storyTime;
    patches.push(patchRowToRecord(row));
  }
  return { patches, maxRowid, maxStoryTime };
}

/** reduceWorldSubjectCheckpointed 返回（含观测字段——Step 7 合成压测的成本曲线断言数据源）。 */
export interface CheckpointedReduceResult {
  /** at 截断点折叠态（≡ 全量 fold，design §3.2 等价性）。 */
  state: ReducedState;
  /**
   * checkpoint 之后窗内产生的 issue **明细**（miss 全 fold 时 = 全部明细）。seed 前的明细 checkpoint 只存
   * 计数（SubjectCheckpoint.issueCount 注释），全明细不可复原——语义上与 reduceWorldSubject.issues 的差别
   * 是本函数契约的一部分。
   */
  issues: WorldIssue[];
  /** 全史累计 issue 数（hit = ckpt.issueCount + 窗 issues.length ≡ 全量 fold issues.length；miss = issues.length）。 */
  issueCount: number;
  /** 本次实际 fold 的 patch 数（观测：checkpoint 命中时 = 窗口数，与总史规模解耦；miss = 全史数）。 */
  patchesFolded: number;
  /** 是否命中 checkpoint（观测）。 */
  checkpointHit: boolean;
  /**
   * 命中 checkpoint 的截断点（CR-10，8.1 修复批；仅 checkpointHit=true 时存在）。
   * checkpoint **推进**侧（materialize 机会式）的 patchCountFolded 须自**命中点**累计——命中后重查
   * latest 取基数会在「latest ≠ 命中点」时双计窗内数。
   */
  hitAtStoryTime?: number;
  /** 命中 checkpoint 的累计折叠数（推进侧基数，语义同上；仅 checkpointHit=true 时存在）。 */
  hitPatchCountFolded?: number;
}

/** checkpointed reduce 选项。 */
export interface CheckpointedReduceOptions {
  /** 可选 kind 解析器（透传 applyPatches，同 reduceSubject）。 */
  kindResolver?: WorldKindResolver;
  /**
   * miss 全 fold 后是否顺手写 checkpoint（lazy 初始化，design §3.1 Q2 定案：首次无 checkpoint = 全 fold
   * 一次并建首个，无需专门 backfill pass）。默认 true。**写路径只剩 materialize 机会式一处**（lazy 首建 +
   * 阈值推进）——读工具（buildWorldSnapshotCheckpointed，CR-6）固定 false：readonly/suggest 档下「读」
   * 不写库（checkpoint 写是 mode 语义的一部分，非纯 perf 优化）。
   */
  writeCheckpoint?: boolean;
}

/**
 * checkpoint-seeded reduce 一个 subject 在给定虚构时刻的状态（Story 8.1 消费主路径）。
 *
 * - 命中（getLatestWorldCheckpoint 有效返回）：applyPatches(ckpt.state, (ckpt.at, at] 窗) —— fold 量 =
 *   单 subject 增量窗（design §0 有界化），issueCount = ckpt.issueCount + 窗 issues.length。
 * - miss（无 checkpoint / 水印证伪全弃）：applyPatches({}, 全史窗) 全 fold，并按 writeCheckpoint 顺手在
 *   at（undefined 时取 patch 最大 storyTime；无 patch 不建——空 subject 建 checkpoint 无意义）写 checkpoint。
 *
 * 输出等价（design §3.2，AC 等价性测试锚）：state 与全量 fold deep-equal；issueCount ≡ fold issues.length。
 * kindResolver 一致时与 reduceWorldSubject(patches, subjectId, at) 语义相同（后者保留：全量路径 + 测试基准）。
 */
export function reduceWorldSubjectCheckpointed(
  projectId: string,
  subjectId: string,
  at?: number,
  options?: CheckpointedReduceOptions,
): CheckpointedReduceResult {
  const ckpt = getLatestWorldCheckpoint(projectId, subjectId, at);

  if (ckpt !== undefined) {
    const window = listWorldPatchWindow(projectId, subjectId, ckpt.atStoryTime, at);
    const result = applyPatches(ckpt.state, window.patches, {
      kindResolver: options?.kindResolver,
    });
    return {
      state: result.state,
      issues: result.issues,
      issueCount: ckpt.issueCount + result.issues.length,
      patchesFolded: window.patches.length,
      checkpointHit: true,
      // CR-10：暴露命中点信息——推进侧 patchCountFolded 自命中点累计（防 latest 重查双计）。
      hitAtStoryTime: ckpt.atStoryTime,
      hitPatchCountFolded: ckpt.patchCountFolded,
    };
  }

  // miss：全 fold（窗 = story_time <= at 全集）。
  const all = listWorldPatchWindow(projectId, subjectId, undefined, at);
  const result = applyPatches({}, all.patches, { kindResolver: options?.kindResolver });

  if (options?.writeCheckpoint !== false && all.patches.length > 0) {
    // at undefined → 取 patch 最大 storyTime 作截断点（fold 覆盖的就是到该点为止的全部）。
    const ckptAt = at ?? all.maxStoryTime;
    insertWorldCheckpoints(projectId, [
      {
        subjectId,
        atStoryTime: ckptAt,
        state: result.state,
        issueCount: result.issues.length,
        patchRowidHigh: all.maxRowid,
        patchCountFolded: all.patches.length,
      },
    ]);
  }

  return {
    state: result.state,
    issues: result.issues,
    issueCount: result.issues.length,
    patchesFolded: all.patches.length,
    checkpointHit: false,
  };
}

/**
 * 构造章节级 world-state snapshot（checkpoint-backed；design §3.2）。与 shared-contracts 纯函数
 * buildWorldStateSnapshot 输出语义等价（AC deep-equal 测试锚），差异只在取数路径：
 * - subject 收集改 SQL：`first_seen_story_time <= at ORDER BY first_seen_story_time, id LIMIT subjectCap`
 *   （与纯函数 first-patch first-seen 序语义一致——subject 登记时 firstSeenStoryTime 即首个 patch 的
 *   storyTime，merge 节点赋值；design §3.2 sanctioned）。
 * - 每 subject 走 reduceWorldSubjectCheckpointed（checkpoint-seeded，fold 量有界；**read-only**——
 *   writeCheckpoint:false，读工具不写库，CR-6）。
 * - drop-empty + attrs 投影经 assembleWorldSnapshot 单源（Step 1 抽出，防两处漂移）。
 */
export function buildWorldSnapshotCheckpointed(
  projectId: string,
  at: number | undefined,
  options?: BuildWorldStateSnapshotOptions,
): WorldStateSnapshot {
  const db = getDb();
  const subjectCap = options?.subjectCap ?? 12;
  const conditions = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (at !== undefined) {
    conditions.push('first_seen_story_time <= ?');
    params.push(at);
  }
  const rows = db
    .prepare(
      `SELECT id FROM closure_world_subject
       WHERE ${conditions.join(' AND ')}
       ORDER BY first_seen_story_time ASC, id ASC
       LIMIT ?`,
    )
    .all(...params, subjectCap) as AnyRow[];

  const entries: WorldSubjectReduceEntry[] = [];
  for (const row of rows) {
    const subjectId = row.id as string;
    const reduced = reduceWorldSubjectCheckpointed(projectId, subjectId, at, {
      kindResolver: options?.kindResolver,
      // CR-6（8.1 修复批）：读工具纯读——build_world_snapshot 是 read 工具（readonly/suggest 档可用），
      // 不写库；checkpoint 只由 materialize 机会式路径建（lazy 首建 + 阈值推进，物化 interleave 覆盖）。
      writeCheckpoint: false,
    });
    entries.push({ subjectId, state: reduced.state, issueCount: reduced.issueCount });
  }
  return { at, subjects: assembleWorldSnapshot(entries, options?.attrs) };
}

// ── Story 8.1：closure_chapter_summary 读写（per-episode 六字段摘要，design §4）──

/** upsert 入参（projectId 由函数参数注入；summary 为结构化对象，落表 JSON.stringify）。 */
export interface ChapterSummaryUpsertInput {
  episodeId: string;
  /** 冗余快照（排序/下一章解析）；源 episode_outlines 缺 index 则 null（查询侧 graceful，design §4）。 */
  episodeIndex: number | null;
  /** 本章 slices storyTime 窗终点；本章无已提取 events 则 null。 */
  storyTimeEnd: number | null;
  summary: ChapterStateSummary;
  tokenEstimate: number;
  truncated: boolean;
  /** 观测（summary 覆盖的水印；**不用于有效性**——checkpoint 有效性归显式失效 + 水印，design §4）。 */
  patchRowidHigh: number;
  /**
   * task2 S5（2026-10-21）：本次物化的依赖闭包（发布时锚定的 project-document + world-projection
   * refs；task2 2026-10-22 channel fix auditor1 再追加实际消费 episode 的 world-generation refs）。
   * undefined = 闭包不可证（身份闸失败 / 世界投影超窗 / 消费 episode 无 published 代）——
   * basis_json 落 NULL，行如实成未证明代（qualifyDerived → unverified 'dependency-unverified'），
   * 不伪造闭包。
   */
  basis?: { sourceRefs: SourceRef[] };
}

/** 读出 record（upsert 入参全字段 + db updated_at）。 */
export interface ChapterSummaryRecord extends ChapterSummaryUpsertInput {
  updatedAt: string;
}

/**
 * upsert 一章的 ChapterStateSummary（composite PK (project_id, episode_id)，last-wins——同 episode 重物化
 * 覆盖不累积，幂等；7.4 redo 每轮重物化 = 终轮摘要即终态，design §2）。
 *
 * task2 S5（2026-10-21）生成账：generation 由 **summary + basis 内容比较**驱动——同内容幂等重物化
 * 保持同代（`${generation}:materialized` 修订稳定，下游资格不虚 stale）；内容或闭包变更才 bump
 * （legacy 行首代 = 1）。materialized_at_ms 为观测水印（非身份）。
 */
export function upsertChapterSummary(projectId: string, row: ChapterSummaryUpsertInput): void {
  const db = getDb();
  db.transaction(() => {
    const summaryJson = JSON.stringify(row.summary);
    const basisJson =
      row.basis !== undefined ? JSON.stringify({ sourceRefs: row.basis.sourceRefs }) : null;
    const existing = db
      .prepare(
        'SELECT summary, basis_json, generation FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, row.episodeId) as
      | { summary: string; basis_json: string | null; generation: number | null }
      | undefined;
    const contentChanged =
      existing === undefined ||
      existing.summary !== summaryJson ||
      (existing.basis_json ?? null) !== basisJson;
    // CR-37（S5 review）：unchanged 分支的 legacy 行（generation NULL）升为代 1——否则同内容
    // 重物化永远保持 NULL（与 doc「legacy 行首代 = 1」矛盾）；升代后若 basis 仍 NULL = 如实
    // 「未证明代」（live 不可证路径同语义），资格仍 unverified，不伪造。
    const generation = contentChanged
      ? (existing?.generation ?? 0) + 1
      : (existing?.generation ?? 1);
    if (contentChanged) invalidateSdkNwmProject(db, projectId, Date.now());
    db.prepare(
      `INSERT INTO closure_chapter_summary
       (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high,
        generation, basis_json, materialized_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, episode_id) DO UPDATE SET
       episode_index = excluded.episode_index,
       story_time_end = excluded.story_time_end,
       summary = excluded.summary,
       token_estimate = excluded.token_estimate,
       truncated = excluded.truncated,
       patch_rowid_high = excluded.patch_rowid_high,
       generation = excluded.generation,
       basis_json = excluded.basis_json,
       materialized_at_ms = excluded.materialized_at_ms,
       updated_at = datetime('now')`,
    ).run(
      projectId,
      row.episodeId,
      row.episodeIndex,
      row.storyTimeEnd,
      summaryJson,
      row.tokenEstimate,
      row.truncated ? 1 : 0,
      row.patchRowidHigh,
      generation,
      basisJson,
      Date.now(),
    );
  })();
}

// Basis constants and readChapterSummaryGeneration are re-exported from ./worldStateBasisConstants.

/**
 * 列出章节摘要，三选一收窄（mirror slice.list 收窄哲学；单次调用 episode 数 cap 50 在 handler 层强制，
 * repository 忠实执行入参范围）。排序：episode_index 升序（NULL 行排最后）→ episode_id 升序（确定性）。
 *
 * - episodeIds：精确 id 集（IN）；range 过滤对 NULL index 行天然不命中（SQL NULL 比较语义）——episodeIds
 *   路径仍可取到（无 index 的历史章按 id 查）。
 * - fromIndex/toIndex：episode_index 闭区间范围。
 *
 * summary JSON 列容错（CR-E6 模式）：坏 JSON / 非 object 行**跳过不崩整 list**（summary 是 DERIVED 可
 * drop 重建的缓存，单行损坏只丢该行，mirror patchRowToRecord 哲学）。
 */
export function listChapterSummaries(
  projectId: string,
  filter: { episodeIds?: string[]; fromIndex?: number; toIndex?: number } = {},
): ChapterSummaryRecord[] {
  const db = getDb();
  const conditions = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (filter.episodeIds && filter.episodeIds.length > 0) {
    conditions.push(`episode_id IN (${filter.episodeIds.map(() => '?').join(',')})`);
    params.push(...filter.episodeIds);
  }
  if (filter.fromIndex !== undefined) {
    conditions.push('episode_index >= ?');
    params.push(filter.fromIndex);
  }
  if (filter.toIndex !== undefined) {
    conditions.push('episode_index <= ?');
    params.push(filter.toIndex);
  }
  const rows = db
    .prepare(
      `SELECT episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high, updated_at
       FROM closure_chapter_summary
       WHERE ${conditions.join(' AND ')}
       ORDER BY (episode_index IS NULL), episode_index ASC, episode_id ASC`,
    )
    .all(...params) as AnyRow[];

  const records: ChapterSummaryRecord[] = [];
  for (const row of rows) {
    let summary: unknown;
    try {
      summary = JSON.parse(row.summary as string);
    } catch {
      continue; // 坏 JSON：丢该行保其余（DERIVED 可重建）
    }
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) continue;
    records.push({
      episodeId: row.episode_id as string,
      episodeIndex: (row.episode_index as number | null) ?? null,
      storyTimeEnd: (row.story_time_end as number | null) ?? null,
      summary: summary as ChapterStateSummary,
      tokenEstimate: row.token_estimate as number,
      truncated: (row.truncated as number) === 1,
      patchRowidHigh: row.patch_rowid_high as number,
      updatedAt: row.updated_at as string,
    });
  }
  return records;
}

// ── Story 8.3 S5：gap_stats 取数下推的轻量投影查询（8.7 CR-014）──
//
// gap_stats 视图（catalogHandlers）旧取数 = listWorldPatches 全量（含 value JSON 明细）+ listChapterSummaries
// 全量（含 synopsis 等六字段 JSON 全文）→ JS 喂 buildAppearanceGapStats 纯函数。纯函数对两源的**实际消费面**：
// patches 只读 {subjectId, storyTime, sliceId} 且只取 per-subject 最大 storyTime 行（lastEpisodeId 派生）；
// 章摘要只读窗三元组 + episodeIndex。本组查询按消费面最小投影，输出同形状轻量行喂纯函数（签名不动）。
// 等价性与行数量级断言见 test/gapStatsFetchParity.test.ts（Electron 真跑对拍）。

/**
 * per-subject 最后状态变化聚合投影：每 subject 一行 = storyTime 最大的那条 patch 的
 * `{subjectId, storyTime, sliceId}`（AppearancePatchFact 形状——buildAppearanceGapStats patches 臂输入）。
 *
 * **行选取与 JS 全量分组逐位等价**（对拍锚）：纯函数按 listWorldPatches 行序（story_time ASC、derived 先
 * amendment、rowid ASC）迭代，`prev.storyTime >= p.storyTime` 跳过——即 max storyTime 并列时取**迭代序首位**
 * （source 序 + rowid 序）。SQL 侧 ROW_NUMBER 同序镜像：`story_time DESC` 取 max，并列按
 * `derived 先 amendment（CASE）、rowid ASC`——与 JS 首位胜出同解。story_time 列 NOT NULL（schema），无 NULL 歧义。
 *
 * 行数 = subject 数（vs listWorldPatches 的 patch 全量行——CR-014 的数量级下降点）。
 */
export function listLastPatchFacts(projectId: string, subjectId?: string): AppearancePatchFact[] {
  const db = getDb();
  const conditions = ['p.project_id = ?'];
  const params: unknown[] = [projectId];
  if (subjectId !== undefined) {
    conditions.push('p.subject_id = ?');
    params.push(subjectId);
  }
  const rows = db
    .prepare(
      `SELECT subject_id, story_time, slice_id FROM (
         SELECT p.subject_id AS subject_id,
                s.story_time AS story_time,
                p.slice_id AS slice_id,
                ROW_NUMBER() OVER (
                  PARTITION BY p.subject_id
                  ORDER BY s.story_time DESC, CASE WHEN p.source = 'derived' THEN 0 ELSE 1 END, p.rowid ASC
                ) AS rn
         FROM closure_world_patch p
         JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
         WHERE ${conditions.join(' AND ')}
       ) WHERE rn = 1
       ORDER BY subject_id ASC`,
    )
    .all(...params) as AnyRow[];
  return rows.map((row) => ({
    subjectId: row.subject_id as string,
    storyTime: row.story_time as number,
    sliceId: row.slice_id as string,
  }));
}

// ── 世界状态面板读面聚合（dogfood R2 #92 · BMad CR #1+#200/#13）──

export interface WorldSubjectActivityStats {
  subjectId: string;
  patchCount: number;
  firstStoryTime: number;
  lastStoryTime: number;
  axes: string[];
}

export function listWorldSubjectActivityStats(projectId: string): WorldSubjectActivityStats[] {
  const rows = getDb()
    .prepare(
      `SELECT p.subject_id AS subject_id, COUNT(*) AS patch_count, MIN(s.story_time) AS first_story_time,
              MAX(s.story_time) AS last_story_time, GROUP_CONCAT(DISTINCT p.axis) AS axes
       FROM closure_world_patch p JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
       WHERE p.project_id = ? GROUP BY p.subject_id ORDER BY p.subject_id ASC`,
    )
    .all(projectId) as AnyRow[];
  return rows.map((row) => ({
    subjectId: row.subject_id as string,
    patchCount: row.patch_count as number,
    firstStoryTime: row.first_story_time as number,
    lastStoryTime: row.last_story_time as number,
    axes: ((row.axes as string | null) ?? '').split(',').filter((a) => a.length > 0),
  }));
}

export interface WorldAnchorStats {
  t: number;
  subjectCount: number;
  patchCount: number;
  axisCounts: Record<WorldPatchAxis, number>;
}

export function listWorldAnchorStats(projectId: string): WorldAnchorStats[] {
  const rows = getDb()
    .prepare(
      `SELECT s.story_time AS t, COUNT(DISTINCT p.subject_id) AS subject_count, COUNT(*) AS patch_count,
              SUM(CASE WHEN p.axis = 'physical' THEN 1 ELSE 0 END) AS physical_count,
              SUM(CASE WHEN p.axis = 'cognitive' THEN 1 ELSE 0 END) AS cognitive_count,
              SUM(CASE WHEN p.axis = 'emotional' THEN 1 ELSE 0 END) AS emotional_count,
              SUM(CASE WHEN p.axis = 'relational' THEN 1 ELSE 0 END) AS relational_count,
              SUM(CASE WHEN p.axis = 'factional' THEN 1 ELSE 0 END) AS factional_count
       FROM closure_world_patch p JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
       WHERE p.project_id = ? GROUP BY s.story_time ORDER BY s.story_time ASC`,
    )
    .all(projectId) as AnyRow[];
  return rows.map((row) => ({
    t: row.t as number,
    subjectCount: row.subject_count as number,
    patchCount: row.patch_count as number,
    axisCounts: {
      physical: row.physical_count as number,
      cognitive: row.cognitive_count as number,
      emotional: row.emotional_count as number,
      relational: row.relational_count as number,
      factional: row.factional_count as number,
    },
  }));
}

export interface EpisodeStoryTimeWindowRow extends EpisodeStoryTimeWindow {
  episodeIndex: number | null;
}

export function listEpisodeStoryTimeWindows(projectId: string): EpisodeStoryTimeWindowRow[] {
  const rows = getDb()
    .prepare(
      `WITH valid AS (
         SELECT episode_id, episode_index, story_time_end, summary,
                CASE WHEN json_valid(summary) = 1 THEN json_type(summary) ELSE 'x-invalid' END AS root_type
         FROM closure_chapter_summary WHERE project_id = ?
       )
       SELECT episode_id, episode_index, story_time_end,
              CASE WHEN json_type(summary, '$.storyTimeStart') IN ('integer', 'real')
                   THEN json_extract(summary, '$.storyTimeStart') ELSE NULL END AS story_time_start
       FROM valid WHERE root_type = 'object'
       ORDER BY (episode_index IS NULL), episode_index ASC, episode_id ASC`,
    )
    .all(projectId) as AnyRow[];
  return rows.map((row) => ({
    episodeId: row.episode_id as string,
    episodeIndex: (row.episode_index as number | null) ?? null,
    storyTimeStart: (row.story_time_start as number | null) ?? null,
    storyTimeEnd: (row.story_time_end as number | null) ?? null,
  }));
}

export function getWorldPatchRowidHigh(projectId: string, subjectId?: string, at?: number): number {
  const conditions = ['p.project_id = ?'];
  const params: unknown[] = [projectId];
  if (subjectId) {
    conditions.push('p.subject_id = ?');
    params.push(subjectId);
  }
  if (at !== undefined) {
    conditions.push('s.story_time <= ?');
    params.push(at);
  }
  const row = getDb()
    .prepare(
      `SELECT MAX(p.rowid) AS high FROM closure_world_patch p ` +
        `JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id WHERE ${conditions.join(' AND ')}`,
    )
    .get(...params) as { high: number | null } | undefined;
  return row?.high ?? 0;
}

export function upsertChapterSummaryWithCheckpoints(
  projectId: string,
  row: ChapterSummaryUpsertInput,
  checkpoints: WorldCheckpointInsert[],
): void {
  getDb().transaction(() => {
    upsertChapterSummary(projectId, row);
    insertWorldCheckpoints(projectId, checkpoints);
  })();
}

// 重新导出 parseSubjectRef 便利（shell 内 ref 解析单源；handler 可直接用）。
export { parseSubjectRef };

export interface WorldRadarAmendmentEntry {
  id: string;
  sliceId: string;
  subjectId: string;
  axis: WorldPatchAxis;
  path: string;
  op: WorldPatchOp;
  value: unknown;
  storyTime: number;
  summary?: string;
}
export interface WorldStateWithAmendmentsRadarSummary {
  projectId: string;
  latestStoryTime: number | null;
  subjectCount: number;
  derivedPatchCount: number;
  amendmentPatchCount: number;
  amendmentOverlay: WorldRadarAmendmentEntry[];
  effectiveStateWithAmendments: WorldStateSnapshot;
  promptText: string;
}

const WORLD_RADAR_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const chapterEpRefs = (ch: Record<string, unknown>): string[] => [
  ...(typeof ch.episode_ref === 'string' && ch.episode_ref.trim() ? [ch.episode_ref.trim()] : []),
  ...(Array.isArray(ch.episodeRefs)
    ? ch.episodeRefs
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    : []),
];
const readProjectYamlForRadar = (projectPath?: string): Record<string, unknown> | undefined => {
  if (!projectPath?.trim()) return undefined;
  const yamlPath = path.resolve(projectPath, 'project.yaml');
  if (!existsSync(yamlPath)) return undefined;
  try {
    return asObj(yaml.parse(readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
};
const isAdultWorldText = (text?: string): boolean =>
  Boolean(text && stripRestrictedTextBlocks(text, WORLD_RADAR_ADULT_PRUNE) !== text);

export function collectAdultProjectEpisodeIds(projectPath?: string): Set<string> {
  const adultIds = new Set<string>();
  if (!projectPath?.trim()) return adultIds;
  const resolved = path.resolve(projectPath);
  for (const [chId, meta] of buildProjectChapterTrackMap(resolved).entries()) {
    if (
      meta.ratingScope === 'adult_only' ||
      meta.distributionMode === 'internal_unlocked' ||
      meta.canonMemoryPolicy === 'isolated_if_branch' ||
      meta.explicitAdult === true
    )
      adultIds.add(chId);
  }
  const doc = readProjectYamlForRadar(resolved);
  const epIdByIndex = new Map<number, string>();
  for (const rawEp of Array.isArray(doc?.episode_outlines) ? doc.episode_outlines : []) {
    const ep = asObj(rawEp);
    const id = typeof ep?.id === 'string' ? ep.id.trim() : '';
    if (!id) continue;
    if (typeof ep?.index === 'number') epIdByIndex.set(ep.index, id);
    if (isRestrictedJsonRecord(ep!, WORLD_RADAR_ADULT_PRUNE)) adultIds.add(id);
  }
  const rawChapters = asObj(doc?.novel)?.chapters;
  const chapterList = (Array.isArray(rawChapters) ? rawChapters : [])
    .map(asObj)
    .filter((c): c is Record<string, unknown> => Boolean(c));
  const claimedEpisodes = new Set<string>();
  for (const ch of chapterList) for (const ref of chapterEpRefs(ch)) claimedEpisodes.add(ref);
  for (const ch of chapterList) {
    const chId = typeof ch.id === 'string' ? ch.id.trim() : '';
    const epRefs = chapterEpRefs(ch);
    if (
      !(
        (chId && adultIds.has(chId)) ||
        epRefs.some((r) => adultIds.has(r)) ||
        isRestrictedJsonRecord(ch, WORLD_RADAR_ADULT_PRUNE)
      )
    )
      continue;
    if (chId) adultIds.add(chId);
    for (const ref of epRefs) adultIds.add(ref);
    const kind =
      typeof ch.chapter_kind === 'string'
        ? ch.chapter_kind
        : typeof ch.chapterKind === 'string'
          ? ch.chapterKind
          : 'mainline';
    const hasExplicitRefs = Array.isArray(ch.episodeRefs) || typeof ch.episode_ref === 'string';
    if (!hasExplicitRefs && kind === 'mainline' && typeof ch.sort_order === 'number') {
      const mappedEp = epIdByIndex.get(ch.sort_order);
      if (mappedEp && !claimedEpisodes.has(mappedEp)) adultIds.add(mappedEp);
    }
  }
  return adultIds;
}

/** 根据 episodeId / chapterOrdinal 查询世界切片映射真实因果时点 `asOfStoryTime`（禁将章序 1,2,3 充当 storyTime）。 */
export function resolveWorldRadarStoryTime(
  projectId: string,
  projectPath: string | undefined,
  options?: { episodeId?: string; chapterOrdinal?: number },
): number | undefined {
  if (!options?.episodeId && options?.chapterOrdinal === undefined) return undefined;
  const slices = listWorldSlices(projectId);
  if (slices.length === 0) return undefined;
  const sliceEp = (s: WorldSlice): string | undefined =>
    s.episodeId?.trim() || parseEpisodeIdFromSliceId(s.id);
  const ordinalById = new Map<string, number>();
  const aliasesById = new Map<string, Set<string>>();
  const doc = readProjectYamlForRadar(projectPath);
  const episodes = (Array.isArray(doc?.episode_outlines) ? doc.episode_outlines : [])
    .map(asObj)
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e.id === 'string'))
    .sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  episodes.forEach((ep, idx) => ordinalById.set(String(ep.id).trim(), idx + 1));
  const rawChs = asObj(doc?.novel)?.chapters;
  const chapters = (Array.isArray(rawChs) ? rawChs : [])
    .map(asObj)
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c.id === 'string'));
  chapters.forEach((ch, idx) => {
    const chId = String(ch.id).trim();
    const refs = chapterEpRefs(ch);
    for (const r of refs) {
      (aliasesById.get(chId) ?? aliasesById.set(chId, new Set([chId])).get(chId)!).add(r);
      (aliasesById.get(r) ?? aliasesById.set(r, new Set([r])).get(r)!).add(chId);
    }
    const ord =
      refs.map((r) => ordinalById.get(r)).find((n) => n !== undefined) ??
      (typeof ch.order === 'number' && ch.order > 0
        ? ch.order
        : typeof ch.sort_order === 'number'
          ? ch.sort_order + 1
          : idx + 1);
    if (!ordinalById.has(chId)) ordinalById.set(chId, ord);
    for (const r of refs) if (!ordinalById.has(r)) ordinalById.set(r, ord);
  });
  const resolveByOrdinal = (targetOrd: number): number | undefined => {
    if (targetOrd <= 0) return Math.min(...slices.map((s) => s.storyTime)) - 1;
    let maxEligible: number | undefined;
    let minFuture: number | undefined;
    for (const s of slices) {
      const ord = sliceEp(s) ? ordinalById.get(sliceEp(s)!) : undefined;
      if (ord === undefined) continue;
      if (ord <= targetOrd)
        maxEligible = maxEligible === undefined ? s.storyTime : Math.max(maxEligible, s.storyTime);
      else minFuture = minFuture === undefined ? s.storyTime : Math.min(minFuture, s.storyTime);
    }
    if (maxEligible !== undefined) return maxEligible;
    if (minFuture !== undefined) return minFuture - 1;
    const epMax = new Map<string, number>();
    for (const s of slices) {
      const k = sliceEp(s) ?? s.id;
      epMax.set(k, Math.max(epMax.get(k) ?? -Infinity, s.storyTime));
    }
    const ordered = [...epMax.values()];
    return targetOrd >= 1 && targetOrd <= ordered.length ? ordered[targetOrd - 1] : undefined;
  };
  const targetEp = options.episodeId?.trim();
  if (targetEp) {
    const keys = aliasesById.get(targetEp) ?? new Set([targetEp]);
    const direct = slices.filter((s) => {
      const ep = sliceEp(s);
      return ep !== undefined && keys.has(ep);
    });
    if (direct.length > 0) return Math.max(...direct.map((s) => s.storyTime));
    const epOrd = ordinalById.get(targetEp);
    if (epOrd !== undefined) return resolveByOrdinal(epOrd);
  }
  return options.chapterOrdinal !== undefined && Number.isFinite(options.chapterOrdinal)
    ? resolveByOrdinal(Math.floor(options.chapterOrdinal))
    : undefined;
}

function prunePatchForAllAges(patch: WorldPatch): WorldPatch | null {
  const valObj = asObj(patch.value);
  if (
    (valObj && isRestrictedJsonRecord(valObj, WORLD_RADAR_ADULT_PRUNE)) ||
    isAdultWorldText(patch.path)
  )
    return null;
  const prunedValue =
    patch.value !== undefined
      ? pruneRestrictedJsonValue(patch.value, WORLD_RADAR_ADULT_PRUNE)
      : undefined;
  if (
    typeof patch.value === 'string' &&
    patch.value.trim() &&
    typeof prunedValue === 'string' &&
    !prunedValue.trim()
  )
    return null;
  const prunedSummary =
    patch.summary !== undefined
      ? stripRestrictedTextBlocks(patch.summary, WORLD_RADAR_ADULT_PRUNE)
      : undefined;
  if (patch.summary?.trim() && prunedSummary === '' && patch.value === undefined) return null;
  return {
    ...patch,
    value: prunedValue,
    ...(prunedSummary !== undefined ? { summary: prunedSummary } : {}),
  };
}

const matchesAdultRadarSubjectId = (
  id: string | undefined,
  adultSubjectIds?: ReadonlySet<string>,
): boolean => {
  if (!id || !adultSubjectIds || adultSubjectIds.size === 0) return false;
  if (adultSubjectIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultSubjectIds.has(id.slice(colon + 1));
};

/** 为 M1 LiveStoryRadar 汇总项目当前世界状态（derived + amendment、双轨隔离、POV 认知隔离与真实 asOfStoryTime）。 */
export function summarizeWorldStateWithAmendmentsForRadar(
  projectId: string,
  opts?: {
    subjectCap?: number;
    amendmentCap?: number;
    at?: number;
    allowAdult?: boolean;
    pov?: string;
    projectPath?: string;
    adultSubjectIds?: ReadonlySet<string>;
  },
): WorldStateWithAmendmentsRadarSummary {
  const subjects = listWorldSubjects(projectId);
  const allowAdult = opts?.allowAdult === true;
  const adultSubjectIds = allowAdult ? undefined : opts?.adultSubjectIds;
  const blockedSubjectIds = new Set<string>();
  if (!allowAdult) {
    for (const s of subjects) {
      if (
        matchesAdultRadarSubjectId(s.id, adultSubjectIds) ||
        matchesAdultRadarSubjectId(s.sourceCardId, adultSubjectIds) ||
        isAdultWorldText(s.name)
      ) {
        blockedSubjectIds.add(s.id);
        if (s.sourceCardId) blockedSubjectIds.add(s.sourceCardId);
      }
    }
  }
  const visibleSubjects = allowAdult
    ? subjects
    : subjects.filter((s) => !blockedSubjectIds.has(s.id));
  let bounded =
    opts?.at !== undefined
      ? listWorldPatches(projectId).filter((p) => p.storyTime <= opts.at!)
      : listWorldPatches(projectId);
  if (!allowAdult) {
    const adultEps = collectAdultProjectEpisodeIds(opts?.projectPath);
    const adultSlices = new Set(
      listWorldSlices(projectId)
        .filter((s) => {
          const ep = s.episodeId?.trim() || parseEpisodeIdFromSliceId(s.id);
          return (
            (ep && adultEps.has(ep)) ||
            isAdultWorldText(s.title) ||
            isAdultWorldText(s.summary) ||
            isAdultWorldText(s.kind)
          );
        })
        .map((s) => s.id),
    );
    bounded = bounded.flatMap((p) => {
      const ep = parseEpisodeIdFromSliceId(p.sliceId);
      if (
        adultSlices.has(p.sliceId) ||
        (ep && adultEps.has(ep)) ||
        blockedSubjectIds.has(p.subjectId) ||
        matchesAdultRadarSubjectId(p.subjectId, adultSubjectIds)
      )
        return [];
      const pruned = prunePatchForAllAges(p);
      return pruned ? [pruned] : [];
    });
  }
  const rawPov = opts?.pov?.trim();
  if (rawPov && rawPov !== 'author' && rawPov !== 'omniscient') {
    if (rawPov === 'reader') {
      bounded = bounded.filter((p) => p.axis !== 'cognitive');
    } else {
      const povCharId = rawPov.startsWith('character:') ? rawPov.slice(10).trim() : rawPov;
      const allowed = new Set<string>([rawPov, povCharId, `character:${povCharId}`]);
      for (const s of visibleSubjects) {
        if (allowed.has(s.id) || (s.sourceCardId && allowed.has(s.sourceCardId))) {
          allowed.add(s.id);
          if (s.sourceCardId) allowed.add(s.sourceCardId);
        }
      }
      bounded = bounded.filter((p) => p.axis !== 'cognitive' || allowed.has(p.subjectId));
    }
  }
  let derivedPatchCount = 0;
  let latestStoryTime: number | null = null;
  const amendments: WorldPatch[] = [];
  for (const p of bounded) {
    if (p.source === 'amendment') amendments.push(p);
    else derivedPatchCount += 1;
    if (latestStoryTime === null || p.storyTime > latestStoryTime) latestStoryTime = p.storyTime;
  }
  const rawSnap = buildWorldStateSnapshot(bounded, opts?.at ?? latestStoryTime ?? undefined, {
    subjectCap: opts?.subjectCap ?? 12,
  });
  const snapshot = allowAdult
    ? rawSnap
    : pruneRestrictedJsonValue(rawSnap, WORLD_RADAR_ADULT_PRUNE);
  const cap = Math.max(1, Math.min(50, Math.floor(opts?.amendmentCap ?? 15)));
  const recentAmendments: WorldRadarAmendmentEntry[] = amendments.slice(-cap).map((p) => ({
    id: p.id,
    sliceId: p.sliceId,
    subjectId: p.subjectId,
    axis: p.axis,
    path: p.path,
    op: p.op,
    value: p.value,
    storyTime: p.storyTime,
    ...(p.summary !== undefined ? { summary: p.summary } : {}),
  }));
  const nameById = new Map(visibleSubjects.map((sub) => [sub.id, sub.name]));
  const lines: string[] = [];
  if (snapshot.subjects.length > 0 || recentAmendments.length > 0) {
    lines.push(
      `世界状态雷达 (latestT=${latestStoryTime ?? 'null'}；主体 ${visibleSubjects.length}；derived ${derivedPatchCount} / amendment ${amendments.length})`,
    );
    for (const sub of snapshot.subjects.slice(0, 6))
      lines.push(
        `- ${nameById.get(sub.subjectId) ?? sub.subjectId} (${sub.subjectId}): ${JSON.stringify(sub.state)}`,
      );
    if (recentAmendments.length > 0)
      lines.push(
        `人工/Agent 修订覆盖 (${amendments.length})：${recentAmendments
          .slice(0, 5)
          .map((a) => `${a.subjectId}${a.path}@t${a.storyTime}=${JSON.stringify(a.value)}`)
          .join('；')}`,
      );
  }
  const rawPrompt = lines.join('\n');
  return {
    projectId,
    latestStoryTime,
    subjectCount: visibleSubjects.length,
    derivedPatchCount,
    amendmentPatchCount: amendments.length,
    amendmentOverlay: recentAmendments,
    effectiveStateWithAmendments: snapshot,
    promptText: allowAdult
      ? rawPrompt
      : stripRestrictedTextBlocks(rawPrompt, WORLD_RADAR_ADULT_PRUNE),
  };
}
