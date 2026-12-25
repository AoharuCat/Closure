/**
 * task2 gate-v4 §2（2026-10-22 channel fix）：basis 回放的 producer/consumer 共享信封四件套。
 *
 * 修的缺口（root gate-v4 brief）：旧 replayBasisClosure 对 serialized basis_json 长度无界
 *（JSON.parse 前无闸）、per-basis 数组无界（逐条 schema 校验无先验界）、递归 qualifyDerived
 * 漏传 memo/refBudget（每层递归各自新开 4096 预算 + 新 memo——一次请求总量无上界、共享 ref
 * 跨层重复活读）。修复：信封常量单源（worldStateRepository：SOURCE_BASIS_MAX_REFS=4096、
 * REPLAY_BASIS_JSON_MAX_CHARS=4MiB，两端已依赖该模块故无环），消费侧 parse 前长度闸 +
 * 循环前数组闸，递归透传 memo/refBudget，producer（worldStateMaterialize）超界 basis 如实
 * 不发布（basis undefined → 行成未证明代——杜绝「不可证→重物化→同一 basis→再不可证」
 * rebuild 环种子）。
 *
 * 断言判别面：
 *  - 嵌套共享预算：顶层 1 ref + 嵌套层 4096 refs = 4097 > 4096 → 拒。旧实现（漏传预算）嵌套
 *    层自开 4096 → 全放行（无 cap 拒）——本用例对旧实现红。
 *  - producer/consumer 成对：producer 拒发布的形状，consumer 对手工 UPDATE 进库的同一形状
 *    同样拒（两端无单侧漏洞）。
 *  - gate-v5（root integration finding）三补：
 *    §2-f 传递信封——顶层 1503 ≤ 4096 但嵌套展开 6000+ > 4096：producer 发布前传递走查拒
 *      （旧顶层 length 检查放行 → 永久不可证 basis）；consumer 对同一形状同样拒。
 *    §2-g raw 计费先于校验——3 个嵌套 basis 各 2000 个畸形候选：旧序（校验→去重→计费）
 *      零预算消耗（结果=malformed）；新序计费累计 6003 > 4096 → 共享 cap 拒。
 *    §2-h 序列化请求级累计——2 个嵌套 basis 各 ~2.5MiB（per-basis 4MiB 之内）：旧实现两个
 *      都解析 → current；新请求级 charsBudget 第二个解析前拒。
 *  - gate-v6（root 两条记账边界修正）三补：
 *    §2-i root 序列化也计费——root ~0.7MiB + 单嵌套 3.6MiB（各在 per-basis 4MiB 之内、
 *      嵌套合计 <4MiB）：gate-v5 走查只收嵌套 → 放行（发布即消费侧必拒）；gate-v6 走查对
 *      writer 同形 root 序列化同账本计费 → 拒。consumer 对同形 hand basis 同拒。
 *    §2-j 环（ca→cb→ca）——消费侧「memo 只在完成后写、进行中不算完成」使环递归到深度帽被
 *      拒；gate-v5 走查入栈即全局标记 → 环提前终止放行（分歧点）。gate-v6 走查前向 DFS +
 *      完成后 memo → 同判拒；producer NULL + consumer 同拒（depth cap 词汇）。
 *    §2-j2 合法共享浅菱形——gtop→{gL,gR}→同一章文件 ref：真实合法形状，走查/消费两侧都
 *      必须放行（current）——防过度拒绝的对照组。
 *
 * gate-v4 无清理纪律：不做任何 teardown/删除（仅 closeDb），fixture 根整体保留；beforeEach
 * 的表级 DELETE 是行级重置非文件删除。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { ResolvedModel, SourceRef, WorldGenerationWrite } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-replay-envelope',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');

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
import { publishWorldGeneration } from '../main/db/worldStateRepository';
import { materializeChapterSummaryCore } from '../main/db/worldStateMaterialize';
import { qualifyDerived } from '../main/fs/sourceObserver';
import { EMBED_DIM } from '../main/db/closureIndexer';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const sha = (content: string): string =>
  createHash('sha256').update(content, 'utf-8').digest('hex');

/** 信封常量（与生产代码单源同值——断言用字面量镜像，防常量漂移后测试静默失效）。 */
const ENVELOPE_REFS = 4096;
const ENVELOPE_JSON_CHARS = 4 * 1024 * 1024;

function chapterIdFor(i: number): string {
  return `ch_${String(i).padStart(4, '0')}`;
}
function chapterBody(i: number): string {
  return `# 第${i}章\n\n第${i}章正文（信封测试）。「对白 ${i}。」`;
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

describe.skipIf(!sqliteUsable)(
  'basis replay envelope（gate-v4 §2：producer/consumer 共享信封）',
  () => {
    let registryA = '';
    let work: { namespace: 'project'; workId: string; registryId: string };

    beforeAll(() => {
      mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
      mkdirSync(path.join(PROJECT_A, 'chapters'), { recursive: true });
      const doc = createEmptyProjectDocument('Envelope', 'novel');
      (doc as { episode_outlines?: unknown }).episode_outlines = ['ep-0', 'ep-1', 'ep-2'].map(
        (id, i) => ({
          id,
          index: i,
          title: `第${i}章`,
        }),
      );
      (doc as { novel?: unknown }).novel = {
        chapters: [0, 1, 2].map((i) => ({ id: chapterIdFor(i), title: `第${i}章`, sort_order: i })),
      };
      saveProject(PROJECT_A, doc);
      for (let i = 0; i < 3; i += 1) {
        writeFileSync(
          path.join(PROJECT_A, 'chapters', `${chapterIdFor(i)}.md`),
          chapterBody(i),
          'utf-8',
        );
      }
      ensureProject({
        name: 'Envelope',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_A),
        path: path.resolve(PROJECT_A),
      });
      registryA = getProject(path.resolve(PROJECT_A))!.projectId;
      work = {
        namespace: 'project',
        workId: (doc as { meta: { id: string } }).meta.id,
        registryId: registryA,
      };
      getDb();
    });
    afterAll(() => {
      closeDb(); // gate-v4 无清理纪律：仅关库，fixture 根保留
    });

    beforeEach(() => {
      for (const table of [
        'closure_world_patch',
        'closure_world_slice',
        'closure_world_subject',
        'closure_world_checkpoint',
        'closure_chapter_summary',
        'closure_world_generation',
      ]) {
        getDb().exec(`DELETE FROM ${table}`);
      }
    });

    function succeededAxes() {
      return {
        physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
        cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
        emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
        relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
        factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
      } as const;
    }

    /** 单 episode 单 patch 的 published gen（storyTime 可调——producer 消费窗判定用）。 */
    function publishGen(
      episodeId: string,
      storyTime: number,
      basisSourceRefs: SourceRef[],
      gen: number,
    ): number {
      const write: WorldGenerationWrite = {
        slice: { id: `${episodeId}:${gen}`, storyTime, title: `t${gen}`, episodeId },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 100 + gen,
            axis: 'physical',
          },
        ],
        subjects: [
          {
            id: 'character:shen-yan',
            type: 'character',
            name: '沈砚',
            firstSeenStoryTime: storyTime,
          },
        ],
      };
      const rec = publishWorldGeneration(registryA, episodeId, [write], succeededAxes(), {
        basis: { sourceRefs: basisSourceRefs, draftSha256: sha(`${episodeId}#${gen}`) },
      });
      expect(rec.status).toBe('published');
      return rec.generation;
    }

    /** 缺席 world-generation ref（唯一 sourceId——去重/预算计数不串）。 */
    function ghostGenRef(i: number): SourceRef {
      return {
        work,
        domain: 'world-generation',
        sourceId: `ghost-${i}`,
        clock: 'source-generation',
        revision: '1:published',
      };
    }

    /** chapter-file ref（以章文件字节为 revision——文件不动即 current）。 */
    function chapterFileRef(i: number): SourceRef {
      return {
        work,
        domain: 'chapter-file',
        sourceId: chapterIdFor(i),
        clock: 'chapter-file-sha',
        revision: sha(chapterBody(i)),
      };
    }

    /** episode 的 published 生成引用（mirror worldStateMaterialize generationRefs 形状）。 */
    function genRef(episodeId: string, generation: number): SourceRef {
      return {
        work,
        domain: 'world-generation',
        sourceId: episodeId,
        clock: 'source-generation',
        revision: `${generation}:published`,
        locator: { kind: 'world-generation', key: `${episodeId}#${generation}` },
      };
    }

    async function materialize(episodeId: string): Promise<void> {
      const res = await materializeChapterSummaryCore(registryA, PROJECT_A, episodeId, {
        resolveModel: () => stubModel(),
        embedBatch: async (_m, texts) =>
          texts.map((_, i) => new Array(EMBED_DIM).fill(0).map((_, j) => (j === i ? 1 : 0))),
      });
      expect(res).toBeTruthy();
    }

    function summaryRow(episodeId: string): { basis_json: string | null } | undefined {
      return getDb()
        .prepare(
          'SELECT basis_json FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
        )
        .get(registryA, episodeId) as { basis_json: string | null } | undefined;
    }

    function setSummaryBasis(episodeId: string, sourceRefs: SourceRef[], padTo?: number): void {
      let json = JSON.stringify({ sourceRefs });
      if (padTo !== undefined && json.length < padTo) {
        // 撑长 serialized 形态（padding 键不影响 sourceRefs 语义——长度闸在 JSON.parse 之前）。
        json = JSON.stringify({ sourceRefs, padding: 'A'.repeat(padTo - json.length + 1) });
      }
      getDb()
        .prepare(
          'UPDATE closure_chapter_summary SET basis_json=? WHERE project_id=? AND episode_id=?',
        )
        .run(json, registryA, episodeId);
    }

    /** 直接改生成行 basis_json（gate-v5 §2-g/§2-h：嵌套层形态构造——padding/畸形候选）。 */
    function setGenBasis(episodeId: string, json: string): void {
      getDb()
        .prepare(
          'UPDATE closure_world_generation SET basis_json=? WHERE project_id=? AND episode_id=?',
        )
        .run(json, registryA, episodeId);
    }

    it('§2-a 嵌套共享预算：顶层 1 ref + 嵌套 4096 refs → 总量 4097 拒（漏传预算的旧实现放行）', async () => {
      // ep-1 发布 gen1，basis = 4096 个缺席 world-generation ref（逐条可解析、唯一——全部进预算）。
      publishGen(
        'ep-1',
        1,
        Array.from({ length: ENVELOPE_REFS }, (_, i) => ghostGenRef(i)),
        1,
      );
      // ep-2 物化出 summary 行，手工把 basis 裁成只引用 ep-1#1（chapter-summary 弱闭包闸：携带
      // world-generation ref 即过）。
      await materialize('ep-2');
      setSummaryBasis('ep-2', [genRef('ep-1', 1)]);

      // 共享预算判别：顶层花 1（4096→4095）+ 嵌套层 4096 candidates → 第 4096 个见 remaining=0
      // → fail-visible 拒证（detail 载明 shared per-request total ref cap）。旧实现嵌套层自开
      // 4096 预算 → 无 cap 拒（对旧实现本断言红——判别面即在此）。
      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      // 回放失败面统一 status='stale'（failing 汇聚），reason 载明依赖不可证（mirror 既有词汇）。
      expect(res.status).toBe('stale');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('shared per-request total ref cap');
    });

    it('§2-b 请求内去重：重复 world-generation ref 只计一次（budget/memo 单次活读）', async () => {
      const gen = publishGen('ep-1', 1, [chapterFileRef(0)], 1);
      await materialize('ep-2');
      // 同一 ref 字面重复：seen 集合去重 → dependencies 唯一（1），预算只花 1。
      setSummaryBasis('ep-2', [genRef('ep-1', gen), genRef('ep-1', gen)]);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      expect(res.status).toBe('current');
      expect(res.dependencies).toHaveLength(1);
    });

    it('§2-c 序列化信封：basis_json > 4MiB 在 JSON.parse 之前拒（畸形负载不进解析器）', async () => {
      await materialize('ep-1');
      setSummaryBasis('ep-1', [chapterFileRef(0)], ENVELOPE_JSON_CHARS + 2048);
      expect(summaryRow('ep-1')!.basis_json!.length).toBeGreaterThan(ENVELOPE_JSON_CHARS);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      // 信封违规 = 还未进入回放循环的先验拒→直接 unverified（非 failing 汇聚的 stale）。
      expect(res.status).toBe('unverified');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('serialized basis envelope');
    });

    it('§2-d 数组信封：4097 refs 在逐条校验之前拒（无界 schema-parse 闸）', async () => {
      await materialize('ep-1');
      const many: SourceRef[] = Array.from({ length: ENVELOPE_REFS + 1 }, (_, i) => ({
        work,
        domain: 'project-document',
        sourceId: `doc-${i}`,
        clock: 'project-document-version',
        revision: '1',
      }));
      setSummaryBasis('ep-1', many);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      // 信封违规 = 还未进入回放循环的先验拒→直接 unverified（非 failing 汇聚的 stale）。
      expect(res.status).toBe('unverified');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('per-basis envelope');
    });

    it('§2-e producer/consumer 成对：>4096 消费 episode → producer 不发布（NULL 未证明代，稳定不环）+ consumer 同界拒', async () => {
      // ep-1 自身 1 个 published gen（storyTime 0 → 本章窗 storyTimeEnd=0）；外加 4094 个缺席
      // outline 的 ghost episode（storyTime 0 ≤ 窗内 → 全部计入消费方，各自有带 basis 的
      // published gen 锚）。basis = 2（闭包）+ 4095（生成引用）= 4097 > 4096。
      publishGen('ep-1', 0, [chapterFileRef(1)], 1);
      const GHOSTS = 4094;
      for (let i = 0; i < GHOSTS; i += 1) {
        publishGen(`gx-${i}`, 0, [], 1);
      }
      await materialize('ep-1');

      // producer：超界 basis 如实不发布——行成未证明代（不截断引用、不伪造闭包）。
      expect(summaryRow('ep-1')!.basis_json).toBeNull();
      const qual = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      expect(qual.status).toBe('unverified');
      expect(qual.reason).toBe('dependency-unverified');
      // 重物化稳定：同一不可证形状不再产环（无 gen 抖动、仍 NULL）。
      await materialize('ep-1');
      expect(summaryRow('ep-1')!.basis_json).toBeNull();

      // consumer 成对界：即便把「本应发布的 4097 ref basis」手工 UPDATE 进库，消费侧同样拒。
      setSummaryBasis(
        'ep-1',
        Array.from({ length: ENVELOPE_REFS + 1 }, (_, i) => ghostGenRef(i)),
      );
      const refused = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      expect(refused.status).toBe('unverified');
      expect(refused.reason).toBe('dependency-unverified');
      expect(refused.detail).toContain('per-basis envelope');
    });

    it('§2-f 传递信封（root integration finding）：顶层 1503 ≤ 4096 但传递展开 > 4096 → producer 发布前拒（旧顶层检查放行）+ consumer 同界拒', async () => {
      // root 指名的实际错配形状：根 basis 顶层 length 在 4096 之下（旧 producer 唯一闸放行），
      // 但每个被消费 episode 的 gen 又各自携带真实 basis 依赖——回放是传递的，consumer 的
      // 4096 是「同一次请求全量展开」预算，不是每层各 4096。1500 ghost × 3 file refs 嵌套
      // 展开 ≈ 7500+ > 4096：producer 必须在发布前按同一记账走查拒（不得发布 consumer 必拒
      // 的「自称完整/当前」basis），consumer 对手工塞入的同一形状同样拒。
      const GHOSTS = 1500;
      for (let i = 0; i < GHOSTS; i += 1) {
        publishGen(`gx-${i}`, 0, [chapterFileRef(0), chapterFileRef(1), chapterFileRef(2)], 1);
      }
      publishGen('ep-1', 0, [chapterFileRef(1)], 1);
      await materialize('ep-1');

      const row = summaryRow('ep-1');
      // 顶层长度本身在数组闸之下（这是旧闸的盲区）：手工重建出 producer 将要写的形状作证。
      // 顶层 = 2（basis 闭包）+ 1501（消费 episode 的 gen 引用，含 ep-1 自身）= 1503 ≤ 4096。
      const topRef = getDb()
        .prepare('SELECT COUNT(DISTINCT episode_id) AS n FROM closure_world_slice')
        .get() as { n: number };
      expect(topRef.n).toBe(GHOSTS + 1); // 1501 个消费 episode —— 顶层 1503 < 4096，非数组闸形态

      // producer：传递走查（根 1503 + 各 gen basis 3×1500 + 1）> 4096 → 如实不发布（NULL
      // 未证明代）。旧顶层-only 检查在此放行 → 产生「发布即永久不可证」basis——判别面。
      expect(row!.basis_json).toBeNull();
      // 重物化稳定 NULL（同一形状不再产环、不静默丢引用）。
      await materialize('ep-1');
      expect(summaryRow('ep-1')!.basis_json).toBeNull();

      // consumer 成对界：手工塞入「旧 producer 会发布的完整 1503-ref basis」（闭包 2 + 全部
      // 消费 gen 引用——等价 producer 形状，不截断不丢 ref），消费侧按同一请求级预算拒。
      const handBasis: SourceRef[] = [genRef('ep-1', 1)];
      for (let i = 0; i < GHOSTS; i += 1) {
        handBasis.push(genRef(`gx-${i}`, 1));
      }
      // 弱闭包闸需 world-generation ref（genRef 满足）；再补 producer 会写的章文件证据 ref。
      handBasis.push(chapterFileRef(1));
      expect(handBasis.length).toBeLessThanOrEqual(ENVELOPE_REFS); // 1502 —— 顶层不越数组闸
      setSummaryBasis('ep-1', handBasis);

      const refused = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      // 传递超界在某个嵌套 gen 回放中先拒（该 gen → failing）；其后剩余根候选再进循环即见
      // remaining=0 → 根层直接拒（unverified，非 failing 汇聚的 stale——与 §2-a 的「最后候选
      // 拒→汇聚」互补：两条传播路径都是 fail-visible，词汇随拒点位置）。
      expect(refused.status).toBe('unverified');
      expect(refused.reason).toBe('dependency-unverified');
      expect(refused.detail).toContain('shared per-request total ref cap');
    });

    it('§2-g raw 计费先于校验/去重：单嵌套 basis 4096 畸形候选 + 顶层 1 = 4097 → 最后候选处共享 cap 拒（旧序零计费 → malformed 面）', async () => {
      // 旧实现顺序 = schema 校验 → seen 去重 → 计费：畸形候选全部在校验处死、共享预算零消耗，
      // 畸形洪泛可无限叠加（每 basis 4096 合法）。gate-v5 把计费挪到循环顶（raw 候选一律先扣）。
      // 构形：顶层 1 ref + 单 gen basis 恰好 4096 个畸形候选（数组闸 >4096 不触发）→ 总 4097
      // 在最后一个候选处见 remaining=0 → 共享 cap 拒。旧序对同构形零计费 → 结果面是 malformed
      // 非 cap——detail 断言即判别面（对旧实现红）。
      publishGen('ga', 1, [], 1);
      setGenBasis(
        'ga',
        JSON.stringify({
          sourceRefs: Array.from({ length: ENVELOPE_REFS }, () => ({ bogus: true })),
        }),
      );
      await materialize('ep-2');
      setSummaryBasis('ep-2', [genRef('ga', 1)]);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      expect(res.status).toBe('stale');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('shared per-request total ref cap');
    });

    it('§2-h 序列化请求级累计：2 个嵌套 basis 各 ~2.5MiB（per-basis 4MiB 之内）→ 第二个解析前拒（旧实现逐 basis 各过 → current）', async () => {
      // per-basis 4MiB 闸只看单条 basis_json；两个 2.5MiB 的嵌套 basis 各自合法、合计 5MiB——
      // parse 工作量是请求级的。gate-v5 charsBudget（初值=REPLAY_BASIS_JSON_MAX_CHARS）在
      // 每条 JSON.parse 之前先扣请求总额，第二个 basis 解析前即拒（fail-visible，不截断）。
      const half = Math.floor(ENVELOPE_JSON_CHARS / 2) + 1024 * 512; // ~2.5MiB > 4MiB/2
      for (const genId of ['ha', 'hb']) {
        publishGen(genId, 1, [], 1);
        // 单 basis：1 个真实 file ref + padding 撑长（per-basis 闸 4MiB 之内通过）。
        setGenBasis(
          genId,
          JSON.stringify({ sourceRefs: [chapterFileRef(0)], padding: 'A'.repeat(half) }),
        );
      }
      await materialize('ep-2');
      setSummaryBasis('ep-2', [genRef('ha', 1), genRef('hb', 1)]);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      // 新预算：ha 扣 2.5MiB 后余 <1.5MiB < hb 长度 → 解析前拒 → 依赖不可证汇聚 stale。
      // 旧实现：ha/hb 各过 per-basis 闸、各 1 个 current file ref → status='current' —— 红。
      expect(res.status).toBe('stale');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('shared per-request serialized basis work envelope');
    });

    it('§2-i root 序列化同账本计费：root ~0.28MiB + 单嵌套 ~3.95MiB（各在 per-basis 4MiB 内、嵌套合计 <4MiB）→ producer 拒 + consumer 同拒（gate-v5 走查只收嵌套会放行）', async () => {
      // gate-v6 2a 判别面：消费侧 charsBudget 从顶层 basis_json 就开始收（顶层 summary 行与嵌套
      // 同一账本）；gate-v5 走查 chars 从 0 起、只收嵌套——root 本身 ~0.28MiB 的真实序列化被漏收。
      // 形状：root（闭包 2 + 1002 个消费 gen 引用 ≈ 0.28MiB）+ hn 嵌套 ~3.95MiB + 1000 ghost
      // 嵌套各 ~100B：旧走查合计 ≈ 4.05MiB < 4MiB → 放行（发布即消费侧必拒的 AC 违例）；
      // gate-v6 走查 root 先收（writer 同形 JSON.stringify({sourceRefs})，非估算固定开销）
      // → 合计 ≈ 4.33MiB > 4MiB → 如实拒。两侧余量各 >100KB，不骑边界。
      const GHOSTS = 1000;
      for (let i = 0; i < GHOSTS; i += 1) {
        publishGen(`gx-${i}`, 0, [], 1);
      }
      publishGen('hn', 0, [chapterFileRef(0)], 1);
      publishGen('ep-1', 0, [chapterFileRef(1)], 1);
      // hn 嵌套撑到 ~3.95MiB（per-basis 4MiB 闸之内通过；sourceRefs 保留真实 file ref 语义）。
      const hnJson = JSON.stringify({
        sourceRefs: [chapterFileRef(0)],
        draftSha256: sha('hn#1'),
        padding: 'A'.repeat(3_950_000),
      });
      expect(hnJson.length).toBeGreaterThan(ENVELOPE_JSON_CHARS - 256 * 1024); // 判别前提：嵌套接近限
      expect(hnJson.length).toBeLessThan(ENVELOPE_JSON_CHARS); // per-basis 闸内
      setGenBasis('hn', hnJson);
      await materialize('ep-1');

      // producer：root 先收（~0.28MiB）+ ghost 嵌套（~100KiB）+ hn 嵌套 3.95MiB > 4MiB → 拒。
      expect(summaryRow('ep-1')!.basis_json).toBeNull();
      await materialize('ep-1');
      expect(summaryRow('ep-1')!.basis_json).toBeNull(); // 重物化稳定拒

      // consumer 成对：手工塞入「旧走查会放行的完整 1004-ref basis」（等价 producer 意图形状，
      // 不截断不丢 ref），消费侧同账本（顶层 0.28MiB + hn 3.95MiB > 4MiB）→ hn 解析前拒 →
      // 汇聚 stale（mirror §2-a/§2-h 的失败传播词汇）。
      const handBasis: SourceRef[] = [genRef('hn', 1), genRef('ep-1', 1)];
      for (let i = 0; i < GHOSTS; i += 1) {
        handBasis.push(genRef(`gx-${i}`, 1));
      }
      handBasis.push(chapterFileRef(1));
      expect(handBasis.length).toBeLessThanOrEqual(ENVELOPE_REFS); // 1004 —— 顶层不越数组闸
      setSummaryBasis('ep-1', handBasis);

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      expect(res.status).toBe('stale');
      expect(res.reason).toBe('dependency-unverified');
      expect(res.detail).toContain('shared per-request serialized basis work envelope');
    });

    it('§2-j 环（ca→cb→ca）：进行中 ≠ 已完成 → 递归到深度帽拒（gate-v5 走查入栈即标记会提前终止放行）——producer NULL + consumer 同拒', async () => {
      // gate-v6 2b 判别面：消费侧 memo 只在资格**完成后**写入——进行中的 ref 不算完成，环会
      // 一直递归到 DERIVED_BASIS_REPLAY_DEPTH_CAP 被拒。gate-v5 走查全局 walked **入栈即标记**：
      // ca 二次到访已在集合 → 静默跳过 → 环提前终止放行（分歧点——会发布消费侧必拒的 basis）。
      // gate-v6 走查前向 DFS + 完成后 memo：与消费侧同判（深度帽词汇）。
      publishGen('ca', 0, [genRef('cb', 1)], 1);
      publishGen('cb', 0, [genRef('ca', 1)], 1);
      // ep-2 自身 gen 开窗（storyTimeEnd 由本章 slices 决定——无自身 slice 则窗为 null、
      // 全部 ghost 排除在消费方外，§2-e/§2-f 的 ep-1 同款前提）。
      publishGen('ep-2', 0, [chapterFileRef(1)], 1);
      await materialize('ep-2');

      // producer：ca→cb→ca(进行中)→cb→… 深度 4+1>4 → 'depth' 拒 → NULL 未证明代。
      expect(summaryRow('ep-2')!.basis_json).toBeNull();
      await materialize('ep-2');
      expect(summaryRow('ep-2')!.basis_json).toBeNull(); // 稳定拒，不产环

      // consumer 成对：同形状手工塞入 → 同判。深度帽拒发生在递归叶（unverified），中间层以
      // stale 汇聚上行（sourceObserver :1046——stale 依赖映射 dependency-not-current）；root
      // detail 逐层内嵌终止于叶的 depth-cap 词汇——判别面在 detail，非顶层 reason 字面。
      setSummaryBasis('ep-2', [genRef('ca', 1)]);
      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      expect(res.status).toBe('stale');
      expect(res.detail).toContain('beyond depth cap');
    });

    it('§2-k 合法共享浅菱形：gtop→{gL,gR}→同一章文件——两侧都必须放行（防过度拒绝对照组）', async () => {
      // gate-v6 2b 对照组：共享 file ref 的合法重复消费（菱形汇聚）不是环也不是预算滥用——
      // per-basis 计费 + 完成后 memo 语义下走查必须放行、basis 如实发布，消费侧同判 current。
      publishGen('gL', 0, [chapterFileRef(0)], 1);
      publishGen('gR', 0, [chapterFileRef(0)], 1);
      publishGen('gtop', 0, [genRef('gL', 1), genRef('gR', 1)], 1);
      // ep-2 自身 gen 开窗（同 §2-j 注——无自身 slice 则窗为 null、菱形排除在消费方外）。
      publishGen('ep-2', 0, [chapterFileRef(1)], 1);
      await materialize('ep-2');

      expect(summaryRow('ep-2')!.basis_json).not.toBeNull();

      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-2' },
      });
      expect(res.status).toBe('current');
    });
  },
);
