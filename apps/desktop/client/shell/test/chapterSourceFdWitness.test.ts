/**
 * task2 gate-v4（2026-10-22）：checked reader 三个实际安全缺口的聚焦用例——
 *  1. 身份不可证（dev/ino 全零，size+mtime 不近似）→ 任何字节读出/observeRaw **之前**拒
 *     （chapters 根身份与打开后 FD 身份两个捕获点分别验证）；
 *  2. 同一 FD 消费中的 in-place append（真文件在首读回调窗口被改）→ 不稳定快照在
 *     observeRaw/返回 text **之前**拒（不得把截断/撕裂字节当完整当前源）；
 *  3. EBUSY/EACCES（open 抛非 ENOENT）→ unavailable 且**现存 chunk 行保留**；注册项目根
 *     缺失/不可建立（root-unavailable）不清行；根仍合格下的单章真 ENOENT 仍清行（旧语义）；
 *  4. closeSync 失败可见：text 仍返回已验证字节但携带 closeWarning（不谎称干净关闭）；
 *  5. supplement1150：消费中 in-place **同尺寸**改写（identity/size/读出字节数全不变）→
 *     唯 mtimeNs/ctimeNs 见证移动 → 旧三比守卫（identity/size/total）放行、新见证拒。
 *
 * 文件系统见证用窄化 node:fs partial mock（其余函数全委托真 fs）；DB/项目 fixture 与
 * chapterSourceContainment 同一真实 seam（ensureProject/getDb/reindexChapter）。
 * 本文件属**受控功能性删除场景**：true-ENOENT 用例会删除本用例自建的章节文件（fresh
 * fixture、非清理）；除此之外**不做任何 teardown/清理**（fixture 根整体保留，gate-v4 无清理纪律）。
 */
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-chapter-fdwitness',
);
const PROJECT_DIR = path.join(TEST_HOME, 'my-project');

/** 窄化 fs mock 的注入开关（每用例自带 afterEach 复位；只影响显式 arm 的调用）。 */
const ctl = vi.hoisted(() => ({
  zeroChaptersIdentity: false,
  zeroFileIdentity: false,
  appendOnFirstRead: false,
  sameSizeRewriteOnFirstRead: false,
  rewriteBytes: undefined as Buffer | undefined,
  failOpenCode: undefined as string | undefined,
  failCloseOnce: false,
  openTarget: undefined as string | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrapped = {
    ...actual,
    openSync(p: unknown, flags: unknown): number {
      if (ctl.failOpenCode !== undefined && typeof p === 'string' && p.endsWith('.md')) {
        const code = ctl.failOpenCode;
        ctl.failOpenCode = undefined;
        const err = new Error(`injected open failure (${code})`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      }
      const fd = actual.openSync(p as never, flags as never);
      if (typeof p === 'string') ctl.openTarget = p;
      return fd;
    },
    statSync(p: unknown, opts?: unknown) {
      const st = actual.statSync(p as never, opts as never);
      // vi.mock 工厂被提升——不得引用模块级 import（TDZ）；用字面量正则替代 path.basename。
      // 覆写保留 Stats/BigIntStats 原型方法（isDirectory 等）——plain spread 会丢原型；
      // dev/ino 用 BigInt 0n 覆写（gate-v4 身份读的是 {bigint:true} BigIntStats）。
      if (ctl.zeroChaptersIdentity && typeof p === 'string' && /[/\\]chapters$/.test(p)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: 0n, ino: 0n });
      }
      return st;
    },
    fstatSync(fd: number, opts?: unknown) {
      const st = actual.fstatSync(fd, opts as never);
      if (ctl.zeroFileIdentity) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: 0n, ino: 0n });
      }
      return st;
    },
    readSync(
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ): number {
      if (ctl.appendOnFirstRead) {
        ctl.appendOnFirstRead = false;
        // 真实 in-place 改写：首读前向**已打开的同一文件**追加字节（FD 保持有效，size 见证移动）。
        if (ctl.openTarget !== undefined)
          actual.appendFileSync(ctl.openTarget, 'APPENDED-MID-READ');
      }
      if (ctl.sameSizeRewriteOnFirstRead) {
        ctl.sameSizeRewriteOnFirstRead = false;
        // supplement1150 真实 in-place **同尺寸**改写：原始 fs 方法（独立 FD 'r+' + writeSync
        // 等长替换原位置），非伪造 stat 元数据。identity/size/读出字节数均不动——旧守卫放行，
        // 唯 mtimeNs/ctimeNs 移动。前置短暂忙等跨过粗粒度时间戳 FS 的同刻盲区（ext4 jiffies
        // 级；NTFS 100ns 本无碍——只为可移植，非伪造时序）。
        if (ctl.openTarget !== undefined && ctl.rewriteBytes !== undefined) {
          const spinUntil = Date.now() + 6;
          while (Date.now() < spinUntil) {
            /* 6ms 忙等：确保新 mtime 落入下一时间戳刻度 */
          }
          const wfd = actual.openSync(ctl.openTarget, 'r+');
          try {
            actual.writeSync(wfd, ctl.rewriteBytes, 0, ctl.rewriteBytes.length, 0);
          } finally {
            actual.closeSync(wfd);
          }
        }
      }
      return actual.readSync(fd, buffer, offset, length, position);
    },
    closeSync(fd: number): void {
      if (ctl.failCloseOnce) {
        ctl.failCloseOnce = false;
        const err = new Error('injected close failure (EBUSY)') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return actual.closeSync(fd);
    },
    promises: {
      ...actual.promises,
      async open(p: unknown, flags?: unknown, mode?: unknown) {
        if (ctl.failOpenCode !== undefined && typeof p === 'string' && p.endsWith('.md')) {
          const code = ctl.failOpenCode;
          ctl.failOpenCode = undefined;
          const err = new Error(`injected open failure (${code})`) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
        return actual.promises.open(p as never, flags as never, mode as never);
      },
    },
  };
  return { ...wrapped, default: wrapped };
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
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { readChapterSourceChecked, reindexChapter } from '../main/db/chapterChunkIndexer';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';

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

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

describe.skipIf(!sqliteUsable)('checked reader gate-v4：身份/快照/close/根不可用', () => {
  let PID = '';

  beforeAll(() => {
    mkdirSync(path.join(PROJECT_DIR, 'chapters'), { recursive: true });
    saveProject(PROJECT_DIR, createEmptyProjectDocument('TestFDW', 'novel'));
    writeFileSync(
      path.join(PROJECT_DIR, 'chapters', 'w-a.md'),
      '# witness-a\n\n正文甲。\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJECT_DIR, 'chapters', 'w-rows.md'),
      '# rows\n\n行保留用例正文。\n',
      'utf-8',
    );
    ensureProject({
      name: 'TestFDW',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_DIR),
      path: path.resolve(PROJECT_DIR),
    });
    PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
    getDb();
  });
  // 无清理 teardown（gate-v4 纪律）：fixture 根整体保留；仅关 DB 连接避免句柄泄漏。
  afterAll(() => {
    closeDb();
  });
  afterEach(() => {
    ctl.zeroChaptersIdentity = false;
    ctl.zeroFileIdentity = false;
    ctl.appendOnFirstRead = false;
    ctl.sameSizeRewriteOnFirstRead = false;
    ctl.rewriteBytes = undefined;
    ctl.failOpenCode = undefined;
    ctl.failCloseOnce = false;
    ctl.openTarget = undefined;
  });

  it('身份不可证（chapters 根 dev/ino 全零）→ unavailable + 零字节回调（不近似身份）', () => {
    ctl.zeroChaptersIdentity = true;
    let observed = 0;
    const outcome = readChapterSourceChecked(PROJECT_DIR, 'w-a', () => {
      observed += 1;
    });
    expect(outcome.kind).toBe('unavailable');
    expect((outcome as { reason: string }).reason).toBe('unreadable');
    expect((outcome as { detail: string }).detail).toContain('identity not provable');
    expect(observed).toBe(0);
  });

  it('身份不可证（打开后 FD dev/ino 全零）→ unavailable + 零字节回调（读前拒）', () => {
    ctl.zeroFileIdentity = true;
    let observed = 0;
    const outcome = readChapterSourceChecked(PROJECT_DIR, 'w-a', () => {
      observed += 1;
    });
    expect(outcome.kind).toBe('unavailable');
    expect((outcome as { reason: string }).reason).toBe('unreadable');
    expect((outcome as { detail: string }).detail).toContain('identity not provable');
    expect(observed).toBe(0);
  });

  it('消费中 in-place append（同一 FD）→ 不稳定快照在 observeRaw 之前拒', () => {
    ctl.appendOnFirstRead = true;
    let observed = 0;
    const outcome = readChapterSourceChecked(PROJECT_DIR, 'w-a', () => {
      observed += 1;
    });
    expect(outcome.kind).toBe('unavailable');
    expect((outcome as { reason: string }).reason).toBe('race-detected');
    expect((outcome as { detail: string }).detail).toContain('unstable snapshot refused');
    expect(observed).toBe(0);
  });

  it('supplement1150：消费中 in-place 同尺寸改写（同一 FD）→ mtimeNs/ctimeNs 见证在 observeRaw 之前拒', () => {
    // 专用 fixture（用例内自建）：A/B 等长不同字节。改写后 identity/size/读出字节数与读前
    // **完全一致**——旧三比守卫（identity/size/total）对此放行（返回 B 字节当完整快照）；
    // 唯 mtimeNs/ctimeNs 同 FD 前后见证移动 → 新守卫拒。判别面即在此。
    const swapPath = path.join(PROJECT_DIR, 'chapters', 'w-swap.md');
    const A = '# swap-a\n\n' + 'x'.repeat(4096) + '\n';
    const B = '# swap-b\n\n' + 'y'.repeat(4096) + '\n';
    writeFileSync(swapPath, A, 'utf-8');
    expect(Buffer.byteLength(B, 'utf-8')).toBe(Buffer.byteLength(A, 'utf-8'));
    ctl.rewriteBytes = Buffer.from(B, 'utf-8');
    ctl.sameSizeRewriteOnFirstRead = true;
    let observed = 0;
    const outcome = readChapterSourceChecked(PROJECT_DIR, 'w-swap', () => {
      observed += 1;
    });
    expect(outcome.kind).toBe('unavailable');
    expect((outcome as { reason: string }).reason).toBe('race-detected');
    const detail = (outcome as { detail: string }).detail;
    expect(detail).toContain('unstable snapshot refused');
    expect(detail).toContain('mtimeNs/ctimeNs witness changed');
    expect(observed).toBe(0);
    // 改写确为真实落盘（原始 fs read/write 方法交织，非伪造 stat 元数据）：字节已换为 B。
    expect(readFileSync(swapPath, 'utf-8')).toBe(B);
  });

  it('closeSync 失败可见：text 仍返回已验证字节 + closeWarning（不谎称干净关闭）', () => {
    ctl.failCloseOnce = true;
    const outcome = readChapterSourceChecked(PROJECT_DIR, 'w-a');
    expect(outcome.kind).toBe('text');
    if (outcome.kind === 'text') {
      expect(outcome.text).toContain('witness-a');
      expect(outcome.closeWarning).toContain('fd close failed');
    }
  });

  it('EBUSY（open 抛非 ENOENT）→ reindex unavailable 且现存行保留', async () => {
    const first = await reindexChapter(PID, PROJECT_DIR, 'w-rows', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
    });
    expect(first.outcome).toBe('written');
    const rowCount = (): number =>
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='w-rows'",
          )
          .get(PID) as { n: number }
      ).n;
    expect(rowCount()).toBeGreaterThan(0);
    ctl.failOpenCode = 'EBUSY';
    const res = await reindexChapter(PID, PROJECT_DIR, 'w-rows', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
    });
    expect(res.outcome).toBe('unavailable');
    expect(rowCount()).toBeGreaterThan(0);
  });

  it('注册项目根缺失（root-unavailable）→ reindex unavailable 且现存行保留（不wipe）', async () => {
    const rowCount = (): number =>
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='w-rows'",
          )
          .get(PID) as { n: number }
      ).n;
    expect(rowCount()).toBeGreaterThan(0);
    const missingRoot = path.join(TEST_HOME, 'no-such-project-root');
    const res = await reindexChapter(PID, missingRoot, 'w-rows', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
    });
    expect(res.outcome).toBe('unavailable');
    expect(rowCount()).toBeGreaterThan(0);
    // 直读同样 unavailable/boundary（root-unavailable ≠ 章缺席）。
    const outcome = readChapterSourceChecked(missingRoot, 'w-rows');
    expect(outcome.kind).toBe('unavailable');
    expect((outcome as { reason: string }).reason).toBe('boundary');
    expect((outcome as { detail: string }).detail).toContain('root missing/unresolvable');
  });

  it('根仍合格下的单章真 ENOENT → 仍清行（受控功能性删除场景：删本用例自建文件）', async () => {
    writeFileSync(
      path.join(PROJECT_DIR, 'chapters', 'w-gone.md'),
      '# gone\n\n待删章正文。\n',
      'utf-8',
    );
    const first = await reindexChapter(PID, PROJECT_DIR, 'w-gone', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
    });
    expect(first.outcome).toBe('written');
    const rowCount = (): number =>
      (
        getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='w-gone'",
          )
          .get(PID) as { n: number }
      ).n;
    expect(rowCount()).toBeGreaterThan(0);
    // 受控功能性删除（非清理）：模拟作者删章。
    const { rmSync } = await import('node:fs');
    rmSync(path.join(PROJECT_DIR, 'chapters', 'w-gone.md'), { force: true });
    const res = await reindexChapter(PID, PROJECT_DIR, 'w-gone', {
      resolveModel: () => stubModel(),
      embedBatch: async (_m, texts) => texts.map((_, i) => vec1024(i)),
    });
    expect(res.outcome).toBe('missing');
    expect(rowCount()).toBe(0);
  });
});
