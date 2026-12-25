/**
 * `world:changed` 推送事件发射器（shell → renderer）。
 * Moved to `core/` so `db/worldStateBackfill.ts` has zero upward imports on `ipc/`.
 * NEVER throws (best-effort contract).
 */
import path from 'node:path';
import { BrowserWindow } from 'electron';
import { type WorldChangedEvent } from '@closure/shared-contracts';
import { WORLD_CHANGED_CHANNEL } from '@closure/shared-contracts/server';
import { getLogger } from '../logger';
import { resolveSenderActiveProjectScope } from './showcaseExecutionPolicy';

function normalizeComparePath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function shouldDeliverWorldChangedToWindow(win: BrowserWindow, event: WorldChangedEvent): boolean {
  if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
    return false;
  if (typeof win.webContents.id !== 'number') return true;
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
  let windows: BrowserWindow[];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch (err) {
    logWorldChangedFailure(err, event);
    return;
  }
  for (const win of windows) {
    if (!shouldDeliverWorldChangedToWindow(win, event)) continue;
    try {
      win.webContents.send(WORLD_CHANGED_CHANNEL, event);
    } catch (err) {
      logWorldChangedFailure(err, event);
    }
  }
}
