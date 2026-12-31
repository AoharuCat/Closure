import { afterEach, describe, expect, it } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME, type PiNativeOperationRef } from '@closure/shared-contracts';
import type { RunSnapshot } from '@closure/desktop-agent';
import { revokePath } from '@closure/shell-core/core/pathGuard';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  createNativeChapterCheckpointStore,
  type ChapterCheckpointQualification,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import {
  buildValidChapterSnapshot as buildValidSnapshot,
  createChapterResumabilityTempProject,
  seedOrphanedConsumedOccurrenceScenario,
  seedResumableTerminalReviewScenario,
  seedWorkbenchReopenGuardScenario,
} from './chapterCheckpointResumabilityFixture';
import { canReopenClosedWorkbenchCheckpointForChapterResumeInTx } from '../../main/runtime/piDurable/dialogueHost/ports/chapterResumeCheckpointHelper';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import {
  listInterruptedChapterChainEntriesDetached,
  listInterruptedChapterChainsDetached,
} from '../../main/runtime/piDurable/interruptedChapterChains';
import {
  __resetDurableGatewayFacadeForTest,
  closeAllDurableStores,
  durableRunBridgeImpl,
  installDurableGatewayFacade,
} from '../../main/runtime/durableGatewayFacade';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';
const tempProjects: string[] = [];
const adapters: BetterSqliteAdapter[] = [];
const hostClosers: Array<() => Promise<void>> = [];

const createTempProject = (prefix?: string) =>
  createChapterResumabilityTempProject(tempProjects, prefix);

afterEach(async () => {
  _setModelConfigDirForTest(null);
  while (hostClosers.length > 0) {
    await hostClosers.pop()!();
  }
  while (adapters.length > 0) {
    await adapters.pop()!.close();
  }
  __resetDurableGatewayFacadeForTest();
  for (const dir of tempProjects.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('NativeChapterCheckpointStore non-paused resumability & live-running guard', () => {
  it('reads and consumes resumable error and aborted checkpoints while rejecting non-resumable ones', () => {
    const projectPath = createTempProject();
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));

    let cancelledFlag = false;
    const operation: PiNativeOperationRef = {
      projectPath,
      sessionId: 'op-sess-1',
      originalRequestId: 'orig-req-1',
    };
    const store = createNativeChapterCheckpointStore({
      projectPath,
      now: () => 2000,
      qualify: (_tx, _op, _cancelling, parentSessionId): ChapterCheckpointQualification => ({
        bindingHash: 'bind-hash-1',
        actor: 'author',
        invocationKey: `chapter:${parentSessionId}`,
        cancelled: cancelledFlag,
      }),
    });

    // 1. Resumable error checkpoint can be read and consumed.
    const errorSnap = buildValidSnapshot(projectPath, 'sess-err', operation, {
      runId: 'run-err',
      status: 'error',
      resumable: true,
      failedNodeId: 'draft-writer-agent',
      completedNodeCount: 2,
    });
    const errRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-err',
        operation,
        snapshot: errorSnap,
      }),
    );
    const readErr = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-err', expectedRunId: 'run-err' }),
    );
    expect(readErr?.ref).toEqual(errRef);
    expect((readErr?.snapshot as Record<string, unknown>).status).toBe('error');
    expect((readErr?.snapshot as Record<string, unknown>).failedNodeId).toBe('draft-writer-agent');

    const claimErr = adapter.transactionSync((tx) => store.consume(tx, errRef));
    expect(claimErr.kind).toBe('native-chapter-checkpoint-claim');
    expect(() =>
      adapter.transactionSync((tx) =>
        store.read(tx, { projectPath, parentSessionId: 'sess-err', expectedRunId: 'run-err' }),
      ),
    ).toThrow('consumed');

    // 2. Resumable aborted checkpoint can be read and consumed.
    const abortedSnap = buildValidSnapshot(projectPath, 'sess-abort', operation, {
      runId: 'run-abort',
      status: 'aborted',
      resumable: true,
    });
    const abortRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-abort',
        operation,
        snapshot: abortedSnap,
      }),
    );
    const readAbort = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-abort', expectedRunId: 'run-abort' }),
    );
    expect(readAbort?.ref).toEqual(abortRef);
    const claimAbort = adapter.transactionSync((tx) => store.consume(tx, abortRef));
    expect(claimAbort.kind).toBe('native-chapter-checkpoint-claim');

    // 3. Non-resumable error checkpoint refuses read and consume with not-paused.
    const fatalSnap = buildValidSnapshot(projectPath, 'sess-fatal', operation, {
      runId: 'run-fatal',
      status: 'error',
      resumable: false,
    });
    const fatalRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-fatal',
        operation,
        snapshot: fatalSnap,
      }),
    );
    expect(() =>
      adapter.transactionSync((tx) =>
        store.read(tx, { projectPath, parentSessionId: 'sess-fatal', expectedRunId: 'run-fatal' }),
      ),
    ).toThrow('terminal');
    expect(() => adapter.transactionSync((tx) => store.consume(tx, fatalRef))).toThrow('terminal');

    // 4. Explicit cancellation seals resumable error checkpoint to terminal via reconcileCancelled.
    const cancelTargetSnap = buildValidSnapshot(projectPath, 'sess-cancel', operation, {
      runId: 'run-cancel',
      status: 'error',
      resumable: true,
    });
    const cancelRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-cancel',
        operation,
        snapshot: cancelTargetSnap,
      }),
    );
    cancelledFlag = true;
    const reconciled = adapter.transactionSync((tx) =>
      store.reconcileCancelled(tx, { parentSessionId: 'sess-cancel', expectedRunId: 'run-cancel' }),
    );
    expect(reconciled?.runId).toBe('run-cancel');
    cancelledFlag = false;
    expect(() =>
      adapter.transactionSync((tx) =>
        store.read(tx, {
          projectPath,
          parentSessionId: 'sess-cancel',
          expectedRunId: 'run-cancel',
        }),
      ),
    ).toThrow('terminal');
    expect(() => adapter.transactionSync((tx) => store.consume(tx, cancelRef))).toThrow(
      'revision-conflict',
    );
    const sealedCheckpoint = adapter.transactionSync((tx) =>
      store.read(tx, {
        projectPath,
        parentSessionId: 'sess-cancel',
        expectedRunId: 'run-cancel',
        forCancellation: true,
      }),
    );
    expect(sealedCheckpoint?.ref.revision).toBe(2);
    expect(() => adapter.transactionSync((tx) => store.consume(tx, sealedCheckpoint!.ref))).toThrow(
      'terminal',
    );
  });

  it('protects live in-process running chains while allowing cold recovery of orphan running checkpoints', () => {
    const projectPath = createTempProject();
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapters.push(adapter);
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));

    let liveInProcess = true;
    const operation: PiNativeOperationRef = {
      projectPath,
      sessionId: 'op-live',
      originalRequestId: 'req-live',
    };
    const store = createNativeChapterCheckpointStore({
      projectPath,
      now: () => 3000,
      qualify: (_tx, _op, _cancelling, parentSessionId) => ({
        bindingHash: 'bind-live',
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        invocationKey: `chapter:${parentSessionId}`,
        cancelled: false,
      }),
      isLiveRunning: () => liveInProcess,
    });

    const runningSnap = buildValidSnapshot(projectPath, 'sess-run', operation, {
      runId: 'run-orphan-1',
      status: 'running',
      resumable: true,
    });
    const runRef = adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-run',
        operation,
        snapshot: runningSnap,
      }),
    );

    // While live in-process, read/consume must refuse to prevent double-run stomp!
    expect(() =>
      adapter.transactionSync((tx) =>
        store.read(tx, { projectPath, parentSessionId: 'sess-run', expectedRunId: 'run-orphan-1' }),
      ),
    ).toThrow('not-paused');
    expect(() => adapter.transactionSync((tx) => store.consume(tx, runRef))).toThrow('not-paused');

    // Once the previous process died / executor is no longer live, read & consume succeed cleanly.
    liveInProcess = false;
    const recovered = adapter.transactionSync((tx) =>
      store.read(tx, { projectPath, parentSessionId: 'sess-run', expectedRunId: 'run-orphan-1' }),
    );
    expect(recovered?.ref).toEqual(runRef);
    expect((recovered?.snapshot as Record<string, unknown>).runId).toBe('run-orphan-1');
    const claim = adapter.transactionSync((tx) => store.consume(tx, runRef));
    expect(claim.kind).toBe('native-chapter-checkpoint-claim');
  });
});

describe('Detached interrupted chapter-chain scanner', () => {
  it('lists orphan running, interrupted, and resumable error chains with runId while excluding live, paused, aborted, and cancelled chains', async () => {
    const projectPath = createTempProject();
    const runtimeDir = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const sqlitePath = join(runtimeDir, 'pi-durable.sqlite');

    const adapter = BetterSqliteAdapter.open(sqlitePath);
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 10_000);

      const seedOperation = (
        opSessionId: string,
        convId: string,
        cancelled: boolean,
      ): PiNativeOperationRef => {
        const op: PiNativeOperationRef = {
          projectPath,
          sessionId: opSessionId,
          originalRequestId: `req-${opSessionId}`,
        };
        tx.runSync(
          `INSERT INTO closure_pi_session_map (project_path, business_id, map_kind, conversation_id, created_at_ms)
           VALUES (?, ?, 'oneshot', ?, 10000)`,
          projectPath,
          opSessionId,
          convId,
        );
        tx.runSync(
          `INSERT INTO closure_pi_authority
             (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
              policy_ceiling, permissions_json, revisions_json, basis_epoch, updated_at_ms)
           VALUES ('conversation', ?, ?, ?, 1, 0, ?, 'allow', '{}', '{}', 1, 10000)`,
          convId,
          DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath,
          cancelled ? 1 : 0,
        );
        tx.runSync(
          `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
           VALUES (?, ?, 'hash', '{}', 10000)`,
          convId,
          op.originalRequestId,
        );
        return op;
      };

      const store = createNativeChapterCheckpointStore({
        projectPath,
        now: () => 12_345,
        qualify: (_t, _op, _c, parentSessionId) => ({
          bindingHash: 'bind-scan',
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          invocationKey: `chapter:${parentSessionId}`,
          cancelled: false,
        }),
      });

      // 1. Orphan running -> included
      const opOrphan = seedOperation('op-orphan', 'conv-orphan', false);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-orphan',
        operation: opOrphan,
        snapshot: buildValidSnapshot(projectPath, 'sess-orphan', opOrphan, {
          runId: 'run-orphan',
          status: 'running',
          resumable: true,
        }),
      });

      // 2. Resumable error -> included with failedNodeId
      const opErr = seedOperation('op-error', 'conv-error', false);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-error',
        operation: opErr,
        snapshot: buildValidSnapshot(projectPath, 'sess-error', opErr, {
          runId: 'run-error',
          status: 'error',
          resumable: true,
          failedNodeId: 'draft-writer-agent',
        }),
      });

      // 3. Live running -> excluded via isSessionRunning
      const opLive = seedOperation('op-live', 'conv-live', false);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-live',
        operation: opLive,
        snapshot: buildValidSnapshot(projectPath, 'sess-live', opLive, {
          runId: 'run-live',
          status: 'running',
          resumable: true,
        }),
      });

      // 4. Normal paused -> excluded (existing normal pause card handles it)
      const opPaused = seedOperation('op-paused', 'conv-paused', false);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-paused',
        operation: opPaused,
        snapshot: buildValidSnapshot(projectPath, 'sess-paused', opPaused, {
          runId: 'run-paused',
          status: 'paused',
        }),
      });

      // 5. Author aborted -> excluded from abnormal crash banner
      const opAborted = seedOperation('op-aborted', 'conv-aborted', false);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-aborted',
        operation: opAborted,
        snapshot: buildValidSnapshot(projectPath, 'sess-aborted', opAborted, {
          runId: 'run-aborted',
          status: 'aborted',
          resumable: true,
        }),
      });

      // 6. Cancelled authority -> excluded
      const opCancelled = seedOperation('op-cancelled', 'conv-cancelled', true);
      store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-cancelled',
        operation: opCancelled,
        snapshot: buildValidSnapshot(projectPath, 'sess-cancelled', opCancelled, {
          runId: 'run-cancelled',
          status: 'running',
          resumable: true,
        }),
      });

      // 7. Orphan consumed + claim_id IS NOT NULL (crashed right after consume() before next persist) -> included!
      const opConsumedOrphan = seedOperation('op-consumed-orphan', 'conv-consumed-orphan', false);
      const consumedOrphanRef = store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-consumed-orphan',
        operation: opConsumedOrphan,
        snapshot: buildValidSnapshot(projectPath, 'sess-consumed-orphan', opConsumedOrphan, {
          runId: 'run-consumed-orphan',
          status: 'paused',
          resumable: true,
        }),
      });
      store.consume(tx, consumedOrphanRef);

      // 8. Live consumed + claim_id IS NOT NULL (currently executing in memory) -> excluded!
      const opConsumedLive = seedOperation('op-consumed-live', 'conv-consumed-live', false);
      const consumedLiveRef = store.persist(tx, {
        projectPath,
        parentSessionId: 'sess-consumed-live',
        operation: opConsumedLive,
        snapshot: buildValidSnapshot(projectPath, 'sess-consumed-live', opConsumedLive, {
          runId: 'run-consumed-live',
          status: 'paused',
          resumable: true,
        }),
      });
      store.consume(tx, consumedLiveRef);
    });
    await adapter.close();

    const entries = listInterruptedChapterChainEntriesDetached({
      projectPath,
      isSessionRunning: (sid) => sid === 'sess-live' || sid === 'sess-consumed-live',
    });
    expect(entries.map((e) => e.item.id).sort()).toEqual([
      'sess-consumed-orphan',
      'sess-error',
      'sess-orphan',
    ]);

    const consumedOrphanEntry = entries.find((e) => e.item.id === 'sess-consumed-orphan')!;
    expect(consumedOrphanEntry.runId).toBe('run-consumed-orphan');
    expect(consumedOrphanEntry.item.status).toBe('interrupted');
    expect(consumedOrphanEntry.item.resumable).toBe(true);

    const errEntry = entries.find((e) => e.item.id === 'sess-error')!;
    expect(errEntry.runId).toBe('run-error');
    expect(errEntry.item).toMatchObject({
      kind: 'chapter-chain',
      id: 'sess-error',
      sessionId: 'sess-error',
      chapterId: 'ch-001',
      status: 'error',
      failedNodeId: 'draft-writer-agent',
      completedNodeCount: 2,
      totalNodeCount: 4,
      resumable: true,
    });

    const orphanEntry = entries.find((e) => e.item.id === 'sess-orphan')!;
    expect(orphanEntry.runId).toBe('run-orphan');
    expect(orphanEntry.item.status).toBe('interrupted');

    const items = listInterruptedChapterChainsDetached({
      projectPath,
      isSessionRunning: (sid) => sid === 'sess-live' || sid === 'sess-consumed-live',
    });
    expect(items).toHaveLength(3);
  });
});

describe('durableGatewayFacade cold-resume seq monotonicity & dialogueHost cold continuation', () => {
  it('adopts max(seq) across chain segments after cold restart without duplicate segment/snapshot collision', async () => {
    const projectPath = createTempProject('durable-seq-');
    const validProjectId = '00001';
    const piDurableSqlitePath = join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    const makeSnap = (status: RunSnapshot['status'], completedNodes: string[]): RunSnapshot => ({
      runId: 'logical-chain-run-1',
      projectPath,
      status,
      currentNodeId: completedNodes.at(-1) ?? null,
      completedNodes,
      pendingNodes: ['reader-audit-agent'],
      artifacts: { chapter_brief_input: { episodeId: 'ep1' } },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    });

    installDurableGatewayFacade('recover', {
      resolveProjectIdentity: () => ({ projectId: validProjectId }),
    });
    await durableRunBridgeImpl.bindChainEffectScope({
      projectPath,
      parentSessionId: 'parent-seq',
      childSessionId: 'child-seq-1',
      mode: 'fresh',
    });
    await durableRunBridgeImpl.persistChainCheckpoint({
      projectPath,
      parentSessionId: 'parent-seq',
      stage: 'brief',
      status: 'running',
      snapshot: makeSnap('running', ['brief-compiler-node']),
    });
    await durableRunBridgeImpl.persistChainCheckpoint({
      projectPath,
      parentSessionId: 'parent-seq',
      stage: 'brief',
      status: 'paused',
      snapshot: makeSnap('paused', ['brief-compiler-node', 'brief-reviewer-agent']),
    });
    closeAllDurableStores();

    // Simulate cold restart with fresh in-memory facade state over existing pi-durable.sqlite
    installDurableGatewayFacade('recover', {
      resolveProjectIdentity: () => ({ projectId: validProjectId }),
    });
    const restored = await durableRunBridgeImpl.loadChainSnapshotForResume({
      projectPath,
      parentSessionId: 'parent-seq',
    });
    expect(restored?.completedNodes).toEqual(['brief-compiler-node', 'brief-reviewer-agent']);

    await durableRunBridgeImpl.persistChainCheckpoint({
      projectPath,
      parentSessionId: 'parent-seq',
      stage: 'draft',
      status: 'running',
      snapshot: makeSnap('running', [
        'brief-compiler-node',
        'brief-reviewer-agent',
        'draft-writer-agent',
      ]),
    });
    await durableRunBridgeImpl.persistChainCheckpoint({
      projectPath,
      parentSessionId: 'parent-seq',
      stage: 'draft',
      status: 'paused',
      snapshot: makeSnap('paused', [
        'brief-compiler-node',
        'brief-reviewer-agent',
        'draft-writer-agent',
      ]),
    });
    closeAllDurableStores();

    const db = new Database(piDurableSqlitePath, { readonly: true });
    try {
      const cpRow = db
        .prepare(
          'SELECT revision, seq FROM closure_pi_gateway_checkpoints WHERE parent_session_id = ?',
        )
        .get('parent-seq') as { revision: number; seq: number } | undefined;
      expect(cpRow?.revision).toBe(4);
      expect(cpRow?.seq).toBe(4);
    } finally {
      db.close();
    }
  });

  it('cleanly executes a continuation turn after cold host reopen on the same conversation', async () => {
    const projectPath = createTempProject('dialogue-cold-continue-');
    _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
    const modelRef = { keyId: 'key-cold', modelId: 'model-cold' };
    const resolveExternalModel = finiteHttpModelResolver([modelRef]);
    let callCount = 0;

    const makeGateway = () => {
      const gw = createGatewayModels({
        gatewayDispatch: async () => {
          callCount += 1;
          return {
            model: modelRef.modelId,
            text: `reply-${callCount}`,
            finishReason: 'stop',
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          };
        },
      });
      gw.setModelHardLimits(modelRef.keyId, modelRef.modelId, {
        version: 1,
        provenance: 'test-cold-continue',
        contextWindow: 16384,
        maxOutputTokens: 2048,
      });
      return gw;
    };

    const hostA = await openClosureDialogueHost({
      projectPath,
      gateway: makeGateway(),
      resolveExternalModel,
    });
    const first = await hostA.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'sess-dialogue-1',
        requestId: 'turn-req-1',
        modelRef,
        systemPrompt: 'You are helpful.',
        userContent: 'First prompt',
        tools: [],
        permissionMode: 'auto',
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => ({ output: 'ok' }),
    );
    expect(first.status).toBe('completed');
    await hostA.close();

    // Cold reopen and continue on the exact same sessionId with a fresh requestId
    const hostB = await openClosureDialogueHost({
      projectPath,
      gateway: makeGateway(),
      resolveExternalModel,
    });
    hostClosers.push(() => hostB.close());

    const second = await hostB.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'sess-dialogue-1',
        requestId: 'turn-req-2-continue',
        modelRef,
        systemPrompt: 'You are helpful.',
        userContent: '请从上次中断处继续完成回复。',
        tools: [],
        permissionMode: 'auto',
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => ({ output: 'ok' }),
    );
    expect(second.status).toBe('completed');
    expect(callCount).toBe(2);
  });

  it('readCurrentChapterReview treats resumable error/aborted pointerStatus=paused rows as clean absence without false unavailable flag', () => {
    const projectPath = createTempProject('chapter-review-resumable-terminal-');
    const runtimeDir = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const adapter = BetterSqliteAdapter.open(join(runtimeDir, 'pi-durable.sqlite'));
    adapters.push(adapter);
    seedResumableTerminalReviewScenario(adapter, projectPath);

    expect(readCurrentChapterReview({ projectPath, sessionId: 'sess-res-err' })).toEqual({
      review: null,
      unavailable: null,
    });
    expect(readCurrentChapterReview({ projectPath, sessionId: 'sess-res-abort' })).toEqual({
      review: null,
      unavailable: null,
    });
    expect(readCurrentChapterReview({ projectPath, sessionId: 'sess-corrupt' })).toEqual({
      review: null,
      unavailable: {
        projectPath,
        sessionId: 'sess-corrupt',
        runId: 'run-corrupt',
        at: 4000,
        unavailableReason: 'checkpoint-unavailable',
      },
    });
  });

  it('reconciles orphaned consumed checkpoints with failed-no-effect on restart and refuses recovery on confirmed/unknown occurrences', () => {
    const projectPath = createTempProject('chapter-orphan-consumed-');
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapters.push(adapter);
    const { store1, mkStore, claimSafe, claimConfirmed } = seedOrphanedConsumedOccurrenceScenario(
      adapter,
      projectPath,
    );

    // While claims are live in store1, reconcileOrphanedConsumed must not touch them.
    expect(adapter.transactionSync((tx) => store1.reconcileOrphanedConsumed(tx))).toBe(0);
    // releaseClaim must refuse when a confirmed write occurrence exists AND evict activeClaimIds.
    const confirmedClaimId = adapter.transactionSync(
      (tx) =>
        tx.getSync<{ claim_id: string | null }>(
          "SELECT claim_id FROM closure_pi_chapter_current WHERE parent_session_id='sess-confirmed'",
        )?.claim_id ?? '',
    );
    expect(store1.hasActiveClaim(confirmedClaimId)).toBe(true);
    expect(adapter.transactionSync((tx) => store1.releaseClaim(tx, claimConfirmed))).toBe(false);
    expect(store1.hasActiveClaim(confirmedClaimId)).toBe(false);
    expect(claimSafe.kind).toBe('native-chapter-checkpoint-claim');

    // Cold restart: fresh store2 has an empty activeClaimIds set.
    const store2 = mkStore();
    expect(adapter.transactionSync((tx) => store2.reconcileOrphanedConsumed(tx))).toBe(1);

    const readRow = (sid: string) =>
      adapter.transactionSync((tx) =>
        tx.getSync<{ status: string; claim_id: string | null }>(
          'SELECT status,claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
          sid,
        ),
      );
    expect(readRow('sess-safe')).toEqual({ status: 'paused', claim_id: null });
    expect(readRow('sess-confirmed')?.status).toBe('consumed');
    expect(readRow('sess-confirmed')?.claim_id).toBeTruthy();
    expect(readRow('sess-unknown')?.status).toBe('consumed');
    expect(readRow('sess-unknown')?.claim_id).toBeTruthy();

    const reread = adapter.transactionSync((tx) =>
      store2.read(tx, { projectPath, parentSessionId: 'sess-safe', expectedRunId: 'run-safe' }),
    );
    expect(reread?.ref.runId).toBe('run-safe');
  });

  it('refuses workbench checkpoint reopen for orphaned consumed, stale running, or cancelled conversations', () => {
    const projectPath = createTempProject('chapter-reopen-guard-');
    const adapter = BetterSqliteAdapter.open(':memory:');
    adapters.push(adapter);
    seedWorkbenchReopenGuardScenario(adapter, projectPath);
    const check = (
      hasActiveClaim: (id: string) => boolean,
      isLiveRunning: (s: string) => boolean,
    ) =>
      adapter.transactionSync((tx) =>
        canReopenClosedWorkbenchCheckpointForChapterResumeInTx(tx, {
          projectPath,
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          conversationId: '10',
          requestId: 'leader-req-guard',
          hasActiveClaim,
          isLiveRunning,
        }),
      );

    expect(
      check(
        (id) => id === 'claim-live-1',
        () => false,
      ),
    ).toBe(true);
    // Orphaned consumed (claim_id not in current process activeClaimIds) -> MUST refuse.
    expect(
      check(
        () => false,
        () => false,
      ),
    ).toBe(false);
    // Stale running row without live host execution -> MUST refuse; live running -> allowed.
    adapter.transactionSync((tx) =>
      tx.runSync(
        "UPDATE closure_pi_chapter_current SET status='running', claim_id=NULL WHERE parent_session_id='sess-guard'",
      ),
    );
    expect(
      check(
        () => false,
        () => false,
      ),
    ).toBe(false);
    expect(
      check(
        () => false,
        (sid) => sid === 'sess-guard',
      ),
    ).toBe(true);
    // Cancelled parent conversation -> MUST refuse even when liveRunning is true.
    adapter.transactionSync((tx) =>
      tx.runSync(
        "UPDATE closure_pi_authority SET cancelled=1 WHERE scope='conversation' AND scope_id='10'",
      ),
    );
    expect(
      check(
        () => false,
        () => true,
      ),
    ).toBe(false);
  });
});
