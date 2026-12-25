import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const o = require('node:os');
  return fs.realpathSync.native(fs.mkdtempSync(p.join(o.tmpdir(), 'closure-mat-replace-')));
});
const watchedBySender = vi.hoisted(() => new Map<number, string>());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? path.join(TEST_HOME, 'user-data') : TEST_HOME,
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('../main/ipc/projectIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectIpc')>();
  return {
    ...actual,
    getSenderWatchedProjectDir: (senderId: number) => watchedBySender.get(senderId),
  };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { upsertDeconJob } from '@closure/storage-engine/db/closure-decon';
import {
  derivedRelPathForMaterial,
  getMaterialRow,
  registerMaterial,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import { registerInflightDeconPipeline } from '@closure/creative-domains/decon/deconInflight';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  executeMaterialSourceReplacement,
  parseMaterialSourceReplacement,
} from '../main/ipc/materialSourceReplace';
import { allowPath, issueTransientFileGrant } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

function makeEvent(senderId: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id: senderId, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

describe('materialSourceReplace (in-place update preserving materialId)', () => {
  const PROJ_A = path.join(TEST_HOME, 'proj-a');
  const PROJ_B = path.join(TEST_HOME, 'proj-b');
  const PROJ_SHOWCASE = path.join(TEST_HOME, '00000');
  const EXT_SRC = path.join(TEST_HOME, 'external-src');
  const SENDER_A = 101;
  const SENDER_B = 202;
  const SENDER_SHOWCASE = 303;

  let pidA = '';
  let pidB = '';
  let materialId = '';
  let initialDerivedHash = '';

  const V1_TEXT = '第一章 起始\n\n这是第一版正文内容，用来验证替换前的派生指纹。\n';
  const V2_TEXT =
    '第一章 起始\n\n这是更新后的第二版连载正文，追加了更多章节。\n\n第二章 后续\n\n新篇章开始。\n';

  function projectSourcePath(): string {
    return path.join(PROJ_A, 'materials', 'serial.txt');
  }

  function derivedHashOf(id: string): string {
    const row = getMaterialRow(id);
    expect(row).not.toBeNull();
    const derivedRel = derivedRelPathForMaterial(row!);
    expect(derivedRel).not.toBeNull();
    return sha256(readFileSync(path.join(PROJ_A, 'materials', derivedRel!), 'utf-8'));
  }

  function listBakFiles(): string[] {
    const dir = path.join(PROJ_A, 'materials');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.includes('.replace-bak-'));
  }

  function noopAuthorIntake(): ReturnType<
    Parameters<typeof executeMaterialSourceReplacement>[0]['prepareAuthorIntake']
  > {
    const generate = Object.assign(
      async () => {
        throw new Error('unexpected LLM call');
      },
      { assertSourceCurrent: () => {}, expectedSourceByteHash: undefined },
    );
    return Object.assign(() => generate, {
      capture: undefined,
      complete: () => {},
      release: () => {},
    });
  }

  beforeAll(() => {
    resetSqliteVecState();
    mkdirSync(PROJ_A, { recursive: true });
    mkdirSync(PROJ_B, { recursive: true });
    mkdirSync(PROJ_SHOWCASE, { recursive: true });
    mkdirSync(EXT_SRC, { recursive: true });
    saveProject(PROJ_A, createEmptyProjectDocument('项目A', 'novel', { id: 'proj-a-id' }));
    saveProject(PROJ_B, createEmptyProjectDocument('项目B', 'novel', { id: 'proj-b-id' }));
    saveProject(PROJ_SHOWCASE, createEmptyProjectDocument('演示沙盒', 'novel', { id: '00000' }));
    for (const dir of [PROJ_A, PROJ_B, PROJ_SHOWCASE, EXT_SRC]) allowPath(dir);
    ensureProject({
      name: '项目A',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_A),
      path: path.resolve(PROJ_A),
    });
    ensureProject({
      name: '项目B',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_B),
      path: path.resolve(PROJ_B),
    });
    pidA = getProject(path.resolve(PROJ_A))!.projectId;
    pidB = getProject(path.resolve(PROJ_B))!.projectId;
    watchedBySender.set(SENDER_A, PROJ_A);
    watchedBySender.set(SENDER_B, PROJ_B);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((senderId) => watchedBySender.get(senderId));
  });

  beforeEach(async () => {
    getDb().exec('DELETE FROM closure_decon_job');
    getDb().exec('DELETE FROM closure_material');
    getDb().exec("DELETE FROM closure_entry WHERE source_kind='material'");
    rmBestEffort(path.join(PROJ_A, 'materials'));
    rmBestEffort(path.join(PROJ_B, 'materials'));
    mkdirSync(path.join(PROJ_A, 'materials'), { recursive: true });
    mkdirSync(path.join(PROJ_B, 'materials'), { recursive: true });
    writeFileSync(projectSourcePath(), V1_TEXT, 'utf-8');
    const reg = await registerMaterial({ scope: 'project', projectDir: PROJ_A }, 'serial.txt');
    expect(reg.outcome).toBe('registered');
    if (reg.outcome !== 'registered' || !reg.materialId)
      throw new Error('fixture registration failed');
    materialId = reg.materialId;
    initialDerivedHash = derivedHashOf(materialId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    registerShowcaseSenderProjectResolver(null);
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  it('keeps materialId/materialRef byte-for-byte identical and updates derivedHash on grant_ and bufferBase64 replacement', async () => {
    const updatedFile = path.join(EXT_SRC, 'serial-v2.txt');
    writeFileSync(updatedFile, V2_TEXT, 'utf-8');
    const grant = issueTransientFileGrant(updatedFile, {
      senderId: SENDER_A,
      purpose: 'material-import',
      maxUses: 1,
    });
    const notify = vi.fn();
    const handlers = createMaterialIpcHandlers({ event: makeEvent(SENDER_A), notify });
    const res1 = await handlers.reingestMaterial({
      materialId,
      projectId: pidA,
      replacement: { grantToken: grant.grantId, fileName: 'serial-v2.txt' },
    });

    expect(res1).toMatchObject({ ok: true, materialId });
    expect(listBakFiles()).toEqual([]);
    const afterV2 = getMaterialRow(materialId)!;
    expect(afterV2.materialId).toBe(materialId);
    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V2_TEXT);
    const derivedHashV2 = derivedHashOf(materialId);
    expect(derivedHashV2).not.toBe(initialDerivedHash);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ materialId, reason: 'reingested' }),
    );

    const v3Text = '第一章 起始\n\n这是 base64 替换的第三版内容。\n';
    const res2 = await handlers.reingestMaterial({
      materialId,
      projectId: pidA,
      replacement: {
        bufferBase64: Buffer.from(v3Text, 'utf-8').toString('base64'),
        fileName: 'serial-v3.txt',
      },
    });
    expect(res2).toMatchObject({ ok: true, materialId });
    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(v3Text);
    expect(listBakFiles()).toEqual([]);
    const derivedHashV3 = derivedHashOf(materialId);
    expect(derivedHashV3).not.toBe(derivedHashV2);
  });

  it('rejects replacement with decon-inflight while a matching decon job is actively running', async () => {
    const jobId = 'decon-000000000901';
    upsertDeconJob({
      jobId,
      materialRef: `project:${pidA}:${materialId}`,
      tier: 'fine',
      dimensions: ['world'],
      status: 'running',
      budget: { totalTokens: 10000, perPass: {} },
      cost: { totalTokens: 0, calls: 0, byPass: {}, estimated: true },
      materialContentHash: `sha256:${sha256(V1_TEXT)}`,
      derivedHash: `sha256:${initialDerivedHash}`,
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const handlers = createMaterialIpcHandlers({ event: makeEvent(SENDER_A) });
    const dbRunningBlocked = await handlers.reingestMaterial({
      materialId,
      projectId: pidA,
      replacement: { bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64') },
    });
    expect(dbRunningBlocked).toMatchObject({ ok: false, error: 'decon-inflight' });
    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V1_TEXT);

    const release = registerInflightDeconPipeline(jobId, { cancel: () => {} });
    expect(release).not.toBeNull();
    try {
      const res = await handlers.reingestMaterial({
        materialId,
        projectId: pidA,
        replacement: { bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64') },
      });
      expect(res).toMatchObject({ ok: false, error: 'decon-inflight' });
      expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V1_TEXT);
      expect(listBakFiles()).toEqual([]);
    } finally {
      release?.();
    }
  });

  it('rejects bare paths, wrong-sender grants, sensitive/cross-project sources, extension mismatch, executable magic, cross-project target, and 00000 sandbox', async () => {
    expect(
      parseMaterialSourceReplacement({ replacement: { grantToken: 'C:/tmp/foo.txt' } }),
    ).toMatchObject({
      ok: false,
    });

    const handlersA = createMaterialIpcHandlers({ event: makeEvent(SENDER_A) });
    const bareRes = await handlersA.reingestMaterial({
      materialId,
      projectId: pidA,
      replacement: { grantToken: path.join(EXT_SRC, 'bare.txt') },
    });
    expect(bareRes).toMatchObject({ ok: false, error: 'invalid-input' });

    const validSrc = path.join(EXT_SRC, 'wrong-sender.txt');
    writeFileSync(validSrc, V2_TEXT, 'utf-8');
    const grantB = issueTransientFileGrant(validSrc, {
      senderId: SENDER_B,
      purpose: 'material-import',
      maxUses: 1,
    });
    expect(
      await handlersA.reingestMaterial({
        materialId,
        projectId: pidA,
        replacement: { grantToken: grantB.grantId, fileName: 'wrong-sender.txt' },
      }),
    ).toMatchObject({ ok: false, error: 'invalid-input' });

    const otherProjSrc = path.join(PROJ_B, 'materials', 'secret.txt');
    writeFileSync(otherProjSrc, 'project B secret', 'utf-8');
    const otherProjGrant = issueTransientFileGrant(otherProjSrc, {
      senderId: SENDER_A,
      purpose: 'material-import',
      maxUses: 1,
    });
    expect(
      await handlersA.reingestMaterial({
        materialId,
        projectId: pidA,
        replacement: { grantToken: otherProjGrant.grantId, fileName: 'secret.txt' },
      }),
    ).toMatchObject({ ok: false, error: 'invalid-input' });

    const mdSrc = path.join(EXT_SRC, 'wrong-ext.md');
    writeFileSync(mdSrc, '# heading', 'utf-8');
    const mdGrant = issueTransientFileGrant(mdSrc, {
      senderId: SENDER_A,
      purpose: 'material-import',
      maxUses: 1,
    });
    expect(
      await handlersA.reingestMaterial({
        materialId,
        projectId: pidA,
        replacement: { grantToken: mdGrant.grantId, fileName: 'wrong-ext.md' },
      }),
    ).toMatchObject({ ok: false, error: 'invalid-input' });

    const mzBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    expect(
      await handlersA.reingestMaterial({
        materialId,
        projectId: pidA,
        replacement: { bufferBase64: mzBytes.toString('base64'), fileName: 'evil.txt' },
      }),
    ).toMatchObject({ ok: false, error: 'invalid-input' });

    const handlersB = createMaterialIpcHandlers({ event: makeEvent(SENDER_B) });
    expect(
      await handlersB.reingestMaterial({
        materialId,
        projectId: pidB,
        replacement: { bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64') },
      }),
    ).toMatchObject({ ok: false, error: 'not-found' });

    const handlersShowcase = createMaterialIpcHandlers({ event: makeEvent(SENDER_SHOWCASE) });
    expect(
      await handlersShowcase.reingestMaterial({
        materialId,
        projectId: '00000',
        replacement: { bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64') },
      }),
    ).toMatchObject({ ok: false, error: 'not-found' });

    const baseMat = getMaterialRow(materialId)!;
    const showcaseMatId = 'mat-000000000099';
    upsertMaterialRow({
      ...baseMat,
      materialId: showcaseMatId,
      projectId: '00000',
      provenance: {
        ...baseMat.provenance,
        sourcePath: path.join(PROJ_SHOWCASE, 'materials', 'demo.txt'),
      },
    });
    await expect(async () =>
      handlersShowcase.reingestMaterial({
        materialId: showcaseMatId,
        projectId: '00000',
        replacement: { bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64') },
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly/);

    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V1_TEXT);
    expect(listBakFiles()).toEqual([]);
  });

  it('atomically restores the original source file if registerMaterial throws or rejects', async () => {
    const material = getMaterialRow(materialId)!;
    const baseParams = {
      material,
      materialId,
      rel: 'serial.txt',
      resolved: {
        lane: { scope: 'project' as const, projectDir: PROJ_A },
        materialsRoot: path.join(PROJ_A, 'materials'),
        projectId: pidA,
        projectDir: PROJ_A,
      },
      replacement: {
        bufferBase64: Buffer.from(V2_TEXT, 'utf-8').toString('base64'),
        fileName: 'serial.txt',
      },
      senderId: SENDER_A,
      isBlockedSource: () => false,
      prepareAuthorIntake: noopAuthorIntake,
      notify: vi.fn(),
    };

    const thrown = await executeMaterialSourceReplacement({
      ...baseParams,
      registerMaterialFn: async () => {
        throw new Error('simulated ingest crash');
      },
    });
    expect(thrown).toMatchObject({ ok: false, error: 'operation-failed' });
    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V1_TEXT);
    expect(listBakFiles()).toEqual([]);

    const rejected = await executeMaterialSourceReplacement({
      ...baseParams,
      registerMaterialFn: async () => ({ outcome: 'rejected', reason: 'parse-error' }) as never,
    });
    expect(rejected).toMatchObject({ ok: false, error: 'operation-failed' });
    expect(readFileSync(projectSourcePath(), 'utf-8')).toBe(V1_TEXT);
    expect(listBakFiles()).toEqual([]);
  });
});
