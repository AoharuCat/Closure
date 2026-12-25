/**
 * task2 source lifecycle（S3，2026-10-21）：sourceObserver（统一来源观察/对账服务）测试。
 *
 * 覆盖（S3/ACS2 观察面；live 读 + intake 持久 + 资格 + 对账）：
 *   - chapter-file：活读哈希钉死 / current→stale（source-changed 分叉）/ 缺失 → source-not-found
 *     （observe）+ unavailable/source-deleted（qualify）+ source-missing（validate drift）。
 *   - 身份闸（F1）：错 registryId / 错 workId → identity-mismatch；未注册路径 → work-unregistered；
 *     project-document 域 sourceId 守卫；global 命名空间只收 material/craft。
 *   - intake：managed-save / tool-write / external-change 三渠道落库 + latestSourceObservation
 *     「同身份最新一条」；delete 渠道 present:false 往返；未注册 project 观察拒收（throw）。
 *   - 资格：无版本绑定 ref → unverified；validateExpectedSources ok/drift/锁内直行（外层
 *     withProjectLock 不死锁——isProjectLockHeld 直路径）；期望缺 revision → throw。
 *   - 域分发：creative-field（在场/缺席 version-0/不支持字段）、world-projection（空投影可观察）、
 *     material（车道错配 → identity-mismatch）、craft（content_hash 缺 → read-failed）、
 *     research-source（S5 经 bridge 真活读：存储缺席 read-failed）、chapter-summary（S5 生成账
 *     活读：无行 source-not-found）、world-generation（S4 生成账
 *     活读：无行 source-not-found / 有行 source-generation 时钟）。
 *   - qualifyDerived（S4）：从未提取 unverified / 成功代 current（空闭包 + 依赖闭包复验）/
 *     最新失败 stale 'generation-superseded' / 依赖漂移同字节 stale（dependency-not-current、
 *     dependency-unverified）。
 *   - reconcileProjectSources：全量走查计数 + reopen-reconcile 渠道落库。
 *
 * mirror materialIndexer.test.ts：TEST_HOME + os.homedir mock + electron mock +
 * modelGatewayIpc mock + better-sqlite3 ABI gate（plain-Node skip）。project.yaml 由真
 * local-bff createEmptyProjectDocument/saveProject 生产（meta.id=UUID workId 的真形态）。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  creativeFieldKeys,
  sourceObservationSchema,
  type SourceRef,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(() => {
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ||
    require('node:fs').mkdtempSync(
      require('node:path').join(require('node:os').tmpdir(), 'closure-test-tmp-source-observer-'),
    );
  return root + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-source-observer';
});
const PROJECT_DIR = path.join(TEST_HOME, 'my-project');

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
  assertQualifiedSourceReadsCurrent,
  captureWorkSourceManifest,
  checkQualifiedSourceReadsCurrent,
  latestSourceObservation,
  observeSourceLive,
  qualifyDerived,
  qualifySource,
  reconcileProjectSources,
  reportChapterFileWritten,
  reportExternalChangeObservation,
  reportProjectDocumentSaved,
  reportSourceObservation,
  SourceChangedError,
  SourceObserverError,
  validateExpectedSources,
} from '../main/fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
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

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}

function writeChapter(chapterId: string, content: string): void {
  const full = path.join(PROJECT_DIR, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

/** 直插一行 project 车道材料登记（绕过 registerMaterial 的解析/嵌档——观察面只需行存在）。 */
function insertMaterialRow(
  materialId: string,
  scope: 'project' | 'global',
  projectId: string | null,
  contentHash: string,
  sourcePath: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_material
         (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json,
          chapters_json, content_hash, char_count, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      materialId,
      scope,
      projectId,
      'prose',
      materialId,
      sourcePath,
      'txt',
      '{}',
      '{}',
      '[]',
      contentHash,
      10,
      'ready',
    );
}

/** 直插一行生成账（绕过 handler 判定——观察/资格面只需行存在；axis_outcomes 合法 JSON 占位）。 */
function insertGenerationRow(
  projectId: string,
  episodeId: string,
  generation: number,
  status: 'published' | 'failed' | 'rejected',
  basisJson: string | null = null,
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_world_generation
         (project_id, episode_id, generation, status, zero_event, axis_outcomes_json, basis_json, created_at_ms)
       VALUES (?,?,?,?,0,'{}',?,?)`,
    )
    .run(projectId, episodeId, generation, status, basisJson, Date.now());
}

describe.skipIf(!sqliteUsable)('sourceObserver (S3 unified source observation)', () => {
  let registryId = '';
  let workId = '';
  let work: { namespace: 'project'; workId: string; registryId: string };

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(PROJECT_DIR, { recursive: true });
    const doc = createEmptyProjectDocument('Observer', 'novel');
    saveProject(PROJECT_DIR, doc);
    ensureProject({
      name: 'Observer',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
    const registration = getProject(path.resolve(PROJECT_DIR));
    expect(registration).toBeDefined();
    registryId = registration!.projectId;
    workId = doc.meta.id;
    work = { namespace: 'project', workId, registryId };
    getDb();
  });
  afterAll(clean);

  beforeEach(() => {
    getDb().exec('DELETE FROM closure_source_observation');
    getDb().exec('DELETE FROM closure_material');
    getDb().exec('DELETE FROM closure_craft_entry');
    rmSync(path.join(PROJECT_DIR, 'chapters'), { recursive: true, force: true });
  });

  it('chapter-file：活读哈希钉死 + current → stale 分叉 + 缺失类型化错误三态', async () => {
    writeChapter('001', '# one\n');
    const first = observeSourceLive(PROJECT_DIR, { work, domain: 'chapter-file', sourceId: '001' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.observation.ref.clock).toBe('chapter-file-sha');
    expect(first.observation.ref.revision).toBe(sha('# one\n'));
    expect(first.observation.channel).toBe('reopen-reconcile');
    const revision = first.observation.ref.revision!;

    const ref: SourceRef = {
      work,
      domain: 'chapter-file',
      sourceId: '001',
      clock: 'chapter-file-sha',
      revision,
    };
    await expect(qualifySource({ projectPath: PROJECT_DIR, ref })).resolves.toMatchObject({
      status: 'current',
    });

    writeChapter('001', '# one (edited)\n');
    await expect(qualifySource({ projectPath: PROJECT_DIR, ref })).resolves.toMatchObject({
      status: 'stale',
      reason: 'source-changed',
    });

    rmSync(path.join(PROJECT_DIR, 'chapters', '001.md'));
    const missing = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'chapter-file',
      sourceId: '001',
    });
    expect(missing).toMatchObject({ ok: false, errorKind: 'source-not-found' });
    await expect(qualifySource({ projectPath: PROJECT_DIR, ref })).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'source-deleted',
    });
    const validation = await validateExpectedSources({ projectPath: PROJECT_DIR, expected: [ref] });
    expect(validation).toHaveLength(1);
    expect(validation[0]).toMatchObject({ ok: false, drift: 'source-missing' });
  });

  it('身份闸：错 registryId / 错 workId → identity-mismatch；未注册路径 → work-unregistered', () => {
    expect(
      observeSourceLive(PROJECT_DIR, {
        work: { namespace: 'project', workId, registryId: '99999' },
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
    expect(
      observeSourceLive(PROJECT_DIR, {
        work: { namespace: 'project', workId: '00000000-0000-0000-0000-000000000000', registryId },
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });

    // 未注册目录：有合法 project.yaml 但无 registration——按路径猜归属被身份闸拒绝。
    const strangerDir = path.join(TEST_HOME, 'stranger');
    mkdirSync(strangerDir, { recursive: true });
    saveProject(strangerDir, createEmptyProjectDocument('Stranger', 'novel'));
    expect(
      observeSourceLive(strangerDir, {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    ).toMatchObject({ ok: false, errorKind: 'work-unregistered' });
  });

  it('project-document：version 即 revision + managed-save intake 落库', () => {
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) expect(observed.observation.ref.revision).toBe('1');

    expect(
      latestSourceObservation({ work, domain: 'project-document', sourceId: 'project.yaml' }),
    ).toBeUndefined();
    reportProjectDocumentSaved(PROJECT_DIR);
    const latest = latestSourceObservation({
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(latest).toBeDefined();
    expect(latest!.channel).toBe('managed-save');
    expect(latest!.present).toBe(true);
    expect(latest!.ref.revision).toBe('1');
  });

  it('project-document：sourceId 守卫（非 project.yaml → identity-mismatch）', () => {
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'project-document', sourceId: 'other.yaml' }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
  });

  it('tool-write / external-change intake：渠道落库 + 非映射路径零观察', () => {
    writeChapter('002', '# two\n');
    reportChapterFileWritten(PROJECT_DIR, '002');
    const toolWrite = latestSourceObservation({ work, domain: 'chapter-file', sourceId: '002' });
    expect(toolWrite).toBeDefined();
    expect(toolWrite!.channel).toBe('tool-write');
    expect(toolWrite!.ref.revision).toBe(sha('# two\n'));

    writeChapter('003', '# three\n');
    reportExternalChangeObservation(PROJECT_DIR, '/chapters/003.md');
    const external = latestSourceObservation({ work, domain: 'chapter-file', sourceId: '003' });
    expect(external).toBeDefined();
    expect(external!.channel).toBe('external-change');

    // 非映射路径（非 project.yaml / chapters/*.md）→ 零观察（不抛、不落库）。
    reportExternalChangeObservation(PROJECT_DIR, '/notes/other.txt');
    expect(
      latestSourceObservation({ work, domain: 'chapter-file', sourceId: 'other' }),
    ).toBeUndefined();
  });

  it('creative-field：缺席字段 version-0 观察 + 不支持字段 → identity-mismatch', () => {
    const field = creativeFieldKeys[0]!;
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'creative-field',
      sourceId: field,
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) {
      expect(observed.observation.ref.clock).toBe('creative-field-version');
      expect(observed.observation.ref.revision).toMatch(/^0:/);
    }
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'creative-field', sourceId: 'bogus-field' }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
  });

  it('world-projection：空投影可观察（valueSha256 存在）', () => {
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'world-projection',
      sourceId: registryId,
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) expect(observed.observation.ref.revision).toMatch(/^[0-9a-f]{64}$/);
    // sourceId 必须等于 registryId。
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'world-projection', sourceId: 'wrong' }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
  });

  it('material：project 车道观察 + 车道错配 → identity-mismatch；global 车道同款', () => {
    insertMaterialRow('mat-proj-1', 'project', registryId, 'hash-proj-1', 'materials/a.txt');
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'material',
      sourceId: 'mat-proj-1',
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) expect(observed.observation.ref.revision).toBe('hash-proj-1');

    // 别的项目的材料 → identity-mismatch（不按 materialId 猜归属）。
    insertMaterialRow('mat-other', 'project', '99999', 'hash-other', 'materials/b.txt');
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'material', sourceId: 'mat-other' }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });

    // global 车道：global 身份观察 + project 材料冒充 global → identity-mismatch。
    insertMaterialRow('mat-global-1', 'global', null, 'hash-global-1', 'materials/g.txt');
    const globalIdentity = {
      work: { namespace: 'global' } as const,
      domain: 'material' as const,
      sourceId: 'mat-global-1',
    };
    expect(observeSourceLive(PROJECT_DIR, globalIdentity)).toMatchObject({ ok: true });
    const globalRef = observeSourceLive(PROJECT_DIR, globalIdentity);
    if (globalRef.ok) expect(globalRef.observation.ref.revision).toBe('hash-global-1');
    expect(
      observeSourceLive(PROJECT_DIR, {
        work: { namespace: 'global' },
        domain: 'material',
        sourceId: 'mat-proj-1',
      }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
  });

  it('craft：content_hash 即 revision；缺 content_hash → read-failed；global 域白名单', () => {
    getDb()
      .prepare(
        "INSERT INTO closure_craft_entry (craft_id, craft_type, source_kind, name, body_text, content_hash) VALUES ('craft-1','term','craft_md','N','body','chash-1')",
      )
      .run();
    const observed = observeSourceLive(PROJECT_DIR, {
      work: { namespace: 'global' },
      domain: 'craft',
      sourceId: 'craft-1',
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) expect(observed.observation.ref.revision).toBe('chash-1');

    getDb()
      .prepare(
        "INSERT INTO closure_craft_entry (craft_id, craft_type, source_kind, name, body_text) VALUES ('craft-2','term','craft_md','N','body')",
      )
      .run();
    expect(
      observeSourceLive(PROJECT_DIR, {
        work: { namespace: 'global' },
        domain: 'craft',
        sourceId: 'craft-2',
      }),
    ).toMatchObject({ ok: false, errorKind: 'read-failed' });

    // global 命名空间域白名单：project-document 不许 global 观察。
    expect(
      observeSourceLive(PROJECT_DIR, {
        work: { namespace: 'global' },
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    ).toMatchObject({ ok: false, errorKind: 'identity-mismatch' });
  });

  it('research-source/chapter-summary/world-generation 生成账活读（存储缺席 read-failed；无行 source-not-found；有行 source-generation 时钟）', () => {
    // task2 S5（2026-10-21 GLM）接线更新：research-source 经 researchSourceBridge 真活读——
    // 存储缺席 → read-failed（先于 sourceId 身份判定）。S5 review：不依赖「本环境碰巧没有
    // runs.sqlite」的隐式前提——断言前显式清除，杜绝用例顺序/并行 fixture 翻转期望。
    rmSync(path.join(PROJECT_DIR, '.orison', 'runtime', 'runs.sqlite'), { force: true });
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'research-source', sourceId: 'x' }),
    ).toMatchObject({ ok: false, errorKind: 'read-failed' });
    // chapter-summary 已接线（S5 生成账）：无物化行 ≠ read-failed（mirror world-generation——
    // 从未物化的章 = 找不到当前生成事实 source-not-found，挂起语义退役）。
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'chapter-summary', sourceId: 'x' }),
    ).toMatchObject({ ok: false, errorKind: 'source-not-found' });
    // world-generation 已接线：无生成行 ≠ read-failed（从未提取的章 = 找不到当前生成事实）。
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'world-generation', sourceId: 'ep-never' }),
    ).toMatchObject({ ok: false, errorKind: 'source-not-found' });
    // producer-proof（Outcome 2）：活读观察**当前派生事实** = 最新 published 代——最新失败/
    // 拒绝尝试是 attempt history（qualifyDerived 直读行账呈现 superseded），不顶替成功代修订。
    insertGenerationRow(registryId, 'ep-obs-1', 2, 'published');
    insertGenerationRow(registryId, 'ep-obs-1', 3, 'failed');
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'world-generation',
      sourceId: 'ep-obs-1',
    });
    expect(observed.ok).toBe(true);
    if (observed.ok) {
      expect(observed.observation.ref.clock).toBe('source-generation');
      expect(observed.observation.ref.revision).toBe('2:published');
      expect(observed.observation.ref.locator).toEqual({
        kind: 'world-generation',
        key: 'ep-obs-1#2',
      });
    }
    // 仅有未发布尝试的章：无 published 代 = 无当前派生事实（source-not-found，非 read-failed；
    // 行账仍可读——attempt history 不抹）。
    insertGenerationRow(registryId, 'ep-obs-2', 1, 'rejected');
    insertGenerationRow(registryId, 'ep-obs-2', 2, 'failed');
    expect(
      observeSourceLive(PROJECT_DIR, { work, domain: 'world-generation', sourceId: 'ep-obs-2' }),
    ).toMatchObject({ ok: false, errorKind: 'source-not-found' });
  });

  it('delete 渠道观察：present:false 往返 + 渠道/在场配对由 schema 强制', () => {
    reportSourceObservation(
      sourceObservationSchema.parse({
        ref: {
          work,
          domain: 'chapter-file',
          sourceId: '009',
          clock: 'chapter-file-sha',
          revision: 'deadbeef',
        },
        channel: 'delete',
        present: false,
        observedAtMs: Date.now(),
      }),
    );
    const latest = latestSourceObservation({ work, domain: 'chapter-file', sourceId: '009' });
    expect(latest).toBeDefined();
    expect(latest!.present).toBe(false);
    expect(latest!.channel).toBe('delete');
    expect(latest!.ref.revision).toBe('deadbeef');

    // delete 渠道 present:true / 非 delete 渠道 present:false 都被 schema 拒绝。
    expect(() =>
      sourceObservationSchema.parse({
        ref: {
          work,
          domain: 'chapter-file',
          sourceId: '009',
          clock: 'chapter-file-sha',
          revision: 'deadbeef',
        },
        channel: 'delete',
        present: true,
        observedAtMs: Date.now(),
      }),
    ).toThrow();
    expect(() =>
      sourceObservationSchema.parse({
        ref: {
          work,
          domain: 'chapter-file',
          sourceId: '009',
          clock: 'chapter-file-sha',
          revision: 'deadbeef',
        },
        channel: 'tool-write',
        present: false,
        observedAtMs: Date.now(),
      }),
    ).toThrow();
  });

  it('reportSourceObservation：未注册 project 观察拒收（throw，不落假事实）', () => {
    expect(() =>
      reportSourceObservation(
        sourceObservationSchema.parse({
          ref: {
            work: { namespace: 'project', workId, registryId: '99999' },
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '1',
          },
          channel: 'import',
          present: true,
          observedAtMs: Date.now(),
        }),
      ),
    ).toThrow(SourceObserverError);
  });

  it('validateExpectedSources：ok/drift 两态 + 外层持锁直行（无重入死锁）+ 缺 revision throw', async () => {
    writeChapter('004', '# four\n');
    const revision = sha('# four\n');
    const okRef: SourceRef = {
      work,
      domain: 'chapter-file',
      sourceId: '004',
      clock: 'chapter-file-sha',
      revision,
    };
    const staleRef: SourceRef = {
      work,
      domain: 'chapter-file',
      sourceId: '004',
      clock: 'chapter-file-sha',
      revision: '0'.repeat(64),
    };

    const results = await validateExpectedSources({
      projectPath: PROJECT_DIR,
      expected: [okRef, staleRef],
    });
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ ok: true });
    expect(results[1]).toMatchObject({ ok: false, drift: 'revision-changed' });
    if (results[0].ok) expect(results[0].observed.ref.revision).toBe(revision);

    // 调用方已持项目锁（如导出/发布面）→ isProjectLockHeld 直路径，不死锁、结论一致。
    const inLock = await withProjectLock(PROJECT_DIR, () =>
      validateExpectedSources({ projectPath: PROJECT_DIR, expected: [okRef] }),
    );
    expect(inLock).toHaveLength(1);
    expect(inLock[0]).toMatchObject({ ok: true });

    // 期望 ref 缺 revision = 调用方 bug——fail-closed throw（不静默当 unverified 通过）。
    await expect(
      validateExpectedSources({
        projectPath: PROJECT_DIR,
        expected: [{ work, domain: 'chapter-file', sourceId: '004' }],
      }),
    ).rejects.toThrow(SourceObserverError);
  });

  it('qualifySource：无版本绑定指针 → unverified（附 observed 供定位）', async () => {
    writeChapter('005', '# five\n');
    const qualification = await qualifySource({
      projectPath: PROJECT_DIR,
      ref: { work, domain: 'chapter-file', sourceId: '005' },
    });
    expect(qualification).toMatchObject({
      status: 'unverified',
      reason: 'no-qualified-observation',
    });
    expect(qualification.observed?.revision).toBe(sha('# five\n'));
  });

  it('qualifyDerived（world-generation 生成账）：从未提取 / 成功代 / 最新失败 / 依赖闭包矩阵', async () => {
    // 从未提取的章：unverified（不是失败也不是 current）。
    const never = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-never' },
    });
    expect(never).toMatchObject({ status: 'unverified', reason: 'no-qualified-observation' });
    expect(never.detail).toContain('never extracted');

    // 成功代无证明闭包（basis 缺席）→ unverified 'dependency-unverified'（producer-proof：
    // 空/无证明闭包不再 vacuous current——显式缺口恢复是唯一出路，不自动重放）。
    insertGenerationRow(registryId, 'ep-q-1', 1, 'published');
    const unproved = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-1' },
    });
    expect(unproved).toMatchObject({ status: 'unverified', reason: 'dependency-unverified' });
    expect(unproved.detail).toContain('no provable basis closure');
    expect(unproved.detail).toContain('not vacuously current');
    expect(unproved.observed?.revision).toBe('1:published');

    // 最新尝试 failed + 更早 published → stale 'generation-superseded'（membership 不动）：
    // expected = 旧成功代，observed = 最新失败行（修订分叉满足 divergence 约束）。
    insertGenerationRow(registryId, 'ep-q-1', 2, 'failed');
    const superseded = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-1' },
    });
    expect(superseded).toMatchObject({ status: 'stale', reason: 'generation-superseded' });
    expect(superseded.expected?.revision).toBe('1:published');
    expect(superseded.observed?.revision).toBe('2:failed');

    // 成功代 + basis 依赖漂移 → 同字节 stale（产物代未变、闭包过时——「任务卡 hash 未变
    // 不代表事实源未变」的运行时检查点）。
    writeChapter('010', '# ten\n');
    insertGenerationRow(
      registryId,
      'ep-q-2',
      1,
      'published',
      JSON.stringify({
        sourceRefs: [
          {
            work,
            domain: 'chapter-file',
            sourceId: '010',
            clock: 'chapter-file-sha',
            revision: '0'.repeat(64),
          },
        ],
      }),
    );
    const drifted = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-2' },
    });
    expect(drifted).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });
    expect(drifted.dependencies).toHaveLength(1);
    expect(drifted.expected?.revision).toBe('1:published');
    expect(drifted.observed?.revision).toBe('1:published');

    // 依赖全部 current → current（闭包逐项复验通过）。
    insertGenerationRow(
      registryId,
      'ep-q-3',
      1,
      'published',
      JSON.stringify({
        sourceRefs: [
          {
            work,
            domain: 'chapter-file',
            sourceId: '010',
            clock: 'chapter-file-sha',
            revision: sha('# ten\n'),
          },
        ],
      }),
    );
    const closed = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-3' },
    });
    expect(closed.status).toBe('current');
    expect(closed.dependencies).toHaveLength(1);
    expect(closed.dependencies[0].qualification.status).toBe('current');

    // 依赖无版本绑定（引用不授资格）→ dependency-unverified。
    insertGenerationRow(
      registryId,
      'ep-q-4',
      1,
      'published',
      JSON.stringify({
        sourceRefs: [{ work, domain: 'chapter-file', sourceId: '010' }],
      }),
    );
    const unverifiedDep = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-4' },
    });
    expect(unverifiedDep).toMatchObject({ status: 'stale', reason: 'dependency-unverified' });

    // 畸形 basis ref（fail-visible）：不静默踢出闭包——closure 不完整，不冒充 current。
    insertGenerationRow(
      registryId,
      'ep-q-5',
      1,
      'published',
      JSON.stringify({
        sourceRefs: [{ domain: 'chapter-file', sourceId: '010' }], // 缺 work → sourceRefSchema 红
      }),
    );
    const malformed = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-5' },
    });
    expect(malformed).toMatchObject({ status: 'stale', reason: 'dependency-unverified' });
    expect(malformed.detail).toContain('malformed');

    // canonical 全键去重（registryId/clock/contentHash）：同 domain/sourceId 异 contentHash 的
    // 双 project-document ref 不误并——闭包逐项独立复验（旧手拼键会并成 1）。
    insertGenerationRow(
      registryId,
      'ep-q-6',
      1,
      'published',
      JSON.stringify({
        sourceRefs: [
          {
            work,
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '1',
            contentHash: 'a'.repeat(64),
          },
          {
            work,
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '1',
            contentHash: 'b'.repeat(64),
          },
        ],
      }),
    );
    const dual = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'world-generation', sourceId: 'ep-q-6' },
    });
    expect(dual.dependencies).toHaveLength(2);
    expect(dual.dependencies.every((d) => d.qualification.status === 'stale')).toBe(true); // 两 contentHash 都对不上活读

    // chapter-summary 域已接线（task2 S5，2026-10-21 GLM 生成账）：从未物化 → unverified
    // 'no-qualified-observation'（真 no-row 事实；「挂起不伪造」语义退役——详见
    // sourceConsumersQualification.test.ts 全谱）。
    const summaryPending = await qualifyDerived({
      projectPath: PROJECT_DIR,
      product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(summaryPending).toMatchObject({
      status: 'unverified',
      reason: 'no-qualified-observation',
    });
    expect(summaryPending.detail).toContain('never materialized');
  });

  it('project-document 内容证明（root finding 2026-10-21）：外改保 meta.version → validateExpectedSources 判 revision-changed 不冒充 current；复原恢复 current；version-only 历史 ref ≠ 内容未变证明', async () => {
    // 实际生产者复现：observeSourceLive 现随版本时钟另发 contentHash（project.yaml 原始字节
    // SHA-256）——版本时钟 counter 原义不变，内容证明是独立证据面。
    const baseline = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) return;
    const expected: SourceRef = baseline.observation.ref;
    expect(expected.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const still = await validateExpectedSources({ projectPath: PROJECT_DIR, expected: [expected] });
    expect(still[0]).toMatchObject({ ok: true });

    // 外改：直接改写 project.yaml 字节但**不 bump meta.version**（人写计数器不动）——旧实现
    // 只有版本时钟，此形态会被误判 current；现在 content-proof 击穿。
    const docPath = path.join(PROJECT_DIR, 'project.yaml');
    const raw = readFileSync(docPath, 'utf8');
    writeFileSync(
      docPath,
      `${raw}
# external edit (meta.version untouched)
`,
      'utf8',
    );
    const drifted = await validateExpectedSources({
      projectPath: PROJECT_DIR,
      expected: [expected],
    });
    expect(drifted[0]).toMatchObject({ ok: false, drift: 'revision-changed' });
    if (!drifted[0].ok) expect(drifted[0].message).toContain('content-proof');

    // 复原（字节回原样，version 全程未动）→ proof 相等 → current 恢复。
    writeFileSync(docPath, raw, 'utf8');
    const restored = await validateExpectedSources({
      projectPath: PROJECT_DIR,
      expected: [expected],
    });
    expect(restored[0]).toMatchObject({ ok: true });

    // 历史 version-only ref（无 proof）：仍 readable（schema 接受）但对 content-proven 观察
    // 不再判 current——版本相等 ≠ 内容未变的证明。
    const legacyRef: SourceRef = {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: expected.revision!,
    };
    const legacy = await validateExpectedSources({
      projectPath: PROJECT_DIR,
      expected: [legacyRef],
    });
    expect(legacy[0]).toMatchObject({ ok: false, drift: 'revision-changed' });
  });

  it('git-restore provenance seam（root 裁决 2026-10-21）：reconcileProjectSources({channel:"git-restore"}) → 真实摄取渠道落观察账；默认调用仍 reopen-reconcile', () => {
    writeChapter('008', '# eight\n');
    const summary = reconcileProjectSources(PROJECT_DIR, { channel: 'git-restore' });
    expect(summary).not.toHaveProperty('error');
    if ('error' in summary) return;
    expect(summary.observed.chapters).toBeGreaterThanOrEqual(1);
    expect(
      latestSourceObservation({ work, domain: 'chapter-file', sourceId: '008' })?.channel,
    ).toBe('git-restore');
    expect(
      latestSourceObservation({ work, domain: 'project-document', sourceId: 'project.yaml' })
        ?.channel,
    ).toBe('git-restore');
    // 默认（无参）调用 = 既有 reopen-reconcile 语义/时钟不变（签名向后兼容）。
    const def = reconcileProjectSources(PROJECT_DIR);
    expect(def).not.toHaveProperty('error');
    expect(
      latestSourceObservation({ work, domain: 'chapter-file', sourceId: '008' })?.channel,
    ).toBe('reopen-reconcile');
  });

  it('reconcileProjectSources：全量走查计数 + reopen-reconcile 渠道落库', () => {
    writeChapter('006', '# six\n');
    writeChapter('007', '# seven\n');
    insertMaterialRow('mat-rec-1', 'project', registryId, 'hash-rec-1', 'materials/c.txt');
    const summary = reconcileProjectSources(PROJECT_DIR);
    expect(summary).not.toHaveProperty('error');
    if ('error' in summary) return;
    expect(summary.registryId).toBe(registryId);
    expect(summary.observed).toEqual({
      projectDocument: 1,
      creativeFields: creativeFieldKeys.length,
      chapters: 2,
      materials: 1,
      worldProjection: 1,
    });
    expect(summary.failures).toEqual([]);

    const latest = latestSourceObservation({ work, domain: 'chapter-file', sourceId: '006' });
    expect(latest).toBeDefined();
    expect(latest!.channel).toBe('reopen-reconcile');
    expect(latest!.ref.revision).toBe(sha('# six\n'));
    const rows = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM closure_source_observation WHERE channel = 'reopen-reconcile'",
      )
      .get() as { n: number };
    expect(rows.n).toBe(1 + creativeFieldKeys.length + 2 + 1 + 1);
  });

  it('checkQualifiedSourceReadsCurrent returns structured stale + source-changed rebindHint while assertQualifiedSourceReadsCurrent throws typed SourceChangedError', async () => {
    writeChapter('010', '# initial content\n');
    const observed = observeSourceLive(PROJECT_DIR, {
      work,
      domain: 'chapter-file',
      sourceId: '010',
    });
    expect(observed.ok).toBe(true);
    if (!observed.ok) return;

    const qualified = await qualifySource({
      projectPath: PROJECT_DIR,
      ref: observed.observation.ref,
    });
    expect(qualified.status).toBe('current');

    // Before drift: returns stale: false and assert does not throw
    const freshCheck = checkQualifiedSourceReadsCurrent([qualified]);
    expect(freshCheck.stale).toBe(false);
    expect(freshCheck.staleSources).toEqual([]);
    expect(() => assertQualifiedSourceReadsCurrent([qualified])).not.toThrow();

    // After drift on disk: non-throwing check returns structured stale + rebindHint
    writeChapter('010', '# modified content after qualification\n');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const driftedCheck = checkQualifiedSourceReadsCurrent([qualified]);
      expect(driftedCheck.stale).toBe(true);
      if (driftedCheck.stale) {
        expect(driftedCheck.reason).toBe('source-changed');
        expect(driftedCheck.rebindHint).toContain('source-changed');
        expect(driftedCheck.rebindHint).toContain('ask_author');
        expect(driftedCheck.staleSources).toHaveLength(1);
        expect(driftedCheck.staleSources[0].expected.sourceId).toBe('010');
      }
      // Throwing assertion preserves message compatibility with existing callers while carrying structured rebindHint
      let thrown: unknown;
      try {
        assertQualifiedSourceReadsCurrent([qualified]);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SourceChangedError);
      expect((thrown as SourceChangedError).message).toBe('recall-qualified-source-changed');
      expect((thrown as SourceChangedError).reason).toBe('source-changed');
      expect((thrown as SourceChangedError).rebindHint).toContain('ask_author');
      expect((thrown as SourceChangedError).staleSources).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('captureWorkSourceManifest skips duplicate setting-card filenames with a warning instead of aborting the scan', async () => {
    const dirA = path.join(PROJECT_DIR, 'settings', 'characters');
    const dirB = path.join(PROJECT_DIR, 'settings', 'archive');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(path.join(dirA, 'hero.md'), '---\nid: hero-dup\n---\n# Hero A\n', 'utf8');
    writeFileSync(path.join(dirB, 'hero.md'), '---\nid: hero-dup\n---\n# Hero Duplicate\n', 'utf8');
    writeFileSync(
      path.join(dirA, 'villain.md'),
      '---\nid: villain-unique\n---\n# Villain\n',
      'utf8',
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const manifest = await captureWorkSourceManifest(PROJECT_DIR);
      expect('error' in manifest).toBe(false);
      if ('error' in manifest) return;
      const settingInputs = (manifest.originalVectorInputs ?? []).filter(
        (i) => i.kind === 'setting-markdown',
      );
      expect(settingInputs.map((i) => i.settingId).sort()).toEqual(['hero-dup', 'villain-unique']);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('duplicate setting card'),
        expect.objectContaining({ settingId: 'hero-dup' }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
