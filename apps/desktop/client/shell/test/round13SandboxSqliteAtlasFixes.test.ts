import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyAtlas, type AtlasWorkspace } from '@closure/shared-contracts/atlas';

const testState = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  senderProjectById: new Map<number, string>(),
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? testState.userDataDir || testState.homeDir : testState.homeDir,
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      testState.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      testState.ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: {
    showOpenDialog: testState.showOpenDialog,
    showSaveDialog: testState.showSaveDialog,
  },
  nativeImage: {
    createFromBuffer: vi.fn(),
  },
}));

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: (senderId: number) => testState.senderProjectById.get(senderId),
}));

import { closeDb } from '../main/db/index';
import { listAssets, upsertAsset } from '../main/db/assetRepository';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  registerEphemeralShowcaseProject,
} from '../main/db/projectRepository';
import { listTasks, upsertTask } from '../main/db/taskRepository';
import { upsertVisualAsset } from '../main/db/visualRegistryRepository';
import {
  getCustomWorldTable,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import { saveAtlasArchive, saveAtlasPng } from '../main/atlas/fileIo';
import type { AtlasFileCapture, AtlasImageDecoder } from '../main/atlas/managedAssets';
import { registerAssetIpc } from '../main/ipc/assetIpc';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  ShowcaseSandboxReadonlyError,
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  installShowcasePathWriteGuard,
  isShowcaseSandboxTarget,
  registerShowcaseSenderProjectResolver,
  resolveExecutionPolicy,
  resolveSenderWatchedProjectDirSafe,
} from '../main/core/showcaseExecutionPolicy';
import { registerProjectLifecycleTeardownHook } from '../main/ipc/projectLifecycle';
import { closeShowcaseSandbox } from '../main/ipc/showcaseSandboxIpc';
import { registerTaskIpc } from '../main/ipc/taskIpc';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import { registerGuardedIpc, setGuardedIpcSandboxEnforcer } from '../main/security/guardedIpc';
import { rmBestEffort } from './rmBestEffort';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);

const decodePngFixture: AtlasImageDecoder = (bytes) => {
  if (!Buffer.from(bytes).equals(PNG_1X1)) throw new Error('decode-fixture-rejected');
  return { mediaType: 'image/png', width: 1, height: 1 };
};

function makeMainEvent(senderId: number) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function writeProjectFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

function bindShowcase(dir: string): void {
  const now = new Date().toISOString();
  registerEphemeralShowcaseProject({
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    name: '示范书',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
    identityBackfillPending: false,
    createdAt: now,
    updatedAt: now,
  });
}

describe('Round 13 — 00000 Sandbox Root Fix, Asset/World/Task Sender Binding & Atlas Export Guards', () => {
  let rootTmp = '';
  let showcaseDir = '';
  let projectADir = '';
  let projectBDir = '';
  let externalDir = '';
  let projectAId = '';
  let projectBId = '';

  beforeAll(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-round13-sandbox-ipc-'));
    testState.homeDir = path.join(rootTmp, 'home');
    testState.userDataDir = path.join(rootTmp, 'userData');
    fs.mkdirSync(testState.homeDir, { recursive: true });
    fs.mkdirSync(testState.userDataDir, { recursive: true });

    showcaseDir = path.join(testState.userDataDir, 'showcase-sandbox', 'magical-girl-rice-shower');
    projectADir = path.join(rootTmp, 'proj-a-all-ages');
    projectBDir = path.join(rootTmp, 'proj-b-r18');
    externalDir = path.join(rootTmp, 'external-exports');
    fs.mkdirSync(externalDir, { recursive: true });

    writeProjectFiles(showcaseDir, {
      'project.yaml': 'meta:\n  id: showcase-demo\n  name: 示范书\n',
    });
    writeProjectFiles(projectADir, {
      'project.yaml': 'meta:\n  id: proj-a\n  name: 全龄作品A\n',
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'public_serialized',
      }),
    });
    writeProjectFiles(projectBDir, {
      'project.yaml': 'meta:\n  id: proj-b\n  name: 成人作品B\n',
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'adult_native_r18',
      }),
    });

    allowPath(projectADir);
    allowPath(projectBDir);
    allowReadableStaticRoot(showcaseDir);

    projectAId = ensureProject({
      name: '全龄作品A',
      type: 'novel',
      localFingerprint: projectADir,
      path: projectADir,
    }).projectId;
    projectBId = ensureProject({
      name: '成人作品B',
      type: 'novel',
      localFingerprint: projectBDir,
      path: projectBDir,
    }).projectId;

    registerShowcaseSenderProjectResolver((senderId) => testState.senderProjectById.get(senderId));
    installShowcasePathWriteGuard();
  });

  beforeEach(() => {
    testState.senderProjectById.clear();
    testState.ipcHandlers.clear();
    testState.showOpenDialog.mockReset();
    testState.showSaveDialog.mockReset();
    setGuardedIpcSandboxEnforcer(assertNotShowcaseSandboxWrite);
    bindShowcase(showcaseDir);
  });

  afterEach(() => {
    setGuardedIpcSandboxEnforcer(null);
    testState.senderProjectById.clear();
  });

  afterAll(() => {
    setGuardedIpcSandboxEnforcer(null);
    clearEphemeralShowcaseProject();
    revokePath(projectADir);
    revokePath(projectBDir);
    try {
      closeDb();
    } catch {
      // ignore
    }
    if (rootTmp) {
      rmBestEffort(rootTmp);
    }
  });

  it('Macro P1-2 root cause: blocks 00000 sender even when payload supplies another projectId/projectDir, while allowing switch-out & unwatched calls', async () => {
    const showcaseEvent = makeMainEvent(701);
    const projectBEvent = makeMainEvent(702);
    const unwatchedEvent = makeMainEvent(703);
    testState.senderProjectById.set(701, showcaseDir);
    testState.senderProjectById.set(702, projectBDir);

    // 1. Direct policy API: 00000 sender cannot escape via foreign projectId or projectDir
    expect(isShowcaseSandboxTarget({ projectId: projectBId, event: showcaseEvent })).toBe(true);
    expect(isShowcaseSandboxTarget({ projectDir: projectBDir, event: showcaseEvent })).toBe(true);
    expect(
      isShowcaseSandboxTarget({
        projectId: projectBId,
        projectDir: projectBDir,
        event: showcaseEvent,
      }),
    ).toBe(true);
    expect(() =>
      assertNotShowcaseSandboxWrite({
        projectId: projectBId,
        projectDir: projectBDir,
        event: showcaseEvent,
      }),
    ).toThrow(ShowcaseSandboxReadonlyError);
    expect(() =>
      assertNotShowcaseSandboxBilling({
        projectId: projectBId,
        projectDir: projectBDir,
        event: showcaseEvent,
      }),
    ).toThrow(ShowcaseSandboxReadonlyError);
    expect(
      resolveExecutionPolicy({
        projectId: projectBId,
        projectDir: projectBDir,
        event: showcaseEvent,
      }),
    ).toMatchObject({
      mode: 'showcase-readonly',
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      projectPath: showcaseDir,
      reason: SHOWCASE_SANDBOX_READONLY_ERROR,
    });

    // 2. guardedIpc blocks deny-showcase-write & deny-showcase-billing from 00000 even with foreign projectId/projectPath
    const writeSpy = vi.fn(async () => 'written');
    const billingSpy = vi.fn(async () => 'billed');
    const allowSpy = vi.fn(async () => 'switched');
    registerGuardedIpc('worldSimV2:runManualTick', { frame: 'main', handler: billingSpy });
    registerGuardedIpc('project:save-meta', { frame: 'main', handler: writeSpy });
    registerGuardedIpc('project:watch', { frame: 'main', handler: allowSpy });

    const billingHandler = testState.ipcHandlers.get('worldSimV2:runManualTick')!;
    const writeHandler = testState.ipcHandlers.get('project:save-meta')!;
    const watchHandler = testState.ipcHandlers.get('project:watch')!;

    await expect(
      billingHandler(showcaseEvent, { projectId: projectBId, projectPath: projectBDir }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(writeHandler(showcaseEvent, projectBDir, { name: 'hijack' })).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );
    expect(billingSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();

    // 3. 'allow' switch-out channel still works from 00000, and once switched away normal project writes pass
    await expect(watchHandler(showcaseEvent, projectBDir)).resolves.toBe('switched');
    expect(allowSpy).toHaveBeenCalledTimes(1);
    testState.senderProjectById.set(701, projectBDir);
    await expect(writeHandler(showcaseEvent, projectBDir, { name: 'legit' })).resolves.toBe(
      'written',
    );

    // 4. Unwatched event / no-event unit call targeting real project B still passes
    expect(isShowcaseSandboxTarget({ projectId: projectBId, projectDir: projectBDir })).toBe(false);
    expect(isShowcaseSandboxTarget({ projectId: projectBId, event: projectBEvent })).toBe(false);
    expect(isShowcaseSandboxTarget({ projectId: projectBId, event: unwatchedEvent })).toBe(false);
    await expect(writeHandler(unwatchedEvent, projectBDir, { name: 'unit' })).resolves.toBe(
      'written',
    );
  });

  it('P1 #1 Shell: closeShowcaseSandbox runs lifecycle teardown hooks to unbind 00000 watchedDir immediately before subsequent external writes', async () => {
    const senderEvent = makeMainEvent(709);
    testState.senderProjectById.set(709, showcaseDir);

    const teardownCalls: Array<{ projectPath: string; mode: string }> = [];
    const disposeHook = registerProjectLifecycleTeardownHook((targetPath, mode) => {
      teardownCalls.push({ projectPath: targetPath, mode });
      const resolvedTarget = path.resolve(targetPath).toLowerCase();
      for (const [sid, watched] of [...testState.senderProjectById.entries()]) {
        if (path.resolve(watched).toLowerCase() === resolvedTarget) {
          testState.senderProjectById.delete(sid);
        }
      }
    });

    const createDirSpy = vi.fn(async () => projectBDir);
    registerGuardedIpc('project:create-directory', { frame: 'main', handler: createDirSpy });
    const createDirHandler = testState.ipcHandlers.get('project:create-directory')!;

    try {
      // Before closing 00000, sender 709 is still bound to 00000 and blocked from writing external projects
      expect(resolveSenderWatchedProjectDirSafe(senderEvent)).toBe(showcaseDir);
      await expect(createDirHandler(senderEvent, projectBDir, 'new-book')).rejects.toThrow(
        SHOWCASE_SANDBOX_READONLY_ERROR,
      );
      expect(createDirSpy).not.toHaveBeenCalled();

      // Closing showcase sandbox triggers lifecycle teardown hooks synchronously and unbinds sender watchedDir
      await expect(
        closeShowcaseSandbox({ userDataDir: testState.userDataDir, removeFiles: false }),
      ).resolves.toEqual({
        ok: true,
      });
      expect(teardownCalls).toEqual([{ projectPath: path.resolve(showcaseDir), mode: 'delete' }]);
      expect(resolveSenderWatchedProjectDirSafe(senderEvent)).toBeUndefined();
      expect(
        isShowcaseSandboxTarget({
          projectId: projectBId,
          projectDir: projectBDir,
          event: senderEvent,
        }),
      ).toBe(false);

      // Immediately after closeShowcaseSandbox returns, creating/opening an external project succeeds
      await expect(createDirHandler(senderEvent, projectBDir, 'new-book')).resolves.toBe(
        projectBDir,
      );
      expect(createDirSpy).toHaveBeenCalledTimes(1);
    } finally {
      disposeHook();
    }
  });

  it('Macro P1-2 asset:*: binds sender watchedDir, blocks cross-project & 00000 writes, and intersects dual-track allowAdult', async () => {
    registerAssetIpc();

    const senderA = makeMainEvent(801);
    const senderB = makeMainEvent(802);
    const senderShowcase = makeMainEvent(803);
    testState.senderProjectById.set(801, projectADir);
    testState.senderProjectById.set(802, projectBDir);
    testState.senderProjectById.set(803, showcaseDir);

    // Seed general + adult_only assets in Project B (R18) and an adult_only asset in Project A (all-ages)
    upsertAsset({
      assetId: 'shared-cover',
      projectId: projectBId,
      assetType: 'image',
      assetName: 'B General Cover',
      relativePath: 'assets/images/b-general.png',
    });
    upsertAsset({
      assetId: 'b-adult-asset',
      projectId: projectBId,
      assetType: 'image',
      assetName: 'B R18 Art',
      relativePath: 'assets/images/b-adult.png',
    });
    upsertVisualAsset({
      assetId: 'b-adult-asset',
      projectId: projectBId,
      sha256: '1'.repeat(64),
      relativePath: 'assets/images/b-adult.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 10,
      height: 10,
      originKind: 'imported',
      ratingScope: 'adult_only',
    });

    upsertAsset({
      assetId: 'a-general-asset',
      projectId: projectAId,
      assetType: 'image',
      assetName: 'A General',
      relativePath: 'assets/images/a-general.png',
    });
    upsertAsset({
      assetId: 'a-adult-asset',
      projectId: projectAId,
      assetType: 'image',
      assetName: 'A Stranded Adult',
      relativePath: 'assets/images/a-adult.png',
    });
    upsertVisualAsset({
      assetId: 'a-adult-asset',
      projectId: projectAId,
      sha256: '2'.repeat(64),
      relativePath: 'assets/images/a-adult.png',
      mimeType: 'image/png',
      byteLength: 100,
      width: 10,
      height: 10,
      originKind: 'imported',
      ratingScope: 'adult_only',
    });

    const assetList = testState.ipcHandlers.get('asset:list')!;
    const assetUpsert = testState.ipcHandlers.get('asset:upsert')!;
    const assetUpdate = testState.ipcHandlers.get('asset:update')!;
    const assetDelete = testState.ipcHandlers.get('asset:delete')!;
    const assetImport = testState.ipcHandlers.get('asset:import-files')!;

    // Project B (R18) window can list both general & adult_only assets of Project B
    const bList = (await assetList(senderB, projectBId)) as Array<{ assetId: string }>;
    expect(bList.map((r) => r.assetId).sort()).toEqual(['b-adult-asset', 'shared-cover']);

    // Project A (all-ages) window filters out adult_only on its own project
    const aList = (await assetList(senderA, projectAId)) as Array<{ assetId: string }>;
    expect(aList.map((r) => r.assetId)).toEqual(['a-general-asset']);

    // Cross-project reads from Project A or 00000 to Project B are strictly denied
    await expect(assetList(senderA, projectBId)).rejects.toThrow(/cross-project access denied/i);
    await expect(assetList(senderShowcase, projectBId)).rejects.toThrow(
      /cross-project access denied/i,
    );

    // Cross-project writes from Project A to Project B are strictly denied
    await expect(
      assetUpsert(senderA, {
        assetId: 'hijack-a-to-b',
        projectId: projectBId,
        assetType: 'image',
        assetName: 'hijack',
        relativePath: 'assets/images/hijack.png',
      }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(
      assetUpdate(senderA, projectBId, 'b-adult-asset', { assetName: 'pwned' }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(assetDelete(senderA, projectBId, 'b-adult-asset')).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(assetImport(senderA, projectBDir, projectBId)).rejects.toThrow(
      /cross-project access denied/i,
    );

    // 00000 showcase writes targeting Project B are blocked by 00000 readonly gate
    await expect(
      assetUpsert(senderShowcase, {
        assetId: 'hijack-00000-to-b',
        projectId: projectBId,
        assetType: 'image',
        assetName: 'hijack',
        relativePath: 'assets/images/hijack.png',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      assetUpdate(senderShowcase, projectBId, 'b-adult-asset', { assetName: 'pwned' }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(assetDelete(senderShowcase, projectBId, 'b-adult-asset')).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );
    await expect(assetImport(senderShowcase, projectBDir, projectBId)).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );

    // Same-project assetId sharing works cleanly without cross-project collision
    await assetUpsert(senderA, {
      assetId: 'shared-cover',
      projectId: projectAId,
      assetType: 'image',
      assetName: 'A General Cover',
      relativePath: 'assets/images/a-cover.png',
    });
    await assetUpdate(senderA, projectAId, 'shared-cover', { assetName: 'A Updated Cover' });
    await assetDelete(senderA, projectAId, 'shared-cover');

    // Project B rows remain completely intact
    expect(listAssets(projectBId).find((r) => r.assetId === 'shared-cover')?.assetName).toBe(
      'B General Cover',
    );
    expect(listAssets(projectBId).some((r) => r.assetId === 'b-adult-asset')).toBe(true);
  });

  it('Macro P1-2 world:* & task:*: enforces sender watchedDir binding across all 8 world channels and all 4 task channels', async () => {
    registerWorldIpc();
    registerTaskIpc();

    const senderA = makeMainEvent(811);
    const senderB = makeMainEvent(812);
    const senderShowcase = makeMainEvent(813);
    testState.senderProjectById.set(811, projectADir);
    testState.senderProjectById.set(812, projectBDir);
    testState.senderProjectById.set(813, showcaseDir);

    const sampleTableDef = {
      tableId: 'shared_stats',
      name: '属性表',
      category: 'rule_tracker' as const,
      mode: 'multi_row' as const,
      columns: [{ key: 'hp', label: '生命', type: 'number' as const }],
    };
    upsertCustomWorldTable(projectBId, sampleTableDef, [{ rowKey: 'r1', values: { hp: 100 } }]);
    upsertTask({
      taskId: 'task-b-1',
      projectId: projectBId,
      taskType: 'chapter',
      name: 'B Task',
      status: 'queued',
    });

    // All 8 world:* channels reject Project A -> Project B cross-project access
    const worldOverview = testState.ipcHandlers.get('world:overview')!;
    const worldSliceDetail = testState.ipcHandlers.get('world:slice-detail')!;
    const worldSubjectDetail = testState.ipcHandlers.get('world:subject-detail')!;
    const worldTablesList = testState.ipcHandlers.get('world:custom-tables-list')!;
    const worldTableDetail = testState.ipcHandlers.get('world:custom-table-detail')!;
    const worldTableUpsert = testState.ipcHandlers.get('world:custom-table-upsert')!;
    const worldTableMutate = testState.ipcHandlers.get('world:custom-table-mutate')!;
    const worldTableDelete = testState.ipcHandlers.get('world:custom-table-delete')!;

    await expect(worldOverview(senderA, { projectId: projectBId })).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(worldSliceDetail(senderA, { projectId: projectBId, t: 1 })).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(
      worldSubjectDetail(senderA, { projectId: projectBId, subjectId: 'char:1' }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(worldTablesList(senderA, { projectId: projectBId })).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(
      worldTableDetail(senderA, { projectId: projectBId, tableId: 'shared_stats' }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(
      worldTableUpsert(senderA, { projectId: projectBId, schema: sampleTableDef }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(
      worldTableMutate(senderA, {
        projectId: projectBId,
        tableId: 'shared_stats',
        op: { op: 'set', rowKey: 'r1', column: 'hp', value: 1 },
      }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(
      worldTableDelete(senderA, { projectId: projectBId, tableId: 'shared_stats' }),
    ).rejects.toThrow(/cross-project access denied/i);

    // 00000 showcase cannot read or mutate Project B world tables
    await expect(worldTablesList(senderShowcase, { projectId: projectBId })).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(
      worldTableUpsert(senderShowcase, { projectId: projectBId, schema: sampleTableDef }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      worldTableMutate(senderShowcase, {
        projectId: projectBId,
        tableId: 'shared_stats',
        op: { op: 'set', rowKey: 'r1', column: 'hp', value: 1 },
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      worldTableDelete(senderShowcase, { projectId: projectBId, tableId: 'shared_stats' }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    // Same-project world custom table works cleanly (even with matching tableId 'shared_stats')
    await expect(
      worldTableUpsert(senderA, { projectId: projectAId, schema: sampleTableDef }),
    ).resolves.toMatchObject({
      projectId: projectAId,
      tableId: 'shared_stats',
    });
    expect(getCustomWorldTable(projectBId, 'shared_stats')?.rows[0]?.values.hp).toBe(100);
    await expect(
      worldTableDetail(senderB, { projectId: projectBId, tableId: 'shared_stats' }),
    ).resolves.toMatchObject({
      projectId: projectBId,
    });

    // All 4 task:* channels enforce sender binding & prevent cross-project task_id hijack
    const taskList = testState.ipcHandlers.get('task:list')!;
    const taskUpsert = testState.ipcHandlers.get('task:upsert')!;
    const taskUpdateStatus = testState.ipcHandlers.get('task:update-status')!;
    const taskDelete = testState.ipcHandlers.get('task:delete')!;

    await expect(taskList(senderA, projectBId)).rejects.toThrow(/cross-project access denied/i);
    await expect(
      taskUpsert(senderA, {
        taskId: 'task-b-2',
        projectId: projectBId,
        taskType: 'chapter',
        name: 'Hijack B',
        status: 'queued',
      }),
    ).rejects.toThrow(/cross-project access denied/i);
    // Cross-project ON CONFLICT(task_id) hijack attempt using Project A's projectId but Project B's taskId
    await expect(
      taskUpsert(senderA, {
        taskId: 'task-b-1',
        projectId: projectAId,
        taskType: 'chapter',
        name: 'Overwrite B via taskId',
        status: 'failed',
      }),
    ).rejects.toThrow(/cross-project access denied/i);
    await expect(taskUpdateStatus(senderA, 'task-b-1', 'failed', 'pwned')).rejects.toThrow(
      /cross-project access denied/i,
    );
    await expect(taskDelete(senderA, 'task-b-1')).rejects.toThrow(/cross-project access denied/i);

    // 00000 showcase cannot write/update/delete Project B tasks
    await expect(
      taskUpsert(senderShowcase, {
        taskId: 'task-00000-b',
        projectId: projectBId,
        taskType: 'chapter',
        name: 'Showcase hijack',
        status: 'queued',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(taskUpdateStatus(senderShowcase, 'task-b-1', 'failed')).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );
    await expect(taskDelete(senderShowcase, 'task-b-1')).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );

    // Same-project task lifecycle succeeds, and Project B task remains queued
    await taskUpsert(senderA, {
      taskId: 'task-a-1',
      projectId: projectAId,
      taskType: 'chapter',
      name: 'A Task',
      status: 'queued',
    });
    await taskUpdateStatus(senderA, 'task-a-1', 'completed');
    expect(
      (await taskList(senderA, projectAId)) as Array<{ taskId: string; status: string }>,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: 'task-a-1', status: 'completed' }),
      ]),
    );
    await taskDelete(senderA, 'task-a-1');
    expect(listTasks(projectBId).find((t) => t.taskId === 'task-b-1')?.status).toBe('queued');
  });

  it('Macro P2-1 atlas/fileIo.ts: blocks .git/.closure/.orison/00000/system/bad-ext on saveAtlasArchive & saveAtlasPng and allows valid exports', async () => {
    const atlasProject = path.join(rootTmp, 'atlas-proj');
    const assetFile = path.join(atlasProject, 'maps', 'assets', 'base.png');
    fs.mkdirSync(path.dirname(assetFile), { recursive: true });
    fs.writeFileSync(assetFile, PNG_1X1);
    fs.writeFileSync(path.join(atlasProject, 'project.yaml'), 'meta:\n  id: atlas-work\n');
    allowPath(atlasProject);

    const capture: AtlasFileCapture = {
      projectId: '00091',
      workId: 'atlas-work',
      projectPath: atlasProject,
      assertCurrent() {},
    };
    const workspace: AtlasWorkspace = {
      ...createEmptyAtlas(capture.projectId),
      revision: 3,
      domains: {
        plane: {
          domainId: 'plane',
          version: 1,
          title: 'World',
          geometryKind: 'plane',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [],
        },
      },
      maps: {
        map1: {
          mapId: 'map1',
          version: 1,
          title: 'Map',
          domainId: 'plane',
          viewKind: 'region',
          submapLinks: [],
        },
      },
      assets: {
        base: {
          assetId: 'base',
          version: 1,
          relativePath: 'assets/base.png',
          mediaType: 'image/png',
          contentDigest: createHash('sha256').update(PNG_1X1).digest('hex'),
          byteSize: PNG_1X1.length,
          origin: 'author',
        },
      },
    };
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false },
    } as unknown as BrowserWindow;

    const gitDir = path.join(externalDir, '.git');
    const closureDir = path.join(externalDir, '.closure');
    const orisonDir = path.join(externalDir, '.orison');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(closureDir, { recursive: true });
    fs.mkdirSync(orisonDir, { recursive: true });

    const forbiddenArchiveTargets = [
      path.join(gitDir, 'evil.zip'),
      path.join(closureDir, 'state.zip'),
      path.join(orisonDir, 'legacy.zip'),
      path.join(showcaseDir, 'sandbox.zip'),
      path.join(externalDir, 'evil.exe'),
      path.join(externalDir, 'wrong.png'),
      'C:\\Windows\\evil.zip',
    ];
    for (const target of forbiddenArchiveTargets) {
      testState.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target });
      const res = await saveAtlasArchive(
        fakeWindow,
        capture,
        async () => structuredClone(workspace),
        decodePngFixture,
      );
      expect(res.status, `archive should reject ${target}`).toBe('rejected');
      if (!target.startsWith('C:\\Windows')) {
        expect(fs.existsSync(target), `archive must not write ${target}`).toBe(false);
      }
    }

    const forbiddenPngTargets = [
      path.join(gitDir, 'evil.png'),
      path.join(closureDir, 'state.png'),
      path.join(orisonDir, 'legacy.png'),
      path.join(showcaseDir, 'sandbox.png'),
      path.join(externalDir, 'evil.exe'),
      path.join(externalDir, 'wrong.zip'),
      'C:\\Windows\\evil.png',
    ];
    for (const target of forbiddenPngTargets) {
      testState.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target });
      const res = await saveAtlasPng(
        fakeWindow,
        capture,
        async () => structuredClone(workspace),
        { mapId: 'map1', revision: 3, bytes: Buffer.from(PNG_1X1) },
        decodePngFixture,
      );
      expect(res.status, `png should reject ${target}`).toBe('rejected');
      if (!target.startsWith('C:\\Windows')) {
        expect(fs.existsSync(target), `png must not write ${target}`).toBe(false);
      }
    }

    // Valid .zip, .closure-atlas.zip, and .png destinations succeed
    const validZip = path.join(externalDir, 'export.zip');
    testState.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: validZip });
    const zipRes = await saveAtlasArchive(
      fakeWindow,
      capture,
      async () => structuredClone(workspace),
      decodePngFixture,
    );
    expect(zipRes).toMatchObject({ status: 'saved', revision: 3 });
    expect(fs.existsSync(validZip)).toBe(true);

    const validAtlasZip = path.join(externalDir, 'export.closure-atlas.zip');
    testState.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: validAtlasZip });
    const atlasZipRes = await saveAtlasArchive(
      fakeWindow,
      capture,
      async () => structuredClone(workspace),
      decodePngFixture,
    );
    expect(atlasZipRes).toMatchObject({ status: 'saved', revision: 3 });
    expect(fs.existsSync(validAtlasZip)).toBe(true);

    const validPng = path.join(externalDir, 'export.png');
    testState.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: validPng });
    const pngRes = await saveAtlasPng(
      fakeWindow,
      capture,
      async () => structuredClone(workspace),
      { mapId: 'map1', revision: 3, bytes: Buffer.from(PNG_1X1) },
      decodePngFixture,
    );
    expect(pngRes).toMatchObject({ status: 'saved', revision: 3, byteSize: PNG_1X1.length });
    expect(fs.readFileSync(validPng)).toEqual(PNG_1X1);

    revokePath(atlasProject);
  });
});
