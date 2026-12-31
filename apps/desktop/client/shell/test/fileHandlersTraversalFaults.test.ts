import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-19-agy-toolface-fix-batch-5：遍历面 readdir 失败的两侧对齐。
//
// 治前：`listFilesHandler.walk` 裸调 readdirSync——同一「目录读不动」在 search 侧跳过
// （skipped 计数），在 list 侧整体抛错。现两处同款（catch → skipped += 1; return）。
//
// 顶层例外（本批刻意保留响亮失败）：`list_files` 指向**文件**（ENOTDIR）若也走跳过路径，
// 模型侧只见空列表（桥回帧只带 output，metadata 不可见），无从分辨「空目录 / 读不动 /
// 根本不是目录」——故顶层先 `isDirectory` 判定，非目录即类型化报错。
//
// 模拟手法：partial mock `node:fs`——只让登记在案的目录抛 EACCES（真 fs 其余全通过）。
// 权限位模拟在 Windows 上不可移植（chmod 不生效），故走模块层注入。
// ─────────────────────────────────────────────────────────────────────────────

const { unreadableDirs } = vi.hoisted(() => ({ unreadableDirs: new Set<string>() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: unknown[]) => {
      if (unreadableDirs.has(String(args[0]))) {
        throw new Error('EACCES: permission denied, scandir');
      }
      return (actual.readdirSync as unknown as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
  };
});

const { degradeMentionLedgerForChapterFile, notifyUI } = vi.hoisted(() => ({
  degradeMentionLedgerForChapterFile: vi.fn(async () => undefined),
  notifyUI: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: (_: string) => '/tmp', isPackaged: false },
}));
vi.mock('../main/db/mentionLedgerDegrade', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/mentionLedgerDegrade')>()),
  degradeMentionLedgerForChapterFile,
}));
vi.mock('@closure/shell-core/core/toolNotify', () => ({
  notifyUI,
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));

import { listFilesHandler, searchHandler } from '../main/ipc/toolHandlers/fileHandlers';
import { nativeReadContextSchema } from '@closure/shared-contracts';

const TMP = path.join(process.cwd(), 'test-tmp-file-handlers-traversal');

// r4 D-C + P7：未知操作数无范围不列不读；本文件的 readdir 故障两侧对齐断言改在作者
// 整书范围下跑（skipped 计数与故障路径和范围无关——机制断言面不变）。
const AUTHOR_SCOPE = nativeReadContextSchema.parse({
  version: 1,
  projectPath: path.resolve(TMP),
  sessionId: 's1',
  workId: 'work-traversal',
  originalRequestId: 'req-1',
  target: { episodeId: 'ep-1' },
  presentationOrder: { orderedEpisodeIds: ['ep-1'], witnessSha256: 'a'.repeat(64) },
  h: { kind: 'whole-book-author-plan' },
  t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
  pov: { kind: 'author' },
  provenance: { source: 'manual-chapter', manualActionId: 'action-1' },
  contextSha256: 'a'.repeat(64),
});

function denyDirRead(dirPath: string): () => void {
  if (process.platform === 'win32') {
    const csv = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const match = csv.match(/"(S-\d-[\d-]+)"/);
    if (!match) throw new Error(`unable to resolve Windows user SID from whoami: ${csv}`);
    const sid = `*${match[1]}`;
    execFileSync('icacls', [dirPath, '/deny', `${sid}:(RD)`], {
      stdio: 'pipe',
      windowsHide: true,
    });
    return () => {
      execFileSync('icacls', [dirPath, '/remove:d', sid], {
        stdio: 'pipe',
        windowsHide: true,
      });
    };
  }
  chmodSync(dirPath, 0o000);
  return () => {
    chmodSync(dirPath, 0o755);
  };
}

function ctx() {
  return {
    params: {} as Record<string, unknown>,
    projectDir: TMP,
    sessionId: 's1',
    abort: new AbortController().signal,
    readContext: AUTHOR_SCOPE,
  };
}

describe('遍历面 readdir 失败：list / search 两侧一致跳过（CR-5）', () => {
  beforeEach(() => {
    rmBestEffort(TMP);
    mkdirSync(path.join(TMP, 'sub'), { recursive: true });
    writeFileSync(path.join(TMP, 'top.md'), 'needle top', 'utf8');
    writeFileSync(path.join(TMP, 'sub', 'inside.md'), 'needle inside', 'utf8');
    unreadableDirs.clear();
  });
  afterEach(() => {
    unreadableDirs.clear();
    rmBestEffort(TMP);
  });

  it('list_files：子目录读不动 = 跳过（不抛）+ skipped 计数，其余目录照常列出', async () => {
    unreadableDirs.add(path.join(TMP, 'sub'));

    const res = await listFilesHandler({ ...ctx(), params: { recursive: true } });

    const listed = res.output.split('\n').filter(Boolean);
    expect(listed).toContain('top.md');
    // r4 P7：目录可见性由合格后代派生——读不动的子目录贡献零合格后代，静默不列
    //（旧形态先列目录再下钻；现形态先走子树再决定可见，skipped 计数不变）。
    expect(listed).not.toContain('sub/');
    expect(listed).not.toContain('sub/inside.md'); // 下钻失败 → 子树无产出
    expect(res.metadata).toMatchObject({ skipped: 1 });
  });

  it('search：同一目录读不动 = 跳过（与 list 侧同款）+ skipped 计数', async () => {
    // searchHandler delegates strictly to Rust @closure/native-core (no JS readdir fallback),
    // so exercise real OS directory read denial rather than JS node:fs mocking.
    const restore = denyDirRead(path.join(TMP, 'sub'));
    let res: Awaited<ReturnType<typeof searchHandler>>;
    try {
      res = await searchHandler({ ...ctx(), params: { query: 'needle' } });
    } finally {
      restore();
    }

    expect(res.output.replace(/\\/g, '/')).toContain('top.md');
    expect(res.output).not.toContain('inside');
    expect(res.metadata).toMatchObject({ count: 1, skipped: 1 });
  });

  it('顶层指向文件：响亮失败（不落「空列表」——metadata 到不了模型，空列表无从分辨）', async () => {
    await expect(listFilesHandler({ ...ctx(), params: { dirPath: 'top.md' } })).rejects.toThrow(
      '不是目录：top.md',
    );
  });

  it('顶层目录读不动：响亮失败（顶层是模型给的路由，静默空列表 = 无从自纠）', async () => {
    unreadableDirs.add(TMP);

    await expect(listFilesHandler({ ...ctx(), params: { recursive: true } })).rejects.toThrow(
      '目录读不动',
    );
  });
});
