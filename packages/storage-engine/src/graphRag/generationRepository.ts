import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  canonicalSourceRefJson,
  sourceLifecycleRefSchema,
  sameSourceRevision,
  type Json,
  type SourceObservation,
  type SourceRefIdentity,
} from '@closure/shared-contracts';
import { sdkNwmProjectionSchema, sdkNwmViewBindingSchema } from '@closure/shared-contracts/server';
import { canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const sdkNwmGenerationPayloadSchema = z.strictObject({
  version: z.literal(1),
  projectId: z.string().min(1),
  workId: z.string().min(1),
  branchId: z.string().min(1),
  scopeKey: digest,
  viewKey: digest,
  /** Complete qualification closure and entry/projection witnesses, not a display packet. */
  basis: z.json(),
  sources: z.array(sourceLifecycleRefSchema),
  recipes: z.strictObject({ extraction: z.string().min(1), embedding: z.string().min(1) }),
  projection: sdkNwmProjectionSchema,
  projectionSha256: digest,
  binding: sdkNwmViewBindingSchema,
});
export type SdkNwmGenerationPayload = z.infer<typeof sdkNwmGenerationPayloadSchema>;
export type SdkNwmGenerationState = 'pending' | 'active' | 'failed' | 'superseded' | 'cleanup';
export type SdkNwmGraphEffect = 'none' | 'building' | 'unknown' | 'built' | 'dropping' | 'dropped';
export interface SdkNwmGenerationRecord {
  id: string;
  operationId: string;
  epoch: number;
  state: SdkNwmGenerationState;
  effect: SdkNwmGraphEffect;
  revision: number;
  payload: SdkNwmGenerationPayload;
  graphName?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}
export interface SdkNwmScopeHead {
  epoch: number;
  activeId: string | null;
  desiredId: string | null;
}

/** Installed only by the real registry initSchema callsite after ownership
 * transfer. This module never opens a database or silently initializes on read. */
export const SDK_NWM_GENERATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_scope (
  project_id TEXT NOT NULL, work_id TEXT NOT NULL, branch_id TEXT NOT NULL, scope_key TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 0), active_id TEXT, desired_id TEXT,
  PRIMARY KEY(project_id, work_id, branch_id, scope_key)
);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_generation (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, work_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  scope_key TEXT NOT NULL, view_key TEXT NOT NULL, operation_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
  state TEXT NOT NULL CHECK(state IN ('pending','active','failed','superseded','cleanup')),
  effect TEXT NOT NULL CHECK(effect IN ('none','building','unknown','built','dropping','dropped')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), graph_name TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(project_id, work_id, operation_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS closure_sdk_nwm_one_active
  ON closure_sdk_nwm_generation(project_id,work_id,branch_id,scope_key) WHERE state='active';
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_generation_scope
  ON closure_sdk_nwm_generation(project_id,work_id,branch_id,scope_key,state);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_dependency (
  generation_id TEXT NOT NULL REFERENCES closure_sdk_nwm_generation(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, source_identity TEXT NOT NULL, source_json TEXT NOT NULL CHECK(json_valid(source_json)),
  PRIMARY KEY(generation_id, ordinal)
);
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_dependency_source ON closure_sdk_nwm_dependency(source_identity);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_lease (
  lease_id TEXT PRIMARY KEY, generation_id TEXT NOT NULL REFERENCES closure_sdk_nwm_generation(id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL, acquired_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_lease_generation ON closure_sdk_nwm_lease(generation_id);
`;
export function initSdkNwmGenerationSchema(db: Database.Database): void {
  db.exec(SDK_NWM_GENERATION_SCHEMA);
}

interface Row {
  id: string;
  operation_id: string;
  epoch: number;
  revision: number;
  state: SdkNwmGenerationState;
  effect: SdkNwmGraphEffect;
  payload_json: string;
  graph_name: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}
function record(row: Row): SdkNwmGenerationRecord {
  return {
    id: row.id,
    operationId: row.operation_id,
    epoch: row.epoch,
    revision: row.revision,
    state: row.state,
    effect: row.effect,
    payload: sdkNwmGenerationPayloadSchema.parse(JSON.parse(row.payload_json)),
    ...(row.graph_name === null ? {} : { graphName: row.graph_name }),
    ...(row.error === null ? {} : { error: row.error }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export function readSdkNwmGeneration(
  db: Database.Database,
  id: string,
): SdkNwmGenerationRecord | undefined {
  const row = db.prepare('SELECT * FROM closure_sdk_nwm_generation WHERE id=?').get(id) as
    | Row
    | undefined;
  return row && record(row);
}
export function sdkNwmGenerationForOperation(
  db: Database.Database,
  projectId: string,
  workId: string,
  operationId: string,
): SdkNwmGenerationRecord | undefined {
  const row = db
    .prepare(
      'SELECT * FROM closure_sdk_nwm_generation WHERE project_id=? AND work_id=? AND operation_id=?',
    )
    .get(projectId, workId, operationId) as Row | undefined;
  return row && record(row);
}
type ScopeAddress = Pick<SdkNwmGenerationPayload, 'projectId' | 'workId' | 'branchId' | 'scopeKey'>;
function address(value: ScopeAddress): string[] {
  return [value.projectId, value.workId, value.branchId, value.scopeKey];
}
export function readSdkNwmScopeHead(
  db: Database.Database,
  value: ScopeAddress,
): SdkNwmScopeHead | undefined {
  const row = db
    .prepare(
      'SELECT epoch,active_id,desired_id FROM closure_sdk_nwm_scope WHERE project_id=? AND work_id=? AND branch_id=? AND scope_key=?',
    )
    .get(...address(value)) as
    | { epoch: number; active_id: string | null; desired_id: string | null }
    | undefined;
  return row && { epoch: row.epoch, activeId: row.active_id, desiredId: row.desired_id };
}
export function activeSdkNwmGeneration(
  db: Database.Database,
  value: ScopeAddress,
): SdkNwmGenerationRecord | undefined {
  const id = readSdkNwmScopeHead(db, value)?.activeId;
  if (!id) return;
  const result = readSdkNwmGeneration(db, id);
  if (!result || result.state !== 'active' || result.effect !== 'built')
    throw new Error('sdk-nwm/active-head-inconsistent');
  return result;
}
export function sdkNwmSourceIdentity(source: SourceRefIdentity): string {
  return canonicalSourceRefJson({
    work: source.work,
    domain: source.domain,
    sourceId: source.sourceId,
  });
}

/** A graph job is recorded under the already-admitted native operation. This
 * is not another scheduler, authority ledger, budget or SourceDomain clock. */
export function stageSdkNwmGeneration(
  db: Database.Database,
  input: {
    id: string;
    operationId: string;
    payload: SdkNwmGenerationPayload;
    now: number;
    assertCurrent(): void;
  },
): SdkNwmGenerationRecord {
  return db
    .transaction(() => {
      input.assertCurrent();
      const payload = sdkNwmGenerationPayloadSchema.parse(input.payload);
      const serialized = canonicalJsonString(payload as Json);
      const prior = db
        .prepare(
          'SELECT * FROM closure_sdk_nwm_generation WHERE project_id=? AND work_id=? AND operation_id=?',
        )
        .get(payload.projectId, payload.workId, input.operationId) as Row | undefined;
      if (prior) {
        if (prior.payload_json !== serialized)
          throw new Error('sdk-nwm/operation-payload-conflict');
        return record(prior);
      }
      db.prepare(
        'INSERT OR IGNORE INTO closure_sdk_nwm_scope(project_id,work_id,branch_id,scope_key,epoch) VALUES(?,?,?,?,0)',
      ).run(...address(payload));
      const previous = readSdkNwmScopeHead(db, payload)!;
      const epoch = previous.epoch + 1;
      if (previous.desiredId)
        db.prepare(
          "UPDATE closure_sdk_nwm_generation SET state='superseded',revision=revision+1,updated_at=? WHERE id=? AND state='pending'",
        ).run(input.now, previous.desiredId);
      db.prepare(`INSERT INTO closure_sdk_nwm_generation
      (id,project_id,work_id,branch_id,scope_key,view_key,operation_id,epoch,state,effect,payload_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'pending','none',?,?,?)`).run(
        input.id,
        payload.projectId,
        payload.workId,
        payload.branchId,
        payload.scopeKey,
        payload.viewKey,
        input.operationId,
        epoch,
        serialized,
        input.now,
        input.now,
      );
      const dependency = db.prepare(
        'INSERT INTO closure_sdk_nwm_dependency(generation_id,ordinal,source_identity,source_json) VALUES(?,?,?,?)',
      );
      payload.sources.forEach((source, index) =>
        dependency.run(
          input.id,
          index,
          sdkNwmSourceIdentity(source),
          canonicalSourceRefJson(source),
        ),
      );
      db.prepare(
        'UPDATE closure_sdk_nwm_scope SET epoch=?,desired_id=? WHERE project_id=? AND work_id=? AND branch_id=? AND scope_key=?',
      ).run(epoch, input.id, ...address(payload));
      return readSdkNwmGeneration(db, input.id)!;
    })
    .immediate();
}

export function assertSdkNwmCandidate(
  db: Database.Database,
  candidate: SdkNwmGenerationRecord,
): void {
  const current = readSdkNwmGeneration(db, candidate.id),
    head = readSdkNwmScopeHead(db, candidate.payload);
  if (
    !current ||
    current.state !== 'pending' ||
    current.epoch !== candidate.epoch ||
    head?.epoch !== candidate.epoch ||
    head.desiredId !== candidate.id
  )
    throw new Error('sdk-nwm/candidate-superseded');
}
export function markSdkNwmGraphEffect(
  db: Database.Database,
  id: string,
  effect: SdkNwmGraphEffect,
  now: number,
  options: { graphName?: string; error?: string } = {},
): SdkNwmGenerationRecord {
  // Facts may arrive after business authority is revoked. They never restore
  // active/pending status or publication permission.
  const previous = readSdkNwmGeneration(db, id);
  if (previous?.effect === 'dropped' && effect !== 'dropped') return previous;
  const changed = db
    .prepare(
      `UPDATE closure_sdk_nwm_generation SET effect=?,graph_name=COALESCE(?,graph_name),error=?,revision=revision+1,updated_at=? WHERE id=?`,
    )
    .run(effect, options.graphName ?? null, options.error ?? null, now, id).changes;
  if (!changed) throw new Error('sdk-nwm/generation-not-found');
  return readSdkNwmGeneration(db, id)!;
}
export function failSdkNwmGeneration(
  db: Database.Database,
  id: string,
  error: string,
  now: number,
): void {
  db.prepare(
    "UPDATE closure_sdk_nwm_generation SET state='failed',error=?,revision=revision+1,updated_at=? WHERE id=? AND state='pending'",
  ).run(error, now, id);
}

export function activateSdkNwmGeneration(
  db: Database.Database,
  candidate: SdkNwmGenerationRecord,
  now: number,
  assertCurrent: () => void,
): boolean {
  return db
    .transaction(() => {
      assertCurrent();
      const current = readSdkNwmGeneration(db, candidate.id),
        head = readSdkNwmScopeHead(db, candidate.payload);
      if (
        !current ||
        current.state !== 'pending' ||
        current.effect !== 'built' ||
        head?.epoch !== candidate.epoch ||
        head.desiredId !== candidate.id
      )
        return false;
      if (head.activeId)
        db.prepare(
          "UPDATE closure_sdk_nwm_generation SET state='superseded',revision=revision+1,updated_at=? WHERE id=? AND state='active'",
        ).run(now, head.activeId);
      db.prepare(
        "UPDATE closure_sdk_nwm_generation SET state='active',error=NULL,revision=revision+1,updated_at=? WHERE id=?",
      ).run(now, current.id);
      db.prepare(
        'UPDATE closure_sdk_nwm_scope SET active_id=?,desired_id=NULL WHERE project_id=? AND work_id=? AND branch_id=? AND scope_key=? AND epoch=? AND desired_id=?',
      ).run(current.id, ...address(current.payload), current.epoch, current.id);
      return true;
    })
    .immediate();
}

/** Revoke the entire derived graph: descriptions, aliases, edges, vectors and
 * summaries share its lifetime. No old active generation is chosen as fallback. */
export function invalidateSdkNwmSources(
  db: Database.Database,
  sources: readonly SourceRefIdentity[],
  now: number,
  projectId?: string,
): string[] {
  return db
    .transaction(() => {
      const ids = new Set<string>();
      const find =
        db.prepare(`SELECT g.id FROM closure_sdk_nwm_generation g JOIN closure_sdk_nwm_dependency d ON d.generation_id=g.id
      WHERE d.source_identity=? AND g.state IN ('pending','active') AND (? IS NULL OR g.project_id=?)`);
      for (const source of sources)
        for (const row of find.all(
          sdkNwmSourceIdentity(source),
          projectId ?? null,
          projectId ?? null,
        ) as Array<{ id: string }>)
          ids.add(row.id);
      for (const id of ids) retireSdkNwmGeneration(db, id, now);
      return [...ids];
    })
    .immediate();
}
/** Repeated observations of identical source bytes retain a ready cache. A
 * missing/changed source retires its entire projection in the intake transaction. */
export function reconcileSdkNwmObservation(
  db: Database.Database,
  observation: SourceObservation,
  now: number,
): string[] {
  return db
    .transaction(() => {
      const rows = db
        .prepare(`SELECT g.id,d.source_json FROM closure_sdk_nwm_generation g
      JOIN closure_sdk_nwm_dependency d ON d.generation_id=g.id
      WHERE d.source_identity=? AND g.state IN ('pending','active')`)
        .all(sdkNwmSourceIdentity(observation.ref)) as Array<{ id: string; source_json: string }>;
      const ids = new Set(
        rows
          .filter(
            (row) =>
              !observation.present ||
              !sameSourceRevision(
                sourceLifecycleRefSchema.parse(JSON.parse(row.source_json)),
                observation.ref,
              ),
          )
          .map((row) => row.id),
      );
      for (const id of ids) retireSdkNwmGeneration(db, id, now);
      return [...ids];
    })
    .immediate();
}
/** World publication/reset and derived row replacement invalidate their
 * dependent project views. This never creates another source revision clock. */
export function invalidateSdkNwmProject(
  db: Database.Database,
  projectId: string,
  now: number,
): string[] {
  return db
    .transaction(() => {
      const rows = db
        .prepare(
          "SELECT id FROM closure_sdk_nwm_generation WHERE project_id=? AND state IN ('pending','active')",
        )
        .all(projectId) as Array<{ id: string }>;
      for (const row of rows) retireSdkNwmGeneration(db, row.id, now);
      return rows.map((row) => row.id);
    })
    .immediate();
}
export function retireSdkNwmGeneration(db: Database.Database, id: string, now: number): void {
  db.transaction(() => {
    const current = readSdkNwmGeneration(db, id);
    if (!current) return;
    db.prepare(
      "UPDATE closure_sdk_nwm_generation SET state='superseded',revision=revision+1,updated_at=? WHERE id=? AND state IN ('pending','active','failed')",
    ).run(now, id);
    db.prepare(`UPDATE closure_sdk_nwm_scope SET epoch=epoch+1,
      active_id=CASE WHEN active_id=? THEN NULL ELSE active_id END,
      desired_id=CASE WHEN desired_id=? THEN NULL ELSE desired_id END
      WHERE project_id=? AND work_id=? AND branch_id=? AND scope_key=? AND (active_id=? OR desired_id=?)`).run(
      id,
      id,
      ...address(current.payload),
      id,
      id,
    );
  })();
}

export function acquireSdkNwmLease(
  db: Database.Database,
  id: string,
  leaseId: string,
  ownerId: string,
  now: number,
  assertCurrent: () => void,
): void {
  db.transaction(() => {
    assertCurrent();
    assertSdkNwmGenerationActive(db, id);
    db.prepare(
      'INSERT INTO closure_sdk_nwm_lease(lease_id,generation_id,owner_id,acquired_at) VALUES(?,?,?,?)',
    ).run(leaseId, id, ownerId, now);
  }).immediate();
}
export function assertSdkNwmGenerationActive(db: Database.Database, id: string): void {
  const current = readSdkNwmGeneration(db, id);
  if (
    !current ||
    current.state !== 'active' ||
    current.effect !== 'built' ||
    readSdkNwmScopeHead(db, current.payload)?.activeId !== id
  )
    throw new Error('sdk-nwm/generation-not-active');
}
export function releaseSdkNwmLease(db: Database.Database, leaseId: string, ownerId: string): void {
  db.prepare('DELETE FROM closure_sdk_nwm_lease WHERE lease_id=? AND owner_id=?').run(
    leaseId,
    ownerId,
  );
}
/** Main calls this only after joining that exact owner's physical close. No
 * wall-clock lease expiry or PID-only crash inference belongs here. */
export function releaseSdkNwmClosedOwnerLeases(
  db: Database.Database,
  ownerId: string,
  assertOwnerClosed: () => void,
): void {
  db.transaction(() => {
    assertOwnerClosed();
    db.prepare('DELETE FROM closure_sdk_nwm_lease WHERE owner_id=?').run(ownerId);
  }).immediate();
}
export function claimSdkNwmCleanup(
  db: Database.Database,
  id: string,
  now: number,
): SdkNwmGenerationRecord | undefined {
  return db
    .transaction(() => {
      const value = readSdkNwmGeneration(db, id);
      if (
        !value ||
        !['failed', 'superseded', 'cleanup'].includes(value.state) ||
        value.effect === 'dropped'
      )
        return;
      if (db.prepare('SELECT 1 FROM closure_sdk_nwm_lease WHERE generation_id=? LIMIT 1').get(id))
        return;
      const head = readSdkNwmScopeHead(db, value.payload);
      if (head?.activeId === id) return;
      db.prepare(
        "UPDATE closure_sdk_nwm_generation SET state='cleanup',revision=revision+1,updated_at=? WHERE id=?",
      ).run(now, id);
      return readSdkNwmGeneration(db, id);
    })
    .immediate();
}
export function listSdkNwmGenerations(
  db: Database.Database,
  projectId: string,
): SdkNwmGenerationRecord[] {
  return (
    db
      .prepare('SELECT * FROM closure_sdk_nwm_generation WHERE project_id=? ORDER BY created_at,id')
      .all(projectId) as Row[]
  ).map(record);
}

/**
 * 进程启动期对账：清理前次进程崩溃遗留的内存读租约（`closure_sdk_nwm_lease` 中的 owner_id 随旧进程消亡，
 * 若不清理会永久阻塞 `claimSdkNwmCleanup` 回收 superseded/failed 代），并将崩溃残留的 `pending`
 * 代显式翻为 `failed`（`building` 翻 `effect='unknown'` 供 `collect()` 安全探测/回收残留图；下次
 * `sdk-nwm:index` 按 `sourceSetSha256` 幂等复用已激活图或重新建代）。
 */
export function reconcileOrphanSdkNwmStateOnStartup(
  db: Database.Database,
  now: number = Date.now(),
): {
  clearedLeases: number;
  failedPendingGenerations: number;
} {
  return db
    .transaction(() => {
      const clearedLeases = db.prepare('DELETE FROM closure_sdk_nwm_lease').run().changes;
      const failedPendingGenerations = db
        .prepare(
          `UPDATE closure_sdk_nwm_generation
         SET state = 'failed',
             effect = CASE WHEN effect = 'building' THEN 'unknown' ELSE effect END,
             error = COALESCE(error, 'sdk-nwm/process-interrupted'),
             revision = revision + 1,
             updated_at = ?
         WHERE state = 'pending'`,
        )
        .run(now).changes;
      return { clearedLeases, failedPendingGenerations };
    })
    .immediate();
}
