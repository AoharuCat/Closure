import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  readAtlasDocument,
  serializeAtlasDocument,
  validateAtlasWorkspace,
  type AtlasWorkspace,
  type CommandPolicy,
} from '@closure/shared-contracts/atlas';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (_e: unknown, ...args: unknown[]) => Promise<unknown>>(),
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.home,
    setPath: vi.fn(),
    getName: () => 'closure-test',
    setName: vi.fn(),
    isPackaged: false,
    getVersion: () => '0.5.0',
    requestSingleInstanceLock: () => false,
    whenReady: () => new Promise<never>(() => {}),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
    exit: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (_e: unknown, ...args: unknown[]) => Promise<unknown>) => {
        fixture.ipcHandlers.set(channel, (e: unknown, ...args: unknown[]) => {
          const ev =
            e && typeof e === 'object' && Object.keys(e as object).length === 0
              ? (() => {
                  const mainFrame = { isDestroyed: () => false };
                  return {
                    sender: { id: 1, mainFrame, isDestroyed: () => false },
                    senderFrame: mainFrame,
                  };
                })()
              : e;
          return handler(ev, ...args);
        });
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      fixture.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn((channel: string, payload: unknown) => {
            fixture.sentEvents.push({ channel, payload });
          }),
        },
      },
    ]),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: vi.fn(),
  },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { trashItem: vi.fn(async () => undefined), openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({ default: {} }));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    SHELL_EFFECT_EVIDENCE_ADAPTER: 'shell-effect-evidence-v1',
    classifyTool: () => 'read' as const,
    currentChainNodeScope: () => undefined,
    currentNativeChapterOperation: () => undefined,
    sanitizePersonaQuirksFromText: (text: string) => ({
      text,
      strippedCount: 0,
      matchedLabels: [],
    }),
    disposeAllSessionTranscriptSinks: vi.fn(),
    setBundledSkillsRoots: vi.fn(),
    setPromptsBaseDir: vi.fn(),
  };
});

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  ensureOrisonGitIgnore,
  snapshotToLocalHistory,
  snapshotTreeToLocalHistory,
} from '../main/fs/localHistory';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { reconcileProjectSources } from '../main/fs/sourceObserver';
import {
  readAtlasSyncConflictInbox,
  recordAtlasSyncConflict,
} from '../main/atlas/syncConflictInbox';
import { STUDIO_STATE_RELATIVE, type StudioState } from '../main/imageStudio/store';
import {
  assertAtlasSessionRevisionCurrent,
  assertAtlasWriteGateOpen,
  createGitBranchSwitchCoordinator,
  createGitRestoreCoordinator,
  getAtlasSessionRevisionEpoch,
  getLastAtlasGitTransitionSummary,
  isAtlasWritesSuspendedForGitTransition,
  reconcileAtlasAfterGitTransition,
  registerAtlasRestoreGateListener,
  type GitBranchSwitchResult,
} from '../main/ipc/gitRestoreCoordinator';
import {
  createNode,
  executeGitBranchSwitchDirect,
  initRepo,
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../main/ipc/gitIpc';
import { registerAtlasWorkspaceIpc } from '../main/atlas/registration';
import { sealAtlasForGitTransition } from '../main/ipc/gitRestoreCoordinator';
import * as projectIpc from '../main/ipc/projectIpc';
import * as dialogueHostRegistry from '../main/runtime/piDurable/dialogueHostRegistry';
import { createNativeRestoreWriteOwner } from '../main/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  clearAtlasSafetyAnchorMarkers,
  createAtlasSafetyAnchorCheckpoint,
  getLatestAtlasSafetyAnchorMarker,
} from '../main/ipc/milestoneCheckpointService';
import { allowPath } from '../main/core/pathGuard';
import {
  executeChapterRollback,
  executeSafeDelete,
  previewDeleteImpact,
  restoreTrashEntry,
} from '../main/ipc/safeDeleteCoordinator';
import type { NativeRestoreWriteOwner } from '../main/runtime/piDurable/nativeRestoreAuthorWrite';
import { rmBestEffort } from './rmBestEffort';

const ALLOW_POLICY: CommandPolicy = { check: () => [] };

function createRegisteredNovelProject(rootDir: string, folderName: string) {
  const projectDir = path.join(rootDir, folderName);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);

  const doc = createEmptyProjectDocument(folderName, 'novel');
  const reg = ensureProject({
    name: folderName,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  doc.meta.project_id = reg.projectId;
  doc.narrative_domain = { version: 1, cardNodes: [], issues: [] } as any;
  saveProject(projectDir, doc);
  return { projectDir, projectId: reg.projectId, workId: doc.meta.id, doc };
}

function writeAtlas(projectDir: string, ws: AtlasWorkspace): string {
  const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
  mkdirSync(path.dirname(atlasPath), { recursive: true });
  const raw = serializeAtlasDocument(ws);
  writeFileSync(atlasPath, raw, 'utf8');
  return raw;
}

function readAtlasOrFail(projectDir: string, projectId: string): AtlasWorkspace {
  const raw = readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8');
  const parsed = readAtlasDocument(raw, projectId);
  expect(parsed.status).toBe('ok');
  if (parsed.status !== 'ok') throw new Error(`atlas invalid: ${parsed.status}`);
  return parsed.workspace;
}

function sealNoopResources(owner: NativeRestoreWriteOwner): void {
  for (const kind of [
    'agent',
    'native',
    'materials',
    'backup',
    'transcripts',
    'watchers',
  ] as const) {
    owner.attach(kind, {
      assertSealed() {},
      async drain() {},
      release() {},
    });
  }
}

describe('Wave 8B Batch 8B.2 — SafeDelete Atlas 全级联 + Git/IF 平行分支同步 + localHistory & 检查点双保护', () => {
  let rootTempDir = '';
  const origResourcesDesc = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

  beforeEach(() => {
    closeDb();
    resetSqliteVecState();
    clearAtlasSafetyAnchorMarkers();
    fixture.ipcHandlers.clear();
    fixture.sentEvents = [];
    const nativeTmp = fs.realpathSync.native(tmpdir());
    rootTempDir = fs.realpathSync.native(mkdtempSync(path.join(nativeTmp, 'closure-w8b-safedel-')));
    fixture.home = path.join(rootTempDir, 'home');
    const resourcesDir = path.join(rootTempDir, 'resources');
    mkdirSync(fixture.home, { recursive: true });
    mkdirSync(path.join(resourcesDir, 'craft-kb'), { recursive: true });
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesDir });
    allowPath(rootTempDir);
    getDb();
  });

  afterEach(() => {
    setRestoreSourceReconciler(undefined);
    setRestoreProjectRunChecker(null);
    if (origResourcesDesc) {
      Object.defineProperty(process, 'resourcesPath', origResourcesDesc);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
    closeDb();
    if (rootTempDir) {
      rmBestEffort(rootTempDir);
    }
  });

  afterAll(() => {
    closeDb();
  });

  it('1. 删地点卡全级联清理 outline_v2/spatial_trajectory/atlas locationId+closure:atlas-target bindings/冲突池，并支持回收站一键还原', async () => {
    const { projectDir, projectId, workId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-loc-cascade',
    );
    const doc = loadProject(projectDir)! as Record<string, any>;
    doc.asset_cards = [
      { id: 'loc-iron-pass', type: 'location', name: '铁壁关', status: 'active' },
      { id: 'loc-capital', type: 'location', name: '京城', status: 'active' },
    ];
    doc.outline_v2 = {
      phases: [
        {
          id: 'vol-1',
          title: '第一卷 边塞风云',
          map_location_refs: ['loc-iron-pass', 'loc-capital'],
          spatial_anchor: {
            primaryDomainId: 'domain-main',
            primaryRegionObjectId: 'loc-iron-pass',
          },
          story_units: [
            {
              id: 'unit-1',
              title: '铁壁关驰援',
              spatial_trajectory: {
                originObjectId: 'loc-iron-pass',
                waypointObjectIds: ['loc-iron-pass', 'loc-capital'],
                destinationObjectId: 'loc-capital',
              },
            },
          ],
        },
      ],
      story_units: [
        {
          id: 'unit-root',
          title: '根级前哨',
          spatial_trajectory: { destinationObjectId: 'location:loc-iron-pass' },
        },
      ],
    };
    saveProject(projectDir, doc as any);

    const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '九州舆图');
    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        { operationId: 'op-seed-loc', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-pass',
            value: {
              objectId: 'obj-pass',
              version: 0,
              kind: 'settlement',
              title: '铁壁关城楼',
              locationId: 'loc-iron-pass',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-loc-canonical',
            value: {
              bindingId: 'bind-loc-canonical',
              version: 0,
              objectId: 'obj-pass',
              targetKind: 'location',
              target: {
                authority: 'closure:atlas-target',
                id: 'location:loc-iron-pass',
                payload: {
                  kind: 'location',
                  id: 'loc-iron-pass',
                  source: {
                    work: { namespace: 'project', workId, registryId: projectId },
                    domain: 'creative-field',
                    sourceId: 'asset_cards',
                  },
                },
              },
              relationKind: 'represents',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-scene-keep',
            value: {
              bindingId: 'bind-scene-keep',
              version: 0,
              objectId: 'obj-pass',
              targetKind: 'scene',
              target: {
                authority: 'closure:atlas-target',
                id: 'scene:loc-iron-pass',
                payload: { kind: 'scene', id: 'loc-iron-pass' },
              },
              relationKind: 'occurs_in',
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');
    const originalAtlasRaw = writeAtlas(projectDir, seeded.workspace);

    // Seed an open AtlasSyncConflictInbox item referencing this location card
    await recordAtlasSyncConflict(projectDir, {
      projectId,
      reason: 'author-lock',
      summary: '铁壁关写后冲突待审',
      source: { locationId: 'loc-iron-pass', locationObjectId: 'obj-pass' },
      targetIds: ['obj-pass'],
    });
    expect(readAtlasSyncConflictInbox(projectDir, { status: 'open' }).openCount).toBe(1);

    const preview = await previewDeleteImpact({
      projectPath: projectDir,
      target: { kind: 'setting_card', id: 'loc-iron-pass' },
    });
    expect(
      preview.autoCleanableRefs.some((r) => r.path === 'outline_v2.phases.vol-1.map_location_refs'),
    ).toBe(true);
    expect(
      preview.autoCleanableRefs.some(
        (r) => r.path === 'outline_v2.phases.vol-1.story_units.unit-1.spatial_trajectory',
      ),
    ).toBe(true);
    expect(preview.atlasCascadePlan?.removedIds).toContainEqual({
      collection: 'bindings',
      id: 'bind-loc-canonical',
    });
    expect(preview.atlasCascadePlan?.updatedIds).toContainEqual({
      collection: 'objects',
      id: 'obj-pass',
    });

    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'setting_card', id: 'loc-iron-pass' },
      operationId: 'del_loc_pass',
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.applied).toBe(true);

    const afterDoc = loadProject(projectDir)! as Record<string, any>;
    expect(afterDoc.outline_v2.phases[0].map_location_refs).toEqual(['loc-capital']);
    expect(afterDoc.outline_v2.phases[0].spatial_anchor.primaryRegionObjectId).toBeUndefined();
    expect(afterDoc.outline_v2.phases[0].story_units[0].spatial_trajectory).toEqual({
      waypointObjectIds: ['loc-capital'],
      destinationObjectId: 'loc-capital',
    });
    expect(afterDoc.outline_v2.story_units[0].spatial_trajectory).toBeUndefined();

    const afterAtlas = readAtlasOrFail(projectDir, projectId);
    expect(validateAtlasWorkspace(afterAtlas)).toEqual([]);
    expect(afterAtlas.objects['obj-pass']?.locationId).toBeUndefined();
    expect(afterAtlas.bindings['bind-loc-canonical']).toBeUndefined();
    expect(afterAtlas.bindings['bind-scene-keep']).toBeDefined();
    expect(readAtlasSyncConflictInbox(projectDir, { status: 'open' }).openCount).toBe(0);

    // LocalHistory ring captured pre-delete maps/atlas.json automatically
    const historyDir = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'history',
      'maps',
      'atlas.json',
    );
    expect(existsSync(historyDir)).toBe(true);
    expect(readdirSync(historyDir).length).toBeGreaterThanOrEqual(1);

    // One-click Trash restore brings back project.yaml, maps/atlas.json, and open conflict item!
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(restored.restoredFiles).toContain('maps/atlas.json');
    expect(readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8')).toBe(
      originalAtlasRaw,
    );
    expect(readAtlasSyncConflictInbox(projectDir, { status: 'open' }).openCount).toBe(1);
    expect(
      (loadProject(projectDir)! as Record<string, any>).outline_v2.phases[0].map_location_refs,
    ).toEqual(['loc-iron-pass', 'loc-capital']);
  });

  it('2. 删分卷(volume)与小故事单元(story_unit)级联清理挂载的 plan/candidate 图谱元素且不误伤 adopted 元素', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-phase-unit-cascade',
    );
    const doc = loadProject(projectDir)! as Record<string, any>;
    doc.outline_v2 = {
      phases: [
        {
          id: 'vol-1',
          title: '第一卷',
          story_units: [
            { id: 'unit-1', title: '遗迹探险' },
            { id: 'unit-2', title: '后续单元', supplies_prerequisite_for: ['unit-1'] },
          ],
        },
        { id: 'vol-2', title: '第二卷' },
      ],
    };
    saveProject(projectDir, doc as any);

    const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '九州舆图');
    const adoptedRes = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        { operationId: 'op-adopted', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-adopted-city',
            value: {
              objectId: 'obj-adopted-city',
              version: 0,
              kind: 'settlement',
              title: '正式主城',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
        ],
        'design_revision',
      ),
    );
    const planRes = applyAtlasCommand(
      adoptedRes.workspace,
      makeAtlasCommand(
        adoptedRes.workspace,
        { operationId: 'op-plan-vol', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-plan-ruin',
            value: {
              objectId: 'obj-plan-ruin',
              version: 0,
              kind: 'landmark',
              title: '规划古遗迹',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [{ authority: 'closure:phase', id: 'phase:vol-1' }],
              adoption: 'plan',
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-plan-path',
            value: {
              connectionId: 'conn-plan-path',
              version: 0,
              from: { objectId: 'obj-adopted-city' },
              destination: { kind: 'object', objectId: 'obj-plan-ruin' },
              direction: 'bidirectional',
              passageKind: 'path',
              sourceRefs: [{ authority: 'closure:phase', id: 'vol-1' }],
              adoption: 'plan',
            },
          },
        ],
        'plan',
      ),
      ALLOW_POLICY,
    );
    const candRes = applyAtlasCommand(
      planRes.workspace,
      makeAtlasCommand(
        planRes.workspace,
        { operationId: 'op-cand-unit', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-cand-camp',
            value: {
              objectId: 'obj-cand-camp',
              version: 0,
              kind: 'landmark',
              title: '单元候选前哨',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [{ authority: 'closure:story-unit', id: 'story_unit:unit-1' }],
              adoption: 'candidate',
            },
          },
        ],
        'candidate',
      ),
      ALLOW_POLICY,
    );
    expect(candRes.receipt.status).toBe('applied');
    writeAtlas(projectDir, candRes.workspace);

    // Delete story_unit unit-1 first
    const unitDel = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'story_unit', id: 'unit-1' },
      operationId: 'del_unit_1',
    });
    expect(unitDel.ok).toBe(true);
    expect(unitDel.applied).toBe(true);
    const wsAfterUnit = readAtlasOrFail(projectDir, projectId);
    expect(validateAtlasWorkspace(wsAfterUnit)).toEqual([]);
    expect(wsAfterUnit.objects['obj-cand-camp']).toBeUndefined();
    expect(wsAfterUnit.objects['obj-plan-ruin']).toBeDefined();
    expect(wsAfterUnit.objects['obj-adopted-city']).toBeDefined();

    // Now delete volume vol-1 -> sweeps obj-plan-ruin + conn-plan-path, preserves obj-adopted-city
    const volDel = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'volume', id: 'vol-1' },
      operationId: 'del_vol_1',
    });
    expect(volDel.ok).toBe(true);
    expect(volDel.applied).toBe(true);
    const wsAfterVol = readAtlasOrFail(projectDir, projectId);
    expect(validateAtlasWorkspace(wsAfterVol)).toEqual([]);
    expect(wsAfterVol.objects['obj-plan-ruin']).toBeUndefined();
    expect(wsAfterVol.connections['conn-plan-path']).toBeUndefined();
    expect(wsAfterVol.objects['obj-adopted-city']).toBeDefined();
  });

  it('3. 末章回滚与删集纲经 undoAtlasCommand 做精确选择性历史逆操作（不误伤他章或手绘修改），并写入 TrashManifest 支持一键还原', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-ch-selective-undo',
    );
    const doc = loadProject(projectDir)! as Record<string, any>;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一章 启程', status: 'drafted' },
      { id: 'ep_02', index: 1, title: '第二章 铁壁攻防', status: 'drafted' },
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章 启程',
          sort_order: 0,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_02',
          title: '第二章 铁壁攻防',
          sort_order: 1,
          status: 'final',
          word_count: 120,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 's2', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 120 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc as any);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n正文', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n城墙轰塌', 'utf8');
    await initRepo(projectDir);

    let ws = buildBootstrapAtlasWorkspace(projectId, 'author-1', '战区地图');
    // Seed 2 adopted objects
    ws = applyAtlasCommand(
      ws,
      makeAtlasCommand(
        ws,
        { operationId: 'op-seed-objs', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-wall',
            value: {
              objectId: 'obj-wall',
              version: 0,
              kind: 'building',
              title: '铁壁城墙',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              properties: { state: 'intact' },
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-shrine',
            value: {
              objectId: 'obj-shrine',
              version: 0,
              kind: 'landmark',
              title: '山神庙',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              properties: { state: 'quiet' },
            },
          },
        ],
        'design_revision',
      ),
    ).workspace;

    // 1) ep_01 story_change on obj-shrine (MUST survive ch_02 rollback!)
    ws = applyAtlasCommand(
      ws,
      {
        operationId: 'op-sc-ep1',
        projectId,
        baseRevision: ws.revision,
        actor: { id: 'ai-sync', kind: 'ai' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: { authority: 'closure:world-patch', id: 'wp-1', payload: { episodeId: 'ep_01' } },
        qualificationRef: { authority: 'closure:time', id: 't-1' },
        storyPatches: [
          {
            collection: 'objects',
            id: 'obj-shrine',
            version: ws.objects['obj-shrine']!.version,
            fields: {},
            properties: { state: { before: 'quiet', after: 'blessed' } },
          },
        ],
      },
      ALLOW_POLICY,
    ).workspace;

    // 2) ep_02 story_change patch on obj-wall (MUST be selectively undone!)
    ws = applyAtlasCommand(
      ws,
      {
        operationId: 'op-sc-ep2-patch',
        projectId,
        baseRevision: ws.revision,
        actor: { id: 'ai-sync', kind: 'ai' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        eventRef: { authority: 'closure:world-patch', id: 'wp-2', payload: { episodeId: 'ep_02' } },
        qualificationRef: { authority: 'closure:time', id: 't-2' },
        storyPatches: [
          {
            collection: 'objects',
            id: 'obj-wall',
            version: ws.objects['obj-wall']!.version,
            fields: {},
            properties: { state: { before: 'intact', after: 'breached' } },
          },
        ],
      },
      ALLOW_POLICY,
    ).workspace;

    // 3) ep_02 story_change delta creating obj-crater (MUST be selectively removed by undoAtlasCommand!)
    ws = applyAtlasCommand(
      ws,
      {
        ...makeAtlasCommand(
          ws,
          { operationId: 'op-sc-ep2-crater', projectId, actor: { id: 'ai-sync', kind: 'ai' } },
          [
            {
              op: 'put',
              collection: 'objects',
              id: 'obj-crater',
              value: {
                objectId: 'obj-crater',
                version: 0,
                kind: 'landmark',
                title: '炮击弹坑',
                domainId: 'domain-main',
                frameId: 'frame-main',
                sourceRefs: [],
                adoption: 'story_change',
              },
            },
          ],
          'story_change',
        ),
        eventRef: { authority: 'closure:world-patch', id: 'wp-3', payload: { episodeId: 'ep_02' } },
        qualificationRef: { authority: 'closure:time', id: 't-3' },
      },
      ALLOW_POLICY,
    ).workspace;

    // 4) ep_02 story_change delta creating obj-hand, THEN modified by author hand-drawn design_revision
    ws = applyAtlasCommand(
      ws,
      {
        ...makeAtlasCommand(
          ws,
          { operationId: 'op-sc-ep2-hand', projectId, actor: { id: 'ai-sync', kind: 'ai' } },
          [
            {
              op: 'put',
              collection: 'objects',
              id: 'obj-hand',
              value: {
                objectId: 'obj-hand',
                version: 0,
                kind: 'landmark',
                title: '临时营火',
                domainId: 'domain-main',
                frameId: 'frame-main',
                sourceRefs: [],
                adoption: 'story_change',
              },
            },
          ],
          'story_change',
        ),
        eventRef: { authority: 'closure:world-patch', id: 'wp-4', payload: { episodeId: 'ep_02' } },
        qualificationRef: { authority: 'closure:time', id: 't-4' },
      },
      ALLOW_POLICY,
    ).workspace;

    ws = applyAtlasCommand(
      ws,
      makeAtlasCommand(
        ws,
        {
          operationId: 'op-author-hand-edit',
          projectId,
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-hand',
            value: {
              ...ws.objects['obj-hand']!,
              title: '作者手绘精修营地',
              adoption: 'adopted',
            },
          },
        ],
        'design_revision',
      ),
    ).workspace;

    const preRollbackAtlasRaw = writeAtlas(projectDir, ws);

    const rbRes = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
      operationId: 'rb_ch02_atlas',
    });
    expect(rbRes.ok).toBe(true);
    expect(rbRes.rolledBack).toBe(true);
    expect(rbRes.atlasRollbackSummary?.undoneOperationIds).toEqual(
      expect.arrayContaining(['op-sc-ep2-patch', 'op-sc-ep2-crater']),
    );
    // Author hand-edited entity MUST NOT be clobbered!
    expect(rbRes.atlasRollbackSummary?.skippedConflictOperationIds).toContain('op-sc-ep2-hand');

    const afterRbAtlas = readAtlasOrFail(projectDir, projectId);
    expect(validateAtlasWorkspace(afterRbAtlas)).toEqual([]);
    // op-sc-ep2-crater was undone -> obj-crater removed
    expect(afterRbAtlas.objects['obj-crater']).toBeUndefined();
    // op-sc-ep2-patch was undone -> undo entry recorded in history
    expect(afterRbAtlas.history.some((h) => h.undoOf === 'op-sc-ep2-patch')).toBe(true);
    // ep_01 story_change was NOT undone!
    expect(afterRbAtlas.history.some((h) => h.undoOf === 'op-sc-ep1')).toBe(false);
    // Author hand-drawn object survived intact!
    expect(afterRbAtlas.objects['obj-hand']?.title).toBe('作者手绘精修营地');

    // One-click Trash restore brings back exact pre-rollback maps/atlas.json + notifies UI
    fixture.sentEvents = [];
    const restoreRes = await restoreTrashEntry({ projectPath: projectDir, opId: rbRes.opId });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restoredFiles).toContain('maps/atlas.json');
    expect(readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8')).toBe(
      preRollbackAtlasRaw,
    );
    expect(
      fixture.sentEvents.some((ev) => {
        const payload = ev.payload as { type?: string; path?: string; paths?: string[] };
        return (
          ev.channel === 'tool:event' &&
          payload?.type === 'file:changed' &&
          payload?.path === 'maps/atlas.json' &&
          payload?.paths?.includes('maps/atlas.json')
        );
      }),
    ).toBe(true);

    // Deleting episode ep_01 via executeSafeDelete also selectively undoes op-sc-ep1!
    const epDel = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'episode', id: 'ep_01' },
      operationId: 'del_ep01_atlas',
    });
    expect(epDel.ok).toBe(true);
    const afterEpDelAtlas = readAtlasOrFail(projectDir, projectId);
    expect(afterEpDelAtlas.history.some((h) => h.undoOf === 'op-sc-ep1')).toBe(true);
    expect(afterEpDelAtlas.history.some((h) => h.undoOf === 'op-sc-ep2-patch')).toBe(false);
  });

  it('4. 删视觉资产清理 maps/assets/ 物理文件、底图 baseImageRef、地标 visualAssetId 及 Studio 绑定，并支持回收站还原', async () => {
    const { projectDir, projectId, workId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-visual-asset',
    );
    const mapAssetRel = 'maps/assets/fileasset-base01.png';
    const mapAssetAbs = path.join(projectDir, mapAssetRel);
    mkdirSync(path.dirname(mapAssetAbs), { recursive: true });
    const fakePng = Buffer.from('89504e470d0a1a0a-fake-atlas-map-png', 'utf8');
    writeFileSync(mapAssetAbs, fakePng);

    let ws = buildBootstrapAtlasWorkspace(projectId, 'author-1', '底图测试');
    ws = applyAtlasCommand(
      ws,
      makeAtlasCommand(
        ws,
        { operationId: 'op-seed-vis', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'assets',
            id: 'fileasset-base01',
            value: {
              assetId: 'fileasset-base01',
              version: 0,
              relativePath: 'assets/fileasset-base01.png',
              mediaType: 'image/png',
              contentDigest: createHash('sha256').update(fakePng).digest('hex'),
              byteSize: fakePng.byteLength,
              origin: 'image-studio',
            },
          },
          {
            op: 'put',
            collection: 'maps',
            id: 'map-main',
            value: {
              ...ws.maps['map-main']!,
              baseImageRef: 'fileasset-base01',
              baseImagePlacement: {
                schemaVersion: 1,
                frameId: 'frame-main',
                origin: { x: 0, y: 0 },
                xAxis: { x: 512, y: 0 },
                yAxis: { x: 0, y: 512 },
              },
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-spire',
            value: {
              objectId: 'obj-spire',
              version: 0,
              kind: 'landmark',
              title: '星辰尖塔',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              properties: { visualAssetId: 'fileasset-base01', mood: 'azure' },
            },
          },
        ],
        'design_revision',
      ),
    ).workspace;
    writeAtlas(projectDir, ws);

    const studioState: StudioState = {
      format: 1,
      novelId: workId,
      registryId: projectId,
      revision: 1,
      workbench: { version: 2, tabs: [], activeTabId: '' },
      versions: [],
      media: [
        {
          assetId: 'fileasset-base01',
          version: 1,
          novelId: workId,
          registryId: projectId,
          relativePath: mapAssetRel,
          sha256: createHash('sha256').update(fakePng).digest('hex'),
          mimeType: 'image/png',
          width: 512,
          height: 512,
          provenance: {
            kind: 'import',
            sourceName: 'map.png',
            receivedAt: new Date().toISOString(),
            upstreamVersionId: null,
          },
          stage: 'bound',
          error: null,
        },
      ],
      uses: [
        {
          target: { kind: 'atlas-base-image', subjectId: 'map-main', slot: 'base' },
          assetId: 'fileasset-base01',
          revision: 1,
        },
        {
          target: { kind: 'atlas-landmark-visual', subjectId: 'obj-spire', slot: 'concept' },
          assetId: 'fileasset-base01',
          revision: 1,
        },
      ],
    };
    mkdirSync(path.join(projectDir, path.dirname(STUDIO_STATE_RELATIVE)), { recursive: true });
    writeFileSync(
      path.join(projectDir, STUDIO_STATE_RELATIVE),
      JSON.stringify(studioState),
      'utf8',
    );

    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'visual_asset', id: 'fileasset-base01' },
      operationId: 'del_vis_01',
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.applied).toBe(true);
    expect(existsSync(mapAssetAbs)).toBe(false);

    const afterWs = readAtlasOrFail(projectDir, projectId);
    expect(validateAtlasWorkspace(afterWs)).toEqual([]);
    expect(afterWs.assets['fileasset-base01']).toBeUndefined();
    expect(afterWs.maps['map-main']?.baseImageRef).toBeUndefined();
    expect(afterWs.maps['map-main']?.baseImagePlacement).toBeUndefined();
    expect(afterWs.objects['obj-spire']?.properties).toEqual({ mood: 'azure' });

    const afterStudio = JSON.parse(
      readFileSync(path.join(projectDir, STUDIO_STATE_RELATIVE), 'utf8'),
    ) as StudioState;
    expect(afterStudio.uses).toEqual([]);

    // Trash restore recovers both maps/assets/fileasset-base01.png and maps/atlas.json!
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(existsSync(mapAssetAbs)).toBe(true);
    expect(readFileSync(mapAssetAbs).equals(fakePng)).toBe(true);
    const restoredWs = readAtlasOrFail(projectDir, projectId);
    expect(restoredWs.maps['map-main']?.baseImageRef).toBe('fileasset-base01');
    expect(restoredWs.objects['obj-spire']?.properties?.visualAssetId).toBe('fileasset-base01');
  });

  it('5. Git 回退与 IF 平行分支切换挂起 Atlas 写入、失效会话修订，执行非破坏性悬空诊断并刷新冲突池与广播 UI', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-git-atlas-sync',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)! as Record<string, any>;
    doc.episode_outlines = [{ id: 'ep_01', index: 0, title: '第一章', status: 'drafted' }];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 50,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 50 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc as any);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '# 第一章\n主线铁壁关尚存',
      'utf8',
    );

    const mainWs = buildBootstrapAtlasWorkspace(projectId, 'author-1', '主线版图');
    writeAtlas(projectDir, mainWs);
    await initRepo(projectDir);
    const mainBranch = (await git.currentBranch({ fs, dir: projectDir })) || 'main';
    const baseCommitOid = (await git.log({ fs, dir: projectDir, depth: 1 }))[0]!.oid;

    const gateEvents: string[] = [];
    let observedSuspendedInsideSeal = false;
    const unregGate = registerAtlasRestoreGateListener({
      onSeal: (_owner, reason) => gateEvents.push(`seal:${reason}`),
      onInvalidate: (_p, epoch, reason) => gateEvents.push(`invalidate:${reason}:${epoch}`),
      onRelease: () => gateEvents.push('release'),
    });

    try {
      const executeRestore = createGitRestoreCoordinator({
        sealResources: (owner) => {
          observedSuspendedInsideSeal = isAtlasWritesSuspendedForGitTransition(projectDir);
          expect(() => assertAtlasWriteGateOpen(projectDir)).toThrow(
            'atlas-writes-suspended-for-git-transition',
          );
          sealNoopResources(owner);
        },
      });
      const executeBranchSwitch = createGitBranchSwitchCoordinator({
        sealResources: (owner) => {
          observedSuspendedInsideSeal = isAtlasWritesSuspendedForGitTransition(projectDir);
          expect(() => assertAtlasWriteGateOpen(projectDir)).toThrow(
            'atlas-writes-suspended-for-git-transition',
          );
          sealNoopResources(owner);
        },
      });
      setRestoreProjectRunChecker(() => false);
      setRestoreSourceReconciler(async (p) => {
        const out = reconcileProjectSources(p, { channel: 'git-restore' });
        if ('error' in out)
          return {
            state: 'failed',
            errorCode: 'reconcile-failed',
            totalFailures: 1,
            failures: [out.error],
          };
        return { state: 'completed' };
      });
      registerGitIpc(
        (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
        executeRestore,
        executeBranchSwitch,
      );

      const epochBeforeSwitch = getAtlasSessionRevisionEpoch(projectDir);
      const switchHandler = fixture.ipcHandlers.get('git:branch-switch')!;
      const toIf = (await switchHandler(
        {},
        {
          projectPath: projectDir,
          branchName: 'siege',
          createIfMissing: true,
          ensureIfPrefix: true,
        },
      )) as GitBranchSwitchResult;
      expect(toIf.ok).toBe(true);
      expect(observedSuspendedInsideSeal).toBe(true);
      expect(isAtlasWritesSuspendedForGitTransition(projectDir)).toBe(false);
      expect(() => assertAtlasSessionRevisionCurrent(projectDir, epochBeforeSwitch)).toThrow(
        'atlas-session-revision-invalidated',
      );

      // On IF branch, add a stale conflict inbox item + mutate atlas with ep_if_02
      await recordAtlasSyncConflict(projectDir, {
        projectId,
        reason: 'spatial-conflict',
        summary: 'IF支线遗留同步冲突',
        source: { episodeId: 'ep_if_02' },
      });
      expect(readAtlasSyncConflictInbox(projectDir, { status: 'open' }).openCount).toBe(1);

      const ifWs = applyAtlasCommand(
        mainWs,
        makeAtlasCommand(
          mainWs,
          { operationId: 'op-if-ruins', projectId, actor: { id: 'author-1', kind: 'author' } },
          [
            {
              op: 'put',
              collection: 'objects',
              id: 'obj-if-ruins',
              value: {
                objectId: 'obj-if-ruins',
                version: 0,
                kind: 'landmark',
                title: 'IF支线焦土铁壁关',
                domainId: 'domain-main',
                frameId: 'frame-main',
                sourceRefs: [],
                adoption: 'adopted',
              },
            },
          ],
          'design_revision',
        ),
      ).workspace;
      writeAtlas(projectDir, ifWs);

      // Switch back to main -> atlas returns to mainWs, stale conflict inbox cleared, UI notified
      fixture.sentEvents = [];
      const backMain = (await switchHandler(
        {},
        {
          projectPath: projectDir,
          branchName: mainBranch,
          createIfMissing: false,
        },
      )) as GitBranchSwitchResult;
      expect(backMain.ok).toBe(true);
      expect(readAtlasOrFail(projectDir, projectId).objects['obj-if-ruins']).toBeUndefined();
      expect(readAtlasSyncConflictInbox(projectDir, { status: 'all' }).totalCount).toBe(0);
      expect(getLastAtlasGitTransitionSummary(projectDir)?.clearedStaleSyncConflicts).toBe(1);
      expect(
        fixture.sentEvents.some((ev) => {
          const payload = ev.payload as { type?: string; path?: string; paths?: string[] };
          return (
            ev.channel === 'tool:event' &&
            payload?.type === 'file:changed' &&
            payload?.path === 'maps/atlas.json' &&
            payload?.paths?.includes('maps/atlas.json')
          );
        }),
      ).toBe(true);

      // Non-destructive dangling story_change check: inject an atlas with active story_change pointing to ghost episode
      const withAdopted = applyAtlasCommand(
        mainWs,
        makeAtlasCommand(
          mainWs,
          { operationId: 'op-hand-base', projectId, actor: { id: 'author-1', kind: 'author' } },
          [
            {
              op: 'put',
              collection: 'objects',
              id: 'obj-fort',
              value: {
                objectId: 'obj-fort',
                version: 0,
                kind: 'building',
                title: '手绘要塞',
                domainId: 'domain-main',
                frameId: 'frame-main',
                sourceRefs: [],
                adoption: 'adopted',
                properties: { state: 'intact' },
              },
            },
          ],
          'design_revision',
        ),
      ).workspace;
      const withDangling = applyAtlasCommand(
        withAdopted,
        {
          operationId: 'op-sc-ghost',
          projectId,
          baseRevision: withAdopted.revision,
          actor: { id: 'ai-sync', kind: 'ai' },
          intent: 'story_change',
          preconditions: [],
          deltas: [],
          eventRef: {
            authority: 'closure:world-patch',
            id: 'wp-ghost',
            payload: { episodeId: 'ep_ghost_branch' },
          },
          qualificationRef: { authority: 'closure:time', id: 't-ghost' },
          storyPatches: [
            {
              collection: 'objects',
              id: 'obj-fort',
              version: withAdopted.objects['obj-fort']!.version,
              fields: {},
              properties: { state: { before: 'intact', after: 'ruins' } },
            },
          ],
        },
        ALLOW_POLICY,
      ).workspace;
      const danglingRaw = writeAtlas(projectDir, withDangling);

      const recSummary = await reconcileAtlasAfterGitTransition(projectDir, projectId);
      expect(recSummary.present).toBe(true);
      expect(recSummary.valid).toBe(true);
      expect(recSummary.danglingStoryChanges).toHaveLength(1);
      expect(recSummary.danglingStoryChanges[0]).toMatchObject({
        operationId: 'op-sc-ghost',
        episodeId: 'ep_ghost_branch',
        code: 'atlas-story-change-dangling-episode',
        suggestedAction: 'undo_story_change',
      });
      // Hand-drawn map file MUST NOT be silently mutated!
      expect(readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8')).toBe(danglingRaw);

      // Corrupt maps/atlas.json check: non-destructive diagnostic, file preserved
      const corruptRaw = '{not-valid-json';
      writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), corruptRaw, 'utf8');
      const corruptSummary = await reconcileAtlasAfterGitTransition(projectDir, projectId);
      expect(corruptSummary.present).toBe(true);
      expect(corruptSummary.valid).toBe(false);
      expect(corruptSummary.validationDiagnostics.length).toBeGreaterThan(0);
      expect(readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8')).toBe(corruptRaw);

      // Git restore coordinator also seals/invalidates/releases Atlas gate cleanly!
      writeAtlas(projectDir, ifWs);
      await createNode(projectDir, 'feat: advance atlas before restore');
      reconcileProjectSources(projectDir);
      const epochBeforeRestore = getAtlasSessionRevisionEpoch(projectDir);
      const restoreHandler = fixture.ipcHandlers.get('git:restore-version')!;
      const restoreRes = (await restoreHandler(
        {},
        {
          projectPath: projectDir,
          targetOid: baseCommitOid,
          actionId: 'w8b-restore-atlas-1',
        },
      )) as { state: string };
      expect(restoreRes.state).toBe('restored');
      expect(isAtlasWritesSuspendedForGitTransition(projectDir)).toBe(false);
      expect(() => assertAtlasSessionRevisionCurrent(projectDir, epochBeforeRestore)).toThrow(
        'atlas-session-revision-invalidated',
      );
      expect(gateEvents).toContain('seal:git-restore');
      expect(gateEvents.some((e) => e.startsWith('invalidate:git-restore:'))).toBe(true);
    } finally {
      unregGate();
    }
  });

  it('6. localHistory 放行 maps/atlas.json 受限环形快照，milestoneCheckpointService 保留可重入 Atlas 安全锚点标记', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-history-anchor',
    );
    ensureOrisonGitIgnore(projectDir);
    await initRepo(projectDir);

    const ws = buildBootstrapAtlasWorkspace(projectId, 'author-1', '保护测试图');
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    const initialRaw = writeAtlas(projectDir, ws);

    // Non-atlas arbitrary JSON is NOT snapshotted
    const otherJson = path.join(projectDir, 'misc', 'temp.json');
    mkdirSync(path.dirname(otherJson), { recursive: true });
    writeFileSync(otherJson, '{"ignore":true}', 'utf8');
    snapshotToLocalHistory(projectDir, otherJson);
    expect(
      existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'history', 'misc', 'temp.json')),
    ).toBe(false);

    // Bounded size cap rejects oversized maps/atlas.json when exceeding maxBytes
    snapshotToLocalHistory(projectDir, atlasPath, undefined, { maxBytes: 16 });
    const atlasHistDir = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'history',
      'maps',
      'atlas.json',
    );
    expect(existsSync(atlasHistDir)).toBe(false);

    // Normal overwrite / delete snapshot captures maps/atlas.json into .closure/history/maps/atlas.json/
    snapshotToLocalHistory(projectDir, atlasPath, '{"shrunk":1}');
    expect(existsSync(atlasHistDir)).toBe(true);
    expect(readdirSync(atlasHistDir)).toHaveLength(1);
    expect(readFileSync(path.join(atlasHistDir, readdirSync(atlasHistDir)[0]!), 'utf8')).toBe(
      initialRaw,
    );

    // Dangerous >20% shrink bypasses throttle window and records a second snapshot
    snapshotToLocalHistory(projectDir, atlasPath, '{}');
    expect(readdirSync(atlasHistDir)).toHaveLength(2);

    // Ring buffer caps at 20 snapshots across rapid force snapshots
    for (let i = 0; i < 24; i += 1) {
      snapshotToLocalHistory(projectDir, atlasPath, undefined, { force: true });
    }
    expect(readdirSync(atlasHistDir)).toHaveLength(20);

    // Tree snapshot also includes maps/atlas.json
    const treeProj = createRegisteredNovelProject(rootTempDir, 'w8b-tree-hist');
    writeAtlas(treeProj.projectDir, ws);
    snapshotTreeToLocalHistory(treeProj.projectDir, path.join(treeProj.projectDir, 'maps'));
    expect(
      existsSync(
        path.join(treeProj.projectDir, WORKSPACE_DIRECTORY_NAME, 'history', 'maps', 'atlas.json'),
      ),
    ).toBe(true);

    // MilestoneCheckpointService: reentrant Atlas safety-anchor marker (inside withProjectLock too!)
    const cp1 = await withProjectLock(projectDir, async () =>
      createAtlasSafetyAnchorCheckpoint({
        projectPath: projectDir,
        anchorKey: 'atlas-reflow:ep_01:op-1',
        atlasRevision: ws.revision,
        episodeId: 'ep_01',
        chapterId: 'ch_01',
      }),
    );
    expect(cp1.committed).toBe(true);
    expect(cp1.message).toContain('[安全锚点·地图]');
    expect(cp1.atlasAnchorMarker).toMatchObject({
      anchorKey: 'atlas-reflow:ep_01:op-1',
      atlasRevision: ws.revision,
      committed: true,
      reentrantHit: false,
    });
    expect(getLatestAtlasSafetyAnchorMarker(projectDir)?.headOid).toBe(cp1.oid);

    // Reentrant / idempotent repeat call on clean worktree reuses marker without duplicate commit
    const cp2 = await createAtlasSafetyAnchorCheckpoint({
      projectPath: projectDir,
      anchorKey: 'atlas-reflow:ep_01:op-1',
      atlasRevision: ws.revision,
      episodeId: 'ep_01',
      chapterId: 'ch_01',
    });
    expect(cp2.committed).toBe(false);
    expect(cp2.skipped).toBe(true);
    expect(cp2.headOid).toBe(cp1.oid);
    expect(cp2.atlasAnchorMarker?.reentrantHit).toBe(true);
  });

  it('7. Major-6: 章节回滚 Pass 2 绝不误删带历史 sourceChapterId/sourceEpisodeId 的未锁定 adopted 地标，仅清理 candidate', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-major6-adopted-guard',
    );
    const doc = loadProject(projectDir)! as Record<string, any>;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一章', status: 'drafted' },
      { id: 'ep_02', index: 1, title: '第二章', status: 'drafted' },
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 80,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 80 },
          ],
        },
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 90,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 's2', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 90 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc as any);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章', 'utf8');
    await initRepo(projectDir);

    let ws = buildBootstrapAtlasWorkspace(projectId, 'author-1', 'adopted保护图');
    const adoptedApply = applyAtlasCommand(
      ws,
      makeAtlasCommand(
        ws,
        { operationId: 'op-seed-adopted', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-adopted-legacy',
            value: {
              objectId: 'obj-adopted-legacy',
              version: 0,
              kind: 'landmark',
              title: '已晋升采纳地标',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
        ],
        'design_revision',
      ),
      ALLOW_POLICY,
    );
    expect(adoptedApply.receipt.status).toBe('applied');
    ws = adoptedApply.workspace;
    const candApply = applyAtlasCommand(
      ws,
      makeAtlasCommand(
        ws,
        { operationId: 'op-seed-cand', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-cand-legacy',
            value: {
              objectId: 'obj-cand-legacy',
              version: 0,
              kind: 'landmark',
              title: '待清理候选地标',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'candidate',
            },
          },
        ],
        'candidate',
      ),
      ALLOW_POLICY,
    );
    expect(candApply.receipt.status).toBe('applied');
    ws = candApply.workspace;

    // Attach legacy sourceChapterId / sourceEpisodeId fields directly onto on-disk JSON (un-locked!)
    const rawWs = JSON.parse(serializeAtlasDocument(ws)) as Record<string, any>;
    rawWs.objects['obj-adopted-legacy'].sourceChapterId = 'ch_02';
    rawWs.objects['obj-adopted-legacy'].sourceEpisodeId = 'ep_02';
    rawWs.objects['obj-cand-legacy'].sourceChapterId = 'ch_02';
    rawWs.objects['obj-cand-legacy'].sourceEpisodeId = 'ep_02';
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      JSON.stringify(rawWs, null, 2),
      'utf8',
    );

    const rbRes = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
      operationId: 'rb_major6_guard',
    });
    expect(rbRes.ok).toBe(true);
    expect(rbRes.rolledBack).toBe(true);
    expect(rbRes.atlasRollbackSummary?.removedCandidateObjectIds).toEqual(['obj-cand-legacy']);

    const afterAtlas = readAtlasOrFail(projectDir, projectId);
    expect(afterAtlas.objects['obj-adopted-legacy']).toBeDefined();
    expect(afterAtlas.objects['obj-adopted-legacy']?.title).toBe('已晋升采纳地标');
    expect(afterAtlas.objects['obj-cand-legacy']).toBeUndefined();
  });

  it('8. Major-7: executeGitBranchSwitchDirect 完整接线 sealAtlasForGitTransition/reconcileAtlasAfterGitTransition（含异常释放），且 registerAtlasWorkspaceIpc 注册并注销恢复门监听', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'w8b-major7-direct-switch',
    );
    ensureOrisonGitIgnore(projectDir);
    const mainWs = buildBootstrapAtlasWorkspace(projectId, 'author-1', '直切主线图');
    writeAtlas(projectDir, mainWs);
    await initRepo(projectDir);
    setRestoreProjectRunChecker(() => false);

    const events: string[] = [];
    let suspendedDuringSwitch = false;
    const unreg = registerAtlasRestoreGateListener({
      onSeal: (_owner, reason) => {
        suspendedDuringSwitch = isAtlasWritesSuspendedForGitTransition(projectDir);
        events.push(`seal:${reason}`);
      },
      onInvalidate: (_p, epoch, reason) => events.push(`invalidate:${reason}:${epoch}`),
      onRelease: () => events.push('release'),
    });

    try {
      await recordAtlasSyncConflict(projectDir, {
        projectId,
        reason: 'spatial-conflict',
        summary: '直切前遗留冲突',
        source: { episodeId: 'ep_stale' },
      });
      expect(readAtlasSyncConflictInbox(projectDir, { status: 'open' }).openCount).toBe(1);

      const epochBefore = getAtlasSessionRevisionEpoch(projectDir);
      const res = await executeGitBranchSwitchDirect({
        projectPath: projectDir,
        branchName: 'direct-alt',
        createIfMissing: true,
        ensureIfPrefix: true,
      });
      expect(res.ok).toBe(true);
      expect(suspendedDuringSwitch).toBe(true);
      expect(isAtlasWritesSuspendedForGitTransition(projectDir)).toBe(false);
      expect(getAtlasSessionRevisionEpoch(projectDir)).toBeGreaterThan(epochBefore);
      expect(readAtlasSyncConflictInbox(projectDir, { status: 'all' }).totalCount).toBe(0);
      expect(events).toContain('seal:git-branch-switch');
      expect(events.some((e) => e.startsWith('invalidate:git-branch-switch:'))).toBe(true);
      expect(events).toContain('release');

      // Error path (invalid fromOid) MUST still release Atlas write gate cleanly!
      const badRes = await executeGitBranchSwitchDirect({
        projectPath: projectDir,
        branchName: 'bad-branch',
        createIfMissing: true,
        fromOid: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      });
      expect(badRes.ok).toBe(false);
      expect(isAtlasWritesSuspendedForGitTransition(projectDir)).toBe(false);
    } finally {
      unreg();
    }

    // registerAtlasWorkspaceIpc registers restore gate listener, actively disposes open slots onSeal/onInvalidate,
    // enforces assertAtlasWriteGateOpen + assertAtlasSessionRevisionCurrent, and unregisters cleanly on dispose()!
    const url = 'file:///major7-atlas-test/index.html';
    const frame = { url };
    const sender = Object.assign(new EventEmitter(), {
      id: 24201,
      mainFrame: frame,
      isDestroyed: () => false,
      getURL: () => url,
      send: vi.fn(),
    });
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: sender,
    } as unknown as import('electron').BrowserWindow;
    const fakeEvent = {
      sender,
      senderFrame: frame,
    } as unknown as import('electron').IpcMainInvokeEvent;

    const watchDirSpy = vi
      .spyOn(projectIpc, 'getSenderWatchedProjectDir')
      .mockReturnValue(projectDir);
    const watchAssocSpy = vi
      .spyOn(projectIpc, 'getSenderWatchedProjectAssociation')
      .mockReturnValue({
        sender,
        projectDir,
      } as unknown as ReturnType<typeof projectIpc.getSenderWatchedProjectAssociation>);

    const installedDisposeSpies: Array<ReturnType<typeof vi.fn>> = [];
    const capturedAuthorityAsserts: Array<() => void> = [];
    const hostSpy = vi.spyOn(dialogueHostRegistry, 'ensureDialogueHost').mockImplementation(
      async () =>
        ({
          installAtlas: async (input: {
            projectId: string;
            capture: { projectPath: string; assertCurrent: () => void };
          }) => {
            const disposeSpy = vi.fn();
            installedDisposeSpies.push(disposeSpy);
            capturedAuthorityAsserts.push(input.capture.assertCurrent);
            return {
              projectId: input.projectId,
              projectPath: input.capture.projectPath,
              actorId: 'author-1',
              dispose: disposeSpy,
              refreshOwner: vi.fn(),
              openAuthoredRead: async () => ({
                workspace: mainWs,
                source: { kind: 'test' },
                assertCurrent: async () => {
                  input.capture.assertCurrent();
                },
              }),
            };
          },
          readAtlasSourceUpdatePublication: async () => null,
        }) as unknown as Awaited<ReturnType<typeof dialogueHostRegistry.ensureDialogueHost>>,
    );

    const disposeWorkspace = registerAtlasWorkspaceIpc({
      getMainWindow: () => fakeWindow,
      rendererDocumentUrl: url,
    });
    try {
      const openHandler = fixture.ipcHandlers.get('atlas:open')!;
      const readHandler = fixture.ipcHandlers.get('atlas:read')!;
      const firstOpen = (await openHandler(fakeEvent, {
        projectPath: projectDir,
        requestId: randomUUID(),
      })) as { session: { sessionId: string } };
      expect(firstOpen.session.sessionId).toBeTruthy();
      expect(installedDisposeSpies).toHaveLength(1);
      expect(installedDisposeSpies[0]).not.toHaveBeenCalled();

      const owner = createNativeRestoreWriteOwner(
        { projectPath: projectDir, targetOid: '0'.repeat(40), actionId: 'test-reg-listener' },
        { projectPath: projectDir, assertCurrent() {} },
        { namespace: 'project', workId: 'w-reg', registryId: '00001' },
      );
      const gate = sealAtlasForGitTransition(owner, 'git-restore');
      try {
        // onSeal proactively disposed the active slot!
        expect(installedDisposeSpies[0]).toHaveBeenCalledTimes(1);
        // Captured assertAuthorityCurrent throws write-gate error while sealed
        expect(() => capturedAuthorityAsserts[0]!()).toThrow(
          'atlas-writes-suspended-for-git-transition',
        );
        // Opening a new slot while sealed is rejected
        await expect(
          openHandler(fakeEvent, { projectPath: projectDir, requestId: randomUUID() }),
        ).rejects.toThrow('atlas-writes-suspended-for-git-transition');
        gate.invalidateSessionRevision();
      } finally {
        gate.release();
      }

      // After release, old captured assertAuthorityCurrent STILL fails on bumped epoch!
      expect(() => capturedAuthorityAsserts[0]!()).toThrow('atlas-session-revision-invalidated');
      // Old sessionId is rejected cleanly instead of hitting a stale host
      await expect(
        readHandler(fakeEvent, {
          projectPath: projectDir,
          requestId: randomUUID(),
          sessionId: firstOpen.session.sessionId,
        }),
      ).rejects.toThrow('atlas:session-unavailable');

      // Reopening after release succeeds with a fresh sessionId at the new epoch!
      const secondOpen = (await openHandler(fakeEvent, {
        projectPath: projectDir,
        requestId: randomUUID(),
      })) as { session: { sessionId: string } };
      expect(secondOpen.session.sessionId).not.toBe(firstOpen.session.sessionId);
    } finally {
      disposeWorkspace();
      hostSpy.mockRestore();
      watchDirSpy.mockRestore();
      watchAssocSpy.mockRestore();
    }
  });
});
