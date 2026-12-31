/**
 * task2 gate-v4（2026-10-22）：E9 原始 bug 回归——restoreProtection 的 traversal/受保护段判定。
 *
 * E9 原始 bug：winFold=piece.toLowerCase().replace(/[. ]+$/u,'') 把纯点/空格段（raw `..`、
 * `.. `、`...`）整段剥成**空串**，`folded==='..'` 永不失配（死代码）——恶意构造的 git tree
 * （手工写 object 绕过 git 自身路径校验）里带 traversal 段可直接过 qualifyTracked。
 *
 * 分层实证（gate-v4 实测发现）：isomorphic-git 1.44.3 的 tree 解析器自身会拒含 `/`/`\` 的
 * entry 名、**恰好** `.`/`..`、以及其自身折叠（lowercase+剥尾点/空格）命中 `.git` 的名字
 * （UnsafeFilepathError）——但解析器**不查** `.closure`，也不查折叠后为空的拼写（`.. `/`...`
 * ——它自己的 normalized 判漏了空串情形）。因此：
 *  - 解析层拒：`../evil.md`（含斜杠）、`.git.`（解析器折叠命中 .git）——上层防御照常拒（回归）；
 *  - **本守卫层拒**（E9 核心用例——只有修复后的 qualifyTracked 能拦）：
 *    `.. `（Win32 剥尾空格后寻址父目录）、`...`（纯点段）、`.ORISON `/`.closure.`（折叠命中
 *    运行时目录名，解析器不管 .orison）。
 *
 * 本文件用 isomorphic-git 低阶 API（writeBlob/writeObject/writeCommit）手工构造含毒段名的
 * tree/commit；正常提交（chapter.md）作阳性对照（fixture 有效性）。
 * gate-v4 无清理纪律：不做任何 teardown/删除，fixture 根整体保留。
 */
import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-restore-fold',
);
const REPO = path.join(TEST_HOME, 'repo');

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

import { qualifyRestoreFootprint } from '@closure/storage-engine/fs/restoreProtection';

/** 手工构造 git tree entry（`mode name\0` + 20 字节 sha）——绕过 git 自身路径校验的载体。 */
function treeEntry(mode: string, name: string, sha: string): Buffer {
  return Buffer.concat([Buffer.from(`${mode} ${name}\0`, 'utf8'), Buffer.from(sha, 'hex')]);
}

describe('restoreProtection E9：traversal/受保护段折叠判定（gate-v4）', () => {
  let baseOid = '';
  let evilBlob = '';

  beforeAll(async () => {
    fs.mkdirSync(REPO, { recursive: true });
    await git.init({ fs, dir: REPO });
    fs.writeFileSync(path.join(REPO, 'chapter.md'), '# benign\n\n正常章节正文。\n', 'utf-8');
    await git.add({ fs, dir: REPO, filepath: 'chapter.md' });
    baseOid = await git.commit({
      fs,
      dir: REPO,
      message: 'benign base',
      author: { name: 't', email: 't@t.invalid', timestamp: 1700000000, timezoneOffset: 0 },
    });
    evilBlob = await git.writeBlob({ fs, dir: REPO, blob: Buffer.from('evil payload\n', 'utf8') });
  });

  /** 以 base 为父提交构造含毒段名的 commit（tree 手工拼装，不经过 git 路径校验）。 */
  async function evilCommit(evilPath: string): Promise<string> {
    const tree = Buffer.concat([
      treeEntry('100644', 'chapter.md', evilBlob),
      treeEntry('100644', evilPath, evilBlob),
    ]);
    const treeOid = await git.writeObject({
      fs,
      dir: REPO,
      format: 'content',
      type: 'tree',
      object: tree,
    });
    return git.writeCommit({
      fs,
      dir: REPO,
      commit: {
        tree: treeOid,
        parent: [baseOid],
        message: 'crafted',
        author: { name: 'e', email: 'e@e.invalid', timestamp: 1700000001, timezoneOffset: 0 },
        committer: { name: 'e', email: 'e@e.invalid', timestamp: 1700000001, timezoneOffset: 0 },
      },
    });
  }

  it('阳性对照：正常提交通过 qualifyRestoreFootprint（fixture 有效）', async () => {
    await expect(qualifyRestoreFootprint(REPO, baseOid)).resolves.toBeUndefined();
  });

  // E9 核心：这些拼写**穿过** isomorphic-git 解析器（解析器不查 .orison/.closure），
  // 只有修复后的 qualifyTracked 能拦——旧 winFold 把它们剥成空串放行。
  const GUARD_EVIL: Array<[string, string]> = [
    ['.ORISON +尾空格（大小写+尾空格折叠命中 .closure）', '.ORISON '],
    ['.closure.（尾点折叠命中 .orison）', '.closure.'],
  ];
  for (const [label, evilName] of GUARD_EVIL) {
    it(`恶意 tree 段「${label}」→ 本守卫 restore-tracked-runtime-or-sqlite`, async () => {
      const oid = await evilCommit(evilName);
      await expect(qualifyRestoreFootprint(REPO, oid)).rejects.toThrow(
        'restore-tracked-runtime-or-sqlite',
      );
    });
  }

  // 上层防御回归：这些名字被 isomorphic-git tree 解析器自身拒绝（含斜杠 / 纯点或尾空格 traversal /
  // 解析器折叠命中 .git）——独立于本守卫也必须拒，不许任何一层静默放行。
  const PARSER_EVIL: Array<[string, string]> = [
    ['../evil.md（含斜杠 traversal）', '../evil.md'],
    ['.git.（解析器折叠命中 .git）', '.git.'],
    ['.. +尾空格（Win32 剥尾空格后寻址父目录）', '.. '],
    ['...（纯点段）', '...'],
  ];
  for (const [label, evilName] of PARSER_EVIL) {
    it(`恶意 tree 段「${label}」→ 上游解析层 unsafe character sequences`, async () => {
      const oid = await evilCommit(evilName);
      await expect(qualifyRestoreFootprint(REPO, oid)).rejects.toThrow(
        'unsafe character sequences',
      );
    });
  }
});
