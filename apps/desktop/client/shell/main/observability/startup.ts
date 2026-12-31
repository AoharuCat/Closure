import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { observationBuildSchema, observationReleaseSchema } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

export const STARTUP_SUMMARY_MAX_BYTES = 64 * 1024;
const startupSummarySchema = z
  .object({
    schemaVersion: z.literal(1),
    incidentId: z.uuid(),
    code: z.enum(['storage_failed', 'unexpected_error']),
    source: z.enum(['storage', 'main']),
    at: z.string().datetime(),
    release: observationReleaseSchema.or(z.literal('unknown')),
    buildId: observationBuildSchema,
  })
  .strict()
  .refine((value) =>
    value.code === 'storage_failed' ? value.source === 'storage' : value.source === 'main',
  );

/** Main supplies Electron's already isolated userData directory, never a renderer path. */
export function startupSummaryPath(profileDirectory: string): string {
  const target = path.join(path.resolve(profileDirectory), 'diagnostic-startup.json');
  assertWithinProject(profileDirectory, target);
  return target;
}

/** No Error/reason/metadata argument is accepted. A single latest summary replaces
 * the previous one using the existing fsync + atomic rename utility. */
export function writeStartupSummary(input: {
  profileDirectory: string;
  kind: 'database' | 'startup';
  release: unknown;
  buildId: unknown;
  now?: number;
}): 'written' | 'failed' {
  try {
    const release = observationReleaseSchema.safeParse(input.release),
      build = observationBuildSchema.safeParse(input.buildId);
    const value = startupSummarySchema.parse({
      schemaVersion: 1,
      incidentId: randomUUID(),
      code: input.kind === 'database' ? 'storage_failed' : 'unexpected_error',
      source: input.kind === 'database' ? 'storage' : 'main',
      at: new Date(input.now ?? Date.now()).toISOString(),
      release: release.success ? release.data : 'unknown',
      buildId: build.success ? build.data : 'unknown',
    });
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload) > STARTUP_SUMMARY_MAX_BYTES) return 'failed';
    const target = startupSummaryPath(input.profileDirectory);
    mkdirSync(input.profileDirectory, { recursive: true });
    atomicWriteFileSync(target, payload, 'utf8');
    return 'written';
  } catch {
    return 'failed';
  }
}

function readSummary(profileDirectory: string): { target: string; bytes: Buffer } | undefined {
  const target = startupSummaryPath(profileDirectory);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > STARTUP_SUMMARY_MAX_BYTES)
    throw new Error('startup-summary-invalid');
  const fd = openSync(target, 'r');
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > STARTUP_SUMMARY_MAX_BYTES)
      throw new Error('startup-summary-invalid');
    const bytes = Buffer.alloc(STARTUP_SUMMARY_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, length);
      if (!n) break;
      length += n;
    }
    if (length > STARTUP_SUMMARY_MAX_BYTES) throw new Error('startup-summary-invalid');
    return { target, bytes: bytes.subarray(0, length) };
  } finally {
    closeSync(fd);
  }
}

export type StartupSummaryImport = 'missing' | 'imported' | 'retained';
/** Insert into the existing incident table. Stable per-summary identity makes a
 * crash/unlink failure after COMMIT safe to retry without incrementing the count. */
export function consumeStartupSummary(
  profileDirectory: string,
  db: Database.Database,
  now = Date.now(),
): StartupSummaryImport {
  try {
    const pending = readSummary(profileDirectory);
    if (!pending) return 'missing';
    const value = startupSummarySchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pending.bytes)),
    );
    db.transaction(() => {
      const incident = {
        incidentId: value.incidentId,
        code: value.code,
        source: value.source,
        at: value.at,
        firstAt: value.at,
        severity: 'fatal',
        outcome: 'failed',
        failureKind: value.source === 'storage' ? 'storage' : 'bug',
        count: 1,
        read: false,
        release: value.release,
        buildId: value.buildId,
      };
      db.prepare(
        'INSERT INTO closure_observation_incidents(id,fingerprint,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING',
      ).run(value.incidentId, `startup:${value.incidentId}`, JSON.stringify(incident), now);
      db.prepare(
        'DELETE FROM closure_observation_incidents WHERE updated_at < ? OR id NOT IN (SELECT id FROM closure_observation_incidents ORDER BY updated_at DESC LIMIT 200)',
      ).run(now - 30 * 86400_000);
    })();
    // Never remove a newer summary that replaced this one while DB work ran.
    const current = readSummary(profileDirectory);
    if (!current || !current.bytes.equals(pending.bytes)) return 'retained';
    unlinkSync(pending.target);
    return 'imported';
  } catch {
    return 'retained';
  }
}
