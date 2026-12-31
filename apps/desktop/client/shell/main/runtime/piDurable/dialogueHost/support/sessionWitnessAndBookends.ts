import {
  captureNativeOriginalRequestParentRecord,
  captureNativeOriginalRequestRecord,
  type NativeOriginalRequestBookend,
  type NativeOriginalRequestBookendInput,
  type NativeOriginalRequestParent,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { PiAuthorityBinding } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export function createSessionWitnessAndBookends(kernel: HostKernel) {
  const {
    actor,
    assertProject,
    characterGraphLifetime,
    externalTurns,
    mutable,
    now,
    options,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
  } = kernel;
  const readSessionWitness = (
    host: ProjectHostState,
    sessionId: string,
    revisions?: Record<string, string>,
  ) =>
    host.runtime.adapter.transactionSyncQueued((tx) => {
      const mappings = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session', 'child') AND business_id = ?`,
        projectPath,
        sessionId,
      );
      if (mappings.length !== 1)
        return sessionRefusal(
          mappings.length === 0 ? 'native-session-missing' : 'native-session-map-ambiguous',
        );
      const conversationId = mappings[0].conversation_id;
      const chain = readNativeAuthorityChainInTx(host, tx, conversationId);
      for (const [key, revision] of Object.entries(revisions ?? {})) {
        if (chain[0].revisions[key] !== revision)
          return sessionRefusal('native-session-revision-mismatch');
      }
      return { conversationId, chain };
    });

  const assertSessionWitness = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    witness: { conversationId: string; chain: readonly PiAuthorityBinding[] },
  ): void => {
    const mappings = tx.allSync<{ conversation_id: string }>(
      `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session', 'child') AND business_id = ?`,
      projectPath,
      sessionId,
    );
    if (mappings.length !== 1 || mappings[0].conversation_id !== witness.conversationId) {
      return sessionRefusal('native-session-map-drift');
    }
    const current = readNativeAuthorityChainInTx(host, tx, witness.conversationId);
    if (
      current.length !== witness.chain.length ||
      current.some((binding, index) => {
        const original = witness.chain[index];
        return (
          binding.scopeId !== original.scopeId ||
          binding.inputRevision !== original.inputRevision ||
          binding.cancelGeneration !== original.cancelGeneration ||
          binding.basisEpoch !== original.basisEpoch
        );
      })
    )
      return sessionRefusal('native-session-authority-drift');
  };

  const assertLiveOwnerLease = (
    host: ProjectHostState,
    assertActiveTurn: () => void,
    captured: { assertCurrent(): void },
  ) => {
    assertActiveTurn();
    withNativeReadonlySnapshot(projectPath, (tx) => {
      host.runtime.owner.guard(tx);
      const lease = tx.getSync<{ lease_expires_at_ms: number }>(
        'SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      );
      if (!lease || lease.lease_expires_at_ms <= now())
        throw new Error('native-original-request-live-owner-unavailable');
    });
    captured.assertCurrent();
  };
  const captureOriginalRequestBookend = (
    input: NativeOriginalRequestBookendInput,
  ): NativeOriginalRequestBookend => {
    assertProject(input.projectPath);
    const captured = captureNativeOriginalRequestRecord({ ...input, actor: input.actor ?? actor });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (
      input.toolOccurrence === undefined &&
      token?.requestId !== captured.original.originalRequestId
    )
      return captured;
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      if (token.abort.aborted) throw new Error('native-original-request-cancelled');
      if (
        mutable.state !== host ||
        host.closed ||
        host.activeTurns.get(captured.original.conversationId) !== token ||
        token.requestId !== captured.original.originalRequestId
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    host.runtime.owner.renew(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({ original: captured.original, assertCurrent });
  };
  const captureOriginalRequestBookendQueued = async (
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestBookend> => {
    assertProject(input.projectPath);
    const captured = captureNativeOriginalRequestRecord({ ...input, actor: input.actor ?? actor });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (
      input.toolOccurrence === undefined &&
      token?.requestId !== captured.original.originalRequestId
    )
      return captured;
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      if (token.abort.aborted) throw new Error('native-original-request-cancelled');
      if (
        mutable.state !== host ||
        host.closed ||
        host.activeTurns.get(captured.original.conversationId) !== token ||
        token.requestId !== captured.original.originalRequestId
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    await host.runtime.owner.renewQueued(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({ original: captured.original, assertCurrent });
  };
  const captureOriginalRequestParentQueued = async (
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestParent> => {
    assertProject(input.projectPath);
    characterGraphLifetime.signal.throwIfAborted();
    const captured = captureNativeOriginalRequestParentRecord({
      ...input,
      actor: input.actor ?? actor,
    });
    const host = mutable.state,
      token = host?.activeTurns.get(captured.original.conversationId);
    if (!host || !token || token.requestId !== captured.original.originalRequestId)
      throw new Error('native-original-request-live-owner-unavailable');
    const assertActiveTurn = () => {
      characterGraphLifetime.signal.throwIfAborted();
      token.abort.throwIfAborted();
      token.lifetime.signal.throwIfAborted();
      if (
        mutable.state !== host ||
        host.closed ||
        mutable.closing ||
        mutable.restoreOwner ||
        host.activeTurns.get(captured.original.conversationId) !== token
      )
        throw new Error('native-original-request-live-owner-unavailable');
    };
    assertActiveTurn();
    await host.runtime.owner.renewQueued(host.runtime.adapter);
    const assertCurrent = () => assertLiveOwnerLease(host, assertActiveTurn, captured);
    assertCurrent();
    return Object.freeze({
      original: captured.original,
      assertCurrent,
      signal: AbortSignal.any([token.abort, characterGraphLifetime.signal, token.lifetime.signal]),
    });
  };
  return {
    readSessionWitness,
    assertSessionWitness,
    assertLiveOwnerLease,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
  };
}
