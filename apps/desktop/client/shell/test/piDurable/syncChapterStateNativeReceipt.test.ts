import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  worldSettingSchema,
} from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  home: '',
  syncImpl: vi.fn(),
  currentOccurrence: undefined as
    | {
        operation: { projectPath: string; sessionId: string; originalRequestId: string };
        occurrenceKey: string;
        toolId: string;
        paramsHash: string;
        manifestRevision: string;
        assertCurrent: () => Promise<void>;
        markEffectStarted: () => void;
        recordSourceMutation: (mutation: unknown) => Promise<void>;
      }
    | undefined,
  insideChildOccurrence: 'unset' as unknown,
  insideChildSyncParent: undefined as unknown,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home,
    default: { ...actual, homedir: () => state.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...actual,
    currentNativeToolOccurrence: () =>
      actual.currentNativeToolOccurrence() ?? state.currentOccurrence,
    runOutsideNativeOccurrence: <T>(fn: () => Promise<T> | T) => {
      const prev = state.currentOccurrence;
      state.currentOccurrence = undefined;
      return actual.runOutsideNativeOccurrence(async () => {
        try {
          return await fn();
        } finally {
          state.currentOccurrence = prev;
        }
      });
    },
  };
});

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterSourceMutationSchema,
  readNativeChapterSourceReceiptsInTx,
} from '../../main/runtime/nativeChapterSourceReceipt';
import {
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  nativeSourceHash,
  nativeToolSessionId,
  runOutsideNativeOccurrence,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import {
  currentActiveSyncChapterStateParent,
  runWithLiveDispatchingConversationScope,
} from '../../main/runtime/piDurable/syncChapterStateParentScope';
import { createOperationSourceReceiptsSelector } from '../../main/runtime/piDurable/dialogueHost/readSelectors/operationSourceReceiptsSelector';
import { trackActiveDispatchingOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/derivedSummaryRegistry';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { createSyncChapterStateHandler } from '../../main/ipc/syncChapterStateToolHandler';

const syncChapterStateHandler = createSyncChapterStateHandler({
  executeSync: (...args) => state.syncImpl(...args),
});

describe('BUG-P0-05: sync_chapter_state native source receipt & nested occurrence isolation', () => {
  let root: string;
  let projectDir: string;
  let projectId: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-sync-ch-native-'));
    state.home = path.join(root, 'home');
    projectDir = path.join(root, 'book');
    mkdirSync(path.join(state.home, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    allowPath(projectDir);
    const doc = createEmptyProjectDocument('Sync Receipt Book');
    saveProject(projectDir, doc);
    ensureProject({
      name: 'Sync Receipt Book',
      type: 'novel',
      path: path.resolve(projectDir),
      localFingerprint: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;
    state.currentOccurrence = undefined;
    state.insideChildOccurrence = 'unset';
    state.syncImpl.mockReset();
  });

  afterEach(() => {
    state.currentOccurrence = undefined;
    closeDb();
    resetSqliteVecState();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  it('registers sync_chapter_state in PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS and isolates nested calls via runOutsideNativeOccurrence', async () => {
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).toContain('sync_chapter_state');
    expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toContain('sync_chapter_state');

    const markEffectStarted = vi.fn();
    const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
    state.currentOccurrence = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-sync',
        originalRequestId: 'req-sync',
      },
      occurrenceKey: 'occ-sync-1:leaf',
      toolId: 'sync_chapter_state',
      paramsHash: 'a'.repeat(64),
      manifestRevision: 'manifest-sync-v1',
      assertCurrent: async () => undefined,
      markEffectStarted,
      recordSourceMutation,
    };

    state.syncImpl.mockImplementationOnce(async () => {
      state.insideChildOccurrence = currentNativeToolOccurrence();
      state.insideChildSyncParent = currentActiveSyncChapterStateParent();
      // Mutate world SQLite tables, project.yaml creative field, and a setting file
      upsertWorldSubject(projectId, {
        id: 'char-hero',
        type: 'character',
        sourceCardId: 'card-hero',
        firstSeenStoryTime: 10,
      });
      const updated = loadProject(projectDir)!;
      updated.meta = { ...updated.meta, version: (updated.meta.version ?? 0) + 1 };
      updated.world_setting = worldSettingSchema.parse({
        ...(updated.world_setting ?? {}),
        premise: '同步后更新的世界观设定',
      });
      saveProject(projectDir, updated);
      writeFileSync(
        path.join(projectDir, 'settings', 'sync-note.md'),
        '---\nid: sync-note\ntitle: 同步笔记\n---\n更新后的设定正文。\n',
        'utf8',
      );
      return { ok: true, chapterId: 'ch-0001', episodeId: 'ep-1' };
    });

    const result = await syncChapterStateHandler({
      params: { chapterId: 'ch-0001' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });

    expect(state.insideChildOccurrence).toBeUndefined();
    expect(state.insideChildSyncParent).toEqual({
      operation: state.currentOccurrence.operation,
      occurrenceKey: 'occ-sync-1:leaf',
    });
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    expect(recordSourceMutation).toHaveBeenCalledTimes(1);
    const mutation = nativeChapterSourceMutationSchema.parse(
      recordSourceMutation.mock.calls[0]?.[0],
    );
    const kinds = mutation.targets.map((t) => t.kind);
    expect(kinds).toContain('world-project');
    expect(kinds).toContain('project-document');
    expect(kinds).toContain('creative-field');
    expect(kinds).toContain('setting-file');
    expect(result.metadata?.ok).toBe(true);
    expect(result.metadata?.nativeChapterSourceMutation).toEqual(mutation);
    expect(result.metadata?.nativeLeafDisposition).toEqual({
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-mutation',
        version: 1,
        operation: state.currentOccurrence.operation,
        occurrenceKey: 'occ-sync-1:leaf',
        toolId: 'sync_chapter_state',
        paramsHash: 'a'.repeat(64),
        manifestRevision: 'manifest-sync-v1',
        mutation,
      },
    });
    expect(result.effectEvidence?.applied).toBe(true);
  });

  it('settles zero-mutation refusals and zero-mutation successes without calling markEffectStarted, and records partial writes on mid-run failure', async () => {
    const markEffectStarted = vi.fn();
    const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
    state.currentOccurrence = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-sync',
        originalRequestId: 'req-sync-2',
      },
      occurrenceKey: 'occ-sync-2:leaf',
      toolId: 'sync_chapter_state',
      paramsHash: 'b'.repeat(64),
      manifestRevision: 'manifest-sync-v1',
      assertCurrent: async () => undefined,
      markEffectStarted,
      recordSourceMutation,
    };

    // 1. Clean refusal with zero mutations -> no markEffectStarted, failed-no-effect disposition
    state.syncImpl.mockResolvedValueOnce({ ok: false, reason: 'no-stale-chapters' });
    const refused = await syncChapterStateHandler({
      params: {},
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).not.toHaveBeenCalled();
    expect(recordSourceMutation).not.toHaveBeenCalled();
    expect(refused.metadata).toMatchObject({
      ok: false,
      applied: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(refused.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // 2. Zero tracked mutations with ok:true -> no markEffectStarted, clean no_change no-op
    state.syncImpl.mockResolvedValueOnce({ ok: true, chapterId: 'ch-0001' });
    const noChange = await syncChapterStateHandler({
      params: { chapterId: 'ch-0001' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).not.toHaveBeenCalled();
    expect(recordSourceMutation).not.toHaveBeenCalled();
    expect(noChange.metadata).toMatchObject({
      ok: true,
      applied: false,
      reason: 'no_change',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(noChange.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // 3. Partial world write followed by mid-run ok:false -> settles receipt in finally
    state.syncImpl.mockImplementationOnce(async () => {
      upsertWorldSubject(projectId, {
        id: 'char-partial',
        type: 'character',
        sourceCardId: 'card-partial',
        firstSeenStoryTime: 20,
      });
      return { ok: false, chapterId: 'ch-0002', reason: 'workbench-legacy-archive-failed' };
    });
    const partial = await syncChapterStateHandler({
      params: { chapterId: 'ch-0002' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    expect(recordSourceMutation).toHaveBeenCalledTimes(1);
    expect(partial.metadata?.possiblePartialEffect).toBe(true);
    expect(partial.metadata?.nativeChapterSourceMutation).toBeDefined();
    expect(partial.effectEvidence).toBeUndefined();

    // 4. Non-native direct call (outside any native occurrence) succeeds cleanly
    state.currentOccurrence = undefined;
    state.syncImpl.mockResolvedValueOnce({ ok: true, chapterId: 'ch-0003' });
    const direct = await syncChapterStateHandler({
      params: { chapterId: 'ch-0003' },
      projectDir,
      sessionId: 'sess-direct',
      abort: new AbortController().signal,
    });
    expect(direct.metadata?.ok).toBe(true);
    expect(direct.effectEvidence?.applied).toBe(true);

    // 5. Direct helper check for runOutsideNativeOccurrence
    expect(await runOutsideNativeOccurrence(() => currentNativeToolOccurrence())).toBeUndefined();
  });

  it('BUG-P0-06b: real executeNativeOperationTool settles sync_chapter_state as confirmed and avoids self-tripping on dispatching parent row', async () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    try {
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
      const operation = {
        projectPath: projectDir,
        sessionId: 'sess-real-sync',
        originalRequestId: 'req-real-sync',
      };
      const params = { chapterId: 'ch-0001' };
      const toolSpec = { id: 'sync_chapter_state', description: 'sync', parametersJson: {} };
      const manifestRevision = nativeSourceHash(toolSpec);
      const producer: NativeToolProducer = {
        version: 1,
        operation,
        role: 'chain-mutation',
        conversationId: '101',
        requestId: operation.originalRequestId,
        invocationKey: 'sync-call-1',
        toolId: 'sync_chapter_state',
        paramsHash: nativeSourceHash(params),
        manifestRevision,
        lineage: [operation],
        params,
      };
      const block = {
        version: 1 as const,
        unit: 'total-tokens' as const,
        budgetRef: 'run-budget:101:req-real-sync',
        ceilingTokens: 100_000,
        source: 'ordinary-run-plan' as const,
        sourceRef: 'plan-1',
        boundPolicy: { source: 'validated-hard-model-limits' as const, version: 1 as const },
      };
      adapter.transactionSync((tx) => {
        tx.runSync(
          'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
          '101',
          operation.originalRequestId,
          'f'.repeat(64),
          JSON.stringify({
            authority: { actor: 'author', projectPath: projectDir, revisions: {} },
            runBudget: block,
          }),
          1,
        );
      });

      const readReceipts = createOperationSourceReceiptsSelector({
        projectPath: projectDir,
        actor: 'author',
        exactOperationBindingInTx: () =>
          ({
            conversationId: '101',
            lineage: [operation],
            revisions: {},
            block,
            snapshot: {
              roles: {
                'chain-mutation': {
                  slot: 'extraction',
                  modelRef: { keyId: 'k1', modelId: 'm1' },
                  thinkingLevel: 'off',
                  fallbacks: [],
                  generation: {},
                  permissionMode: 'auto',
                  toolCandidates: [toolSpec],
                },
              },
            },
          }) as never,
        qualifySourceUpdateProducerInTx: () => {
          throw new Error('unexpected-source-update');
        },
      });
      const fakeHost = { receiptScope: (op: typeof operation) => op } as never;

      let nestedReceiptsDuringSync: unknown[] | undefined;
      state.syncImpl.mockImplementationOnce(async () => {
        // Reading source receipts inside runOutsideNativeOccurrence must skip ONLY our own dispatching sync_chapter_state row
        nestedReceiptsDuringSync = adapter.transactionSync((tx) =>
          readReceipts(fakeHost, tx, operation),
        );
        upsertWorldSubject(projectId, {
          id: 'char-confirmed',
          type: 'character',
          sourceCardId: 'card-confirmed',
          firstSeenStoryTime: 1,
        });
        return { ok: true, chapterId: 'ch-0001', episodeId: 'ep-1' };
      });

      await executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params,
        qualify: () => undefined,
        execute: () =>
          syncChapterStateHandler({
            params,
            projectDir,
            sessionId: operation.sessionId,
            abort: new AbortController().signal,
          }),
      });

      expect(nestedReceiptsDuringSync).toEqual([]);
      const occurrenceKey = `${nativeToolSessionId(producer)}:leaf`;
      const row = adapter.transactionSync((tx) =>
        tx.getSync<{ status: string; evidence_json: string | null }>(
          'SELECT status,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          occurrenceKey,
        ),
      );
      expect(row?.status).toBe('confirmed');
      expect(row?.evidence_json).toBeTruthy();

      // Subsequent turns reading receipts for the same operation succeed cleanly (no unsettled error)
      const settledReceipts = adapter.transactionSync((tx) =>
        readNativeChapterSourceReceiptsInTx(tx, {
          operation,
          actor: 'author',
          projectPath: projectDir,
          sessionIds: [nativeToolSessionId(producer)],
          qualifyOccurrence: () => true,
        }),
      );
      expect(settledReceipts).toHaveLength(1);
      expect(settledReceipts[0]?.kind).toBe('native-chapter-source-mutation');

      // An unsettled 'unknown' row in the same lineage STILL fails closed (never relaxed!)
      const otherProducer: NativeToolProducer = {
        ...producer,
        invocationKey: 'sync-call-2',
      };
      const otherSessionId = nativeToolSessionId(otherProducer);
      const otherKey = `${otherSessionId}:leaf`;
      await authority.registerToolManifestQueued(
        {
          toolId: 'sync_chapter_state',
          revision: otherProducer.manifestRevision,
        },
        () => undefined,
      );
      await authority.issueTurnAuthorityQueued(
        {
          scope: 'session',
          scopeId: otherSessionId,
          actor: 'author',
          projectPath: projectDir,
          permissions: ['tool:sync_chapter_state'],
          revisions: { 'closure.native-tool-producer': JSON.stringify(otherProducer) },
        },
        () => true,
      );
      await services.beginLeafOccurrenceQueued(
        {
          occurrenceKey: otherKey,
          toolId: 'sync_chapter_state',
          origin: 'native-operation-tool',
          sessionId: otherSessionId,
          params,
          manifestRevision: otherProducer.manifestRevision,
        },
        () => undefined,
      );
      await services.settleLeafOccurrenceQueued(otherKey, { status: 'unknown' });
      expect(() =>
        adapter.transactionSync((tx) =>
          readNativeChapterSourceReceiptsInTx(tx, {
            operation,
            actor: 'author',
            projectPath: projectDir,
            sessionIds: [otherSessionId],
            qualifyOccurrence: () => true,
          }),
        ),
      ).toThrow('native-chapter-source-occurrence-unsettled');

      // External ACP ingress-in-flight callback (outside activeSyncParent/self)
      // skips ONLY that conversation's dispatching row with evidence_json === null,
      // and fails closed on 'unknown', non-null evidence, or foreign conversations.
      expect(() =>
        runWithLiveDispatchingConversationScope('101', () =>
          adapter.transactionSync((tx) => readReceipts(fakeHost, tx, operation)),
        ),
      ).toThrow('native-chapter-source-occurrence-unsettled');
      adapter.transactionSync((tx) =>
        tx.runSync('DELETE FROM closure_pi_occurrences WHERE occurrence_key=?', otherKey),
      );
      const registerLiveRow = async (
        invKey: string,
        convId: string,
        evidenceJson: string | null,
      ) => {
        const p: NativeToolProducer = {
          ...producer,
          conversationId: convId,
          invocationKey: invKey,
        };
        const sid = nativeToolSessionId(p);
        const key = `${sid}:leaf`;
        await authority.issueTurnAuthorityQueued(
          {
            scope: 'session',
            scopeId: sid,
            actor: 'author',
            projectPath: projectDir,
            permissions: ['tool:sync_chapter_state'],
            revisions: { 'closure.native-tool-producer': JSON.stringify(p) },
          },
          () => true,
        );
        await services.beginLeafOccurrenceQueued(
          {
            occurrenceKey: key,
            toolId: 'sync_chapter_state',
            origin: 'native-operation-tool',
            sessionId: sid,
            params,
            manifestRevision: p.manifestRevision,
          },
          () => undefined,
        );
        adapter.transactionSync((tx) =>
          tx.runSync(
            "UPDATE closure_pi_occurrences SET status='dispatching', evidence_json=? WHERE occurrence_key=?",
            evidenceJson,
            key,
          ),
        );
        return { key, producer: p };
      };
      const live = await registerLiveRow('sync-live-same-conv', '101', null);
      const readInConv = (convId: string) =>
        runWithLiveDispatchingConversationScope(convId, () =>
          adapter.transactionSync((tx) => readReceipts(fakeHost, tx, operation)),
        );
      // Untracked/orphaned dispatching row on conv 101 MUST fail closed even inside scope
      expect(() => readInConv('101')).toThrow('native-chapter-source-occurrence-unsettled');
      await trackActiveDispatchingOccurrence(
        live.producer,
        projectDir,
        live.key,
        nativeSourceHash,
        async () => {
          expect(readInConv('101')).toHaveLength(1);
          expect(() =>
            adapter.transactionSync((tx) => readReceipts(fakeHost, tx, operation)),
          ).toThrow('native-chapter-source-occurrence-unsettled');
          expect(() => readInConv('999')).toThrow('native-chapter-source-occurrence-unsettled');
          adapter.transactionSync((tx) =>
            tx.runSync(
              'UPDATE closure_pi_occurrences SET evidence_json=? WHERE occurrence_key=?',
              JSON.stringify({ kind: 'unproved-partial' }),
              live.key,
            ),
          );
          expect(() => readInConv('101')).toThrow('native-chapter-source-occurrence-unsettled');
        },
      );
    } finally {
      await adapter.close();
    }
  });
});
