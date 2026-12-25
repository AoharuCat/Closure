/**
 * task2 source lifecycle（2026-10-22 channel fix，blind4/auditor3/auditor5/auditor2）：
 * 摄取身份 = 实际消费字节（解析内核读取 boundary），非事后盘上字节；legacy 无指纹行
 * 一次性重证基线；派生文本内容变化对观察 contentHash 可见。
 *
 *   - parse 内核（真跑）：成功解析带 sourceByteHash（= 源文件字节 sha）；读前失败（missing）
 *     不带指纹（无捏造哈希——可廉价重试）。
 *   - 成功路（blind4）：解析消费 A 后、登记落库前 B 落盘（parse stub 内换文件模拟竞态）→
 *     行 source_byte_hash 必须是 sha(A)（消费身份）；随后 backfill 发现现行字节 sha(B) ≠ 行
 *     指纹 → 完整重登记 B（不跳过）。旧行为（事后哈希当时盘上字节）把 sha(B) 记在 A 的登记
 *     上 → B 永久跳过——本测试对旧实现红。
 *   - 失败路（auditor3）：durable 失败行只落消费指纹；修复后的 B 字节 ≠ A 指纹 → backfill
 *     重新登记；修复后的等值跳过随后恢复（不无限重试）。读前失败（无消费指纹）→ 显式清缝
 *     （旧行指纹被抹，不残留）。
 *   - legacy（auditor5）：成功行 / 失败行 NULL 字节指纹（历史库）→ mtime 快路与 failed 退避
 *     均不信任 → 完整登记一次重证基线（此后指纹恒在，等值跳过恢复）。
 *   - 派生观察缝（auditor2）：materialDerivedContentHash 返回派生 .md 实文哈希——人工修订
 *     派生文本后哈希变化（观察 contentHash 不再锚 stale closure_material.content_hash）。
 *
 * mirror materialIndexer.test.ts harness（真 db + 真 parseDocumentToMarkdown txt 直读）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-material-consumed-identity',
);
const PROJECT_DIR = path.join(TEST_HOME, 'my-project');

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

import {
  backfillProjectMaterials,
  getMaterialRow,
  materialDerivedContentHash,
  registerMaterial,
} from '../main/db/materialIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  derivedRelPathFor,
  materialIdFor,
  materialSourcePath,
  normalizeMaterialRelPath,
} from '../main/ipc/toolHandlers/materialIngest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { parseDocumentToMarkdown } from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { rmBestEffort } from './rmBestEffort';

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
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

const sha = (content: string | Buffer): string =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

const CONTENT_A = '# A\n\n第一版原件正文，解析内核消费这一份字节。\n';
const CONTENT_B = '# B\n\n第二版原件正文（竞态后落盘的修复内容）。\n';
const CONTENT_C = '# C\n\n修复后的第三版（failed 重发现路径）。\n';

let PID: string | undefined;

function writeSource(content: string): void {
  const full = path.join(PROJECT_DIR, 'materials', 'race.txt');
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('node:fs').readFileSync(path.join(PROJECT_DIR, 'materials', 'race.txt'), 'utf-8');
}

function row() {
  const rel = normalizeMaterialRelPath('race.txt')!;
  return getMaterialRow(materialIdFor('project', materialSourcePath('project', rel), PID!));
}

function clearMaterialRows(): void {
  getDb().prepare('DELETE FROM closure_material').run();
}

describe.skipIf(!sqliteUsable)(
  'materialConsumedIdentity (blind4/auditor3/auditor5/auditor2)',
  () => {
    beforeAll(() => {
      clean();
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      mkdirSync(PROJECT_DIR, { recursive: true });
      saveProject(PROJECT_DIR, createEmptyProjectDocument('Test', 'novel'));
      ensureProject({
        name: 'Test',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_DIR),
        path: path.resolve(PROJECT_DIR),
      });
      PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
      getDb();
    });
    afterAll(clean);

    beforeEach(() => {
      clearMaterialRows();
    });

    it('parse 内核：txt 成功解析携带 sourceByteHash（= 消费字节 sha）；missing 失败不携带', async () => {
      writeSource(CONTENT_A);
      const materialsDir = path.join(PROJECT_DIR, 'materials');
      const ok = await parseDocumentToMarkdown(materialsDir, 'race.txt');
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.sourceByteHash).toBe(sha(Buffer.from(CONTENT_A, 'utf-8')));
      }

      // 读前失败（missing）：无指纹（不可捏造——后续可廉价重试）。
      const missing = await parseDocumentToMarkdown(materialsDir, 'nope.txt');
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.reason).toBe('missing');
        expect('sourceByteHash' in missing && missing.sourceByteHash !== undefined).toBe(false);
      }
    });

    it('成功路（blind4）：解析消费 A、落库前 B 落盘 → 行指纹 = sha(A)；backfill 重登记 B', async () => {
      writeSource(CONTENT_A);
      let parsedOnce = false;
      const res = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_DIR },
        'race.txt',
        {
          // parse stub：真读 A（mirror 内核读取 boundary），返回后立即把盘上换成 B——模拟
          // 「解析已消费 A / B 随后落盘」竞态。返回的 sourceByteHash = 内核消费 boundary 捕获值。
          // 调用约定 mirror materialIngest：parse(materialsRoot, rel)。
          parse: async (root: string, rel: string) => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const fs = require('node:fs');
            const fullPath = path.join(root, rel);
            const bytes = fs.readFileSync(fullPath);
            const result = await parseDocumentToMarkdown(root, rel);
            if (!parsedOnce) {
              parsedOnce = true;
              fs.writeFileSync(fullPath, CONTENT_B, 'utf-8'); // 竞态：B 落盘
            }
            return result.ok ? { ...result, sourceByteHash: sha(bytes) } : result;
          },
        },
      );
      expect(res.outcome).toBe('registered');

      // 行身份 = 实际消费的 A 字节（旧实现事后哈希当时盘上字节 → 会记 sha(B)——本断言红）。
      const r = row();
      expect(r).not.toBeNull();
      expect(r!.sourceByteHash).toBe(sha(Buffer.from(CONTENT_A, 'utf-8')));

      // backfill：现行字节 sha(B) ≠ 行指纹 sha(A) → 不得跳过——B 完整重登记。
      const secondParse = vi.fn(async (root: string, rel: string) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        const bytes = fs.readFileSync(path.join(root, rel));
        const result = await parseDocumentToMarkdown(root, rel);
        return result.ok ? { ...result, sourceByteHash: sha(bytes) } : result;
      });
      const bf = await backfillProjectMaterials(PROJECT_DIR, { parse: secondParse });
      expect(bf.registered).toBe(1);
      expect(bf.skipped).toBe(0);
      expect(secondParse).toHaveBeenCalledTimes(1);

      // B 已登记且指纹 = sha(B)：此后未变 backfill 走快路跳过（不无限重登记）。
      const bf2 = await backfillProjectMaterials(PROJECT_DIR, { parse: secondParse });
      expect(bf2.registered).toBe(0);
      const after = row();
      expect(after!.sourceByteHash).toBe(sha(Buffer.from(CONTENT_B, 'utf-8')));
    });

    it('失败路（auditor3）：失败行落消费指纹；修复后 B ≠ A 指纹 → 重登记；等值跳过恢复', async () => {
      writeSource(CONTENT_A);
      const failWithConsumed = async (root: string, rel: string) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        const bytes = fs.readFileSync(path.join(root, rel)); // 内核已读取（消费 boundary）
        return {
          ok: false as const,
          reason: 'parse-failed' as const,
          error: 'stub: corrupted after read',
          sourceByteHash: sha(bytes),
        };
      };
      const res = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_DIR },
        'race.txt',
        { parse: failWithConsumed },
      );
      expect(res.outcome).toBe('rejected');
      const failed = row();
      expect(failed!.status).toBe('failed');
      expect(failed!.sourceByteHash).toBe(sha(Buffer.from(CONTENT_A, 'utf-8')));

      // 修复：换 C 字节。backfill：failed 退避要求字节级证明未变——C ≠ A 指纹 → 重新发现。
      writeSource(CONTENT_C);
      const okParse = async (root: string, rel: string) => {
        const result = await parseDocumentToMarkdown(root, rel);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        return result.ok
          ? { ...result, sourceByteHash: sha(fs.readFileSync(path.join(root, rel))) }
          : result;
      };
      const bf = await backfillProjectMaterials(PROJECT_DIR, { parse: okParse });
      expect(bf.registered).toBe(1);
      expect(bf.skipped).toBe(0);
      const repaired = row();
      expect(repaired!.status).not.toBe('failed');
      expect(repaired!.sourceByteHash).toBe(sha(Buffer.from(CONTENT_C, 'utf-8')));

      // 未变（仍 C）→ 等值跳过恢复：failed/成功两路都不再重解析。
      const bf2 = await backfillProjectMaterials(PROJECT_DIR, { parse: okParse });
      expect(bf2.registered).toBe(0);
    });

    it('读前失败（无消费指纹）→ 显式清缝：旧行指纹被抹，不残留假身份', async () => {
      // 先成功登记（行带指纹）。
      writeSource(CONTENT_A);
      const okParse = async (root: string, rel: string) => {
        const result = await parseDocumentToMarkdown(root, rel);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        return result.ok
          ? { ...result, sourceByteHash: sha(fs.readFileSync(path.join(root, rel))) }
          : result;
      };
      await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'race.txt', {
        parse: okParse,
      });
      expect(row()!.sourceByteHash).toBeDefined();

      // 再触发一次读前失败（missing：文件先移走）。此失败没有消费字节——不得沿用旧指纹。
      const full = path.join(PROJECT_DIR, 'materials', 'race.txt');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('node:fs');
      fs.unlinkSync(full);
      const missing = await registerMaterial(
        { scope: 'project', projectDir: PROJECT_DIR },
        'race.txt',
        { parse: okParse },
      );
      // missing → orphan 清扫路径（CR-030 分支前），行已删——空指纹身份不再被引用。
      expect(missing.outcome).toBe('orphaned');
      expect(row()).toBeNull();
    });

    it('读后 durable 失败（无注入指纹）→ 清缝语义：failed 行 source_byte_hash NULL', async () => {
      writeSource(CONTENT_A);
      // 模拟「读后失败但内核未捕获指纹」的旧内核/外路（如真实 scanned 情形之外的兜底）：
      // 返回失败且不带 sourceByteHash。行必须不带指纹（clearSourceByteHash 清缝）。
      const bare = async () => ({
        ok: false as const,
        reason: 'parse-failed' as const,
        error: 'stub bare',
      });
      await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'race.txt', {
        parse: bare,
      });
      const r = row();
      expect(r!.status).toBe('failed');
      const dbRow = getDb()
        .prepare('SELECT source_byte_hash FROM closure_material WHERE material_id = ?')
        .get(r!.materialId) as { source_byte_hash: string | null };
      expect(dbRow.source_byte_hash).toBeNull();
      // backfill 对无指纹 failed 行不再无限期退避：重新完整登记一次（重证基线）。
      const okParse = async (root: string, rel: string) => {
        const result = await parseDocumentToMarkdown(root, rel);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        return result.ok
          ? { ...result, sourceByteHash: sha(fs.readFileSync(path.join(root, rel))) }
          : result;
      };
      const bf = await backfillProjectMaterials(PROJECT_DIR, { parse: okParse });
      expect(bf.registered).toBe(1);
    });

    it('legacy（auditor5）：成功行 NULL 字节指纹 → mtime 快路不信任，完整重登记一次', async () => {
      writeSource(CONTENT_A);
      const okParse = async (root: string, rel: string) => {
        const result = await parseDocumentToMarkdown(root, rel);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        return result.ok
          ? { ...result, sourceByteHash: sha(fs.readFileSync(path.join(root, rel))) }
          : result;
      };
      await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'race.txt', {
        parse: okParse,
      });
      // 模拟 legacy 行：抹掉字节指纹（mtime/derived 均新鲜——旧实现会 mtime-only 信任跳过）。
      getDb().prepare('UPDATE closure_material SET source_byte_hash = NULL').run();

      const probe = vi.fn(okParse);
      const bf = await backfillProjectMaterials(PROJECT_DIR, { parse: probe });
      // 无指纹 = 无字节级证明 → 不跳过，完整登记重证基线一次。
      expect(bf.registered).toBe(1);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(row()!.sourceByteHash).toBe(sha(Buffer.from(CONTENT_A, 'utf-8')));

      // 基线重证后：等值跳过恢复（零重复解析）。
      const bf2 = await backfillProjectMaterials(PROJECT_DIR, { parse: probe });
      expect(bf2.registered).toBe(0);
    });

    it('派生观察缝（auditor2）：materialDerivedContentHash 锚定派生 .md 实文——人工修订后哈希变化', async () => {
      writeSource(CONTENT_A);
      const okParse = async (root: string, rel: string) => {
        const result = await parseDocumentToMarkdown(root, rel);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('node:fs');
        return result.ok
          ? { ...result, sourceByteHash: sha(fs.readFileSync(path.join(root, rel))) }
          : result;
      };
      await registerMaterial({ scope: 'project', projectDir: PROJECT_DIR }, 'race.txt', {
        parse: okParse,
      });
      const rel = normalizeMaterialRelPath('race.txt')!;
      const sourcePath = materialSourcePath('project', rel);

      const before = materialDerivedContentHash('project', sourcePath, PID!);
      expect(before).toBeDefined();
      expect(readSource()).toContain('# A');

      // 人工修订派生 .derived.md（校对闭环——原件未动）。
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('node:fs');
      const derivedAbs = path.join(PROJECT_DIR, 'materials', derivedRelPathFor(rel));
      const originalDerived = fs.readFileSync(derivedAbs, 'utf-8');
      fs.writeFileSync(derivedAbs, `${originalDerived}\n\n【人工校订附注】\n`, 'utf-8');

      const after = materialDerivedContentHash('project', sourcePath, PID!);
      expect(after).toBeDefined();
      expect(after).not.toBe(before);
    });
  },
);
