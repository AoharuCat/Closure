import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const registeredIpcHandlers = new Map<
  string,
  (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown
>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(
      (channel: string, listener: (e: Electron.IpcMainInvokeEvent, ...a: unknown[]) => unknown) => {
        registeredIpcHandlers.set(channel, listener);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      registeredIpcHandlers.delete(channel);
    }),
  },
}));

import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  __resetDurableGatewayFacadeForTest,
  closeAllDurableStores,
  durableBeginInvocation,
  durableFacadeOwnerInstanceId,
  durableGatewayOpenProjects,
  durableRecordEffectIntent,
  durableSettleEffect,
  installDurableGatewayFacade,
  isDeterministicPreDispatchNoEffectFailure,
  reconcileStaleBlockedUnknownClaims,
  recoverDurableProjectStore,
  releaseGatewayResourceClaim,
  sealLegacyDurableForRestore,
} from '../main/runtime/durableGatewayFacade';
import {
  deriveTargetResources,
  isProvablySideEffectFreeHistoricalFalsePositive,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayReconcile';
import {
  listBlockedGatewayClaimsForProject,
  releaseBlockedGatewayClaimForProject,
} from '../main/runtime/gatewayClaimsService';
import { sealProjectWritesForRestore } from '@closure/storage-engine/fs/projectWriteLock';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { registerGatewayClaimsIpc } from '../main/ipc/gatewayClaimsIpc';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_SUBDIR,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import { sqliteUsable } from './durableStoreTestHarness';

describe('PiDurable 1.6.0 blocked-unknown recovery & pre-dispatch anchored invariants', () => {
  let root = '';

  beforeEach(() => {
    __resetDurableGatewayFacadeForTest();
    root = mkdtempSync(path.join(tmpdir(), 'closure-pidurable-reconcile-'));
    mkdirSync(root, { recursive: true });
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    registeredIpcHandlers.clear();
    closeAllDurableStores();
    __resetDurableGatewayFacadeForTest();
    if (root) revokeWritableProjectRoot(root);
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it('strictly anchors pre-dispatch no-effect failures and rejects free-text structured-content-reports-failure:*', () => {
    expect(
      isDeterministicPreDispatchNoEffectFailure('workbench-source-effect-adapter-unavailable'),
    ).toBe(true);
    expect(
      isDeterministicPreDispatchNoEffectFailure('Error: custom-adapter-unavailable: missing'),
    ).toBe(true);
    expect(isDeterministicPreDispatchNoEffectFailure('showcase-sandbox-readonly: blocked')).toBe(
      true,
    );
    expect(
      isDeterministicPreDispatchNoEffectFailure(
        'structured-content-reports-failure: workbench-source-effect-adapter-unavailable',
      ),
    ).toBe(false);
    expect(
      isDeterministicPreDispatchNoEffectFailure(
        'Error: structured-content-reports-failure: adapter-unavailable',
      ),
    ).toBe(false);
    expect(isDeterministicPreDispatchNoEffectFailure('remote 500 timeout after billing')).toBe(
      false,
    );
    expect(isDeterministicPreDispatchNoEffectFailure('')).toBe(false);
    expect(isDeterministicPreDispatchNoEffectFailure(undefined)).toBe(false);
  });

  it.skipIf(!sqliteUsable)(
    'deterministic pre-dispatch failure releases claim immediately without blocked-unknown poisoning',
    async () => {
      installDurableGatewayFacade('record', {
        resolveProjectIdentity: () => ({ projectId: 'proj-1' }),
      });
      const begun = await durableBeginInvocation({
        occurrenceKey: 'occ-pre-fail',
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-1',
        projectPath: root,
        params: { path: 'chapters/ch1.md', content: 'hi' },
        effects: ['write'],
      });
      expect(begun.status).toBe('started');
      if (begun.status !== 'started') return;
      await durableRecordEffectIntent({
        invocationId: begun.invocationId,
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-1',
        projectPath: root,
        params: { path: 'chapters/ch1.md', content: 'hi' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: begun.invocationId,
        projectPath: root,
        ok: false,
        detail: 'workbench-source-effect-adapter-unavailable: no adapter',
      });
      const handle = durableGatewayOpenProjects().get(root)!;
      const claim = handle.db.prepare('SELECT state FROM closure_pi_gateway_claims').get() as {
        state: string;
      };
      expect(claim.state).toBe('released');
      expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'runs.sqlite'))).toBe(
        false,
      );
      expect(
        existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
      ).toBe(true);
    },
  );

  it.skipIf(!sqliteUsable)(
    'cold-start recovery releases dead previous-process local write lock but RETAINS non-idempotent external/billing blocked-unknown lock',
    async () => {
      // Process 1: local write fails unknown + billing image tool fails unknown
      installDurableGatewayFacade('recover', {
        resolveProjectIdentity: () => ({ projectId: 'proj-2' }),
      });
      const localBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-local-crash',
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-a',
        projectPath: root,
        params: { path: 'chapters/ch1.md', content: 'x' },
        effects: ['write'],
      });
      if (localBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: localBegun.invocationId,
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-a',
        projectPath: root,
        params: { path: 'chapters/ch1.md', content: 'x' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: localBegun.invocationId,
        projectPath: root,
        ok: false,
        detail: 'process-crash-mid-write',
      });

      const billingBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-billing-crash',
        toolId: 'generate_image',
        origin: 'model',
        sessionId: 'sess-b',
        projectPath: root,
        params: { prompt: 'castle', path: 'assets/cover.png' },
        effects: ['external-mutation'],
      });
      if (billingBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: billingBegun.invocationId,
        toolId: 'generate_image',
        origin: 'model',
        sessionId: 'sess-b',
        projectPath: root,
        params: { prompt: 'castle', path: 'assets/cover.png' },
        effects: ['external-mutation'],
      });
      await durableSettleEffect({
        invocationId: billingBegun.invocationId,
        projectPath: root,
        ok: false,
        detail: 'network-timeout-after-dispatch',
      });
      closeAllDurableStores();

      // Process 2 (cold restart): new ownerInstanceId
      installDurableGatewayFacade('recover', {
        resolveProjectIdentity: () => ({ projectId: 'proj-2' }),
      });
      expect(recoverDurableProjectStore(root)).toBe('available');
      const handle = durableGatewayOpenProjects().get(root)!;
      const newOwner = durableFacadeOwnerInstanceId()!;

      // Add a live 'held' claim belonging to current process -> must NEVER be touched
      const liveBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-live-held',
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-c',
        projectPath: root,
        params: { path: 'chapters/ch2.md', content: 'live' },
        effects: ['write'],
      });
      if (liveBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: liveBegun.invocationId,
        toolId: 'write_file',
        origin: 'model',
        sessionId: 'sess-c',
        projectPath: root,
        params: { path: 'chapters/ch2.md', content: 'live' },
        effects: ['write'],
      });

      const reconciled = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: newOwner,
        includeDeadPreviousProcessOwners: true,
      });
      expect(reconciled.ok).toBe(true);
      if (!reconciled.ok) return;

      // Dead previous-process local write released
      expect(reconciled.value.released).toHaveLength(1);
      expect(reconciled.value.released[0].reason).toBe('cold-start-dead-previous-owner');

      // Non-idempotent billing/external claim RETAINED
      expect(reconciled.value.retainedExternal).toHaveLength(1);
      expect(reconciled.value.retainedExternal[0].toolId).toBe('generate_image');

      // Audit events logged
      const events = handle.db
        .prepare('SELECT kind FROM closure_pi_gateway_events ORDER BY event_id ASC')
        .all() as Array<{ kind: string }>;
      expect(events.map((e) => e.kind)).toContain('stale-blocked-unknown-reconciled');
      expect(events.map((e) => e.kind)).toContain('cold-start-external-blocked-unknown-retained');

      // Live 'held' claim untouched
      const liveClaims = handle.db
        .prepare("SELECT resource_id FROM closure_pi_gateway_claims WHERE state = 'held'")
        .all();
      expect(liveClaims).toHaveLength(1);

      // Explicit author release still works for retained billing claim
      const manualRelease = releaseGatewayResourceClaim(handle, {
        resourceId: reconciled.value.retainedExternal[0].resourceId,
        evidenceRef: 'author-verified-no-charge',
        actorSessionId: 'author-1',
      });
      expect(manualRelease.ok).toBe(true);
    },
  );

  it.skipIf(!sqliteUsable)(
    'isolates locks with fine-grained resource keys and releases immediately on first-party failed-no-effect disposition',
    async () => {
      expect(deriveTargetResources('00001', root, {}, 'relationship_graph_update')).toEqual([
        'field:relationship_graph',
      ]);
      expect(deriveTargetResources('00001', root, {}, 'configure_writing_style_and_rules')).toEqual(
        ['file:settings/writing-rules.json'],
      );
      expect(deriveTargetResources('00001', root, {}, 'start_batch')).toEqual(['batch:state']);
      expect(
        deriveTargetResources('00001', root, { materialId: 'mat-9' }, 'media_transcribe'),
      ).toEqual(['media:transcribe:mat-9']);

      installDurableGatewayFacade('record', {
        resolveProjectIdentity: () => ({ projectId: '00001' }),
      });

      // Poison `file:settings/writing-rules.json` with an unknown failure
      const blockedBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-rules-unknown',
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-iso',
        projectPath: root,
        params: { applyBuiltInSuiteId: 'suite-1' },
        effects: ['write'],
      });
      if (blockedBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: blockedBegun.invocationId,
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-iso',
        projectPath: root,
        params: { applyBuiltInSuiteId: 'suite-1' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: blockedBegun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail: 'simulated-crash',
      });

      // Unrelated tools (`relationship_graph_update`, `start_batch`) MUST NOT be blocked!
      const graphBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-graph-noop',
        toolId: 'relationship_graph_update',
        origin: 'model',
        sessionId: 'sess-iso',
        projectPath: root,
        params: { actions: [] },
        effects: ['write'],
      });
      if (graphBegun.status !== 'started') throw new Error('expected started');
      await expect(
        durableRecordEffectIntent({
          invocationId: graphBegun.invocationId,
          toolId: 'relationship_graph_update',
          origin: 'model',
          sessionId: 'sess-iso',
          projectPath: root,
          params: { actions: [] },
          effects: ['write'],
        }),
      ).resolves.toBeUndefined();

      // First-party effectNoOp (`failed-no-effect`) releases lock immediately
      await durableSettleEffect({
        invocationId: graphBegun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'failed-no-effect',
        detail: 'first-party-no-effect:relationship-graph-locked',
      });
      const handle = durableGatewayOpenProjects().get(root)!;
      const graphClaim = handle.db
        .prepare(
          "SELECT state FROM closure_pi_gateway_claims WHERE resource_id = 'field:relationship_graph'",
        )
        .get() as { state: string };
      expect(graphClaim.state).toBe('released');
      const graphInv = handle.db
        .prepare(
          'SELECT state, effect_state FROM closure_pi_gateway_invocations WHERE invocation_id = ?',
        )
        .get(graphBegun.invocationId) as { state: string; effect_state: string };
      expect(graphInv).toEqual({ state: 'failed', effect_state: 'failed-no-effect' });
    },
  );

  it.skipIf(!sqliteUsable)(
    'self-heals legacy project 00001 unproven-builtin-effect unknown invocation on cold start so sealLegacyDurableForRestore passes',
    async () => {
      installDurableGatewayFacade('recover', {
        resolveProjectIdentity: () => ({ projectId: '00001' }),
      });
      const begun = await durableBeginInvocation({
        occurrenceKey: 'occ-legacy-list-presets',
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-legacy',
        projectPath: root,
        params: { action: 'list_presets' },
        effects: ['write'],
      });
      if (begun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: begun.invocationId,
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-legacy',
        projectPath: root,
        params: { action: 'list_presets' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: begun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail:
          'unproven-builtin-effect:no-application-evidence:当前全局预设库（~/.closure/writing-presets/）尚无已保存预设。',
      });
      // Simulate historical coarse mutation:00001 row as found on project 00001
      const oldHandle = durableGatewayOpenProjects().get(root)!;
      oldHandle.db
        .prepare(
          "UPDATE closure_pi_gateway_claims SET resource_id = 'mutation:00001' WHERE holder_invocation_id = ?",
        )
        .run(begun.invocationId);
      closeAllDurableStores();

      // Cold restart: new owner reconciles both claim AND invocation
      installDurableGatewayFacade('recover', {
        resolveProjectIdentity: () => ({ projectId: '00001' }),
      });
      expect(recoverDurableProjectStore(root)).toBe('available');
      const handle = durableGatewayOpenProjects().get(root)!;
      const rec = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: durableFacadeOwnerInstanceId()!,
        includeDeadPreviousProcessOwners: true,
      });
      expect(rec.ok).toBe(true);
      if (!rec.ok) return;
      expect(rec.value.released).toHaveLength(1);
      expect(rec.value.released[0].reason).toBe('historical-conditional-readonly-no-effect');

      const invAfter = handle.db
        .prepare(
          'SELECT state, effect_state FROM closure_pi_gateway_invocations WHERE invocation_id = ?',
        )
        .get(begun.invocationId) as { state: string; effect_state: string };
      expect(invAfter).toEqual({ state: 'failed', effect_state: 'failed-no-effect' });

      // sealLegacyDurableForRestore MUST now succeed with zero legacy-unsettled-invocation!
      let attached: { finishDrain: () => Promise<void> } | undefined;
      sealLegacyDurableForRestore({
        projectPath: root,
        attach: (_name: string, participant: { finishDrain: () => Promise<void> }) => {
          attached = participant;
        },
      } as unknown as Parameters<typeof sealLegacyDurableForRestore>[0]);
      expect(attached).toBeDefined();
      await expect(attached!.finishDrain()).resolves.toBeUndefined();
    },
  );

  it.skipIf(!sqliteUsable)(
    'exposes guarded agent:list-gateway-claims & agent:release-gateway-claim with zero lazy DB creation and 00000 sandbox denial',
    async () => {
      allowWritableProjectRoot(root);
      const disposeIpc = registerGatewayClaimsIpc();
      const listHandler = registeredIpcHandlers.get('agent:list-gateway-claims');
      const releaseHandler = registeredIpcHandlers.get('agent:release-gateway-claim');
      expect(listHandler).toBeTypeOf('function');
      expect(releaseHandler).toBeTypeOf('function');

      const makeMainFrameEvent = (senderId: number): Electron.IpcMainInvokeEvent => {
        const frame = { id: 1 };
        return {
          sender: { id: senderId, mainFrame: frame, isDestroyed: () => false },
          senderFrame: frame,
        } as unknown as Electron.IpcMainInvokeEvent;
      };

      try {
        // 1. Project with NO pi-durable.sqlite -> returns [] and NEVER creates DB
        registerShowcaseSenderProjectResolver(() => root);
        const emptyList = await listHandler!(makeMainFrameEvent(101));
        expect(emptyList).toEqual([]);
        expect(
          existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
        ).toBe(false);

        // 2. 00000 showcase sandbox -> list returns [], release throws showcase-sandbox-readonly
        const sandboxDir = path.join(root, SHOWCASE_SANDBOX_SUBDIR);
        mkdirSync(sandboxDir, { recursive: true });
        registerShowcaseSenderProjectResolver(() => sandboxDir);
        expect(await listHandler!(makeMainFrameEvent(102))).toEqual([]);
        await expect(
          releaseHandler!(makeMainFrameEvent(102), {
            resourceId: 'mutation:00000',
            reason: 'should be denied',
          }),
        ).rejects.toThrow('showcase-sandbox-readonly');

        // 3. Active normal project with blocked-unknown claim -> list + reject invalid + release + audit + seal passes
        registerShowcaseSenderProjectResolver(() => root);
        installDurableGatewayFacade('record', {
          resolveProjectIdentity: () => ({ projectId: 'proj-ipc' }),
        });
        const begun = await durableBeginInvocation({
          occurrenceKey: 'occ-ipc-block',
          toolId: 'generate_image',
          origin: 'model',
          sessionId: 'sess-ipc',
          projectPath: root,
          params: { prompt: 'tower' },
          effects: ['external-mutation'],
        });
        if (begun.status !== 'started') throw new Error('expected started');
        await durableRecordEffectIntent({
          invocationId: begun.invocationId,
          toolId: 'generate_image',
          origin: 'model',
          sessionId: 'sess-ipc',
          projectPath: root,
          params: { prompt: 'tower' },
          effects: ['external-mutation'],
        });
        await durableSettleEffect({
          invocationId: begun.invocationId,
          projectPath: root,
          ok: false,
          disposition: 'unknown',
          detail: 'remote-timeout-after-dispatch',
        });

        const listed = (await listHandler!(makeMainFrameEvent(101))) as Array<{
          resourceId: string;
          toolId: string;
          holderInvocationId: string;
          updatedAt: string;
          detail: string;
          effects: string[];
        }>;
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({
          resourceId: 'derived:generate_image',
          toolId: 'generate_image',
          holderInvocationId: begun.invocationId,
          detail: 'remote-timeout-after-dispatch',
          effects: ['external-mutation'],
        });
        expect(Number.isNaN(Date.parse(listed[0].updatedAt))).toBe(false);

        // Empty resourceId rejected cleanly
        expect(await releaseHandler!(makeMainFrameEvent(101), { resourceId: '   ' })).toEqual({
          ok: false,
          releasedCount: 0,
          error: 'resource-id-required',
        });

        // Foreign / nonexistent resourceId rejected cleanly
        expect(
          await releaseHandler!(makeMainFrameEvent(101), { resourceId: 'mutation:foreign-proj' }),
        ).toEqual({
          ok: false,
          releasedCount: 0,
          error: 'claim-not-blocked-unknown',
        });

        // Valid release unlocks claim, records audit actor/evidence, and converges invocation
        const releaseRes = await releaseHandler!(makeMainFrameEvent(101), {
          resourceId: 'derived:generate_image',
          reason: 'author verified zero billing',
        });
        expect(releaseRes).toEqual({ ok: true, releasedCount: 1 });
        expect(await listHandler!(makeMainFrameEvent(101))).toEqual([]);

        const handle = durableGatewayOpenProjects().get(root)!;
        const claimRow = handle.db
          .prepare(
            "SELECT state, release_actor, release_evidence_ref FROM closure_pi_gateway_claims WHERE resource_id = 'derived:generate_image'",
          )
          .get() as { state: string; release_actor: string; release_evidence_ref: string };
        expect(claimRow).toEqual({
          state: 'released',
          release_actor: 'author-ui',
          release_evidence_ref: 'author-ui-release:author verified zero billing',
        });

        let attached: { finishDrain: () => Promise<void> } | undefined;
        sealLegacyDurableForRestore({
          projectPath: root,
          attach: (_name: string, participant: { finishDrain: () => Promise<void> }) => {
            attached = participant;
          },
        } as unknown as Parameters<typeof sealLegacyDurableForRestore>[0]);
        await expect(attached!.finishDrain()).resolves.toBeUndefined();
      } finally {
        disposeIpc();
      }
    },
  );

  it.skipIf(!sqliteUsable)(
    'strictly narrows historical false-positive unlock to cold-start dead owners with provably read-only outputs and never unlocks same-process or real write/billing tools',
    async () => {
      // 1. Predicate unit boundary: provably read-only outputs pass; write/billing outputs fail closed
      expect(
        isProvablySideEffectFreeHistoricalFalsePositive(
          'configure_writing_style_and_rules',
          'unproven-builtin-effect:no-application-evidence:当前全局预设库（~/.closure/writing-presets/）尚无已保存预设。',
        ),
      ).toBe(true);
      expect(
        isProvablySideEffectFreeHistoricalFalsePositive(
          'configure_writing_style_and_rules',
          'unproven-builtin-effect:no-application-evidence:已更新项目写作规则并落盘。',
        ),
      ).toBe(false);
      expect(
        isProvablySideEffectFreeHistoricalFalsePositive(
          'draw_variants',
          'unproven-builtin-effect:no-application-evidence:{"action":"draw","variants":3}',
        ),
      ).toBe(false);
      expect(
        isProvablySideEffectFreeHistoricalFalsePositive(
          'safe_entity_rename',
          'unproven-builtin-effect:no-application-evidence:{"ok":true,"changedFiles":2,"snapshotId":"snap-1"}',
        ),
      ).toBe(false);
      expect(
        isProvablySideEffectFreeHistoricalFalsePositive(
          'safe_entity_rename',
          'unproven-builtin-effect:no-application-evidence:{"baselineHash":"abc","chapterReplacementCount":3}',
        ),
      ).toBe(true);

      // 2. Same-process or non-cold-start reconcile MUST NOT unlock even a valid list_presets false positive
      installDurableGatewayFacade('recover', {
        resolveProjectIdentity: () => ({ projectId: '00001' }),
      });
      const listBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-same-proc-list-presets',
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'list_presets' },
        effects: ['write'],
      });
      if (listBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: listBegun.invocationId,
        toolId: 'configure_writing_style_and_rules',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'list_presets' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: listBegun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail:
          'unproven-builtin-effect:no-application-evidence:当前全局预设库（~/.closure/writing-presets/）尚无已保存预设。',
      });

      const handle = durableGatewayOpenProjects().get(root)!;
      const sameOwner = durableFacadeOwnerInstanceId()!;
      const sameProcRec = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: sameOwner,
        includeDeadPreviousProcessOwners: true,
      });
      expect(sameProcRec.ok).toBe(true);
      if (sameProcRec.ok) expect(sameProcRec.value.released).toHaveLength(0);

      const nonColdStartRec = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: 'brand-new-owner-without-cold-flag',
        includeDeadPreviousProcessOwners: false,
      });
      expect(nonColdStartRec.ok).toBe(true);
      if (nonColdStartRec.ok) expect(nonColdStartRec.value.released).toHaveLength(0);

      // 3. Real write/billing submodes (`draw_variants` external-mutation + `safe_entity_rename` execute)
      const drawBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-draw-billing',
        toolId: 'draw_variants',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'draw' },
        effects: ['external-mutation'],
      });
      if (drawBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: drawBegun.invocationId,
        toolId: 'draw_variants',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'draw' },
        effects: ['external-mutation'],
      });
      await durableSettleEffect({
        invocationId: drawBegun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail: 'unproven-builtin-effect:no-application-evidence:draw-variants-billed',
      });

      const renameBegun = await durableBeginInvocation({
        occurrenceKey: 'occ-rename-execute',
        toolId: 'safe_entity_rename',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'execute' },
        effects: ['write'],
      });
      if (renameBegun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: renameBegun.invocationId,
        toolId: 'safe_entity_rename',
        origin: 'model',
        sessionId: 'sess-neg',
        projectPath: root,
        params: { action: 'execute' },
        effects: ['write'],
      });
      await durableSettleEffect({
        invocationId: renameBegun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail:
          'unproven-builtin-effect:no-application-evidence:{"ok":true,"changedFiles":2,"snapshotId":"snap-1"}',
      });

      const coldRec = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: 'new-cold-start-owner',
        includeDeadPreviousProcessOwners: true,
      });
      expect(coldRec.ok).toBe(true);
      if (!coldRec.ok) return;
      // Billing draw_variants MUST stay retained (never auto-released)
      expect(coldRec.value.retainedExternal.map((r) => r.toolId)).toEqual(['draw_variants']);
      // safe_entity_rename execute MUST NOT be classified as historical-conditional-readonly-no-effect
      const renameReleased = coldRec.value.released.find(
        (r) => r.holderEffectId === renameBegun.invocationId,
      );
      expect(renameReleased?.reason).toBe('cold-start-dead-previous-owner');
      const renameInv = handle.db
        .prepare('SELECT effect_state FROM closure_pi_gateway_invocations WHERE invocation_id = ?')
        .get(renameBegun.invocationId) as { effect_state: string };
      expect(renameInv.effect_state).toBe('abandoned');
    },
  );

  it.skipIf(!sqliteUsable)(
    'rejects releaseBlockedGatewayClaimForProject during sealed project restore window without opening or mutating SQLite',
    async () => {
      installDurableGatewayFacade('record', {
        resolveProjectIdentity: () => ({ projectId: 'proj-restore' }),
      });
      const begun = await durableBeginInvocation({
        occurrenceKey: 'occ-restore-window',
        toolId: 'generate_image',
        origin: 'model',
        sessionId: 'sess-restore',
        projectPath: root,
        params: { prompt: 'castle' },
        effects: ['external-mutation'],
      });
      if (begun.status !== 'started') throw new Error('expected started');
      await durableRecordEffectIntent({
        invocationId: begun.invocationId,
        toolId: 'generate_image',
        origin: 'model',
        sessionId: 'sess-restore',
        projectPath: root,
        params: { prompt: 'castle' },
        effects: ['external-mutation'],
      });
      await durableSettleEffect({
        invocationId: begun.invocationId,
        projectPath: root,
        ok: false,
        disposition: 'unknown',
        detail: 'timeout-during-billing',
      });
      // Close all handles so releaseBlockedGatewayClaimForProject would otherwise open an ephemeral RW handle
      closeAllDurableStores();

      let releaseSeal: (() => void) | undefined;
      const restoreOwner = {
        projectPath: root,
        assertDrained: () => {},
        attach: (_name: string, participant: { release: () => void }) => {
          releaseSeal = participant.release;
        },
      } as unknown as NativeRestoreWriteOwner;
      sealProjectWritesForRestore(restoreOwner);
      try {
        const res = releaseBlockedGatewayClaimForProject(root, {
          resourceId: 'derived:generate_image',
          reason: 'attempted during restore window',
        });
        expect(res).toEqual({
          ok: false,
          releasedCount: 0,
          error: 'project-restore-in-progress',
        });
      } finally {
        releaseSeal?.();
      }

      // Claim MUST still be blocked-unknown untouched on disk
      const remaining = listBlockedGatewayClaimsForProject(root);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].resourceId).toBe('derived:generate_image');
    },
  );
});
