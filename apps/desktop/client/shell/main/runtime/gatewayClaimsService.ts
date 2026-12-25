import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME, type GatewayBlockedClaimDto } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  assertProjectRestoreAdmissionOpen,
  projectWriteKey,
} from '@closure/storage-engine/fs/projectWriteLock';
import {
  durableGatewayOpenProjects,
  releaseGatewayResourceClaim,
  type PiDurableGatewayHandle,
} from './durableGatewayFacade';
import { defaultDurableStoreClock } from '@closure/shell-core/core/storeRuntimeCore';

function resolveCanonicalProjectRoot(projectPath: string): string {
  const abs = path.resolve(projectPath);
  try {
    return existsSync(abs) ? realpathSync.native(abs) : abs;
  } catch {
    return abs;
  }
}

function gatewayDbPathForProject(projectPath: string): string {
  return path.join(
    resolveCanonicalProjectRoot(projectPath),
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
}

function findOpenHandleForProject(projectPath: string): PiDurableGatewayHandle | undefined {
  const targetKey = projectWriteKey(projectPath);
  for (const [entryKey, handle] of durableGatewayOpenProjects()) {
    if (!handle.db.open) continue;
    if (
      projectWriteKey(entryKey) === targetKey ||
      projectWriteKey(handle.canonicalProjectRoot) === targetKey
    ) {
      return handle;
    }
  }
  return undefined;
}

function hasClaimsTable(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_gateway_claims'",
      )
      .get(),
  );
}

function parseEffectsList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

function queryBlockedClaims(db: Database.Database): GatewayBlockedClaimDto[] {
  if (!hasClaimsTable(db)) return [];
  const rows = db
    .prepare(
      `SELECT resource_id, tool_id, holder_invocation_id, updated_at_ms, detail, effects_json
       FROM closure_pi_gateway_claims
       WHERE state = 'blocked-unknown'
       ORDER BY updated_at_ms DESC, resource_id ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const updatedMs =
      typeof row.updated_at_ms === 'number' && Number.isFinite(row.updated_at_ms)
        ? row.updated_at_ms
        : 0;
    return {
      resourceId: String(row.resource_id ?? ''),
      toolId: String(row.tool_id ?? ''),
      holderInvocationId: String(row.holder_invocation_id ?? ''),
      updatedAt: updatedMs > 0 ? new Date(updatedMs).toISOString() : new Date(0).toISOString(),
      detail: typeof row.detail === 'string' ? row.detail : '',
      effects: parseEffectsList(row.effects_json),
    };
  });
}

/**
 * Pure read-only query of `blocked-unknown` gateway claims for a project.
 * Never lazily creates `pi-durable.sqlite` when absent.
 */
export function listBlockedGatewayClaimsForProject(projectPath: string): GatewayBlockedClaimDto[] {
  if (!projectPath || !projectPath.trim()) return [];
  const openHandle = findOpenHandleForProject(projectPath);
  if (openHandle) return queryBlockedClaims(openHandle.db);
  const dbPath = gatewayDbPathForProject(projectPath);
  if (!existsSync(dbPath)) return [];
  let ro: Database.Database | undefined;
  try {
    ro = openManagedSqliteDatabase(dbPath, { readonly: true });
    return queryBlockedClaims(ro);
  } catch {
    return [];
  } finally {
    try {
      ro?.close();
    } catch {
      /* best-effort */
    }
  }
}

export interface ReleaseBlockedGatewayClaimInput {
  readonly resourceId: string;
  readonly reason?: string;
  readonly actor?: string;
  readonly expectedProjectId?: string | null;
}

export interface ReleaseBlockedGatewayClaimResult {
  ok: boolean;
  releasedCount: number;
  error?: string;
}

/**
 * Releases a single `blocked-unknown` gateway resource claim owned by `projectPath`,
 * writing audit evidence (`release_evidence_ref`, `release_actor`) and safely converging
 * its associated unsettled invocation so restore sealing is unblocked.
 */
export function releaseBlockedGatewayClaimForProject(
  projectPath: string,
  input: ReleaseBlockedGatewayClaimInput,
): ReleaseBlockedGatewayClaimResult {
  const resourceId = typeof input.resourceId === 'string' ? input.resourceId.trim() : '';
  if (!resourceId) {
    return { ok: false, releasedCount: 0, error: 'resource-id-required' };
  }
  if (!projectPath || !projectPath.trim()) {
    return { ok: false, releasedCount: 0, error: 'project-path-required' };
  }
  if (
    input.expectedProjectId &&
    resourceId.startsWith('mutation:') &&
    resourceId !== `mutation:${input.expectedProjectId}`
  ) {
    return { ok: false, releasedCount: 0, error: 'resource-project-mismatch' };
  }
  const canonicalRoot = resolveCanonicalProjectRoot(projectPath);
  try {
    assertProjectRestoreAdmissionOpen(canonicalRoot);
  } catch (err) {
    return {
      ok: false,
      releasedCount: 0,
      error: err instanceof Error ? err.message : 'project-restore-in-progress',
    };
  }
  const sanitizedReason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim().slice(0, 300)
      : 'manual-author-unlock';
  const evidenceRef = `author-ui-release:${sanitizedReason}`;
  const actor = input.actor?.trim() || 'author-ui';

  const runRelease = (handle: PiDurableGatewayHandle): ReleaseBlockedGatewayClaimResult => {
    if (!hasClaimsTable(handle.db)) {
      return { ok: false, releasedCount: 0, error: 'claim-not-found' };
    }
    const current = handle.db
      .prepare('SELECT state FROM closure_pi_gateway_claims WHERE resource_id = ?')
      .get(resourceId) as { state: string } | undefined;
    if (!current || current.state !== 'blocked-unknown') {
      return { ok: false, releasedCount: 0, error: 'claim-not-blocked-unknown' };
    }
    const released = releaseGatewayResourceClaim(handle, {
      resourceId,
      evidenceRef,
      actorSessionId: actor,
    });
    if (!released.ok) {
      return { ok: false, releasedCount: 0, error: released.detail };
    }
    return { ok: true, releasedCount: 1 };
  };

  const openHandle = findOpenHandleForProject(projectPath);
  if (openHandle) return runRelease(openHandle);

  const dbPath = gatewayDbPathForProject(projectPath);
  if (!existsSync(dbPath)) {
    return { ok: false, releasedCount: 0, error: 'claim-not-found' };
  }
  let db: Database.Database | undefined;
  try {
    db = openManagedSqliteDatabase(dbPath);
    const ephemeralHandle: PiDurableGatewayHandle = {
      db,
      projectId: input.expectedProjectId ?? 'unknown',
      canonicalProjectRoot: canonicalRoot,
      dbPath,
      clock: defaultDurableStoreClock,
      close() {
        if (db?.open) db.close();
      },
    };
    return runRelease(ephemeralHandle);
  } catch (err) {
    return {
      ok: false,
      releasedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* best-effort */
    }
  }
}
