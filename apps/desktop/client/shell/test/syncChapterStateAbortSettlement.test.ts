import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ home: '', syncImpl: vi.fn() }));
vi.mock('node:os', async (orig) => {
  const a = await orig<typeof import('node:os')>();
  return { ...a, homedir: () => state.home, default: { ...a, homedir: () => state.home } };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
}));

import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { upsertWorldSubject } from '../main/db/worldStateRepository';
import { createSyncChapterStateHandler } from '../main/ipc/syncChapterStateToolHandler';
import { readNativeChapterSourceReceiptsInTx } from '../main/runtime/nativeChapterSourceReceipt';
import { createOperationSourceReceiptsSelector } from '../main/runtime/piDurable/dialogueHost/readSelectors/operationSourceReceiptsSelector';
import {
  executeNativeOperationTool,
  nativeSourceHash,
  nativeToolSessionId,
  type NativeToolProducer,
} from '../main/runtime/piDurable/nativeOperationTool';
import {
  currentActiveSyncChapterStateParent,
  isActiveSyncChapterStateParentOccurrence,
  runWithActiveSyncChapterStateParent,
} from '../main/runtime/piDurable/syncChapterStateParentScope';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const handler = createSyncChapterStateHandler({ executeSync: (...a) => state.syncImpl(...a) });
const TOOL_SPEC = { id: 'sync_chapter_state', description: 'sync', parametersJson: {} };
const MANIFEST_REV = nativeSourceHash(TOOL_SPEC);
const RUN_BLOCK = {
  version: 1 as const,
  unit: 'total-tokens' as const,
  budgetRef: 'run-budget:201:req',
  ceilingTokens: 100_000,
  source: 'ordinary-run-plan' as const,
  sourceRef: 'plan-1',
  boundPolicy: { source: 'validated-hard-model-limits' as const, version: 1 as const },
};

describe('R25-4: sync_chapter_state parent registry & abort settlement', () => {
  let root = '',
    projectDir = '',
    projectId = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-sync-r25-4-'));
    state.home = path.join(root, 'home');
    projectDir = path.join(root, 'book');
    mkdirSync(path.join(state.home, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    allowPath(projectDir);
    saveProject(projectDir, createEmptyProjectDocument('R25-4 Book'));
    ensureProject({
      name: 'R25-4 Book',
      type: 'novel',
      path: path.resolve(projectDir),
      localFingerprint: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;
    state.syncImpl.mockReset();
  });

  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  function setupHost(op: { projectPath: string; sessionId: string; originalRequestId: string }) {
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
    const authority = new ClosurePiAuthority(adapter, {
      defaultActor: 'author',
      defaultProjectPath: projectDir,
    });
    const services = new PiGatewayServices(adapter, {
      authority,
      actor: 'author',
      projectPath: projectDir,
    });
    const roleCfg = {
      slot: 'extraction',
      modelRef: { keyId: 'k1', modelId: 'm1' },
      thinkingLevel: 'off',
      fallbacks: [],
      generation: {},
      permissionMode: 'auto',
      toolCandidates: [TOOL_SPEC],
    };
    const setRow = (sql: string, ...vals: (string | number | null)[]) =>
      adapter.transactionSync((tx) => tx.runSync(sql, ...vals));
    setRow(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      '201',
      op.originalRequestId,
      'e'.repeat(64),
      JSON.stringify({
        authority: { actor: 'author', projectPath: projectDir, revisions: {} },
        runBudget: RUN_BLOCK,
      }),
      1,
    );
    const readReceipts = createOperationSourceReceiptsSelector({
      projectPath: projectDir,
      actor: 'author',
      exactOperationBindingInTx: () =>
        ({
          conversationId: '201',
          lineage: [op],
          revisions: {},
          block: RUN_BLOCK,
          snapshot: { roles: { 'chain-mutation': roleCfg } },
        }) as never,
      qualifySourceUpdateProducerInTx: () => {
        throw new Error('unexpected');
      },
    });
    const makeProducer = (key: string, params: { chapterId: string }): NativeToolProducer => ({
      version: 1,
      operation: op,
      role: 'chain-mutation',
      conversationId: '201',
      requestId: op.originalRequestId,
      invocationKey: key,
      toolId: 'sync_chapter_state',
      paramsHash: nativeSourceHash(params),
      manifestRevision: MANIFEST_REV,
      lineage: [op],
      params,
    });
    const runTool = (producer: NativeToolProducer, abort: AbortSignal) =>
      executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params: producer.params,
        qualify: () => undefined,
        execute: () =>
          handler({
            params: producer.params as Record<string, unknown>,
            projectDir,
            sessionId: op.sessionId,
            abort,
          }),
      });
    const occRow = (p: NativeToolProducer) =>
      adapter.transactionSync((tx) =>
        tx.getSync<{ status: string; evidence_json: string | null }>(
          'SELECT status,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          `${nativeToolSessionId(p)}:leaf`,
        ),
      );
    return { adapter, authority, services, readReceipts, makeProducer, runTool, occRow, setRow };
  }

  it('skips exact active parent across ALS loss and fails closed on foreign/unknown/evidence/post-exit', async () => {
    const op = { projectPath: projectDir, sessionId: 'sess-als', originalRequestId: 'req-als-1' };
    const { adapter, authority, services, readReceipts, makeProducer, setRow } = setupHost(op);
    const fakeHost = { receiptScope: (o: typeof op) => o } as never;
    const params = { chapterId: 'ch-0001' };
    try {
      const producer = makeProducer('sync-als-1', params);
      const sid = nativeToolSessionId(producer);
      const occKey = `${sid}:leaf`;
      await authority.registerToolManifestQueued(
        { toolId: 'sync_chapter_state', revision: MANIFEST_REV },
        () => undefined,
      );
      await authority.issueTurnAuthorityQueued(
        {
          scope: 'session',
          scopeId: sid,
          actor: 'author',
          projectPath: projectDir,
          permissions: ['tool:sync_chapter_state'],
          revisions: { 'closure.native-tool-producer': JSON.stringify(producer) },
        },
        () => true,
      );
      await services.beginLeafOccurrenceQueued(
        {
          occurrenceKey: occKey,
          toolId: 'sync_chapter_state',
          origin: 'native-operation-tool',
          sessionId: sid,
          params,
          manifestRevision: MANIFEST_REV,
        },
        () => undefined,
      );
      const upd = (col: string, val: string | null) =>
        setRow(`UPDATE closure_pi_occurrences SET ${col} WHERE occurrence_key=?`, val, occKey);
      upd('status=?', 'dispatching');
      const detached = AsyncLocalStorage.snapshot();
      const checkParent = (occurrenceKey: string) =>
        isActiveSyncChapterStateParentOccurrence({
          projectPath: projectDir,
          occurrenceKey,
          operation: op,
          hashFn: nativeSourceHash,
        });
      const readDetached = () =>
        detached(() => adapter.transactionSync((tx) => readReceipts(fakeHost, tx, op)));
      const runInParent = (fn: () => Promise<void>) =>
        runWithActiveSyncChapterStateParent({ operation: op, occurrenceKey: occKey }, fn);
      await runInParent(async () => {
        await runInParent(async () => {
          expect(currentActiveSyncChapterStateParent()?.occurrenceKey).toBe(occKey);
        });
        expect(detached(() => currentActiveSyncChapterStateParent())).toBeUndefined();
        expect(detached(() => checkParent(occKey))).toBe(true);
        expect(detached(() => checkParent('foreign:leaf'))).toBe(false);
        expect(readDetached()).toEqual([]);
        upd('evidence_json=?', '{"a":1}');
        expect(readDetached).toThrow('native-operation-source-live-effect-unproved');
        upd('evidence_json=NULL,status=?', 'unknown');
        expect(readDetached).toThrow('native-chapter-source-occurrence-unsettled');
        upd('status=?', 'dispatching');
      });
      expect(checkParent(occKey)).toBe(false);
      expect(() => adapter.transactionSync((tx) => readReceipts(fakeHost, tx, op))).toThrow(
        'native-chapter-source-occurrence-unsettled',
      );
    } finally {
      await adapter.close();
    }
  });

  it('settles pre-abort & zero-mutation abort as failed-no-effect, partial-mutation as confirmed, record-fail as unknown', async () => {
    const op = {
      projectPath: projectDir,
      sessionId: 'sess-abort',
      originalRequestId: 'req-abort-1',
    };
    const { adapter, services, makeProducer, runTool, occRow } = setupHost(op);
    try {
      const preAc = new AbortController();
      preAc.abort(new Error('cancelled'));
      const p1 = makeProducer('sync-pre', { chapterId: 'ch-0001' });
      expect((await runTool(p1, preAc.signal)).metadata?.isError).toBe(true);
      expect(state.syncImpl).not.toHaveBeenCalled();
      expect(occRow(p1)?.status).toBe('failed-no-effect');

      const midAc = new AbortController();
      state.syncImpl.mockImplementationOnce(async () => {
        midAc.abort(new Error('extractor-aborted'));
        throw new Error('aborted');
      });
      const p2 = makeProducer('sync-zero', { chapterId: 'ch-0002' });
      expect((await runTool(p2, midAc.signal)).metadata?.isError).toBe(true);
      expect(occRow(p2)?.status).toBe('failed-no-effect');

      const addSubject = (id: string, t: number) =>
        upsertWorldSubject(projectId, {
          id,
          type: 'character',
          sourceCardId: id,
          firstSeenStoryTime: t,
        });
      state.syncImpl.mockImplementationOnce(async () => {
        addSubject('char-p3', 3);
        return { ok: false, chapterId: 'ch-0003', reason: 'world-extractor-emotional aborted' };
      });
      const p3 = makeProducer('sync-partial', { chapterId: 'ch-0003' });
      const res3 = await runTool(p3, new AbortController().signal);
      expect(res3.metadata).toMatchObject({
        ok: false,
        isError: true,
        possiblePartialEffect: true,
        nativeLeafDisposition: { status: 'confirmed' },
      });
      expect(occRow(p3)?.status).toBe('confirmed');
      const receipts = adapter.transactionSync((tx) =>
        readNativeChapterSourceReceiptsInTx(tx, {
          operation: op,
          actor: 'author',
          projectPath: projectDir,
          sessionIds: [nativeToolSessionId(p1), nativeToolSessionId(p2), nativeToolSessionId(p3)],
          qualifyOccurrence: () => true,
        }),
      );
      expect(receipts).toHaveLength(1);

      vi.spyOn(services, 'recordLeafProgressQueued').mockRejectedValueOnce(
        new Error('sqlite-busy'),
      );
      state.syncImpl.mockImplementationOnce(async () => {
        addSubject('char-p4', 4);
        return { ok: false, chapterId: 'ch-0004', reason: 'extractor-failed' };
      });
      const p4 = makeProducer('sync-rec-fail', { chapterId: 'ch-0004' });
      const res4 = await runTool(p4, new AbortController().signal);
      expect(res4.metadata?.nativeChapterSourceMutationUncertain).toBe(true);
      expect(res4.metadata?.nativeLeafDisposition).toBeUndefined();
      expect(occRow(p4)?.status).toBe('unknown');
    } finally {
      await adapter.close();
    }
  });
});
