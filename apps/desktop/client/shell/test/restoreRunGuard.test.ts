/**
 * C4.2 W2（design §2.2 / D5）：Timeline restore 的在途 run 拦截。
 *
 * 两态断言跑**真租约注册表**（真 agentIpc projectActiveRuns + 真 gitIpc 注入缝，mock 只
 * 隔离 agentIpc 重图的重依赖——mirror projectRunGate.test.ts 的 mock 集）：mock 掉注册表
 * 的测试不证明注册表行为，acquireProjectRun → 拦截 → release → 放行是唯一可靠手段。
 * 额外钉死三件：backstop 口径绑 leader（完整恢复另 drain bg）/ 路径归一单源（normalizeProjectKey——
 * 分隔符/尾斜杠漂移不漏闸）/ helper 缺 checker 的历史纯比较语义（实际 RESTORE 缺装配已拒绝）。
 *
 * 第二 describe（C4.2 check 轮补）：`git:restore-version` **handler 级**两态（真
 * registerGitIpc 捕获句柄——删 handler 内 assertNoActiveProjectRunForRestore 调用行 → 红）
 * + AC5 组合链「改 → 自动备份 → 再改 → 恢复 → 数据回退」真 git round-trip（restoreVersion
 * 既有功能此前零测试覆盖，AC5 链的恢复环节由此钉死）。真 repo 夹具走 projects root
 * （assertSafePath 界内——mirror gitCommitLock.test.ts 的 getProjectsRoot 形态）。
 */
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import type { ExecuteGitRestore } from '../main/ipc/gitRestoreCoordinator';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));

vi.mock('electron', () => ({
  ipcMain: { handle },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), fatal: vi.fn() }),
}));

vi.mock('@closure/storage-engine/db/projectRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/storage-engine/db/projectRepository')>()),
  listProjects: vi.fn(() => []),
  getProject: vi.fn(() => undefined),
}));

vi.mock('../main/sync', () => ({
  subscribeProjectSaved: vi.fn(() => () => {}),
  loadProject: vi.fn(),
  acceptChapterCandidate: vi.fn(),
}));

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  resolveModel: vi.fn(),
  enrichSlotAssignment: vi.fn(),
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));
vi.mock('../main/config/userPreferencesStore', () => ({
  readUserPreferencesFromDisk: vi.fn(() => ({})),
}));

// agentIpc / gitIpc 都是**真身**（注册表语义 + 注入缝本体不 mock——真链集成）。
import {
  acquireBgRun,
  acquireProjectRun,
  isProjectLeaderRunActive,
  releaseBgRun,
  releaseProjectRun,
} from '../main/ipc/agentIpc/runLeaseRegistry';
import {
  assertNoActiveProjectRunForRestore,
  initRepo,
  registerGitIpc,
  RESTORE_RUN_ACTIVE_MESSAGE,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../main/ipc/gitIpc';
import {
  AUTO_BACKUP_MESSAGE_PREFIX,
  flushProjectNow,
  stopBackupSchedulerForTest,
} from '../main/ipc/backupScheduler';
import { initProjectsRoot } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';

// 注册 gitIpc 全量 handler（真身——捕获 ipcMain.handle 注册记录供 getHandler 取用）。
const qualifiedFrame = { isDestroyed: () => false };
const qualifiedEvent = {
  senderFrame: qualifiedFrame,
  sender: { id: 1, mainFrame: qualifiedFrame, isDestroyed: () => false },
};
function assertRetainedFixture(dir: string): void {
  const temp = path.resolve(process.env.TEMP!);
  const absolute = path.resolve(dir),
    relative = path.relative(temp, absolute);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    realpathSync(absolute) !== absolute
  )
    throw new Error('fixture root escaped');
}
// Explicit low-level fixture executor: proves actual lock/run/Git primitives, without
// claiming the protective coordinator. Full protected restore is workbenchGitRestore.
const fixtureExecutor: ExecuteGitRestore = async (request, capture, actions) => {
  assertRetainedFixture(capture.projectPath);
  capture.assertCurrent();
  actions.assertNoActiveRun(capture.projectPath);
  return withProjectLock(capture.projectPath, async () => {
    capture.assertCurrent();
    actions.assertNoActiveRun(capture.projectPath);
    const restored = await actions.restore(
      capture.projectPath,
      request.targetOid,
      request.message ?? 'fixture restore',
      async () => {
        capture.assertCurrent();
        actions.assertNoActiveRun(capture.projectPath);
      },
      () => {},
      () => {},
    );
    return {
      version: 1,
      state: 'partial-or-unknown',
      phase: 'commit',
      effect: 'confirmed',
      projectPath: capture.projectPath,
      actionId: request.actionId,
      selectedOid: request.targetOid,
      resultOid: restored.oid,
      work: null,
      invalidation: { state: 'not-started' },
      reconcile: { state: 'not-started' },
      error: {
        code: 'assembly-unavailable',
        detail: 'Explicit primitive fixture; no protective coordinator proof',
      },
    };
  });
};
setRestoreSourceReconciler(async () => ({ state: 'completed' }));
registerGitIpc((event, project) => {
  expect(event).toBe(qualifiedEvent);
  return { projectPath: String(project), assertCurrent() {} };
}, fixtureExecutor);
const restore = (projectPath: string, targetOid: string, message: string) =>
  getHandler('git:restore-version')(qualifiedEvent, {
    projectPath,
    targetOid,
    message,
    actionId: 'primitive-fixture',
  });

// 注册表按路径键控（内存 Map）——不需要真实 fs，tmpdir 拼词法路径即可（三平台安全）。
const PROJ = path.join(os.tmpdir(), 'closure-restore-guard', 'proj');

function getHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const registration = handle.mock.calls.find(([c]) => c === channel);
  expect(registration).toBeDefined();
  return registration![1] as (...args: unknown[]) => Promise<unknown>;
}

describe('restore 在途 run 拦截（C4.2 W2 D5）', () => {
  beforeEach(() => {
    // 生产装配形态：gitIpc 注入缝 ← agentIpc 只读判定（main/index registerAllIpc 同款）。
    setRestoreProjectRunChecker(isProjectLeaderRunActive);
  });

  it('无 run → 放行', () => {
    expect(() => assertNoActiveProjectRunForRestore(PROJ)).not.toThrow();
  });

  it('leader run 在途 → 拦截，说人话拒绝消息', () => {
    const gate = acquireProjectRun(PROJ, 'session-1');
    expect(gate.ok).toBe(true);
    try {
      expect(() => assertNoActiveProjectRunForRestore(PROJ)).toThrow(RESTORE_RUN_ACTIVE_MESSAGE);
    } finally {
      if (gate.ok) gate.release();
    }
  });

  it('release 后 → 放行（注册表回收语义）', () => {
    const gate = acquireProjectRun(PROJ, 'session-1');
    expect(gate.ok).toBe(true);
    if (gate.ok) gate.release();
    expect(() => assertNoActiveProjectRunForRestore(PROJ)).not.toThrow();
  });

  it('路径归一单源——注册键与查询键分隔符/尾斜杠（win32 再加盘符大小写）漂移不漏闸', () => {
    // 注册用「正斜杠 + 尾斜杠」形态（win32 再叠小写盘符段），查询用原形态——
    // normalizeProjectKey 两侧归一（path.resolve + win32 小写）必须吸收全部漂移。
    let registered = `${PROJ.replace(/\\/g, '/')}/`;
    if (process.platform === 'win32') registered = registered.toLowerCase();
    const gate = acquireProjectRun(registered, 'session-1');
    expect(gate.ok).toBe(true);
    try {
      expect(() => assertNoActiveProjectRunForRestore(PROJ)).toThrow(RESTORE_RUN_ACTIVE_MESSAGE);
    } finally {
      if (gate.ok) gate.release();
    }
  });

  it('口径绑 leader——bg-only 键（后台子会话在跑、无 leader 租约）不拦恢复', () => {
    const bg = acquireBgRun(PROJ, 'child-1');
    expect(bg.ok).toBe(true);
    try {
      expect(isProjectLeaderRunActive(PROJ)).toBe(false);
      expect(() => assertNoActiveProjectRunForRestore(PROJ)).not.toThrow();
    } finally {
      releaseBgRun(PROJ, 'child-1');
    }
  });

  it('bg 在场 + leader run 在途 → 照拦（leader 租约是判据）', () => {
    const bg = acquireBgRun(PROJ, 'child-1');
    const gate = acquireProjectRun(PROJ, 'session-1');
    expect(bg.ok).toBe(true);
    expect(gate.ok).toBe(true);
    try {
      expect(() => assertNoActiveProjectRunForRestore(PROJ)).toThrow(RESTORE_RUN_ACTIVE_MESSAGE);
    } finally {
      if (gate.ok) gate.release();
      releaseBgRun(PROJ, 'child-1');
    }
  });

  it('缝未装配（null）→ fail-open 放行（装配由 mainIndex 装配序列测试钉死）', () => {
    setRestoreProjectRunChecker(null);
    expect(() => assertNoActiveProjectRunForRestore(PROJ)).not.toThrow();
  });
});

describe('git:restore-version handler——在途 run 权威拦截 + AC5 备份↔恢复组合链（C4.2）', () => {
  // initProjectsRoot(documents) 语义 = projects root 指到 documents/Closure（mirror
  // projectCreateGitInit.test.ts 夹具形态）——REPO 落 root 下保证 assertSafePath 界内。
  let REPO_BASE: string, REPO: string, chapterPath: string;

  beforeEach(() => {
    // 生产装配形态（同上 describe）+ projects root 指到夹具（assertSafePath 界内）。
    setRestoreProjectRunChecker(isProjectLeaderRunActive);
    REPO_BASE = mkdtempSync(path.join(os.tmpdir(), 'closure-restore-guard-ac5-'));
    REPO = path.join(REPO_BASE, 'Closure', 'ac5-repo');
    chapterPath = path.join(REPO, 'chapters', 'ch1.md');
    initProjectsRoot(REPO_BASE);
    mkdirSync(path.dirname(chapterPath), { recursive: true });
    writeFileSync(chapterPath, 'v1 初稿');
    writeFileSync(path.join(REPO, 'project.yaml'), 'meta:\n  name: ac5\n', 'utf8');
  });

  afterEach(() => {
    stopBackupSchedulerForTest();
    // Retain this unique owned fixture; no directory cleanup.
  });

  /** 建两节点 repo：首节点（v1）+ 自动备份节点（v2，经调度器真 flush 链产出），返回其 oid。 */
  async function seedAutoBackupNode(): Promise<string> {
    assertRetainedFixture(REPO);
    await initRepo(REPO);
    // 改尺寸（racy-git：同尺寸同秒改写走 stat 快径误报未变——dirty 前置检查会误判 clean）。
    writeFileSync(chapterPath, 'v2 修订稿（补写的第二版内容）');
    expect(await flushProjectNow(REPO, 'close')).toBe('committed');
    const log = await git.log({ fs, dir: REPO, depth: 10 });
    const backup = log.find((e) => e.commit.message.includes(AUTO_BACKUP_MESSAGE_PREFIX));
    expect(backup).toBeDefined();
    return backup!.oid;
  }

  it('AC5 组合链：改 → 自动备份 → 再改 → 恢复 → 数据回退（真 handler 真 git）', async () => {
    const backupOid = await seedAutoBackupNode();

    writeFileSync(chapterPath, 'v3 再改（未提交的第三版，尺寸又不同）'); // 备份后再改（dirty 工作区）

    await restore(REPO, backupOid, '恢复: 回到自动备份节点');

    expect(readFileSync(chapterPath, 'utf8')).toBe('v2 修订稿（补写的第二版内容）'); // 数据回到备份时点
  });

  it('handler 级两态：run 在途 → rejection 拦截且工作区不动；release → 恢复放行（删拦截行 → 红）', async () => {
    const backupOid = await seedAutoBackupNode();
    writeFileSync(chapterPath, 'v3 再改（未提交的第三版，尺寸又不同）');

    const gate = acquireProjectRun(REPO, 'session-ac5');
    expect(gate.ok).toBe(true);
    try {
      await expect(restore(REPO, backupOid, '恢复: 应被拦')).rejects.toThrow(
        RESTORE_RUN_ACTIVE_MESSAGE,
      );
      // 拦截在工作区物化之前——文件仍是恢复前状态。
      expect(readFileSync(chapterPath, 'utf8')).toBe('v3 再改（未提交的第三版，尺寸又不同）');
    } finally {
      if (gate.ok) gate.release();
    }

    await expect(restore(REPO, backupOid, '恢复: 回到自动备份节点')).resolves.toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
      resultOid: expect.stringMatching(/^[a-f0-9]{40}$/),
    });
    expect(readFileSync(chapterPath, 'utf8')).toBe('v2 修订稿（补写的第二版内容）');
  });

  it('CR-6：restore 整段持 withProjectLock——锁被占时排队等待，放行后才物化（mirror gitCommitLock 串行纪律）', async () => {
    const backupOid = await seedAutoBackupNode();
    writeFileSync(chapterPath, 'v3 再改（未提交的第三版，尺寸又不同）');

    // 持锁写者先占锁（mirror fs-layer 排队写者范式：持锁挂起 → 触发操作 → 放行 → 断言）。
    let releaseLock: () => void = () => {};
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockEntered = false;
    const lockOp = withProjectLock(REPO, async () => {
      lockEntered = true;
      await lockGate;
    });
    try {
      await vi.waitFor(() => expect(lockEntered).toBe(true));

      // 锁被占：restore 发起后不得物化（排队等锁），文件保持恢复前状态。
      let restoreSettled = false;
      const restoring = restore(REPO, backupOid, '恢复: 应等锁').then(() => {
        restoreSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(restoreSettled).toBe(false);
      expect(readFileSync(chapterPath, 'utf8')).toBe('v3 再改（未提交的第三版，尺寸又不同）');

      // 放行 → restore 获锁执行 → 物化恢复（删 withProjectLock 包裹行 → 上面的排队断言红）。
      releaseLock();
      await lockOp;
      await vi.waitFor(() => expect(restoreSettled).toBe(true));
      expect(readFileSync(chapterPath, 'utf8')).toBe('v2 修订稿（补写的第二版内容）');
      await restoring;
    } finally {
      releaseLock(); // 断言失败路径不漏释放（resolve 二次调用幂等无害）
      await lockOp.catch(() => {});
    }
  });
});
