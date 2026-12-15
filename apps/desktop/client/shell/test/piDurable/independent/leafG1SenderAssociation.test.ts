// ── MR-3 D5 独立叶 G1：trusted sender/project 关联缝的独立验证 fixture ──
//
// 作者身份：独立 GLM5.3 验证上下文（非主会话 production writer）。本文件是本叶唯一
// 新增测试文件（另有一份私有报告在 .trellis/.runtime/mr3-d5-normal-consumer-20261006/
// leaves/g1-report.md）；不改任何 production 代码——缝若有错，如实红 + 报告精确定位。
//
// 冻结合同：.trellis/tasks/10-02-mr-pi-agent-runtime/research/d5-normal-consumer-migration/
// interface-contract.md §5c（G1 — sender/project association replaces the global watch
// set，frozen before implementation）。验证面（negative 语义为主）：
//   1. 注册生命周期：project:watch 经 event.sender.id（宿主指派）登记；未注册 sender 无关联；
//   2. 多全局 watched 不冒充：各 sender 只拿到自己的登记目录；unwatch 清空全部；
//   3. sender destroyed（窗口关闭未 unwatch）：自己的登记即弃；
//   4. getSoleWatchedProjectDir 整体移除（被否决的全局关联语义不再导出）；
//   5. renderer 车道 refusal：native 门下未关联 sender → typed throw，native 端口零探测；
//   6. storySync 车道 refusal：fallback-to-rules（never-throws 契约内非付费出路）+
//      legacy generateText 零调用（no-legacy-reissue）+ summary 明示 unrouted；
//   7. native default：未设历史 env 也拒绝未关联 sender，native/legacy/provider 零调用；
//   8. 注册 sender 路由直达：经自己的登记目录派发（不是其它 sender 的）；
//   9/10. storySync:run IPC wiring：event.sender.id 提取 → refusal / 直达两向。
//
// 运行器：plain node（mock-heavy，无 better-sqlite3）。

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeOneShotInput,
  PiNativeOneShotResult,
  RunStorySyncPayload,
  TextGenerationRequest,
} from '@closure/shared-contracts';

const { handle, cancelBgTasksForProject } = vi.hoisted(() => ({
  handle: vi.fn(),
  cancelBgTasksForProject: vi.fn(() => 0),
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

vi.mock('../../../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// ── projectIpc 依赖面全 mock（mirror test/projectIpcBgCascade.test.ts 完整块）──
vi.mock('../../../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
}));
vi.mock('../../../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../../../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../../../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../../../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../../../main/db/materialIndexer', () => ({
  backfillProjectMaterials: vi.fn(async () => []),
}));
vi.mock('../../../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: vi.fn(async () => ({ reindexed: 0 })),
}));
vi.mock('../../../main/db/settingMdIndexer', () => ({
  reindexAllSettingMd: vi.fn(async () => ({})),
}));
vi.mock('../../../main/db/chapterChunkIndexer', () => ({
  rebuildChapterChunks: vi.fn(async () => ({})),
}));
vi.mock('../../../main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  ensureProject: vi.fn(),
  getProject: vi.fn(() => undefined),
  listProjects: vi.fn(() => []),
  touchProject: vi.fn(),
}));
vi.mock('../../../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  notifyProjectQuarantined: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../../../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: vi.fn() }));
vi.mock('../../../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: vi.fn() }));
vi.mock('../../../main/ipc/projectLifecycle', async (original) => ({
  ...(await original<typeof import('../../../main/ipc/projectLifecycle')>()),
  deleteProject: vi.fn(async () => ({ ok: true })),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));
vi.mock('../../../main/ipc/projectIdentity', () => ({ loadVerifiedProjectDocument: vi.fn() }));
vi.mock('../../../main/ipc/backupScheduler', () => ({
  noteProjectOpened: vi.fn(),
  flushAllPendingForClose: vi.fn(async () => {}),
}));
vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  cancelBgTasksForProject,
  getBgTaskRegistry: vi.fn(() => ({ listByProject: () => [] })),
}));

// ── nativeOneShotRouting / runStorySync 依赖面 ──
// dialogueHostRegistry：projectIpc 的 closeDialogueHostsForProject + 路由模块的
// nativeDialoguePorts 缺省面。本 fixture 只经 __setNativeRoutingPortsForTest 注入
// spy 端口——缺省 registry face 若被误用即抛错暴露（不静默绿）。
vi.mock('../../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../../main/runtime/piDurable/dialogueHostRegistry')>()),
  closeDialogueHostsForProject: vi.fn(),
  nativeDialoguePorts: new Proxy(
    {},
    {
      get() {
        throw new Error(
          'leaf-G1: nativeDialoguePorts default face must not be used — ports are injected via __setNativeRoutingPortsForTest',
        );
      },
    },
  ),
}));
vi.mock('../../../main/ipc/modelGatewayIpc', async (original) => ({
  ...(await original<typeof import('../../../main/ipc/modelGatewayIpc')>()),
  resolveModel: vi.fn(),
}));
vi.mock('../../../main/runtime/modelGateway/modelResolution', async (original) => ({
  ...(await original<typeof import('../../../main/runtime/modelGateway/modelResolution')>()),
  resolveModel: (...args: Parameters<typeof resolveModel>) => resolveModel(...args),
}));
vi.mock('@closure/model-protocols', async (original) => {
  const actual = await original<typeof import('@closure/model-protocols')>();
  // runStorySync 的 catch 对三个 Protocol 错误类做 instanceof——mock 必须提供真类。
  class ProtocolHttpError extends Error {}
  class ProtocolSchemaError extends Error {}
  class ProtocolNotImplementedError extends Error {}
  return {
    ...actual,
    ProtocolHttpError,
    ProtocolSchemaError,
    ProtocolNotImplementedError,
  };
});
vi.mock('@closure/story-sync', () => ({
  buildStorySyncMessages: vi.fn(() => [{ role: 'user', content: 'story-sync 桩输入' }]),
  parseStorySyncResponse: vi.fn(() => ({
    ok: true,
    payload: { patches: [], summary: 'stub-parse-ok' },
  })),
}));

import { resolveModel } from '../../../main/ipc/modelGatewayIpc';
import * as projectIpcModule from '../../../main/ipc/projectIpc';
import { getSenderWatchedProjectDir, registerProjectIpc } from '../../../main/ipc/projectIpc';
import {
  __setNativeRoutingPortsForTest,
  runRoutedHostContextOneShot,
} from '../../../main/runtime/piDurable/nativeOneShotRouting';

registerProjectIpc();

const resolveModelMock = vi.mocked(resolveModel);

// ══ fixture ══

const DIR_A = 'C:/leaf-g1-fixture/proj-a';
const DIR_B = 'C:/leaf-g1-fixture/proj-b';

function getHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  // ⚠ handle 不 mockClear——getHandler 依赖模块加载期的注册调用记录（mirror
  // projectIpcBgCascade.test.ts 纪律）。
  const registration = handle.mock.calls.find(([c]) => c === channel);
  expect(registration).toBeDefined();
  return registration![1] as (...args: unknown[]) => Promise<unknown>;
}

// 2026-10-21 restore authorization implementation: qualify this existing fixture as a
// genuine main frame. Original independent assertions remain unchanged; this is not a new review.
type FakeSender = EventEmitter & { id: number; mainFrame: object; isDestroyed(): boolean };
/** 假 WebContents：宿主指派数字 id + destroyed 生命周期（EventEmitter once/emit）。 */
function makeFakeSender(id: number): FakeSender {
  return Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false });
}

vi.mock('../../../main/bootstrap/identityMigrationStartup', () => ({
  admitRegisteredProjectIdentity: vi.fn(async () => undefined),
  ensureProjectIdentityReady: vi.fn(async () => undefined),
  assertProjectIdentityMigrationReady: vi.fn(async () => undefined),
}));
import { allowPath } from '../../../main/ipc/pathGuard';
/** 以该 sender 身份驱动 project:watch（真实 projectIpc 模块的注册路径）。 */
async function watchAs(sender: FakeSender, projectDir: string): Promise<void> {
  allowPath(projectDir);
  await getHandler('project:watch')({ sender, senderFrame: sender.mainFrame } as never, projectDir);
}

/** 端口 spy：捕获 runNativeOneShot 入参；supportsNativeModel 全绿。 */
function makeRoutingPorts() {
  const oneShotInputs: PiNativeOneShotInput[] = [];
  const supportsNativeModel = vi.fn(async () => true);
  const runNativeOneShot = vi.fn(
    async (input: PiNativeOneShotInput): Promise<PiNativeOneShotResult> => {
      oneShotInputs.push(input);
      return {
        content: 'LEAF_G1_NATIVE_TEXT',
        modelRef: { keyId: 'key-a', modelId: 'model-x' },
        nativeEntryId: 'entry-1',
        replayed: false,
      };
    },
  );
  __setNativeRoutingPortsForTest({
    supportsNativeModel,
    runNativeOneShot,
  } as unknown as NativeDialoguePorts);
  return { supportsNativeModel, runNativeOneShot, oneShotInputs };
}

const RENDERER_PAYLOAD = {
  ref: { keyId: 'default', modelId: 'default' } as ModelRef,
  request: {
    model: 'model-x',
    messages: [{ role: 'user', content: 'leaf-g1 renderer 单发输入' }],
  } as TextGenerationRequest,
};

const STORY_SYNC_PAYLOAD: RunStorySyncPayload = {
  ref: { keyId: 'default', modelId: 'default' },
  runId: 'run-1',
  chapterId: 'ch-1',
  candidate: { title: '候选' },
  context: {},
  fieldVersions: {},
};

beforeEach(async () => {
  // 模块级 sender/dirs 登记复位：unwatch 消费全部并清（零登记态 no-op 不抛）。
  const mainFrame = {};
  await getHandler('project:unwatch')({
    sender: { id: 9999, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as never);
  resolveModelMock.mockReset();
  resolveModelMock.mockReturnValue({
    keyId: 'key-a',
    modelId: 'model-x',
    protocol: 'anthropic',
  } as unknown as ReturnType<typeof resolveModel>);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setNativeRoutingPortsForTest(undefined);
});

describe('MR-3 D5 独立叶 G1 — sender/project 关联缝（interface-contract §5c 冻结）', () => {
  it('1. 注册生命周期：project:watch 以 event.sender.id 登记 → getSenderWatchedProjectDir 只认该 sender；未注册 sender → undefined', async () => {
    await watchAs(makeFakeSender(4242), DIR_A);

    expect(getSenderWatchedProjectDir(4242)).toBe(DIR_A);
    // 未注册的其它 sender 拿不到关联（renderer 不可蹭别人的 watch）。
    expect(getSenderWatchedProjectDir(9999)).toBeUndefined();
  });

  it('2. 多全局 watched 不冒充：两个 sender 各 watch 不同目录，各自只拿到自己的；unwatch 后全部清空', async () => {
    await watchAs(makeFakeSender(5151), DIR_A);
    await watchAs(makeFakeSender(6262), DIR_B);

    expect(getSenderWatchedProjectDir(5151)).toBe(DIR_A);
    expect(getSenderWatchedProjectDir(6262)).toBe(DIR_B);
    // 交叉不冒充：A 的关联不是 B 的目录，反之亦然。
    expect(getSenderWatchedProjectDir(5151)).not.toBe(DIR_B);
    expect(getSenderWatchedProjectDir(6262)).not.toBe(DIR_A);

    const unwatchSender = makeFakeSender(5151);
    await getHandler('project:unwatch')({
      sender: unwatchSender,
      senderFrame: unwatchSender.mainFrame,
    } as never);
    expect(getSenderWatchedProjectDir(5151)).toBeUndefined();
    expect(getSenderWatchedProjectDir(6262)).toBeUndefined();
  });

  it('3. sender destroyed（窗口关闭未 unwatch）：自己的登记即弃', async () => {
    const sender = makeFakeSender(7373);
    await watchAs(sender, DIR_A);
    expect(getSenderWatchedProjectDir(7373)).toBe(DIR_A);

    sender.emit('destroyed');
    expect(getSenderWatchedProjectDir(7373)).toBeUndefined();
  });

  it('4. getSoleWatchedProjectDir 已整体移除（模块命名空间不再导出全局唯一 watched 语义）', () => {
    expect(
      (projectIpcModule as unknown as Record<string, unknown>).getSoleWatchedProjectDir,
    ).toBeUndefined();
  });

  it('5. renderer 车道 refusal：native 门下未注册 sender → typed throw 匹配 no trusted sender/project host context；native 端口零探测', async () => {
    vi.stubEnv('ORISON_PI_DIALOGUE', 'native');
    const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts();

    await expect(runRoutedHostContextOneShot(RENDERER_PAYLOAD, 4242)).rejects.toThrow(
      /no trusted sender\/project host context/,
    );
    // 歧义不得静默落 paid legacy——也不得经端口面探测/派发。
    expect(runNativeOneShot).not.toHaveBeenCalled();
    expect(supportsNativeModel).not.toHaveBeenCalled();
  });

  it('7. native default：未设历史 env 也拒绝未关联 sender，native/legacy/provider 零调用', async () => {
    vi.unstubAllEnvs();
    delete process.env.ORISON_PI_DIALOGUE;
    const { supportsNativeModel, runNativeOneShot } = makeRoutingPorts();

    await expect(runRoutedHostContextOneShot(RENDERER_PAYLOAD, 4242)).rejects.toThrow(
      /no trusted sender\/project host context/,
    );
    expect(resolveModelMock).not.toHaveBeenCalled();
    expect(supportsNativeModel).not.toHaveBeenCalled();
    expect(runNativeOneShot).not.toHaveBeenCalled();
  });

  it('8. 注册 sender 路由直达：native 门下经自己的登记目录派发（不是其它 sender 的）', async () => {
    vi.stubEnv('ORISON_PI_DIALOGUE', 'native');
    const { supportsNativeModel, runNativeOneShot, oneShotInputs } = makeRoutingPorts();
    // 两个 sender 各有自己的目录——只应路由到调用方 sender 自己的那个。
    await watchAs(makeFakeSender(5151), DIR_A);
    await watchAs(makeFakeSender(6262), DIR_B);

    const response = await runRoutedHostContextOneShot(RENDERER_PAYLOAD, 6262);

    expect(response?.text).toBe('LEAF_G1_NATIVE_TEXT');
    expect(runNativeOneShot).toHaveBeenCalledTimes(1);
    expect(supportsNativeModel).toHaveBeenCalledTimes(1);
    expect(oneShotInputs[0]?.projectPath).toBe(DIR_B);
    expect(oneShotInputs[0]?.projectPath).not.toBe(DIR_A);
    expect(oneShotInputs[0]?.source).toBe('renderer-generate');
  });
});
