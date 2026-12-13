/**
 * Client facade for `documentWorker.ts` with lazy Web Worker spawning and
 * automatic synchronous fallback in Vitest/jsdom or when `Worker` is absent.
 */
import {
  computeCompactTextDiff,
  computeDocumentStats,
  executeDocumentWorkerRequest,
  extractDocumentHeadings,
  sliceDocumentWindow,
  type CompactTextDelta,
  type DocumentHeadingItem,
  type DocumentStatsResult,
  type DocumentWindowSlice,
  type DocumentWorkerRequest,
  type DocumentWorkerResponse,
} from './documentWorker';

export type { CompactTextDelta, DocumentHeadingItem, DocumentStatsResult, DocumentWindowSlice };

/** Below this character count, main-thread execution (< 1ms) beats postMessage cloning overhead. */
export const WORKER_OFFLOAD_MIN_CHARS = 32_000;
const REQUEST_TIMEOUT_MS = 10_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let workerInstance: Worker | null = null;
let workerFailed = false;
let nextRequestId = 1;
const pendingCalls = new Map<number, PendingCall>();

function resetWorkerOnFailure(reason: string): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      /* ignore */
    }
    workerInstance = null;
  }
  workerFailed = true;
  for (const [id, entry] of pendingCalls) {
    clearTimeout(entry.timer);
    pendingCalls.delete(id);
    entry.reject(new Error(reason));
  }
}

function getOrCreateWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  if (workerInstance) return workerInstance;
  try {
    const w = new Worker(new URL('./documentWorker.ts', import.meta.url), { type: 'module' });
    w.addEventListener('message', (event: MessageEvent<DocumentWorkerResponse>) => {
      const msg = event.data;
      if (!msg || typeof msg.id !== 'number') return;
      const entry = pendingCalls.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pendingCalls.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    });
    w.addEventListener('error', () => {
      resetWorkerOnFailure('documentWorker runtime error');
    });
    workerInstance = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

function dispatchToWorker<T>(
  request: DocumentWorkerRequest,
  syncFallback: () => T,
  payloadChars: number,
  forceWorker = false,
): Promise<T> {
  if (!forceWorker && payloadChars < WORKER_OFFLOAD_MIN_CHARS) {
    return Promise.resolve(syncFallback());
  }
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve(syncFallback());
  }
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(request.id);
      resolve(syncFallback());
    }, REQUEST_TIMEOUT_MS);
    pendingCalls.set(request.id, {
      resolve: (val) => resolve(val as T),
      reject: () => resolve(syncFallback()),
      timer,
    });
    try {
      worker.postMessage(request);
    } catch {
      clearTimeout(timer);
      pendingCalls.delete(request.id);
      resetWorkerOnFailure('documentWorker postMessage failed');
      resolve(syncFallback());
    }
  });
}

export function computeDocumentStatsAsync(
  text: string,
  forceWorker = false,
): Promise<DocumentStatsResult> {
  const id = nextRequestId++;
  return dispatchToWorker(
    { id, op: 'stats', text },
    () => computeDocumentStats(text),
    text.length,
    forceWorker,
  );
}

export function extractDocumentHeadingsAsync(
  text: string,
  forceWorker = false,
): Promise<DocumentHeadingItem[]> {
  const id = nextRequestId++;
  return dispatchToWorker(
    { id, op: 'headings', text },
    () => extractDocumentHeadings(text),
    text.length,
    forceWorker,
  );
}

export function sliceDocumentWindowAsync(
  text: string,
  startLine: number,
  maxLines: number,
  forceWorker = false,
): Promise<DocumentWindowSlice> {
  const id = nextRequestId++;
  return dispatchToWorker(
    { id, op: 'slice', text, startLine, maxLines },
    () => sliceDocumentWindow(text, startLine, maxLines),
    text.length,
    forceWorker,
  );
}

export function computeCompactTextDiffAsync(
  before: string,
  after: string,
  forceWorker = false,
): Promise<CompactTextDelta | null> {
  const id = nextRequestId++;
  return dispatchToWorker(
    { id, op: 'diff', before, after },
    () => computeCompactTextDiff(before, after),
    before.length + after.length,
    forceWorker,
  );
}

export function disposeDocumentWorker(): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      /* ignore */
    }
    workerInstance = null;
  }
  for (const [id, entry] of pendingCalls) {
    clearTimeout(entry.timer);
    pendingCalls.delete(id);
  }
  workerFailed = false;
}

export { executeDocumentWorkerRequest };
