/**
 * R5 F-507 复审：rename EPERM/EBUSY 在真实原子写边界的重试耗尽——旧 project.yaml 必须仍
 * 可读且逐字节不变、临时文件清理、IPC 返回结构化 {ok:false,error}、失败不广播保存事件。
 * 不改共享 atomicWrite 实现本身；mock 只落在 node:fs.renameSync 这一注入缝（其余全真）。
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject, subscribeProjectSaved } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

// rename 故障注入开关：code 为 null 时完全透传真实现（夹具建立期照常落盘）。
const renameFault = vi.hoisted(() => ({ code: null as string | null, calls: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (renameFault.code === null) return actual.renameSync(...args);
      renameFault.calls += 1;
      const err = new Error(
        `spawn fake lock: ${renameFault.code} rename '${args[0]}' -> '${args[1]}'`,
      ) as NodeJS.ErrnoException;
      err.code = renameFault.code;
      throw err;
    },
  };
});

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/gitIpc', () => ({
  commitProjectCreateNode: vi.fn(),
  isGitRepo: vi.fn(async () => false),
  statusCount: vi.fn(async () => 0),
  createNode: vi.fn(async () => ({ oid: 'stub' })),
}));

import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';

type Handler = (
  event: unknown,
  dir: string,
  payload: any,
  extra?: any,
) => Promise<{ ok: boolean; error?: string; mergedChapterIds?: string[] }>;
const mainFrame = { isDestroyed: () => false };
const mainEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
function handler(channel: string): Handler {
  const entry = handle.mock.calls.find(([name]) => name === channel);
  if (!entry) throw new Error(`missing ${channel}`);
  return entry[1] as Handler;
}

describe('rename exhaustion at the atomic-write boundary preserves the old project.yaml', () => {
  let dir: string;
  let unsubscribe: () => void;
  const saved = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'closure-r5-rename-'));
    allowPath(dir);
    handle.mockReset();
    registerProjectMetaIpc();
    saveProject(dir, createEmptyProjectDocument('Novel', 'novel'));
    saved.mockClear();
    unsubscribe = subscribeProjectSaved(saved);
  });

  afterEach(() => {
    renameFault.code = null;
    renameFault.calls = 0;
    unsubscribe();
    rmBestEffort(dir);
  });

  const yamlPath = () => path.join(dir, 'project.yaml');
  const tmpFiles = () => readdirSync(dir).filter((f) => f.includes('.tmp-'));

  it('save-meta: EPERM exhausted → {ok:false}, old yaml byte-identical, tmp cleaned, no broadcast', async () => {
    const before = readFileSync(yamlPath());
    renameFault.code = 'EPERM';
    const result = await handler('project:save-meta')(mainEvent, dir, { name: 'Edited' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('EPERM');
    // 重试预算（1 首试 + 4 退避重试）完整耗尽——证明打在真实 atomicWrite 重试环上。
    expect(renameFault.calls).toBe(5);
    // 旧 project.yaml 仍可读且逐字节不变（rename 失败不破坏原目标）。
    expect(readFileSync(yamlPath(), 'utf8')).toBe(before.toString('utf8'));
    expect(readFileSync(yamlPath()).equals(before)).toBe(true);
    // 失败路径清理临时文件，不留 .tmp-* 残骸。
    expect(tmpFiles()).toEqual([]);
    // 写失败不广播保存事件（无 outline:changed 回声、无备份 dirty）。
    expect(saved).not.toHaveBeenCalled();
  }, 20_000);

  it('sync-chapters-meta: EBUSY exhausted → {ok:false}, old yaml intact, no broadcast', async () => {
    // 先真写一次章节索引（透传期），让 yaml 带上 novel.chapters 内容再注入故障。
    const seeded = await handler('project:sync-chapters-meta')(mainEvent, dir, [
      { id: 'one', title: 'One', sort_order: 0, status: 'draft', sections: [] },
    ]);
    expect(seeded.ok).toBe(true);
    saved.mockClear(); // 种子写入的广播是合法的；此后只断言失败路径零广播。
    const before = readFileSync(yamlPath());
    renameFault.code = 'EBUSY';
    const result = await handler('project:sync-chapters-meta')(mainEvent, dir, [
      { id: 'one', title: 'One renamed', sort_order: 0, status: 'draft', sections: [] },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('EBUSY');
    expect(renameFault.calls).toBe(5);
    expect(readFileSync(yamlPath()).equals(before)).toBe(true);
    expect(tmpFiles()).toEqual([]);
    expect(saved).not.toHaveBeenCalled();
  }, 20_000);
});
