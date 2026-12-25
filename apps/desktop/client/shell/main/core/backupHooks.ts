/**
 * Tier-0 hook registry inverting `runtime/piDurable/dialogueHost/preWriteCheckpoint.ts`
 * → `ipc/backupScheduler.ts`.
 */
export type ProjectBackupFlusher = (projectPath: string, reason: string) => Promise<void>;

const SYM = Symbol.for('closure.projectBackupFlusher');

export function registerProjectBackupFlusher(flusher: ProjectBackupFlusher | null): void {
  (globalThis as Record<symbol, unknown>)[SYM] = flusher;
}

export function getProjectBackupFlusher(): ProjectBackupFlusher | null {
  const fn = (globalThis as Record<symbol, unknown>)[SYM] as
    | ProjectBackupFlusher
    | null
    | undefined;
  return typeof fn === 'function' ? fn : null;
}

export async function flushProjectBackupNowViaHook(
  projectPath: string,
  reason: string,
): Promise<void> {
  const flusher = getProjectBackupFlusher();
  if (!flusher) return;
  await flusher(projectPath, reason);
}
