import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { canonicalArgsHash } from '@closure/desktop-agent';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  __resetDurableGatewayFacadeForTest,
  closeAllDurableStores,
  closeDurableStoreForProject,
  durableBeginInvocation,
  durableGatewayOpenProjects,
  durableListInvocations,
  durableReadInvocation,
  durableRecordEffectIntent,
  durableResolveExternalConfirmation,
  durableRunBridgeImpl,
  durableSettleEffect,
  durableTranscriptOutboxSource,
  installDurableGatewayFacade,
  recordGatewayExternalConfirmationDecision,
  recoverDurableProjectStore,
  stopDurableRuntimeAdmission,
} from '../main/runtime/durableGatewayFacade';
import { sqliteUsable } from './durableStoreTestHarness';

describe('durableGatewayFacade (PiDurable 1.6.0 single-track unification)', () => {
  let root = '';

  beforeEach(() => {
    __resetDurableGatewayFacadeForTest();
    root = mkdtempSync(path.join(tmpdir(), 'closure-pidurable-facade-'));
    mkdirSync(root, { recursive: true });
    installDurableGatewayFacade('record', {
      resolveProjectIdentity: () => ({ projectId: 'proj-uni' }),
    });
  });

  afterEach(() => {
    closeAllDurableStores();
    __resetDurableGatewayFacadeForTest();
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it('100% bypasses SQLite effect state machine for pure read-only tool calls', async () => {
    const begun = await durableBeginInvocation({
      occurrenceKey: 'ro-read-1',
      toolId: 'read_chapters',
      origin: 'model',
      sessionId: 'sess-ro',
      projectPath: root,
      params: { mode: 'list' },
      effects: ['read'],
    });
    expect(begun.status).toBe('started');
    if (begun.status !== 'started') return;
    expect(begun.invocationId.startsWith('ro-')).toBe(true);
    await durableRecordEffectIntent({
      invocationId: begun.invocationId,
      toolId: 'read_chapters',
      origin: 'model',
      sessionId: 'sess-ro',
      projectPath: root,
      params: { mode: 'list' },
      effects: ['read'],
    });
    await durableSettleEffect({ invocationId: begun.invocationId, projectPath: root, ok: true });
    expect(durableGatewayOpenProjects().size).toBe(0);
    expect(
      existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);
    expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'runs.sqlite'))).toBe(
      false,
    );
  });

  it.skipIf(!sqliteUsable)(
    'deduplicates mutating occurrences, detects conflicts, and persists exclusively to pi-durable.sqlite',
    async () => {
      const req = {
        occurrenceKey: 'occ-write-1',
        toolId: 'write_file',
        origin: 'model' as const,
        sessionId: 'sess-1',
        projectPath: root,
        params: { path: 'chapters/ch1.md', content: 'hello' },
        effects: ['write' as const],
        manifestRevision: 'builtin@1',
      };
      const first = await durableBeginInvocation(req);
      expect(first.status).toBe('started');
      if (first.status !== 'started') return;

      // While open -> in-flight
      const inflight = await durableBeginInvocation(req);
      expect(inflight).toEqual({ status: 'in-flight', invocationId: first.invocationId });

      // Args mismatch -> conflict
      const conflict = await durableBeginInvocation({
        ...req,
        params: { path: 'chapters/ch1.md', content: 'tampered' },
      });
      expect(conflict.status).toBe('conflict');

      await durableRecordEffectIntent({ ...req, invocationId: first.invocationId });
      await durableSettleEffect({
        invocationId: first.invocationId,
        projectPath: root,
        ok: true,
        detail: 'written',
      });

      // Replaying confirmed occurrence -> reused (zero re-execution)
      const reused = await durableBeginInvocation(req);
      expect(reused).toEqual({
        status: 'reused',
        invocationId: first.invocationId,
        ok: true,
        detail: 'written',
      });

      expect(
        durableReadInvocation({ projectPath: root, invocationId: first.invocationId })?.state,
      ).toBe('confirmed');
      expect(durableListInvocations({ projectPath: root })).toHaveLength(1);
      expect(
        existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
      ).toBe(true);
      expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'runs.sqlite'))).toBe(
        false,
      );
    },
  );

  it.skipIf(!sqliteUsable)(
    'enforces bound external confirmation decisions and cold-start existing-only recovery',
    async () => {
      expect(recoverDurableProjectStore(root)).toBe('missing-store');
      const params = { prompt: 'sunset', path: 'assets/sunset.png' };
      const begun = await durableBeginInvocation({
        occurrenceKey: 'occ-ext-1',
        toolId: 'generate_image',
        origin: 'model',
        sessionId: 'sess-ext',
        projectPath: root,
        params,
        effects: ['external-mutation'],
        manifestRevision: 'ext@1',
      });
      if (begun.status !== 'started') throw new Error('expected started');

      const binding = {
        invocationId: begun.invocationId,
        occurrenceKey: 'occ-ext-1',
        argsHash: canonicalArgsHash(params),
        manifestRevision: 'ext@1',
        sessionId: 'sess-ext',
        projectPath: root,
      };
      expect(
        durableResolveExternalConfirmation({
          toolId: 'generate_image',
          confirmation: 'always',
          projectPath: root,
          binding,
        }).status,
      ).toBe('unavailable');

      const handle = durableGatewayOpenProjects().get(root)!;
      recordGatewayExternalConfirmationDecision(handle, {
        occurrenceKey: 'occ-ext-1',
        toolId: 'generate_image',
        argsHash: binding.argsHash,
        manifestRevision: 'ext@1',
        sessionId: 'sess-ext',
        decision: 'approved',
        approvalRef: 'grant-42',
      });
      expect(
        durableResolveExternalConfirmation({
          toolId: 'generate_image',
          confirmation: 'always',
          projectPath: root,
          binding,
        }),
      ).toEqual({
        status: 'approved',
        approvalRef: 'grant-42',
      });
      // Tampered argsHash denied
      expect(
        durableResolveExternalConfirmation({
          toolId: 'generate_image',
          confirmation: 'always',
          projectPath: root,
          binding: { ...binding, argsHash: 'bad-hash' },
        }).status,
      ).toBe('denied');
    },
  );

  it.skipIf(!sqliteUsable)(
    'supports outbox drain, chain checkpoints across cold restart, and admission stop',
    async () => {
      await durableRunBridgeImpl.bindChainEffectScope({
        projectPath: root,
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        mode: 'fresh',
      });
      await durableRunBridgeImpl.persistChainCheckpoint({
        projectPath: root,
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        stage: 'draft',
        status: 'paused',
        snapshot: {
          runId: 'run-1',
          projectPath: root,
          status: 'paused',
          currentNodeId: 'draft-writer-agent',
          completedNodes: ['brief-compiler-node'],
          pendingNodes: ['draft-writer-agent'],
          artifacts: {},
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        },
      });
      const handle = durableGatewayOpenProjects().get(root)!;
      handle.db
        .prepare(
          "INSERT INTO closure_pi_gateway_outbox (outbox_id, session_id, message_id, sequence, payload_json, state, created_at_ms) VALUES ('obx-1', 'parent-1', 'msg-1', 1, '{\"id\":\"msg-1\"}', 'pending', ?)",
        )
        .run(Date.now());
      const pending = await durableTranscriptOutboxSource.listPending({
        projectPath: root,
        sessionId: 'parent-1',
      });
      expect(pending).toHaveLength(1);
      await durableTranscriptOutboxSource.acknowledge({
        projectPath: root,
        sessionId: 'parent-1',
        outboxId: 'obx-1',
        messageId: 'msg-1',
        sequence: 1,
      });
      expect(
        await durableTranscriptOutboxSource.listPending({
          projectPath: root,
          sessionId: 'parent-1',
        }),
      ).toHaveLength(0);

      expect(closeDurableStoreForProject(root)).toBe(1);
      const restored = await durableRunBridgeImpl.loadChainSnapshotForResume({
        projectPath: root,
        parentSessionId: 'parent-1',
      });
      expect(restored?.completedNodes).toEqual(['brief-compiler-node']);

      stopDurableRuntimeAdmission();
      await expect(
        durableBeginInvocation({
          occurrenceKey: 'after-stop',
          toolId: 'write_file',
          origin: 'model',
          sessionId: 'parent-1',
          projectPath: root,
          params: { path: 'a.md' },
          effects: ['write'],
        }),
      ).rejects.toThrow('durable-runtime-admission-stopped');
    },
  );
});
