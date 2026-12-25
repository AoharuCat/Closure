/**
 * Batch 2C Wave 7 comprehensive tests:
 *  - M3 Atlas: bootstrap_workspace (0-to-1 init), syncReview & agentActions story_change
 *    mutations (update_object_state / update_connection_condition / destroy_or_seal),
 *    and Location Card <-> Atlas auto-binding helper (bindingTargets / locationLifecycle).
 *  - M4/M5 Cards & Graph: cardSchemaAndGraphHandlers (card-schema.yaml YAML IO, adultOnly
 *    gating, card_schema_read/update, relationship_graph_update, setting:* IPC),
 *    assetCardsHandlers (custom details schema validation & lockPolicy core_identity),
 *    assetCardRepresentation + assetCardsIndexer (customCategory & non-secret details FTS),
 *    narrativeReadQualification + closureHandlers (resolveCardAtChapter chapter/ordinal
 *    stage evolution & author_only/future leakage prevention).
 *  - M7 PreWriteReadinessValve: closure:check-prewrite-readiness & closure:run-chapter-chain
 *    gating BEFORE empty .md creation for ai_draft launches while preserving manual authoring.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'wave7-atlas-cards-valve-home-'));
});
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => TEST_HOME,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    safeStorage: { isEncryptionAvailable: () => false },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: {
      handle: vi.fn(
        (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, handler);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        ipcHandlers.delete(channel);
      }),
    },
    dialog: {},
    shell: {},
  };
});

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called in wave7 unit tests');
  },
}));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  WORKSPACE_DIRECTORY_NAME,
  buildNativeReadContext,
  projectDocumentSchema,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  readAtlasDocument,
  serializeAtlasDocument,
  type AtlasWorkspace,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  atlasAgentOrBootstrapParamsSchema,
  atlasAgentParamsSchema,
  bootstrapAtlasWorkspace,
  buildAtlasCommandFromAgentParams,
} from '../main/atlas/agentActions';
import {
  handleAtlasAgentOperation,
  handleAtlasBootstrapOperation,
} from '../main/atlas/agentOperation';
import { suggestAtlasLocationBindings } from '../main/atlas/bindingTargets';
import {
  inspectAtlasLocationReferences,
  planLocationAtlasAutoSync,
  projectAtlasLocationMap,
  readOrBootstrapLocationAtlasWorkspace,
} from '../main/atlas/locationLifecycle';
import { projectAtlasStory } from '../main/atlas/storyProjection';
import {
  atlasSyncAdditionDiagnostics,
  buildAtlasSyncStoryChangeCommand,
} from '../main/atlas/syncReview';
import { closeDb, getDb } from '../main/db';
import { buildAssetCardCustomIndexText } from '../main/db/assetCardRepresentation';
import { ASSET_CARD_SOURCE_KIND, reindexAssetCards } from '../main/db/assetCardsIndexer';
import {
  NarrativeReadScope,
  resolveAssetCardForReadContext,
} from '../main/db/narrativeReadQualification';
import { ensureProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { registerClosureChainIpc } from '../main/ipc/closureChainIpc';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';
import {
  cardSchemaReadHandler,
  cardSchemaUpdateHandler,
  isProjectAdultUnlockedSync,
  readCardSchemaSync,
  registerCardSchemaIpc,
  relationshipGraphUpdateHandler,
} from '../main/ipc/toolHandlers/cardSchemaAndGraphHandlers';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const createdProjectDirs: string[] = [];

function makeTempProject(name = 'Wave7 Test Project'): {
  projectDir: string;
  projectId: string;
  workId: string;
} {
  const projectDir = mkdtempSync(path.join(TEST_HOME, 'proj-'));
  createdProjectDirs.push(projectDir);
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  const doc = createEmptyProjectDocument(name);
  saveProject(projectDir, doc);
  if (sqliteUsable) {
    const reg = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    doc.meta.project_id = reg.projectId;
    saveProject(projectDir, doc);
    return { projectDir, projectId: reg.projectId, workId: doc.meta.id };
  }
  return { projectDir, projectId: '00001', workId: doc.meta.id };
}

afterEach(() => {
  _setModelConfigDirForTest(null);
  closeDb();
  resetSqliteVecState();
  ipcHandlers.clear();
  for (const dir of createdProjectDirs.splice(0)) {
    revokePath(dir);
  }
});

afterAll(() => {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
});

describe('M3 Atlas Closure: bootstrap_workspace, story_change & location auto-binding', () => {
  it('bootstraps missing maps/atlas.json into valid revision-1 workspace under lock & refuses overwrite on retry', async () => {
    const { projectDir, projectId } = makeTempProject('Atlas Bootstrap');
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    expect(existsSync(atlasPath)).toBe(false);

    const missingRead = await readOrBootstrapLocationAtlasWorkspace({
      projectPath: projectDir,
      projectId,
      actorId: 'author-1',
      bootstrapIfMissing: false,
    });
    expect(missingRead.status).toBe('missing');

    const res = await bootstrapAtlasWorkspace({
      projectPath: projectDir,
      projectId,
      actorId: 'author-1',
      actorKind: 'ai',
      title: '玄幻大陆总图',
    });
    expect(res.status).toBe('bootstrapped');
    expect(res.workspace.revision).toBe(1);
    expect(res.receipt?.status).toBe('applied');
    expect(Object.keys(res.workspace.domains)).toHaveLength(1);
    expect(Object.keys(res.workspace.maps)).toHaveLength(1);
    expect(Object.keys(res.workspace.layers)).toHaveLength(1);
    expect(existsSync(atlasPath)).toBe(true);

    const disk = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), projectId);
    expect(disk.status).toBe('ok');
    if (disk.status === 'ok') {
      expect(disk.workspace.revision).toBe(1);
    }

    const second = await bootstrapAtlasWorkspace({
      projectPath: projectDir,
      projectId,
      actorId: 'author-1',
    });
    expect(second.status).toBe('already-exists');
    expect(second.workspace.revision).toBe(1);
  });

  it('supports bootstrap_workspace through agentActions schema/command compiler & agentOperation handler', async () => {
    const { projectDir, projectId } = makeTempProject('Atlas Op Bootstrap');
    expect(
      atlasAgentOrBootstrapParamsSchema.safeParse({
        intent: 'bootstrap_workspace',
        title: '初始疆域',
      }).success,
    ).toBe(true);
    expect(atlasAgentParamsSchema.safeParse({ projectId: 'forged' }).success).toBe(false);
    expect(atlasAgentOrBootstrapParamsSchema.safeParse({ projectId: 'forged' }).success).toBe(
      false,
    );

    const opRes = await handleAtlasAgentOperation({
      params: { action: 'bootstrap_workspace', title: '初始疆域' },
      projectDir,
      sessionId: 'sess-bootstrap',
      abort: new AbortController().signal,
    });
    expect(opRes.metadata?.isError).not.toBe(true);
    expect(JSON.parse(opRes.output)).toMatchObject({
      status: 'bootstrapped',
      revision: 1,
      projectId,
    });

    const secondRes = await handleAtlasBootstrapOperation({
      params: { action: 'bootstrap_workspace', title: '重复初始化' },
      projectDir,
      sessionId: 'sess-bootstrap',
      abort: new AbortController().signal,
    });
    expect(JSON.parse(secondRes.output)).toMatchObject({ status: 'already-exists', revision: 1 });
  });

  it('validates & accepts qualified story_change (update_object_state, update_connection_condition, destroy_or_seal) while guarding locks & design_revision rules', async () => {
    const projectId = 'proj-atlas-story';
    const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '主城地图');
    const placeObj: SpatialObject = {
      objectId: 'place-city',
      version: 0,
      title: '云港主城',
      kind: 'settlement',
      domainId: 'domain-main',
      frameId: 'frame-main',
      geometry: { type: 'point', point: { x: 0, y: 0 } },
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
    };
    const gateObj: SpatialObject = {
      objectId: 'gate-east',
      version: 0,
      title: '东城门',
      kind: 'landmark',
      domainId: 'domain-main',
      frameId: 'frame-main',
      parentObjectId: 'place-city',
      geometry: { type: 'point', point: { x: 10, y: 0 } },
      properties: { storyState: 'open' },
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
    };
    const bridgeObj: SpatialObject = {
      objectId: 'bridge-north',
      version: 0,
      title: '北石桥',
      kind: 'landmark',
      domainId: 'domain-main',
      frameId: 'frame-main',
      parentObjectId: 'place-city',
      geometry: { type: 'point', point: { x: 20, y: 0 } },
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
    };
    const lockedObj: SpatialObject = {
      objectId: 'vault-locked',
      version: 0,
      title: '封印密库',
      kind: 'landmark',
      domainId: 'domain-main',
      frameId: 'frame-main',
      parentObjectId: 'place-city',
      geometry: { type: 'point', point: { x: 30, y: 0 } },
      locks: [{ ownerId: 'author', reason: '核心架构锁定' }],
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
    };
    const conn = {
      connectionId: 'conn-east-bridge',
      version: 0,
      domainId: 'domain-main',
      from: { objectId: 'gate-east' },
      destination: { kind: 'object' as const, objectId: 'bridge-north' },
      direction: 'bidirectional' as const,
      passageKind: 'road' as const,
      condition: { kind: 'constant' as const, value: 'true' as const },
      sourceRefs: [],
      adoption: 'adopted' as const,
      authored: true,
    };
    const seedCmd = makeAtlasCommand(
      base,
      { operationId: 'op-seed', projectId, actor: { id: 'author-1', kind: 'author' } },
      [
        { op: 'put', collection: 'objects', id: placeObj.objectId, value: placeObj },
        { op: 'put', collection: 'objects', id: gateObj.objectId, value: gateObj },
        { op: 'put', collection: 'objects', id: bridgeObj.objectId, value: bridgeObj },
        { op: 'put', collection: 'objects', id: lockedObj.objectId, value: lockedObj },
        { op: 'put', collection: 'connections', id: conn.connectionId, value: conn },
      ],
    );
    const seeded = applyAtlasCommand(base, seedCmd).workspace;

    const eventRef = { authority: 'closure:event', id: 'evt-1' };
    const qualificationRef = { authority: 'closure:qual', id: 'qual-1' };

    const storyCmd = buildAtlasSyncStoryChangeCommand(seeded, {
      projectId,
      actorId: 'sync-ai',
      operationId: 'op-story-1',
      baseRevision: seeded.revision,
      eventRef,
      qualificationRef,
      descriptors: [
        {
          kind: 'update_object_state',
          objectId: 'gate-east',
          expectedVersion: 0,
          title: { after: '东城门（战损焦痕）' },
          state: 'damaged',
        },
        {
          kind: 'update_connection_condition',
          connectionId: 'conn-east-bridge',
          expectedVersion: 0,
          afterCondition: { kind: 'constant', value: 'false' as const },
          direction: 'forward',
        },
        {
          kind: 'destroy_or_seal',
          targetCollection: 'objects',
          targetId: 'bridge-north',
          expectedVersion: 0,
          mode: 'destroy',
          reason: '洪水冲垮北石桥',
        },
      ],
    });

    // Must NOT be rejected as addition-only when qualified story_change is proposed
    expect(atlasSyncAdditionDiagnostics(seeded, storyCmd, 'place-city')).toEqual([]);

    const applied = applyAtlasCommand(seeded, storyCmd, {
      check: (w, c) => atlasSyncAdditionDiagnostics(w, c, 'place-city'),
    });
    expect(applied.receipt.status).toBe('applied');
    expect(applied.workspace.revision).toBe(seeded.revision + 1);
    expect(applied.workspace.history.at(-1)?.storyPatches).toHaveLength(3);
    // Adopted baseline object remains immutable in workspace, while projectAtlasStory folds the storyPatches
    expect(applied.workspace.objects['gate-east'].title).toBe('东城门');

    const projected = await projectAtlasStory(
      applied.workspace,
      { projectId },
      {
        qualifyEvent: async () => ({
          status: 'apply',
          point: '1',
          sourceVersions: [eventRef],
          diagnostics: [],
        }),
        charge: () => undefined,
        assertCurrent: async () => undefined,
      },
    );
    expect(projected.completeness).toBe('complete');
    expect(projected.workspace.objects['gate-east'].title).toBe('东城门（战损焦痕）');
    expect(projected.workspace.objects['gate-east'].properties?.storyState).toBe('damaged');
    expect(projected.workspace.connections['conn-east-bridge'].direction).toBe('forward');
    expect(projected.workspace.objects['bridge-north'].properties?.storyState).toBe('destroyed');
    expect(projected.workspace.objects['bridge-north'].properties?.sealReason).toBe(
      '洪水冲垮北石桥',
    );

    // Also test buildAtlasCommandFromAgentParams with descriptors
    const agentBuiltCmd = buildAtlasCommandFromAgentParams(
      seeded,
      {
        intent: 'story_change',
        baseRevision: seeded.revision,
        eventRef,
        qualificationRef,
        descriptors: [
          {
            kind: 'destroy_or_seal',
            targetCollection: 'connections',
            targetId: 'conn-east-bridge',
            expectedVersion: 0,
            mode: 'seal',
          },
        ],
      },
      { operationId: 'op-agent-story', projectId, actorId: 'atlas-agent', actorKind: 'ai' },
    );
    expect(atlasSyncAdditionDiagnostics(seeded, agentBuiltCmd, 'place-city')).toEqual([]);

    // Locked target still refused by atlasSyncAdditionDiagnostics
    const lockedCmd = buildAtlasSyncStoryChangeCommand(seeded, {
      projectId,
      actorId: 'sync-ai',
      operationId: 'op-story-locked',
      baseRevision: seeded.revision,
      eventRef,
      qualificationRef,
      descriptors: [
        {
          kind: 'update_object_state',
          objectId: 'vault-locked',
          expectedVersion: 0,
          state: 'opened',
        },
      ],
    });
    expect(atlasSyncAdditionDiagnostics(seeded, lockedCmd, 'place-city')[0]?.code).toBe(
      'atlas-sync:author-lock',
    );

    // Ordinary design_revision still rejects existing-target overwrite as target-exists
    const designOverwrite = makeAtlasCommand(
      seeded,
      { operationId: 'op-design-bad', projectId, actor: { id: 'sync-ai', kind: 'ai' } },
      [{ op: 'put', collection: 'objects', id: 'gate-east', value: gateObj }],
      'design_revision',
    );
    expect(atlasSyncAdditionDiagnostics(seeded, designOverwrite, 'place-city')[0]?.code).toBe(
      'atlas-sync:target-exists',
    );
  });

  it('suggests & plans Location Card <-> Atlas object bindings cleanly without weakening strict create-bind', async () => {
    const { projectDir, projectId, workId } = makeTempProject('Atlas Location AutoBind');
    const cards = [
      { id: 'loc-harbor', name: '云港', type: 'location', status: 'active', summary: '海港都市' },
      {
        id: 'loc-tower',
        name: '星辰高塔',
        type: 'location',
        status: 'active',
        basics: { aliases: ['观星台'] },
        summary: '高塔遗迹',
      },
      {
        id: 'loc-already',
        name: '皇城',
        type: 'location',
        status: 'active',
        summary: '已绑定地点',
      },
    ];
    const loaded = projectDocumentSchema.parse(
      createEmptyProjectDocument('Atlas Location AutoBind'),
    );
    loaded.meta.id = workId;
    loaded.meta.project_id = projectId;
    loaded.asset_cards = cards as never;
    saveProject(projectDir, loaded);

    const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '主地图');
    const seedCmd = makeAtlasCommand(
      base,
      { operationId: 'op-seed-loc', projectId, actor: { id: 'author-1', kind: 'author' } },
      [
        {
          op: 'put',
          collection: 'objects',
          id: 'loc-harbor',
          value: {
            objectId: 'loc-harbor',
            version: 0,
            title: '南方港口',
            kind: 'settlement',
            domainId: 'domain-main',
            frameId: 'frame-main',
            geometry: { type: 'point', point: { x: 1, y: 1 } },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-spire',
          value: {
            objectId: 'obj-spire',
            version: 0,
            title: '观星台',
            kind: 'landmark',
            domainId: 'domain-main',
            frameId: 'frame-main',
            geometry: { type: 'point', point: { x: 5, y: 5 } },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'obj-palace',
          value: {
            objectId: 'obj-palace',
            version: 0,
            title: '皇城',
            kind: 'landmark',
            domainId: 'domain-main',
            frameId: 'frame-main',
            locationId: 'loc-already',
            geometry: { type: 'point', point: { x: 9, y: 9 } },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        },
      ],
    );
    const workspace = applyAtlasCommand(base, seedCmd).workspace;
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    atomicWriteFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(workspace),
      'utf-8',
    );

    const report = suggestAtlasLocationBindings(workspace, cards, workId);
    expect(report.alreadyBoundLocationIds).toEqual(['loc-already']);
    expect(report.suggestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          locationId: 'loc-harbor',
          objectId: 'loc-harbor',
          matchReason: 'exact-id',
        }),
        expect.objectContaining({
          locationId: 'loc-tower',
          objectId: 'obj-spire',
          matchReason: 'alias',
        }),
      ]),
    );

    const read = {
      workspace,
      workId,
      projectPath: projectDir,
      assertCurrent: async () => undefined,
    };
    const plan = await planLocationAtlasAutoSync(read, {
      operationId: 'op-autobind-1',
      actorId: 'author-1',
      baseRevision: workspace.revision,
    });
    expect(plan.status).toBe('ready');
    expect(plan.command).toBeDefined();
    const afterBind = applyAtlasCommand(workspace, plan.command!).workspace;
    expect(afterBind.objects['loc-harbor'].locationId).toBe('loc-harbor');
    expect(afterBind.objects['obj-spire'].locationId).toBe('loc-tower');

    const inspection = await inspectAtlasLocationReferences(
      {
        workspace: afterBind,
        workId,
        projectPath: projectDir,
        assertCurrent: async () => undefined,
      },
      new AbortController().signal,
    );
    expect(inspection.references.find((r) => r.locationId === 'loc-tower')?.bindingIds).toContain(
      'auto-bind:obj-spire:loc-tower',
    );

    // Strict create-bind invariant remains intact: already-bound object cannot be bound to another location
    const strictConflict = projectAtlasLocationMap(
      afterBind,
      workId,
      { operationId: 'op-strict-check', actorId: 'author-1', baseRevision: afterBind.revision },
      {
        kind: 'bind',
        objectId: 'obj-spire',
        locationId: 'loc-harbor',
        bindingId: 'b-conflict',
        relationKind: 'located-at',
      },
      inspection.references.flatMap((r) => (r.target ? [r.target] : [])),
    );
    expect(strictConflict).toMatchObject({ status: 'conflict', reason: 'location-already-bound' });
  });
});

describe('M4/M5 Custom Card Schema, Lock Policies, Tiered Indexing & Stage Resolver', () => {
  it('persists card-schema.yaml via IPC & tools, gates adultOnly preset pack, and mutates relationship_graph safely', async () => {
    const { projectDir } = makeTempProject('Schema And Graph');
    registerCardSchemaIpc();

    const getHandler = ipcHandlers.get('setting:get-card-schema')!;
    const applyPresetHandler = ipcHandlers.get('setting:apply-card-preset')!;
    const saveHandler = ipcHandlers.get('setting:save-card-schema')!;
    expect(getHandler).toBeDefined();
    expect(applyPresetHandler).toBeDefined();
    expect(saveHandler).toBeDefined();

    const fakeMainFrame = { isDestroyed: () => false };
    const fakeMainEvent = {
      sender: { id: 701, mainFrame: fakeMainFrame, isDestroyed: () => false },
      senderFrame: fakeMainFrame,
    } as unknown as IpcMainInvokeEvent;

    // Initially adult unlocked is false and pack 12 is omitted
    const initial = (await getHandler(fakeMainEvent, { projectPath: projectDir })) as {
      ok: boolean;
      adultUnlocked: boolean;
      availablePresets: Array<{ id: string }>;
    };
    expect(initial.ok).toBe(true);
    expect(initial.adultUnlocked).toBe(false);
    expect(initial.availablePresets.some((p) => p.id === 'pack-12-r18-niche-xp-expansion')).toBe(
      false,
    );

    // Applying adult pack without unlock flag must be refused
    const blockedPreset = (await applyPresetHandler(fakeMainEvent, {
      projectPath: projectDir,
      presetId: 'pack-12-r18-niche-xp-expansion',
    })) as { ok: boolean; code?: string };
    expect(blockedPreset.ok).toBe(false);
    expect(blockedPreset.code).toBe('CARD_SCHEMA_ADULT_UNLOCK_REQUIRED');

    // Apply standard preset via IPC and verify YAML written on disk
    const xianxiaPreset = (await applyPresetHandler(fakeMainEvent, {
      projectPath: projectDir,
      presetId: 'pack-01-mortal-cultivation',
    })) as { ok: boolean; schema: { appliedPresetIds: string[]; customFields: unknown[] } };
    expect(xianxiaPreset.ok).toBe(true);
    expect(xianxiaPreset.schema.appliedPresetIds).toContain('pack-01-mortal-cultivation');
    expect(existsSync(path.join(projectDir, CARD_SCHEMA_RELATIVE_PATH))).toBe(true);

    // Tool card_schema_update & card_schema_read
    const updateRes = await cardSchemaUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_field',
            field: {
              key: 'bloodlineRank',
              label: '血脉品阶',
              groupLabel: '核心资质',
              appliesTo: ['character'],
              control: 'select',
              options: ['凡血', '玄脉', '圣血'],
              promptTier: 'core',
              lockPolicy: 'core_identity',
              secretScope: 'public',
            },
          },
          {
            op: 'add_field',
            field: {
              key: 'secretTrauma',
              label: '隐秘心魔',
              groupLabel: '作者机密',
              appliesTo: ['character'],
              control: 'multiline',
              promptTier: 'core',
              lockPolicy: 'unlocked',
              secretScope: 'author_only',
            },
          },
        ],
      },
      projectDir,
      sessionId: 's-schema',
      abort: new AbortController().signal,
    });
    expect(updateRes.metadata?.isError).not.toBe(true);

    const readRes = await cardSchemaReadHandler({
      params: { cardType: 'character' },
      projectDir,
      sessionId: 's-schema',
      abort: new AbortController().signal,
    });
    expect(readRes.metadata?.ok).toBe(true);
    const savedSchema = readCardSchemaSync(projectDir);
    expect(savedSchema.customFields.some((f) => f.key === 'bloodlineRank')).toBe(true);

    // Enable adult unlock via settings/writing-rules.json and retry pack 12
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
      'utf-8',
    );
    expect(isProjectAdultUnlockedSync(projectDir)).toBe(true);
    const unlockedPreset = (await applyPresetHandler(fakeMainEvent, {
      projectPath: projectDir,
      presetId: 'pack-12-r18-niche-xp-expansion',
    })) as { ok: boolean; schema: { appliedPresetIds: string[] } };
    expect(unlockedPreset.ok).toBe(true);
    expect(unlockedPreset.schema.appliedPresetIds).toContain('pack-12-r18-niche-xp-expansion');

    // Relationship graph tool: seed character cards first, then mutate nodes/edges
    const doc = projectDocumentSchema.parse(createEmptyProjectDocument('Graph Project'));
    doc.asset_cards = [
      { id: 'c1', name: '林青', type: 'character', status: 'active' },
      { id: 'c2', name: '沈墨', type: 'character', status: 'active' },
      {
        id: 'c3',
        name: '锁住的师尊',
        type: 'character',
        status: 'active',
        locked: true,
        lockScope: 'full_card',
      },
    ] as never;
    saveProject(projectDir, doc);

    const graphAdd = await relationshipGraphUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_edge',
            edge: {
              id: 'edge-1',
              fromCardId: 'c1',
              toCardId: 'c2',
              relationType: 'rivalry',
              label: '宿敌',
              strength: 8,
            },
          },
        ],
      },
      projectDir,
      sessionId: 's-graph',
      abort: new AbortController().signal,
    });
    expect(graphAdd.metadata?.isError).not.toBe(true);
    expect(graphAdd.metadata?.edgeCount).toBe(1);

    // Refuses edge targeting locked endpoint card
    const graphLocked = await relationshipGraphUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_edge',
            edge: { id: 'edge-locked', fromCardId: 'c1', toCardId: 'c3', relationType: 'mentor' },
          },
        ],
      },
      projectDir,
      sessionId: 's-graph',
      abort: new AbortController().signal,
    });
    expect(graphLocked.metadata?.isError).toBe(true);
    expect(graphLocked.metadata?.code).toBe('LOCKED_CARD_PROTECTED');
  });

  it('validates custom details against active card-schema.yaml & enforces core_identity lockPolicy in assetCardsHandlers', async () => {
    const { projectDir } = makeTempProject('Card Schema Validation');
    const schemaSetup = await cardSchemaUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_field',
            field: {
              key: 'realmTier',
              label: '境界品级',
              appliesTo: ['character'],
              control: 'select',
              options: ['炼气', '筑基', '金丹'],
              promptTier: 'core',
              lockPolicy: 'core_identity',
              secretScope: 'public',
            },
          },
          {
            op: 'add_field',
            field: {
              key: 'currentMood',
              label: '当前状态',
              appliesTo: ['character'],
              control: 'text',
              promptTier: 'scene_brief',
              lockPolicy: 'unlocked',
              secretScope: 'public',
            },
          },
        ],
      },
      projectDir,
      sessionId: 's-card-val',
      abort: new AbortController().signal,
    });
    expect(schemaSetup.metadata?.ok).toBe(true);

    const doc = projectDocumentSchema.parse(createEmptyProjectDocument('Card Schema Validation'));
    doc.asset_cards = [
      {
        id: 'char-locked',
        name: '主角',
        type: 'character',
        status: 'active',
        locked: true,
        lockScope: 'core_identity',
        characterTier: 'S',
        details: { realmTier: '筑基', currentMood: '平静' },
      },
    ] as never;
    saveProject(projectDir, doc);

    // Invalid option for select custom field must be rejected
    const badOptionRes = await assetCardsUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_card',
            card: {
              id: 'char-new',
              name: '新配角',
              type: 'character',
              details: { realmTier: '非法大帝' },
            },
          },
        ],
      },
      projectDir,
      sessionId: 's-card-val',
      abort: new AbortController().signal,
    });
    expect(badOptionRes.metadata?.code).toBe('CUSTOM_DETAILS_SCHEMA_INVALID');

    // Locked core_identity card blocks modifying custom details.<key> where lockPolicy === 'core_identity'
    const lockedDetailRes = await assetCardsUpdateHandler({
      params: {
        actions: [
          {
            op: 'update_card',
            cardId: 'char-locked',
            patch: { details: { realmTier: '金丹' } },
          },
        ],
      },
      projectDir,
      sessionId: 's-card-val',
      abort: new AbortController().signal,
    });
    expect(lockedDetailRes.metadata?.code).toBe('LOCKED_CARD_PROTECTED');

    // Modifying unlocked detail field on the same core_identity-locked card succeeds!
    const allowedDetailRes = await assetCardsUpdateHandler({
      params: {
        actions: [
          {
            op: 'update_card',
            cardId: 'char-locked',
            patch: { details: { currentMood: '微怒' } },
          },
        ],
      },
      projectDir,
      sessionId: 's-card-val',
      abort: new AbortController().signal,
    });
    expect(allowedDetailRes.metadata?.type).toBe('field_patch');
  });

  (sqliteUsable ? it : it.skip)(
    'indexes customCategory & non-secret details into index_text (without secret leakage) and resolves evolutionStages/suppressionArcs at chapter scope',
    async () => {
      const { projectDir, projectId, workId } = makeTempProject('Index And Stage Resolver');
      const schemaSetup = await cardSchemaUpdateHandler({
        params: {
          actions: [
            {
              op: 'add_category',
              category: {
                id: 'spirit_pet',
                label: '灵兽契约卡',
                baseType: 'character',
                defaultTier: 'micro',
              },
            },
            {
              op: 'add_field',
              field: {
                key: 'publicAffinity',
                label: '显性属性',
                appliesTo: ['character', 'spirit_pet'],
                control: 'text',
                promptTier: 'core',
                lockPolicy: 'unlocked',
                secretScope: 'public',
              },
            },
            {
              op: 'add_field',
              field: {
                key: 'authorTwist',
                label: '幕后黑手真相',
                appliesTo: ['character', 'golden_finger'],
                control: 'text',
                promptTier: 'core',
                lockPolicy: 'core_identity',
                secretScope: 'author_only',
              },
            },
          ],
        },
        projectDir,
        sessionId: 's-idx',
        abort: new AbortController().signal,
      });
      expect(schemaSetup.metadata?.ok).toBe(true);

      const schema = readCardSchemaSync(projectDir);
      const doc = projectDocumentSchema.parse(
        createEmptyProjectDocument('Index And Stage Resolver'),
      );
      doc.meta.id = workId;
      doc.meta.project_id = projectId;
      doc.episode_outlines = [
        { id: 'ep1', index: 0, title: '第一章' },
        { id: 'ep2', index: 1, title: '第二章' },
        { id: 'ep3', index: 2, title: '第三章' },
      ] as never;
      const novelDoc = {
        chapters: [
          { id: 'ch1', title: '第1章', sort_order: 0, episodeRefs: ['ep1'], sections: [] },
          { id: 'ch2', title: '第2章', sort_order: 1, episodeRefs: ['ep2'], sections: [] },
          { id: 'ch3', title: '第3章', sort_order: 2, episodeRefs: ['ep3'], sections: [] },
        ],
        story_decisions: [],
      };
      doc.novel = novelDoc as never;
      const cards = [
        {
          id: 'card-pet',
          name: '赤炎幼狐',
          type: 'character',
          customCategory: 'spirit_pet',
          characterTier: 'A',
          status: 'active',
          details: { publicAffinity: '九尾火系', authorTwist: '上古魔尊分魂' },
          evolutionStages: [
            {
              stageId: 'st-ch1',
              label: '幼年期',
              effectiveFromChapterId: 'ch1',
              effectiveToChapterId: 'ch2',
              visibility: 'public',
              fieldOverrides: { summary: '第1-2章弱小幼狐形态' },
              customDetailOverrides: { publicAffinity: '微弱火苗' },
            },
            {
              stageId: 'st-secret',
              label: '作者幕后形态',
              effectiveFromChapterId: 'ch1',
              visibility: 'author_only',
              fieldOverrides: { summary: '绝对保密黑手真身' },
            },
            {
              stageId: 'st-ch3',
              label: '觉醒真身',
              effectiveFromChapterId: 'ch3',
              visibility: 'public',
              fieldOverrides: { summary: '第3章完全觉醒形态' },
            },
          ],
        },
        {
          id: 'card-gf',
          name: '残破星盘',
          type: 'golden_finger',
          status: 'active',
          suppressionArcs: [
            {
              arcId: 'arc-now',
              title: '灵力封禁期',
              fromEpisodeId: 'ep1',
              toEpisodeId: 'ep2',
              suppressionMode: 'full_seal',
              forbiddenCapabilities: ['跨界传送'],
              postEvolutionNote: '第3章解封后直接秒天秒地',
            },
            {
              arcId: 'arc-future',
              title: '后期神域篇',
              fromEpisodeId: 'ep3',
              suppressionMode: 'downgraded_subaccount',
              forbiddenCapabilities: ['时间回溯'],
            },
          ],
        },
        {
          id: 'card-secret',
          name: '暗影组织',
          type: 'organization',
          visibility: 'secret',
          status: 'active',
          customCategory: 'hidden_sect',
          details: { publicAffinity: '不可索引词条' },
        },
      ];
      doc.asset_cards = cards as never;
      saveProject(projectDir, doc);

      // Verify custom index_text representation omits author_only & secret-card fields
      const idxText = buildAssetCardCustomIndexText(cards[0], schema, 'known');
      expect(idxText).toContain('spirit_pet');
      expect(idxText).toContain('九尾火系');
      expect(idxText).not.toContain('上古魔尊分魂');
      expect(buildAssetCardCustomIndexText(cards[2], schema, 'secret')).toBeNull();

      await reindexAssetCards(projectDir, { force: true });
      const db = getDb();
      const ftsHits = db
        .prepare(
          "SELECT entry_id FROM entry_fts WHERE entry_fts MATCH '灵兽契约卡' AND entry_id = ?",
        )
        .all('card-pet') as Array<{ entry_id: string }>;
      expect(ftsHits).toHaveLength(1);
      const indexedRow = db
        .prepare(
          'SELECT body_text, index_text FROM closure_entry WHERE entry_id = ? AND source_kind = ?',
        )
        .get('card-pet', ASSET_CARD_SOURCE_KIND) as {
        body_text: string;
        index_text: string | null;
      };
      expect(indexedRow.index_text).toContain('九尾火系');
      expect(indexedRow.index_text).not.toContain('上古魔尊分魂');

      // Verify stage evolution & anti-spoiler resolution under bounded NativeReadContext (at ch2 / targetOrdinal=1)
      const authorBoundedCtx = buildNativeReadContext({
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
        projectPath: projectDir,
        sessionId: 's-read-1',
        workId,
        originalRequestId: 'req-read-1',
        episodeOutlines: doc.episode_outlines as never,
        novelChapters: novelDoc.chapters as never,
        characterCardIds: ['card-pet'],
        characterSubjects: [{ cardId: 'card-pet', subjectId: 'card-pet' }],
        ordinalDomainRegistrations: [],
        storyTimeEndByEpisode: [],
        targetEpisodeId: 'ep2',
        provenance: { source: 'atlas', conversationId: 'conv-read-1', actionEntryId: 'act-read-1' },
        hash: nativeSourceHash,
      });
      if (!authorBoundedCtx.ok) throw new Error('failed to build authorBoundedCtx');
      const chapterOrdMap = new Map([
        ['ch1', 0],
        ['ch2', 1],
        ['ch3', 2],
      ]);

      const resolvedAuthorCh2 = resolveAssetCardForReadContext(
        cards[0],
        authorBoundedCtx.context,
        chapterOrdMap,
        schema,
      );
      expect(resolvedAuthorCh2).not.toBeNull();
      // Author POV sees active st-ch1 + active author_only st-secret, but never future st-ch3
      expect(resolvedAuthorCh2?.summary).toBe('绝对保密黑手真身');
      expect((resolvedAuthorCh2?.details as Record<string, unknown>).publicAffinity).toBe(
        '微弱火苗',
      );
      const stageIdsAuthor = (
        (resolvedAuthorCh2?.evolutionStages as Array<{ stageId: string }>) ?? []
      ).map((s) => s.stageId);
      expect(stageIdsAuthor).not.toContain('st-ch3'); // future stage stripped!
      expect(stageIdsAuthor).toContain('st-ch1');
      expect(stageIdsAuthor).toContain('st-secret');

      // Character POV must ALSO strip author_only stages and author_only custom details
      const charBoundedCtx = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'character',
          characterSubjectId: 'card-pet',
        },
        projectPath: projectDir,
        sessionId: 's-read-2',
        workId,
        originalRequestId: 'req-read-2',
        episodeOutlines: doc.episode_outlines as never,
        novelChapters: novelDoc.chapters as never,
        characterCardIds: ['card-pet'],
        characterSubjects: [{ cardId: 'card-pet', subjectId: 'card-pet' }],
        ordinalDomainRegistrations: [],
        storyTimeEndByEpisode: [],
        targetEpisodeId: 'ep2',
        provenance: { source: 'atlas', conversationId: 'conv-read-2', actionEntryId: 'act-read-2' },
        hash: nativeSourceHash,
      });
      if (!charBoundedCtx.ok) throw new Error('failed to build charBoundedCtx');
      const resolvedCharCh2 = resolveAssetCardForReadContext(
        cards[0],
        charBoundedCtx.context,
        chapterOrdMap,
        schema,
      );
      expect(resolvedCharCh2?.summary).toBe('第1-2章弱小幼狐形态');
      const stageIdsChar = (
        (resolvedCharCh2?.evolutionStages as Array<{ stageId: string }>) ?? []
      ).map((s) => s.stageId);
      expect(stageIdsChar).not.toContain('st-secret');
      expect(stageIdsChar).not.toContain('st-ch3');
      expect((resolvedCharCh2?.details as Record<string, unknown>).authorTwist).toBeUndefined();

      // Golden finger suppressionArcs resolution strips postEvolutionNote on ongoing arc & strips future arc
      const resolvedGfCh2 = resolveAssetCardForReadContext(
        cards[1],
        authorBoundedCtx.context,
        chapterOrdMap,
        schema,
      );
      const arcs =
        (resolvedGfCh2?.suppressionArcs as Array<{ arcId: string; postEvolutionNote?: string }>) ??
        [];
      expect(arcs.map((a) => a.arcId)).toEqual(['arc-now']);
      expect(arcs[0].postEvolutionNote).toBeUndefined();

      // Integration check through NarrativeReadScope.open & prepareEntries (author + character POVs)
      const authorScope = await NarrativeReadScope.open(projectId, {
        params: {},
        projectDir,
        sessionId: authorBoundedCtx.context.sessionId,
        abort: new AbortController().signal,
        readContext: authorBoundedCtx.context,
        validateReadContext: async () => undefined,
      });
      const authorEligibleIds = await authorScope.prepareEntries();
      expect(authorEligibleIds).toContain('card-pet');
      const redactedAuthorPetBody = authorScope.redactedEntryBody('card-pet');
      expect(redactedAuthorPetBody).toBeDefined();
      expect(redactedAuthorPetBody).toContain('微弱火苗');
      expect(redactedAuthorPetBody).not.toContain('第3章完全觉醒形态');

      const charScope = await NarrativeReadScope.open(projectId, {
        params: {},
        projectDir,
        sessionId: charBoundedCtx.context.sessionId,
        abort: new AbortController().signal,
        readContext: charBoundedCtx.context,
        validateReadContext: async () => undefined,
      });
      const charEligibleIds = await charScope.prepareEntries();
      // Aggregate card-json requires explicit disclosure witness under character POV, so card-pet cannot leak
      expect(charEligibleIds).not.toContain('card-pet');
      expect(charScope.redactedEntryBody('card-pet')).toBeUndefined();
    },
  );
});

describe('M7 PreWriteReadinessValve in closureChainIpc', () => {
  it('evaluates readiness with two-track remediation via closure:check-prewrite-readiness and blocks unready ai_draft launches BEFORE empty .md creation', async () => {
    const testModelDir = path.join(TEST_HOME, 'model-config');
    mkdirSync(path.join(testModelDir, 'keys'), { recursive: true });
    writeFileSync(
      path.join(testModelDir, 'keys', 'owned.yaml'),
      [
        'id: wave7-text-fixture',
        'name: Wave7 Text Fixture',
        'protocol: openai-compatible',
        'baseUrl: https://fixture.invalid/v1',
        'apiKey: synthetic-only',
        'models.0.id: fixture-text',
        'models.0.alias: Fixture text',
        'models.0.capability: text',
        'models.0.enabled: true',
      ].join('\n'),
      'utf-8',
    );
    _setModelConfigDirForTest(testModelDir);

    const { projectDir } = makeTempProject('PreWrite Valve');
    const doc = projectDocumentSchema.parse(createEmptyProjectDocument('PreWrite Valve'));
    doc.episode_outlines = [{ id: 'ep1', index: 0, title: '开篇' }] as never;
    doc.creative_brief = {
      rawRequirement: '都市修炼开篇',
      genre: '都市异能',
      genre_tags: ['都市'],
    } as never;
    doc.scene_graph = {
      nodes: [
        {
          id: 's1',
          episodeId: 'ep1',
          title: '机场初遇',
          goal: '主角遇到引路人',
          sceneOutcome: '决定入局',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
        },
      ],
      edges: [],
      lines: [],
    } as never;
    saveProject(projectDir, doc);

    registerClosureChainIpc(
      () => null,
      (_event, project) => {
        const resolved = path.resolve(String(project));
        return { projectPath: resolved, assertCurrent: () => undefined } as never;
      },
    );

    const checkReadiness = ipcHandlers.get('closure:check-prewrite-readiness')!;
    const runChain = ipcHandlers.get('closure:run-chapter-chain')!;
    expect(checkReadiness).toBeDefined();
    expect(runChain).toBeDefined();

    const mainFrame = { isDestroyed: () => false };
    const mainFrameEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent;

    // Unready project returns structured { passed: false, nextAction, items } with both tracks
    const unready = (await checkReadiness(mainFrameEvent, {
      projectPath: projectDir,
      episodeId: 'ep1',
    })) as {
      passed: boolean;
      nextAction: string;
      items: Array<{ checkId: string; passed: boolean; remediationTrack?: string }>;
      autoRemediableChecks: Array<{ checkId: string }>;
      authorInputChecks: Array<{ checkId: string }>;
    };
    expect(unready.passed).toBe(false);
    expect(unready.nextAction).toBe('MIXED_REMEDIATE_AND_ASK');
    expect(unready.items.length).toBeGreaterThan(0);
    expect(
      unready.autoRemediableChecks.some(
        (c) => c.checkId === 'foundation.writing_rules_initialized',
      ),
    ).toBe(true);
    expect(
      unready.authorInputChecks.some(
        (c) =>
          c.checkId === 'entity.sa_character_completeness' ||
          c.checkId === 'foundation.protagonist_card',
      ),
    ).toBe(true);

    // Unready ai_draft launch MUST block BEFORE planAutoCreateChapter creates any empty .md file
    const blockedRun = (await runChain(mainFrameEvent, {
      actionId: 'ai-draft-blocked-1',
      projectPath: projectDir,
      episodeId: 'ep1',
      launchMode: 'ai_draft',
      chapterBrief: { goal: '开篇', tone: '紧凑' },
    })) as { status: string; errors?: string[]; readinessValve?: { passed: boolean } };
    expect(blockedRun.status).toBe('blocked');
    expect(blockedRun.readinessValve?.passed).toBe(false);
    expect(blockedRun.errors?.length).toBeGreaterThan(0);
    expect(readdirSync(path.join(projectDir, 'chapters'))).toEqual([]);

    // Manual author launch on the same unready project bypasses the readiness valve (proceeds past valve to agent runtime lookup)
    await expect(
      runChain(mainFrameEvent, {
        actionId: 'manual-author-bypass-1',
        projectPath: projectDir,
        episodeId: 'ep-nonexistent',
        launchMode: 'manual_author',
        chapterBrief: { goal: '开篇', tone: '紧凑' },
      }),
    ).rejects.toThrow('agent runtime not initialised');

    // Now populate complete foundation (writing-rules, writing-style, outline_v2, S-tier protagonist with core anchors, substantial episode)
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized', styleConfirmed: true }),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-style.md'),
      '# 本书文风\n冷峻克制的都市悬疑写实笔法，动作与对话干脆利落。\n',
      'utf-8',
    );
    doc.outline_v2 = {
      central_conflict: '凡人与高维污染体对抗',
      main_goal: '主角守护城市并查明真相',
      phases: [{ id: 'p1', title: '第一卷 潜伏', goal: '建立阵地' }],
    } as never;
    doc.creative_brief = {
      rawRequirement: '都市修炼开篇',
      genre: '都市异能',
      genre_tags: ['都市'],
      tone: '紧张悬疑',
      core_selling_point: '凡人以智谋反制异能贵族',
    } as never;
    doc.world_setting = { premise: '隐秘灵气都市与现实社会并存' } as never;
    doc.episode_outlines = [
      {
        id: 'ep1',
        index: 0,
        title: '机场初遇与暗流涌动的一夜',
        core_event: '主角雨夜前往机场护送掌握高维密钥的证人并突破第一波暗杀封锁',
        summary: '机场接头并突破封锁拿回关键密钥',
      },
    ] as never;
    doc.asset_cards = [
      {
        id: 'mc-1',
        name: '周游',
        type: 'character',
        characterTier: 'S',
        status: 'active',
        appearance: { visualSignature: '黑框眼镜与旧风衣袖口一道裂痕' },
        background: { keyPastEvents: ['三年前哥哥在旧港高维裂隙调查中失踪'] },
        personality: { surface: '冷静克制', innerTruth: '不惜代价护短' },
        desireAndBottomline: {
          coreDesire: '追查失踪兄长并揭开高维污染源头',
          coreFear: '连累普通人',
          oocAnchors: ['绝不会为求稳牺牲无辜平民作诱饵'],
        },
        voice: {
          speechStyle: '言简意赅微带讽刺',
          behaviorStyle: '习惯先观察监控盲区再落步',
        },
        soulCraft: {
          readerHook: '黑框眼镜凡人凭冷静推理反制高维污染体',
          humanNoise: '每次推眼镜都会在镜腿处停半拍',
          arcType: 'positive',
        },
      },
    ] as never;
    doc.scene_graph = {
      nodes: [
        {
          id: 's1',
          episodeId: 'ep1',
          title: '雨夜接机',
          goal: '主角护送证人突破封锁',
          sceneOutcome: '甩开追兵拿到密钥',
          storyTime: 0,
          presentationOrder: { chapter: 0, pos: 0 },
          assetRefs: ['mc-1'],
        },
      ],
      edges: [],
      lines: [],
    } as never;
    saveProject(projectDir, doc);

    const missingSchool = (await checkReadiness(mainFrameEvent, {
      projectPath: projectDir,
      episodeId: 'ep1',
      chapterBrief: { goal: '护送证人', tone: '紧张悬疑' },
    })) as { failedChecks: Array<{ checkId: string }> };
    expect(
      missingSchool.failedChecks.some(
        (c) => c.checkId === 'foundation.character_design_school_established',
      ),
    ).toBe(true);

    doc.creative_brief = {
      ...(doc.creative_brief as Record<string, unknown>),
      creative_philosophy: { characterDesignSchools: ['toxic_defense_surgery'] },
    } as never;
    saveProject(projectDir, doc);

    const ready = (await checkReadiness(mainFrameEvent, {
      projectPath: projectDir,
      episodeId: 'ep1',
      chapterBrief: { goal: '护送证人', tone: '紧张悬疑' },
    })) as { passed: boolean; nextAction: string; failedChecks: unknown[] };
    expect(ready.failedChecks).toEqual([]);
    expect(ready.passed).toBe(true);
    expect(ready.nextAction).toBe('PASS');
  });
});
