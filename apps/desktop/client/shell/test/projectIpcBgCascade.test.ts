import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { getProjectsRoot } from '../main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const {
  handle,
  deleteProject,
  info,
  noteProjectOpened,
  flushAllPendingForClose,
  closeDialogueHostsForProject,
  closeDeepInquiryStoreForProject,
  closeProjectSqliteDatabase,
  cancelAndDrainProject,
  unwatchProject,
  ensureProject,
  getProject,
  listProjects,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  deleteProject: vi.fn(async () => ({ ok: true })),
  info: vi.fn(),
  noteProjectOpened: vi.fn(),
  flushAllPendingForClose: vi.fn(async () => {}),
  closeDialogueHostsForProject: vi.fn(async () => {}),
  closeDeepInquiryStoreForProject: vi.fn(),
  closeProjectSqliteDatabase: vi.fn(),
  cancelAndDrainProject: vi.fn(async () => {}),
  unwatchProject: vi.fn(),
  ensureProject: vi.fn((input: Record<string, unknown>) => ({
    projectId: input.projectId ?? '00099',
    name: input.name,
    type: input.type,
  })),
  getProject: vi.fn(
    ():
      | {
          projectId: string;
          name?: string;
          type?: string;
          localFingerprint?: string;
          path?: string;
          deletedAt?: string;
          identityBackfillPending?: boolean;
          createdAt?: string;
          updatedAt?: string;
        }
      | undefined => undefined,
  ),
  listProjects: vi.fn((): Array<Record<string, unknown>> => []),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: '' })),
  },
  shell: { trashItem: vi.fn(async () => undefined) },
  BrowserWindow: class {},
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: vi.fn(), info, error: vi.fn() }) }));

// fs watcher / indexer / repository / 生命周期族全 mock（本测试只钉 bg 级联接线 + 转发）。
vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject,
  unwatchProjectForPath: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcherForPath: vi.fn(async () => undefined),
}));
vi.mock('../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
  stopSettingMdWatcherForPath: vi.fn(async () => undefined),
}));
vi.mock('../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcherForPath: vi.fn(async () => undefined),
}));
vi.mock('../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcherForPath: vi.fn(async () => undefined),
}));
vi.mock('../main/db/materialIndexer', () => ({ backfillProjectMaterials: vi.fn(async () => []) }));
vi.mock('../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: vi.fn(async () => ({ reindexed: 0 })),
}));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd: vi.fn(async () => ({})) }));
vi.mock('../main/db/chapterChunkIndexer', () => ({
  rebuildChapterChunks: vi.fn(async () => ({})),
}));
vi.mock('../main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getEphemeralShowcaseProject: vi.fn(() => undefined),
  ensureProject,
  getProject,
  listProjects,
  normalizeProjectRegistryPath: (p: string) => p,
  touchProject: vi.fn(),
}));
vi.mock('../main/db/projectDatabase', () => ({
  closeProjectSqliteDatabase,
}));
vi.mock('../main/db/derivedIndexBus', () => ({
  cancelAndDrainProject,
}));
vi.mock('../main/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  notifyProjectQuarantined: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(() => () => {}),
}));
vi.mock('../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: vi.fn() }));
vi.mock('../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/writingRulesAndBatchHandlers', () => ({
  registerWritingRulesAndBatchIpc: vi.fn(),
}));
vi.mock('../main/ipc/projectLifecycle', () => ({
  deleteProject,
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
  registerProjectLifecycleTeardownHook: vi.fn(),
}));
vi.mock('../main/ipc/projectIdentity', () => ({ loadVerifiedProjectDocument: vi.fn() }));
// C4.2 W1：备份调度器两挂点钉死——project:watch → noteProjectOpened（里程碑基线锚定 +
// .orison ignore 打开期确保）与 project:unwatch → flushAllPendingForClose（关闭兜底即时
// flush）。删任一调用行 → spy 零调用 → 红（noteProjectOpened 尤其 load-bearing：漏锚定
// 时首 flush 惰性锚基线 = 当前章数，恰在 %10 边界的会话新增章会漏打 milestone tag）。
vi.mock('../main/ipc/backupScheduler', () => ({
  noteProjectOpened,
  flushAllPendingForClose,
  hasBackupSchedulerPendingWork: vi.fn(() => false),
}));
vi.mock('../main/bootstrap/identityMigrationStartup', () => ({
  admitRegisteredProjectIdentity: vi.fn(async () => ({ root: '', kind: 'existing' })),
  assertProjectWorkspacePathAdmission: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  closeDialogueHostsForProject,
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/runtime/deepInquiry/sqliteStore', () => ({
  closeDeepInquiryStoreForProject,
}));

import {
  registerProjectIpc,
  setUnwatchProjectRunChecker,
  consumeDeferredUnwatchHostClose,
} from '../main/ipc/projectIpc';
import { getBgTaskRegistry } from '@closure/desktop-agent';

registerProjectIpc();

function getHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const registration = handle.mock.calls.find(([c]) => c === channel);
  expect(registration).toBeDefined();
  return registration![1] as (...args: unknown[]) => Promise<unknown>;
}

/** 注册一个 cancel 可观察的后台任务（cancel → outcome 收敛 aborted）。 */
function seedCancellableBgTask(
  projectPath: string,
  childSessionId: string,
): { taskId: string; settled: () => boolean } {
  let settled = false;
  const taskId = getBgTaskRegistry().dispatchBg({
    parentSessionId: 'leader-1',
    projectPath,
    role: 'researcher',
    prompt: '级联测试任务',
    notify: 'silent',
    start: ({ signal }) => {
      const outcome = new Promise<{ status: 'aborted' }>((resolve) => {
        signal.addEventListener('abort', () => {
          settled = true;
          resolve({ status: 'aborted' });
        });
      });
      return { childSessionId, outcome };
    },
  }).taskId;
  return { taskId, settled: () => settled };
}

beforeEach(() => {
  // ⚠ handle 不 mockClear——getHandler 依赖模块加载期的注册调用记录（registerProjectIpc
  // 无幂等守卫不可重跑）；本文件无 per-test 注册断言，保留记录无污染面。
  deleteProject.mockClear();
  info.mockClear();
  noteProjectOpened.mockClear();
  flushAllPendingForClose.mockClear();
  closeDialogueHostsForProject.mockClear();
  closeDeepInquiryStoreForProject.mockClear();
  closeProjectSqliteDatabase.mockClear();
  ensureProject.mockClear();
  getProject.mockReset();
  getProject.mockReturnValue(undefined);
  listProjects.mockReset();
  listProjects.mockReturnValue([]);
  setUnwatchProjectRunChecker(null);
  getBgTaskRegistry().__clearForTest();
});

// CR-16：本文件在真实 projects root 下建过目录——afterAll 统一清理（rmBestEffort 纪律）。
const createdDirs: string[] = [];
afterAll(() => {
  for (const dir of createdDirs) rmBestEffort(dir);
});

/** 建测试项目目录并登记清理（CR-16）。 */
function ensureProjectDir(name: string): string {
  const dir = path.join(getProjectsRoot(), name);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

function mockMainFrameEvent() {
  const mainFrame = { url: 'file:///app/index.html' };
  return {
    sender: { id: 101, mainFrame, isDestroyed: () => false, once: vi.fn() },
    senderFrame: mainFrame,
  } as never;
}

describe('W3 项目生命周期 bg 级联接线（project:delete / project:unwatch）', () => {
  it('project:delete 先级联取消该项目后台任务，有界 await 终态（CR-13）后再转发 deleteProject', async () => {
    const projDir = ensureProjectDir('bg-ipc-cascade');
    const task = seedCancellableBgTask(projDir, 'bg-ipc-child');

    await getHandler('project:delete')(mockMainFrameEvent(), projDir);

    expect(deleteProject).toHaveBeenCalledWith(projDir, expect.any(Function));
    // CR-13：handler 有界 await 终态收敛——返回时任务已 settled（不再与 trash 竞态写盘）。
    expect(task.settled()).toBe(true);
    expect(getBgTaskRegistry().get(task.taskId)?.status).toBe('aborted');
  });

  it('project:watch 登记 + project:unwatch 级联取消活跃项目后台任务', async () => {
    const projDir = ensureProjectDir('bg-ipc-unwatch');
    const task = seedCancellableBgTask(projDir, 'bg-ipc-unwatch-child');

    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    // C4.2 W1：watch 挂点——备份调度器会话重置 + 里程碑基线锚定（删调用行 → 零调用 → 红）。
    expect(noteProjectOpened).toHaveBeenCalledWith(projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());
    // C4.2 W1：unwatch 挂点——关闭兜底即时 flush（删调用行 → 零调用 → 红）。
    expect(flushAllPendingForClose).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(task.settled()).toBe(true));
    expect(getBgTaskRegistry().get(task.taskId)?.status).toBe('aborted');
  });

  it('CR-8：连续两次 watch（无 unwatch）→ 前项目锚不覆写丢失；unwatch 消费全部', async () => {
    const projA = ensureProjectDir('bg-ipc-unwatch-a');
    const projB = ensureProjectDir('bg-ipc-unwatch-b');
    const taskA = seedCancellableBgTask(projA, 'bg-ipc-a-child');
    const taskB = seedCancellableBgTask(projB, 'bg-ipc-b-child');

    // A watch → B watch（未先 unwatch——旧单值记忆会覆写丢 A 锚）→ 一次 unwatch。
    await getHandler('project:watch')(mockMainFrameEvent(), projA);
    await getHandler('project:watch')(mockMainFrameEvent(), projB);
    await getHandler('project:unwatch')(mockMainFrameEvent());

    // 两个项目的后台任务都被级联取消（Set 记忆——unwatch 全消费并清）。
    await vi.waitFor(() => {
      expect(taskA.settled()).toBe(true);
      expect(taskB.settled()).toBe(true);
    });
  });

  it('未 watch 过即 unwatch（零登记态）：级联 no-op 不抛', async () => {
    await expect(getHandler('project:unwatch')(mockMainFrameEvent())).resolves.toBeUndefined();
  });

  it('CR-7：close flush 挂起 → 2s 预算到点放行 unwatch（IO 停滞不楔死项目切换）', async () => {
    vi.useFakeTimers();
    try {
      let releaseFlush: () => void = () => {};
      // 注入挂死的 flush（模拟 flush 链 IO 停滞——withProjectLock 永不收敛形态）。
      flushAllPendingForClose.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFlush = resolve;
          }),
      );

      let unwatchSettled = false;
      const unwatching = getHandler('project:unwatch')(mockMainFrameEvent()).then(() => {
        unwatchSettled = true;
      });

      // 预算内（flush 未收敛）：不放行——真 flush 完成即放行的快路语义由 race 左支保留，
      // 有界化只在停滞时兜底（mirror quit 预算形态）。
      await vi.advanceTimersByTimeAsync(1_999);
      expect(unwatchSettled).toBe(false);

      // 预算到点：放弃等待，放行 unwatch（丢的那次由下个触发窗补拍）。
      await vi.advanceTimersByTimeAsync(1);
      expect(unwatchSettled).toBe(true);
      await expect(unwatching).resolves.toBeUndefined();

      releaseFlush();
    } finally {
      vi.useRealTimers();
    }
  });

  it('在途 leader run（含 ask_author 等待回答）期间 project:unwatch 不关闭 dialogue host；重进 project:watch 后保持存活，run 结束后也不误关', async () => {
    const projDir = ensureProjectDir('bg-ipc-active-leader-reenter');
    let leaderActive = true;
    setUnwatchProjectRunChecker(() => leaderActive);

    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());

    expect(closeDialogueHostsForProject).not.toHaveBeenCalled();

    // 用户重进该项目（回答 ask_author 提问卡或继续看流），随后本轮对话自然结束
    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    leaderActive = false;
    consumeDeferredUnwatchHostClose(projDir);

    expect(closeDialogueHostsForProject).not.toHaveBeenCalled();

    // 正常闲置退出项目时才关闭 host
    await getHandler('project:unwatch')(mockMainFrameEvent());
    expect(closeDialogueHostsForProject).toHaveBeenCalledTimes(1);
    expect(closeDialogueHostsForProject).toHaveBeenCalledWith(projDir);
  });

  it('在途 leader run 期间 project:unwatch 后用户留在项目列表，后台 run 结束时自动补关 dialogue host', async () => {
    const projDir = ensureProjectDir('bg-ipc-active-leader-finish-unwatched');
    let leaderActive = true;
    setUnwatchProjectRunChecker(() => leaderActive);

    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());

    expect(closeDialogueHostsForProject).not.toHaveBeenCalled();

    // 后台 leader run 在 unwatched 状态下结束
    leaderActive = false;
    consumeDeferredUnwatchHostClose(projDir);

    expect(closeDialogueHostsForProject).toHaveBeenCalledTimes(1);
    expect(closeDialogueHostsForProject).toHaveBeenCalledWith(projDir);
  });

  it('闲置退出项目触发异步 host close 未完成时立即重进 project:watch，先等待旧 host 收尾完毕再放行', async () => {
    const projDir = ensureProjectDir('bg-ipc-fast-reopen');
    let resolveClose: () => void = () => {};
    let closeFinished = false;
    closeDialogueHostsForProject.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClose = () => {
            closeFinished = true;
            resolve();
          };
        }),
    );

    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());
    expect(closeDialogueHostsForProject).toHaveBeenCalledTimes(1);

    let rewatched = false;
    const watching = getHandler('project:watch')(mockMainFrameEvent(), projDir).then(() => {
      rewatched = true;
    });

    await Promise.resolve();
    expect(rewatched).toBe(false);

    resolveClose();
    await watching;
    expect(closeFinished).toBe(true);
    expect(rewatched).toBe(true);
    await getHandler('project:unwatch')(mockMainFrameEvent());
  });

  it('project:delete 等待未完成的 unwatch host close 并显式收口 dialogue host 后再调用 deleteProject', async () => {
    const projDir = ensureProjectDir('bg-ipc-delete-after-unwatch');
    let resolveUnwatchClose: () => void = () => {};
    let unwatchCloseFinished = false;
    closeDialogueHostsForProject.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUnwatchClose = () => {
            unwatchCloseFinished = true;
            resolve();
          };
        }),
    );

    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());

    let deleteCompleted = false;
    const deleting = getHandler('project:delete')(mockMainFrameEvent(), projDir).then(() => {
      deleteCompleted = true;
    });

    await Promise.resolve();
    expect(deleteCompleted).toBe(false);
    expect(deleteProject).not.toHaveBeenCalled();

    resolveUnwatchClose();
    await deleting;

    expect(unwatchCloseFinished).toBe(true);
    expect(deleteCompleted).toBe(true);
    expect(closeDialogueHostsForProject).toHaveBeenCalledWith(projDir);
    expect(deleteProject).toHaveBeenCalledWith(projDir, expect.any(Function));
  });

  it('00000 示范沙盒打开（project:watch）绝不进入 backupScheduler.noteProjectOpened', async () => {
    const showcaseDir = ensureProjectDir('bg-ipc-showcase-00000');
    getProject.mockReturnValue({ projectId: '00000' });

    await getHandler('project:watch')(mockMainFrameEvent(), showcaseDir);

    expect(noteProjectOpened).not.toHaveBeenCalled();
    await getHandler('project:unwatch')(mockMainFrameEvent());
  });

  it('project:unwatch stops watchers, drains DerivedIndexBus, THEN closes project.sqlite and inquiry.sqlite handles (P1R1-#6)', async () => {
    const order: string[] = [];
    unwatchProject.mockImplementationOnce(() => {
      order.push('stop-watcher');
    });
    cancelAndDrainProject.mockImplementationOnce(async () => {
      await Promise.resolve();
      order.push('drain-bus');
    });
    closeProjectSqliteDatabase.mockImplementationOnce(() => {
      order.push('close-project-db');
    });
    const projDir = ensureProjectDir('bg-ipc-unwatch-db-close');
    await getHandler('project:watch')(mockMainFrameEvent(), projDir);
    await getHandler('project:unwatch')(mockMainFrameEvent());

    expect(unwatchProject).toHaveBeenCalled();
    expect(cancelAndDrainProject).toHaveBeenCalledWith(projDir);
    expect(closeProjectSqliteDatabase).toHaveBeenCalledWith(projDir);
    expect(closeDeepInquiryStoreForProject).toHaveBeenCalledWith(projDir);
    expect(order).toEqual(['stop-watcher', 'drain-bus', 'close-project-db']);
  });

  it('read-only project IPCs (list-registered, open-shell, reconcile-chapters-meta) never rename/quarantine corrupt project.yaml (P1R1-#4) and reconcile-chapters-meta allows 00000 sandbox (P1R1-#8)', async () => {
    const { writeFileSync, readdirSync } = await import('node:fs');
    const corruptDir = ensureProjectDir('bg-ipc-corrupt-ro');
    const yamlPath = path.join(corruptDir, 'project.yaml');
    writeFileSync(yamlPath, 'meta:\n  name: [broken-yaml\n', 'utf-8');

    listProjects.mockReturnValue([
      {
        projectId: '00077',
        name: 'Corrupt',
        type: 'novel',
        localFingerprint: corruptDir,
        path: corruptDir,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        identityBackfillPending: false,
      },
    ]);
    getProject.mockReturnValue({
      projectId: '00077',
      name: 'Corrupt',
      type: 'novel',
      localFingerprint: corruptDir,
      path: corruptDir,
      identityBackfillPending: false,
    });

    const listed = await getHandler('project:list-registered')(mockMainFrameEvent());
    expect(listed).toEqual([]);
    expect(existsSync(yamlPath)).toBe(true);
    expect(readdirSync(corruptDir).some((f) => f.includes('corrupt'))).toBe(false);

    const opened = await getHandler('project:open-shell')(mockMainFrameEvent(), corruptDir);
    expect(opened).toBeNull();
    expect(existsSync(yamlPath)).toBe(true);

    // 00000 showcase sandbox is allowed on pure-read project:reconcile-chapters-meta (P1R1-#8)
    getProject.mockReturnValue({
      projectId: '00000',
      name: 'Showcase',
      type: 'novel',
      localFingerprint: corruptDir,
      path: corruptDir,
    });
    const reconciled = await getHandler('project:reconcile-chapters-meta')(
      mockMainFrameEvent(),
      corruptDir,
    );
    expect(reconciled).toMatchObject({ chapters: [], totalWordCount: 0 });
    expect(existsSync(yamlPath)).toBe(true);

    // P1R1-R1-#3: project:ensure-registration on registered project with corrupt project.yaml MUST preserve existing projectId (never tombstone/re-mint)
    getProject.mockReturnValue({
      projectId: '00077',
      name: 'Corrupt',
      type: 'novel',
      localFingerprint: corruptDir,
      path: corruptDir,
      identityBackfillPending: false,
    });
    ensureProject.mockClear();
    const ensured = await getHandler('project:ensure-registration')(mockMainFrameEvent(), {
      projectId: '00077',
      name: 'Corrupt',
      type: 'novel',
      localFingerprint: corruptDir,
      path: corruptDir,
    });
    expect(ensured).toEqual({ projectId: '00077', name: 'Corrupt', type: 'novel' });
    expect(ensureProject).not.toHaveBeenCalled();
    expect(existsSync(yamlPath)).toBe(true);
  });
});
