import type Database from 'better-sqlite3';
import { getLogger } from '@closure/shell-core/logger';

// ── task2 source lifecycle（S1/S2，2026-10-21）：closure_world_slice/patch 复合身份迁移 ──
//
// 背景（S1 静态风险复现成立，test/worldSliceProjectIsolation.test.ts）：slice.id =
// `${episodeId}:${storyTime}` 是项目内局部身份，但旧 schema `id TEXT PRIMARY KEY` 机器级唯一——
// 两注册作品同名 episode 的稳定 slice id 互撞：B 的 `ON CONFLICT(id) DO UPDATE` 覆盖 A 的行
// （project_id 不在 conflict 键/更新集，行仍挂 A 名下但内容已是 B 的）、B 的 per-slice DELETE
// 跨作品删掉 A 的 patches、B 的 patches 挂到 A 的行上（readWorldSourceProjection 守卫随即抛
// native-chapter-source-world-projection-damaged）。
//
// 本迁移把存量库重建到复合身份（mirror 6.6 closure_world_subject 先例）：
// - closure_world_slice：PRIMARY KEY (project_id, id)
// - closure_world_patch：FOREIGN KEY (project_id, slice_id) → per-project CASCADE
//
// 重建纪律（SQLite 官方 12 步重建的适配）：
// - SQLite 不能 ALTER PK——建新表 → 显式列清单拷贝 → DROP 旧 → RENAME。
// - better-sqlite3 连接默认 FK ON：事务内 DROP 父表会触发隐式 DELETE 级联（吞数据）。必须先在
//   **事务外** `PRAGMA foreign_keys=OFF`，重建单事务提交后再 `PRAGMA foreign_key_check` 复核、
//   重新打开 FK。
// - **显式保留 rowid**（INSERT ... (rowid, cols) SELECT rowid, cols ORDER BY rowid）：checkpoint /
//   chapter_summary 的 patch_rowid_high 水印按 rowid 单调性工作；顺序拷贝会压实 rowid 间隙，
//   使「checkpoint.high 之后的新 patch」错位到水印之下（静默旧态）。显式 rowid 插入保序保值，
//   水印语义逐字节不变。
//
// 撞车残骸修复（事务内**先重建后修复**——修复里的「同 slice id 两作品各一行」只有复合 PK 才能
// 合法表达；**绝不静默归错/静默丢**，S2「迁移不能静默归错作品或丢人工策展信息」）。修复按
// patch×slice 归属分组处置——
// 1. slice 行只有异作品 patch 写入方（行主无任何 patch）：行内容本就是最后写入方（覆盖写入）的，
//    行**归还**给唯一写入方（实现 = 复制行给 writer 后删除原行——patch FK 为复合 (project_id,
//    slice_id)，UPDATE project_id 与复制+删原行单 writer 情形末态等价；代码统一走复制+删路径，
//    多 writer 情形同机制可扩展）；行主的作品数据在写入时已被覆盖销毁——计入
//    collisionSlicesReassigned 并 warn（不可恢复，但如实记账）。
// 2. slice 行两侧都有 patch（歧义）：行**复制**一份给异作品写入方（内容无法判定归属哪侧，两侧
//    各留完整可审计副本；derived 可重建、amendment（人工）不丢）——计入 collisionSlicesDuplicated。
// 3. patch 的 slice 行完全缺失（孤儿）：slice.id 契约 `${episodeId}:${storyTime}` 可解析 → 按
//    解析值重锚（建最小 slice 行）；不可解析 → 全行日志后删除并计数（结构性无效行，FK 本应防其
//    存在；显式记账，非静默）。
//
// 幂等：已是复合 PK（新库首建/已迁移）零写入直接返回。失败策略：schema 迁移失败即抛（getDb 链
// 上失败阻断启动，mirror initSchema 哲学——半迁移库比不启动更危险）；`foreign_key_check` 非空
// 同样抛（残骸修复漏网的证据，宁可失败不可带伤运行）。

/** 迁移观测量（日志/测试断言用；rebuilt=false + 全 0 = 无需迁移——幂等常态）。 */
export interface WorldSliceIdentityMigrationResult {
  /** 执行了表重建（false = 已是复合身份，零写入）。 */
  rebuilt: boolean;
  /** 撞车归还：slice 行从被覆盖的行主名下归还给唯一 patch 写入方（行主数据已在写入时销毁）。 */
  collisionSlicesReassigned: number;
  /** 撞车歧义：两侧都有 patch 的 slice 行复制给异作品写入方（两侧各留可审计副本）。 */
  collisionSlicesDuplicated: number;
  /** 孤儿 patch 重锚：slice 行缺失但 id 契约可解析，按解析 storyTime 建最小 slice 行。 */
  orphanPatchesReanchored: number;
  /** 孤儿 patch 删除：id 契约不可解析的结构性无效行（全行日志 + 计数，非静默）。 */
  orphanPatchesDropped: number;
}

const EMPTY_RESULT: WorldSliceIdentityMigrationResult = {
  rebuilt: false,
  collisionSlicesReassigned: 0,
  collisionSlicesDuplicated: 0,
  orphanPatchesReanchored: 0,
  orphanPatchesDropped: 0,
};

/** slice.id 契约尾部 storyTime 解析（mirror worldStateRepository parseEpisodeIdFromSliceId 的
 * 末段整数判据；本迁移不 import 该模块——db/index ↔ worldStateRepository ↔ 本文件会成环，
 * 6 行形态判据就地内联并锚定单源注释。双源同构由 test/worldSliceIdentityMigration.test.ts 钉住：
 * migration 侧 = 孤儿重锚用例的行为面，repository 侧 = 双源同构用例直钉 parseEpisodeIdFromSliceId）。 */
function parseStoryTimeFromSliceId(
  sliceId: string,
): { storyTime: number; episodeId: string } | undefined {
  const sep = sliceId.lastIndexOf(':');
  if (sep <= 0) return undefined;
  const suffix = sliceId.slice(sep + 1);
  if (!/^-?\d+$/.test(suffix)) return undefined;
  return { storyTime: Number(suffix), episodeId: sliceId.slice(0, sep) };
}

/** 迁移入口（initSchema 末尾调用——此时两表所有内省 ALTER 已完成，拷贝列清单为最终形态）。 */
export function migrateWorldSliceCompositeIdentity(
  db: Database.Database,
): WorldSliceIdentityMigrationResult {
  // ── 检测：已是复合 PK → 幂等 no-op。table_info pk 列（pk>0）按序即 PK 列序。──
  const slicePk = (
    db.pragma('table_info(closure_world_slice)') as Array<{ name: string; pk: number }>
  )
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  if (slicePk.length === 2 && slicePk[0] === 'project_id' && slicePk[1] === 'id') {
    // CR-10-17-source-lifecycle-integrity-20：幂等早退也复核——首跑若在事务提交后、收尾
    // foreign_key_check 抛错（启动中止但重建已落盘），第二次启动不能因早退跳过复核带伤运行。
    const earlyViolations = db.pragma('foreign_key_check') as Array<Record<string, unknown>>;
    if (earlyViolations.length > 0) {
      throw new Error(
        `closure_world slice/patch identity rebuild left ${earlyViolations.length} foreign key violation(s) (idempotent re-entry): ` +
          JSON.stringify(earlyViolations.slice(0, 5)),
      );
    }
    return { ...EMPTY_RESULT };
  }
  if (slicePk.length !== 1 || slicePk[0] !== 'id') {
    throw new Error(`closure_world_slice unexpected primary key shape: [${slicePk.join(', ')}]`);
  }
  // 旧 patch FK 形态防御性断言（单列 slice_id→id）；异常形态拒绝盲目重建。
  const patchFks = db.pragma('foreign_key_list(closure_world_patch)') as Array<{
    table: string;
    from: string;
    to: string;
  }>;
  const sliceFk = patchFks.filter((f) => f.table === 'closure_world_slice');
  const isSingleColumnFk =
    sliceFk.length === 1 && sliceFk[0].from === 'slice_id' && sliceFk[0].to === 'id';
  if (!isSingleColumnFk) {
    throw new Error(
      `closure_world_patch unexpected FK shape: ${sliceFk.map((f) => `${f.from}->${f.to}`).join(', ')}`,
    );
  }

  const result: WorldSliceIdentityMigrationResult = { ...EMPTY_RESULT, rebuilt: true };
  const log = getLogger();

  // FK OFF 必须在事务外（PRAGMA 在事务内是 no-op）。保存原值，结束恢复。
  const fkBefore = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // ── 1. 表重建先行（显式列清单 + 显式 rowid 保序保值——patch_rowid_high 水印语义不变）。
      //    残骸修复（下）依赖复合 PK 才能合法表达「同 slice id 两作品各一行」，故重建在前。──
      db.exec(`
        CREATE TABLE closure_world_slice_migrated (
          id          TEXT NOT NULL,
          project_id  TEXT NOT NULL,
          story_time  INTEGER NOT NULL,
          kind        TEXT,
          title       TEXT NOT NULL,
          summary     TEXT,
          episode_id  TEXT,
          PRIMARY KEY (project_id, id)
        );
        CREATE TABLE closure_world_patch_migrated (
          id          TEXT PRIMARY KEY,
          slice_id    TEXT NOT NULL,
          project_id  TEXT NOT NULL,
          subject_id  TEXT NOT NULL,
          path        TEXT NOT NULL,
          op          TEXT NOT NULL CHECK(op IN ('replace','increment','remove','append')),
          value       TEXT,
          axis        TEXT NOT NULL,
          source      TEXT NOT NULL CHECK(source IN ('derived','amendment')),
          summary     TEXT,
          evidence_scene_id TEXT,
          FOREIGN KEY (project_id, slice_id) REFERENCES closure_world_slice_migrated(project_id, id)
            ON DELETE CASCADE
        );
        INSERT INTO closure_world_slice_migrated (rowid, id, project_id, story_time, kind, title, summary, episode_id)
          SELECT rowid, id, project_id, story_time, kind, title, summary, episode_id
          FROM closure_world_slice ORDER BY rowid;
        INSERT INTO closure_world_patch_migrated
          (rowid, id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id)
          SELECT rowid, id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id
          FROM closure_world_patch ORDER BY rowid;
        DROP TABLE closure_world_patch;
        DROP TABLE closure_world_slice;
        ALTER TABLE closure_world_slice_migrated RENAME TO closure_world_slice;
        ALTER TABLE closure_world_patch_migrated RENAME TO closure_world_patch;
        CREATE INDEX IF NOT EXISTS idx_closure_world_patch_proj_sub_time
          ON closure_world_patch (project_id, subject_id, slice_id);
        CREATE INDEX IF NOT EXISTS idx_closure_world_slice_proj_time
          ON closure_world_slice (project_id, story_time);
      `);

      // ── 2. 撞车残骸修复（重建后的复合 PK 表上；显式行操作）。──
      // 按 slice 行聚合处置：writers = 该 slice id 的异作品 patch 写入方集合。
      // - 行主（注册 owner）自己还有 patch：内容归属不可机械判定 → 为每个 writer 复制一份行
      //   （两侧各留完整可审计副本；derived 可重建、amendment（人工）不丢）。
      // - 行主无任何 patch（行内容本就是某次撞车覆盖写的产物，归属同样不可判定）→ 为每个 writer
      //   复制一份后**删除原行**（行主名下无任何 patch 引用它；保留只会把歧义内容记在无辜作品
      //   名下）——单一 writer 时即「归还」。
      interface SliceOwnerRow {
        id: string;
        project_id: string;
      }
      const collisionSlices = db
        .prepare(
          `SELECT DISTINCT s.id, s.project_id FROM closure_world_slice s
             JOIN closure_world_patch p ON p.slice_id = s.id AND p.project_id != s.project_id`,
        )
        .all() as SliceOwnerRow[];
      const patchCountFrom = db.prepare(
        'SELECT COUNT(*) AS n FROM closure_world_patch WHERE slice_id = ? AND project_id = ?',
      );
      const writersFor = db.prepare(
        'SELECT DISTINCT project_id AS pid FROM closure_world_patch WHERE slice_id = ? AND project_id != ?',
      );
      const duplicateSlice = db.prepare(
        `INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
         SELECT id, ?, story_time, kind, title, summary, episode_id
         FROM closure_world_slice WHERE id = ? AND project_id = ?`,
      );
      const deleteSlice = db.prepare(
        'DELETE FROM closure_world_slice WHERE id = ? AND project_id = ?',
      );
      for (const row of collisionSlices) {
        const writers = (writersFor.all(row.id, row.project_id) as Array<{ pid: string }>).map(
          (w) => w.pid,
        );
        const ownerPatchCount = (patchCountFrom.get(row.id, row.project_id) as { n: number }).n;
        for (const writer of writers) {
          duplicateSlice.run(writer, row.id, row.project_id);
          result.collisionSlicesDuplicated += 1;
        }
        log.warn(
          { sliceId: row.id, owner: row.project_id, writers, ownerKeepsRow: ownerPatchCount > 0 },
          'world slice identity migration: cross-project collision slice duplicated for each foreign writer ' +
            '(content attribution not mechanically decidable; every side keeps an auditable copy)',
        );
        if (ownerPatchCount === 0) {
          deleteSlice.run(row.id, row.project_id);
          result.collisionSlicesReassigned += 1;
          log.warn(
            { sliceId: row.id, owner: row.project_id, writers },
            'world slice identity migration: owner had zero patches for this slice — original row removed ' +
              'after duplication (owner data was already clobbered at collision write time, unrecoverable)',
          );
        }
      }

      // ── 3. 孤儿 patch（slice 行完全缺失）处置。JOIN 必须复合：撞车修复后同 id 行可存在于
      //    多作品，未加 project 维度的 JOIN 会把「本作品无行、他作品有」误判为非孤儿——
      //    那正是复合 FK 的违例行，会让收尾 foreign_key_check 抛错。──
      interface OrphanRow {
        id: string;
        slice_id: string;
        project_id: string;
        axis: string;
        source: string;
      }
      const orphanRows = db
        .prepare(
          `SELECT p.id, p.slice_id, p.project_id, p.axis, p.source FROM closure_world_patch p
           LEFT JOIN closure_world_slice s ON s.id = p.slice_id AND s.project_id = p.project_id
           WHERE s.id IS NULL`,
        )
        .all() as OrphanRow[];
      const reanchorSlice = db.prepare(
        `INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
         VALUES (?, ?, ?, 'event', '[slice-identity-migration-orphan-reanchored]', NULL, ?)`,
      );
      const sliceRowExists = db.prepare(
        'SELECT 1 AS x FROM closure_world_slice WHERE id = ? AND project_id = ?',
      );
      const dropOrphanPatch = db.prepare('DELETE FROM closure_world_patch WHERE id = ?');
      for (const row of orphanRows) {
        const parsed = parseStoryTimeFromSliceId(row.slice_id);
        if (parsed !== undefined) {
          // 同 (project, slice_id) 多孤儿 patch 只建一次锚行（legacy 单列 PK 下第二条 INSERT 会撞）。
          if (sliceRowExists.get(row.slice_id, row.project_id) === undefined) {
            reanchorSlice.run(row.slice_id, row.project_id, parsed.storyTime, parsed.episodeId);
          }
          result.orphanPatchesReanchored += 1;
          log.warn(
            { patchId: row.id, sliceId: row.slice_id, projectId: row.project_id, ...parsed },
            'world slice identity migration: orphan patch re-anchored via slice-id contract storyTime',
          );
        } else {
          dropOrphanPatch.run(row.id);
          result.orphanPatchesDropped += 1;
          log.warn(
            { patch: row },
            'world slice identity migration: structurally invalid orphan patch dropped ' +
              '(slice row absent AND slice id unparseable; full row logged)',
          );
        }
      }
    })();

    // ── 4. 复核（事务外）：foreign_key_check 非空 = 残骸修复漏网证据——抛错拒绝带伤运行。──
    const violations = db.pragma('foreign_key_check') as Array<Record<string, unknown>>;
    if (violations.length > 0) {
      throw new Error(
        `closure_world slice/patch identity rebuild left ${violations.length} foreign key violation(s): ` +
          JSON.stringify(violations.slice(0, 5)),
      );
    }
    log.info(
      { ...result },
      'closure_world_slice/patch composite identity migration complete (task2 S1/S2)',
    );
  } finally {
    db.pragma(`foreign_keys = ${fkBefore ? 'ON' : 'OFF'}`);
  }
  return result;
}
