/**
 * Tier-0 Synchronous Project Document Reader Port — ZERO `sync/` / DB imports.
 *
 * Allows `@closure/shell-core`'s security guards (`ratingTrackReaders.ts`,
 * `restrictedBlockSanitizer.ts`) to read sharded `project.yaml` + `canon/*.yaml`
 * snapshots implemented in `@closure/storage-engine/sync/projectShardedReader.ts`
 * without introducing an upward L1 -> L2 dependency.
 */

export interface ProjectDocumentReaderSnapshot {
  readonly doc: Record<string, unknown>;
  readonly rootSha256: string;
  readonly rawRootText: string;
  readonly rawShardTexts?: Readonly<Record<string, string>>;
}

export interface ProjectDocumentReaderOptions {
  readonly includeRawTexts?: boolean;
  readonly throwOnError?: boolean;
  readonly throwOnMissing?: boolean;
}

export interface ProjectDocumentSyncReaders {
  readonly readRecordSync: (projectDir: string) => Record<string, unknown> | null;
  readonly readSnapshotSync: (
    projectDir: string,
    options?: ProjectDocumentReaderOptions,
  ) => ProjectDocumentReaderSnapshot | null;
}

const SYM = Symbol.for('closure.projectDocumentSyncReaders');

export function registerProjectDocumentSyncReaders(
  readers: ProjectDocumentSyncReaders | null,
): void {
  const g = globalThis as Record<symbol, unknown>;
  if (readers === null) delete g[SYM];
  else g[SYM] = readers;
}

function requireReaders(): ProjectDocumentSyncReaders {
  const readers = (globalThis as Record<symbol, unknown>)[SYM] as
    | ProjectDocumentSyncReaders
    | undefined;
  if (!readers) {
    throw new Error('core-port-unregistered:projectDocumentSyncReaders');
  }
  return readers;
}

export function readProjectDocumentRecordSyncViaPort(
  projectDir: string,
): Record<string, unknown> | null {
  return requireReaders().readRecordSync(projectDir);
}

export function readProjectDocumentSnapshotSyncViaPort(
  projectDir: string,
  options?: ProjectDocumentReaderOptions,
): ProjectDocumentReaderSnapshot | null {
  return requireReaders().readSnapshotSync(projectDir, options);
}

export function resetProjectDocumentSyncReadersForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
