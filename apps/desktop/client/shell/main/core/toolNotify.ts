/**
 * Tool Notification - pushes events to the renderer when tools modify state.
 * Moved to `core/` so `db/`, `fs/`, and `runtime/` can emit notifications without
 * upward dependencies on `ipc/`.
 */
import { BrowserWindow } from 'electron';
import type { StyleInputRequestedEvent } from '@closure/shared-contracts';
import { getLogger } from '../logger';

/** Structural mirror of `sync/corruptRecovery.ts`'s `ProjectQuarantineInfo` (zero `sync/` import). */
export interface ProjectQuarantineInfo {
  backupPath: string | null;
  reason: string;
  recovered: boolean;
}

export type ToolEvent =
  | ({ projectPath: string } & (
      | { type: 'file:changed'; path: string; paths?: string[] }
      | { type: 'chapter:changed'; chapterId: string }
      | { type: 'outline:changed' }
      | { type: 'image:created'; paths: string[] }
      | { type: 'git:changed' }
      | { type: 'memory:changed' }
      | { type: 'hindsight:changed' }
      | Omit<StyleInputRequestedEvent, 'projectPath'>
      | {
          type: 'closure:indexed';
          kind: 'asset_cards';
          count: number;
          status: 'success' | 'error';
          message?: string;
        }
      | {
          type: 'project:quarantined';
          backupPath: string | null;
          reason: string;
          recovered: boolean;
        }
      | {
          type: 'backup:auto';
          status: 'committed' | 'failed';
          files: number;
          tagged: boolean;
          reason: 'debounce' | 'close' | 'quit';
          message?: string;
        }
    ))
  | { type: 'cli:text-agent-fallback' }
  | { type: 'cli:text-agent-workspace-write-failed' };

const internalEventListeners = new Set<(event: ToolEvent) => void>();

type ShadowWorkspacePathChecker = (projectPath: string) => boolean;

/**
 * Registers the authoritative shadow-workspace path checker without pulling
 * `runtime/deepInquiry/branchShadowWorkspace` into `core/`.
 */
export function registerShadowWorkspaceNotifyChecker(
  checker: ShadowWorkspacePathChecker | null,
): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for('closure.shadowWorkspaceNotifyChecker')] =
    checker;
}

function hasShadowWorkspacePathShape(projectPath: string): boolean {
  const normalized = projectPath.replace(/\\/g, '/');
  return /(?:^|\/)inquiry-workspaces\/[^/]+\/[^/]+(?:\/|$)/i.test(normalized);
}

function isSuppressedShadowNotifyPath(projectPath: string): boolean {
  const trimmed = projectPath.trim();
  if (!trimmed) return false;
  const g = globalThis as Record<symbol, unknown>;
  const checker = g[Symbol.for('closure.shadowWorkspaceNotifyChecker')] as
    | ShadowWorkspacePathChecker
    | null
    | undefined;
  if (typeof checker === 'function') {
    try {
      return checker(trimmed);
    } catch {
      return false;
    }
  }
  return hasShadowWorkspacePathShape(trimmed);
}

export function subscribeToolEventsInternal(listener: (event: ToolEvent) => void): () => void {
  internalEventListeners.add(listener);
  return () => {
    internalEventListeners.delete(listener);
  };
}

export function notifyUI(event: ToolEvent) {
  if (
    'projectPath' in event &&
    typeof event.projectPath === 'string' &&
    isSuppressedShadowNotifyPath(event.projectPath)
  ) {
    return;
  }
  for (const listener of internalEventListeners) {
    try {
      listener(event);
    } catch (err) {
      getLogger().warn({ eventType: event.type, err }, 'toolNotify internal event listener failed');
    }
  }
  const windows =
    typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
  for (const w of windows) {
    if (!w || w.isDestroyed?.() || !w.webContents || w.webContents.isDestroyed?.()) continue;
    try {
      w.webContents.send('tool:event', event);
    } catch {
      // Ignore concurrent window/webContents teardown races during broadcast.
    }
  }
}

export function notifyProjectQuarantined(projectPath: string, quarantine: ProjectQuarantineInfo) {
  notifyUI({
    type: 'project:quarantined',
    projectPath,
    backupPath: quarantine.backupPath,
    reason: quarantine.reason,
    recovered: quarantine.recovered,
  });
}
