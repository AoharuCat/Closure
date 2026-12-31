/**
 * Wave 8 Stage 0.2 Atlas P0 tests:
 *  1. `bootstrap_workspace` via `kind`/`action`/`intent` produces `compute: ['finite-route']`
 *     and immediately succeeds in Dijkstra `queryRoute`.
 *  2. `ensureAtlasFiniteRouteDomainCommand` unlocks legacy `compute: []` workspaces cleanly.
 *  3. Single-source `extractAtlasBindingTargetId` alignment in `bindingTargets.ts` &
 *     `locationLifecycle.ts` (both canonical `location:<id>` and legacy bindings).
 *  4. `atlas_edit` / `agentActions` `story_change` compilation & `AuthorLock` protection.
 *  5. Post-write 3-step auto-reflow (`runAtlasPostWriteAutoReflow` +
 *     `runAtlasPostWriteCandidateBatchAutoReflow`):
 *       Step 1: `atlas_sync_review` semantic/coherence audit + `AuthorLock` check
 *       Step 2: Pre-write safety backup (`.orison/history/maps/atlas.json/<stamp>.json`
 *               + Git `safety-anchor` commit via `milestoneCheckpointService`)
 *       Step 3: Automatic formal landing (`adopted` / `story_change`) when clean;
 *               ONLY `AuthorLock` collisions, hard plot/spatial conflicts, or uncertain
 *               reviews are persisted in non-blocking `AtlasSyncConflictInbox`.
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
import git from 'isomorphic-git';
import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'wave8-atlas-p0-home-'));
});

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
      handle: vi.fn(),
      removeHandler: vi.fn(),
    },
    dialog: {},
    shell: {},
    nativeImage: {
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 1, height: 1 }),
      }),
    },
  };
});

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { WORKSPACE_DIRECTORY_NAME, type AtlasSyncReviewResult } from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  queryRoute,
  readAtlasDocument,
  serializeAtlasDocument,
  type AtlasWorkspace,
  type Connection,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
const atomicWriteHook = vi.hoisted(() => ({
  onWrite: undefined as ((target: string) => void) | undefined,
}));
vi.mock('@closure/storage-engine/fs/asyncAtomicFs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/storage-engine/fs/asyncAtomicFs')>();
  return {
    ...actual,
    atomicWriteFileAsync: async (...args: Parameters<typeof actual.atomicWriteFileAsync>) => {
      atomicWriteHook.onWrite?.(path.resolve(String(args[0])));
      return actual.atomicWriteFileAsync(...args);
    },
  };
});
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import * as projectWatcherMod from '../main/fs/projectWatcher';
import {
  atlasAgentOrBootstrapParamsSchema,
  atlasAgentParamsSchema,
  bootstrapAtlasWorkspace,
  buildAtlasCommandFromAgentParams,
  ensureAtlasFiniteRouteDomainCommand,
} from '../main/atlas/agentActions';
import { handleAtlasAgentEdit } from '../main/atlas/agentEdit';
import { handleAtlasAgentOperation } from '../main/atlas/agentOperation';
import {
  atlasAcceptedCall,
  atlasAcceptedCallSchema,
  atlasPreIOParentSchema,
  atlasStepSchema,
  isAtlasBootstrapOperationInput,
} from '../main/atlas/agentOperationProof';
import { suggestAtlasLocationBindings } from '../main/atlas/bindingTargets';
import {
  registerAtlasEcosystemIpc,
  registerAtlasSyncConflictInboxIpc,
  registerAtlasWorkspaceIpc,
} from '../main/atlas/registration';
import {
  adoptProjectAssetAsBaseImage,
  bootstrapAtlasFromProjectWork,
  computeProjectSpatialContinuityIssues,
  readAtlasProjectSnapshot,
} from '../main/atlas/atlasEcosystemIpc';
import { inspectLocationCardChangesForAtlas } from '../main/atlas/locationLifecycle';
import { insertWorldSlice, upsertWorldSubject } from '../main/db/worldStateRepository';
import { upsertCustomWorldTable } from '@closure/storage-engine/db/worldCustomTablesRepository';
import { projectAtlasStory } from '@closure/creative-domains/atlas/storyProjection';
import {
  inspectAtlasCommandAuthorLocks,
  runAtlasPostWriteAutoReflow,
  runAtlasPostWriteCandidateBatchAutoReflow,
  setAtlasSyncSemanticReviewer,
} from '../main/atlas/syncAutoReflow';
import {
  clearAtlasSyncConflicts,
  readAtlasSyncConflictInbox,
  resolveAtlasSyncConflict,
} from '@closure/creative-domains/atlas/syncConflictInbox';
import { getPostAcceptAtlasAutoReflowHandler } from '../../../agent/src/tool/atlas-sync';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  clearAtlasSafetyAnchorMarkers,
  getLatestAtlasSafetyAnchorMarker,
} from '../main/ipc/milestoneCheckpointService';
import { sealAtlasForGitTransition } from '../main/ipc/gitRestoreCoordinator';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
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

function makeTempProject(name = 'Atlas P0 Project'): {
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

function seedCityWorkspace(projectId: string): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '主城地图');
  const city: SpatialObject = {
    objectId: 'city-main',
    version: 0,
    title: '青云主城',
    kind: 'settlement',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 0, y: 0 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const gate: SpatialObject = {
    objectId: 'gate-north',
    version: 0,
    title: '北城门',
    kind: 'landmark',
    domainId: 'domain-main',
    frameId: 'frame-main',
    parentObjectId: 'city-main',
    geometry: { type: 'point', point: { x: 10, y: 0 } },
    properties: { storyState: 'intact' },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const bridge: SpatialObject = {
    objectId: 'bridge-north',
    version: 0,
    title: '北石桥',
    kind: 'landmark',
    domainId: 'domain-main',
    frameId: 'frame-main',
    parentObjectId: 'city-main',
    geometry: { type: 'point', point: { x: 20, y: 0 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const lockedVault: SpatialObject = {
    objectId: 'vault-locked',
    version: 0,
    title: '作者锁定禁地',
    kind: 'landmark',
    domainId: 'domain-main',
    frameId: 'frame-main',
    parentObjectId: 'city-main',
    geometry: { type: 'point', point: { x: 30, y: 0 } },
    locks: [{ ownerId: 'author-1', reason: '手绘核心地标禁止 AI 修改' }],
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const road: Connection = {
    connectionId: 'conn-gate-bridge',
    version: 0,
    from: { objectId: 'gate-north' },
    destination: { kind: 'object', objectId: 'bridge-north' },
    direction: 'bidirectional',
    passageKind: 'road',
    distance: { value: 1200, unit: 'm' },
    condition: { kind: 'constant', value: 'true' },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const cmd = makeAtlasCommand(
    base,
    { operationId: 'op-seed-city', projectId, actor: { id: 'author-1', kind: 'author' } },
    [
      { op: 'put', collection: 'objects', id: city.objectId, value: city },
      { op: 'put', collection: 'objects', id: gate.objectId, value: gate },
      { op: 'put', collection: 'objects', id: bridge.objectId, value: bridge },
      { op: 'put', collection: 'objects', id: lockedVault.objectId, value: lockedVault },
      { op: 'put', collection: 'connections', id: road.connectionId, value: road },
    ],
  );
  return applyAtlasCommand(base, cmd).workspace;
}

function makeProposalLocator(commandSha256: string, sha: string) {
  return {
    kind: 'atlas-sync-proposal' as const,
    native: {
      operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'r1' },
      conversationId: 'conv-1',
      requestId: 'req-1',
      occurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: 'pi@1',
        callId: 'c1',
        callIndex: 0,
        toolName: 'atlas_sync_propose' as const,
      },
      occurrenceKey: 'occ-1',
      toolResultEntryId: 'entry-1',
      paramsSha256: sha,
      resultSha256: sha,
    },
    commandSha256,
    basisSha256: sha,
  };
}

function makeNoImpactReview(commandSha256 = 'a'.repeat(64)): AtlasSyncReviewResult {
  const sha = 'b'.repeat(64);
  const work = { namespace: 'project' as const, workId: 'w1', registryId: 'p1' };
  const ref = {
    work,
    domain: 'chapter-file' as const,
    sourceId: 'ch-1',
    clock: 'chapter-file-sha' as const,
    revision: sha,
    contentHash: sha,
  };
  return {
    status: 'qualified-no-impact',
    evidence: {
      proposal: makeProposalLocator(commandSha256, sha),
      child: {
        operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'r1' },
        conversationId: 'conv-1',
        requestId: 'req-1',
        answerEntryId: 'ans-1',
      },
      commandSha256,
      basisSha256: sha,
      coverageSha256: sha,
      bindingSha256: sha,
      answerSha256: sha,
      attemptsSha256: sha,
      physicalInputSha256: sha,
      sourceRefs: [ref],
      raw: {
        version: 1,
        commandSha256,
        basisSha256: sha,
        coverageSha256: sha,
        verdict: 'no-impact',
        degraded: false,
        reviewed: [{ chapterId: 'ch-1', sourceSha256: sha, verdict: 'no-impact' }],
        findings: [],
        summary: '全文逐章核验无矛盾。',
      },
    },
  };
}

function makeHardConflictReview(targetId: string): AtlasSyncReviewResult {
  const sha = 'c'.repeat(64);
  const work = { namespace: 'project' as const, workId: 'w1', registryId: 'p1' };
  const ref = {
    work,
    domain: 'chapter-file' as const,
    sourceId: 'ch-1',
    clock: 'chapter-file-sha' as const,
    revision: sha,
    contentHash: sha,
  };
  return {
    status: 'impact',
    coverage: 'complete',
    evidence: {
      proposal: makeProposalLocator(sha, sha),
      child: {
        operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'r1' },
        conversationId: 'conv-1',
        requestId: 'req-1',
        answerEntryId: 'ans-1',
      },
      commandSha256: sha,
      basisSha256: sha,
      coverageSha256: sha,
      bindingSha256: sha,
      answerSha256: sha,
      attemptsSha256: sha,
      physicalInputSha256: sha,
      sourceRefs: [ref],
      raw: {
        version: 1,
        commandSha256: sha,
        basisSha256: sha,
        coverageSha256: sha,
        verdict: 'impact',
        degraded: false,
        reviewed: [{ chapterId: 'ch-1', sourceSha256: sha, verdict: 'impact' }],
        findings: [
          {
            code: 'old-plot-conflict',
            target: { collection: 'objects', id: targetId },
            message: '第 1 章明确写明北石桥已被大水冲毁，与此处完好通行矛盾。',
            anchors: [
              {
                chapterId: 'ch-1',
                sourceSha256: sha,
                startByte: 10,
                endByte: 42,
                quoteSha256: sha,
              },
            ],
          },
        ],
        summary: '检出前后文硬矛盾。',
      },
    },
  };
}

afterEach(() => {
  setAtlasSyncSemanticReviewer(undefined);
  clearAtlasSafetyAnchorMarkers();
  vi.restoreAllMocks();
  closeDb();
  resetSqliteVecState();
  for (const dir of createdProjectDirs.splice(0)) {
    revokePath(dir);
  }
});

afterAll(() => {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
});

describe('Wave 8 Atlas P0: finite-route bootstrap, binding target extraction & story_change routing', () => {
  it('supports kind="bootstrap_workspace" in atlas_operation and unlocks Dijkstra queryRoute immediately', async () => {
    const { projectDir, projectId } = makeTempProject('Bootstrap Finite Route');
    expect(
      atlasAgentOrBootstrapParamsSchema.safeParse({
        kind: 'bootstrap_workspace',
        title: '九州沙盘',
      }).success,
    ).toBe(true);
    const opRes = await handleAtlasAgentOperation({
      params: { kind: 'bootstrap_workspace', title: '九州沙盘' },
      projectDir,
      sessionId: 'sess-kind-boot',
      abort: new AbortController().signal,
    });
    expect(JSON.parse(opRes.output)).toMatchObject({
      status: 'bootstrapped',
      revision: 1,
      projectId,
    });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    const parsed = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), projectId);
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') return;
    expect(parsed.workspace.domains['domain-main'].capabilities.compute).toContain('finite-route');

    // Add two connected points and run queryRoute immediately — must NOT return unsupported-domain-rule
    const seeded = seedCityWorkspace(projectId);
    const route = queryRoute(seeded, {
      fromObjectId: 'gate-north',
      toObjectId: 'bridge-north',
      metric: 'distance',
      graphComplete: true,
    });
    expect(route.status).toBe('satisfied');
    expect(route.reachable).toBe('true');
    expect(route.objectIds).toEqual(['gate-north', 'bridge-north']);
    expect(route.connectionIds).toEqual(['conn-gate-bridge']);
  });

  it('ensureAtlasFiniteRouteDomainCommand upgrades legacy compute:[] plain domains while skipping reserved extensions', () => {
    const workspace = seedCityWorkspace('proj-legacy-route');
    // Simulate a pre-Wave-8 legacy workspace where domain-main had compute: []
    const legacyWorkspace: AtlasWorkspace = {
      ...workspace,
      domains: {
        ...workspace.domains,
        'domain-main': {
          ...workspace.domains['domain-main'],
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
        },
      },
    };
    const blockedRoute = queryRoute(legacyWorkspace, {
      fromObjectId: 'gate-north',
      toObjectId: 'bridge-north',
      metric: 'hops',
      graphComplete: true,
    });
    expect(blockedRoute.status).toBe('unsupported');
    const upgradeCmd = ensureAtlasFiniteRouteDomainCommand(legacyWorkspace, {
      operationId: 'op-unlock-finite-route',
      actorId: 'author-1',
    });
    expect(upgradeCmd).not.toBeNull();
    const upgraded = applyAtlasCommand(legacyWorkspace, upgradeCmd!).workspace;
    expect(upgraded.domains['domain-main'].capabilities.compute).toContain('finite-route');
    const unlockedRoute = queryRoute(upgraded, {
      fromObjectId: 'gate-north',
      toObjectId: 'bridge-north',
      metric: 'hops',
      graphComplete: true,
    });
    expect(unlockedRoute.status).toBe('satisfied');
    expect(unlockedRoute.reachable).toBe('true');
    expect(
      ensureAtlasFiniteRouteDomainCommand(upgraded, {
        operationId: 'op-noop',
        actorId: 'author-1',
      }),
    ).toBeNull();
  });

  it('suggestAtlasLocationBindings uses single-source extractAtlasBindingTargetId to recognize both prefixed and legacy bare bindings', () => {
    const projectId = 'proj-bind-id';
    const base = seedCityWorkspace(projectId);
    const withLegacyBinding: AtlasWorkspace = {
      ...base,
      bindings: {
        'b-legacy': {
          bindingId: 'b-legacy',
          version: 0,
          objectId: 'gate-north',
          targetKind: 'location',
          target: { authority: 'legacy', id: 'location:loc-north-gate' },
          relationKind: 'located-at',
        },
      },
    };
    const cards = [
      { id: 'loc-north-gate', name: '北城门', type: 'location', status: 'active' },
      { id: 'loc-bridge', name: '北石桥', type: 'location', status: 'active' },
    ];
    const report = suggestAtlasLocationBindings(withLegacyBinding, cards);
    expect(report.alreadyBoundLocationIds).toContain('loc-north-gate');
    expect(report.suggestions.map((s) => s.locationId)).toEqual(['loc-bridge']);
  });

  it('handleAtlasAgentEdit rejects misrouted bootstrap_workspace cleanly', async () => {
    const { projectDir } = makeTempProject('Atlas Edit Guard');
    await expect(
      handleAtlasAgentEdit({
        params: { kind: 'bootstrap_workspace' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('atlas-edit-use-atlas-operation-for-bootstrap');
  });
});

describe('Wave 8 Atlas P0: 3-step post-write auto-reflow (review -> pre-write backup -> auto-land / conflict inbox)', () => {
  it('happy path: qualified-no-impact review -> captures .orison/history snapshot + Git safety-anchor -> auto-lands story_change with zero inbox conflicts', async () => {
    const { projectDir, projectId } = makeTempProject('Auto Reflow Happy');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');

    // Initialize real Git repo so milestoneCheckpointService creates a genuine safety-anchor commit!
    await git.init({ fs, dir: projectDir, defaultBranch: 'main' });
    await git.add({ fs, dir: projectDir, filepath: '.' });
    await git.commit({
      fs,
      dir: projectDir,
      message: 'Initial project',
      author: { name: 'Author', email: 'author@closure.local' },
    });
    // Dirty a chapter file so safety-anchor commit has staged changes to commit
    writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), '大水冲垮了北石桥。', 'utf-8');
    const result = await runAtlasPostWriteAutoReflow({
      projectPath: projectDir,
      projectId,
      actorId: 'sync-auto',
      episodeId: 'ep-1',
      chapterId: 'ch-1',
      locationObjectId: 'city-main',
      summaryHint: '第1章洪水冲垮北石桥',
      storyChange: {
        operationId: 'op-auto-bridge-destroy',
        descriptors: [
          {
            kind: 'destroy_or_seal',
            targetCollection: 'objects',
            targetId: 'bridge-north',
            expectedVersion: 0,
            mode: 'destroy',
            reason: '洪水冲垮北石桥',
          },
        ],
        eventRef: { authority: 'closure:world-patch', id: 'patch-bridge-1' },
        qualificationRef: { authority: 'closure:actual-ordinal', id: 'ann-1' },
      },
      review: makeNoImpactReview(),
    });
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.applied).toBe(true);
    expect(result.revision).toBe(seeded.revision + 1);
    expect(result.reviewStatus).toBe('qualified-no-impact');

    // Step 2 evidence: instant .orison/history/maps/atlas.json snapshot preserves exact pre-edit bytes!
    expect(result.backup.localSnapshot.captured).toBe(true);
    expect(result.backup.localSnapshot.snapshotPath).toBeTruthy();
    expect(readFileSync(result.backup.localSnapshot.snapshotPath!, 'utf-8')).toBe(beforeBytes);
    const historyDir = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'history',
      'maps',
      'atlas.json',
    );
    expect(readdirSync(historyDir).some((f) => f.endsWith('.json'))).toBe(true);

    // Step 2 evidence: Git safety-anchor commit was created BEFORE mutation via createAtlasSafetyAnchorCheckpoint!
    expect(result.backup.gitCheckpoint.committed).toBe(true);
    expect(result.backup.gitCheckpoint.message).toContain('[安全锚点·地图]');
    expect(result.backup.gitCheckpoint.atlasAnchorMarker?.committed).toBe(true);
    expect(getLatestAtlasSafetyAnchorMarker(projectDir)?.headOid).toBe(
      result.backup.gitCheckpoint.oid,
    );

    // Step 3 evidence: maps/atlas.json landed story_change formally & storyProjection reflects destroyed state
    const afterDoc = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), projectId);
    expect(afterDoc.status).toBe('ok');
    if (afterDoc.status === 'ok') {
      expect(afterDoc.workspace.revision).toBe(seeded.revision + 1);
      const projected = await projectAtlasStory(
        afterDoc.workspace,
        { projectId },
        {
          qualifyEvent: async () => ({
            status: 'apply',
            point: '1',
            sourceVersions: [{ authority: 'closure:world-patch', id: 'patch-bridge-1' }],
            diagnostics: [],
          }),
          charge: () => undefined,
          assertCurrent: async () => undefined,
        },
      );
      expect(projected.workspace.objects['bridge-north'].properties?.storyState).toBe('destroyed');
    }

    // Conflict inbox must stay completely empty on clean auto-land!
    expect(readAtlasSyncConflictInbox(projectDir).openCount).toBe(0);
  });

  it('AuthorLock collision skips disk write and queues non-blocking author-lock item in AtlasSyncConflictInbox', async () => {
    const { projectDir, projectId } = makeTempProject('Auto Reflow AuthorLock');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');
    const result = await runAtlasPostWriteAutoReflow({
      projectPath: projectDir,
      projectId,
      actorId: 'sync-auto',
      episodeId: 'ep-2',
      locationObjectId: 'city-main',
      summaryHint: '尝试改写锁定禁地状态',
      storyChange: {
        operationId: 'op-auto-locked',
        descriptors: [
          {
            kind: 'update_object_state',
            objectId: 'vault-locked',
            expectedVersion: 0,
            state: 'opened',
          },
        ],
        eventRef: { authority: 'closure:world-patch', id: 'patch-vault-1' },
        qualificationRef: { authority: 'closure:actual-ordinal', id: 'ann-2' },
      },
      review: makeNoImpactReview(),
    });
    expect(result.status).toBe('deferred-to-conflict-inbox');
    if (result.status !== 'deferred-to-conflict-inbox') return;
    expect(result.reason).toBe('author-lock');
    expect(result.conflictItem.lockedTargetIds).toContain('vault-locked');
    expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);
    const inbox = readAtlasSyncConflictInbox(projectDir);
    expect(inbox.openCount).toBe(1);
    expect(inbox.items[0].reason).toBe('author-lock');

    // Resolve and clear closed items
    const resolved = await resolveAtlasSyncConflict(projectDir, {
      conflictId: result.conflictItem.id,
      resolution: 'dismissed',
      note: '作者确认保持手绘锁定',
    });
    expect(resolved.openCount).toBe(0);
    expect(resolved.item?.status).toBe('dismissed');
    const cleared = await clearAtlasSyncConflicts(projectDir, { onlyClosed: true });
    expect(cleared.clearedCount).toBe(1);
    expect(readAtlasSyncConflictInbox(projectDir, { status: 'all' }).totalCount).toBe(0);
  });

  it('hard plot conflict from atlas_sync_review skips disk write and persists anchors in AtlasSyncConflictInbox', async () => {
    const { projectDir, projectId } = makeTempProject('Auto Reflow Plot Conflict');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');
    const result = await runAtlasPostWriteAutoReflow({
      projectPath: projectDir,
      projectId,
      actorId: 'sync-auto',
      episodeId: 'ep-3',
      chapterId: 'ch-3',
      locationObjectId: 'city-main',
      summaryHint: '第3章标记北石桥完好',
      storyChange: {
        operationId: 'op-auto-conflict',
        descriptors: [
          {
            kind: 'update_object_state',
            objectId: 'bridge-north',
            expectedVersion: 0,
            state: 'rebuilt',
          },
        ],
        eventRef: { authority: 'closure:world-patch', id: 'patch-conflict-1' },
        qualificationRef: { authority: 'closure:actual-ordinal', id: 'ann-3' },
      },
      review: makeHardConflictReview('bridge-north'),
    });
    expect(result.status).toBe('deferred-to-conflict-inbox');
    if (result.status !== 'deferred-to-conflict-inbox') return;
    expect(result.reason).toBe('hard-plot-conflict');
    expect(result.reviewStatus).toBe('impact');
    expect(result.conflictItem.findings).toHaveLength(1);
    expect(result.conflictItem.findings[0].anchors?.[0]?.chapterId).toBe('ch-1');
    expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);
  });

  it('batch auto-reflow lands clean candidates and isolates locked candidates without aborting the batch', async () => {
    const { projectDir, projectId } = makeTempProject('Auto Reflow Batch');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const batch = await runAtlasPostWriteCandidateBatchAutoReflow({
      projectPath: projectDir,
      projectId,
      episodeId: 'ep-4',
      chapterId: 'ch-4',
      review: makeNoImpactReview(),
      candidates: [
        {
          locationObjectId: 'city-main',
          locationTitle: '青云主城',
          subjectId: 'subj-gate',
          path: '/state',
          patchSummary: '北城门战损',
          suggestedIntent: 'story_change',
          storyChangeDescriptor: {
            kind: 'update_object_state',
            objectId: 'gate-north',
            expectedVersion: 0,
            state: 'damaged',
          },
        },
        {
          locationObjectId: 'city-main',
          locationTitle: '青云主城',
          subjectId: 'subj-vault',
          path: '/state',
          patchSummary: '尝试改动锁定禁地',
          suggestedIntent: 'story_change',
          storyChangeDescriptor: {
            kind: 'update_object_state',
            objectId: 'vault-locked',
            expectedVersion: 0,
            state: 'breached',
          },
        },
        {
          locationObjectId: 'city-main',
          locationTitle: '青云主城',
          subjectId: 'subj-note',
          path: '/note',
          patchSummary: '自由文本备注（无几何）',
          suggestedIntent: 'design_revision',
        },
      ],
    });
    expect(batch.appliedCount).toBe(1);
    expect(batch.conflictCount).toBe(1);
    expect(batch.skippedCount).toBe(1);
    expect(batch.conflicts[0].reason).toBe('author-lock');
    expect(readAtlasSyncConflictInbox(projectDir).openCount).toBe(1);
    const disk = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), projectId);
    expect(disk.status).toBe('ok');
    if (disk.status === 'ok') {
      expect(disk.workspace.revision).toBe(seeded.revision + 1);
    }
  });

  it('uncertain review skips disk write and records review-uncertain conflict without throwing', async () => {
    const { projectDir, projectId } = makeTempProject('Auto Reflow Uncertain');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');
    const result = await runAtlasPostWriteAutoReflow({
      projectPath: projectDir,
      projectId,
      actorId: 'sync-auto',
      episodeId: 'ep-5',
      locationObjectId: 'city-main',
      summaryHint: '待核实的北城门改动',
      storyChange: {
        operationId: 'op-auto-uncertain',
        descriptors: [
          {
            kind: 'update_object_state',
            objectId: 'gate-north',
            expectedVersion: 0,
            state: 'fortified',
          },
        ],
        eventRef: { authority: 'closure:world-patch', id: 'patch-uncertain-1' },
        qualificationRef: { authority: 'closure:actual-ordinal', id: 'ann-5' },
      },
      review: {
        status: 'unknown',
        reason: 'coverage-incomplete',
        diagnostic: '存在未纳入审核的章节文件。',
      },
    });
    expect(result.status).toBe('deferred-to-conflict-inbox');
    if (result.status !== 'deferred-to-conflict-inbox') return;
    expect(result.reason).toBe('review-uncertain');
    expect(result.reviewStatus).toBe('unknown');
    expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);
    expect(readAtlasSyncConflictInbox(projectDir).openCount).toBe(1);
  });
});

describe('Wave 8 Stage 0 review fixes (B-1 / B-2 / M-2 / m-1 / m-2)', () => {
  it('B-1: atlasAcceptedCallSchema & atlasPreIOParentSchema accept bootstrap_workspace with exact key hash preservation', () => {
    const rawInput = { kind: 'bootstrap_workspace', title: '北境疆域图' } as const;
    const accepted = atlasAcceptedCall('atlas_operation', rawInput);
    expect(accepted.toolId).toBe('atlas_operation');
    expect(accepted.operationKind).toBe('bootstrap_workspace');
    expect(nativeSourceHash(accepted.acceptedInput)).toBe(nativeSourceHash(rawInput));
    expect(isAtlasBootstrapOperationInput(rawInput)).toBe(true);
    expect(isAtlasBootstrapOperationInput({ kind: 'bootstrap_workspace', unknownKey: 1 })).toBe(
      false,
    );
    expect(
      atlasAcceptedCallSchema.safeParse({
        toolId: 'atlas_operation',
        operationKind: 'generate',
        acceptedInput: rawInput,
      }).success,
    ).toBe(false);
    const sha = 'a'.repeat(64);
    const operation = { projectPath: '/proj', sessionId: 'sess-1', originalRequestId: 'req-1' };
    const occurrence = {
      kind: 'live-tool' as const,
      sourceMessageId: 'pi@1',
      callId: 'call-1',
      callIndex: 0,
      toolName: 'atlas_operation' as const,
    };
    const step = atlasStepSchema.parse({
      version: 1,
      role: 'atlas-authoring',
      enablingOperation: operation,
      enablingOccurrence: occurrence,
      enablingConversationId: 'conv-1',
      enablingRequestId: 'req-1',
      enablingAcceptedInputHash: nativeSourceHash(rawInput),
      childSessionId: 'atlas-child:1',
      childRequestId: 'child:atlas-child:1:1',
      invocationKey: 'atlas-step:1',
      attempt: 1,
      budgetRef: 'budget-1',
      budgetBlockHash: sha,
      assignmentHash: sha,
      nativeLineage: [operation],
      businessOwner: { sessionId: 'sess-1', conversationId: 'conv-1' },
    });
    const parsedParent = atlasPreIOParentSchema.parse({
      kind: 'native-atlas-tool-parent',
      version: 1,
      toolId: 'atlas_operation',
      operationKind: 'bootstrap_workspace',
      acceptedInput: rawInput,
      step,
      operation,
      occurrence,
      acceptedInputHash: nativeSourceHash(rawInput),
      projectId: 'proj-1',
      workId: 'work-1',
      actor: 'actor-1',
      conversationId: 'conv-child',
      submissionId: 1,
      inputEntryId: 2,
      generationTaskId: 3,
      toolTaskId: 4,
      parentBindingHash: sha,
      enclosing: { occurrenceKey: 'occ-1', producerHash: sha, manifestRevision: 'rev-1' },
      grantOwner: { sessionId: 'sess-1', conversationId: 'conv-1', originalRequestId: 'req-1' },
      approval: {
        revision: 1,
        questionEntryId: '10',
        answerEntryId: '11',
        stateHash: sha,
        questionHash: sha,
        answerHash: sha,
      },
      ancestryHash: sha,
    });
    expect(parsedParent.toolId).toBe('atlas_operation');
    expect(parsedParent.operationKind).toBe('bootstrap_workspace');
    expect(nativeSourceHash(parsedParent.acceptedInput)).toBe(nativeSourceHash(rawInput));
  });

  it('B-1: toolExecution & handleAtlasAgentOperation strictly refuse unauthorized bootstrap_workspace (no nativeTurn / discussion mode) without writing maps/atlas.json', async () => {
    const { projectDir } = makeTempProject('Bootstrap Gate Security');
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');

    // 1. handleToolExecute without nativeTurnReference -> rejected by workbench gate
    await expect(
      handleToolExecute({
        toolId: 'atlas_operation',
        params: { kind: 'bootstrap_workspace', title: '未授权草图' },
        projectDir,
        sessionId: 'sess-unauth',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('workbench-effect-native-operation-required');
    expect(existsSync(atlasPath)).toBe(false);

    // 2. handleToolExecute with nativeTurnReference in discussion mode (assertNativeWorkbenchEffect rejects) -> strictly rejected
    const origAssert = nativeDialoguePorts.assertNativeWorkbenchEffect;
    const origPrepare = nativeDialoguePorts.prepareNativeWorkbenchEffect;
    try {
      nativeDialoguePorts.assertNativeWorkbenchEffect = vi.fn(async () => {
        throw new Error('admission-authority(policy-denied): workbench-discussion');
      });
      nativeDialoguePorts.prepareNativeWorkbenchEffect = vi.fn(async () => undefined);
      const nativeTurnReference = {
        sessionId: 'sess-discuss',
        originalRequestId: 'req-discuss-1',
        toolOccurrence: {
          kind: 'live-tool' as const,
          sourceMessageId: 'pi@1',
          callId: 'call-boot-1',
          callIndex: 0,
          toolName: 'atlas_operation',
        },
      };

      await expect(
        handleToolExecute({
          toolId: 'atlas_operation',
          params: { kind: 'bootstrap_workspace', title: '讨论态禁止写盘' },
          projectDir,
          sessionId: 'sess-discuss',
          abort: new AbortController().signal,
          nativeTurnReference,
        }),
      ).rejects.toThrow('workbench-discussion');
      expect(existsSync(atlasPath)).toBe(false);

      // 3. Direct handleAtlasAgentOperation with nativeTurnReference MUST NOT swallow missing root gate / live owner and write disk!
      await expect(
        handleAtlasAgentOperation({
          params: { kind: 'bootstrap_workspace', title: '直接调用也须鉴权' },
          projectDir,
          sessionId: 'sess-discuss',
          abort: new AbortController().signal,
          nativeTurnReference,
        }),
      ).rejects.toThrow();
      expect(existsSync(atlasPath)).toBe(false);

      // 4. Non-bootstrap atlas_operation (e.g. generate) still strictly requires root gate / held native owner
      await expect(
        handleToolExecute({
          toolId: 'atlas_operation',
          params: { kind: 'undo', baseRevision: 0, targetOperationId: 'op-x' },
          projectDir,
          sessionId: 'sess-discuss',
          abort: new AbortController().signal,
          nativeTurnReference,
        }),
      ).rejects.toThrow(
        /native-original-request-live-owner-unavailable|atlas-operation-root-gate-required/,
      );
    } finally {
      nativeDialoguePorts.assertNativeWorkbenchEffect = origAssert;
      nativeDialoguePorts.prepareNativeWorkbenchEffect = origPrepare;
    }
  });

  it('B-2: atlas_edit(intent="story_change") omitting preconditions & deltas preserves exact nativeSourceHash and compiles command cleanly', () => {
    const projectId = 'proj-b2-hash';
    const workspace = seedCityWorkspace(projectId);
    const rawParams = {
      intent: 'story_change' as const,
      baseRevision: workspace.revision,
      descriptors: [
        {
          kind: 'update_object_state' as const,
          objectId: 'gate-north',
          expectedVersion: 0,
          state: 'fortified',
        },
      ],
      eventRef: { authority: 'closure:world-patch', id: 'evt-b2' },
      qualificationRef: { authority: 'closure:actual-ordinal', id: 'qual-b2' },
    };

    const parsed = atlasAgentParamsSchema.parse(rawParams);
    const accepted = atlasAcceptedCall('atlas_edit', rawParams);

    expect('preconditions' in parsed).toBe(false);
    expect('deltas' in parsed).toBe(false);
    expect(nativeSourceHash(accepted.acceptedInput)).toBe(nativeSourceHash(parsed));
    expect(nativeSourceHash(parsed)).toBe(nativeSourceHash(rawParams));

    const command = buildAtlasCommandFromAgentParams(workspace, parsed, {
      operationId: 'op-b2-story-change',
      projectId,
      actorId: 'ai-writer',
      actorKind: 'ai',
    });
    expect(command.intent).toBe('story_change');
    expect(command.preconditions).toEqual([]);
    expect(command.deltas).toEqual([]);
    expect(command.storyPatches).toHaveLength(1);
    expect(command.storyPatches?.[0].id).toBe('gate-north');
  });

  it('M-2: fail-closed when no semantic reviewer is provided (direct batch & registration bridge), while consuming caller review & lightweight shapes', async () => {
    const { projectDir, projectId } = makeTempProject('M2 Fail Closed');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');

    const candidate = {
      locationObjectId: 'city-main',
      locationTitle: '青云主城',
      subjectId: 'subj-gate',
      path: '/state',
      patchSummary: '北城门状态变化',
      suggestedIntent: 'story_change' as const,
      proposedDelta: { collection: 'objects' as const, note: '北城门状态变化' },
      storyChangeDescriptor: {
        kind: 'update_object_state' as const,
        objectId: 'gate-north',
        expectedVersion: 0,
        state: 'besieged',
      },
    };

    // 1. Batch without caller review and without registered reviewer -> fail-closed to conflict inbox!
    const noReviewBatch = await runAtlasPostWriteCandidateBatchAutoReflow({
      projectPath: projectDir,
      projectId,
      episodeId: 'ep-m2-1',
      candidates: [candidate],
    });
    expect(noReviewBatch.appliedCount).toBe(0);
    expect(noReviewBatch.conflictCount).toBe(1);
    expect(noReviewBatch.conflicts[0].reason).toBe('review-uncertain');
    expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);

    // 2. Registration bridge without reviewer -> MUST fail-closed (no allowStructuralOnlyWithoutSemanticReview bypass!)
    const disposeWorkspaceIpc = registerAtlasWorkspaceIpc({
      getMainWindow: () => null,
      rendererDocumentUrl: 'file:///test/index.html',
    });
    try {
      const bridge = getPostAcceptAtlasAutoReflowHandler();
      expect(bridge).toBeDefined();
      const bridgeNoReview = await bridge!({
        projectPath: projectDir,
        episodeId: 'ep-m2-2',
        workspaceRevision: seeded.revision,
        candidates: [candidate],
      });
      expect(bridgeNoReview.appliedCount).toBe(0);
      expect(bridgeNoReview.conflictCount).toBe(1);
      expect(bridgeNoReview.conflicts[0].reason).toBe('review-uncertain');
      expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);

      // 3. Lightweight impact shape from caller review -> intercepts as hard-plot-conflict
      const bridgeImpact = await bridge!({
        projectPath: projectDir,
        episodeId: 'ep-m2-3',
        workspaceRevision: seeded.revision,
        candidates: [candidate],
        review: async () => ({
          status: 'impact',
          summary: '与前文北城门早已撤防的设定冲突',
          findings: [
            {
              code: 'old-plot-conflict',
              target: { collection: 'objects', id: 'gate-north' },
              message: '第 1 章已写明北城门守军撤空',
            },
          ],
        }),
      });
      expect(bridgeImpact.appliedCount).toBe(0);
      expect(bridgeImpact.conflictCount).toBe(1);
      expect(bridgeImpact.conflicts[0].reason).toBe('hard-plot-conflict');
      expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);

      // 4. Caller review takes priority over global registered reviewer & accepts lightweight `{ status: 'no-impact' }`
      const fallbackSpy = vi.fn(async () => ({
        status: 'unknown' as const,
        reason: 'model-uncertain' as const,
        diagnostic: 'should not be called when caller provides review',
      }));
      setAtlasSyncSemanticReviewer(fallbackSpy);
      const bridgeClean = await bridge!({
        projectPath: projectDir,
        episodeId: 'ep-m2-4',
        workspaceRevision: seeded.revision,
        candidates: [candidate],
        review: async () => ({ status: 'no-impact', summary: '无前后文硬矛盾' }),
      });
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(bridgeClean.appliedCount).toBe(1);
      expect(bridgeClean.conflictCount).toBe(0);
    } finally {
      disposeWorkspaceIpc();
    }
  });

  it('m-1: registerAtlasSyncConflictInboxIpc mounts and cleans up all 3 conflict inbox IPC channels', async () => {
    const { ipcMain } = await import('electron');
    vi.mocked(ipcMain.handle).mockClear();
    vi.mocked(ipcMain.removeHandler).mockClear();
    const dispose = registerAtlasSyncConflictInboxIpc({
      getMainWindow: () => null,
      rendererDocumentUrl: 'file:///test/index.html',
    });
    const registeredChannels = vi
      .mocked(ipcMain.handle)
      .mock.calls.map((c) => c[0])
      .sort();
    expect(registeredChannels).toEqual([
      'atlas:sync-conflicts-clear',
      'atlas:sync-conflicts-list',
      'atlas:sync-conflicts-resolve',
    ]);
    dispose();
    const removedChannels = vi
      .mocked(ipcMain.removeHandler)
      .mock.calls.map((c) => c[0])
      .sort();
    expect(removedChannels).toEqual([
      'atlas:sync-conflicts-clear',
      'atlas:sync-conflicts-list',
      'atlas:sync-conflicts-resolve',
    ]);
  });

  it('m-2: inspectAtlasCommandAuthorLocks catches feature remove on locked layer, locked host object, or locked feature', async () => {
    const { projectDir, projectId } = makeTempProject('M2 Feature Remove Lock');
    const base = seedCityWorkspace(projectId);
    const seedFeaturesCmd = makeAtlasCommand(
      base,
      {
        operationId: 'op-seed-locked-features',
        projectId,
        actor: { id: 'author-1', kind: 'author' },
      },
      [
        {
          op: 'put',
          collection: 'layers',
          id: 'layer-locked',
          value: {
            layerId: 'layer-locked',
            version: 0,
            mapId: 'map-main',
            title: '作者锁定图层',
            order: 1,
            visible: true,
            locked: false,
          },
        },
        {
          op: 'put',
          collection: 'features',
          id: 'feat-on-locked-layer',
          value: {
            featureId: 'feat-on-locked-layer',
            version: 0,
            mapId: 'map-main',
            layerId: 'layer-locked',
            objectId: 'gate-north',
            presentation: {},
          },
        },
        {
          op: 'put',
          collection: 'features',
          id: 'feat-on-locked-object',
          value: {
            featureId: 'feat-on-locked-object',
            version: 0,
            mapId: 'map-main',
            layerId: 'layer-base',
            objectId: 'vault-locked',
            presentation: {},
          },
        },
      ],
    );
    const step1 = applyAtlasCommand(base, seedFeaturesCmd);
    expect(step1.receipt.status).toBe('applied');
    const lockLayerCmd = makeAtlasCommand(
      step1.workspace,
      { operationId: 'op-lock-layer', projectId, actor: { id: 'author-1', kind: 'author' } },
      [
        {
          op: 'put',
          collection: 'layers',
          id: 'layer-locked',
          value: {
            ...step1.workspace.layers['layer-locked'],
            locked: true,
          },
        },
      ],
    );
    const step2 = applyAtlasCommand(step1.workspace, lockLayerCmd);
    expect(step2.receipt.status).toBe('applied');
    const ws = step2.workspace;

    const removeLockedLayerFeat = makeAtlasCommand(
      ws,
      { operationId: 'op-rm-layer-feat', projectId, actor: { id: 'ai-1', kind: 'ai' } },
      [{ op: 'remove', collection: 'features', id: 'feat-on-locked-layer' }],
    );
    expect(inspectAtlasCommandAuthorLocks(ws, removeLockedLayerFeat)).toContain('layer-locked');

    const removeLockedObjFeat = makeAtlasCommand(
      ws,
      { operationId: 'op-rm-obj-feat', projectId, actor: { id: 'ai-1', kind: 'ai' } },
      [{ op: 'remove', collection: 'features', id: 'feat-on-locked-object' }],
    );
    expect(inspectAtlasCommandAuthorLocks(ws, removeLockedObjFeat)).toContain('vault-locked');

    // Feature carrying its own locks metadata is also caught on remove
    const wsWithDirectLockedFeature = {
      ...ws,
      features: {
        ...ws.features,
        'feat-direct-lock': {
          featureId: 'feat-direct-lock',
          version: 0,
          mapId: 'map-main',
          layerId: 'layer-base',
          objectId: 'gate-north',
          presentation: {},
          locks: [{ ownerId: 'author-1', reason: '手绘标注锁定' }],
        },
      },
    } as unknown as AtlasWorkspace;
    const removeDirectLockedFeat = makeAtlasCommand(
      wsWithDirectLockedFeature,
      { operationId: 'op-rm-direct-feat', projectId, actor: { id: 'ai-1', kind: 'ai' } },
      [{ op: 'remove', collection: 'features', id: 'feat-direct-lock' }],
    );
    expect(
      inspectAtlasCommandAuthorLocks(wsWithDirectLockedFeature, removeDirectLockedFeat),
    ).toContain('feat-direct-lock');

    // End-to-end auto-reflow blocks deleting feature on locked layer and records author-lock conflict
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(ws), 'utf-8');
    const beforeBytes = readFileSync(atlasPath, 'utf-8');

    const reflowRes = await runAtlasPostWriteAutoReflow({
      projectPath: projectDir,
      projectId,
      actorId: 'ai-1',
      command: removeLockedLayerFeat,
      review: { status: 'no-impact' },
    });
    expect(reflowRes.status).toBe('deferred-to-conflict-inbox');
    if (reflowRes.status === 'deferred-to-conflict-inbox') {
      expect(reflowRes.reason).toBe('author-lock');
      expect(reflowRes.conflictItem.lockedTargetIds).toContain('layer-locked');
    }
    expect(readFileSync(atlasPath, 'utf-8')).toBe(beforeBytes);
  });
});

const TINY_VALID_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('Wave 8B Batch 8B.2: update_territory_control reflow, locationLifecycle inspection & atlasEcosystemIpc', () => {
  it('auto-reflow refreshes expectedVersion and lands update_territory_control story_change cleanly', async () => {
    const { projectDir, projectId } = makeTempProject('Territory Control Reflow');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    const atlasPath = path.join(projectDir, 'maps', 'atlas.json');
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(seeded), 'utf-8');

    const batch = await runAtlasPostWriteCandidateBatchAutoReflow({
      projectPath: projectDir,
      projectId,
      episodeId: 'ep-12',
      chapterId: 'ch-12',
      review: makeNoImpactReview(),
      candidates: [
        {
          locationObjectId: 'city-main',
          locationTitle: '青云主城',
          subjectId: 'org-black-lotus',
          path: '/territory',
          patchSummary: '第12章黑莲教攻陷青云主城',
          suggestedIntent: 'story_change',
          storyChangeDescriptor: {
            kind: 'update_territory_control',
            objectId: 'city-main',
            expectedVersion: 99, // Stale version intentionally supplied to verify refreshDescriptorExpectedVersion
            controllingFactionId: 'org-black-lotus',
            controlStatus: 'fallen',
            territoryColor: '--atlas-faction-1-fill',
            reason: '城破易主',
          },
        },
      ],
    });

    expect(batch.appliedCount).toBe(1);
    expect(batch.conflictCount).toBe(0);

    const snapshot = await readAtlasProjectSnapshot(projectDir);
    expect(snapshot.hasAtlas).toBe(true);
    const overlay = snapshot.territoryOverlays.find((o) => o.objectId === 'city-main');
    expect(overlay).toMatchObject({
      controllingFactionId: 'org-black-lotus',
      controlStatus: 'fallen',
      reason: '城破易主',
    });
  });

  it('inspectLocationCardChangesForAtlas returns unambiguous suggestions and unmapped location cards safely', () => {
    const { projectDir, projectId } = makeTempProject('Location Inspection');
    const cards = [
      { id: 'loc-city', name: '青云主城', type: 'location', status: 'active' },
      { id: 'loc-new', name: '新秘境', type: 'location', status: 'active' },
    ];

    // 0-map graceful result
    const beforeAtlas = inspectLocationCardChangesForAtlas(projectDir, cards, { projectId });
    expect(beforeAtlas.hasAtlas).toBe(false);
    expect(beforeAtlas.unboundLocationCardIds).toEqual(['loc-city', 'loc-new']);

    // With seeded atlas -> matches '青云主城' by exact title, flags '新秘境' as unmapped
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    atomicWriteFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(seeded),
      'utf-8',
    );

    const afterAtlas = inspectLocationCardChangesForAtlas(projectDir, cards, { projectId });
    expect(afterAtlas.hasAtlas).toBe(true);
    expect(afterAtlas.suggestions).toHaveLength(1);
    expect(afterAtlas.suggestions[0]).toMatchObject({
      locationId: 'loc-city',
      objectId: 'city-main',
      matchReason: 'exact-title',
    });
    expect(afterAtlas.unboundLocationCardIds).toEqual(['loc-new']);
    expect(afterAtlas.promptMessage).toContain('自动绑定');
  });

  it('supports full atlasEcosystem lifecycle: 0-map snapshot -> bootstrap -> placements/collision/metrics/continuity -> adoptAssetAsBaseImage & path guard', async () => {
    const { projectDir, projectId } = makeTempProject('Atlas Ecosystem Full');
    const doc = createEmptyProjectDocument('Atlas Ecosystem Full') as unknown as Record<
      string,
      unknown
    >;
    (doc.meta as Record<string, unknown>).project_id = projectId;
    doc.asset_cards = [
      {
        id: 'loc-frost',
        name: '寒霜城',
        type: 'location',
        status: 'active',
        basics: { type: '城市', region: '北境' },
      },
      {
        id: 'loc-pass',
        name: '霜风关',
        type: 'location',
        status: 'active',
        basics: { type: '关卡', region: '北境' },
      },
      {
        id: 'loc-valley',
        name: '断魂谷',
        type: 'location',
        status: 'active',
        basics: { type: '峡谷', region: '北境' },
      },
      {
        id: 'loc-capital',
        name: '玄京',
        type: 'location',
        status: 'active',
        basics: { type: '都城', region: '中州' },
      },
      {
        id: 'char-hero',
        name: '林渊',
        type: 'character',
        status: 'active',
        basics: { functionalRole: '主角' },
      },
      {
        id: 'char-rival',
        name: '血煞长老',
        type: 'character',
        status: 'active',
        basics: { functionalRole: '宿敌' },
      },
    ];
    doc.relationship_graph = {
      nodes: [
        { id: 'n-loc-frost', label: '寒霜城', assetCardId: 'loc-frost', type: 'location' },
        { id: 'n-loc-pass', label: '霜风关', assetCardId: 'loc-pass', type: 'location' },
        { id: 'n-loc-valley', label: '断魂谷', assetCardId: 'loc-valley', type: 'location' },
        { id: 'n-loc-cap', label: '玄京', assetCardId: 'loc-capital', type: 'location' },
        { id: 'n-hero', label: '林渊', assetCardId: 'char-hero', type: 'character' },
        { id: 'n-rival', label: '血煞长老', assetCardId: 'char-rival', type: 'character' },
      ],
      edges: [
        {
          id: 'e-loc-1',
          from: 'n-loc-frost',
          to: 'n-loc-pass',
          relationType: 'custom',
          label: '驿道',
          direction: 'symmetric',
        },
        {
          id: 'e-loc-2',
          from: 'n-loc-pass',
          to: 'n-loc-valley',
          relationType: 'custom',
          label: '山道',
          direction: 'symmetric',
        },
        {
          id: 'e-loc-3',
          from: 'n-loc-valley',
          to: 'n-loc-cap',
          relationType: 'custom',
          label: '官道',
          direction: 'symmetric',
        },
        {
          id: 'e-riv',
          from: 'n-hero',
          to: 'n-rival',
          relationType: 'rivalry',
          label: '死敌追杀',
          direction: 'symmetric',
        },
      ],
      version: 1,
      updatedBy: 'user',
    };
    doc.scene_graph = {
      lines: [
        {
          id: 'line-main',
          name: '主线',
          topology_role: 'converging',
          displacement: 'none',
          visibility: { status: 'open' },
        },
      ],
      nodes: [
        {
          id: 'sc-1',
          title: '寒霜城启程',
          lineTags: ['line-main'],
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'normal',
          assetRefs: ['char-hero', 'loc-frost'],
        },
        {
          id: 'sc-2',
          title: '瞬抵玄京',
          lineTags: ['line-main'],
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 1 },
          role: 'normal',
          assetRefs: ['char-hero', 'loc-capital'],
        },
      ],
      edges: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(projectDir, doc as unknown as Parameters<typeof saveProject>[1]);

    // 1. 0-map snapshot returns hasAtlas: false + unmappedLocations without crashing
    const emptySnap = await readAtlasProjectSnapshot(projectDir);
    expect(emptySnap.hasAtlas).toBe(false);
    expect(emptySnap.unmappedLocations).toHaveLength(4);
    expect(await computeProjectSpatialContinuityIssues(projectDir)).toEqual([]);

    // 2. Bootstrap topology map from all location cards
    const boot = await bootstrapAtlasFromProjectWork(projectDir, { mode: 'topology' });
    expect(boot.ok).toBe(true);
    expect(boot.createdCount).toBe(4);
    expect(boot.mapId).toBe('map-main');

    // 2b. Continuity check detects 3-hop same-storyTime travel conflict
    const continuityIssues = await computeProjectSpatialContinuityIssues(projectDir);
    expect(
      continuityIssues.some(
        (i) =>
          i.issueCode === 'spatial-travel-conflict' &&
          i.sceneId === 'sc-2' &&
          i.severity === 'warning',
      ),
    ).toBe(true);

    // 3. Seed WorldState placements + spatial-bound custom table if SQLite is usable
    if (sqliteUsable) {
      upsertWorldSubject(projectId, {
        id: 'char-hero',
        type: 'character',
        name: '林渊',
        sourceCardId: 'char-hero',
        firstSeenStoryTime: 1,
      });
      upsertWorldSubject(projectId, {
        id: 'char-rival',
        type: 'character',
        name: '血煞长老',
        sourceCardId: 'char-rival',
        firstSeenStoryTime: 1,
      });
      insertWorldSlice(
        projectId,
        { id: 'ep-1:1', storyTime: 1, title: '第一章', episodeId: 'ep-1' },
        [
          {
            subjectId: 'char-hero',
            path: '/location',
            op: 'replace',
            value: 'subject://loc-frost',
            axis: 'physical',
          },
          {
            subjectId: 'char-rival',
            path: '/location',
            op: 'replace',
            value: 'subject://loc-pass',
            axis: 'physical',
          },
        ],
        [],
        'derived',
      );
      upsertCustomWorldTable(
        projectId,
        {
          tableId: 'border_garrison',
          name: '边疆驻军',
          category: 'faction_economy',
          mode: 'multi_row',
          columns: [
            { key: 'id', label: '地点', type: 'text' },
            { key: 'garrison', label: '驻军', type: 'number', unit: '人' },
          ],
          spatialBinding: {
            enabled: true,
            locationColumnKey: 'id',
            overlayColumnKeys: ['garrison'],
            primaryMetricKey: 'garrison',
          },
        },
        [{ rowKey: 'loc-frost', values: { id: 'loc-frost', garrison: 4200 } }],
      );
    }

    const snap = await readAtlasProjectSnapshot(projectDir);
    expect(snap.hasAtlas).toBe(true);
    expect(snap.maps[0]?.viewKind).toBe('topology');
    expect(snap.locationBindings).toHaveLength(4);
    expect(snap.unmappedLocations).toHaveLength(0);
    if (sqliteUsable) {
      expect(snap.characterPlacements).toHaveLength(2);
      expect(snap.collisionAlerts).toHaveLength(1);
      expect(snap.collisionAlerts[0]?.hops).toBe(1);
      expect(snap.customTableLocationMetrics).toHaveLength(1);
      expect(snap.customTableLocationMetrics[0]?.primaryMetricValue).toBe(4200);
    }

    // 4. adoptProjectAssetAsBaseImage blocks path traversal outside project root
    const escapeAttempt = await adoptProjectAssetAsBaseImage(projectDir, {
      mapId: 'map-main',
      relativePath: '../escape.png',
    });
    expect(escapeAttempt.ok).toBe(false);

    // 5. adoptProjectAssetAsBaseImage accepts valid in-project PNG & writes managed asset
    mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
    const imgRel = 'assets/world-base.png';
    writeFileSync(path.join(projectDir, imgRel), Buffer.from(TINY_VALID_PNG_B64, 'base64'));
    const adopted = await adoptProjectAssetAsBaseImage(projectDir, {
      mapId: 'map-main',
      relativePath: imgRel,
      placement: { origin: { x: 0, y: 0 }, xAxis: { x: 1000, y: 0 }, yAxis: { x: 0, y: 800 } },
    });
    expect(adopted.ok).toBe(true);
    expect(adopted.assetId).toMatch(/^fileasset-[a-f0-9]{48}$/);
    expect(existsSync(path.join(projectDir, 'maps', 'assets', `${adopted.assetId}.png`))).toBe(
      true,
    );

    // 6. Register & dispose IPC channels cleanly
    const { ipcMain } = await import('electron');
    const dispose = registerAtlasEcosystemIpc({
      getMainWindow: () => null,
      rendererDocumentUrl: 'file:///index.html',
    });
    expect(ipcMain.handle).toHaveBeenCalledWith('atlas-ecosystem:snapshot', expect.any(Function));
    expect(ipcMain.handle).toHaveBeenCalledWith('atlas-ecosystem:bootstrap', expect.any(Function));
    expect(ipcMain.handle).toHaveBeenCalledWith(
      'atlas-ecosystem:continuity-issues',
      expect.any(Function),
    );
    expect(ipcMain.handle).toHaveBeenCalledWith(
      'atlas-ecosystem:adopt-base-image',
      expect.any(Function),
    );
    dispose();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith('atlas-ecosystem:snapshot');
    expect(ipcMain.removeHandler).toHaveBeenCalledWith('atlas-ecosystem:adopt-base-image');

    // 7. Minor-1: adoptProjectAssetAsBaseImage captured a localHistory snapshot before overwriting maps/atlas.json
    const atlasHistDir = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'history',
      'maps',
      'atlas.json',
    );
    expect(existsSync(atlasHistDir)).toBe(true);
    expect(readdirSync(atlasHistDir).some((f) => f.endsWith('.json'))).toBe(true);
  });

  it('Major-2: readAtlasProjectSnapshot isolates secret_author_only & masked rumored entities across fogBindings, hierarchyPath, trails, 1-hop collisions, territoryOverlays & customTableLocationMetrics', async () => {
    const { projectDir, projectId } = makeTempProject('Atlas Snapshot Fog Isolation');
    const doc = createEmptyProjectDocument('Atlas Snapshot Fog Isolation') as unknown as Record<
      string,
      unknown
    >;
    (doc.meta as Record<string, unknown>).project_id = projectId;
    doc.episode_outlines = [
      { id: 'ep-01', index: 0, title: '第一章', status: 'drafted' },
      { id: 'ep-02', index: 1, title: '第二章', status: 'drafted' },
      { id: 'ep-10', index: 9, title: '第十章', status: 'planned' },
    ];
    doc.asset_cards = [
      { id: 'loc-pub-a', name: '青云镇', type: 'location', status: 'active' },
      { id: 'loc-pub-b', name: '落日渡', type: 'location', status: 'active' },
      { id: 'loc-inn', name: '影阁地下总坛', type: 'location', status: 'active' },
      { id: 'loc-vault', name: '绝密地宫', type: 'location', status: 'active' },
      { id: 'org-shadow', name: '影阁暗盟', type: 'organization', status: 'active' },
      {
        id: 'char-hero',
        name: '林渊',
        type: 'character',
        status: 'active',
        basics: { functionalRole: '主角' },
      },
      {
        id: 'char-rival',
        name: '血煞长老',
        type: 'character',
        status: 'active',
        basics: { functionalRole: '宿敌' },
      },
      {
        id: 'char-ghost',
        name: '影卫',
        type: 'character',
        status: 'active',
        basics: { functionalRole: '配角' },
      },
    ];
    doc.relationship_graph = {
      nodes: [
        { id: 'n-hero', label: '林渊', assetCardId: 'char-hero', type: 'character' },
        { id: 'n-rival', label: '血煞长老', assetCardId: 'char-rival', type: 'character' },
      ],
      edges: [
        {
          id: 'e-riv',
          from: 'n-hero',
          to: 'n-rival',
          relationType: 'rivalry',
          label: '宿敌追杀',
          direction: 'symmetric',
        },
      ],
      version: 1,
      updatedBy: 'user',
    };
    saveProject(projectDir, doc as unknown as Parameters<typeof saveProject>[1]);

    const base = buildBootstrapAtlasWorkspace(projectId, 'author-1', '迷雾隔离图');
    const seeded = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        { operationId: 'op-seed-fog-snap', projectId, actor: { id: 'author-1', kind: 'author' } },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-region-secret',
            value: {
              objectId: 'obj-region-secret',
              version: 0,
              kind: 'region',
              title: '暗影秘域',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
              extensions: [
                {
                  namespace: 'closure:spatial-fog',
                  schemaVersion: 1,
                  payload: {
                    defaultVisibility: 'secret_author_only',
                    readerUnlockedAtEpisodeId: 'ep-10',
                  },
                },
              ],
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-pub-a',
            value: {
              objectId: 'obj-pub-a',
              version: 0,
              kind: 'settlement',
              title: '青云镇',
              locationId: 'loc-pub-a',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-pub-b',
            value: {
              objectId: 'obj-pub-b',
              version: 0,
              kind: 'settlement',
              title: '落日渡',
              locationId: 'loc-pub-b',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-inn',
            value: {
              objectId: 'obj-inn',
              version: 0,
              kind: 'building',
              title: '影阁地下总坛',
              locationId: 'loc-inn',
              domainId: 'domain-main',
              frameId: 'frame-main',
              parentObjectId: 'obj-region-secret',
              sourceRefs: [],
              adoption: 'adopted',
              properties: {
                storyState: 'active-hq',
                controllingFactionId: 'org-shadow',
                controlStatus: 'controlled',
                sealReason: '暗库重兵把守',
                territoryChangeReason: '秘盟掌控',
              },
              extensions: [
                {
                  namespace: 'closure:spatial-fog',
                  schemaVersion: 1,
                  payload: {
                    defaultVisibility: 'rumored',
                    surfaceFacadeTitle: '废弃客栈',
                    surfaceFacadeNote: '荒草丛生的旧客栈',
                    readerUnlockedAtEpisodeId: 'ep-10',
                    discoveredByCharacterIds: ['char-spy'],
                    linkedPromiseId: 'prom-shadow-hq',
                  },
                },
                {
                  namespace: 'closure:narrative-spatial',
                  schemaVersion: 1,
                  payload: {
                    mapTierRank: 4,
                    powerCeilingLabel: '金丹暗桩',
                    controllingFactionId: 'org-shadow',
                    controlStatus: 'controlled',
                    damageSummary: '暗道微损',
                    tacticalTraits: ['密道伏击'],
                  },
                },
              ],
            },
          },
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-vault',
            value: {
              objectId: 'obj-vault',
              version: 0,
              kind: 'room',
              title: '绝密地宫',
              locationId: 'loc-vault',
              domainId: 'domain-main',
              frameId: 'frame-main',
              parentObjectId: 'obj-region-secret',
              sourceRefs: [],
              adoption: 'adopted',
              extensions: [
                {
                  namespace: 'closure:spatial-fog',
                  schemaVersion: 1,
                  payload: {
                    defaultVisibility: 'secret_author_only',
                    readerUnlockedAtEpisodeId: 'ep-10',
                    linkedPromiseId: 'prom-vault',
                  },
                },
              ],
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-pub-inn',
            value: {
              connectionId: 'conn-pub-inn',
              version: 0,
              from: { objectId: 'obj-pub-a' },
              destination: { kind: 'object', objectId: 'obj-inn' },
              direction: 'bidirectional',
              passageKind: 'road',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'connections',
            id: 'conn-secret-only',
            value: {
              connectionId: 'conn-secret-only',
              version: 0,
              from: { objectId: 'obj-pub-a' },
              destination: { kind: 'object', objectId: 'obj-pub-b' },
              direction: 'bidirectional',
              passageKind: 'path',
              distance: { value: 3, unit: 'km' },
              sourceRefs: [],
              adoption: 'adopted',
              extensions: [
                {
                  namespace: 'closure:spatial-fog',
                  schemaVersion: 1,
                  payload: {
                    defaultVisibility: 'secret_author_only',
                    readerUnlockedAtEpisodeId: 'ep-10',
                  },
                },
              ],
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(seeded.receipt.status).toBe('applied');
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    atomicWriteFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(seeded.workspace),
      'utf-8',
    );

    if (sqliteUsable) {
      upsertWorldSubject(projectId, {
        id: 'char-hero',
        type: 'character',
        name: '林渊',
        sourceCardId: 'char-hero',
        firstSeenStoryTime: 1,
      });
      upsertWorldSubject(projectId, {
        id: 'char-rival',
        type: 'character',
        name: '血煞长老',
        sourceCardId: 'char-rival',
        firstSeenStoryTime: 1,
      });
      upsertWorldSubject(projectId, {
        id: 'char-ghost',
        type: 'character',
        name: '影卫',
        sourceCardId: 'char-ghost',
        firstSeenStoryTime: 1,
      });
      insertWorldSlice(
        projectId,
        { id: 'ep-01:1', storyTime: 1, title: '第一章', episodeId: 'ep-01' },
        [
          {
            subjectId: 'char-hero',
            path: '/location',
            op: 'replace',
            value: 'loc-vault',
            axis: 'physical',
          },
          {
            subjectId: 'char-ghost',
            path: '/location',
            op: 'replace',
            value: 'loc-vault',
            axis: 'physical',
          },
        ],
        [],
        'derived',
      );
      insertWorldSlice(
        projectId,
        { id: 'ep-01:2', storyTime: 2, title: '第一章中', episodeId: 'ep-01' },
        [
          {
            subjectId: 'char-hero',
            path: '/location',
            op: 'replace',
            value: 'loc-inn',
            axis: 'physical',
          },
        ],
        [],
        'derived',
      );
      insertWorldSlice(
        projectId,
        { id: 'ep-02:3', storyTime: 3, title: '第二章', episodeId: 'ep-02' },
        [
          {
            subjectId: 'char-hero',
            path: '/location',
            op: 'replace',
            value: 'loc-pub-a',
            axis: 'physical',
          },
          {
            subjectId: 'char-rival',
            path: '/location',
            op: 'replace',
            value: 'loc-pub-b',
            axis: 'physical',
          },
        ],
        [],
        'derived',
      );
      upsertCustomWorldTable(
        projectId,
        {
          tableId: 'garrison_tbl',
          name: '驻军表',
          category: 'faction_economy',
          mode: 'multi_row',
          columns: [
            { key: 'id', label: '地点', type: 'text' },
            { key: 'garrison', label: '驻军', type: 'number', unit: '人' },
          ],
          spatialBinding: {
            enabled: true,
            locationColumnKey: 'id',
            overlayColumnKeys: ['garrison'],
            primaryMetricKey: 'garrison',
          },
        },
        [
          { rowKey: 'loc-pub-a', values: { id: 'loc-pub-a', garrison: 1200 } },
          { rowKey: 'loc-inn', values: { id: 'loc-inn', garrison: 9999 } },
          { rowKey: 'loc-vault', values: { id: 'loc-vault', garrison: 8888 } },
        ],
      );
    }

    // Reader view at chapter 2 (before ep-10 unlock): strict isolation!
    const readerSnap = await readAtlasProjectSnapshot(projectDir, {
      viewpoint: 'reader',
      asOfChapterOrdinal: 2,
    });
    expect(readerSnap.hasAtlas).toBe(true);
    const innBinding = readerSnap.locationBindings.find((b) => b.objectId === 'obj-inn');
    expect(innBinding).toBeDefined();
    expect(innBinding?.title).toBe('废弃客栈');
    expect(innBinding?.hierarchyPath).toEqual(['废弃客栈']);
    expect(innBinding?.parentObjectId).toBeUndefined();
    expect(innBinding?.storyState).toBeUndefined();
    expect(innBinding?.damageSummary).toBeUndefined();
    expect(innBinding?.controllingFactionId).toBeUndefined();
    expect(innBinding?.controlStatus).toBeUndefined();
    expect(innBinding?.linkedPromiseId).toBeUndefined();
    expect(innBinding?.powerCeilingLabel).toBeUndefined();
    expect(innBinding?.tacticalTraits).toBeUndefined();
    expect(readerSnap.territoryOverlays.find((t) => t.objectId === 'obj-inn')).toBeUndefined();
    expect(
      readerSnap.fogBindings.some(
        (f) =>
          f.targetId === 'obj-vault' ||
          f.targetId === 'obj-region-secret' ||
          f.targetId === 'conn-secret-only',
      ),
    ).toBe(false);
    const innFog = readerSnap.fogBindings.find((f) => f.targetId === 'obj-inn');
    expect(innFog?.targetTitle).toBe('废弃客栈');
    expect(innFog?.linkedPromiseId).toBeUndefined();
    expect(innFog?.discoveredByCharacterIds).toEqual([]);
    if (sqliteUsable) {
      expect(readerSnap.characterPlacements.some((p) => p.characterId === 'char-ghost')).toBe(
        false,
      );
      const heroPlacement = readerSnap.characterPlacements.find(
        (p) => p.characterId === 'char-hero',
      );
      expect(heroPlacement).toBeDefined();
      expect(heroPlacement?.trailObjectIds).not.toContain('obj-vault');
      expect(heroPlacement?.trailLocationTitles).toContain('废弃客栈');
      expect(heroPlacement?.trailLocationTitles).not.toContain('影阁地下总坛');
      expect(heroPlacement?.trailLocationTitles).not.toContain('绝密地宫');
      // 1-hop collision MUST NOT fire across hidden conn-secret-only!
      expect(readerSnap.collisionAlerts).toHaveLength(0);
      // Custom table metrics exclude both hidden obj-vault (8888) and masked obj-inn (9999)!
      expect(readerSnap.customTableLocationMetrics.map((m) => m.primaryMetricValue)).toEqual([
        1200,
      ]);
    }
    const serializedReader = JSON.stringify(readerSnap);
    for (const forbidden of [
      '影阁地下总坛',
      '暗影秘域',
      '绝密地宫',
      'conn-secret-only',
      '暗库重兵把守',
      '暗道微损',
      'org-shadow',
      'prom-shadow-hq',
      '9999',
      '8888',
    ]) {
      expect(serializedReader).not.toContain(forbidden);
    }

    // Author view still receives full omniscient state including 1-hop collision & overlays
    const authorSnap = await readAtlasProjectSnapshot(projectDir, {
      viewpoint: 'author',
      asOfChapterOrdinal: 2,
    });
    expect(authorSnap.locationBindings.find((b) => b.objectId === 'obj-inn')?.title).toBe(
      '影阁地下总坛',
    );
    expect(
      authorSnap.territoryOverlays.some(
        (t) => t.objectId === 'obj-inn' && t.controllingFactionId === 'org-shadow',
      ),
    ).toBe(true);
    expect(authorSnap.fogBindings.some((f) => f.targetId === 'conn-secret-only')).toBe(true);
    if (sqliteUsable) {
      expect(authorSnap.collisionAlerts).toHaveLength(1);
      expect(authorSnap.customTableLocationMetrics).toHaveLength(3);
    }
  });

  it('Major-7: atlasEcosystemIpc & syncAutoReflow enforce assertAtlasWriteGateOpen during active Git transition', async () => {
    const { projectDir, projectId } = makeTempProject('Atlas Write Gate Enforcement');
    const seeded = seedCityWorkspace(projectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    atomicWriteFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(seeded),
      'utf-8',
    );
    mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'assets', 'base.png'),
      Buffer.from(TINY_VALID_PNG_B64, 'base64'),
    );

    const owner = createNativeRestoreWriteOwner(
      { projectPath: projectDir, targetOid: '0'.repeat(40), actionId: 'test-atlas-gate-seal' },
      { projectPath: projectDir, assertCurrent() {} },
      { namespace: 'project', workId: 'work-gate', registryId: '00001' },
    );
    const gate = sealAtlasForGitTransition(owner, 'git-branch-switch');
    try {
      await expect(bootstrapAtlasFromProjectWork(projectDir, { mode: 'topology' })).rejects.toThrow(
        'atlas-writes-suspended-for-git-transition',
      );

      await expect(
        adoptProjectAssetAsBaseImage(projectDir, {
          mapId: 'map-main',
          relativePath: 'assets/base.png',
        }),
      ).rejects.toThrow('atlas-writes-suspended-for-git-transition');

      await expect(
        runAtlasPostWriteAutoReflow({
          projectPath: projectDir,
          projectId,
          actorId: 'sync-auto',
          storyChange: {
            operationId: 'op-blocked-by-gate',
            descriptors: [
              {
                kind: 'update_object_state',
                objectId: 'gate-north',
                expectedVersion: 0,
                state: 'damaged',
              },
            ],
            eventRef: { authority: 'closure:world-patch', id: 'p-gate' },
            qualificationRef: { authority: 'closure:actual-ordinal', id: 'q-gate' },
          },
          review: { status: 'no-impact' },
        }),
      ).rejects.toThrow('atlas-writes-suspended-for-git-transition');
    } finally {
      gate.release();
    }
  });

  it('rejects mismatched atlas projectId in readAtlasProjectSnapshot and registers self-writes before atomicWriteFileSync', async () => {
    // 1. Mismatched atlas.json projectId must be rejected by readAtlasProjectSnapshot
    const { projectDir, projectId } = makeTempProject('Atlas ProjectId Validation');
    const foreignProjectId = projectId === '99999' ? '99998' : '99999';
    const foreignAtlas = seedCityWorkspace(foreignProjectId);
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    atomicWriteFileSync(
      path.join(projectDir, 'maps', 'atlas.json'),
      serializeAtlasDocument(foreignAtlas),
      'utf-8',
    );

    await expect(readAtlasProjectSnapshot(projectDir)).rejects.toThrow(
      'atlas-ecosystem:corrupt-workspace:project-mismatch',
    );

    // 2. bootstrapAtlasFromProjectWork & adoptProjectAssetAsBaseImage registerSelfWrite BEFORE atomicWriteFileSync
    const { projectDir: freshDir } = makeTempProject('Atlas SelfWrite Ordering');
    mkdirSync(path.join(freshDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(freshDir, 'assets', 'base.png'),
      Buffer.from(TINY_VALID_PNG_B64, 'base64'),
    );

    const events: string[] = [];
    const recordSelfWrite = (p: string) => {
      events.push(`self:${path.resolve(p)}`);
    };
    const selfWriteSpy = vi
      .spyOn(projectWatcherMod, 'registerSelfWrite')
      .mockImplementation(recordSelfWrite);
    const { getL5CreativePorts, registerL5CreativePorts } = await import(
      '@closure/shell-core/core/l5CreativePorts'
    );
    const prevSelfWrite = getL5CreativePorts()?.registerSelfWrite;
    registerL5CreativePorts({ registerSelfWrite: recordSelfWrite });
    const prevOnWrite = atomicWriteHook.onWrite;
    atomicWriteHook.onWrite = (p: string) => {
      events.push(`write:${p}`);
    };
    try {
      const boot = await bootstrapAtlasFromProjectWork(freshDir, { mode: 'topology' });
      expect(boot.ok).toBe(true);
      const atlasPath = path.resolve(freshDir, 'maps', 'atlas.json');
      const bootSelfIdx = events.indexOf(`self:${atlasPath}`);
      const bootWriteIdx = events.indexOf(`write:${atlasPath}`);
      expect(bootSelfIdx).toBeGreaterThanOrEqual(0);
      expect(bootWriteIdx).toBeGreaterThan(bootSelfIdx);

      events.length = 0;
      const adopted = await adoptProjectAssetAsBaseImage(freshDir, {
        mapId: boot.mapId!,
        relativePath: 'assets/base.png',
      });
      expect(adopted.ok).toBe(true);
      const managedDest = path.resolve(freshDir, 'maps', 'assets', `${adopted.assetId}.png`);
      const destSelfIdx = events.indexOf(`self:${managedDest}`);
      const destWriteIdx = events.indexOf(`write:${managedDest}`);
      const atlasSelfIdx = events.indexOf(`self:${atlasPath}`);
      const atlasWriteIdx = events.indexOf(`write:${atlasPath}`);
      expect(destSelfIdx).toBeGreaterThanOrEqual(0);
      expect(destWriteIdx).toBeGreaterThan(destSelfIdx);
      expect(atlasSelfIdx).toBeGreaterThanOrEqual(0);
      expect(atlasWriteIdx).toBeGreaterThan(atlasSelfIdx);
    } finally {
      atomicWriteHook.onWrite = prevOnWrite;
      registerL5CreativePorts({ registerSelfWrite: prevSelfWrite });
      selfWriteSpy.mockRestore();
    }
  });
});
