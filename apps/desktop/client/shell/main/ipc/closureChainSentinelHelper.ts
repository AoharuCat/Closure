import type { BrowserWindow } from 'electron';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ChainStreamEvent } from '@closure/desktop-agent';

export function isIpcAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
}

export function formatIpcSentinelError(msg: string): string | undefined {
  const line = msg
    .split(/\r?\n/)[0]
    ?.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
    .replace(/\bcsv1:[A-Za-z0-9+/=._-]+/g, 'csv1:[REDACTED]')
    .trim();
  return !line ? undefined : line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

export function makeChainEventSender(
  getWin: (() => BrowserWindow | null) | undefined,
  sessionId: string,
  projectPath: string,
): ((event: ChainStreamEvent) => void) | undefined {
  if (!getWin) return undefined;
  return (event) => {
    try {
      getWin()?.webContents.send('agent:stream-event', { ...event, sessionId, projectPath });
    } catch {
      // Window may have been closed.
    }
  };
}

export function emitTerminalChainSentinel(
  emit: ((event: ChainStreamEvent) => void) | undefined,
  isAborted: boolean,
  reason: string,
): void {
  const sentinelErr = isAborted ? undefined : formatIpcSentinelError(reason);
  emit?.({
    type: 'chain-node-done',
    data: {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: isAborted ? 'aborted' : 'error',
      ...(sentinelErr ? { error: sentinelErr } : {}),
    },
  });
}
