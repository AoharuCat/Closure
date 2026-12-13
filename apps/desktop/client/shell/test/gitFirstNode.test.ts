/**
 * CR-28（dogfood R2）：新项目 git 首节点语义——真 isomorphic-git 集成（纯 JS + node:fs）。
 *   - initRepo 空目录（create-directory 路径）：只建 repo，不落「开启版本管理」空节点；
 *   - initRepo 存量目录（git:init opt-in 导入形态）：全量 stage + 首节点「开启版本管理」；
 *   - commitProjectCreateNode：初始内容（project.yaml + 封面）落地时挂「项目创建」，
 *     只在零提交（unborn HEAD）repo 上生效——存量/非 repo 目录 no-op。
 *
 * 临时目录放 os.tmpdir()：cwd 在 Closure 仓库内，findRoot 会攀到外层 repo 让
 * initRepo 的幂等判定（isGitRepo）误判 no-op。wiring 面（save-meta/ensure-document
 * 何时调用）在 projectMetaFirstNode.test.ts。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { commitProjectCreateNode, initRepo } from '../main/ipc/gitIpc';

const TEST_ROOT = path.join(os.tmpdir(), 'closure-git-first-node');

/** unborn repo 上 git.log 会抛——统一映射为「零提交」。 */
async function commitMessages(dir: string): Promise<string[]> {
  try {
    const logs = await git.log({ fs, dir, depth: 10 });
    return logs.map((e) => e.commit.message.trim());
  } catch {
    return [];
  }
}

function freshDir(name: string): string {
  const dir = path.join(TEST_ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('git 首节点语义（CR-28）', () => {
  beforeEach(() => {
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
  });

  afterEach(() => {
    rmBestEffort(TEST_ROOT);
  });

  it('initRepo 空目录：建 repo 但零提交——首节点等初始内容，不再是空「开启版本管理」节点', async () => {
    const dir = freshDir('empty-create');

    const result = await initRepo(dir);

    expect(result).toEqual({ initialized: true });
    expect(existsSync(path.join(dir, '.git'))).toBe(true);
    expect(await commitMessages(dir)).toEqual([]);
  });

  it('initRepo 存量目录（opt-in 导入形态）：首节点「开启版本管理」捕获磁盘现状', async () => {
    const dir = freshDir('imported');
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 存量\n', 'utf8');

    const result = await initRepo(dir);

    expect(result).toEqual({ initialized: true });
    expect(await commitMessages(dir)).toEqual(['开启版本管理']);
  });

  it('initRepo 幂等：已是 repo 则 no-op（复跑不偷挂节点）', async () => {
    const dir = freshDir('idempotent');
    await initRepo(dir);
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: x\n', 'utf8');

    const again = await initRepo(dir);

    expect(again).toEqual({ initialized: false });
    expect(await commitMessages(dir)).toEqual([]);
  });

  it('commitProjectCreateNode：unborn repo + project.yaml/封面落地 → 首节点「项目创建」含初始内容', async () => {
    const dir = freshDir('create-flow');
    await initRepo(dir); // create-directory 语义：repo 已建、unborn
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 新小说\n', 'utf8');
    writeFileSync(path.join(dir, 'cover.png'), 'png', 'utf8');

    const result = await commitProjectCreateNode(dir);

    expect(result).toEqual({ committed: true });
    expect(await commitMessages(dir)).toEqual(['项目创建']);
    // 首节点确实含初始内容（project.yaml 在树里，内容可读回）。
    const log = await git.log({ fs, dir, depth: 1 });
    const { blob } = await git.readBlob({ fs, dir, oid: log[0].oid, filepath: 'project.yaml' });
    expect(new TextDecoder().decode(blob)).toContain('新小说');
  });

  it('commitProjectCreateNode：repo 已有提交 → no-op（存量项目 meta 更新不偷挂节点）', async () => {
    const dir = freshDir('has-commits');
    writeFileSync(path.join(dir, 'old.md'), 'old', 'utf8');
    await initRepo(dir); // 「开启版本管理」
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 更新\n', 'utf8');

    const result = await commitProjectCreateNode(dir);

    expect(result).toEqual({ committed: false });
    expect(await commitMessages(dir)).toEqual(['开启版本管理']); // 原样，无新节点
  });

  it('commitProjectCreateNode：非 repo 目录 → no-op 不抛（打开的既有目录不开版本管理）', async () => {
    const dir = freshDir('no-repo');
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 打开\n', 'utf8');

    const result = await commitProjectCreateNode(dir);

    expect(result).toEqual({ committed: false });
  });

  it('commitProjectCreateNode：unborn repo 但无内容 → 不落空节点（CR-28 的另一半守卫）', async () => {
    const dir = freshDir('unborn-empty');
    await initRepo(dir);

    const result = await commitProjectCreateNode(dir);

    expect(result).toEqual({ committed: false });
    expect(await commitMessages(dir)).toEqual([]);
  });

  it('commitProjectCreateNode 遵循新建项目 .gitignore：忽略 .closure / *.tmp / *.corrupt-* / .env 等缓存与敏感文件，仅入库有效初始文件', async () => {
    const dir = freshDir('with-gitignore');
    await initRepo(dir);
    writeFileSync(
      path.join(dir, '.gitignore'),
      '.orison/\n.closure/\n*.tmp\n*.corrupt-*\n*.pre-nwm-*\n.env\n.env.*\n',
      'utf8',
    );
    mkdirSync(path.join(dir, '.closure'), { recursive: true });
    writeFileSync(path.join(dir, '.closure', 'history.db'), 'sqlite-cache', 'utf8');
    writeFileSync(path.join(dir, 'scratch.tmp'), 'temp', 'utf8');
    writeFileSync(path.join(dir, 'project.yaml.corrupt-123'), 'corrupt', 'utf8');
    writeFileSync(path.join(dir, 'project.yaml.pre-nwm-456'), 'pre-nwm', 'utf8');
    writeFileSync(path.join(dir, '.env'), 'SECRET=1', 'utf8');
    writeFileSync(path.join(dir, '.env.local'), 'SECRET=2', 'utf8');
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 干净快照\n', 'utf8');

    const result = await commitProjectCreateNode(dir);
    expect(result).toEqual({ committed: true });

    const log = await git.log({ fs, dir, depth: 1 });
    const oid = log[0].oid;
    await expect(git.readBlob({ fs, dir, oid, filepath: 'project.yaml' })).resolves.toBeDefined();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.gitignore' })).resolves.toBeDefined();
    await expect(git.readBlob({ fs, dir, oid, filepath: 'scratch.tmp' })).rejects.toThrow();
    await expect(
      git.readBlob({ fs, dir, oid, filepath: 'project.yaml.corrupt-123' }),
    ).rejects.toThrow();
    await expect(
      git.readBlob({ fs, dir, oid, filepath: 'project.yaml.pre-nwm-456' }),
    ).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.env' })).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.env.local' })).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.closure/history.db' })).rejects.toThrow();
  });

  it('initRepo 存量非空目录先写默认 .gitignore 再暂存：不把 .env / *.tmp / *.bak / *.corrupt-* / materials/.derived/* 提交进首节点 (P1M3-R1-#3)', async () => {
    const dir = freshDir('opt-in-gitignore-first');
    mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
    writeFileSync(path.join(dir, 'project.yaml'), 'meta:\n  name: 存量导入\n', 'utf8');
    writeFileSync(path.join(dir, '.env'), 'API_KEY=super-secret', 'utf8');
    writeFileSync(path.join(dir, '.env.local'), 'TOKEN=super-secret-2', 'utf8');
    writeFileSync(path.join(dir, 'draft.tmp'), 'tmp', 'utf8');
    writeFileSync(path.join(dir, 'old.bak'), 'bak', 'utf8');
    writeFileSync(path.join(dir, 'project.yaml.corrupt-999'), 'corrupt', 'utf8');
    writeFileSync(path.join(dir, 'materials', '.derived', 'cache.json'), '{}', 'utf8');

    const result = await initRepo(dir);
    expect(result).toEqual({ initialized: true });
    expect(await commitMessages(dir)).toEqual(['开启版本管理']);

    const log = await git.log({ fs, dir, depth: 1 });
    const oid = log[0]!.oid;
    await expect(git.readBlob({ fs, dir, oid, filepath: 'project.yaml' })).resolves.toBeDefined();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.gitignore' })).resolves.toBeDefined();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.env' })).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: '.env.local' })).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: 'draft.tmp' })).rejects.toThrow();
    await expect(git.readBlob({ fs, dir, oid, filepath: 'old.bak' })).rejects.toThrow();
    await expect(
      git.readBlob({ fs, dir, oid, filepath: 'project.yaml.corrupt-999' }),
    ).rejects.toThrow();
    await expect(
      git.readBlob({ fs, dir, oid, filepath: 'materials/.derived/cache.json' }),
    ).rejects.toThrow();
  });
});
