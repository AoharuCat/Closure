import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrateWorldSliceCompositeIdentity } from '@closure/storage-engine/db/worldSliceIdentityMigration';
// 双源同构直钉：migration 内联 parseStoryTimeFromSliceId 与 repository 单源 parseEpisodeIdFromSliceId
// 是两份 6 行镜像（本迁移不 import 那侧——import 会成环），此处 import repository 侧做同判断言；
// migration 侧的行为面由上方「孤儿重锚」用例钉住。任一侧形态判据漂移会被这两处抓住。
import { parseEpisodeIdFromSliceId } from '../main/db/worldStateRepository';

// task2 S1/S2：closure_world_slice/patch 复合身份迁移的迁移器单测。直连裸 better-sqlite3 库
// （不经 getDb——getDb 的 initSchema 首建即复合 PK，迁移器走幂等 no-op 分支，无法覆盖重建路径），
// 手工建 legacy 形态（单列 id PK + 列级 REFERENCES，mirror preimage db/index.ts:711-733），
// 种入撞车/孤儿残骸后调用迁移器，断言重建/修复/幂等三类结果。

// better-sqlite3 ABI gate（mirror worldStateRepository.test.ts）。
let sqliteUsable = true;
try {
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

/** legacy 单列身份 DDL（迁移前形态；与复合形态的差异即本迁移的全部对象）。 */
const LEGACY_DDL = `
  CREATE TABLE closure_world_slice (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL,
    story_time  INTEGER NOT NULL,
    kind        TEXT,
    title       TEXT NOT NULL,
    summary     TEXT,
    episode_id  TEXT
  );
  CREATE TABLE closure_world_patch (
    id          TEXT PRIMARY KEY,
    slice_id    TEXT NOT NULL REFERENCES closure_world_slice(id) ON DELETE CASCADE,
    project_id  TEXT NOT NULL,
    subject_id  TEXT NOT NULL,
    path        TEXT NOT NULL,
    op          TEXT NOT NULL CHECK(op IN ('replace','increment','remove','append')),
    value       TEXT,
    axis        TEXT NOT NULL,
    source      TEXT NOT NULL CHECK(source IN ('derived','amendment')),
    summary     TEXT,
    evidence_scene_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_closure_world_patch_proj_sub_time
    ON closure_world_patch (project_id, subject_id, slice_id);
  CREATE INDEX IF NOT EXISTS idx_closure_world_slice_proj_time
    ON closure_world_slice (project_id, story_time);
`;

const INSERT_SLICE =
  'INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?)';
const INSERT_PATCH =
  'INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)';

function insertSlice(
  db: Database.Database,
  id: string,
  projectId: string,
  storyTime: number,
  title: string,
  episodeId: string | null = null,
): void {
  db.prepare(INSERT_SLICE).run(id, projectId, storyTime, 'event', title, null, episodeId);
}

function insertPatch(
  db: Database.Database,
  id: string,
  sliceId: string,
  projectId: string,
  subjectId: string,
): void {
  db.prepare(INSERT_PATCH).run(
    id,
    sliceId,
    projectId,
    subjectId,
    '/hp',
    'replace',
    '1',
    'physical',
    'derived',
  );
}

function slicePk(db: Database.Database): string[] {
  return (db.pragma('table_info(closure_world_slice)') as Array<{ name: string; pk: number }>)
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
}

describe.skipIf(!sqliteUsable)('worldSliceIdentityMigration (task2 S1/S2)', () => {
  it('clean legacy DB: rebuilds to composite identity, preserves rows and rowids, stays FK-clean', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    insertSlice(db, 'ep-00001:100', '00001', 100, 'A-初遇', 'ep-00001');
    insertSlice(db, 'ep-00002:110', '00002', 110, 'B-初遇', 'ep-00002');
    insertPatch(db, 'p1', 'ep-00001:100', '00001', 'erina');
    insertPatch(db, 'p2', 'ep-00002:110', '00002', 'kyle');
    const rowidsBefore = (
      db.prepare('SELECT id, rowid FROM closure_world_patch ORDER BY rowid') as Database.Statement
    ).all() as Array<{ id: string; rowid: number }>;

    db.pragma('foreign_keys = ON');
    const result = migrateWorldSliceCompositeIdentity(db);

    expect(result.rebuilt).toBe(true);
    expect(result.collisionSlicesReassigned).toBe(0);
    expect(result.collisionSlicesDuplicated).toBe(0);
    expect(result.orphanPatchesReanchored).toBe(0);
    expect(result.orphanPatchesDropped).toBe(0);
    expect(slicePk(db)).toEqual(['project_id', 'id']);
    // rowid 保序保值（patch_rowid_high 水印语义不变）。
    const rowidsAfter = (
      db.prepare('SELECT id, rowid FROM closure_world_patch ORDER BY rowid') as Database.Statement
    ).all() as Array<{ id: string; rowid: number }>;
    expect(rowidsAfter).toEqual(rowidsBefore);
    // 数据完好。
    const titles = db.prepare('SELECT title FROM closure_world_slice ORDER BY id').all() as Array<{
      title: string;
    }>;
    expect(titles.map((t) => t.title)).toEqual(['A-初遇', 'B-初遇']);
    // FK 复合 + 全库无违例 + FK 设置恢复。
    expect((db.pragma('foreign_key_check') as unknown[]).length).toBe(0);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const fks = db.prepare('PRAGMA foreign_key_list(closure_world_patch)').all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    expect(
      fks
        .filter((f) => f.table === 'closure_world_slice')
        .map((f) => `${f.from}->${f.to}`)
        .sort(),
    ).toEqual(['project_id->project_id', 'slice_id->id']);
    // 索引重建。
    const idxNames = (
      db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='closure_world_patch'",
      ) as Database.Statement
    ).all() as Array<{ name: string }>;
    expect(idxNames.map((i) => i.name)).toContain('idx_closure_world_patch_proj_sub_time');
    db.close();
  });

  it('collision casualty (owner clobbered, owner has no patches): row reassigned to the single writer', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    // S1 复现形态：A 先写（A slice 行 + A patch），B 的 derived 重提取 ON CONFLICT(id) DO UPDATE
    // 覆盖 A 行内容、per-slice DELETE 删掉 A patch、再插 B patch——行主 A 名下只剩 B 的内容与 patch。
    insertSlice(db, 'ep-00001:100', '00001', 100, 'A-初遇', 'ep-00001');
    insertPatch(db, 'pa', 'ep-00001:100', '00001', 'erina');
    db.prepare('DELETE FROM closure_world_patch WHERE slice_id = ?').run('ep-00001:100');
    db.prepare('UPDATE closure_world_slice SET title = ? WHERE id = ?').run(
      'B-覆盖',
      'ep-00001:100',
    );
    insertPatch(db, 'pb', 'ep-00001:100', '00002', 'kyle');

    const result = migrateWorldSliceCompositeIdentity(db);

    expect(result.rebuilt).toBe(true);
    expect(result.collisionSlicesDuplicated).toBe(1);
    expect(result.collisionSlicesReassigned).toBe(1);
    // 行主（无 patch）删除；唯一写入方得到该行（内容即覆盖写入的内容，如实不可恢复地归还）。
    const rows = db
      .prepare('SELECT project_id, title FROM closure_world_slice ORDER BY project_id')
      .all() as Array<{ project_id: string; title: string }>;
    expect(rows).toEqual([{ project_id: '00002', title: 'B-覆盖' }]);
    // B 的 patch FK 满足；A 名下零残留。
    expect((db.pragma('foreign_key_check') as unknown[]).length).toBe(0);
    const patchOwners = db
      .prepare('SELECT project_id FROM closure_world_patch ORDER BY project_id')
      .all() as Array<{ project_id: string }>;
    expect(patchOwners).toEqual([{ project_id: '00002' }]);
    db.close();
  });

  it('collision casualty (both sides have patches): row duplicated for the foreign writer, owner keeps its own', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    // A derived 落地后，B 的 amendment 走 ON CONFLICT(id) DO UPDATE 覆盖 A 行内容、只删 amendment、
    // 插 B amendment patch——A 的 derived patch 仍在：两侧都有 patch 的歧义形态。
    insertSlice(db, 'ep-00001:100', '00001', 100, 'A-初遇', 'ep-00001');
    insertPatch(db, 'pa', 'ep-00001:100', '00001', 'erina');
    db.prepare('UPDATE closure_world_slice SET title = ? WHERE id = ?').run(
      'B-覆盖',
      'ep-00001:100',
    );
    insertPatch(db, 'pb', 'ep-00001:100', '00002', 'kyle');

    const result = migrateWorldSliceCompositeIdentity(db);

    expect(result.collisionSlicesDuplicated).toBe(1);
    expect(result.collisionSlicesReassigned).toBe(0);
    // 两侧各留一行（同内容副本，归属可审计）；A 行不动、B 行为副本。
    const rows = db
      .prepare('SELECT project_id, title FROM closure_world_slice ORDER BY project_id')
      .all() as Array<{ project_id: string; title: string }>;
    expect(rows).toEqual([
      { project_id: '00001', title: 'B-覆盖' },
      { project_id: '00002', title: 'B-覆盖' },
    ]);
    expect((db.pragma('foreign_key_check') as unknown[]).length).toBe(0);
    db.close();
  });

  it('orphan patches: parseable slice id re-anchored, unparseable dropped and counted', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    db.pragma('foreign_keys = OFF');
    insertSlice(db, 'ep-00001:100', '00001', 100, 'A-初遇', 'ep-00001');
    insertPatch(db, 'p-ok', 'ep-00009:420', '00001', 'erina'); // 孤儿但 id 契约可解析
    insertPatch(db, 'p-ok2', 'ep-00009:420', '00001', 'kyle'); // 同键第二孤儿（重锚守卫只建一行锚）
    insertPatch(db, 'p-bad', 'no-colon-suffix', '00001', 'erina'); // 结构性无效
    db.pragma('foreign_keys = ON');

    const result = migrateWorldSliceCompositeIdentity(db);

    expect(result.rebuilt).toBe(true);
    expect(result.orphanPatchesReanchored).toBe(2);
    expect(result.orphanPatchesDropped).toBe(1);
    const anchor = db
      .prepare(
        'SELECT story_time, episode_id, title FROM closure_world_slice WHERE id = ? AND project_id = ?',
      )
      .get('ep-00009:420', '00001') as { story_time: number; episode_id: string; title: string };
    expect(anchor.story_time).toBe(420);
    expect(anchor.episode_id).toBe('ep-00009');
    expect(anchor.title).toBe('[slice-identity-migration-orphan-reanchored]');
    const remaining = db.prepare('SELECT id FROM closure_world_patch ORDER BY id').all() as Array<{
      id: string;
    }>;
    expect(remaining.map((r) => r.id)).toEqual(['p-ok', 'p-ok2']);
    expect((db.pragma('foreign_key_check') as unknown[]).length).toBe(0);
    db.close();
  });

  it('is idempotent: second run is a zero-write no-op', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    insertSlice(db, 'ep-00001:100', '00001', 100, 'A-初遇', 'ep-00001');
    insertPatch(db, 'p1', 'ep-00001:100', '00001', 'erina');
    const first = migrateWorldSliceCompositeIdentity(db);
    expect(first.rebuilt).toBe(true);

    const second = migrateWorldSliceCompositeIdentity(db);
    expect(second).toEqual({
      rebuilt: false,
      collisionSlicesReassigned: 0,
      collisionSlicesDuplicated: 0,
      orphanPatchesReanchored: 0,
      orphanPatchesDropped: 0,
    });
    // 数据无第二遍副作用。
    const count = (
      db.prepare('SELECT COUNT(*) AS n FROM closure_world_slice') as Database.Statement
    ).get() as { n: number };
    expect(count.n).toBe(1);
    db.close();
  });

  it('slice-id 契约双源同构：repository parseEpisodeIdFromSliceId 与 migration 内联判据同判', () => {
    // 命中形态（与上方孤儿重锚用例的 'ep-00009:420' → storyTime 420 / episodeId 'ep-00009' 同判）。
    expect(parseEpisodeIdFromSliceId('ep-00009:420')).toBe('ep-00009');
    // 非整数后缀 → 不可解析（migration 侧同判 = 不建锚行）。
    expect(parseEpisodeIdFromSliceId('ep:x')).toBeUndefined();
    // 无 ':' / episode 段为空 → 不可解析（migration 侧同判 = 'no-colon-suffix' 丢弃用例）。
    expect(parseEpisodeIdFromSliceId('no-colon-suffix')).toBeUndefined();
    expect(parseEpisodeIdFromSliceId(':100')).toBeUndefined();
    // 容负序数（storyTime 契约：^-?\d+$）。
    expect(parseEpisodeIdFromSliceId('ep:-7')).toBe('ep');
  });

  it('rejects unexpected PK/FK shapes instead of blind rebuild', () => {
    const db = new Database(':memory:');
    db.exec(LEGACY_DDL);
    // 篡改 PK 形态（三列主键——非 legacy 也非目标形态）。
    db.exec('DROP TABLE closure_world_patch');
    db.exec('DROP TABLE closure_world_slice');
    db.exec(`
      CREATE TABLE closure_world_slice (
        id          TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        story_time  INTEGER NOT NULL,
        kind        TEXT,
        title       TEXT NOT NULL,
        summary     TEXT,
        episode_id  TEXT,
        PRIMARY KEY (project_id, id, story_time)
      );
    `);
    expect(() => migrateWorldSliceCompositeIdentity(db)).toThrow(/unexpected primary key shape/);
    db.close();
  });
});
