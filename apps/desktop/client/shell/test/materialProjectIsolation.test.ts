/**
 * task2 source lifecycle（S1/ACS1，2026-10-21）：跨作品材料身份隔离——真实 registerMaterial 面。
 *
 * 旧 materialIdFor project 车道哈希输入不含 projectId：两注册作品同相对路径
 * `materials/novel.txt` 派生**同一** materialId → closure_material PK 撞车（ON CONFLICT 翻写
 * project_id 列 ping-pong）+ 旧 UNIQUE(scope, source_path) 对第二作品拒插 + 检索/删除跨作品
 * 串写。本文件经生产写入面（registerMaterial/getDb schema）钉修复后的行为合同：
 *
 *   - 同相对路径两作品 → 不同 materialId、两登记行并存、各自 project_id 不被对方翻写（ACS1
 *     「A/B 同路径不同材料」）；
 *   - S1 第三场景（复制作品同卡不同内容）：同 meta.id 副本 = 同一作品身份（F1，隔离界=作品
 *     身份非路径）——否证记录见用例内注释；异 meta.id 同卡分歧内容互不串写（防回归用例）；
 *   - 删一面：deleteMaterialRows 只清本作品行，另一作品登记行 + chunk 行原样（交叉删不改对方）；
 *   - 新 UNIQUE 表达式索引 idx_closure_material_lane_path（scope, COALESCE(project_id,''),
 *     source_path）：同作品同路径双插拒、跨作品同路径放行；
 *   - 旧撞车残骸经 migrateMaterialProjectIdentity 修复后（败者侧清扫），败者作品重新注册以
 *     自己的新 id 自愈，胜者不受扰动。
 *
 * 修复面：materialIngest.materialIdFor（project 车道第三参 projectId + 缺参 throw belt）、
 * db/index.ts（新唯一索引 + initSchema 末位迁移接线）、materialIdentityMigration.ts。
 * 迁移本身的全链改写断言见 materialIdentityMigration.test.ts。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-material-project-isolation',
);
const PROJECT_A = path.join(TEST_HOME, 'work-alpha');
const PROJECT_B = path.join(TEST_HOME, 'work-beta');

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
import { deleteMaterialRows, registerMaterial } from '../main/db/materialIndexer';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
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

function stubModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-3-test',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

const EMBED_DEPS = {
  resolveModel: () => stubModel(),
  embedBatch: async (_m: ResolvedModel, texts: string[]) =>
    texts.map((_, i) => {
      const v = new Array(1024).fill(0);
      v[i] = 1.0;
      return v;
    }),
};

/** 4 章样文（章标形态——regex high 置信，零 LLM 依赖）。 */
function chapteredNovel(): string {
  const numerals = ['一', '二', '三', '四'];
  return Array.from({ length: 4 }, (_, i) => {
    return `第${numerals[i]}章 风起之${i}\n\n${'墨'.repeat(120)}。\n\n${'雨'.repeat(120)}。`;
  }).join('\n\n');
}

/** 与 chapteredNovel 同形态但内容分歧的样文（复制作品后 B 侧持续编辑的终局形态：2 章、异文）。 */
function divergedNovel(): string {
  const numerals = ['一', '二'];
  return Array.from({ length: 2 }, (_, i) => {
    return `第${numerals[i]}章 雪落之${i}\n\n${'霜'.repeat(120)}。\n\n${'风'.repeat(120)}。`;
  }).join('\n\n');
}

function writeSource(projectDir: string, content: string): void {
  const full = path.join(projectDir, 'materials', 'novel.txt');
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

function materialRowsBySourcePath(sourcePath: string) {
  return getDb()
    .prepare('SELECT material_id, scope, project_id FROM closure_material WHERE source_path = ?')
    .all(sourcePath) as Array<{ material_id: string; scope: string; project_id: string | null }>;
}

function materialEntryCount(projectId: string): number {
  const r = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND project_id = ?",
    )
    .get(projectId) as { n: number };
  return r.n;
}

describe.skipIf(!sqliteUsable)(
  '跨作品材料身份隔离（task2 S1/ACS1——registerMaterial 真实面）',
  () => {
    let pidA = '';
    let pidB = '';

    beforeAll(() => {
      closeDb();
      resetSqliteVecState();
      rmBestEffort(TEST_HOME);
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      mkdirSync(PROJECT_A, { recursive: true });
      mkdirSync(PROJECT_B, { recursive: true });
      saveProject(PROJECT_A, createEmptyProjectDocument('Alpha', 'novel'));
      saveProject(PROJECT_B, createEmptyProjectDocument('Beta', 'novel'));
      ensureProject({
        name: 'Alpha',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_A),
        path: path.resolve(PROJECT_A),
      });
      ensureProject({
        name: 'Beta',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_B),
        path: path.resolve(PROJECT_B),
      });
      pidA = getProject(path.resolve(PROJECT_A))!.projectId;
      pidB = getProject(path.resolve(PROJECT_B))!.projectId;
      expect(pidA).not.toBe(pidB);
      getDb();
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
      if (isSqliteVecAvailable()) {
        const ids = db.prepare('SELECT vector_id AS id FROM entry_vec').all() as Array<{
          id: string;
        }>;
        const del = db.prepare('DELETE FROM entry_vec WHERE vector_id=?');
        for (const { id } of ids) del.run(id);
      }
      rmSync(path.join(PROJECT_A, 'materials'), { recursive: true, force: true });
      rmSync(path.join(PROJECT_B, 'materials'), { recursive: true, force: true });
    });

    it('S1 核心：同相对路径两作品 → 不同 materialId、两登记行并存、project_id 不被翻写', async () => {
      writeSource(PROJECT_A, chapteredNovel());
      writeSource(PROJECT_B, chapteredNovel()); // 同名同内容——旧派生下 id 必然相同

      const resA = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_A },
        'novel.txt',
        EMBED_DEPS,
      );
      const resB = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_B },
        'novel.txt',
        EMBED_DEPS,
      );
      expect(resA.outcome).toBe('registered');
      expect(resB.outcome).toBe('registered');
      const idA = resA.materialId!;
      const idB = resB.materialId!;

      // 🔑 身份隔离：id 含项目维度（旧派生 = 哈希(project\0 + sourcePath) 两作相同 → 撞车根因）。
      expect(idA).not.toBe(idB);
      expect(idA).toBe(materialIdFor('project', 'materials/novel.txt', pidA));
      expect(idB).toBe(materialIdFor('project', 'materials/novel.txt', pidB));

      // 两登记行并存，各自 project_id 稳定（旧 ON CONFLICT(material_id) DO UPDATE 会翻写归属）。
      const rows = materialRowsBySourcePath('materials/novel.txt');
      expect(rows).toHaveLength(2);
      const rowA = rows.find((r) => r.material_id === idA)!;
      const rowB = rows.find((r) => r.material_id === idB)!;
      expect(rowA.project_id).toBe(pidA);
      expect(rowB.project_id).toBe(pidB);

      // 各自 chunk 行落在各自 project_id 命名空间（检索按 project_id 分区 → 不串作品）。
      expect(materialEntryCount(pidA)).toBeGreaterThan(0);
      expect(materialEntryCount(pidB)).toBeGreaterThan(0);
      const crossLeak = getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND entry_id LIKE ?",
        )
        .get(`${pidA}:${idB}.ch%`) as { n: number };
      expect(crossLeak.n).toBe(0);
    });

    it('S1 第三场景（复制作品同卡不同内容）——F1 否证记录 + 异 meta.id 防回归', async () => {
      // F1 否证记录（CR-10-17-source-lifecycle-integrity-25）：「复制作品同卡不同内容」在副本保留
      // 原 project.yaml meta.id 时**不是隔离缺陷**——F1 的作品身份 = 注册记录 + project.yaml
      // meta.id 配对（resolveProjectSource），隔离界是作品身份而非文件系统路径：同 meta.id 副本
      // 按定义就是同一作品，其相互覆盖属同一作品内重复登记，不构成跨作品串写，无需复现修复。
      // 需要钉住的是另一半：副本成为独立作品（异 meta.id → 异 projectId）后，同路径同「卡」（旧
      // 派生同 materialId）不同内容必须互不串写——旧派生哈希不含 projectId 时，B 的登记会 ON
      // CONFLICT 翻写 A 的登记行内容，A 的检索命中 B 的分歧正文。
      writeSource(PROJECT_A, chapteredNovel()); // 复制源：4 章
      writeSource(PROJECT_B, divergedNovel()); // 复制后 B 侧编辑终局：2 章、正文分歧
      expect(pidA).not.toBe(pidB); // 前提：异 meta.id 的两注册作品（beforeAll 已断言）

      const resA = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_A },
        'novel.txt',
        EMBED_DEPS,
      );
      const resB = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_B },
        'novel.txt',
        EMBED_DEPS,
      );
      expect(resA.outcome).toBe('registered');
      expect(resB.outcome).toBe('registered');
      const idA = resA.materialId!;
      const idB = resB.materialId!;
      expect(idA).not.toBe(idB); // 旧派生下同路径必然同 id（撞车根因）——分歧内容也救不了

      // 登记行内容各归各：A 的 content_hash/chapters 仍是 4 章原文（B 的分歧登记未翻写 A 行）。
      const regRows = getDb()
        .prepare(
          'SELECT material_id, project_id, content_hash, chapters_json FROM closure_material WHERE source_path = ?',
        )
        .all('materials/novel.txt') as Array<{
        material_id: string;
        project_id: string | null;
        content_hash: string;
        chapters_json: string;
      }>;
      expect(regRows).toHaveLength(2);
      const regA = regRows.find((r) => r.material_id === idA)!;
      const regB = regRows.find((r) => r.material_id === idB)!;
      expect(regA.project_id).toBe(pidA);
      expect(regB.project_id).toBe(pidB);
      expect(regA.content_hash).not.toBe(regB.content_hash); // 分歧内容 → 分歧哈希；同值 = B 翻写了 A 行
      expect(JSON.parse(regA.chapters_json)).toHaveLength(4);
      expect(JSON.parse(regB.chapters_json)).toHaveLength(2);

      // 检索面互不串写：各作品 chunk 正文只含自己的内容（A=墨/雨，B=霜/风），零跨界正文。
      const bodiesOf = (pid: string) =>
        (
          getDb()
            .prepare(
              "SELECT body_text AS b FROM closure_entry WHERE source_kind='material' AND project_id = ?",
            )
            .all(pid) as Array<{ b: string }>
        ).map((r) => r.b);
      const bodiesA = bodiesOf(pidA);
      const bodiesB = bodiesOf(pidB);
      expect(bodiesA.length).toBeGreaterThan(0);
      expect(bodiesB.length).toBeGreaterThan(0);
      expect(bodiesA.every((b) => !b.includes('霜'))).toBe(true);
      expect(bodiesB.every((b) => !b.includes('墨'))).toBe(true);

      // 交叉改一面：B 整卡重删不动 A（登记行 + chunk 正文原样——ACS1「交叉删/重建均不改变另一作品」）。
      const entriesABefore = materialEntryCount(pidA);
      const hashABefore = regA.content_hash;
      deleteMaterialRows(idB);
      expect(materialEntryCount(pidA)).toBe(entriesABefore);
      expect(
        materialRowsBySourcePath('materials/novel.txt').find((r) => r.material_id === idA)!
          .project_id,
      ).toBe(pidA);
      expect(
        (
          getDb()
            .prepare('SELECT content_hash AS h FROM closure_material WHERE material_id = ?')
            .get(idA) as { h: string }
        ).h,
      ).toBe(hashABefore);
    });

    it('交叉删：删 B 不动 A（登记行 + chunk 行原样）', async () => {
      writeSource(PROJECT_A, chapteredNovel());
      writeSource(PROJECT_B, chapteredNovel());
      const resA = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_A },
        'novel.txt',
        EMBED_DEPS,
      );
      const resB = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_B },
        'novel.txt',
        EMBED_DEPS,
      );
      const idA = resA.materialId!;
      const idB = resB.materialId!;
      const entriesA = materialEntryCount(pidA);
      expect(entriesA).toBeGreaterThan(0);

      deleteMaterialRows(idB);

      expect(materialRowsBySourcePath('materials/novel.txt').map((r) => r.material_id)).toEqual([
        idA,
      ]);
      expect(materialEntryCount(pidB)).toBe(0);
      expect(materialEntryCount(pidA)).toBe(entriesA); // A 的 chunk 行零损失
    });

    it('新唯一索引形态：同作品同路径双插拒（UNIQUE 冲突）、跨作品同路径放行', () => {
      const db = getDb();
      const ins = db.prepare(
        `INSERT INTO closure_material
         (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json,
          chapters_json, content_hash, char_count, status)
       VALUES ('mat-idxprobe0001','project',?,'探针','materials/probe.txt','txt','{}','{}','[]','sha256:p',1,'ready')`,
      );
      ins.run(pidA);

      // 同作品同路径第二行（不同 material_id）→ 新表达式唯一索引拒插。
      const dupSameProject = db.prepare(
        `INSERT INTO closure_material
         (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json,
          chapters_json, content_hash, char_count, status)
       VALUES ('mat-idxprobe0002','project',?,'探针2','materials/probe.txt','txt','{}','{}','[]','sha256:p',1,'ready')`,
      );
      expect(() => dupSameProject.run(pidA)).toThrow(/UNIQUE/);

      // 跨作品同路径 → 放行（旧 UNIQUE(scope, source_path) 形态会拒——S1 第二登被拒根因）。
      expect(() => dupSameProject.run(pidB)).not.toThrow();
    });

    it('旧撞车残骸修复 + 败者自愈：迁移清败者侧后 B 重新注册得自己的 id，胜者 A 不受扰动', async () => {
      writeSource(PROJECT_A, chapteredNovel());
      writeSource(PROJECT_B, chapteredNovel());
      const resA = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_A },
        'novel.txt',
        EMBED_DEPS,
      );
      const idA = resA.materialId!;

      // 人为构造旧撞车终局形态：把 A 的登记行与 chunk 行改回旧派生共享 id，并给 B 塞同 id 残骸行。
      const legacyId = 'mat-legacyshared'; // 形态合法即可（16 字符）——旧派生哈希的占位代表
      const db = getDb();
      db.prepare('UPDATE closure_material SET material_id=? WHERE material_id=?').run(
        legacyId,
        idA,
      );
      db.prepare(
        "UPDATE closure_entry SET chapter_id = ? || substr(chapter_id, 17), entry_id = ? || substr(entry_id, ?) WHERE source_kind='material' AND project_id=?",
      ).run(
        legacyId,
        `${pidA}:${legacyId}`,
        pidA.length + 1 + 16, // 跳过 pidA + ':' + 旧 materialId(16)
        pidA,
      );
      db.prepare(
        `INSERT INTO closure_entry
         (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, chapter_id, chapter_index)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(
        `${pidB}:${legacyId}.ch0#c0`,
        pidB,
        'material',
        'material',
        'B 残骸',
        '正文',
        'known',
        `${legacyId}.ch0`,
        0,
      );

      // 迁移：登记行按 (pidA, materials/novel.txt) 派生回新 id；B 残骸行进孤儿清扫。
      const result = migrateMaterialProjectIdentity(db);
      expect(result.materialsRenamed).toBe(1);
      expect(result.orphanEntryRowsDeleted).toBe(1);
      expect(materialEntryCount(pidA)).toBeGreaterThan(0); // A 的 chunk 行全部跟随改名保留

      // 败者 B 重新注册 → 自己的新 id（自愈），且不扰动 A 的登记行。
      const resB = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_B },
        'novel.txt',
        EMBED_DEPS,
      );
      expect(resB.outcome).toBe('registered');
      const idB = resB.materialId!;
      expect(idB).not.toBe(legacyId);
      expect(idB).toBe(materialIdFor('project', 'materials/novel.txt', pidB));
      const rows = materialRowsBySourcePath('materials/novel.txt');
      expect(rows.map((r) => r.material_id).sort()).toEqual([idA, idB].sort());
      expect(rows.find((r) => r.material_id === idA)!.project_id).toBe(pidA);
    });
  },
);
