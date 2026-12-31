/**
 * `material:changed` 推送事件发射器（shell → renderer）。
 * Moved to `core/` so `db/materialWatcher.ts` has zero upward imports on `ipc/`.
 * NEVER throws (best-effort contract).
 */
import { MATERIAL_CHANGED_CHANNEL, type MaterialChangedEvent } from '@closure/shared-contracts';
import { getLogger } from '../logger';
import { emitUiNotification } from './notifyUiPort';

function logMaterialChangedFailure(err: unknown, event: MaterialChangedEvent): void {
  try {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), event },
      'material:changed broadcast failed - continuing (best-effort)',
    );
  } catch {
    // logger unavailable — never throw.
  }
}

export function sendMaterialChanged(event: MaterialChangedEvent): { sent: number; failed: number } {
  try {
    const rawProjectPath = (event as { projectPath?: unknown }).projectPath;
    const projectPath = typeof rawProjectPath === 'string' ? rawProjectPath.trim() : undefined;
    const projectId = typeof event.projectId === 'string' ? event.projectId.trim() : undefined;
    return emitUiNotification(MATERIAL_CHANGED_CHANNEL, event, {
      scope: event.scope,
      ...(projectId ? { projectId } : {}),
      ...(projectPath ? { projectPath } : {}),
    });
  } catch (err) {
    logMaterialChangedFailure(err, event);
    return { sent: 0, failed: 1 };
  }
}
