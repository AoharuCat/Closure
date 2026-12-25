import { tavernDiagnosticEntrySchema, type TavernDiagnosticEntry } from '@closure/shared-contracts';

export const DEFAULT_DIAGNOSTIC_RING_CAPACITY = 100;
const GLOBAL_DIAGNOSTIC_BUCKET = '__global__';

export interface TavernDiagnosticRingBuffer {
  readonly capacity: number;
  push(entry: TavernDiagnosticEntry): TavernDiagnosticEntry;
  list(projectId?: string, limit?: number): TavernDiagnosticEntry[];
  clearProject(projectId: string): void;
  clearAll(): void;
  size(projectId?: string): number;
  subscribe(listener: (entry: TavernDiagnosticEntry) => void): () => void;
}

/**
 * Bounded per-project diagnostic ring buffer (max 100 entries per projectId by default).
 * Enforces strict project isolation and automatic clearing on project switch/deletion.
 */
export function createDiagnosticRingBuffer(
  capacity = DEFAULT_DIAGNOSTIC_RING_CAPACITY,
): TavernDiagnosticRingBuffer {
  const maxEntries = Math.max(1, Math.floor(capacity));
  const buckets = new Map<string, TavernDiagnosticEntry[]>();
  const listeners = new Set<(entry: TavernDiagnosticEntry) => void>();

  return {
    capacity: maxEntries,

    push(entry: TavernDiagnosticEntry): TavernDiagnosticEntry {
      const parsed = tavernDiagnosticEntrySchema.parse(entry);
      const key = parsed.projectId ?? GLOBAL_DIAGNOSTIC_BUCKET;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(parsed);
      if (bucket.length > maxEntries) {
        bucket.splice(0, bucket.length - maxEntries);
      }
      for (const listener of listeners) {
        try {
          listener(parsed);
        } catch {
          // Diagnostic subscribers must never break caller execution.
        }
      }
      return parsed;
    },

    list(projectId?: string, limit?: number): TavernDiagnosticEntry[] {
      const maxOut =
        typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? Math.min(Math.floor(limit), maxEntries)
          : undefined;

      let entries: TavernDiagnosticEntry[];
      if (projectId) {
        entries = [...(buckets.get(projectId) ?? [])];
      } else {
        entries = [];
        for (const bucket of buckets.values()) {
          entries.push(...bucket);
        }
        entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      }

      if (maxOut !== undefined && entries.length > maxOut) {
        return entries.slice(entries.length - maxOut);
      }
      return entries;
    },

    clearProject(projectId: string): void {
      if (!projectId) return;
      buckets.delete(projectId);
    },

    clearAll(): void {
      buckets.clear();
    },

    size(projectId?: string): number {
      if (projectId) return buckets.get(projectId)?.length ?? 0;
      let total = 0;
      for (const bucket of buckets.values()) total += bucket.length;
      return total;
    },

    subscribe(listener: (entry: TavernDiagnosticEntry) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let defaultDiagnosticRingBuffer: TavernDiagnosticRingBuffer | null = null;

export function getDefaultDiagnosticRingBuffer(): TavernDiagnosticRingBuffer {
  if (!defaultDiagnosticRingBuffer) {
    defaultDiagnosticRingBuffer = createDiagnosticRingBuffer();
  }
  return defaultDiagnosticRingBuffer;
}
