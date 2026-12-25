/**
 * task2 source lifecycle（S1/S2，2026-10-21）：closure_material 项目车道身份迁移测试。
 *
 * 旧 materialIdFor 对 project 车道哈希输入 `project\0sourcePath` 不含项目身份——两注册作品同
 * 相对路径派生同 materialId（PK 撞车 + 旧 UNIQUE(scope,source_path) 拒插 + project_id 列
 * ping-pong；跨作品行为面复现见 materialProjectIsolation.test.ts）。本文件钉**迁移本身**：
 *
 *   - 全链改名：登记行 PK / closure_entry chapter_id+entry_id 前缀（FTS 触发器同步）/ entry_vec
 *     DELETE+INSERT（embedding 逐字节）/ 蒸馏台账 PK / 讲法 teachings_json materialId
 *     （teachingId 不改——历史不透明幂等键）/ 人审 new_claim_json / 拆解 material_ref 换尾 /
 *     canon provenance_json；
 *   - global 车道零触碰（id 逐字节不变）；已是新派生的行零写入；
 *   - 幂等（二轮全 0）；project_id 缺失（NULL/''）跳过不猜归属（S2）；
 *   - 撞车 belt：改名目标被占 → throw + 单事务回滚（库状态不变）；
 *   - 孤儿清扫：撞车败者侧残骸（他项目 entry 行引用已改名 id）删除；非 mat- 前缀形态不进
 *     清扫面（belt——不静默删未知形状）。
 *
 * 夹具形态 = 旧派生行手工落库（legacyProjectMaterialId 镜像旧公式），非走 registerMaterial
 * （写入面已改新派生，产不出旧行）。REAL better-sqlite3 + getDb 全 schema（initSchema 空库
 * 先跑一轮迁移——空数据 no-op，测试内再显式调用被测函数）。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-material-id-migration',
);

// home 单源 = os.homedir()：真 ~/.orison 零触碰（mirror materialIndexer.test）。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { migrateMaterialProjectIdentity } from '@closure/storage-engine/db/materialIdentityMigration';
import { materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
import { EMBED_DIM, floatArrayToBuffer } from '../main/db/closureIndexer';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { rmBestEffort } from './rmBestEffort';

// better-sqlite3 ABI gate（mirror materialIndexer.test.ts）：plain-Node vitest 下 skip。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

/** 旧 project 车道派生公式（不含 projectId——撞车根因；测试夹具镜像，不 import 生产面）。 */
function legacyProjectMaterialId(sourcePath: string): string {
  return `mat-${createHash('sha256').update(`project\0${sourcePath}`, 'utf-8').digest('hex').slice(0, 12)}`;
}

function newProjectMaterialId(projectId: string, sourcePath: string): string {
  return materialIdFor('project', sourcePath, projectId);
}

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

function seedMaterial(
  materialId: string,
  scope: 'project' | 'global',
  projectId: string | null,
  sourcePath: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_material
         (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json,
          chapters_json, content_hash, char_count, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      materialId,
      scope,
      projectId,
      '测试材料',
      sourcePath,
      'txt',
      '{}',
      '{}',
      '[]',
      'sha256:ab',
      10,
      'ready',
    );
}

function seedMaterialEntry(
  projectId: string,
  materialId: string,
  ch: number,
  chunk: number,
  body = '正文',
): string {
  const entryId = `${projectId}:${materialId}.ch${ch}#c${chunk}`;
  getDb()
    .prepare(
      `INSERT INTO closure_entry
         (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, chapter_id, chapter_index)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      entryId,
      projectId,
      'material',
      'material',
      `材料·ch${ch}`,
      body,
      'known',
      `${materialId}.ch${ch}`,
      ch,
    );
  return entryId;
}

function seedVecRow(
  projectId: string,
  materialId: string,
  ch: number,
  chunk: number,
  slot: number,
): string {
  const vectorId = `${projectId}:${materialId}.ch${ch}#c${chunk}`;
  getDb()
    .prepare(
      `INSERT INTO entry_vec
         (vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      vectorId,
      projectId,
      `${projectId}:${materialId}.ch${ch}#c${chunk}`,
      'material',
      'material',
      'main',
      'ready',
      'known',
      floatArrayToBuffer(vec1024(slot)), // 生产同形绑定（float32 Buffer）
    );
  return vectorId;
}

function seedDistill(materialId: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_craft_distill
         (material_id, content_hash, derived_hash, status, stats_json, distilled_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .run(materialId, 'sha256:old', 'sha256:der', 'done', '{}', '2026-01-01T00:00:00Z');
}

function seedCraftCard(cardId: string, teachingsJson: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_craft_card
         (card_id, category, term_id, title, claim_json, teachings_json, status, confidence, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      cardId,
      'plot',
      'term-1',
      '测试卡',
      '{"condensed":"c","points":[],"scenarios":[],"counterexamples":[]}',
      teachingsJson,
      'verified',
      0.9,
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    );
}

function seedMergeReview(reviewId: string, newClaimJson: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_craft_merge_review
         (review_id, new_claim_json, existing_card_id, similarity, created_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(reviewId, newClaimJson, 'card-keepme0000', 0.91, '2026-01-01T00:00:00Z');
}

function seedDeconJob(jobId: string, materialRef: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_decon_job
         (job_id, material_ref, tier, dimensions_json, status, budget_json, cost_json,
          material_content_hash, derived_hash)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(jobId, materialRef, 'coarse', '[]', 'done', '{}', '{}', 'sha256:mc', 'sha256:dh');
}

function seedCanonEntry(jobId: string, name: string, provenanceJson: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_canon_entry (job_id, domain, name, payload_json, anchors_json, provenance_json)
       VALUES (?,?,?,?,?,?)`,
    )
    .run(jobId, 'world', name, '{"evidence":"exact"}', '[]', provenanceJson);
}

function materialRow(materialId: string) {
  return getDb().prepare('SELECT * FROM closure_material WHERE material_id = ?').get(materialId) as
    | { material_id: string; scope: string; project_id: string | null; source_path: string }
    | undefined;
}

function materialEntryCount(projectId: string, prefixLike: string): number {
  const r = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND project_id=? AND chapter_id LIKE ? ESCAPE '\\'",
    )
    .get(projectId, prefixLike) as { n: number };
  return r.n;
}

describe.skipIf(!sqliteUsable)('migrateMaterialProjectIdentity（task2 S1/S2）', () => {
  beforeAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    getDb(); // initSchema 全 schema（含本迁移在空库上的 no-op 首跑）。
  });
  afterAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
  });

  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM closure_material');
    db.exec("DELETE FROM closure_entry WHERE source_kind='material'");
    db.exec('DELETE FROM closure_craft_distill');
    db.exec('DELETE FROM closure_craft_card');
    db.exec('DELETE FROM closure_craft_merge_review');
    db.exec('DELETE FROM closure_decon_job');
    db.exec('DELETE FROM closure_canon_entry');
    if (isSqliteVecAvailable()) {
      const ids = db.prepare('SELECT vector_id AS id FROM entry_vec').all() as Array<{
        id: string;
      }>;
      const del = db.prepare('DELETE FROM entry_vec WHERE vector_id=?');
      for (const { id } of ids) del.run(id);
    }
  });

  it('全链改名：登记行/entry 前缀/vec/蒸馏/讲法/人审/拆解/canon 八面同事务改写（FTS 触发器同步）', () => {
    const pid = '00042';
    const sourcePath = 'materials/novel.txt';
    const oldId = legacyProjectMaterialId(sourcePath);
    const newId = newProjectMaterialId(pid, sourcePath);
    expect(oldId).not.toBe(newId); // 夹具前置：两公式确实不同

    seedMaterial(oldId, 'project', pid, sourcePath);
    const eA = seedMaterialEntry(pid, oldId, 0, 0, '甲章');
    const eB = seedMaterialEntry(pid, oldId, 3, 1, '乙章');
    if (isSqliteVecAvailable()) {
      seedVecRow(pid, oldId, 0, 0, 3);
      seedVecRow(pid, oldId, 3, 1, 7);
    }
    seedDistill(oldId);
    seedCraftCard(
      'card-aaaaaaaaaaaa',
      `[
      {"teachingId":"tea-old111","materialId":"${oldId}","text":"讲法一"},
      {"teachingId":"tea-old222","materialId":"${oldId}","text":"讲法二"}
    ]`,
    );
    seedMergeReview(
      'mrev-bbbbbbbbbbbb',
      `{"teaching":{"teachingId":"tea-old111","materialId":"${oldId}"},"note":"n"}`,
    );
    seedDeconJob('decon-cccccccccccc', `project:${pid}:${oldId}`);
    seedCanonEntry(
      'job-1',
      '设定一',
      `{"source":"decon","materialId":"${oldId}","bookTitle":"书"}`,
    );

    const result = migrateMaterialProjectIdentity(getDb());

    expect(result.materialsScanned).toBe(1);
    expect(result.materialsRenamed).toBe(1);
    expect(result.entryRowsRewritten).toBe(2);
    expect(result.distillLedgersRenamed).toBe(1);
    expect(result.craftTeachingsRewritten).toBe(1); // 卡行级计数（teachings_json 整字段一次写）
    expect(result.mergeReviewsRewritten).toBe(1);
    expect(result.deconRefsRewritten).toBe(1);
    expect(result.canonProvenanceRewritten).toBe(1);
    expect(result.orphanEntryRowsDeleted).toBe(0);

    // 登记行：新 id + 归属不变。
    expect(materialRow(oldId)).toBeUndefined();
    const row = materialRow(newId)!;
    expect(row.scope).toBe('project');
    expect(row.project_id).toBe(pid);
    expect(row.source_path).toBe(sourcePath);

    // entry 前缀 + entry_id 命名空间同源改写；FTS 经 AFTER UPDATE 触发器同步（新 id 可命中、旧 id 零残留）。
    expect(materialEntryCount(pid, `${newId}.ch%`)).toBe(2);
    expect(materialEntryCount(pid, `${oldId}.ch%`)).toBe(0);
    const eA2 = getDb()
      .prepare('SELECT entry_id FROM closure_entry WHERE entry_id = ?')
      .get(`${pid}:${newId}.ch0#c0`);
    expect(eA2).toBeDefined();
    expect(
      getDb().prepare('SELECT entry_id FROM closure_entry WHERE entry_id = ?').get(eA),
    ).toBeUndefined();
    const ftsNew = getDb()
      .prepare('SELECT entry_id FROM entry_fts WHERE entry_id = ?')
      .all(`${pid}:${newId}.ch0#c0`);
    expect(ftsNew).toHaveLength(1);
    expect(
      getDb().prepare('SELECT entry_id FROM entry_fts WHERE entry_id = ?').all(eA),
    ).toHaveLength(0);
    expect(
      getDb().prepare('SELECT entry_id FROM entry_fts WHERE entry_id = ?').all(eB),
    ).toHaveLength(0);

    // vec：id 换新、embedding 逐字节保留（KNN 以原向量命中新 id——mirror assetCardsIndexer
    // MATCH 断言形态；不裸读 embedding 列——vec0 返回二进制形态）。
    if (isSqliteVecAvailable()) {
      expect(result.vecRowsRewritten).toBe(2);
      const knn = getDb()
        .prepare(
          `SELECT vector_id, distance FROM entry_vec WHERE project_id = ? AND embedding MATCH ? AND k = 1 ORDER BY distance`,
        )
        .all(pid, floatArrayToBuffer(vec1024(3))) as Array<{ vector_id: string; distance: number }>;
      // 改名后的新 vector_id（= 旧 id 中 oldId→newId 替换）以原向量命中——embedding 逐字节保留。
      expect(knn.map((r) => r.vector_id)).toContain(`${pid}:${newId}.ch0#c0`);
      expect(knn[0].distance).toBeLessThan(0.001);
      const count = getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM entry_vec WHERE source_kind='material' AND project_id=?",
        )
        .get(pid) as { n: number };
      expect(count.n).toBe(2);
    } else {
      expect(result.vecRowsRewritten).toBe(0);
    }

    // 蒸馏台账 PK 跟随（content_hash 门控不破——同内容重蒸命中台账跳过）。
    expect(
      getDb()
        .prepare('SELECT material_id FROM closure_craft_distill WHERE material_id=?')
        .get(newId),
    ).toBeDefined();

    // 讲法 materialId 改写；teachingId 历史不透明键**不改**（防重复挂载门按 materialId 匹配仍命中）。
    const card = getDb()
      .prepare('SELECT teachings_json FROM closure_craft_card WHERE card_id=?')
      .get('card-aaaaaaaaaaaa') as { teachings_json: string };
    expect(card.teachings_json).not.toContain(oldId);
    expect(card.teachings_json).toContain(newId);
    expect(card.teachings_json).toContain('tea-old111');
    expect(card.teachings_json).toContain('tea-old222');

    // 人审 new_claim_json 同形状改写。
    const review = getDb()
      .prepare('SELECT new_claim_json FROM closure_craft_merge_review WHERE review_id=?')
      .get('mrev-bbbbbbbbbbbb') as { new_claim_json: string };
    expect(review.new_claim_json).not.toContain(oldId);
    expect(review.new_claim_json).toContain(newId);
    expect(review.new_claim_json).toContain('tea-old111');

    // 拆解 material_ref 换尾（前缀 project:<pid>: 保留）。
    const job = getDb()
      .prepare('SELECT material_ref FROM closure_decon_job WHERE job_id=?')
      .get('decon-cccccccccccc') as { material_ref: string };
    expect(job.material_ref).toBe(`project:${pid}:${newId}`);

    // canon provenance materialId 改写。
    const canon = getDb()
      .prepare('SELECT provenance_json FROM closure_canon_entry WHERE job_id=?')
      .get('job-1') as { provenance_json: string };
    expect(canon.provenance_json).toBe(
      `{"source":"decon","materialId":"${newId}","bookTitle":"书"}`,
    );
  });

  it('global 车道零触碰 + 已是新派生的 project 行零写入（materialsScanned 只计 project 车道）', () => {
    const globalId = materialIdFor('global', 'notes.txt');
    seedMaterial(globalId, 'global', null, 'notes.txt');
    const pid = '00043';
    const sourcePath = 'materials/done.txt';
    const newId = newProjectMaterialId(pid, sourcePath);
    seedMaterial(newId, 'project', pid, sourcePath);

    const result = migrateMaterialProjectIdentity(getDb());

    expect(result.materialsScanned).toBe(1); // global 行不进扫描面
    expect(result.materialsRenamed).toBe(0);
    expect(materialRow(globalId)).toBeDefined(); // id 逐字节不变
    expect(materialRow(newId)).toBeDefined();
  });

  it('幂等：改名后二轮全 0、数据不变', () => {
    const pid = '00044';
    const sourcePath = 'materials/idem.txt';
    const oldId = legacyProjectMaterialId(sourcePath);
    const newId = newProjectMaterialId(pid, sourcePath);
    seedMaterial(oldId, 'project', pid, sourcePath);
    seedMaterialEntry(pid, oldId, 0, 0);

    const first = migrateMaterialProjectIdentity(getDb());
    expect(first.materialsRenamed).toBe(1);
    expect(first.entryRowsRewritten).toBe(1);

    const second = migrateMaterialProjectIdentity(getDb());
    expect(second.materialsScanned).toBe(1);
    expect(second.materialsRenamed).toBe(0);
    expect(second.entryRowsRewritten).toBe(0);
    expect(second.orphanEntryRowsDeleted).toBe(0);
    expect(materialEntryCount(pid, `${newId}.ch%`)).toBe(1);
  });

  it('project_id 缺失（NULL / 空串）跳过不猜归属（S2），行保留原样', () => {
    seedMaterial('mat-nullproject00', 'project', null, 'materials/x1.txt');
    seedMaterial('mat-emptyproject0', 'project', '', 'materials/x2.txt');

    const result = migrateMaterialProjectIdentity(getDb());

    expect(result.materialsScanned).toBe(2);
    expect(result.materialsRenamed).toBe(0);
    expect(materialRow('mat-nullproject00')).toBeDefined();
    expect(materialRow('mat-emptyproject0')).toBeDefined();
  });

  it('撞车 belt：改名目标 id 被占 → throw + 单事务回滚（库状态不变）', () => {
    const pidA = '00045';
    const sourcePathA = 'materials/collide.txt';
    const oldIdA = legacyProjectMaterialId(sourcePathA);
    const newIdA = newProjectMaterialId(pidA, sourcePathA);
    seedMaterial(oldIdA, 'project', pidA, sourcePathA);
    seedMaterialEntry(pidA, oldIdA, 0, 0);
    // 占位行：另一登记行已持 newIdA（半迁移/异常库形态）。
    seedMaterial(newIdA, 'project', '00046', 'materials/other.txt');

    expect(() => migrateMaterialProjectIdentity(getDb())).toThrow(/already occupied/);

    // 回滚后：旧行、占位行、entry 行全部原样。
    expect(materialRow(oldIdA)).toBeDefined();
    expect(materialRow(newIdA)).toBeDefined();
    expect(materialEntryCount(pidA, `${oldIdA}.ch%`)).toBe(1);
    expect(materialEntryCount(pidA, `${newIdA}.ch%`)).toBe(0);
  });

  it('孤儿清扫：撞车败者侧残骸（他项目 entry 行引用已改名 id）删除、胜者侧保留', () => {
    // 旧撞车形态：两作品同相对路径共用一个 legacy id，登记行 project_id 被最后写者（A）占据。
    const pidA = '00047';
    const pidB = '00048';
    const sourcePath = 'materials/shared.txt';
    const legacyShared = legacyProjectMaterialId(sourcePath);
    const newIdA = newProjectMaterialId(pidA, sourcePath);
    seedMaterial(legacyShared, 'project', pidA, sourcePath);
    seedMaterialEntry(pidA, legacyShared, 0, 0, 'A 的章');
    seedMaterialEntry(pidA, legacyShared, 1, 0, 'A 的又一章');
    seedMaterialEntry(pidB, legacyShared, 0, 0, 'B 的章（残骸）');
    if (isSqliteVecAvailable()) seedVecRow(pidB, legacyShared, 0, 0, 5);

    const result = migrateMaterialProjectIdentity(getDb());

    expect(result.materialsRenamed).toBe(1);
    expect(result.entryRowsRewritten).toBe(2); // 仅 A 的两行（B 的行 chapter_id 未变、非改名面）
    expect(result.orphanEntryRowsDeleted).toBe(1);
    // A：改名保留；B：残骸清空（下次 backfill/watcher 以 B 自己的新 id 重索引自愈）。
    expect(materialEntryCount(pidA, `${newIdA}.ch%`)).toBe(2);
    expect(materialEntryCount(pidB, `${legacyShared}.ch%`)).toBe(0);
    if (isSqliteVecAvailable()) {
      const bVec = getDb()
        .prepare('SELECT COUNT(*) AS n FROM entry_vec WHERE project_id=?')
        .get(pidB) as { n: number };
      expect(bVec.n).toBe(0);
    }
  });

  it('形态 belt：非 mat- 前缀 chapter_id 的孤儿行不进清扫面（不静默删未知形状，S2）', () => {
    seedMaterialEntry('00049', 'chapter-not-mat', 0, 0, '章源形态混入材料 kind');
    const unregistered = 'mat-zzzzzzzzzzzz'; // 合法形态但无登记行 → 清扫面
    seedMaterialEntry('00049', unregistered, 0, 0);

    const result = migrateMaterialProjectIdentity(getDb());

    expect(result.materialsRenamed).toBe(0);
    expect(result.orphanEntryRowsDeleted).toBe(1);
    expect(materialEntryCount('00049', 'chapter-not-mat%')).toBe(1); // 保留
    expect(materialEntryCount('00049', `${unregistered}.ch%`)).toBe(0); // 清除
  });
});
