import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyAtlas, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  watchedBySender: new Map<number, string>(),
  senders: new Map<number, Record<string, unknown>>(),
  associations: new Map<number, { projectDir: string; sender: Record<string, unknown> }>(),
  userDataDir: '',
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userDataDir || os.tmpdir(),
    isPackaged: false,
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  nativeImage: {
    createFromBuffer: (buf: Buffer) => {
      // Parse real JPEG SOF0/SOF2 dimensions so qualifyAtlasImage matches declared header.
      let width = 1,
        height = 1;
      for (let i = 2; i + 9 < buf.length; ) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker === 0xc0 || marker === 0xc2) {
          height = buf.readUInt16BE(i + 5);
          width = buf.readUInt16BE(i + 7);
          break;
        }
        i += 2 + len;
      }
      return { isEmpty: () => false, getSize: () => ({ width, height }) };
    },
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      state.handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      state.handlers.delete(channel);
    }),
    on: vi.fn(),
  },
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: (senderId: number) => state.watchedBySender.get(senderId),
  getSenderWatchedProjectAssociation: (senderId: number) => {
    const dir = state.watchedBySender.get(senderId);
    if (!dir) return undefined;
    const sender = state.senders.get(senderId) ?? { id: senderId };
    const existing = state.associations.get(senderId);
    if (existing && existing.projectDir === dir && existing.sender === sender) return existing;
    const next = { projectDir: dir, sender };
    state.associations.set(senderId, next);
    return next;
  },
}));

vi.mock('../main/fs/sourceObserver', () => ({
  sourceLifecycleReadPort: {
    readCurrentSource: vi.fn(async () => undefined),
  },
  resolveProjectWorkIdentity: (projectPath: string) => ({
    ok: true as const,
    identity: {
      namespace: 'project' as const,
      workId: path.basename(projectPath).includes('rice-shower')
        ? 'work-showcase-rice-shower'
        : 'work-normal-00001',
      registryId: path.basename(projectPath).includes('rice-shower') ? '00000' : '00001',
    },
  }),
}));

import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { registerWorkbenchIpc } from '../main/ipc/workbenchIpc';
import { registerMcpEntryIpc } from '../main/ipc/mcpEntryIpc';
import { registerAuthorProfileIpc } from '../main/ipc/authorProfileIpc';
import { registerEnhancedGenerationRuntimeIpc } from '../main/ipc/enhancedGenerationRuntimeIpc';
import { registerResearchAuthorIpc } from '../main/ipc/researchAuthorIpc';
import { createDeconIpcHandlers } from '../main/ipc/deconIpc';
import { closeShowcaseSandbox, prepareShowcaseSandbox } from '../main/ipc/showcaseSandboxIpc';
import { registerAtlasWorkspaceIpc } from '../main/atlas/registration';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
  nativeDialoguePorts,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';

const TEST_ROOT = path.join(os.tmpdir(), `closure-r23-sandbox-host-${process.pid}`);
const RENDERER_DOC_URL = 'app://closure/index.html';

function makeMainFrameEvent(senderId: number) {
  let cached = state.senders.get(senderId);
  if (!cached) {
    const mainFrame = { url: RENDERER_DOC_URL, isDestroyed: () => false };
    cached = {
      id: senderId,
      mainFrame,
      isDestroyed: () => false,
      getURL: () => RENDERER_DOC_URL,
      once: vi.fn(),
      off: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    state.senders.set(senderId, cached);
  }
  return { sender: cached, senderFrame: cached.mainFrame };
}

function assertNoPiDurableFiles(projectDir: string): void {
  const runtimeDir = path.join(projectDir, '.closure', 'runtime');
  expect(existsSync(path.join(runtimeDir, 'pi-durable.sqlite'))).toBe(false);
  expect(existsSync(path.join(runtimeDir, 'pi-durable.sqlite-wal'))).toBe(false);
  expect(existsSync(path.join(runtimeDir, 'pi-durable.sqlite-shm'))).toBe(false);
  expect(existsSync(runtimeDir)).toBe(false);
}

const SHOWCASE_TEMPLATE_DIR = path.resolve(__dirname, '../resources/showcase-project');

function seedMinimalProject(dir: string, id: string, title: string): void {
  mkdirSync(path.join(dir, 'maps', 'assets'), { recursive: true });
  if (id === '00000' && existsSync(path.join(SHOWCASE_TEMPLATE_DIR, 'project.yaml'))) {
    copyFileSync(path.join(SHOWCASE_TEMPLATE_DIR, 'project.yaml'), path.join(dir, 'project.yaml'));
    copyFileSync(
      path.join(SHOWCASE_TEMPLATE_DIR, 'maps', 'atlas.json'),
      path.join(dir, 'maps', 'atlas.json'),
    );
    const bundledMapImg = path.join(SHOWCASE_TEMPLATE_DIR, 'maps', 'assets', 'campus-map.jpg');
    if (existsSync(bundledMapImg)) {
      copyFileSync(bundledMapImg, path.join(dir, 'maps', 'assets', 'campus-map.jpg'));
    }
    return;
  }
  const workId = id === '00000' ? 'work-showcase-rice-shower' : `work-normal-${id}`;
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'meta:',
      `  id: "${workId}"`,
      `  name: "${title}"`,
      '  type: novel',
      `  project_id: "${id}"`,
      '  version: 1',
      '  created_at: "2026-11-21T00:00:00.000Z"',
      '  updated_at: "2026-11-21T00:00:00.000Z"',
      'novel:',
      '  chapters: []',
      'storyboard: {}',
      '',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(
    path.join(dir, 'maps', 'atlas.json'),
    serializeAtlasDocument(createEmptyAtlas(id)),
    'utf-8',
  );
}

describe('Round 23 Macro P1-2: 00000 showcase sandbox dialogueHost zero disk write', () => {
  let sandboxDir = '';
  let normalDir = '';
  const senderIdSandbox = 2301;
  const senderIdNormal = 2302;
  let disposeAtlasIpc: (() => void) | undefined;

  beforeEach(() => {
    state.handlers.clear();
    state.watchedBySender.clear();
    state.senders.clear();
    state.associations.clear();
    rmBestEffort(TEST_ROOT);
    state.userDataDir = path.join(TEST_ROOT, 'userdata');
    mkdirSync(state.userDataDir, { recursive: true });

    sandboxDir = path.join(TEST_ROOT, SHOWCASE_SANDBOX_SUBDIR);
    normalDir = path.join(TEST_ROOT, 'normal-novel-00001');
    seedMinimalProject(sandboxDir, '00000', '魔法少女米浴');
    seedMinimalProject(normalDir, '00001', '普通作品测试');

    allowPath(sandboxDir);
    allowPath(normalDir);
    state.watchedBySender.set(senderIdSandbox, sandboxDir);
    state.watchedBySender.set(senderIdNormal, normalDir);
    registerShowcaseSenderProjectResolver((sid) => state.watchedBySender.get(sid));

    registerWorkbenchIpc({
      runtime: () => ({
        refreshWorkbenchAuthority: vi.fn(async () => undefined as never),
        resolveQuestion: vi.fn((_s, _q, answer) => answer),
      }),
    });
    registerMcpEntryIpc();
    registerAuthorProfileIpc();
    registerEnhancedGenerationRuntimeIpc({
      captureProject: (_event, projectPath) => ({
        projectPath,
        assertCurrent: () => undefined,
      }),
      ports: () => nativeDialoguePorts,
    });
    registerResearchAuthorIpc();
    const sandboxEvent = makeMainFrameEvent(senderIdSandbox);
    const mockWin = {
      isDestroyed: () => false,
      webContents: sandboxEvent.sender,
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as import('electron').BrowserWindow;
    disposeAtlasIpc = registerAtlasWorkspaceIpc({
      getMainWindow: () => mockWin,
      rendererDocumentUrl: RENDERER_DOC_URL,
    });
  });

  afterEach(async () => {
    disposeAtlasIpc?.();
    disposeAtlasIpc = undefined;
    await closeDialogueHostsForProject(sandboxDir);
    await closeDialogueHostsForProject(normalDir);
    revokePath(sandboxDir);
    revokePath(normalDir);
    registerShowcaseSenderProjectResolver(null);
    rmBestEffort(TEST_ROOT);
  });

  async function invoke(channel: string, senderId: number, ...args: unknown[]) {
    const handler = state.handlers.get(channel);
    if (!handler) throw new Error(`missing IPC handler: ${channel}`);
    return handler(makeMainFrameEvent(senderId), ...args);
  }

  it('00000 沙盒下全部只读 IPC 返回干净空态不崩，且零创建 pi-durable.sqlite(+WAL/SHM)', async () => {
    // 2. workbench:* read channels
    expect(
      await invoke('workbench:read', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
      }),
    ).toBeUndefined();
    expect(
      await invoke('workbench:read-target', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
      }),
    ).toBeUndefined();
    expect(
      await invoke('workbench:read-task-view', senderIdSandbox, {
        projectPath: sandboxDir,
        parentSessionId: 'parent-1',
        sessionId: 'sess-1',
      }),
    ).toEqual({ status: 'unavailable', reason: SHOWCASE_SANDBOX_READONLY_ERROR });
    expect(
      await invoke('workbench:read-child-round-action', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        actionId: 'action-1',
      }),
    ).toEqual({
      actionId: 'action-1',
      requestId: 'workbench-child-round:action-1',
      state: 'unknown',
      children: [],
    });
    expect(
      await invoke('workbench:read-discussion', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        ref: { conversationId: '1', entryId: '1' },
      }),
    ).toBe('');
    expect(
      await invoke('workbench:read-checkpoint-history', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        ref: {
          projectPath: sandboxDir,
          parentSessionId: 'parent-1',
          runId: 'run-1',
          revision: 1,
          snapshotHash: 'a'.repeat(64),
        },
      }),
    ).toBe('');
    expect(
      await invoke('workbench:read-draft', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        ref: { sessionId: 'sess-1', draftId: 'draft-1', version: 1 },
      }),
    ).toBeUndefined();
    expect(
      await invoke('workbench:discover-drafts', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        query: '',
      }),
    ).toEqual({ drafts: [] });
    expect(
      await invoke('workbench:browse-drafts', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        query: '',
      }),
    ).toEqual({ drafts: [] });
    expect(
      await invoke('workbench:list-messages', senderIdSandbox, {
        projectPath: sandboxDir,
        sessionId: 'sess-1',
      }),
    ).toEqual({ messages: [] });

    // 3. mcp:* read channels
    expect(await invoke('mcp:servers', senderIdSandbox, sandboxDir)).toEqual([]);

    // 4. enhanced-generation:* read channels
    const opRef = { projectPath: sandboxDir, sessionId: 'sess-1', originalRequestId: 'req-1' };
    const goalRef = { operation: opRef, goalKey: 'host-issued-chapter-key' };
    expect(
      await invoke('enhanced-generation:list-goals', senderIdSandbox, { operation: opRef }),
    ).toEqual({
      status: 'available',
      goals: [],
    });
    expect(
      await invoke('enhanced-generation:read-goal', senderIdSandbox, { ref: goalRef }),
    ).toEqual({
      status: 'unavailable',
      reason: 'goal-unavailable',
    });
    expect(
      await invoke('enhanced-generation:read-content-ratings', senderIdSandbox, { ref: goalRef }),
    ).toEqual({
      status: 'available',
      ref: goalRef,
      sources: [],
      candidateSummaries: [],
    });

    // 5. research-author read channels
    expect(
      await invoke('research-author:session-pending', senderIdSandbox, sandboxDir, 'sess-1'),
    ).toEqual({
      status: 'accepted',
      candidates: [],
      historicalQualification: 'pre-adapter-outcomes-unrecorded',
    });
    expect(
      await invoke('research-author:detail', senderIdSandbox, sandboxDir, 'prop-1'),
    ).toBeUndefined();
    expect(
      await invoke(
        'research-author:latest-producer-proposals',
        senderIdSandbox,
        sandboxDir,
        'act-1',
      ),
    ).toEqual([]);

    // 6. author-profile:apply (allow-global-in-sandbox in registry, must not open sandbox pi-durable.sqlite)
    expect(
      await invoke('author-profile:apply', senderIdSandbox, {
        projectPath: sandboxDir,
        proposalId: 'prop-1',
        proposalVersion: 1,
        manifestHash: 'a'.repeat(64),
        actionKey: 'act-key-1',
      }),
    ).toEqual({ ok: false, reason: SHOWCASE_SANDBOX_READONLY_ERROR });

    // 7. nativeDialoguePorts: readNativeSessionHistory & readNativeDiscussionPlan (R1 P1 #1)
    expect(
      await nativeDialoguePorts.readNativeSessionHistory!({
        projectPath: sandboxDir,
        sessionId: 'sess-1',
      }),
    ).toEqual({ status: 'error', error: 'native-session-missing' });
    await expect(
      nativeDialoguePorts.readNativeDiscussionPlan!({
        projectPath: sandboxDir,
        sessionId: 'sess-1',
        id: 'plan-1',
      }),
    ).rejects.toThrow('workbench-discussion-owner-unavailable');

    // Critical invariant: ZERO files or runtime directory created in 00000 sandbox
    assertNoPiDurableFiles(sandboxDir);
  });

  it('00000 沙盒世界地图 atlas:open / atlas:read / atlas:location-card-source 纯读可用，写通道拒写，且零建 pi-durable.sqlite', async () => {
    const opened = (await invoke('atlas:open', senderIdSandbox, {
      projectPath: sandboxDir,
      requestId: 'req-atlas-open-1',
    })) as {
      session: { sessionId: string; projectId: string; projectPath: string };
      workspace: {
        projectId: string;
        revision: number;
        maps: Record<string, { baseImageRef?: string }>;
      };
      sourceRevision: string;
    };
    expect(opened.session.projectId).toBe('00000');
    expect(opened.session.projectPath).toBe(sandboxDir);
    expect(opened.workspace.projectId).toBe('00000');
    expect(opened.sourceRevision).toMatch(/^[a-f0-9]{64}$/);

    const reread = (await invoke('atlas:read', senderIdSandbox, {
      projectPath: sandboxDir,
      requestId: 'req-atlas-read-1',
      sessionId: opened.session.sessionId,
    })) as { workspace: { projectId: string } };
    expect(reread.workspace.projectId).toBe('00000');

    const mapWithImg = Object.entries(opened.workspace.maps).find(
      ([, m]) => typeof m.baseImageRef === 'string',
    );
    if (mapWithImg && existsSync(path.join(sandboxDir, 'maps', 'assets', 'campus-map.jpg'))) {
      const img = (await invoke('atlas:read-managed-image', senderIdSandbox, {
        projectPath: sandboxDir,
        requestId: 'req-atlas-img-1',
        sessionId: opened.session.sessionId,
        mapId: mapWithImg[0],
        assetId: mapWithImg[1].baseImageRef!,
        revision: opened.workspace.revision,
      })) as { assetId: string; bytes: Uint8Array };
      expect(img.assetId).toBe(mapWithImg[1].baseImageRef);
      expect(img.bytes.byteLength).toBeGreaterThan(0);
    }

    const cardSource = (await invoke('atlas:location-card-source', senderIdSandbox, {
      projectPath: sandboxDir,
      requestId: 'req-atlas-card-src-1',
    })) as {
      workId: string;
      workspace: { projectId: string };
      document: { meta?: { project_id?: string } };
    };
    expect(cardSource.workId).toBe('work-showcase-rice-shower');
    expect(cardSource.workspace.projectId).toBe('00000');
    expect(cardSource.document.meta?.project_id).toBe('00000');

    await expect(
      invoke('atlas:execute', senderIdSandbox, {
        projectPath: sandboxDir,
        requestId: 'req-atlas-exec-1',
        sessionId: opened.session.sessionId,
        request: { kind: 'edit', command: { operationId: 'op-1' } },
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    await invoke('atlas:close', senderIdSandbox, {
      projectPath: sandboxDir,
      requestId: 'req-atlas-close-1',
      sessionId: opened.session.sessionId,
    });

    assertNoPiDurableFiles(sandboxDir);
  });

  it('00000 沙盒 decon:get / decon:list / decon:list-plot-ruler-sources 纯读鲜活且零报错、零建 pi-durable.sqlite', async () => {
    const opened = await prepareShowcaseSandbox({ userDataDir: state.userDataDir });
    const prevWatched = state.watchedBySender.get(senderIdSandbox);
    state.watchedBySender.set(senderIdSandbox, opened.path);
    try {
      const event = makeMainFrameEvent(senderIdSandbox) as unknown as Electron.IpcMainInvokeEvent;
      const deconHandlers = createDeconIpcHandlers({ event });
      const list = await deconHandlers.listDecon(
        { projectPath: opened.path, projectId: '00000' },
        event,
      );
      expect(list.map((j) => j.jobId)).toContain('decon-1d6321f9fbf3');

      const detail = await deconHandlers.getDecon(
        { jobId: 'decon-1d6321f9fbf3', projectPath: opened.path, projectId: '00000' },
        event,
      );
      expect(detail).not.toBeNull();
      expect(detail!.fresh).toBe(true);
      expect(detail!.job.error).toBeNull();
      expect(detail!.job.cost.calls).toBe(0);
      expect(detail!.canon.length).toBeGreaterThanOrEqual(6);
      expect(detail!.entities.length).toBeGreaterThanOrEqual(5);
      expect(detail!.reportCounts?.book_reading).toBe(1);
      expect(detail!.reportCounts?.style_report).toBe(1);

      const rulerSources = await deconHandlers.listPlotRulerSourcesDecon(
        { projectPath: opened.path, projectId: '00000', readyOnly: true },
        event,
      );
      expect(rulerSources.ok).toBe(true);
      expect(
        rulerSources.sources.some(
          (s) => s.jobId === 'decon-1d6321f9fbf3' && s.fresh && s.hasP3Metrics,
        ),
      ).toBe(true);

      assertNoPiDurableFiles(opened.path);
    } finally {
      if (prevWatched) state.watchedBySender.set(senderIdSandbox, prevWatched);
      await closeShowcaseSandbox({ userDataDir: state.userDataDir });
    }
  });

  it('纵深硬闸：直接调用 ensureDialogueHost 与 openClosureDialogueHost(hostKernel) 均拦截 00000 沙盒且零落盘', async () => {
    await expect(ensureDialogueHost(sandboxDir)).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    assertNoPiDurableFiles(sandboxDir);

    const directHost = await openClosureDialogueHost({
      projectPath: sandboxDir,
      authorApplication: true,
    });
    try {
      await expect(directHost.ensureAuthorApplicationLane()).rejects.toThrow(
        SHOWCASE_SANDBOX_READONLY_ERROR,
      );
      await expect(
        directHost.ports.readNativeWorkbench!({ projectPath: sandboxDir, sessionId: 's1' }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    } finally {
      await directHost.close();
    }
    assertNoPiDurableFiles(sandboxDir);
  });

  it('普通非沙盒项目正常初始化 dialogueHost 与只读 IPC，零回归', async () => {
    const host = await ensureDialogueHost(normalDir);
    expect(host).toBeDefined();

    const servers = await invoke('mcp:servers', senderIdNormal, normalDir);
    expect(servers).toEqual([]);

    const wb = await invoke('workbench:read', senderIdNormal, {
      projectPath: normalDir,
      sessionId: 'sess-normal',
    });
    expect(wb).toBeUndefined();

    const goals = await nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath: normalDir,
      sessionId: '*',
    });
    expect(goals).toEqual({ status: 'available', goals: [] });

    expect(existsSync(path.join(normalDir, '.closure', 'runtime', 'pi-durable.sqlite'))).toBe(true);
  });
});
