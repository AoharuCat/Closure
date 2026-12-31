import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  initRepo: vi.fn(async () => ({ initialized: true })),
  darwinCaseInsensitiveOverride: undefined as boolean | undefined,
}));

vi.mock('@closure/shell-core/platform/macosPath', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/platform/macosPath')>();
  return {
    ...actual,
    isCaseInsensitiveVolumeSync: (targetPath: string, deps?: any) => {
      if (process.platform === 'darwin' && mocks.darwinCaseInsensitiveOverride !== undefined) {
        return mocks.darwinCaseInsensitiveOverride;
      }
      return actual.isCaseInsensitiveVolumeSync(targetPath, deps);
    },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  ipcMain: {
    handle: (channel: string, fn: (...args: any[]) => any) => {
      mocks.handlers.set(channel, fn);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  shell: { trashItem: vi.fn(async () => undefined) },
}));

vi.mock('../main/ipc/gitIpc', () => ({
  initRepo: mocks.initRepo,
  isGitRepo: vi.fn(() => false),
  statusCount: vi.fn(() => 0),
  createNode: vi.fn(),
}));

import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import {
  pickExistingProjectDirectory,
  registerProjectParentIpc,
} from '../main/ipc/projectParentIpc';
import {
  clearTransientFileGrants,
  consumeTransientFileGrantForPath,
  getWritableProjectRoots,
  hasValidTransientFileGrantForPath,
  initProjectsRoot,
  issueTransientFileGrant,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import {
  resolveCreateParent,
  validateNewProjectParent,
  validateProjectParentDirectory,
} from '../main/ipc/projectParentPolicy';
import {
  clearSenderProjectBootstrapGrants,
  grantSenderProjectBootstrapDir,
  hasSenderProjectBootstrapGrant,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

let tmpBase = '';
let projectsRoot = '';
let externalParent = '';

const MAIN_FRAME = { isDestroyed: () => false };
function makeMainEvent(senderId: number): any {
  return {
    sender: { id: senderId, mainFrame: MAIN_FRAME, isDestroyed: () => false },
    senderFrame: MAIN_FRAME,
  };
}
function handlerFor(channel: string): (event: any, ...args: any[]) => Promise<any> {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`${channel} handler not registered`);
  return fn;
}
async function pickParent(event: any, chosen: string): Promise<string | null> {
  mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [chosen] });
  return handlerFor('project:pick-project-parent')(event, undefined);
}
function createDir(event: any, parentDir: string | undefined, name: string): Promise<string> {
  return handlerFor('project:create-directory')(event, parentDir, name);
}
function issueParentGrant(senderId: number, dir: string): void {
  issueTransientFileGrant(dir, {
    senderId,
    purpose: 'create-project-parent',
    ttlMs: 5 * 60_000,
    maxUses: 1,
  });
}
function tempLinkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

beforeEach(() => {
  tmpBase = mkdtempSync(path.join(os.tmpdir(), 'closure-parent-policy-'));
  projectsRoot = path.join(tmpBase, 'Documents', 'Closure');
  mkdirSync(projectsRoot, { recursive: true });
  initProjectsRoot(path.join(tmpBase, 'Documents'));
  externalParent = path.join(tmpBase, 'external', 'workspace');
  mkdirSync(externalParent, { recursive: true });
  mocks.handlers.clear();
  mocks.showOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
  mocks.initRepo.mockReset().mockResolvedValue({ initialized: true });
  mocks.darwinCaseInsensitiveOverride = undefined;
  mocks.darwinCaseInsensitiveOverride = undefined;
  clearTransientFileGrants();
  clearSenderProjectBootstrapGrants();
  registerProjectParentIpc();
  registerProjectFileIpc();
});

afterEach(() => {
  for (const root of getWritableProjectRoots()) {
    if (root.startsWith(tmpBase) && root !== projectsRoot) revokePath(root);
  }
  mocks.darwinCaseInsensitiveOverride = undefined;
  clearTransientFileGrants();
  clearSenderProjectBootstrapGrants();
  vi.restoreAllMocks();
  if (tmpBase) rmBestEffort(tmpBase);
  tmpBase = '';
});

describe('Issue #1: 新建小说外部父目录临时授权', () => {
  it('pick→create 成功：父目录不进 writable roots，仅 projectDir 被 allowPath 并获得 bootstrap 授权', async () => {
    const ev = makeMainEvent(99);
    const picked = await pickParent(ev, externalParent);
    expect(picked).toBe(externalParent);
    expect(getWritableProjectRoots()).not.toContain(path.resolve(externalParent));
    expect(hasSenderProjectBootstrapGrant(99, externalParent)).toBe(false);
    const created = await createDir(ev, picked!, '外部新书');
    const expected = path.join(externalParent, '外部新书');
    expect(created).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(existsSync(path.join(expected, '.gitignore'))).toBe(true);
    const roots = getWritableProjectRoots().map((r) => path.resolve(r));
    expect(roots).toContain(path.resolve(expected));
    expect(roots).not.toContain(path.resolve(externalParent));
    expect(hasSenderProjectBootstrapGrant(99, expected)).toBe(true);
    expect(hasSenderProjectBootstrapGrant(99, externalParent)).toBe(false);
    revokePath(expected);
  });

  it('父目录授权为单次使用：成功创建后第二次 create 被拒，需重新 pick 后才可再建', async () => {
    const ev = makeMainEvent(99);
    const picked = await pickParent(ev, externalParent);
    const first = await createDir(ev, picked!, '第一本');
    expect(existsSync(first)).toBe(true);
    revokePath(first);
    await expect(createDir(ev, picked!, '第二本')).rejects.toThrow(
      /outside|select the folder again/i,
    );
    expect(existsSync(path.join(externalParent, '第二本'))).toBe(false);
    const repicked = await pickParent(ev, externalParent);
    const second = await createDir(ev, repicked!, '第二本');
    expect(existsSync(second)).toBe(true);
    revokePath(second);
  });

  it('父目录授权严格匹配 purpose 与 senderId（错误窗口/错误用途均被拒）', async () => {
    const owner = makeMainEvent(99);
    issueTransientFileGrant(externalParent, {
      senderId: 77,
      purpose: 'create-project-parent',
      ttlMs: 5 * 60_000,
      maxUses: 1,
    });
    await expect(createDir(owner, externalParent, '错窗口')).rejects.toThrow(/outside/i);
    issueTransientFileGrant(externalParent, {
      senderId: 99,
      purpose: 'import-file',
      ttlMs: 5 * 60_000,
      maxUses: 1,
    });
    await expect(createDir(owner, externalParent, '错用途')).rejects.toThrow(/outside/i);
    expect(existsSync(path.join(externalParent, '错窗口'))).toBe(false);
    expect(existsSync(path.join(externalParent, '错用途'))).toBe(false);
  });

  it('取消目录选择返回 null 且不签发授权', async () => {
    const ev = makeMainEvent(99);
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await handlerFor('project:pick-project-parent')(ev, undefined)).toBeNull();
    await expect(createDir(ev, externalParent, '未授权书')).rejects.toThrow(/outside/i);
    expect(existsSync(path.join(externalParent, '未授权书'))).toBe(false);
  });

  it('跨窗口 sender 被拒；6 分钟后过期被拒并需重新选择', async () => {
    const owner = makeMainEvent(99);
    const other = makeMainEvent(98);
    const picked = await pickParent(owner, externalParent);
    await expect(createDir(other, picked!, '盗用')).rejects.toThrow(/outside/i);
    expect(existsSync(path.join(externalParent, '盗用'))).toBe(false);
    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 6 * 60_000);
    try {
      await expect(createDir(owner, picked!, '过期书')).rejects.toThrow(/outside/i);
      await expect(createDir(owner, picked!, '过期书')).rejects.toThrow(/select the folder again/i);
      expect(existsSync(path.join(externalParent, '过期书'))).toBe(false);
      const repicked = await pickParent(owner, externalParent);
      const created = await createDir(owner, repicked!, '重选后的书');
      expect(existsSync(created)).toBe(true);
      revokePath(created);
    } finally {
      clock.mockRestore();
    }
  });

  it('拒绝非直接子目录（嵌套路径）、含分隔符/.. 的名称与路径穿越', async () => {
    const ev = makeMainEvent(99);
    const picked = await pickParent(ev, externalParent);
    const nested = path.join(externalParent, 'nested');
    mkdirSync(nested);
    await expect(createDir(ev, nested, '书')).rejects.toThrow(/outside/i);

    for (const badName of ['..', '.', '../escape', 'sub/escape', 'sub\\escape']) {
      await expect(createDir(ev, picked!, badName)).rejects.toThrow();
    }
    expect(existsSync(path.join(externalParent, 'escape'))).toBe(false);
    expect(existsSync(path.join(externalParent, 'sub'))).toBe(false);
    expect(readdirSync(externalParent)).toEqual(['nested']);

    const created = await createDir(ev, picked!, '重试成功');
    expect(existsSync(created)).toBe(true);
    revokePath(created);
  });

  it('同名目录或文件已存在时拒绝且不写入，失败不核销授权', async () => {
    const ev = makeMainEvent(99);
    const picked = await pickParent(ev, externalParent);
    const existingDir = path.join(externalParent, '已有目录');
    const existingFile = path.join(externalParent, '已有文件');
    mkdirSync(existingDir);
    writeFileSync(existingFile, 'keep-me', 'utf8');

    await expect(createDir(ev, picked!, '已有目录')).rejects.toThrow(/already exists/i);
    await expect(createDir(ev, picked!, '已有文件')).rejects.toThrow(/already exists/i);
    expect(readdirSync(existingDir)).toEqual([]);
    expect(readFileSync(existingFile, 'utf8')).toBe('keep-me');

    const created = await createDir(ev, picked!, '新名字');
    expect(existsSync(created)).toBe(true);
    revokePath(created);
  });

  it('符号链接/联接父目录在 pick 与 create 两端均被拒', async () => {
    const ev = makeMainEvent(99);
    const realDir = path.join(tmpBase, 'external', 'real-dir');
    mkdirSync(realDir);
    const linkPath = path.join(tmpBase, 'external', 'link-parent');
    symlinkSync(realDir, linkPath, tempLinkType());

    await expect(pickParent(ev, linkPath)).rejects.toThrow(/symbolic link|junction/i);
    issueParentGrant(99, linkPath);
    await expect(createDir(ev, linkPath, '穿透书')).rejects.toThrow(/symbolic link|junction/i);
    expect(existsSync(path.join(realDir, '穿透书'))).toBe(false);
  });

  it('目标名为指向别处的联接时被视为已存在并拒绝写入', async () => {
    const ev = makeMainEvent(99);
    const picked = await pickParent(ev, externalParent);
    const victim = path.join(tmpBase, 'external', 'victim');
    mkdirSync(victim);
    symlinkSync(victim, path.join(externalParent, 'EvilTarget'), tempLinkType());

    await expect(createDir(ev, picked!, 'EvilTarget')).rejects.toThrow(/already exists/i);
    expect(readdirSync(victim)).toEqual([]);
    const created = await createDir(ev, picked!, 'GoodTarget');
    expect(existsSync(created)).toBe(true);
    revokePath(created);
  });

  it('pick 后父目录被替换为 symlink/junction：create 拒绝；恢复后可在有效期内重试', async () => {
    const ev = makeMainEvent(99);
    const parent = path.join(tmpBase, 'external', 'swap-parent');
    mkdirSync(parent);
    const picked = await pickParent(ev, parent);
    expect(picked).toBe(parent);

    const moved = path.join(tmpBase, 'external', 'swap-original');
    const attacker = path.join(tmpBase, 'external', 'attacker');
    mkdirSync(attacker);
    renameSync(parent, moved);
    symlinkSync(attacker, parent, tempLinkType());

    await expect(createDir(ev, picked!, '被换走')).rejects.toThrow(
      /outside|expired|symbolic link|junction/i,
    );
    expect(existsSync(path.join(attacker, '被换走'))).toBe(false);

    unlinkSync(parent);
    renameSync(moved, parent);
    const created = await createDir(ev, picked!, '恢复后成功');
    expect(created).toBe(path.join(parent, '恢复后成功'));
    expect(existsSync(created)).toBe(true);
    revokePath(created);
  });

  it('旧 bootstrap 授权不再可作为外部父目录通行证', async () => {
    const ev = makeMainEvent(99);
    grantSenderProjectBootstrapDir(ev, externalParent);
    expect(hasSenderProjectBootstrapGrant(99, externalParent)).toBe(true);
    await expect(createDir(ev, externalParent, '借bootstrap')).rejects.toThrow(/outside/i);
    expect(existsSync(path.join(externalParent, '借bootstrap'))).toBe(false);
    expect(getWritableProjectRoots()).not.toContain(path.resolve(externalParent));
  });

  it('项目根内旧行为保留：缺省/空串/根内子目录无需父授权即可创建', async () => {
    const ev = makeMainEvent(1);
    const sub = path.join(projectsRoot, 'my-novels');
    mkdirSync(sub, { recursive: true });
    const a = await createDir(ev, undefined, '默认根书');
    const b = await createDir(ev, '', '空串根书');
    const c = await createDir(ev, sub, '子目录书');
    expect(a).toBe(path.join(projectsRoot, '默认根书'));
    expect(b).toBe(path.join(projectsRoot, '空串根书'));
    expect(c).toBe(path.join(sub, '子目录书'));
    revokePath(a);
    revokePath(b);
    revokePath(c);
  });

  it.each([
    ['卷根', () => path.parse(tmpBase).root, /drive, volume, or UNC share root/i],
    [
      '系统敏感目录',
      () =>
        process.platform === 'win32'
          ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
          : process.platform === 'darwin'
            ? '/private/etc'
            : '/etc',
      /protected system directory/i,
    ],
  ])('%s 在 pick 与 create 两端被拒', async (_label, dangerousDir, pattern) => {
    const ev = makeMainEvent(120);
    const dir = dangerousDir();
    await expect(pickParent(ev, dir)).rejects.toThrow(pattern);
    issueParentGrant(120, dir);
    await expect(createDir(ev, dir, '危险书')).rejects.toThrow(pattern);
  });

  it('Closure 自身数据目录（~/.closure 及内部）在 pick 与 create 两端被拒', async () => {
    const ev = makeMainEvent(121);
    const fakeHome = path.join(tmpBase, 'fake-home');
    const closureDir = path.join(fakeHome, '.closure');
    const innerDir = path.join(closureDir, 'projects');
    mkdirSync(innerDir, { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      await expect(pickParent(ev, closureDir)).rejects.toThrow(/Closure application data/i);
      await expect(pickParent(ev, innerDir)).rejects.toThrow(/Closure application data/i);
      issueParentGrant(121, innerDir);
      await expect(createDir(ev, innerDir, '污染书')).rejects.toThrow(/Closure application data/i);
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('00000 示范书目录及其内部在 pick 与 create 两端被拒；外部无关 00000 目录不误杀', async () => {
    const ev = makeMainEvent(122);
    const rootShowcase = path.join(projectsRoot, '00000');
    const rootShowcaseInner = path.join(rootShowcase, 'chapters');
    const bundledShowcase = path.join(
      externalParent,
      'showcase-sandbox',
      'magical-girl-rice-shower',
    );
    mkdirSync(rootShowcaseInner, { recursive: true });
    mkdirSync(bundledShowcase, { recursive: true });
    for (const dir of [rootShowcase, rootShowcaseInner, bundledShowcase]) {
      await expect(pickParent(ev, dir)).rejects.toThrow(/00000 showcase/i);
      issueParentGrant(122, dir);
      await expect(createDir(ev, dir, '示范书写入')).rejects.toThrow(
        /00000 showcase|showcase-sandbox-readonly/i,
      );
    }
    expect(existsSync(path.join(rootShowcase, '示范书写入'))).toBe(false);

    // 即使尚未存在，也不允许在默认 PROJECTS_ROOT 下新建名为 00000 的项目
    rmBestEffort(rootShowcase);
    await expect(createDir(ev, undefined, '00000')).rejects.toThrow(/00000 showcase/i);
    await expect(createDir(ev, projectsRoot, '00000')).rejects.toThrow(/00000 showcase/i);
    expect(existsSync(rootShowcase)).toBe(false);

    // 外部非示范书路径下恰好名为 00000 的普通用户目录不应被误判拒绝
    const unrelatedZero = path.join(externalParent, '00000');
    mkdirSync(unrelatedZero, { recursive: true });
    const pickedZero = await pickParent(ev, unrelatedZero);
    expect(pickedZero).toBe(unrelatedZero);
    const createdUnderZero = await createDir(ev, pickedZero!, '普通书');
    expect(existsSync(createdUnderZero)).toBe(true);
    revokePath(createdUnderZero);
  });

  it('默认 PROJECTS_ROOT 在启动后被删除时，新建默认项目会自动补建根并成功创建', async () => {
    const ev = makeMainEvent(124);
    rmBestEffort(projectsRoot);
    expect(existsSync(projectsRoot)).toBe(false);
    const created = await createDir(ev, undefined, '重建根书');
    expect(created).toBe(path.join(projectsRoot, '重建根书'));
    expect(existsSync(created)).toBe(true);
    revokePath(created);
  });

  it('新建子目录与 Closure 应用数据目录同名碰撞时在 mkdir 前被拦截', async () => {
    const ev = makeMainEvent(125);
    const fakeHome = path.join(tmpBase, 'child-collision-home');
    mkdirSync(fakeHome, { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      const picked = await pickParent(ev, fakeHome);
      expect(picked).toBe(fakeHome);
      await expect(createDir(ev, picked!, '.closure')).rejects.toThrow(
        /internal project metadata|Closure application data/i,
      );
      expect(existsSync(path.join(fakeHome, '.closure'))).toBe(false);
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('上级祖先联接允许合法工作区，但经祖先联接落入 ~/.closure 时仍拒绝', async () => {
    const ev = makeMainEvent(126);
    const realAncestor = path.join(tmpBase, 'external', 'real-ancestor');
    const nestedWorkspace = path.join(realAncestor, 'workspace');
    mkdirSync(nestedWorkspace, { recursive: true });
    const linkedAncestor = path.join(tmpBase, 'external', 'linked-ancestor');
    symlinkSync(realAncestor, linkedAncestor, tempLinkType());

    const safeChild = path.join(linkedAncestor, 'workspace');
    const picked = await pickParent(ev, safeChild);
    expect(picked).toBe(safeChild);
    const created = await createDir(ev, picked!, '祖先联接书');
    expect(existsSync(created)).toBe(true);
    revokePath(created);

    const fakeHome = path.join(tmpBase, 'ancestor-denied-home');
    const deniedInner = path.join(fakeHome, '.closure', 'books');
    mkdirSync(deniedInner, { recursive: true });
    const linkedDenied = path.join(tmpBase, 'external', 'linked-closure');
    symlinkSync(path.join(fakeHome, '.closure'), linkedDenied, tempLinkType());
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      await expect(pickParent(ev, path.join(linkedDenied, 'books'))).rejects.toThrow(
        /Closure application data/i,
      );
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('悬空符号链接、Windows 扩展卷根与 macOS /Volumes/<vol> 卷根均被拒', () => {
    const missingTarget = path.join(tmpBase, 'external', 'does-not-exist');
    const danglingLink = path.join(tmpBase, 'external', 'dangling-link');
    symlinkSync(missingTarget, danglingLink, tempLinkType());
    const danglingCheck = validateProjectParentDirectory(danglingLink);
    expect(danglingCheck.ok).toBe(false);

    for (const rootLike of [
      '\\\\?\\',
      '\\\\?\\C:\\',
      '\\\\?\\UNC\\server\\share',
      '/Volumes/ExternalDisk',
    ]) {
      const res = validateProjectParentDirectory(rootLike);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toMatch(/drive, volume, or UNC share root/i);
      const newRes = validateNewProjectParent(rootLike);
      expect(newRes.ok).toBe(false);
    }
  });

  it('已有项目内部（project.yaml 标记）在 pick 与 create 两端被拒', async () => {
    const ev = makeMainEvent(123);
    const existingProject = path.join(externalParent, 'ExistingNovel');
    const inner = path.join(existingProject, 'chapters');
    mkdirSync(inner, { recursive: true });
    writeFileSync(path.join(existingProject, 'project.yaml'), 'name: Existing\n', 'utf8');

    await expect(pickParent(ev, existingProject)).rejects.toThrow(/existing Closure project/i);
    await expect(pickParent(ev, inner)).rejects.toThrow(/existing Closure project/i);
    issueParentGrant(123, existingProject);
    await expect(createDir(ev, existingProject, '入侵')).rejects.toThrow(
      /existing Closure project/i,
    );
    issueParentGrant(123, inner);
    await expect(createDir(ev, inner, '入侵')).rejects.toThrow(/existing Closure project/i);
    expect(existsSync(path.join(existingProject, '入侵'))).toBe(false);
    expect(existsSync(path.join(inner, '入侵'))).toBe(false);
  });

  it('旧 pick 入口校验：普通已有项目与 00000 可预览，根/系统目录/~/.closure 被拒', async () => {
    const ev = makeMainEvent(130);
    const normalProject = path.join(projectsRoot, '普通书');
    mkdirSync(normalProject, { recursive: true });
    writeFileSync(path.join(normalProject, 'project.yaml'), 'name: Normal\n', 'utf8');
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [normalProject] });
    await expect(pickExistingProjectDirectory(ev, projectsRoot)).resolves.toBe(normalProject);

    const zeroDir = path.join(projectsRoot, '00000');
    mkdirSync(zeroDir, { recursive: true });
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [zeroDir] });
    await expect(pickExistingProjectDirectory(ev, projectsRoot)).resolves.toBe(zeroDir);

    const root = path.parse(tmpBase).root;
    const systemDir =
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
        : '/etc';
    const fakeHome = path.join(tmpBase, 'legacy-home');
    const closureDir = path.join(fakeHome, '.closure');
    mkdirSync(closureDir, { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      for (const [dir, pattern] of [
        [root, /drive, volume, or UNC share root/i],
        [systemDir, /protected system directory/i],
        [closureDir, /Closure application data/i],
      ] as const) {
        mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dir] });
        await expect(pickExistingProjectDirectory(ev, projectsRoot)).rejects.toThrow(pattern);
      }
    } finally {
      homedirSpy.mockRestore();
    }
    expect(getWritableProjectRoots().map((r) => path.resolve(r))).not.toContain(
      path.resolve(closureDir),
    );
  });

  it.runIf(process.platform === 'win32')(
    'Windows 路径大小写（d:\\ vs D:\\）、正反斜杠与中文路径均能精确命中授权',
    async () => {
      const ev = makeMainEvent(140);
      const cnParent = path.join(externalParent, '中文父目录');
      mkdirSync(cnParent);
      const picked = await pickParent(ev, cnParent);
      expect(picked).toBe(cnParent);
      const variant = `${picked!.toLowerCase().replace(/\\/g, '/')}/`;
      const created = await createDir(ev, variant, '中文小说');
      expect(created.toLowerCase()).toBe(path.join(cnParent, '中文小说').toLowerCase());
      expect(existsSync(created)).toBe(true);
      revokePath(created);
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'Linux 精确 realpath 匹配：NFC 授权不命中 NFD 字节不同的目录',
    async () => {
      const nfc = path.join(externalParent, '\u00e9tude');
      const nfd = path.join(externalParent, 'e\u0301tude');
      mkdirSync(nfc);
      mkdirSync(nfd);
      expect(readdirSync(externalParent)).toHaveLength(2);
      const ev = makeMainEvent(150);
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      try {
        const picked = await pickParent(ev, nfc);
        expect(picked).toBe(nfc);
        await expect(createDir(ev, nfd, '串味书')).rejects.toThrow(
          /outside|select the folder again/i,
        );
        expect(existsSync(path.join(nfd, '串味书'))).toBe(false);
        const created = await createDir(ev, nfc, '精确书');
        expect(created).toBe(path.join(nfc, '精确书'));
        expect(existsSync(created)).toBe(true);
        revokePath(created);

        // Linux 下 PROJECTS_ROOT 包含判定必须按精确字节匹配，未授权的 NFD 兄弟目录不得命中 NFC PROJECTS_ROOT
        const nfcDocs = path.join(tmpBase, 'linux-docs-\u00e9');
        const nfdDocs = path.join(tmpBase, 'linux-docs-e\u0301');
        mkdirSync(path.join(nfcDocs, 'Closure'), { recursive: true });
        mkdirSync(path.join(nfdDocs, 'Closure'), { recursive: true });
        initProjectsRoot(nfcDocs);
        const nfdRootCheck = resolveCreateParent(path.join(nfdDocs, 'Closure'));
        expect(nfdRootCheck.ok).toBe(false);
      } finally {
        if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
      }
    },
  );

  it('macOS 区分大小写 APFS 卷：.../Books 授权不命中 .../books', () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mocks.darwinCaseInsensitiveOverride = false;
    try {
      const upperDir = path.join(externalParent, 'Books');
      const lowerDir = path.join(externalParent, 'books');
      issueTransientFileGrant(upperDir, {
        senderId: 160,
        purpose: 'create-project-parent',
        ttlMs: 5 * 60_000,
        maxUses: 1,
      });
      expect(
        hasValidTransientFileGrantForPath(lowerDir, {
          senderId: 160,
          purpose: 'create-project-parent',
        }),
      ).toBe(false);
      expect(
        consumeTransientFileGrantForPath(lowerDir, {
          senderId: 160,
          purpose: 'create-project-parent',
        }),
      ).toBe(false);
      expect(
        consumeTransientFileGrantForPath(upperDir, {
          senderId: 160,
          purpose: 'create-project-parent',
        }),
      ).toBe(true);
    } finally {
      if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
    }
  });

  it('macOS 初始空卷（isCaseInsensitiveVolumeSync 从 false 翻转为 true）后，有效期内既有授权仍匹配', () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    mocks.darwinCaseInsensitiveOverride = false;
    try {
      const targetDir = path.join(externalParent, 'EmptyVolBooks');
      mkdirSync(targetDir, { recursive: true });
      issueTransientFileGrant(targetDir, {
        senderId: 161,
        purpose: 'create-project-parent',
        ttlMs: 5 * 60_000,
        maxUses: 1,
      });
      issueTransientFileGrant(targetDir, {
        senderId: 161,
        purpose: 'import-file',
        ttlMs: 5 * 60_000,
        maxUses: 1,
      });

      // 在空卷上创建条目后，探针从 false（不确定）翻转为 true（不区分大小写 APFS）
      writeFileSync(path.join(targetDir, 'Probe.txt'), 'ok', 'utf8');
      mocks.darwinCaseInsensitiveOverride = true;

      expect(
        hasValidTransientFileGrantForPath(targetDir, {
          senderId: 161,
          purpose: 'create-project-parent',
        }),
      ).toBe(true);
      expect(
        consumeTransientFileGrantForPath(targetDir, {
          senderId: 161,
          purpose: 'create-project-parent',
        }),
      ).toBe(true);
      expect(
        consumeTransientFileGrantForPath(targetDir, {
          senderId: 161,
          purpose: 'import-file',
        }),
      ).toBe(true);
    } finally {
      if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
    }
  });
});
