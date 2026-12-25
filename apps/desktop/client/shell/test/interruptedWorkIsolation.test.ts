import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type InterruptedWorkItem,
  type Material,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const fixture = vi.hoisted(() => ({
  home: '',
  handle: vi.fn(),
  send: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  updateSessionStatus: vi.fn(),
  getSenderWatchedProjectDir: vi.fn((_senderId: number) => undefined as string | undefined),
  sessions: [] as Array<{
    id: string;
    projectPath: string;
    status: string;
    title?: string;
    sessionRole?: 'primary' | 'child';
    updatedAt?: number;
    messages?: Array<Record<string, unknown>>;
  }>,
  resumeBgTaskMock: vi.fn(async (taskId: string) => ({
    ok: true as const,
    taskId,
    childSessionId: `child-${taskId}`,
  })),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: { handle: fixture.handle },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    warn: fixture.warn,
    info: fixture.info,
    error: fixture.error,
    debug: vi.fn(),
  }),
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: fixture.getSenderWatchedProjectDir,
  setUnwatchProjectRunChecker: vi.fn(),
  consumeDeferredUnwatchHostClose: vi.fn(),
}));
vi.mock('../main/ipc/craftDistillNotify', () => ({
  sendCraftDistillProgress: vi.fn(),
}));
vi.mock('../main/ipc/deconNotify', () => ({
  sendDeconProgress: vi.fn(),
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  enrichSlotAssignment: (a: unknown) => a,
  resolveDefaultNativeModelRef: () => ({ keyId: 'k1', modelId: 'm1' }),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: { keyId: string; modelId: string }) => ({
    ...ref,
    protocol: 'openai-compatible',
    capability: 'text',
  }),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
  readTaskModelPools: vi.fn(() => undefined),
  readUserPreferencesFromDisk: vi.fn(() => ({})),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    updateSessionStatus: fixture.updateSessionStatus,
    createWorkflowRuntime: vi.fn(() => ({
      getSession: vi.fn((id: string, explicitProj?: string) => {
        const found = fixture.sessions.find(
          (s) => s.id === id && (!explicitProj || s.projectPath === explicitProj),
        );
        return found ? { ...found, messages: found.messages ?? [] } : undefined;
      }),
      listSessions: vi.fn((projPath?: string) => ({
        sessions: projPath
          ? fixture.sessions.filter((s) => s.projectPath === projPath)
          : fixture.sessions,
      })),
      streamMessage: vi.fn(async () => undefined),
      resumeBgTask: fixture.resumeBgTaskMock,
      cancelChapterOperation: vi.fn(async () => undefined),
      clearChainSnapshot: vi.fn(),
      abortRun: vi.fn(async () => true),
    })),
  };
});

import { getBgTaskRegistry } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { archiveProject, ensureProject } from '../main/db/projectRepository';
import { derivedRelPathForMaterial, upsertMaterialRow } from '../main/db/materialIndexer';
import {
  getCraftDistillLedger,
  setCraftDistillActiveActionId,
  upsertCraftDistillLedger,
} from '../main/db/closureCraftDistillRepository';
import { getDeconJob } from '../main/db/closure-decon';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  listInterruptedCraftDistills,
  reconcileOrphanCraftDistills,
  recoverInterruptedCraftDistills,
} from '../main/ipc/craftIpc';
import {
  listInterruptedDeconJobs,
  reconcileOrphanDeconJobs,
  recoverInterruptedDeconJobs,
} from '../main/ipc/deconIpc';
import { getProjectActiveRuns, registerAgentIpc } from '../main/ipc/agentIpc';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../main/runtime/piDurable/hostSchema';
import { createNativeChapterCheckpointStore } from '../main/runtime/piDurable/nativeChapterCheckpoint';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../main/runtime/piDurable/nativeSessionPresentationWitness';
import {
  listInterruptedChapterChainEntriesDetached,
  listInterruptedChapterChainsDetached,
} from '../main/runtime/piDurable/interruptedChapterChains';

registerAgentIpc(() => ({ webContents: { send: fixture.send } }) as unknown as BrowserWindow);

function getIpcHandler<T = (...args: unknown[]) => Promise<unknown>>(channel: string): T {
  const entry = fixture.handle.mock.calls.find(([c]) => c === channel);
  expect(entry, `Missing IPC handler for ${channel}`).toBeDefined();
  const fn = entry![1] as (...args: unknown[]) => Promise<unknown>;
  return ((ev: unknown, ...rest: unknown[]) => {
    if (ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)) {
      return fn(ev, ...rest);
    }
    const mainFrame = { isDestroyed: () => false };
    const senderId = (ev as { sender?: { id?: number } } | null | undefined)?.sender?.id ?? 1;
    return fn(
      { sender: { id: senderId, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame },
      ...rest,
    );
  }) as unknown as T;
}

let root = '';
let projectDirA = '';
let projectDirB = '';
let projectIdA = '';
let projectIdB = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'interrupted-work-isolation-')));
  fixture.home = root;
  projectDirA = path.join(root, 'project-alpha');
  projectDirB = path.join(root, 'project-beta');
  mkdirSync(path.join(projectDirA, 'materials', '.derived'), { recursive: true });
  mkdirSync(path.join(projectDirB, 'materials', '.derived'), { recursive: true });
  allowPath(root);
  allowPath(projectDirA);
  allowPath(projectDirB);

  saveProject(projectDirA, createEmptyProjectDocument('项目甲'));
  saveProject(projectDirB, createEmptyProjectDocument('项目乙'));

  // Write novel chapter metadata so interrupted chapter-chain titles resolve
  for (const [dir, id, title] of [
    [projectDirA, 'proj-alpha', '项目甲第一章 破雾'],
    [projectDirB, 'proj-beta', '项目乙第一章 惊雷'],
  ] as const) {
    writeFileSync(
      path.join(dir, 'project.yaml'),
      JSON.stringify({
        meta: { id, theme: title },
        episode_outlines: [{ id: 'ep1', index: 1, title }],
        novel: { chapters: [{ id: 'ch-001', sort_order: 0, title }] },
      }),
    );
  }

  projectIdA = ensureProject({
    name: '项目甲',
    type: 'novel',
    localFingerprint: projectDirA,
    path: projectDirA,
  }).projectId;
  projectIdB = ensureProject({
    name: '项目乙',
    type: 'novel',
    localFingerprint: projectDirB,
    path: projectDirB,
  }).projectId;

  fixture.send.mockClear();
  fixture.updateSessionStatus.mockClear();
  fixture.resumeBgTaskMock.mockClear();
  fixture.getSenderWatchedProjectDir.mockReset().mockReturnValue(undefined);
  fixture.sessions = [];
  getBgTaskRegistry().__clearForTest();
  for (const k of [...getProjectActiveRuns().keys()]) {
    (getProjectActiveRuns() as Map<string, unknown>).delete(k);
  }
});

afterEach(() => {
  closeDb();
  resetSqliteVecState();
  revokePath(projectDirA);
  revokePath(projectDirB);
  revokePath(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function seedMaterial(opts: {
  materialId: string;
  scope: 'project' | 'global';
  projectId?: string;
  projectDir?: string;
  name: string;
  text: string;
}): Material {
  const paraCount = Math.max(1, opts.text.split(/\n\s*\n/).length);
  const material: Material = {
    materialId: opts.materialId,
    scope: opts.scope,
    projectId: opts.scope === 'project' && opts.projectId ? opts.projectId : null,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    contentHash: `sha256:${'a'.repeat(64)}`,
    status: 'ready',
    chapters: [
      {
        index: 0,
        title: '第一章',
        charStart: 0,
        charEnd: opts.text.length,
        paraStart: 0,
        paraEnd: paraCount,
        confidence: 'high',
        method: 'none',
      },
    ],
    chunkSpans: [],
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: `materials/${opts.materialId}.txt`,
      via: 'builtin-text',
      extractor: 'builtin-text',
      ingestedAt: '2026-11-15T00:00:00Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: opts.text.length,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
  };
  if (opts.scope === 'global') {
    getDb()
      .prepare(
        `INSERT INTO closure_material
           (material_id, scope, project_id, kind, name, source_path, format,
            provenance_json, quality_json, chapters_json, chunk_spans_json,
            content_hash, source_byte_hash, char_count, status, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
      )
      .run(
        material.materialId,
        'global',
        null,
        material.kind,
        material.name,
        material.provenance.sourcePath,
        material.format,
        JSON.stringify(material.provenance),
        JSON.stringify(material.quality),
        JSON.stringify(material.chapters),
        JSON.stringify(material.chunkSpans),
        material.contentHash,
        null,
        material.quality.charCount,
        material.status,
      );
  } else {
    upsertMaterialRow(material);
  }
  if (opts.projectDir) {
    const rel = derivedRelPathForMaterial(material);
    if (rel) {
      const fullDerived = path.join(opts.projectDir, 'materials', rel);
      mkdirSync(path.dirname(fullDerived), { recursive: true });
      writeFileSync(fullDerived, opts.text, 'utf-8');
    }
  }
  return material;
}

function seedInterruptedChapterChainSqlite(
  projectPath: string,
  parentSessionId: string,
  runId: string,
): string {
  const runtimeDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const sqlitePath = path.join(runtimeDir, 'pi-durable.sqlite');
  const adapter = BetterSqliteAdapter.open(sqlitePath);
  try {
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 10_000);
      const op: PiNativeOperationRef = {
        projectPath,
        sessionId: `op-${parentSessionId}`,
        originalRequestId: `req-${parentSessionId}`,
      };
      const convId = `conv-${parentSessionId}`;
      tx.runSync(
        `INSERT INTO closure_pi_session_map (project_path, business_id, map_kind, conversation_id, created_at_ms)
         VALUES (?, ?, 'oneshot', ?, 10000)`,
        projectPath,
        op.sessionId,
        convId,
      );
      tx.runSync(
        `INSERT INTO closure_pi_authority
           (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
            policy_ceiling, permissions_json, revisions_json, basis_epoch, updated_at_ms)
         VALUES ('conversation', ?, ?, ?, 1, 0, 0, 'allow', '{}', '{}', 1, 10000)`,
        convId,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        projectPath,
      );
      tx.runSync(
        `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
         VALUES (?, ?, 'hash', '{}', 10000)`,
        convId,
        op.originalRequestId,
      );

      const store = createNativeChapterCheckpointStore({
        projectPath,
        now: () => 15_000,
        qualify: (_t, _op, _c, sid) => ({
          bindingHash: 'bind-iso',
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          invocationKey: `chapter:${sid}`,
          cancelled: false,
        }),
      });

      store.persist(tx, {
        projectPath,
        parentSessionId,
        operation: op,
        snapshot: {
          runId,
          projectPath,
          status: 'running',
          resumable: true,
          currentNodeId: 'draft-writer-agent',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-agent'],
          pendingNodes: ['draft-writer-agent'],
          artifacts: {
            native_chapter_operation: {
              source: 'chapter-chain',
              invocationKey: `chapter:${parentSessionId}`,
              attempt: 1,
              local: true,
              operation: op,
            },
            native_chain_execution: {
              version: 1,
              projectPath,
              parentSessionId,
              executionKey: `chapter:${parentSessionId}`,
              nodes: {
                'brief-compiler-node': { attempt: 1, completed: true },
                'brief-reviewer-agent': { attempt: 1, completed: true },
              },
              loops: {},
            },
            chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Keep isolation' } },
          },
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        },
      });
    });
  } finally {
    adapter.close();
  }
  return sqlitePath;
}

describe('Strict per-project interrupted work isolation (Backend)', () => {
  it('rejects foreign pi-durable.sqlite chapter-chains copied from Project A into Project B (even if row.project_path is mutated)', () => {
    const sqliteA = seedInterruptedChapterChainSqlite(projectDirA, 'sess-chain-a', 'run-chain-a');

    // Project A sees its own interrupted chapter-chain
    const entriesA = listInterruptedChapterChainEntriesDetached({ projectPath: projectDirA });
    expect(entriesA.map((e) => `${e.item.id}:${e.runId}`)).toEqual(['sess-chain-a:run-chain-a']);
    expect(entriesA[0]?.item.projectPath).toBe(projectDirA);

    // Copy Project A's .orison/runtime/pi-durable.sqlite verbatim into Project B
    const runtimeDirB = path.join(projectDirB, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDirB, { recursive: true });
    const sqliteB = path.join(runtimeDirB, 'pi-durable.sqlite');
    copyFileSync(sqliteA, sqliteB);

    // Project B MUST reject Project A's checkpoint
    expect(listInterruptedChapterChainEntriesDetached({ projectPath: projectDirB })).toEqual([]);
    expect(listInterruptedChapterChainsDetached({ projectPath: projectDirB })).toEqual([]);

    // Even if closure_pi_chapter_current.project_path is overwritten to Project B,
    // embedded operation.projectPath / snapshot.projectPath / authority.project_path still point to Project A -> MUST reject!
    const adapterB = BetterSqliteAdapter.open(sqliteB);
    try {
      adapterB.transactionSync((tx) => {
        tx.runSync('UPDATE closure_pi_chapter_current SET project_path = ?', projectDirB);
      });
    } finally {
      adapterB.close();
    }
    expect(listInterruptedChapterChainEntriesDetached({ projectPath: projectDirB })).toEqual([]);
  });

  it('strictly isolates decon & craft-distill interrupted jobs per project, never bleeding global/orphan/soft-deleted items', async () => {
    const matIdA = 'mat-0000000000a1';
    const matIdB = 'mat-0000000000b1';
    const matIdGlobal = 'mat-0000000000c1';
    const matIdOrphan = 'mat-0000000000d1';

    seedMaterial({
      materialId: matIdA,
      scope: 'project',
      projectId: projectIdA,
      projectDir: projectDirA,
      name: '甲项目专属拆书样本',
      text: '甲项目段落一。\n\n甲项目段落二。',
    });
    seedMaterial({
      materialId: matIdB,
      scope: 'project',
      projectId: projectIdB,
      projectDir: projectDirB,
      name: '乙项目专属拆书样本',
      text: '乙项目段落一。\n\n乙项目段落二。',
    });
    seedMaterial({
      materialId: matIdGlobal,
      scope: 'global',
      name: '全局公共书架材料',
      text: '全局材料段落一。\n\n全局材料段落二。',
    });
    seedMaterial({
      materialId: matIdOrphan,
      scope: 'global',
      name: '即将孤儿化的材料',
      text: '孤儿材料段落一。\n\n孤儿材料段落二。',
    });

    const fingerprints = {
      materialContentHash: `sha256:${'a'.repeat(64)}`,
      derivedHash: `sha256:${'d'.repeat(64)}`,
    };

    // Seed running decon jobs for Project A, Project B, Global material, and an orphan missing-material job
    const jobA = createDeconJob(
      { materialId: matIdA, tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );
    const jobB = createDeconJob(
      { materialId: matIdB, tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );
    const jobGlobal = createDeconJob(
      { materialId: matIdGlobal, tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );
    const jobOrphan = createDeconJob(
      { materialId: matIdOrphan, tier: 'coarse' },
      { readCurrentFingerprints: () => fingerprints },
    );

    expect(jobA.ok && jobB.ok && jobGlobal.ok && jobOrphan.ok).toBe(true);
    if (!jobA.ok || !jobB.ok || !jobGlobal.ok || !jobOrphan.ok) return;

    startDeconJob(jobA.job.jobId, { readCurrentFingerprints: () => fingerprints });
    startDeconJob(jobB.job.jobId, { readCurrentFingerprints: () => fingerprints });
    startDeconJob(jobGlobal.job.jobId, { readCurrentFingerprints: () => fingerprints });
    startDeconJob(jobOrphan.job.jobId, { readCurrentFingerprints: () => fingerprints });

    // Seed running craft distills for Project A, Project B, Global material, and orphan missing-material row
    for (const matId of [matIdA, matIdB, matIdGlobal, matIdOrphan]) {
      upsertCraftDistillLedger({
        materialId: matId,
        contentHash: fingerprints.materialContentHash,
        derivedHash: fingerprints.derivedHash,
        distilledAt: null,
        status: 'running',
        phase: 'extracting',
        stats: {
          claims: 1,
          anchored: 1,
          droppedNoAnchor: 0,
          droppedMalformed: 0,
          droppedNoCategory: 0,
          mergedAuto: 0,
          mergeReviews: 0,
          newCards: 0,
          disputes: 0,
        },
        error: null,
      });
      setCraftDistillActiveActionId(matId, `act-${matId}`);
    }

    // Remove closure_material row for matIdOrphan to simulate orphan decon/craft rows (material === null)
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM closure_material WHERE material_id = ?').run(matIdOrphan);
    db.pragma('foreign_keys = ON');

    expect(reconcileOrphanDeconJobs()).toBe(4);
    expect(reconcileOrphanCraftDistills()).toBe(4);

    // Project A ONLY gets Project A's decon & craft-distill items (never Project B, global, or orphan)
    const deconForA = listInterruptedDeconJobs(projectDirA);
    expect(deconForA.map((i) => i.id)).toEqual([jobA.job.jobId]);
    expect(deconForA[0]?.projectPath).toBe(projectDirA);

    const craftForA = listInterruptedCraftDistills(projectDirA);
    expect(craftForA.map((i) => i.id)).toEqual([matIdA]);
    expect(craftForA[0]?.projectPath).toBe(projectDirA);

    // Project B ONLY gets Project B's decon & craft-distill items
    const deconForB = listInterruptedDeconJobs(projectDirB);
    expect(deconForB.map((i) => i.id)).toEqual([jobB.job.jobId]);
    expect(deconForB[0]?.projectPath).toBe(projectDirB);

    const craftForB = listInterruptedCraftDistills(projectDirB);
    expect(craftForB.map((i) => i.id)).toEqual([matIdB]);
    expect(craftForB[0]?.projectPath).toBe(projectDirB);

    // Unscoped listing (projectPath === undefined) keeps global/orphan items without stamping any projectPath
    const unscopedDecon = listInterruptedDeconJobs(undefined);
    expect(unscopedDecon.find((i) => i.id === jobGlobal.job.jobId)?.projectPath).toBeUndefined();
    expect(unscopedDecon.find((i) => i.id === jobOrphan.job.jobId)?.projectPath).toBeUndefined();

    // Batch dismiss on Project A touches ONLY Project A, leaving Project B and Global intact
    await recoverInterruptedDeconJobs({ projectPath: projectDirA, action: 'dismiss' });
    await recoverInterruptedCraftDistills({ projectPath: projectDirA, action: 'dismiss' });
    expect(listInterruptedDeconJobs(projectDirA)).toEqual([]);
    expect(listInterruptedCraftDistills(projectDirA)).toEqual([]);
    expect(getDeconJob(jobB.job.jobId)?.error).toBeTruthy();
    expect(getDeconJob(jobGlobal.job.jobId)?.error).toBeTruthy();
    expect(getCraftDistillLedger(matIdB)?.error).toBeTruthy();
    expect(getCraftDistillLedger(matIdGlobal)?.error).toBeTruthy();

    // Archiving (soft-deleting) Project B immediately excludes Project B from interrupted listing
    archiveProject(projectDirB);
    expect(listInterruptedDeconJobs(projectDirB)).toEqual([]);
    expect(listInterruptedCraftDistills(projectDirB)).toEqual([]);
  });

  it('agentIpc listInterruptedWork & recoverInterruptedWork never merge listProjects(), reject blank projectPath, and block cross-project bleed end-to-end', async () => {
    // Seed Project A: chapter-chain, dialogue-turn, decon
    const sqliteA = seedInterruptedChapterChainSqlite(projectDirA, 'sess-chain-a', 'run-chain-a');
    seedMaterial({
      materialId: 'mat-0000000000a2',
      scope: 'project',
      projectId: projectIdA,
      projectDir: projectDirA,
      name: '甲拆书',
      text: '甲文本。',
    });
    seedMaterial({
      materialId: 'mat-0000000000c2',
      scope: 'global',
      name: '全局拆书',
      text: '全局文本。',
    });
    const fp = {
      materialContentHash: `sha256:${'a'.repeat(64)}`,
      derivedHash: `sha256:${'d'.repeat(64)}`,
    };
    const deconA = createDeconJob(
      { materialId: 'mat-0000000000a2', tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    const deconGlobal = createDeconJob(
      { materialId: 'mat-0000000000c2', tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    expect(deconA.ok && deconGlobal.ok).toBe(true);
    if (deconA.ok) startDeconJob(deconA.job.jobId, { readCurrentFingerprints: () => fp });
    if (deconGlobal.ok) startDeconJob(deconGlobal.job.jobId, { readCurrentFingerprints: () => fp });
    reconcileOrphanDeconJobs();

    // Also copy Project A's pi-durable.sqlite AND a foreign bg-task record into Project B on disk
    const wsDirB = path.join(projectDirB, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(path.join(wsDirB, 'runtime'), { recursive: true });
    copyFileSync(sqliteA, path.join(wsDirB, 'runtime', 'pi-durable.sqlite'));
    writeFileSync(
      path.join(wsDirB, 'bg-tasks.json'),
      JSON.stringify([
        {
          taskId: 'bg-foreign-from-other',
          parentSessionId: 'sess-other',
          childSessionId: 'child-other',
          projectPath: path.join(root, 'project-gamma'),
          role: 'researcher',
          promptDigest: '丙项目残留子任务',
          prompt: '丙项目残留子任务',
          notify: 'silent',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 5000,
        },
        {
          taskId: 'bg-owned-by-b',
          parentSessionId: 'sess-b',
          childSessionId: 'child-b',
          projectPath: projectDirB.replace(/\\/g, '/'),
          role: 'researcher',
          promptDigest: '乙项目自身子任务',
          prompt: '乙项目自身子任务',
          notify: 'silent',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 6000,
        },
      ]),
    );

    fixture.sessions = [
      {
        id: 'sess-dlg-a',
        projectPath: projectDirA,
        status: 'interrupted',
        title: '甲对话',
        sessionRole: 'primary',
        updatedAt: 4000,
      },
      {
        id: 'sess-dlg-b',
        projectPath: projectDirB,
        status: 'interrupted',
        title: '乙对话',
        sessionRole: 'primary',
        updatedAt: 4500,
      },
    ];

    const listHandler = getIpcHandler<
      (_e: unknown, raw: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);
    const recoverHandler = getIpcHandler<
      (
        _e: unknown,
        raw: unknown,
      ) => Promise<{ ok: boolean; resumedIds: string[]; dismissedIds: string[]; failed: unknown[] }>
    >(AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork);

    // 1. Omitted projectPath without watched sender -> returns [] (NEVER merges listProjects() across machine!)
    const unscopedNoWatch = await listHandler({ sender: { id: 77 } }, {});
    expect(unscopedNoWatch.items).toEqual([]);

    // 2. Blank / whitespace projectPath -> returns [] even when sender watches Project A
    fixture.getSenderWatchedProjectDir.mockReturnValue(projectDirA);
    expect((await listHandler({ sender: { id: 77 } }, { projectPath: '' })).items).toEqual([]);
    expect((await listHandler({ sender: { id: 77 } }, { projectPath: '   ' })).items).toEqual([]);

    // 3. Omitted projectPath WITH watched sender -> scopes strictly to sender's watched project (Project B)
    fixture.getSenderWatchedProjectDir.mockReturnValue(projectDirB);
    const watchedB = await listHandler({ sender: { id: 77 } }, {});
    expect(watchedB.items.map((i) => `${i.kind}:${i.id}`)).toEqual([
      'bg-task:bg-owned-by-b',
      'dialogue-turn:sess-dlg-b',
    ]);
    for (const item of watchedB.items) {
      expect(item.projectPath).toBe(projectDirB);
    }

    // 4. Explicit Project A query gets ONLY Project A's items (never Project B's or Global decon)
    const explicitA = await listHandler({ sender: { id: 77 } }, { projectPath: projectDirA });
    expect(explicitA.items.map((i) => `${i.kind}:${i.id}`).sort()).toEqual(
      [
        'chapter-chain:sess-chain-a',
        'dialogue-turn:sess-dlg-a',
        ...(deconA.ok ? [`decon:${deconA.job.jobId}`] : []),
      ].sort(),
    );
    for (const item of explicitA.items) {
      expect(item.projectPath).toBe(projectDirA);
    }

    // 5. Attempting to dismiss Project A's session/decon IDs while targeting Project B leaves Project A untouched
    const crossRecover = await recoverHandler(
      { sender: { id: 77 } },
      {
        projectPath: projectDirB,
        itemIds: ['sess-dlg-a', 'sess-chain-a', ...(deconA.ok ? [deconA.job.jobId] : [])],
        action: 'dismiss',
      },
    );
    expect(crossRecover.dismissedIds).toEqual([]);
    expect(fixture.updateSessionStatus).not.toHaveBeenCalledWith('sess-dlg-a', 'idle');
  });
});
