/**
 * `material:changed` 推送事件发射器（shell → renderer）。
 * Moved to `core/` so `db/materialWatcher.ts` has zero upward imports on `ipc/`.
 * NEVER throws (best-effort contract).
 */
import path from 'node:path';
import { BrowserWindow } from 'electron';
import { MATERIAL_CHANGED_CHANNEL, type MaterialChangedEvent } from '@closure/shared-contracts';
import { getLogger } from '../logger';
import { resolveSenderActiveProjectScope } from './showcaseExecutionPolicy';

function normalizeComparePath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function shouldDeliverMaterialChangedToWindow(
  win: BrowserWindow,
  event: MaterialChangedEvent,
): boolean {
  if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
    return false;
  if (event.scope !== 'project' || typeof win.webContents.id !== 'number') return true;
  const targetProjectId = typeof event.projectId === 'string' ? event.projectId.trim() : '';
  const rawProjectPath = (event as { projectPath?: unknown }).projectPath;
  const targetProjectPath = typeof rawProjectPath === 'string' ? rawProjectPath.trim() : '';
  if (!targetProjectId && !targetProjectPath) return true;
  let active: ReturnType<typeof resolveSenderActiveProjectScope>;
  try {
    active = resolveSenderActiveProjectScope(win.webContents.id);
  } catch {
    return true;
  }
  if (!active) return true;
  if (targetProjectId && (!active.projectId || active.projectId !== targetProjectId)) return false;
  if (
    targetProjectPath &&
    normalizeComparePath(active.watchedDir) !== normalizeComparePath(targetProjectPath)
  ) {
    return false;
  }
  return true;
}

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
  let sent = 0,
    failed = 0;
  let windows: BrowserWindow[];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch (err) {
    logMaterialChangedFailure(err, event);
    return { sent, failed: 1 };
  }
  for (const win of windows) {
    if (!shouldDeliverMaterialChangedToWindow(win, event)) continue;
    try {
      win.webContents.send(MATERIAL_CHANGED_CHANNEL, event);
      sent++;
    } catch (err) {
      failed++;
      logMaterialChangedFailure(err, event);
    }
  }
  return { sent, failed };
}
