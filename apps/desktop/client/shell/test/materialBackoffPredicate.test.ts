/**
 * task2 gate-v6 §1（root §3 material finding 补完，2026-10-22 channel fix）：materialIndexer
 * 退避**谓词**有限判定集——gate-v5 已把 backfill 无指纹退避从「身份等值即跳」收窄为
 * 「too-large 且现时 size > 现时限 且身份一致」；本文件用真实 DB/registry/parser API 钉死
 * 三条判别面（不重拷生产条件，走 registerMaterial / backfillGlobalMaterials 端到端）：
 *
 *  §1-a A-too-large→B-small interleave（root 指名的原 stat 缝）：materialIngest 的 stat 门
 *      （node:fs/promises.stat）按 A 的真实结果拒收后、注册侧失败见证 statSync（node:fs）
 *      采样前，A 被替换为小 B——行会记 reason='too-large' + sourceSizeBytes=B.small。旧实现
 *      （身份等值即跳）backfill 按 B.small 重算身份恰与行一致 → 永久跳过 B；gate-v6 谓词
 *      （现时 size > 现时限）不成立 → 完整路径重证 → B 如实登记。缝用 keyed+armed 的
 *      fs/promises.stat 单发 wrapper 还原：返回 A 的**真实** stat 结果、返回前把**真** B
 *      字节落盘（非 mock 返回值/非事后哈希）。
 *  §1-b 未替换的超限原件（对照组）：谓词现时仍成立 → 退避稳定收敛（两轮 backfill 全
 *      skipped、ingestedAt 零 DB 写）——防谓词收窄过度（把仍超限的也重试）。
 *  §1-c post-read durable（parse-failed）无指纹 legacy 行：size 单独不构成「这些字节失败过」
 *      的证据（post-read 失败的证明只有消费缝 sourceByteHash）→ 不按 size 跳过 → 完整重证
 *      一次，合法替换如实登记、新消费证明在案。
 *
 * gate-v6 纪律：fresh 临时根（进程唯一、无旧 fixture 复用）、无 teardown/清理（仅 afterAll
 * closeDb）、fixture 整体保留；测试间状态由车道内容累积（backfill 计数按在案文件数断言）。
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import type { StatOptions } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';

// gate-v6：fresh mkdtemp 语义的独占根（每次进程运行唯一——不落在工作区旧固定测试目录）。
// vi.hoisted 早于模块 import 求值——node 模块经 require 取真身（home mock 之前）。
const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pathMod = require('node:path') as typeof import('node:path');
  return pathMod.join(os.tmpdir(), `closure-backoff-pred-${process.pid}-${Date.now()}`);
});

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

/**
 * gate-v6 §1-a interleave 缝（mirror chapterSourceFdWitness 的 keyed+armed wrapper 形）：
 * 只对 armed 目标**单发**——先取 A 的真实 stat 结果，再把真 B 字节写盘，最后返回 A 的结果
 * （stat 门按 A 拒、随后一切 node:fs statSync 见 B）。非目标路径全走真身。
 */
const statCtl = vi.hoisted(() => ({ armed: false, targetAbs: '', swapContent: '', fired: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (async (target: string, opts?: StatOptions) => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pathMod = require('node:path') as typeof import('node:path');
      if (statCtl.armed && pathMod.resolve(target) === statCtl.targetAbs) {
        statCtl.armed = false;
        statCtl.fired += 1;
        const aStats = await actual.stat(target, opts); // A 真身（此刻盘上仍是 A）
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fsMod = require('node:fs') as typeof import('node:fs');
        fsMod.writeFileSync(target, statCtl.swapContent, 'utf-8'); // 真 B 落盘（替换侧竞态）
        return aStats;
      }
      return actual.stat(target, opts);
    }) as typeof import('node:fs/promises')['stat'],
  };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  backfillProjectMaterials,
  getMaterialRow,
  hashSourceFileBytes,
  materialFailureBackoffIdentity,
  registerMaterial,
} from '../main/db/materialIndexer';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { MATERIAL_MAX_FILE_BYTES, materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
import { buildEpubFixture } from './fixtures/documentFixtures';

// better-sqlite3 ABI gate（mirror materialIndexer.test.ts）：plain-Node vitest 下 skip。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

/** 项目车道根（隔离在 TEST_HOME 下；gate-v6 §1 TOCTOU 退避谓词测试——全局车道现已强制 source-changed fail-closed）。 */
const PROJECT_DIR = path.join(TEST_HOME, 'work-backoff');
const PROJECT_MATERIALS = path.join(PROJECT_DIR, 'materials');
let PROJECT_ID = '';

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

function embedDeps() {
  return {
    resolveModel: () => stubModel(),
    embedBatch: async (_m: ResolvedModel, texts: string[]) =>
      texts.map((_, i) => {
        const v = new Array(EMBED_DIM).fill(0);
        v[i] = 1;
        return v;
      }),
  };
}

/** 高置信章标样文（正则章界——无 LLM 内核也收敛，mirror materialIndexer.test chapteredNovel 形）。 */
function chapteredBody(): string {
  return `第一章 风起\n\n${'墨'.repeat(600)}。\n\n${'雨'.repeat(600)}。`;
}

describe.skipIf(!sqliteUsable)(
  'material backoff predicate（gate-v6 §1：退避主张 ≠ 失败谓词）',
  () => {
    beforeAll(async () => {
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      mkdirSync(PROJECT_MATERIALS, { recursive: true });
      saveProject(PROJECT_DIR, createEmptyProjectDocument('Backoff Test', 'novel'));
      getDb();
      PROJECT_ID = ensureProject({
        name: 'Backoff Test',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_DIR),
        path: path.resolve(PROJECT_DIR),
      }).projectId;
    });
    afterAll(async () => {
      closeDb(); // gate-v6 无清理纪律：仅关库，fixture 根整体保留
    });

    it('§1-a A-too-large→B-small interleave：stat 门按 A 拒 + 缝内真 B 落盘 → 行见证=B.size（TOCTOU 缝证明），backfill 谓词重证不跳过 → B 如实登记', async () => {
      const rel = 'gatev6-interleave.txt';
      const abs = path.join(PROJECT_MATERIALS, rel);
      // A：真超限文件（stat 门将按它拒收）。
      writeFileSync(abs, Buffer.alloc(MATERIAL_MAX_FILE_BYTES + 65536, 0x61));
      // B：真合法内容（高置信章标——B 被登记时无 LLM 内核也收敛）。
      const bContent = chapteredBody();
      const bSize = Buffer.byteLength(bContent, 'utf-8');
      statCtl.targetAbs = path.resolve(abs);
      statCtl.swapContent = bContent;
      statCtl.armed = true;

      const res = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_DIR },
        rel,
        embedDeps(),
      );
      expect(statCtl.fired).toBe(1); // 缝单发命中（stat 门正是被拦的那个调用）
      expect(statCtl.armed).toBe(false);
      expect(res.outcome).toBe('rejected');
      expect(res.reason).toBe('too-large');
      const materialId = res.materialId!;
      const row = getMaterialRow(materialId)!;
      expect(row.status).toBe('failed');
      expect(row.sourceByteHash).toBeUndefined(); // pre-read 失败无消费证明（E6——不伪造）
      const backoff = row.quality.failureBackoff!;
      expect(backoff.reason).toBe('too-large');
      // TOCTOU 缝证明本体：注册侧失败见证（statSync，node:fs——未被 wrapper 触及）采到的是
      // 已落盘的 B.size，身份因此按 B.small 派生——旧实现 backfill 按同一 B.small 重算身份
      // 恰好命中 → 永久跳过 B。
      expect(backoff.sourceSizeBytes).toBe(bSize);
      expect(backoff.identity).toBe(
        materialFailureBackoffIdentity('too-large', bSize, MATERIAL_MAX_FILE_BYTES),
      );
      expect(statSync(abs).size).toBe(bSize); // 盘上确为真 B（非 mock 返回值）

      // 判别面：gate-v6 谓词（现时 size > 现时限）对 B 不成立 → 退避主张失效 → 完整路径重证。
      const bf = await backfillProjectMaterials(PROJECT_DIR, embedDeps());
      expect(bf.skipped).toBe(0);
      expect(bf.registered).toBe(1);
      const row2 = getMaterialRow(materialId)!;
      expect(row2.status).toBe('ready');
      expect(row2.quality.failureBackoff).toBeUndefined();
      expect(row2.sourceByteHash).toBe(hashSourceFileBytes(abs)); // 真实消费证明（内核消费缝）
      // 收敛：B 未变 → 再 backfill 快路跳过（零重复登记）。
      const bf2 = await backfillProjectMaterials(PROJECT_DIR, embedDeps());
      expect(bf2.skipped).toBe(1);
      expect(bf2.registered).toBe(0);
    });

    it('§1-b 未替换的超限原件（对照组）：谓词现时仍成立 → 退避稳定收敛（两轮 backfill 全 skipped、零 DB 写）', async () => {
      const rel = 'gatev6-still-huge.txt';
      const hugeSize = MATERIAL_MAX_FILE_BYTES + 65536;
      writeFileSync(path.join(PROJECT_MATERIALS, rel), Buffer.alloc(hugeSize, 0x61));
      let tick = 0;
      const deps = { ...embedDeps(), now: () => new Date(1700000000000 + tick++ * 1000) };
      const res = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, rel, deps);
      expect(res.outcome).toBe('rejected');
      expect(res.reason).toBe('too-large');
      const row = getMaterialRow(res.materialId!)!;
      expect(row.quality.failureBackoff!.sourceSizeBytes).toBe(hugeSize);
      const ingestedAt1 = row.provenance.ingestedAt;

      // 谓词重证命中（现时仍超限 + 身份一致）→ 跳过；§1-a 的 ready B 走快路同计 skipped=2。
      const r1 = await backfillProjectMaterials(PROJECT_DIR, deps);
      expect(r1.skipped).toBe(2);
      expect(r1.registered).toBe(0);
      const r2 = await backfillProjectMaterials(PROJECT_DIR, deps);
      expect(r2.skipped).toBe(2);
      // 时钟在动而 ingestedAt 不动——零 DB 写证明（若谓词失效重复登记，ingestedAt 必然前移）。
      expect(getMaterialRow(res.materialId!)!.provenance.ingestedAt).toBe(ingestedAt1);
    });

    it('§1-c post-read durable（parse-failed）无指纹 legacy 行：size 单独不构成失败证据 → 不跳过、完整重证 → 合法替换如实登记', async () => {
      const rel = 'gatev6-legacy.epub';
      const abs = path.join(PROJECT_MATERIALS, rel);
      writeFileSync(abs, 'definitely not a zip archive', 'utf-8');
      const deps = embedDeps();
      const reg = await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, rel, deps);
      const materialId = reg.materialId ?? materialIdFor('project', `materials/${rel}`, PROJECT_ID);
      let row = getMaterialRow(materialId)!;
      expect(row.status).toBe('failed');
      expect(row.quality.failureBackoff!.reason).toBe('parse-failed');
      const oldHash = row.sourceByteHash!;
      expect(oldHash).toBeDefined(); // post-read durable：消费证明在案

      // legacy 化：抹掉消费指纹（模拟加列前存量行），保留退避声明（reason + size 见证 + 身份）。
      getDb()
        .prepare('UPDATE closure_material SET source_byte_hash=NULL WHERE material_id=?')
        .run(materialId);
      // 换上合法 epub（post-read 失败类的「B 侧」——真字节真解析）。
      writeFileSync(
        abs,
        buildEpubFixture({ documents: [{ href: 'c1.xhtml', body: '<p>替换后的正文。</p>' }] }),
      );

      // 判别面：对 post-read reason 按 size 单独跳过会把合法替换永久挡在退避后（旧词表门形）。
      // gate-v6 只认 too-large 的确定性 pre-read 谓词 → 其余 durable 无指纹 → 完整路径重证一次。
      const bf = await backfillProjectMaterials(PROJECT_DIR, deps);
      expect(bf.skipped).toBe(2); // §1-a 的 ready B（快路）+ §1-b 的 huge（谓词命中）
      expect(bf.registered).toBe(1);
      row = getMaterialRow(materialId)!;
      expect(row.status).toBe('ready');
      expect(row.quality.failureBackoff).toBeUndefined();
      expect(row.sourceByteHash).toBeDefined();
      expect(row.sourceByteHash).not.toBe(oldHash); // 新字节的真消费证明，非旧指纹吸附
    });
  },
);
