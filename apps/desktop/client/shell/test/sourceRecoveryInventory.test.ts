/**
 * task2 source lifecycle（S8/S9，2026-10-21）：恢复清单投影 + 固定来源清单测试（真 db）。
 *
 * 覆盖（ACS7/ACS8）：
 *   - 恢复清单：F8 五资产类 + rebuildable-derived 按 pathway 拆条；计数与真库行一致；
 *     跨项目零串计（A 的行不计入 B 的清单，F1）；files-only-migration 场景注记
 *     （注册 + 有章正文 + 机器 DB 零行）；delete-pending 注记；一致备份注记恒在；
 *     未注册 → 类型化错误（不按路径猜归属）。
 *   - 作品清单：锁感知捕获；refs 与盘/db 事实一致（章 sha 复算对拍）；craft/creative/
 *     generation 枚举完整；**fail-closed**（chapters 目录不可读 → 整清单失败，不静默缺章）；
 *     捕获后改稿 → validateExpectedSources 复核 revision-changed（导出门语义——快照不因
 *     拍了就永远真）。
 *   - 全局车道清单：全局材料 + craft 枚举；craft 缺 content_hash → bare ref（无 clock/revision
 *     对）如实列入；三 schema parse 全通过（契约一致性单测锚）。
 *
 * mirror worldGenerationPublication.test.ts：TEST_HOME + os.homedir mock + electron mock +
 * modelGatewayIpc mock + better-sqlite3 ABI gate（plain-Node skip）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  globalLaneSourceManifestSchema,
  sourceRecoveryInventorySchema,
  workSourceManifestSchema,
  type WorldGenerationAxisOutcomes,
  type WorldGenerationWrite,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-source-recovery',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');
const PROJECT_B = path.join(TEST_HOME, 'proj-b');
const PROJECT_UNREGISTERED = path.join(TEST_HOME, 'proj-unregistered');
const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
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
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  publishWorldGeneration,
  recordWorldGenerationAttempt,
} from '../main/db/worldStateRepository';
import {
  buildSourceRecoveryInventory,
  captureGlobalLaneSourceManifest,
  captureWorkSourceManifest,
  reconcileProjectSources,
  validateExpectedSources,
} from '../main/fs/sourceObserver';
import { rmBestEffort } from './rmBestEffort';

// This owned manifest check requires the real database; no optional native-family skip.

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}

function writeChapter(dir: string, chapterId: string, content: string): void {
  const full = path.join(dir, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

/** 直插一行材料登记（列形态见 closure_material DDL；绕过 ingest——清单测试只需行存在）。 */
function insertMaterialRow(
  materialId: string,
  scope: 'project' | 'global',
  projectId: string | null,
  status: string,
  contentHash: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_material
         (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json,
          chapters_json, content_hash, char_count, status)
       VALUES (?, ?, ?, 'prose', ?, ?, 'txt', '{}', '{}', '[]', ?, 1, ?)`,
    )
    .run(
      materialId,
      scope,
      projectId,
      materialId,
      `materials/${materialId}.txt`,
      contentHash,
      status,
    );
}

function insertCraftRow(craftId: string, contentHash: string | null): void {
  getDb()
    .prepare(
      'INSERT INTO closure_craft_entry (craft_id, craft_type, name, body_text, content_hash) VALUES (?, ?, ?, ?, ?)',
    )
    .run(craftId, 'craft_md', craftId, `body-${craftId}`, contentHash);
}

function insertChapterChunkRow(entryId: string, projectId: string): void {
  getDb()
    .prepare(
      "INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text) VALUES (?, ?, 'chunk', 'chapter', ?, ?)",
    )
    .run(entryId, projectId, entryId, 'chapter-body');
}

function insertMaterialChunkRow(entryId: string, projectId: string): void {
  getDb()
    .prepare(
      // source_kind 钉生产写入面 materialIndexer MATERIAL_SOURCE_KIND='material'（CR-10-17-source-
      // lifecycle-integrity-12：原 helper 与原查询同错用 'material_chunk'——全局车道 closure_craft_entry
      // 的 kind，closure_entry 项目车道恒为 0，互相凑绿掩盖了清单对真库行恒报 0 的缺陷）。
      "INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text) VALUES (?, ?, 'chunk', 'material', ?, ?)",
    )
    .run(entryId, projectId, entryId, 'material-body');
}

function insertMentionRow(projectId: string, episodeId: string, entryId: string): void {
  getDb()
    .prepare(
      "INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, source) VALUES (?, ?, ?, 'present', 'full')",
    )
    .run(projectId, episodeId, entryId);
}

function insertChapterSummaryRow(projectId: string, episodeId: string): void {
  getDb()
    .prepare(
      'INSERT INTO closure_chapter_summary (project_id, episode_id, summary, patch_rowid_high) VALUES (?, ?, ?, 0)',
    )
    .run(projectId, episodeId, `summary-${episodeId}`);
}

function insertAmendmentPatch(projectId: string, sliceId: string): void {
  getDb()
    .prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
       VALUES (?,?,?,?,?,'replace',?, 'physical', 'amendment')`,
    )
    .run(randomUUID(), sliceId, projectId, 'character:shen-yan', '/hp', JSON.stringify(1));
}

/** 单 slice + 1 derived patch + 1 subject 的合法 write（mirror worldGenerationPublication fixture）。 */
function makeWrite(episodeId: string, storyTime: number): WorldGenerationWrite {
  return {
    slice: { id: `${episodeId}:${storyTime}`, storyTime, title: `t${storyTime}`, episodeId },
    patches: [
      { subjectId: 'character:shen-yan', path: '/hp', op: 'replace', value: 100, axis: 'physical' },
    ],
    subjects: [
      { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: storyTime },
    ],
  };
}

function succeededAxes(): WorldGenerationAxisOutcomes {
  return {
    physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  };
}

describe('sourceRecoveryInventory + source manifests (S8/S9, real db)', () => {
  let registryA = '';
  let workAId = '';

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    for (const [dir, name] of [
      [PROJECT_A, 'RecA'],
      [PROJECT_B, 'RecB'],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      const doc = createEmptyProjectDocument(name, 'novel');
      saveProject(dir, doc);
      if (dir === PROJECT_A) workAId = doc.meta.id;
      ensureProject({
        name,
        type: 'novel',
        localFingerprint: path.resolve(dir),
        path: path.resolve(dir),
      });
    }
    // 有 project.yaml 但未注册：身份闸负样本（resolveProjectSource 第一道 getProject 即拒）。
    mkdirSync(PROJECT_UNREGISTERED, { recursive: true });
    saveProject(PROJECT_UNREGISTERED, createEmptyProjectDocument('Unreg', 'novel'));
    registryA = getProject(path.resolve(PROJECT_A))!.projectId;
    getDb();
  });
  afterAll(clean);

  beforeEach(() => {
    const resources = path.join(TEST_HOME, 'owned-bundled-resources');
    mkdirSync(path.join(resources, 'craft-kb'), { recursive: true });
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
    for (const table of [
      'closure_mention_signals',
      'closure_mention',
      'closure_source_observation',
      'closure_entry',
      'closure_chapter_summary',
      'closure_craft_entry',
      'closure_material',
      'closure_world_patch',
      'closure_world_slice',
      'closure_world_subject',
      'closure_world_checkpoint',
      'closure_world_generation',
    ]) {
      getDb().exec(`DELETE FROM ${table}`);
    }
    rmSync(path.join(PROJECT_A, 'chapters'), { recursive: true, force: true });
    rmSync(path.join(PROJECT_A, '.closure'), { recursive: true, force: true });
  });
  afterEach(() => {
    if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
    else Reflect.deleteProperty(process, 'resourcesPath');
  });

  it('空项目基线：五资产类 + 五 pathway 拆条齐备、零计数 present=false、契约 parse 通过', () => {
    const inventory = buildSourceRecoveryInventory(PROJECT_A);
    expect(inventory).not.toHaveProperty('error');
    if ('error' in inventory) return;
    expect(inventory.work).toEqual({
      namespace: 'project',
      workId: workAId,
      registryId: registryA,
    });

    // 4 个非派生类 + 5 个 pathway 拆条（world-backfill / material-reindex / chapter-chunk-reindex /
    // mention-rebuild / observation-reconcile）——固定顺序，消费方不猜分组。
    expect(inventory.assets.map((a) => `${a.assetClass}:${a.rebuildPathway}`)).toEqual([
      'project-files-git:not-rebuildable',
      'manual-curation:not-rebuildable',
      'native-runtime:not-rebuildable',
      'drafts-sessions:not-rebuildable',
      'rebuildable-derived:world-backfill',
      'rebuildable-derived:material-reindex',
      'rebuildable-derived:chapter-chunk-reindex',
      'rebuildable-derived:mention-rebuild',
      'rebuildable-derived:observation-reconcile',
    ]);
    const byClass = new Map(
      inventory.assets.map((a) => [`${a.assetClass}:${a.rebuildPathway}`, a]),
    );
    expect(byClass.get('project-files-git:not-rebuildable')!.counts).toEqual({ chapters: 0 });
    expect(byClass.get('manual-curation:not-rebuildable')!.present).toBe(false);
    expect(byClass.get('manual-curation:not-rebuildable')!.counts).toEqual({
      materialRegistryRows: 0,
      deletePendingRows: 0,
      amendmentPatches: 0,
    });
    expect(byClass.get('native-runtime:not-rebuildable')!.present).toBe(false);
    expect(byClass.get('drafts-sessions:not-rebuildable')!.present).toBe(false);
    for (const key of [
      'rebuildable-derived:world-backfill',
      'rebuildable-derived:material-reindex',
      'rebuildable-derived:chapter-chunk-reindex',
      'rebuildable-derived:mention-rebuild',
      'rebuildable-derived:observation-reconcile',
    ]) {
      expect(byClass.get(key)!.present).toBe(false);
    }
    // 契约一致性：清单整体 parse 通过（strictObject——多余键/缺键即红）。
    expect(() => sourceRecoveryInventorySchema.parse(inventory)).not.toThrow();
    // 一致备份注记恒在（F8：无跨文件/SQLite/Git 原子事务）。
    expect(inventory.scenarioNotes[0]).toContain('projects.db');
    // 空项目（无章正文）不触发 files-only-migration 注记。
    expect(inventory.scenarioNotes.some((n) => n.includes('仅文件迁机'))).toBe(false);
  });

  it('有据计数：真库行 ↔ 各资产 counts 一一对应；delete-pending 注记；runs.sqlite/.closure 在场', () => {
    writeChapter(PROJECT_A, 'ch-1', '# 第一章\n沈砚醒来。');
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20)], succeededAxes());
    const sliceId = `ep-1:20`;
    insertAmendmentPatch(registryA, sliceId);
    insertMaterialRow('mat-a-ready00001', 'project', registryA, 'ready', sha('mat-a'));
    insertMaterialRow('mat-a-pending001', 'project', registryA, 'delete-pending', sha('mat-a2'));
    insertChapterChunkRow(`${registryA}:ch-1#c0`, registryA);
    insertMaterialChunkRow(`${registryA}:mat-a-ready00001.ch0#c0`, registryA);
    insertMentionRow(registryA, 'ep-1', 'character:shen-yan');
    insertChapterSummaryRow(registryA, 'ep-1');
    mkdirSync(path.join(PROJECT_A, '.closure', 'runtime'), { recursive: true });
    writeFileSync(
      path.join(PROJECT_A, '.closure', 'runtime', 'pi-durable.sqlite'),
      'durable-runs-dummy',
      'utf-8',
    );
    const reconcile = reconcileProjectSources(PROJECT_A);
    expect(reconcile).not.toHaveProperty('error');

    const inventory = buildSourceRecoveryInventory(PROJECT_A);
    if ('error' in inventory) throw new Error(`unexpected error: ${inventory.error}`);
    const byClass = new Map(
      inventory.assets.map((a) => [`${a.assetClass}:${a.rebuildPathway}`, a]),
    );
    expect(byClass.get('project-files-git:not-rebuildable')!.counts).toEqual({ chapters: 1 });
    expect(byClass.get('manual-curation:not-rebuildable')!.counts).toEqual({
      materialRegistryRows: 2,
      deletePendingRows: 1,
      amendmentPatches: 1,
    });
    expect(byClass.get('manual-curation:not-rebuildable')!.present).toBe(true);
    expect(byClass.get('native-runtime:not-rebuildable')!.counts).toEqual({ piDurableSqlite: 1 });
    expect(byClass.get('native-runtime:not-rebuildable')!.present).toBe(true);
    expect(byClass.get('drafts-sessions:not-rebuildable')!.counts).toEqual({ orisonDir: 1 });
    expect(byClass.get('rebuildable-derived:world-backfill')!.counts).toEqual({
      worldSlices: 1,
      worldGenerationsPublished: 1,
      worldGenerationsFailed: 0,
      chapterSummaries: 1,
    });
    expect(byClass.get('rebuildable-derived:material-reindex')!.counts).toEqual({
      materialChunks: 1,
    });
    expect(byClass.get('rebuildable-derived:chapter-chunk-reindex')!.counts).toEqual({
      chapterChunks: 1,
    });
    expect(byClass.get('rebuildable-derived:mention-rebuild')!.counts).toEqual({ mentions: 1 });
    expect(
      byClass.get('rebuildable-derived:observation-reconcile')!.counts.observations,
    ).toBeGreaterThan(0);
    expect(() => sourceRecoveryInventorySchema.parse(inventory)).not.toThrow();

    // delete-pending 场景注记（挂起行不是完成态——迁移快照警示）。
    expect(inventory.scenarioNotes.some((n) => n.includes('delete-pending'))).toBe(true);
    // 有机器行 → files-only-migration 注记不出现。
    expect(inventory.scenarioNotes.some((n) => n.includes('仅文件迁机'))).toBe(false);

    // 跨项目零串计（F1）：B 的清单看不到 A 的行。
    const inventoryB = buildSourceRecoveryInventory(PROJECT_B);
    if ('error' in inventoryB) throw new Error(`unexpected error: ${inventoryB.error}`);
    const bManual = inventoryB.assets.find((a) => a.assetClass === 'manual-curation')!;
    expect(bManual.counts).toEqual({
      materialRegistryRows: 0,
      deletePendingRows: 0,
      amendmentPatches: 0,
    });
    const bWorld = inventoryB.assets.find((a) => a.rebuildPathway === 'world-backfill')!;
    expect(bWorld.counts).toEqual({
      worldSlices: 0,
      worldGenerationsPublished: 0,
      worldGenerationsFailed: 0,
      chapterSummaries: 0,
    });
  });

  it('files-only-migration 场景：注册 + 有章正文 + 机器 DB 零行 → 如实注记人工数据不随文件迁移', () => {
    writeChapter(PROJECT_A, 'ch-only', '# 仅有文件\n机器 DB 无本项目行。');
    const inventory = buildSourceRecoveryInventory(PROJECT_A);
    if ('error' in inventory) throw new Error(`unexpected error: ${inventory.error}`);
    const note = inventory.scenarioNotes.find((n) => n.includes('仅文件迁机'));
    expect(note).toBeDefined();
    expect(note!).toContain('人工策展元数据不随文件迁移');
  });

  it('身份闸：未注册项目 → 类型化错误（work-unregistered），不按路径猜归属', () => {
    const inventory = buildSourceRecoveryInventory(PROJECT_UNREGISTERED);
    expect(inventory).toHaveProperty('error', 'work-unregistered');
    // 全局车道清单不受影响（无身份闸需求——global lane 无项目归属）。
    expect(captureGlobalLaneSourceManifest().materials).toEqual([]);
  });

  it('作品清单：捕获 refs 与盘/db 事实一致（章 sha 复算对拍）；契约 parse 通过', async () => {
    writeChapter(PROJECT_A, 'ch-1', '# 第一章\n沈砚醒来。');
    writeChapter(PROJECT_A, 'ch-2', '# 第二章\n风暴将至。');
    insertMaterialRow('mat-a-ready00002', 'project', registryA, 'ready', sha('mat-manifest'));
    publishWorldGeneration(
      registryA,
      'ep-manifest',
      [makeWrite('ep-manifest', 20)],
      succeededAxes(),
    );
    // producer-proof（Outcome 2）：失败/拒绝尝试是 attempt history——不进成功源清单。已发布代
    // 之后再失败一次（gen2 failed）不改 manifest 事实；仅有未发布尝试的章整体缺席。
    recordWorldGenerationAttempt(registryA, 'ep-manifest', succeededAxes(), 'failed', {
      detail: 'late axis failure',
    });
    publishWorldGeneration(
      registryA,
      'ep-published-2',
      [makeWrite('ep-published-2', 20)],
      succeededAxes(),
    );
    recordWorldGenerationAttempt(registryA, 'ep-only-failed', succeededAxes(), 'rejected', {
      detail: 'basis drift',
    });

    const manifest = await captureWorkSourceManifest(PROJECT_A);
    expect(manifest).not.toHaveProperty('error');
    if ('error' in manifest) return;
    expect(manifest.work).toEqual({ namespace: 'project', workId: workAId, registryId: registryA });
    expect(manifest.projectDocument).toMatchObject({
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
    });
    expect([...manifest.chapters].sort((a, b) => a.sourceId.localeCompare(b.sourceId))).toEqual([
      expect.objectContaining({
        domain: 'chapter-file',
        sourceId: 'ch-1',
        clock: 'chapter-file-sha',
        // sha 复算对拍：readChapterBytes 字节窗哈希 = 测试侧同内容 utf-8 sha256（文件 < 窗口上限，
        // 全字节进哈希）。
        revision: sha('# 第一章\n沈砚醒来。'),
      }),
      expect.objectContaining({
        domain: 'chapter-file',
        sourceId: 'ch-2',
        revision: sha('# 第二章\n风暴将至。'),
      }),
    ]);
    expect(manifest.materials).toEqual([
      expect.objectContaining({
        domain: 'material',
        sourceId: 'mat-a-ready00002',
        clock: 'material-content-hash',
        revision: sha('mat-manifest'),
      }),
    ]);
    // 成功源清单只含 published 代（revision 带 :published 后缀）；ep-only-failed（仅 rejected
    // 尝试）与 ep-manifest 的 gen2 failed 不进清单。
    expect(manifest.worldGenerations).toEqual([
      expect.objectContaining({
        domain: 'world-generation',
        sourceId: 'ep-manifest',
        clock: 'source-generation',
        revision: '1:published',
      }),
      expect.objectContaining({
        domain: 'world-generation',
        sourceId: 'ep-published-2',
        clock: 'source-generation',
        revision: '1:published',
      }),
    ]);
    // creative fields 全枚举（contract 单源 creativeFieldKeys 数量级对拍）。
    expect(manifest.creativeFields.length).toBeGreaterThan(0);
    expect(
      manifest.creativeFields.every(
        (ref) => ref.domain === 'creative-field' && ref.clock === 'creative-field-version',
      ),
    ).toBe(true);
    expect(() => workSourceManifestSchema.parse(manifest)).not.toThrow();
  });

  it('作品清单 fail-closed：chapters 目录不可读 → 整清单类型化失败（不静默缺章）', async () => {
    writeChapter(PROJECT_A, 'ch-ok', '# 正常章');
    // 用同名文件占位 chapters 目录 → readdirSync ENOTDIR。
    rmSync(path.join(PROJECT_A, 'chapters'), { recursive: true, force: true });
    writeFileSync(path.join(PROJECT_A, 'chapters'), 'not-a-dir', 'utf-8');
    const manifest = await captureWorkSourceManifest(PROJECT_A);
    expect(manifest).toHaveProperty('error', 'read-failed');
    // 恢复目录形态（后续用例不受污染）。
    rmSync(path.join(PROJECT_A, 'chapters'), { force: true });
  });

  it('捕获后改稿 → validateExpectedSources 复核 revision-changed（导出门：快照不因拍了就永远真）', async () => {
    writeChapter(PROJECT_A, 'ch-export', '# 初稿\n沈砚登上甲板。');
    const manifest = await captureWorkSourceManifest(PROJECT_A);
    if ('error' in manifest) throw new Error('manifest capture failed');
    const refs = [manifest.projectDocument, ...manifest.chapters];
    // 捕获时点复核：全部仍 current。
    const before = await validateExpectedSources({ projectPath: PROJECT_A, expected: refs });
    expect(before.every((r) => r.ok)).toBe(true);
    // 导出中外改：章文件重写 → 该 ref revision-changed（旧快照不得冒充最新）。
    writeChapter(PROJECT_A, 'ch-export', '# 改稿\n沈砚跃入海中。');
    const after = await validateExpectedSources({ projectPath: PROJECT_A, expected: refs });
    const drifted = after.filter((r) => !r.ok);
    expect(drifted).toHaveLength(1);
    expect(drifted[0]!).toMatchObject({
      drift: 'revision-changed',
      expected: expect.objectContaining({ sourceId: 'ch-export' }),
    });
  });

  it('全局车道清单：全局材料 + craft 枚举；craft 缺 content_hash → bare ref（无 clock/revision 对）', () => {
    insertMaterialRow('mat-global-00001', 'global', null, 'ready', sha('global-mat'));
    insertCraftRow('craft-hashed0001', sha('craft-h'));
    insertCraftRow('craft-bare000001', null);

    const manifest = captureGlobalLaneSourceManifest();
    expect(manifest.materials).toEqual([
      expect.objectContaining({
        work: { namespace: 'global' },
        domain: 'material',
        sourceId: 'mat-global-00001',
        clock: 'material-content-hash',
        revision: sha('global-mat'),
      }),
    ]);
    const hashed = manifest.crafts.find((c) => c.sourceId === 'craft-hashed0001')!;
    expect(hashed).toMatchObject({
      domain: 'craft',
      clock: 'craft-content-hash',
      revision: sha('craft-h'),
    });
    const bare = manifest.crafts.find((c) => c.sourceId === 'craft-bare000001')!;
    expect(bare.clock).toBeUndefined();
    expect(bare.revision).toBeUndefined();
    expect(() => globalLaneSourceManifestSchema.parse(manifest)).not.toThrow();
  });
});
