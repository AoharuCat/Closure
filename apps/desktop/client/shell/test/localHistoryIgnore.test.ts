/**
 * C4.2 W2（design §2.1 / D3 覆盖面对齐）：`.closure/.gitignore` 幂等确保——三真机项目
 * 「两无一有」的不一致由打开期 ensureOrisonGitIgnore 统一修复（backupScheduler.
 * noteProjectOpened 挂点 + localHistory 首快照懒建，单源同函数）。
 *
 * 断言面：fresh 项目 → 写入 `*\n`；已有 `*` → **不重写不改 mtime**（幂等零副作用）；
 * 他内容 → 尾部追加 `*` 行保生效（gitignore 末位匹配优先）；幂等重放不复制行。
 * 真 fs 夹具走 os.tmpdir()（mirror gitFirstNode.test.ts——cwd 在 Closure 仓库内会让
 * findRoot 攀到外层 repo）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import {
  DEFAULT_PROJECT_GITIGNORE,
  ensureExistingWorkspaceGitIgnores,
  ensureOrisonGitIgnore,
} from '@closure/storage-engine/fs/localHistory';

describe('ensureOrisonGitIgnore 幂等确保（C4.2 W2 D3）', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'closure-orison-ignore-'));
  });

  afterEach(() => {
    rmBestEffort(root);
  });

  const ignorePath = () => path.join(root, '.closure', '.gitignore');

  it('fresh 项目（无 .orison）→ 写入 `*\\n`（含建 .orison 目录）', () => {
    expect(existsSync(ignorePath())).toBe(false);
    ensureOrisonGitIgnore(root);
    expect(existsSync(ignorePath())).toBe(true);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('*\n');
  });

  it('已有 `*` → 不重写不改 mtime（重复调用零副作用）', () => {
    mkdirSync(path.join(root, '.closure'), { recursive: true });
    writeFileSync(ignorePath(), '*\n', 'utf-8');
    const before = statSync(ignorePath()).mtimeMs;
    ensureOrisonGitIgnore(root);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('*\n');
    expect(statSync(ignorePath()).mtimeMs).toBe(before);
  });

  it('他内容（含 `!` 反选行）→ 尾部追加 `*` 行保生效', () => {
    mkdirSync(path.join(root, '.closure'), { recursive: true });
    writeFileSync(ignorePath(), 'sessions/\n!keep.md\n', 'utf-8');
    ensureOrisonGitIgnore(root);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('sessions/\n!keep.md\n*\n');
  });

  it('他内容无尾换行 → 先补换行再追加（不粘连）', () => {
    mkdirSync(path.join(root, '.closure'), { recursive: true });
    writeFileSync(ignorePath(), 'sessions/', 'utf-8');
    ensureOrisonGitIgnore(root);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('sessions/\n*\n');
  });

  it('幂等重放——连续两次不复制 `*` 行', () => {
    ensureOrisonGitIgnore(root);
    ensureOrisonGitIgnore(root);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('*\n');
  });

  it('CRLF 既有 `*\\r\\n` → 视为已在位（不动）', () => {
    mkdirSync(path.join(root, '.closure'), { recursive: true });
    writeFileSync(ignorePath(), '*\r\n', 'utf-8');
    const before = statSync(ignorePath()).mtimeMs;
    ensureOrisonGitIgnore(root);
    expect(readFileSync(ignorePath(), 'utf-8')).toBe('*\r\n');
    expect(statSync(ignorePath()).mtimeMs).toBe(before);
  });

  it('无 .orison 目录时不凭空创建 .orison；存在 .orison 目录时同步维护 .orison/.gitignore', () => {
    ensureOrisonGitIgnore(root);
    expect(existsSync(path.join(root, '.orison'))).toBe(false);

    mkdirSync(path.join(root, '.orison'), { recursive: true });
    writeFileSync(path.join(root, '.orison', '.gitignore'), 'sessions/\n!keep.md', 'utf-8');
    ensureOrisonGitIgnore(root);
    expect(readFileSync(path.join(root, '.orison', '.gitignore'), 'utf-8')).toBe(
      'sessions/\n!keep.md\n*\n',
    );

    const before = statSync(path.join(root, '.orison', '.gitignore')).mtimeMs;
    ensureOrisonGitIgnore(root);
    expect(statSync(path.join(root, '.orison', '.gitignore')).mtimeMs).toBe(before);
  });

  it('ensureExistingWorkspaceGitIgnores 仅为已存在的工作区目录写入 `.gitignore`，绝不凭空创建目录', () => {
    ensureExistingWorkspaceGitIgnores(root);
    expect(existsSync(path.join(root, '.closure'))).toBe(false);
    expect(existsSync(path.join(root, '.orison'))).toBe(false);

    mkdirSync(path.join(root, '.orison'), { recursive: true });
    ensureExistingWorkspaceGitIgnores(root);
    expect(existsSync(path.join(root, '.closure'))).toBe(false);
    expect(readFileSync(path.join(root, '.orison', '.gitignore'), 'utf-8')).toBe('*\n');
  });

  it('DEFAULT_PROJECT_GITIGNORE 单源包含 *.corrupt-* / *.pre-nwm-* / .env / .env.*', () => {
    const lines = DEFAULT_PROJECT_GITIGNORE.split(/\r?\n/);
    expect(lines).toContain('.orison/');
    expect(lines).toContain('.closure/');
    expect(lines).toContain('*.corrupt-*');
    expect(lines).toContain('*.pre-nwm-*');
    expect(lines).toContain('.env');
    expect(lines).toContain('.env.*');
  });
});
