import type Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';
import { materialIdFor } from './materialId';
import { getLogger } from '../logger';
import { isSqliteVecAvailable } from './sqliteVecLoader';

// ── task2 source lifecycle（S1/S2，2026-10-21）：closure_material 项目车道身份迁移 ──
//
// 背景（S1 静态风险复现成立，test/materialProjectIsolation.test.ts）：旧 materialIdFor 对
// project 车道哈希输入 `project\0sourcePath` **不含项目身份**（sourcePath = `materials/<rel>`
// 是项目内局部路径），两注册作品同相对路径派生同 materialId：
// - closure_material PK 撞车：`ON CONFLICT(material_id) DO UPDATE` 翻写 project_id 列——两作品
//   backfill 交替登记行 ping-pong；
// - 旧 UNIQUE(scope, source_path) 对 project 车道不含 project 维度——同路径二登被拒插。
// 修复两半：写入面 materialIdFor 哈希输入改 `project\0projectId\0sourcePath`（global 车道逐字节
// 不变）+ 本迁移把存量 project 车道行改名收敛到新派生（db/index.ts 同批换
// idx_closure_material_lane_path 表达式唯一索引——旧名索引显式 DROP）。
//
// 改名联动面（materialId 的全部持久引用——逐表改写，**不丢行不丢人工策展**，S2）：
// - closure_material.material_id（PK 直接换——无声明 FK 引用本表，closure_craft_distill 注释
//   标 FK 但 DDL 未声明 REFERENCES）；
// - closure_entry 项目车道材料 chunk 行：chapter_id = `${materialId}.ch${i}`、entry_id =
//   `${projectId}:${materialId}.ch${i}#c${n}` 前缀改写（UPDATE 触发 entry_fts 同步——FTS 行
//   经 AFTER UPDATE 触发器自动换新 entry_id，零额外动作；**embedding 不动**，行本体保留）；
// - entry_vec：vec0 虚表 UPDATE 支持不确定——DELETE 旧行 + INSERT 新行（embedding 逐字节拷贝）；
// - closure_craft_distill.material_id（PK 换行不换——蒸馏台账跟着材料走，content_hash 门控
//   不破：改名后同内容重跑仍命中台账跳过）；
// - closure_craft_card.teachings_json[].materialId（JSON 解析后逐字段严配；不依赖空白/转义的文本子串；
//   **teachingId 不改**：tea-id 是历史不透明幂等键，改写后蒸馏重跑的防重复挂载门按
//   materialId 匹配（已同步改写）仍命中——tea 旧 id 保留为历史键，零功能损失）；
// - closure_craft_merge_review.new_claim_json 内 teaching.materialId（同 JSON 改写）；
// - closure_decon_job/facts/entity/dictionary 四表 material_ref（值域
//   `project:<5位>:mat-<sha12>`——完整旧引用精确匹配换新引用，支持非标准旧 id 长度）；
// - closure_canon_entry.provenance_json {source:'decon', materialId, bookTitle}（JSON 改写）。
//
// 孤儿清扫（改名后、同事务尾）：closure_entry 项目车道材料 chunk 行的 chapter_id 前缀材料在
// **同项目**无登记行 → 连同 entry_vec 行删除（DERIVED 可重建）。这接住撞车残骸的败者侧：B 的
// chunk 行引用的旧 materialId 在改名后归属 A（或已无主）——保留只会让 B 的检索命中 A 的材料
// 语境；B 侧下次 backfill/watcher 以 B 自己的新 id 重索引自愈。逐行日志 + 计数，非静默。
//
// 不碰的面：global 车道全链路（id 逐字节不变，零迁移）；piDurable 会话 subjectKey 历史行
// （materialGenerateSubject 的 subjectId 是当时门控事实回执，历史回执保留历史 id——不是活引用）；
// .orison/ 草稿/工件内可能的历史 materialId 字面量（快照事实，不追改）。
//
// 幂等：逐行比对派生新 id——相等即零写入；第二次运行全 0。失败策略：schema-coupled 迁移
// 失败即抛（initSchema 末尾调用，经 getDb 阻断启动——半改名库 + 新派生写入面 = 撞车更烈，
// mirror migrateWorldSliceCompositeIdentity 哲学）；单事务全或无，回滚后可安全重试。

/** 迁移观测量（日志/测试断言用；全 0 = 无需迁移——幂等常态）。 */
export interface MaterialIdentityMigrationResult {
  /** project 车道登记行扫描数。 */
  materialsScanned: number;
  /** 派生 id 变化而改名的登记行数。 */
  materialsRenamed: number;
  /** chapter_id/entry_id 前缀改写的 closure_entry 行数。 */
  entryRowsRewritten: number;
  /** entry_id 非 `${projectId}:${materialId}` 形状而跳过的 closure_entry 行数（CR-10-17-source-lifecycle-integrity-22）。 */
  entryRowsSkippedMalformed: number;
  /** entry_id 无精确同项目已迁移 entry 对应的 entry_vec 行数（与跳过行同侧保留）。 */
  vecRowsSkippedMalformed: number;
  /** 改名级联中 JSON 载荷解析失败的行数（旧 materialId 残留在原文，已逐行 warn——CR-10-17-source-lifecycle-integrity-23）。 */
  jsonPayloadParseFailures: number;
  /** Valid JSON with duplicate keys or explicit conflicting/manual ownership is retained for manual correction. */
  jsonPayloadAmbiguities: number;
  /** No vector cleanup was attempted because the persisted table could not be inspected on this connection. */
  vectorWorkDeferred?: true;
  /** DELETE+INSERT 换 id 的 entry_vec 行数。 */
  vecRowsRewritten: number;
  /** material_id 改名的蒸馏台账行数。 */
  distillLedgersRenamed: number;
  /** materialId 改写的讲法卡行数（行级——teachings_json 内条目级命中即计 1 行，非条目计数）。 */
  craftTeachingsRewritten: number;
  /** new_claim_json 内 materialId 改写的人审行数。 */
  mergeReviewsRewritten: number;
  /** material_ref 换尾的四张拆解表合计行数。 */
  deconRefsRewritten: number;
  /** provenance_json materialId 改写的 canon 行数。 */
  canonProvenanceRewritten: number;
  /** 孤儿清扫删除的 closure_entry 材料行数（败者侧残骸，DERIVED 可重建）。 */
  orphanEntryRowsDeleted: number;
}

const EMPTY_RESULT: MaterialIdentityMigrationResult = {
  materialsScanned: 0,
  materialsRenamed: 0,
  entryRowsRewritten: 0,
  entryRowsSkippedMalformed: 0,
  vecRowsSkippedMalformed: 0,
  jsonPayloadParseFailures: 0,
  jsonPayloadAmbiguities: 0,
  vecRowsRewritten: 0,
  distillLedgersRenamed: 0,
  craftTeachingsRewritten: 0,
  mergeReviewsRewritten: 0,
  deconRefsRewritten: 0,
  canonProvenanceRewritten: 0,
  orphanEntryRowsDeleted: 0,
};

/** material_ref / chapter_id 前缀里的 materialId 长度（`mat-` + 12 hex = 16）。 */
const MATERIAL_ID_LENGTH = 'mat-'.length + 12;

const DECON_REF_TABLES = [
  'closure_decon_job',
  'closure_decon_facts',
  'closure_decon_entity',
  'closure_decon_dictionary',
] as const;

interface MaterialRowLite {
  material_id: string;
  project_id: string | null;
  source_path: string;
}

interface RenamePlan {
  oldId: string;
  newId: string;
  projectId: string;
  sourcePath: string;
}

interface VecRowLite {
  vector_id: string;
  project_id: string;
  entry_id: string;
  entry_type: string;
  source_kind: string;
  vector_kind: string;
  status: string | null;
  visibility: string | null;
  embedding: Buffer;
}

/**
 * 迁移入口（initSchema 末尾调用，migrateWorldSliceCompositeIdentity 之后——材料迁移是行级
 * UPDATE，无表重建依赖）。单事务全或无；失败抛出阻断启动。
 */
export function migrateMaterialProjectIdentity(
  db: Database.Database,
): MaterialIdentityMigrationResult {
  const result: MaterialIdentityMigrationResult = { ...EMPTY_RESULT };
  const log = getLogger();

  const rows = db
    .prepare(
      "SELECT material_id, project_id, source_path FROM closure_material WHERE scope = 'project'",
    )
    .all() as MaterialRowLite[];
  result.materialsScanned = rows.length;

  // ── 计划阶段（纯计算）：逐行派生新 id，相等即跳过（幂等常态）。──
  const plans: RenamePlan[] = [];
  for (const row of rows) {
    if (row.project_id === null || row.project_id === '') {
      // project 车道登记行缺 project_id（历史坏行/极端形态）——无法派生新 id，不猜归属（S2：
      // 迁移不能静默归错作品）；保留原样 + warn，行不进改名面。
      log.warn(
        { materialId: row.material_id, sourcePath: row.source_path },
        'material identity migration: project-lane registration row without project_id skipped ' +
          '(cannot derive namespaced id without guessing ownership)',
      );
      continue;
    }
    const newId = materialIdFor('project', row.source_path, row.project_id);
    if (newId !== row.material_id)
      plans.push({
        oldId: row.material_id,
        newId,
        projectId: row.project_id,
        sourcePath: row.source_path,
      });
  }

  const renames = new Map(plans.map((plan) => [plan.oldId, plan]));
  const hasVectorTable =
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name = 'entry_vec' COLLATE NOCASE AND type = 'table'",
      )
      .get() !== undefined;
  const vectorsAvailable = isSqliteVecAvailable();
  if (hasVectorTable && !vectorsAvailable) {
    log.warn(
      { materialsPending: plans.length },
      'material identity migration: persisted vector table unavailable; original rows retained, vector cleanup deferred',
    );
    if (plans.length)
      throw new Error(
        'material identity migration: persisted vector table unavailable; refusing identity changes until sqlite-vec is restored',
      );
    return { ...result, vectorWorkDeferred: true };
  }

  db.transaction(() => {
    // ── 撞车 belt：改名目标 id 已被另一登记行占用（同 project 同 source_path 双行——旧 UNIQUE
    //    形态下理论不可达，防半迁移/异常库）→ 抛错拒绝静默覆盖。──
    const idExists = db.prepare('SELECT 1 AS x FROM closure_material WHERE material_id = ?');
    for (const plan of plans) {
      if (idExists.get(plan.newId) !== undefined) {
        throw new Error(
          `material identity migration: derived id ${plan.newId} for (${plan.projectId}, ${plan.sourcePath}) ` +
            `already occupied — refusing silent overwrite`,
        );
      }
    }

    const renameMaterial = db.prepare(
      'UPDATE closure_material SET material_id = ? WHERE material_id = ?',
    );
    const selectEntries = db.prepare(
      `SELECT entry_id, chapter_id FROM closure_entry
       WHERE source_kind = 'material' AND project_id = ? AND chapter_id LIKE ? ESCAPE '\\'`,
    );
    const updateEntry = db.prepare(
      'UPDATE closure_entry SET chapter_id = ?, entry_id = ? WHERE entry_id = ?',
    );
    // vec0 虚表语句仅在该库 vec 扩展可用时 prepare（表可能不存在——mirror materialIndexer
    // isSqliteVecAvailable 门控；prepare 对缺失表即抛）。
    const vecStmts =
      hasVectorTable && vectorsAvailable
        ? {
            select: db.prepare(
              `SELECT vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding
             FROM entry_vec
             WHERE source_kind = 'material' AND project_id = ?
               AND (entry_id LIKE ? ESCAPE '\\' OR vector_id LIKE ? ESCAPE '\\')`,
            ),
            del: db.prepare('DELETE FROM entry_vec WHERE vector_id = ?'),
            ins: db.prepare(
              `INSERT INTO entry_vec
               (vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ),
          }
        : null;
    const renameDistill = db.prepare(
      'UPDATE closure_craft_distill SET material_id = ? WHERE material_id = ?',
    );
    const selectCraftCards = db
      .prepare(
        `SELECT rowid AS migration_rowid, card_id, teachings_json FROM closure_craft_card
       WHERE (? IS NULL OR rowid > ?) ORDER BY rowid LIMIT 128`,
      )
      .safeIntegers();
    const updateCraftCard = db.prepare(
      'UPDATE closure_craft_card SET teachings_json = ? WHERE card_id = ?',
    );
    const selectMergeReviews = db
      .prepare(
        `SELECT rowid AS migration_rowid, review_id, new_claim_json FROM closure_craft_merge_review
       WHERE (? IS NULL OR rowid > ?) ORDER BY rowid LIMIT 128`,
      )
      .safeIntegers();
    const updateMergeReview = db.prepare(
      'UPDATE closure_craft_merge_review SET new_claim_json = ? WHERE review_id = ?',
    );
    const selectCanonRows = db
      .prepare(
        `SELECT rowid AS migration_rowid, job_id, domain, name, provenance_json FROM closure_canon_entry
       WHERE (? IS NULL OR rowid > ?) ORDER BY rowid LIMIT 128`,
      )
      .safeIntegers();
    const updateCanonRow = db.prepare(
      'UPDATE closure_canon_entry SET provenance_json = ? WHERE job_id = ? AND domain = ? AND name = ?',
    );

    const skippedEntryIds = new Set<string>();
    for (const plan of plans) {
      const { oldId, newId, projectId } = plan;
      const likeOld = `${escapeLike(oldId)}.ch%`;
      const likeOldVec = `%:${escapeLike(oldId)}.ch%`;
      const entryIdPrefix = `${projectId}:${oldId}`;
      const entryRenames = new Map<string, string>();

      // 1. 登记行 PK 改名。
      renameMaterial.run(newId, oldId);
      result.materialsRenamed += 1;

      // 2. closure_entry 前缀改写（entry_fts 经 AFTER UPDATE 触发器自动同步）。
      //    CR-10-17-source-lifecycle-integrity-22：切片算术用 oldId.length 而非固定
      //    MATERIAL_ID_LENGTH——selectEntries 的 LIKE 已保证 chapter_id 以 `${oldId}.ch` 开
      //    头，但 legacy 登记行 id 可能非标准长度（≠16），按 16 切会把短 id 行切成空尾/串位；
      //    entry_id 形状不符（非 `${projectId}:${oldId}` 前缀）→ 跳过 + 计数，不静默改写未知形状。
      interface EntryRow {
        entry_id: string;
        chapter_id: string;
      }
      const entries = selectEntries.all(projectId, likeOld) as EntryRow[];
      for (const entry of entries) {
        if (!entry.entry_id.startsWith(`${entryIdPrefix}.ch`)) {
          skippedEntryIds.add(entry.entry_id);
          result.entryRowsSkippedMalformed += 1;
          log.warn(
            {
              entryId: entry.entry_id,
              chapterId: entry.chapter_id,
              oldId,
              newId,
              projectId: plan.projectId,
            },
            'material identity migration: entry_id does not match expected projectId:materialId shape ' +
              '- row skipped (not silently rewritten; vector rows for it stay on old id)',
          );
          continue;
        }
        const nextChapter = newId + entry.chapter_id.slice(oldId.length);
        const nextEntryId = `${projectId}:${newId}` + entry.entry_id.slice(entryIdPrefix.length);
        updateEntry.run(nextChapter, nextEntryId, entry.entry_id);
        entryRenames.set(entry.entry_id, nextEntryId);
        result.entryRowsRewritten += 1;
      }

      // 3. entry_vec 换 id（vec0 UPDATE 支持不确定——DELETE+INSERT，embedding 逐字节拷贝）。
      //    CR-10-17-source-lifecycle-integrity-22 一致性：只消费实际迁移的同项目 entry 映射；
      //    无映射的畸形行保留原 id，不能按 includes/replace 猜测归属。
      if (vecStmts !== null) {
        const vecRows = vecStmts.select.all(
          projectId,
          `${escapeLike(entryIdPrefix)}.ch%`,
          likeOldVec,
        ) as VecRowLite[];
        for (const row of vecRows) {
          const nextEntryId = entryRenames.get(row.entry_id);
          if (!nextEntryId) {
            result.vecRowsSkippedMalformed += 1;
            log.warn(
              { vectorId: row.vector_id, entryId: row.entry_id, oldId, newId },
              'material identity migration: vec row has no exact migrated same-project entry ' +
                '- row skipped (stays on old id, consistent with skipped entry row)',
            );
            continue;
          }
          if (
            !row.vector_id.startsWith(`${entryIdPrefix}.ch`) ||
            (row.vector_id !== row.entry_id && !row.vector_id.startsWith(`${row.entry_id}#`))
          ) {
            throw new Error(
              `material identity migration: vector identity is not qualified by its exact same-project entry: ${row.vector_id}`,
            );
          }
          const nextVectorId = `${projectId}:${newId}` + row.vector_id.slice(entryIdPrefix.length);
          vecStmts.del.run(row.vector_id);
          vecStmts.ins.run(
            nextVectorId,
            row.project_id,
            nextEntryId,
            row.entry_type,
            row.source_kind,
            row.vector_kind,
            row.status,
            row.visibility,
            row.embedding,
          );
          result.vecRowsRewritten += 1;
        }
      }

      // 4. 蒸馏台账 PK 跟随。
      const distillInfo = renameDistill.run(newId, oldId);
      result.distillLedgersRenamed += distillInfo.changes;

      // Exact full references avoid suffix/prefix collisions and support every recorded legacy id length.
      for (const table of DECON_REF_TABLES) {
        const info = db
          .prepare(`UPDATE ${table} SET material_ref = ? WHERE material_ref = ?`)
          .run(`project:${projectId}:${newId}`, `project:${projectId}:${oldId}`);
        result.deconRefsRewritten += info.changes;
      }

      log.warn(
        { oldId, newId, projectId, sourcePath: plan.sourcePath },
        'material identity migration: project-lane material renamed to projectId-namespaced id ' +
          '(S1/S2 cross-project collision fix)',
      );
    }

    if (renames.size) {
      // 5. 手艺卡讲法 materialId（JSON 条目级精确改写——字段名 materialId 且值严配才改）。
      interface CardRow {
        card_id: string;
        teachings_json: string;
      }
      for (const row of jsonPayloadRows<CardRow>(selectCraftCards)) {
        const rewrite = rewriteJsonField(row.teachings_json, renames);
        if (rewrite.parseFailed || rewrite.ambiguous) {
          if (rewrite.parseFailed) result.jsonPayloadParseFailures += 1;
          else result.jsonPayloadAmbiguities += 1;
          log.warn(
            {
              cardId: row.card_id,
              renameCount: renames.size,
              reason: rewrite.ambiguous ? 'ambiguous-ownership-or-keys' : 'invalid-json',
            },
            'material identity migration: teachings JSON is invalid or ambiguous; original payload retained for manual correction',
          );
        } else if (rewrite.next !== null) {
          updateCraftCard.run(rewrite.next, row.card_id);
          result.craftTeachingsRewritten += 1;
        }
      }

      // 6. 人审 new_claim_json（同 teaching 形状）。
      interface ReviewRow {
        review_id: string;
        new_claim_json: string;
      }
      for (const row of jsonPayloadRows<ReviewRow>(selectMergeReviews)) {
        const rewrite = rewriteJsonField(row.new_claim_json, renames);
        if (rewrite.parseFailed || rewrite.ambiguous) {
          if (rewrite.parseFailed) result.jsonPayloadParseFailures += 1;
          else result.jsonPayloadAmbiguities += 1;
          log.warn(
            {
              reviewId: row.review_id,
              renameCount: renames.size,
              reason: rewrite.ambiguous ? 'ambiguous-ownership-or-keys' : 'invalid-json',
            },
            'material identity migration: review JSON is invalid or ambiguous; original payload retained for manual correction',
          );
        } else if (rewrite.next !== null) {
          updateMergeReview.run(rewrite.next, row.review_id);
          result.mergeReviewsRewritten += 1;
        }
      }

      // 8. canon provenance_json materialId（JSON 精确字段改写）。
      interface CanonRow {
        job_id: string;
        domain: string;
        name: string;
        provenance_json: string;
      }
      const canonRows = jsonPayloadRows<CanonRow>(selectCanonRows);
      for (const row of canonRows) {
        const rewrite = rewriteJsonField(row.provenance_json, renames);
        if (rewrite.parseFailed || rewrite.ambiguous) {
          if (rewrite.parseFailed) result.jsonPayloadParseFailures += 1;
          else result.jsonPayloadAmbiguities += 1;
          log.warn(
            {
              jobId: row.job_id,
              domain: row.domain,
              name: row.name,
              renameCount: renames.size,
              reason: rewrite.ambiguous ? 'ambiguous-ownership-or-keys' : 'invalid-json',
            },
            'material identity migration: provenance JSON is invalid or ambiguous; original payload retained for manual correction',
          );
        } else if (rewrite.next !== null) {
          updateCanonRow.run(rewrite.next, row.job_id, row.domain, row.name);
          result.canonProvenanceRewritten += 1;
        }
      }
    }

    // ── 孤儿清扫（改名后）：chapter_id 前缀材料在同项目无登记行的材料 chunk 行 → 删除
    //    （撞车败者侧残骸，DERIVED 可重建；逐行日志）。CR-10-17-source-lifecycle-integrity-8/21
    //    收紧三道守卫（对齐本块注释「解析不了的 chapter_id 不进清扫面；不静默删未知形状/归属」）：
    //    ① 形状带：chapter_id 必须长于标准 16 位 materialId 且第 17 位是 `.`（`${id}.ch${n}`
    //    形态）——`mat-%` 前缀但短于完整形状的畸形行不进清扫面；
    //    ② 车道带：e.project_id 非空（全局车道/被跳过行（S2 保留原状）的 chunk 归属不可归入
    //    任何项目车道登记——保持不删，保守留痕）；
    //    ③ 归属带：前缀 id 在**任何** scope/项目下仍被登记行持有 → 不删（id 未被改名腾空，
    //    归属存疑时不静默删，S2）。──
    interface OrphanEntryRow {
      entry_id: string;
      project_id: string;
      chapter_id: string;
    }
    const orphans = db
      .prepare(
        `SELECT e.entry_id, e.project_id, e.chapter_id FROM closure_entry e
         LEFT JOIN closure_material m_same
           ON m_same.material_id = substr(e.chapter_id, 1, ?)
              AND m_same.scope = 'project' AND m_same.project_id = e.project_id
         LEFT JOIN closure_material m_any
           ON m_any.material_id = substr(e.chapter_id, 1, ?)
         WHERE e.source_kind = 'material'
           AND e.chapter_id LIKE 'mat-%'
           AND length(e.chapter_id) > ?
           AND substr(e.chapter_id, ?, 1) = '.'
           AND e.project_id IS NOT NULL AND e.project_id <> ''
           AND m_same.material_id IS NULL
           AND m_any.material_id IS NULL`,
      )
      .all(
        MATERIAL_ID_LENGTH,
        MATERIAL_ID_LENGTH,
        MATERIAL_ID_LENGTH,
        MATERIAL_ID_LENGTH + 1,
      ) as OrphanEntryRow[];
    const deleteEntry = db.prepare('DELETE FROM closure_entry WHERE entry_id = ?');
    const deleteVecByEntry =
      vecStmts !== null
        ? db.prepare(
            "DELETE FROM entry_vec WHERE entry_id = ? AND project_id = ? AND source_kind = 'material'",
          )
        : null;
    for (const orphan of orphans) {
      if (skippedEntryIds.has(orphan.entry_id)) continue;
      if (!orphan.entry_id.startsWith(`${orphan.project_id}:${orphan.chapter_id}#`)) {
        result.entryRowsSkippedMalformed += 1;
        log.warn(
          { entryId: orphan.entry_id, projectId: orphan.project_id },
          'material identity migration: ambiguous orphan entry ownership retained with its vector',
        );
        continue;
      }
      deleteVecByEntry?.run(orphan.entry_id, orphan.project_id);
      deleteEntry.run(orphan.entry_id);
      result.orphanEntryRowsDeleted += 1;
      log.warn(
        { entryId: orphan.entry_id, projectId: orphan.project_id, chapterId: orphan.chapter_id },
        'material identity migration: orphan material entry row deleted ' +
          '(chapter_id prefix has no same-project registration row — collision loser side, rebuildable)',
      );
    }
  })();

  if (result.materialsRenamed > 0 || result.orphanEntryRowsDeleted > 0) {
    log.info(
      { ...result },
      result.jsonPayloadParseFailures ||
        result.jsonPayloadAmbiguities ||
        result.entryRowsSkippedMalformed ||
        result.vecRowsSkippedMalformed
        ? 'closure_material identity migration finished with unresolved references retained for manual correction'
        : 'closure_material project-lane identity migration complete (task2 S1/S2)',
    );
  }
  return result;
}

/** End each read before UPDATE: better-sqlite3 forbids writes while an iterator is active.
 * Rowids are stable during this transaction; keyset pages bound retained payloads, not ownership. */
function* jsonPayloadRows<Row>(statement: Database.Statement): Generator<Row> {
  let cursor: bigint | null = null;
  while (true) {
    const rows = statement.all(cursor, cursor) as Array<Row & { migration_rowid: bigint }>;
    if (rows.length === 0) return;
    yield* rows;
    cursor = rows[rows.length - 1].migration_rowid;
  }
}

/** Rewrite only exact, unambiguous recorded materialId values; retain unsafe or unmatched payloads. */
function rewriteJsonField(
  payload: string,
  renames: ReadonlyMap<string, RenamePlan>,
): { next: string | null; parseFailed: boolean; ambiguous: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { next: null, parseFailed: true, ambiguous: false };
  }
  // Reuse the existing dependency's duplicate-key rejection. JSON.parse alone keeps
  // only the last value and would silently discard conflicting/manual content.
  try {
    parseYaml(payload, { schema: 'json', uniqueKeys: true });
  } catch {
    return { next: null, parseFailed: false, ambiguous: true };
  }
  const rewritten = rewriteMaterialIdInValue(parsed, renames, {});
  return {
    next: rewritten.changed && !rewritten.ambiguous ? JSON.stringify(rewritten.value) : null,
    parseFailed: false,
    ambiguous: rewritten.ambiguous,
  };
}

interface JsonOwnership {
  manual?: boolean;
  scope?: unknown;
  projectId?: unknown;
}
function rewriteMaterialIdInValue(
  value: unknown,
  renames: ReadonlyMap<string, RenamePlan>,
  ownership: JsonOwnership,
): { value: unknown; changed: boolean; ambiguous: boolean } {
  if (Array.isArray(value)) {
    let changed = false,
      ambiguous = false;
    const next = value.map((el) => {
      const result = rewriteMaterialIdInValue(el, renames, ownership);
      changed ||= result.changed;
      ambiguous ||= result.ambiguous;
      return result.value;
    });
    return { value: changed ? next : value, changed, ambiguous };
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const context = {
      ...ownership,
      manual: ownership.manual || record.source === 'manual',
      ...('scope' in record ? { scope: record.scope } : {}),
      ...('projectId' in record ? { projectId: record.projectId } : {}),
    };
    let changed = false,
      ambiguous = false;
    const next = { ...record };
    for (const [key, child] of Object.entries(record)) {
      const plan =
        key === 'materialId' && typeof child === 'string' ? renames.get(child) : undefined;
      if (plan) {
        if (
          context.manual ||
          (context.scope !== undefined && context.scope !== 'project') ||
          (context.projectId !== undefined && context.projectId !== plan.projectId)
        )
          ambiguous = true;
        else {
          next[key] = plan.newId;
          changed = true;
        }
      } else {
        const result = rewriteMaterialIdInValue(child, renames, context);
        changed ||= result.changed;
        ambiguous ||= result.ambiguous;
        next[key] = result.value;
      }
    }
    return { value: changed ? next : value, changed, ambiguous };
  }
  return { value, changed: false, ambiguous: false };
}

/** LIKE 模式转义（mirror materialIndexer escapeLikePrefix——本模块就地内联单源，避免新增
 * 跨模块 import 环；两处输入域均为 mat-hex id / 数字 projectId，无 LIKE 元字符可达——转义是
 * 防御性同构而非已证路径，变更任一侧需两处同步）。 */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
