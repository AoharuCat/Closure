/**
 * task2 source lifecycle（S7/ACS6，2026-10-21）：材料删除补偿（delete-pending 生命周期）+
 * 同mtime换内容核验 + 修复failed源重新发现——materialIndexer 真 db 面。
 *
 * 复活向量（本文件钉死的缺陷合同）：materials:delete 的 unlink 因 Windows 文件占用失败时，
 * 旧行为照样清登记行 → 原件仍在 → watcher/backfill 重新登记 = 用户删了的材料静默复活。
 * 修复 = 行保留置 delete-pending（持久删除意图），四个补偿入口（register/reindex 门、
 * backfill 步骤1、watcher start sweep——sweep 接线在 materialWatcher.test.ts，IPC 面在
 * materialIpc.test.ts）重试 unlink；两文件都消失才清行；行在即路径身份阻止重登记。
 *
 * 「锁文件」合成手法：materials/ 下同名**目录**冒充被占原件——`rmSync(file, {force:true})`
 * 对目录真抛 ERR_FS_EISDIR/EPERM（真 fs 错误，零 mock）；解除占用 = 目录递归删。
 *
 * producer-proof 轮（2026-10-21 Outcome 1）：unlink 资格凭据 = **受理删除边界**捕获的
 * delete_proof_json（captureMaterialDeleteProof → setMaterialDeletePending 第二参；两侧字节
 * 指纹 + 车道根 realpath）。补偿只按证明落地：缺席证明 / 指纹相等 unlink；替换字节（含
 * 「捕获时缺席之后来者」）、外来登记占用、车道根重指（junction/symlink）、legacy 无证明
 * 挂起行 → 一律存活 + 诚实挂起。外来占用行经直插（`.derived` 路径不可经 ingest 进件——
 * normalizeMaterialRelPath 拒 dot 段——故该形态只可能来自 legacy/外部写入，正是原裸串比较
 * 缺陷的真实形态）。
 *
 * mirror materialProjectIsolation.test.ts：TEST_HOME + os.homedir mock + electron mock +
 * modelGatewayIpc mock + better-sqlite3 ABI gate。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-material-delete-compensation',
);
const PROJECT_A = path.join(TEST_HOME, 'work-dc');

// home 单源 = os.homedir()：真 ~/.orison 零触碰（mirror materialProjectIsolation.test）。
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
import {
  backfillMaterials,
  captureMaterialDeleteProof,
  completePendingMaterialDeletion,
  getMaterialRow,
  hashSourceFileBytes,
  registerMaterial,
  reindexMaterial,
  setMaterialDeletePending,
} from '../main/db/materialIndexer';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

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
function chapteredNovel(marker: string): string {
  const numerals = ['一', '二', '三', '四'];
  return Array.from({ length: 4 }, (_, i) => {
    return `第${numerals[i]}章 风起之${i}\n\n${(marker + '墨').repeat(60)}。\n\n${(marker + '雨').repeat(60)}。`;
  }).join('\n\n');
}

const LANE = { scope: 'project', projectDir: PROJECT_A } as const;

function sourceAbs(): string {
  return path.join(PROJECT_A, 'materials', 'novel.txt');
}

function derivedAbs(): string {
  return path.join(PROJECT_A, 'materials', '.derived', 'novel.md');
}

describe.skipIf(!sqliteUsable)('材料删除补偿（task2 S7/ACS6——materialIndexer 真实面）', () => {
  let pidA = '';
  let globalOwner: BoundTestGlobalMaterialOwner | undefined;

  beforeAll(async () => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PROJECT_A, { recursive: true });
    saveProject(PROJECT_A, createEmptyProjectDocument('DelComp', 'novel'));
    ensureProject({
      name: 'DelComp',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_A),
      path: path.resolve(PROJECT_A),
    });
    pidA = getProject(path.resolve(PROJECT_A))!.projectId;
    expect(pidA).toBeTruthy();
    getDb();
    globalOwner = await bindTestGlobalMaterialOwner(TEST_HOME);
  });
  afterAll(async () => {
    await globalOwner?.close();
    globalOwner = undefined;
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
  });

  beforeEach(() => {
    const db = getDb();
    db.exec('DELETE FROM closure_material');
    db.exec("DELETE FROM closure_entry WHERE source_kind='material'");
    db.exec("DELETE FROM closure_craft_entry WHERE source_kind='material_chunk'");
    if (isSqliteVecAvailable()) {
      const ids = db.prepare('SELECT vector_id AS id FROM entry_vec').all() as Array<{
        id: string;
      }>;
      const del = db.prepare('DELETE FROM entry_vec WHERE vector_id=?');
      for (const { id } of ids) del.run(id);
    }
    rmSync(path.join(PROJECT_A, 'materials'), { recursive: true, force: true });
  });

  /** 登记一份真材料 + 把原件换成「被占」目录形态（rmSync 单文件删法真抛）。
   *
   * 受理删除边界（producer-proof 轮）：materialIpc deleteMaterial 在 unlink 尝试**前**
   * captureMaterialDeleteProof，证明与挂起意图一并持久（setMaterialDeletePending 第二参）。
   * 此处按真实顺序合成同一边界：文件仍在场时取证 → 锁形替换 → 带证明挂起。 */
  async function registerThenLock(): Promise<string> {
    mkdirSync(path.dirname(sourceAbs()), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('甲'), 'utf-8');
    const pr = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    expect(pr.outcome).toBe('registered');
    const materialId = pr.materialId!;
    expect(getMaterialRow(materialId)?.status).toBe('ready');
    const proof = captureMaterialDeleteProof(materialId); // unlink 前取证（受理边界）
    expect(proof).not.toBeNull();
    rmSync(sourceAbs());
    mkdirSync(sourceAbs()); // 同名目录 = 锁文件替身
    setMaterialDeletePending(materialId, proof); // materialIpc unlink 失败分支的等价落点
    return materialId;
  }

  /** 直插外来登记行（`.derived` 路径不可经 ingest 进件——normalizeMaterialRelPath 拒 dot 段
   * ——该形态只可能来自 legacy/外部写入，正是原裸串比较缺陷的真实行形态）；最小必填列集。 */
  function insertForeignMaterialRow(
    materialId: string,
    scope: 'project' | 'global',
    projectId: string | null,
    sourcePath: string,
  ): void {
    getDb()
      .prepare(
        `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format,
           provenance_json, quality_json, chapters_json, content_hash, char_count, status)
         VALUES (?, ?, ?, 'prose', 'foreign', ?, 'md', '{}', '{}', '[]', 'sha256:foreign', 0, 'ready')`,
      )
      .run(materialId, scope, projectId, sourcePath);
  }

  it('复活向量根治：挂起行 + 原件被占 → register/reindex 门与 backfill 都保持挂起不复活', async () => {
    const materialId = await registerThenLock();
    const before = getMaterialRow(materialId)!;
    expect(before.status).toBe('delete-pending');

    // ① register 门：不进 ingest（contentHash 不变 = 零重解析），不复活成 ready。
    const reg = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    expect(reg).toEqual({ outcome: 'delete-pending', materialId });
    const afterReg = getMaterialRow(materialId)!;
    expect(afterReg.status).toBe('delete-pending');
    expect(afterReg.contentHash).toBe(before.contentHash);

    // ② reindex 门：不为「仍在的原件」重建 chunk。
    const re = await reindexMaterial(materialId);
    expect(re).toEqual({ outcome: 'delete-pending', chunkCount: 0 });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

    // ③ backfill 步骤1：补偿重试（目录仍抛）→ 未完成不入 orphaned，行保持挂起。
    const bf1 = await backfillMaterials(LANE, EMBED_DEPS);
    expect(bf1).toEqual({ registered: 0, skipped: 0, orphaned: 0 });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // 原件（目录）未被误删也未触发新登记——「删了的材料不复活」的可观测面。
    expect(statSync(sourceAbs()).isDirectory()).toBe(true);

    // 解除占用（目录递归删；派生 .md 一并清）→ register 门完成补偿 → orphaned + 行清。
    rmSync(sourceAbs(), { recursive: true });
    rmSync(derivedAbs(), { force: true });
    const reg2 = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    expect(reg2).toEqual({ outcome: 'orphaned', materialId });
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('完成判定双文件：原件已消失但派生仍被占 → 保持挂起；两文件都消失才完成', async () => {
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true }); // 原件解除（消失）
    rmSync(derivedAbs(), { force: true });
    mkdirSync(derivedAbs()); // 派生换成被占目录形态

    const once = completePendingMaterialDeletion(materialId);
    expect(once).toEqual({
      completed: false,
      materialId,
      sourceRemoved: true,
      derivedRemoved: false,
    });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

    rmSync(derivedAbs(), { recursive: true });
    const done = completePendingMaterialDeletion(materialId);
    expect(done).toEqual({
      completed: true,
      materialId,
      sourceRemoved: true,
      derivedRemoved: true,
    });
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('root 裁决 2026-10-21：挂起路径上的替换字节受保护——指纹不等 → 存活 + 挂起（tombstone）不复活不完成', async () => {
    const materialId = await registerThenLock();
    // 解除「目录占用」后换上**不同内容**的真文件（外部复生形态）。
    rmSync(sourceAbs(), { recursive: true });
    const replacement = chapteredNovel('乙');
    writeFileSync(sourceAbs(), replacement, 'utf-8');
    rmSync(derivedAbs(), { force: true });

    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    // 替换字节一字不动地存活 + 行 durable 挂起（删除意图 ≠ 授权删除换上的新内容）。
    expect(existsSync(sourceAbs())).toBe(true);
    expect(readFileSync(sourceAbs(), 'utf-8')).toBe(replacement);
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // register 门仍拒（路径身份挂起 = 复活不可达），补偿见替换字节 → 未完成。
    const reg = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    expect(reg).toEqual({ outcome: 'delete-pending', materialId });
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

    // 用户自行处置受保护字节（移走）→ 缺席证明 → 完成路径恢复。
    rmSync(sourceAbs());
    const done = completePendingMaterialDeletion(materialId);
    expect(done?.completed).toBe(true);
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('root 裁决 2026-10-21：指纹相等的复生件 = 受理原件仍在 → 删除意图对它落地（unlink + 完成）', async () => {
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('甲'), 'utf-8'); // 同字节复生（Git 恢复原内容形态）
    rmSync(derivedAbs(), { force: true });
    const done = completePendingMaterialDeletion(materialId);
    expect(done?.completed).toBe(true);
    expect(getMaterialRow(materialId)).toBeNull();
    expect(existsSync(sourceAbs())).toBe(false);
  });

  it('producer-proof 轮：legacy 无证明挂起行（无 delete_proof_json）+ 在场真文件 → 诚实未决（不假定同一性，不删不完成）', async () => {
    const materialId = await registerThenLock();
    getDb()
      .prepare(
        'UPDATE closure_material SET source_byte_hash = NULL, delete_proof_json = NULL WHERE material_id = ?',
      )
      .run(materialId);
    rmSync(sourceAbs(), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('乙'), 'utf-8');
    rmSync(derivedAbs(), { force: true });
    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    expect(existsSync(sourceAbs())).toBe(true);
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
  });

  it('producer-proof Outcome 1：派生镜像替换字节 → 存活 + 挂起（结构性归属不再豁免派生侧）', async () => {
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true }); // 原件解除（缺席证明侧）
    const replacementDerived = '# 外来换上的派生内容\n';
    writeFileSync(derivedAbs(), replacementDerived, 'utf-8'); // 派生路径换字节
    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    expect(readFileSync(derivedAbs(), 'utf-8')).toBe(replacementDerived); // 替换字节一字不动
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // 换回捕获时的字节（用户自证同源形态）→ 证明成立 → 意图落地完成。
    rmSync(derivedAbs());
    const done = completePendingMaterialDeletion(materialId);
    expect(done?.completed).toBe(true);
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('producer-proof Outcome 1：project 车道外来登记占用派生路径（materials/ 前缀归一比较）→ 外来文件存活', async () => {
    const materialId = await registerThenLock();
    // 外来登记行：project 车道 source_path 存 schema 约定的 `materials/` 前缀形态，指向 A 的
    // 派生路径。旧裸串比较（'materials/.derived/novel.md' !== '.derived/novel.md'）永不命中
    // ——本项目真实外来文件删除风险；归一比较（laneComparableRel 剥前缀）命中 → 存活。
    insertForeignMaterialRow('mat-foreignproj01', 'project', pidA, 'materials/.derived/novel.md');
    rmSync(sourceAbs(), { recursive: true }); // 原件消失（缺席证明）
    // 派生在场且指纹与捕获一致——但路径已被外来登记占用 → 外来文件，不删。
    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    expect(existsSync(derivedAbs())).toBe(true);
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // 外来登记退场 → 占用解除 → 证明成立的派生侧落地、完成。
    getDb().prepare("DELETE FROM closure_material WHERE material_id = 'mat-foreignproj01'").run();
    const done = completePendingMaterialDeletion(materialId);
    expect(done?.completed).toBe(true);
    expect(getMaterialRow(materialId)).toBeNull();
    expect(existsSync(derivedAbs())).toBe(false);
  });

  it('producer-proof Outcome 1：global 车道外来登记占用派生路径（裸 source_path 比较口径）→ 外来文件存活', async () => {
    const globalRoot = path.join(TEST_HOME, '.closure', 'materials');
    mkdirSync(globalRoot, { recursive: true });
    const gSource = path.join(globalRoot, 'g-novel.txt');
    const gDerived = path.join(globalRoot, '.derived', 'g-novel.md');
    rmSync(gSource, { force: true });
    rmSync(gDerived, { force: true });
    try {
      writeFileSync(gSource, chapteredNovel('庚'), 'utf-8');
      const pr = await registerMaterial({ scope: 'global' }, 'g-novel.txt', {
        ...EMBED_DEPS,
        globalCapture: globalOwner!.captureAuthorization(),
      });
      expect(pr.outcome).toBe('registered');
      const materialId = pr.materialId!;
      const proof = captureMaterialDeleteProof(materialId); // 受理边界：两侧在场
      expect(proof).not.toBeNull();
      expect(proof!.derivedSha256).not.toBeNull();
      rmSync(gSource);
      setMaterialDeletePending(materialId, proof);
      // global 车道外来行：source_path 裸形态（无 materials/ 前缀）直接命中比较口径。
      insertForeignMaterialRow('mat-foreignglob01', 'global', null, '.derived/g-novel.md');
      const once = completePendingMaterialDeletion(materialId);
      expect(once?.completed).toBe(false);
      expect(existsSync(gDerived)).toBe(true); // 外来占用的派生存活
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    } finally {
      rmSync(gSource, { force: true });
      rmSync(gDerived, { force: true });
    }
  });

  it('producer-proof Outcome 1：车道根重指（materials 根自身变 junction）→ 两侧存活（先查车道根本身，非仅 fileReal）', async () => {
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true }); // 原件消失（该侧本可缺席证明完成）
    const realMaterials = path.join(path.dirname(PROJECT_A), 'work-dc-materials-real');
    const materialsDir = path.join(PROJECT_A, 'materials');
    renameSync(materialsDir, realMaterials); // 真目录挪走
    symlinkSync(realMaterials, materialsDir, 'junction'); // 根自身重指（junction 免特权）
    try {
      const once = completePendingMaterialDeletion(materialId);
      expect(once?.completed).toBe(false);
      expect(existsSync(derivedAbs())).toBe(true); // 经 junction 仍可见 = 字节仍在且受保护
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    } finally {
      rmSync(materialsDir, { force: true, recursive: true }); // junction = 链接本身（rm 不穿透真目录）
      renameSync(realMaterials, materialsDir);
    }
  });

  it('root post-review 2026-10-21：.derived 被换成车道外 junction → 祖先链非常规，缺席不可证 → 挂起（有证明行 + legacy 无证明行同判）', async () => {
    // review 裁定（root 2026-10-21 post-review）：materialsRoot 常规也拦不住 `.derived` 这层
    // 中间祖先被换成指向车道外空目录的链接——其下的「不存在」观察的不是本车道，不是缺席事实。
    // 有证明行：源侧合格缺席通过，派生侧在祖先链被拦 → 未完成；无证明（legacy）行同判。
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true }); // 源侧解除（该侧本可合格缺席）
    rmSync(derivedAbs(), { force: true });
    const outside = path.join(TEST_HOME, 'outside-derived-empty');
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(outside, { recursive: true });
    const derivedDir = path.dirname(derivedAbs());
    rmSync(derivedDir, { recursive: true, force: true }); // 此刻仍是真目录（含已清空的派生位）
    symlinkSync(outside, derivedDir, 'junction');
    try {
      const proven = completePendingMaterialDeletion(materialId);
      expect(proven).toMatchObject({
        completed: false,
        sourceRemoved: true,
        derivedRemoved: false,
      });
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
      // 车道外目录原样在场（判定不穿透链接——不把「链接目标里没有」当本车道缺席）。
      expect(existsSync(outside)).toBe(true);

      // legacy 无证明行同判：车道根常规但 .derived 祖先重指 → 派生侧仍在祖先链被拦。
      getDb()
        .prepare('UPDATE closure_material SET delete_proof_json = NULL WHERE material_id = ?')
        .run(materialId);
      const legacy = completePendingMaterialDeletion(materialId);
      expect(legacy).toMatchObject({
        completed: false,
        sourceRemoved: true,
        derivedRemoved: false,
      });
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');

      // 解除重指（junction 移除）→ 祖先链恢复常规（ENOENT 中断）→ 两侧合格缺席 → 完成。
      rmBestEffort(derivedDir);
      const done = completePendingMaterialDeletion(materialId);
      expect(done).toEqual({
        completed: true,
        materialId,
        sourceRemoved: true,
        derivedRemoved: true,
      });
      expect(getMaterialRow(materialId)).toBeNull();
    } finally {
      rmBestEffort(derivedDir);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('root post-review 2026-10-21：源路径位悬挂链接 → lstat 命中 symlink ≠ 缺席（旧 existsSync 口径误报）→ spared 挂起', async () => {
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true }); // 解除目录锁
    // 悬挂 junction（win32 junction 创建不校验目标在场）：existsSync=false 但 lstat 命中链接。
    // 合格缺席只认目标位 ENOENT——重指/悬挂观察归保护面。
    symlinkSync(path.join(TEST_HOME, 'definitely-absent-target'), sourceAbs(), 'junction');
    rmSync(derivedAbs(), { force: true });
    try {
      const once = completePendingMaterialDeletion(materialId);
      expect(once).toMatchObject({ completed: false, sourceRemoved: false, derivedRemoved: false });
      expect(lstatSync(sourceAbs()).isSymbolicLink()).toBe(true); // 链接原样（非缺席、非删除）
      expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    } finally {
      try {
        unlinkSync(sourceAbs());
      } catch {
        /* ignore */
      }
      rmBestEffort(sourceAbs());
    }
  });

  it('root post-review 2026-10-21：源路径被外来登记别名占位（./ 归一命中）→ 字节与证明一致也不删；占位退场后意图落地', async () => {
    // 外来占用检查从派生侧推广到双侧（root post-review）：源路径别名 `materials/./novel.txt`
    // 经 laneComparableRel 归一后与本行源路径同一车道位——即便复生字节与受理指纹相等，该路径
    // 上「谁的字节」已不可证 → spared；占位退场后证明成立才落地。
    const materialId = await registerThenLock();
    rmSync(sourceAbs(), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('甲'), 'utf-8'); // 同字节复生（registerThenLock 受理字节 = 甲）
    rmSync(derivedAbs(), { force: true });
    insertForeignMaterialRow('mat-foreign-alias', 'project', pidA, 'materials/./novel.txt');
    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    expect(readFileSync(sourceAbs(), 'utf-8')).toBe(chapteredNovel('甲')); // 同字节也存活（占位 → 归属不可证）
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // 占位退场 → 指纹相等的受理原件证明成立 → 意图落地完成。
    getDb().prepare("DELETE FROM closure_material WHERE material_id = 'mat-foreign-alias'").run();
    const done = completePendingMaterialDeletion(materialId);
    expect(done).toEqual({
      completed: true,
      materialId,
      sourceRemoved: true,
      derivedRemoved: true,
    });
    expect(getMaterialRow(materialId)).toBeNull();
    expect(existsSync(sourceAbs())).toBe(false);
  });

  it('root post-review 2026-10-21：legacy 无证明行 + 两侧合格缺席（车道根/祖先链常规）→ 完成（缺席 ≠ 替换证据）', async () => {
    const materialId = await registerThenLock();
    getDb()
      .prepare('UPDATE closure_material SET delete_proof_json = NULL WHERE material_id = ?')
      .run(materialId);
    rmSync(sourceAbs(), { recursive: true }); // 解除目录锁 → 源位 ENOENT
    rmSync(derivedAbs(), { force: true }); // 派生位 ENOENT（.derived 目录仍常规在场）
    const done = completePendingMaterialDeletion(materialId);
    expect(done).toEqual({
      completed: true,
      materialId,
      sourceRemoved: true,
      derivedRemoved: true,
    });
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('producer-proof Outcome 1：捕获时派生缺席（指纹 null）→ 之后在场即替换件，永不受理删除', async () => {
    mkdirSync(path.dirname(sourceAbs()), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('辛'), 'utf-8');
    const pr = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    const materialId = pr.materialId!;
    rmSync(derivedAbs(), { force: true }); // 受理时派生已不在（真实边界：expectedFingerprint null）
    const proof = captureMaterialDeleteProof(materialId);
    expect(proof).not.toBeNull();
    expect(proof!.derivedSha256).toBeNull(); // 捕获时缺席 ≠ 任何指纹
    rmSync(sourceAbs());
    setMaterialDeletePending(materialId, proof);
    const laterComer = '后来者字节\n';
    writeFileSync(derivedAbs(), laterComer, 'utf-8'); // 捕获后新出现在该路径的文件
    const once = completePendingMaterialDeletion(materialId);
    expect(once?.completed).toBe(false);
    expect(readFileSync(derivedAbs(), 'utf-8')).toBe(laterComer); // 后来者存活
    expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
    // 后来者被（用户）处置 → 缺席 → 完成路径恢复。
    rmSync(derivedAbs());
    const done = completePendingMaterialDeletion(materialId);
    expect(done?.completed).toBe(true);
    expect(getMaterialRow(materialId)).toBeNull();
  });

  it('backfill 完成路径：解锁后步骤1 完成补偿（orphaned 计数 + 行清 + chunk 行清）', async () => {
    const materialId = await registerThenLock();
    const chunkRows = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
      )
      .get(`${materialId}.ch%`) as { n: number };
    expect(chunkRows.n).toBeGreaterThan(0);

    rmSync(sourceAbs(), { recursive: true });
    rmSync(derivedAbs(), { force: true });

    const report = await backfillMaterials(LANE, EMBED_DEPS);
    expect(report).toEqual({ registered: 0, skipped: 0, orphaned: 1 });
    expect(getMaterialRow(materialId)).toBeNull();
    const after = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM closure_entry WHERE source_kind='material' AND chapter_id LIKE ? ESCAPE '\\'",
      )
      .get(`${materialId}.ch%`) as { n: number };
    expect(after.n).toBe(0);
  });

  it('同mtime换内容：mtime 保留的字节级换文击穿快路重登记（legacy 无指纹行保持旧信任）', async () => {
    mkdirSync(path.dirname(sourceAbs()), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('乙'), 'utf-8');
    const pr = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    const materialId = pr.materialId!;
    const hashB = hashSourceFileBytes(sourceAbs());
    const contentHashB = getMaterialRow(materialId)!.contentHash;
    expect(hashB).toBeDefined();
    expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hashB);

    // 换内容 + 有意保留 mtime（rsync -t / robocopy / utimes 真场景）。
    const st = statSync(sourceAbs());
    writeFileSync(sourceAbs(), chapteredNovel('丙'), 'utf-8');
    utimesSync(sourceAbs(), Math.floor(st.atimeMs / 1000), Math.floor(st.mtimeMs / 1000));
    // 快路前置条件仍成立（mtime 未走到派生 .md 之后）而字节已变——快路若仍单轴信任即漏过。
    expect(statSync(sourceAbs()).mtimeMs).toBeLessThanOrEqual(statSync(derivedAbs()).mtimeMs);
    expect(hashSourceFileBytes(sourceAbs())).not.toBe(hashB); // 字节确实变了

    const report = await backfillMaterials(LANE, EMBED_DEPS);
    expect(report).toEqual({ registered: 1, skipped: 0, orphaned: 0 });
    const row = getMaterialRow(materialId)!;
    expect(row.status).toBe('ready');
    expect(row.sourceByteHash).toBe(hashSourceFileBytes(sourceAbs())); // 新字节指纹已落
    expect(row.contentHash).not.toBe(contentHashB); // 归一化内容指纹也换了代（真重摄取）

    // legacy 行（无 source_byte_hash，auditor5 契约）：不再 mtime-only 信任，一次性重证并落新指纹，随后快路收敛。
    getDb()
      .prepare('UPDATE closure_material SET source_byte_hash = NULL WHERE material_id = ?')
      .run(materialId);
    const st2 = statSync(sourceAbs());
    writeFileSync(sourceAbs(), chapteredNovel('乙'), 'utf-8');
    utimesSync(sourceAbs(), Math.floor(st2.atimeMs / 1000), Math.floor(st2.mtimeMs / 1000));
    const report2 = await backfillMaterials(LANE, EMBED_DEPS);
    expect(report2).toEqual({ registered: 1, skipped: 0, orphaned: 0 });
    const row2 = getMaterialRow(materialId)!;
    expect(row2.sourceByteHash).toBe(hashSourceFileBytes(sourceAbs()));
    expect(await backfillMaterials(LANE, EMBED_DEPS)).toEqual({
      registered: 0,
      skipped: 1,
      orphaned: 0,
    });
  });

  it('修复failed源：failed 行源字节已变 → 重新发现；未变 → 退避保持；legacy 无指纹行一次性重证', async () => {
    mkdirSync(path.dirname(sourceAbs()), { recursive: true });
    writeFileSync(sourceAbs(), chapteredNovel('丁'), 'utf-8');
    const pr = await registerMaterial(LANE, 'novel.txt', EMBED_DEPS);
    const materialId = pr.materialId!;
    getDb()
      .prepare("UPDATE closure_material SET status = 'failed' WHERE material_id = ?")
      .run(materialId);
    expect(getMaterialRow(materialId)?.status).toBe('failed');

    // ① 源未变（mtime 字节都未动）→ 退避保持 failed（不重解析）。
    const r1 = await backfillMaterials(LANE, EMBED_DEPS);
    expect(r1).toEqual({ registered: 0, skipped: 1, orphaned: 0 });
    expect(getMaterialRow(materialId)?.status).toBe('failed');

    // ② 源字节已变（换好档；mtime 亦有意保留——证明释放退避靠的是字节核验非 mtime）→ 完整重登记。
    const st = statSync(sourceAbs());
    writeFileSync(sourceAbs(), chapteredNovel('戊'), 'utf-8');
    utimesSync(sourceAbs(), Math.floor(st.atimeMs / 1000), Math.floor(st.mtimeMs / 1000));
    const r2 = await backfillMaterials(LANE, EMBED_DEPS);
    expect(r2).toEqual({ registered: 1, skipped: 0, orphaned: 0 });
    const row2 = getMaterialRow(materialId)!;
    expect(row2.status).toBe('ready'); // failed → 修复后重新发现
    expect(row2.sourceByteHash).toBe(hashSourceFileBytes(sourceAbs()));

    // ③ legacy failed 行（无指纹，auditor5 契约）：不再无限期退避，落完整重登记重证基线一次。
    getDb()
      .prepare(
        "UPDATE closure_material SET status = 'failed', source_byte_hash = NULL WHERE material_id = ?",
      )
      .run(materialId);
    const st3 = statSync(sourceAbs());
    writeFileSync(sourceAbs(), chapteredNovel('己'), 'utf-8');
    utimesSync(sourceAbs(), Math.floor(st3.atimeMs / 1000), Math.floor(st3.mtimeMs / 1000));
    const r3 = await backfillMaterials(LANE, EMBED_DEPS);
    expect(r3).toEqual({ registered: 1, skipped: 0, orphaned: 0 });
    expect(getMaterialRow(materialId)?.status).toBe('ready');
    expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hashSourceFileBytes(sourceAbs()));
  });
});
