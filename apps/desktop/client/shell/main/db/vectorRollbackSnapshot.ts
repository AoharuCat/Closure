import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

export interface RollbackPayloadRow {
  readonly payload_key: string;
  readonly binding_json: string;
  readonly retired: number;
  readonly owner_hash: string | null;
}

export interface PreparedRollbackSnapshot<TDescriptor = unknown> {
  readonly file: string;
  readonly bytes: number;
  readonly digest: string;
  readonly capture: {
    readonly applicationVersion: string;
    readonly vectorDirectory: string;
    readonly directoryBasis: string;
    readonly residentOwner: {
      readonly selectionRevision: string;
      readonly sessionGenerationId: string | null;
      readonly descriptor: TDescriptor;
    } | null;
  };
}

export interface PrepareRollbackSnapshotInput<TDescriptor = unknown> {
  readonly db: Database.Database;
  readonly activeRows: readonly RollbackPayloadRow[];
  readonly maxSnapshotBytes: number;
  readonly vectorDirectory: string;
  readonly generationId: string;
  readonly applicationVersion: string;
  readonly residentOwner: {
    readonly selectionRevision: string;
    readonly sessionGenerationId: string | null;
    readonly descriptor: TDescriptor;
  } | null;
  readonly vectorDigest: (value: unknown) => string;
}

export function prepareRollbackSnapshotFile<TDescriptor>(
  input: PrepareRollbackSnapshotInput<TDescriptor>,
): PreparedRollbackSnapshot<TDescriptor> | undefined {
  if (!input.activeRows.length) return undefined;
  const size =
    Number(input.db.pragma('page_count', { simple: true })) *
    Number(input.db.pragma('page_size', { simple: true }));
  if (size > input.maxSnapshotBytes) {
    throw new Error('vector-generation/rollback-snapshot-budget');
  }
  const bytes = input.db.serialize();
  if (bytes.length > input.maxSnapshotBytes) {
    throw new Error('vector-generation/rollback-snapshot-budget');
  }
  bytes[18] = 1;
  bytes[19] = 1;
  const directory = path.join(input.vectorDirectory, 'rollback');
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${input.generationId}.sqlite`);
  writeFileSync(file, bytes, { flag: 'wx' });
  const digest = input.vectorDigest(bytes);
  try {
    if (input.vectorDigest(readFileSync(file)) !== digest) {
      throw new Error('vector-generation/rollback-snapshot-readback');
    }
  } catch (error) {
    try {
      unlinkSync(file);
    } catch {
      // Best-effort cleanup of orphan rollback snapshot on readback failure.
    }
    throw error;
  }
  return {
    file,
    bytes: bytes.length,
    digest,
    capture: {
      applicationVersion: input.applicationVersion,
      vectorDirectory: input.vectorDirectory,
      directoryBasis: input.residentOwner
        ? 'resident-owner-root'
        : 'activation-owner-root-historical-location-unobserved',
      residentOwner: input.residentOwner,
    },
  };
}

export function applyRollbackGenerationRows<TDescriptor>(
  db: Database.Database,
  activeRows: readonly RollbackPayloadRow[],
  snapshot: PreparedRollbackSnapshot<TDescriptor> | undefined,
): void {
  if (!activeRows.length) return;
  if (!snapshot) throw new Error('vector-generation/publication-cas-changed');
  for (const row of activeRows) {
    const context = JSON.stringify({
      capture: snapshot.capture,
      retainedBinding: JSON.parse(row.binding_json) as unknown,
      producerIdentity: 'unobserved',
      databaseSnapshot: { file: snapshot.file, bytes: snapshot.bytes, digest: snapshot.digest },
    });
    db.prepare(
      'UPDATE closure_vector_payload SET retired=1,rollback_json=? WHERE payload_key=?',
    ).run(context, row.payload_key);
  }
}
