import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { getDb, isDbOpen, registerManagedDbCloser } from '@closure/storage-engine/db';
import {
  getActiveEmbeddingSweepPromise,
  isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep,
} from '@closure/storage-engine/db/embeddingSweepGate';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  listPendingGlobalMaterialChunks,
  markGlobalMaterialChunksEmbedded,
} from '@closure/storage-engine/db/globalMaterialChunkStore';
import { getLogger } from '@closure/shell-core/logger';
import type { VectorIntegrationOwner } from './vectorIntegration';

export const LARGE_MATERIAL_DEFER_VECTOR_CHUNK_THRESHOLD = 100;
export const MATERIAL_VECTOR_BACKFILL_BATCH_SIZE = 32;
export const MATERIAL_VECTOR_BACKFILL_YIELD_MS = 50;

export interface MaterialVectorBackfillJob {
  materialId: string;
  scope: 'project' | 'global';
  projectId: string | null;
  expectedHash: string;
  chunkCount?: number;
}
export interface MaterialVectorBackfillDeps {
  isLocalFreeOwner?: () => boolean;
  embedBatch?: (
    texts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{ model: string; vectors: number[][] } | null>;
  batchSize?: number;
  yieldMs?: number;
  signal?: AbortSignal;
}
export interface MaterialVectorBackfillQueueState {
  queuedCount: number;
  running: boolean;
  pendingMaterialIds: string[];
}

type PendingEntry = { job: MaterialVectorBackfillJob; deps?: MaterialVectorBackfillDeps };
const pendingJobs = new Map<string, PendingEntry>();
let shutdownController = new AbortController();
let externalSignal: AbortSignal | null = null;
let externalListener: (() => void) | null = null;
let closerRegistered = false;
let running = false;
let waitingForSweep = false;
let activeDrainPromise: Promise<void> | null = null;

/** Local-free-only embedding gate: permits local free owners, never remote/paid cloud models. */
export function isLocalFreeMaterialEmbeddingOwner(owner?: VectorIntegrationOwner): boolean {
  const desc = owner?.provider?.descriptor;
  if (!desc || typeof desc !== 'object') return false;
  const mode = (desc as { mode?: unknown }).mode;
  if (mode === 'local') return true;
  if (mode === undefined) {
    const rec = desc as Record<string, unknown>;
    return !('endpointIdentity' in rec) && !('protocol' in rec) && !('modelRef' in rec);
  }
  return false;
}

function isShowcaseSandboxJob(job: MaterialVectorBackfillJob): boolean {
  if (job.scope !== 'project') return false;
  if (!job.projectId || job.projectId === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  const reg = getProjectById(job.projectId);
  if (!reg?.path || reg.deletedAt !== undefined) return true;
  return path.basename(path.resolve(reg.path)) === SHOWCASE_SANDBOX_PROJECT_ID;
}

const isAborted = (extra?: AbortSignal): boolean =>
  Boolean(shutdownController.signal.aborted || externalSignal?.aborted || extra?.aborted);

function activeSignalFor(extra?: AbortSignal): AbortSignal {
  const list = [shutdownController.signal, externalSignal, extra].filter(
    (s): s is AbortSignal => s !== null && s !== undefined,
  );
  return list.length === 1 ? list[0]! : AbortSignal.any(list);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Bind `MainShutdownCoordinator` AbortSignal so shutdown aborts immediately without lazy-opening SQLite. */
export function bindMaterialVectorBackfillShutdownSignal(signal: AbortSignal): () => void {
  if (externalSignal && externalListener)
    externalSignal.removeEventListener('abort', externalListener);
  externalSignal = signal;
  externalListener = () => disposeMaterialVectorBackfillQueue();
  if (signal.aborted) disposeMaterialVectorBackfillQueue();
  else signal.addEventListener('abort', externalListener, { once: true });
  return () => {
    if (externalSignal === signal && externalListener) {
      signal.removeEventListener('abort', externalListener);
      externalSignal = null;
      externalListener = null;
    }
  };
}

/** Abort all queued and in-flight material vector backfill work without opening SQLite. */
export function disposeMaterialVectorBackfillQueue(): void {
  pendingJobs.clear();
  if (!shutdownController.signal.aborted) shutdownController.abort();
  running = false;
  waitingForSweep = false;
}

export function resetMaterialVectorBackfillQueueForTest(): void {
  disposeMaterialVectorBackfillQueue();
  shutdownController = new AbortController();
}

export function getMaterialVectorBackfillQueueState(): MaterialVectorBackfillQueueState {
  return { queuedCount: pendingJobs.size, running, pendingMaterialIds: [...pendingJobs.keys()] };
}

export async function waitForMaterialVectorBackfillIdle(): Promise<void> {
  while (activeDrainPromise) await activeDrainPromise;
}

async function resolveOwnerGate(deps?: MaterialVectorBackfillDeps): Promise<boolean> {
  if (deps?.isLocalFreeOwner) return deps.isLocalFreeOwner();
  const vi = await import('./vectorIntegration');
  return isLocalFreeMaterialEmbeddingOwner(vi.publishedVectorIntegrationOwner());
}

async function embedTextsForBackfill(
  texts: readonly string[],
  projectId: string,
  signal: AbortSignal,
  deps?: MaterialVectorBackfillDeps,
): Promise<{ model: string; vectors: number[][] } | null> {
  if (deps?.embedBatch) return deps.embedBatch(texts, signal);
  const vi = await import('./vectorIntegration');
  const owner = vi.publishedVectorIntegrationOwner();
  if (!isLocalFreeMaterialEmbeddingOwner(owner) || !owner) return null;
  const requestId = randomUUID();
  const res = await owner.provider.embed(
    {
      projectId,
      requestId,
      logicalQueryId: requestId,
      indexGeneration: owner.provider.descriptor.recipeId,
      selectionRevision: owner.selectionRevision,
      priority: 'background',
      signal,
    },
    texts.map((text) => ({ kind: 'document' as const, title: '', text })),
  );
  return { model: owner.provider.descriptor.model, vectors: res.vectors };
}

function parseChunkNoFromEntryId(entryId: string): number {
  const match = /#c(\d+)$/.exec(entryId);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function readMaterialRevision(
  db: ReturnType<typeof getDb>,
  materialId: string,
): { content_hash: string; updated_at: string } | undefined {
  return db
    .prepare('SELECT content_hash, updated_at FROM closure_material WHERE material_id = ?')
    .get(materialId) as { content_hash: string; updated_at: string } | undefined;
}

async function processSingleJob({ job, deps }: PendingEntry): Promise<void> {
  const signal = activeSignalFor(deps?.signal);
  const batchSize = Math.max(
    1,
    Math.min(128, deps?.batchSize ?? MATERIAL_VECTOR_BACKFILL_BATCH_SIZE),
  );
  const yieldMs = Math.max(0, deps?.yieldMs ?? MATERIAL_VECTOR_BACKFILL_YIELD_MS);

  while (!signal.aborted && isDbOpen()) {
    const ownerAllowed = await resolveOwnerGate(deps);
    if (signal.aborted || !isDbOpen() || !ownerAllowed || isShowcaseSandboxJob(job)) return;
    const db = getDb();
    if (job.scope === 'global') {
      const baseline = readMaterialRevision(db, job.materialId);
      if (!baseline) return;
      const pending = listPendingGlobalMaterialChunks(db, job.materialId, batchSize);
      if (pending.length === 0) return;
      const embedded = await embedTextsForBackfill(
        pending.map((c) => c.bodyText),
        'global',
        signal,
        deps,
      );
      if (signal.aborted || !isDbOpen()) return;
      const dim = embedded?.vectors[0]?.length ?? 0;
      if (!embedded || embedded.vectors.length !== pending.length || dim <= 0) return;
      const latestDb = getDb();
      let committed = false;
      latestDb.transaction(() => {
        const current = readMaterialRevision(latestDb, job.materialId);
        if (
          !current ||
          current.content_hash !== baseline.content_hash ||
          current.updated_at !== baseline.updated_at
        ) {
          return;
        }
        markGlobalMaterialChunksEmbedded(
          latestDb,
          job.materialId,
          job.expectedHash,
          embedded.model,
          dim,
          pending.map((c) => c.chunkId),
        );
        committed = true;
      })();
      if (!committed) return;
    } else if (job.projectId) {
      const prefix = `${job.materialId.replace(/[\\%_]/g, (ch) => `\\${ch}`)}.ch%`;
      type EntryRow = {
        entry_id: string;
        chapter_index: number | null;
        char_start: number | null;
        char_end: number | null;
        para_start: number | null;
        para_end: number | null;
        text: string;
      };
      const pending = db
        .prepare(
          `SELECT entry_id, chapter_index, char_start, char_end, para_start, para_end, COALESCE(index_text, body_text) AS text
           FROM closure_entry
           WHERE project_id = ? AND source_kind = 'material' AND chapter_id LIKE ? ESCAPE '\\' AND content_hash IS NULL
           ORDER BY chapter_index ASC, CAST(substr(entry_id, instr(entry_id, '#c') + 2) AS INTEGER) ASC, entry_id ASC LIMIT ?`,
        )
        .all(job.projectId, prefix, batchSize) as EntryRow[];
      if (pending.length === 0) return;
      if (deps?.embedBatch) {
        const embedded = await deps.embedBatch(
          pending.map((r) => r.text),
          signal,
        );
        if (signal.aborted || !isDbOpen()) return;
        const dim = embedded?.vectors[0]?.length ?? 0;
        if (!embedded || embedded.vectors.length !== pending.length || dim <= 0) return;
        const latestDb = getDb();
        const update = latestDb.prepare(
          "UPDATE closure_entry SET content_hash = ?, model = ?, dim = ?, updated_at = datetime('now') WHERE project_id = ? AND entry_id = ?",
        );
        latestDb.transaction(() => {
          for (const r of pending)
            update.run(job.expectedHash, embedded.model, dim, job.projectId, r.entry_id);
        })();
      } else {
        const vi = await import('./vectorIntegration');
        if (signal.aborted || !isDbOpen()) return;
        if (!isLocalFreeMaterialEmbeddingOwner(vi.publishedVectorIntegrationOwner())) return;
        const vectorSource = await vi.captureVectorSource(job.projectId, [
          { domain: 'material', sourceId: job.materialId },
        ]);
        if (signal.aborted || !isDbOpen()) return;
        const prepared = await vi.prepareWriterVectors(
          vectorSource,
          vi.VECTOR_POLICIES.materials,
          job.expectedHash,
          pending.map((r) => ({
            entryId: r.entry_id,
            vectorId: r.entry_id,
            kind: 'chunk',
            title: '',
            text: r.text,
            occurrence: `${r.chapter_index ?? 0}:${parseChunkNoFromEntryId(r.entry_id)}`,
            provenance: {
              materialId: job.materialId,
              chapterIndex: r.chapter_index ?? 0,
              charStart: r.char_start ?? 0,
              charEnd: r.char_end ?? 0,
              paraStart: r.para_start ?? 0,
              paraEnd: r.para_end ?? 0,
            },
          })),
        );
        try {
          if (signal.aborted || !isDbOpen()) return;
          if (!prepared.vectors || prepared.vectors.length !== pending.length) return;
          const dim = prepared.vectors[0]?.length ?? null;
          const latestDb = getDb();
          const update = latestDb.prepare(
            "UPDATE closure_entry SET content_hash = ?, model = ?, dim = ?, updated_at = datetime('now') WHERE project_id = ? AND entry_id = ?",
          );
          latestDb.transaction(() => {
            prepared.assertCurrent();
            for (const r of pending)
              update.run(job.expectedHash, prepared.modelId, dim, job.projectId, r.entry_id);
            prepared.publish(job.expectedHash);
          })();
        } finally {
          prepared.dispose();
        }
      }
    }
    await yieldToEventLoop();
    if (signal.aborted || !isDbOpen()) return;
    await abortableDelay(yieldMs, signal);
  }
}

function scheduleDrain(): void {
  if (running || pendingJobs.size === 0 || isAborted() || !isDbOpen()) return;
  if (isEmbeddingSweepInflight()) {
    if (!waitingForSweep) {
      waitingForSweep = true;
      const onSweepSettled = () => {
        waitingForSweep = false;
        scheduleDrain();
      };
      void getActiveEmbeddingSweepPromise()?.then(onSweepSettled, onSweepSettled);
    }
    return;
  }
  let finishDrain!: () => void;
  const drainPromise = new Promise<void>((resolve) => {
    finishDrain = resolve;
  });
  activeDrainPromise = drainPromise;
  const started = startBackgroundEmbeddingSweep(
    async () => {
      running = true;
      try {
        while (pendingJobs.size > 0 && !isAborted() && isDbOpen()) {
          const next = pendingJobs.entries().next();
          if (next.done) break;
          const [materialId, entry] = next.value;
          pendingJobs.delete(materialId);
          await processSingleJob(entry);
        }
      } finally {
        running = false;
        if (activeDrainPromise === drainPromise) activeDrainPromise = null;
        finishDrain();
        if (pendingJobs.size > 0 && !isAborted() && isDbOpen()) scheduleDrain();
      }
    },
    (err) => {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'material vector backfill failed',
      );
    },
  );
  if (!started) {
    if (activeDrainPromise === drainPromise) activeDrainPromise = null;
    finishDrain();
  }
}

/** Enqueue a large material for cooperative background vector backfill (local-free owners only, excludes 00000). */
export function enqueueMaterialVectorBackfill(
  job: MaterialVectorBackfillJob,
  deps?: MaterialVectorBackfillDeps,
): boolean {
  if (isAborted(deps?.signal) || !isDbOpen() || isShowcaseSandboxJob(job)) return false;
  if (deps?.isLocalFreeOwner && !deps.isLocalFreeOwner()) return false;
  if (!closerRegistered) {
    closerRegistered = true;
    registerManagedDbCloser(() => disposeMaterialVectorBackfillQueue());
  }
  pendingJobs.set(job.materialId, { job, deps });
  scheduleDrain();
  return true;
}
