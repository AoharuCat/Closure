import {
  drainSessionTranscriptOutbox,
  getGatewayServices,
  installGatewayServices,
  resolveDurableRunsModeFromEnv,
  setDurableRunBridge,
  setTranscriptOutboxSource,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type GatewayShellServices,
} from '@closure/desktop-agent';
import { listProjects } from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  closeAllDurableStores,
  durableBeginInvocation,
  durableFacadeOwnerInstanceId,
  durableGatewayOpenProjects,
  durableListInvocations,
  durableReadInvocation,
  durableRecordEffectIntent,
  durableResolveExternalConfirmation,
  durableRunBridgeImpl,
  durableSettleEffect,
  durableTranscriptOutboxSource,
  installDurableGatewayFacade,
  listPendingGatewayOutbox,
  reconcileStaleBlockedUnknownClaims,
  recoverDurableProjectStore,
  stopDurableRuntimeAdmission,
} from '../runtime/durableGatewayFacade';
import { unwrapGatewayEnvResolution } from './toolGatewayInstall';

/**
 * Single-track PiDurable 1.6.0 gateway shell installer, startup recovery, and quit teardown.
 */
export function installDurableGatewayShellCore(
  existing: GatewayShellServices | null = getGatewayServices(),
): boolean {
  const durableMode =
    existing?.durableMode ??
    unwrapGatewayEnvResolution(resolveDurableRunsModeFromEnv(), 'durable-gateway');
  if (durableMode === 'off') return false;
  const logger = getLogger();
  if (!existing) {
    logger.error(
      { component: 'durable-gateway', durableMode },
      'durable gateway install skipped: gateway services not installed yet (ordering bug — installToolGatewayShellCore must run first)',
    );
    return false;
  }
  installDurableGatewayFacade(durableMode);
  installGatewayServices({
    ...existing,
    durableMode,
    beginInvocation: durableBeginInvocation,
    listInvocations: durableListInvocations,
    readInvocation: durableReadInvocation,
    resolveExternalConfirmation: durableResolveExternalConfirmation,
    recordEffectIntent: durableRecordEffectIntent,
    settleEffect: durableSettleEffect,
    applicationEvidenceAdapters: [
      ...new Set([...(existing.applicationEvidenceAdapters ?? []), SHELL_EFFECT_EVIDENCE_ADAPTER]),
    ],
    occurrenceBootId: durableFacadeOwnerInstanceId(),
  });
  setDurableRunBridge(durableRunBridgeImpl);
  setTranscriptOutboxSource(durableTranscriptOutboxSource);
  logger.info(
    { component: 'durable-gateway', durableMode },
    'durable gateway shell services installed (single-track PiDurable 1.6.0 facade + run bridge + outbox)',
  );
  return true;
}

/**
 * Best-effort cold-start recovery over each registered project's `pi-durable.sqlite` (existing-only).
 */
export async function runDurableStartupRecovery(): Promise<void> {
  const durableMode =
    getGatewayServices()?.durableMode ??
    unwrapGatewayEnvResolution(resolveDurableRunsModeFromEnv(), 'durable-gateway');
  if (durableMode === 'off') return;
  const logger = getLogger();
  for (const project of listProjects()) {
    if (project.deletedAt || !project.path) continue;
    const recovered = recoverDurableProjectStore(project.path);
    if (recovered === 'missing-store') continue;
  }
  const currentOwnerId = durableFacadeOwnerInstanceId();
  for (const [projectPath, handle] of durableGatewayOpenProjects()) {
    if (currentOwnerId) {
      const reconciled = reconcileStaleBlockedUnknownClaims(handle, {
        currentOwnerInstanceId: currentOwnerId,
        includeDeadPreviousProcessOwners: true,
      });
      if (reconciled.ok && reconciled.value.released.length > 0) {
        logger.warn(
          { component: 'durable-gateway', projectPath, released: reconciled.value.released },
          'startup durable recovery reconciled stale blocked-unknown resource claims',
        );
      }
      if (reconciled.ok && reconciled.value.retainedExternal.length > 0) {
        logger.warn(
          {
            component: 'durable-gateway',
            projectPath,
            retainedExternal: reconciled.value.retainedExternal,
          },
          'startup durable recovery retained non-idempotent external/billing blocked-unknown resource claims for explicit author resolution',
        );
      }
      if (!reconciled.ok) {
        logger.warn(
          {
            component: 'durable-gateway',
            projectPath,
            reason: reconciled.reason,
            detail: reconciled.detail,
          },
          'startup durable recovery failed to reconcile stale blocked-unknown resource claims',
        );
      }
    }
    const pending = listPendingGatewayOutbox(handle);
    if (pending.ok) {
      const sessions = [...new Set(pending.value.map((r) => r.sessionId))];
      for (const sessionId of sessions) {
        try {
          const report = await drainSessionTranscriptOutbox(projectPath, sessionId);
          if (report.status === 'completed' && (report.delivered > 0 || report.acknowledged > 0)) {
            logger.info(
              {
                component: 'durable-gateway',
                projectPath,
                sessionId,
                delivered: report.delivered,
                acknowledged: report.acknowledged,
              },
              'startup transcript outbox drain recovered pending messages',
            );
          } else if (report.status !== 'completed') {
            logger.warn(
              { component: 'durable-gateway', projectPath, sessionId, status: report.status },
              'startup transcript outbox drain stopped (rows stay pending; resolution belongs to upper layer)',
            );
          }
        } catch (err) {
          logger.warn(
            {
              component: 'durable-gateway',
              projectPath,
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            },
            'startup transcript outbox drain failed (row stays pending; next flush retries)',
          );
        }
      }
    }
    if (durableMode === 'recover' && handle.db.open) {
      const openChains = handle.db
        .prepare(
          "SELECT run_id, parent_session_id, status FROM closure_pi_gateway_checkpoints WHERE status NOT IN ('completed','failed','cancelled')",
        )
        .all() as Array<{ run_id: string; parent_session_id: string; status: string }>;
      for (const chain of openChains) {
        logger.warn(
          {
            component: 'durable-gateway',
            runId: chain.run_id,
            parentSessionId: chain.parent_session_id,
            status: chain.status,
          },
          'durable interrupted chain checkpoint surfaced (recover mode; no automatic writes)',
        );
      }
    }
  }
}

export { stopDurableRuntimeAdmission };

export function closeDurableGatewayOnQuit(): void {
  closeAllDurableStores();
}
