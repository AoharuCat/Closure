/**
 * `world:changed` 推送事件发射器（shell → renderer）。
 * Moved to `core/` so `db/worldStateBackfill.ts` has zero upward imports on `ipc/`.
 * NEVER throws (best-effort contract).
 */
import { type WorldChangedEvent } from '@closure/shared-contracts';
import { WORLD_CHANGED_CHANNEL } from '@closure/shared-contracts/server';
import { getLogger } from '../logger';
import { emitUiNotification } from './notifyUiPort';

function logWorldChangedFailure(err: unknown, event: WorldChangedEvent): void {
  try {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), event },
      'world:changed broadcast failed - continuing (best-effort, write already committed)',
    );
  } catch {
    // logger unavailable — never throw.
  }
}

export function sendWorldChanged(event: WorldChangedEvent): void {
  try {
    const rawProjectPath = (event as { projectPath?: unknown }).projectPath;
    const projectPath = typeof rawProjectPath === 'string' ? rawProjectPath.trim() : undefined;
    const projectId = typeof event.projectId === 'string' ? event.projectId.trim() : undefined;
    emitUiNotification(WORLD_CHANGED_CHANNEL, event, {
      scope: 'project',
      ...(projectId ? { projectId } : {}),
      ...(projectPath ? { projectPath } : {}),
    });
  } catch (err) {
    logWorldChangedFailure(err, event);
  }
}
