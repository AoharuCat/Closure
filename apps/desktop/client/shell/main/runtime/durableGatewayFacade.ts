import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path, { resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { type DurableRunsMode, type ToolEffect } from '@closure/shared-contracts';
import type {
  DurableChainCheckpointInput,
  DurableRunBridge,
  ExternalConfirmationDecision,
  ExternalConfirmationRequest,
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
  GatewayInvocationView,
  RunSnapshot,
  TranscriptOutboxEntry,
  TranscriptOutboxSource,
} from '@closure/desktop-agent';
import { canonicalArgsHash, getGatewayServices, resolveToolRevision } from '@closure/desktop-agent';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { getProject, type ProjectRecord } from '@closure/storage-engine/db/projectRepository';
import {
  assertProjectRestoreAdmissionOpen,
  projectWriteKey,
} from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import {
  appendGatewayEvent,
  bootstrapGatewayHostSchema,
  deriveTargetResources,
  isDeterministicPreDispatchNoEffectFailure,
  listPendingGatewayOutbox,
  reconcileStaleBlockedUnknownClaims,
  recordGatewayExternalConfirmationDecision,
  releaseGatewayResourceClaim,
  rowToInvocationView,
  type PiDurableGatewayHandle,
  type RetainedExternalBlockedClaimRecord,
  type StaleBlockedClaimReconcileRecord,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayReconcile';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { defaultDurableStoreClock } from '@closure/shell-core/core/storeRuntimeCore';

export {
  isDeterministicPreDispatchNoEffectFailure,
  listPendingGatewayOutbox,
  reconcileStaleBlockedUnknownClaims,
  recordGatewayExternalConfirmationDecision,
  releaseGatewayResourceClaim,
  type PiDurableGatewayHandle,
  type RetainedExternalBlockedClaimRecord,
  type StaleBlockedClaimReconcileRecord,
};
export interface DurableGatewayFacadeOptions {
  resolveProjectIdentity?: (projectPath: string) => { projectId: string } | null;
}
interface ProjectEntry {
  handle: PiDurableGatewayHandle;
  activeChains: Map<string, { runId: string; nodeAttempts: Map<string, number> }>;
}
interface FacadeState {
  mode: DurableRunsMode;
  ownerInstanceId: string;
  options: DurableGatewayFacadeOptions;
  projects: Map<string, ProjectEntry>;
  failedProjects: Map<string, { reason: string; detail: string }>;
  childScopes: Map<string, { canonicalRoot: string; parentSessionId: string }>;
  sessionScopes: Map<string, string>;
  admissionStopped: boolean;
  closed: boolean;
}

const hasPersistingEffects = (effects: readonly ToolEffect[]): boolean =>
  effects.some((e) => e !== 'read');
let state: FacadeState | null = null;
const log = () => getLogger();

export function __setSettleMapLimitForTest(_limit: number): void {
  /* retained for API compat; SQLite is single source */
}
export function durableFacadeOwnerInstanceId(): string | undefined {
  return state?.ownerInstanceId;
}

export function installDurableGatewayFacade(
  mode: DurableRunsMode,
  options: DurableGatewayFacadeOptions = {},
): void {
  state = {
    mode,
    ownerInstanceId: `owner-${randomUUID()}`,
    options,
    projects: new Map(),
    failedProjects: new Map(),
    childScopes: new Map(),
    sessionScopes: new Map(),
    admissionStopped: false,
    closed: false,
  };
}

export function __resetDurableGatewayFacadeForTest(): void {
  if (state)
    for (const entry of state.projects.values()) {
      try {
        entry.handle.close();
      } catch {
        /* best-effort */
      }
    }
  state = null;
}

export function durableGatewayFailedProjects(): ReadonlyMap<
  string,
  { reason: string; detail: string }
> {
  return state?.failedProjects ?? new Map();
}
export function durableGatewayOpenProjects(): ReadonlyMap<string, PiDurableGatewayHandle> {
  const out = new Map<string, PiDurableGatewayHandle>();
  if (state) for (const [k, v] of state.projects.entries()) out.set(k, v.handle);
  return out;
}
export function stopDurableRuntimeAdmission(): void {
  if (state) state.admissionStopped = true;
}

function resolveCanonicalRoot(projectPath: string): string {
  const abs = resolve(projectPath);
  try {
    return existsSync(abs) ? realpathSync.native(abs) : abs;
  } catch {
    return abs;
  }
}

function defaultResolveProjectIdentity(projectPath: string): { projectId: string } | null {
  try {
    const record: ProjectRecord | undefined = getProject(resolve(projectPath));
    return record && !record.deletedAt ? { projectId: record.projectId } : null;
  } catch {
    return null;
  }
}

function matchesProjectRoot(candidate: string, target: string): boolean {
  const a = projectWriteKey(candidate),
    b = projectWriteKey(target);
  return a === b || a.startsWith(`${b}${path.sep}`);
}

function evictProjectScopes(cur: FacadeState, target: string): void {
  for (const [id, scope] of cur.childScopes)
    if (matchesProjectRoot(scope.canonicalRoot, target)) cur.childScopes.delete(id);
  for (const [id, scope] of cur.sessionScopes)
    if (matchesProjectRoot(scope, target)) cur.sessionScopes.delete(id);
}

function findEntryByRoot(rootPath: string): ProjectEntry | null {
  if (!state) return null;
  const direct = state.projects.get(rootPath);
  if (direct?.handle.db.open) return direct;
  const key = projectWriteKey(rootPath);
  for (const entry of state.projects.values()) {
    if (entry.handle.db.open && projectWriteKey(entry.handle.canonicalProjectRoot) === key)
      return entry;
  }
  return null;
}

function openGatewayEntry(
  projectPath: string,
  existingOnly: boolean,
): ProjectEntry | 'missing-store' | null {
  if (!state || state.closed) return null;
  assertProjectRestoreAdmissionOpen(projectPath);
  const existing = state.projects.get(projectPath) ?? findEntryByRoot(projectPath);
  if (existing) {
    if (existing.handle.db.open) return existing;
    for (const [k, v] of state.projects) if (v === existing) state.projects.delete(k);
    evictProjectScopes(state, existing.handle.canonicalProjectRoot);
  }
  const resolver = state.options.resolveProjectIdentity ?? defaultResolveProjectIdentity;
  const identity = resolver(projectPath);
  if (!identity) {
    state.failedProjects.set(projectPath, {
      reason: 'unregistered',
      detail: `unregistered-project:${projectPath}`,
    });
    return null;
  }
  const canonicalRoot = resolveCanonicalRoot(projectPath);
  const dbPath = path.join(canonicalRoot, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  if (existingOnly && !existsSync(dbPath)) return 'missing-store';
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openManagedSqliteDatabase(dbPath);
  try {
    bootstrapGatewayHostSchema(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    state.failedProjects.set(projectPath, {
      reason: 'unavailable',
      detail: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  const handle: PiDurableGatewayHandle = {
    db,
    projectId: identity.projectId,
    canonicalProjectRoot: canonicalRoot,
    dbPath,
    clock: defaultDurableStoreClock,
    close() {
      if (db.open) db.close();
    },
  };
  const entry: ProjectEntry = { handle, activeChains: new Map() };
  state.projects.set(projectPath, entry);
  state.failedProjects.delete(projectPath);
  return entry;
}

export function ensureDurableProjectStore(projectPath: string): boolean {
  if (!state || state.closed) return false;
  const opened = openGatewayEntry(projectPath, false);
  return opened !== null && opened !== 'missing-store';
}

export function recoverDurableProjectStore(
  projectPath: string,
): 'available' | 'missing-store' | 'failed' {
  if (!state || state.closed) return 'failed';
  try {
    const opened = openGatewayEntry(projectPath, true);
    if (opened === 'missing-store') return 'missing-store';
    return opened ? 'available' : 'failed';
  } catch (err) {
    state.failedProjects.set(projectPath, {
      reason: 'unavailable',
      detail: err instanceof Error ? err.message : String(err),
    });
    return 'failed';
  }
}

/** Pure read-only tools bypass the effect state machine 100%; mutating/external tools dedupe in pi-durable.sqlite. */
export async function durableBeginInvocation(
  req: GatewayInvocationBeginRequest,
): Promise<GatewayInvocationBeginResult> {
  if (!hasPersistingEffects(req.effects)) {
    return { status: 'started', invocationId: `ro-${randomUUID()}` };
  }
  if (!state || state.admissionStopped || state.closed)
    throw new Error('durable-runtime-admission-stopped');
  if (!req.projectPath) throw new Error('durable-invocation-project-path-required');
  const entry = openGatewayEntry(req.projectPath, false);
  if (!entry || entry === 'missing-store')
    throw new Error(`durable-store-unavailable:${req.projectPath}`);
  const argsHash = canonicalArgsHash(req.params);
  const toolRevision =
    req.manifestRevision ?? resolveToolRevision(req.toolId, getGatewayServices());
  const childScope = state.childScopes.get(req.sessionId);
  const activeChainRunId = childScope
    ? (entry.activeChains.get(childScope.parentSessionId)?.runId ?? null)
    : null;
  const now = entry.handle.clock.now();
  return entry.handle.db
    .transaction((): GatewayInvocationBeginResult => {
      const existing = entry.handle.db
        .prepare('SELECT * FROM closure_pi_gateway_invocations WHERE occurrence_key = ?')
        .get(req.occurrenceKey) as Record<string, unknown> | undefined;
      if (existing) {
        const id = String(existing.invocation_id);
        if (String(existing.tool_id) !== req.toolId)
          return {
            status: 'conflict',
            invocationId: id,
            reason: 'tool-mismatch',
            detail: `expected ${existing.tool_id}, got ${req.toolId}`,
          };
        if (String(existing.args_hash) !== argsHash)
          return {
            status: 'conflict',
            invocationId: id,
            reason: 'args-mismatch',
            detail: 'canonical args hash mismatch',
          };
        if (
          existing.tool_revision &&
          toolRevision &&
          String(existing.tool_revision) !== toolRevision
        ) {
          return {
            status: 'conflict',
            invocationId: id,
            reason: 'tool-revision-mismatch',
            detail: `expected ${existing.tool_revision}, got ${toolRevision}`,
          };
        }
        const sameSession = String(existing.session_id) === req.sessionId;
        const sameWorkflowRun =
          String(existing.origin) === 'workflow-node' &&
          existing.run_id &&
          activeChainRunId &&
          String(existing.run_id) === activeChainRunId;
        if (!sameSession && !sameWorkflowRun)
          return {
            status: 'conflict',
            invocationId: id,
            reason: 'session-mismatch',
            detail: `expected ${existing.session_id}, got ${req.sessionId}`,
          };
        const st = String(existing.state);
        if (st === 'confirmed' || st === 'failed')
          return {
            status: 'reused',
            invocationId: id,
            ok: st === 'confirmed',
            ...(typeof existing.outcome_detail === 'string'
              ? { detail: existing.outcome_detail }
              : {}),
          };
        return { status: 'in-flight', invocationId: id };
      }
      const invocationId = `inv-${randomUUID()}`;
      entry.handle.db
        .prepare(
          `INSERT INTO closure_pi_gateway_invocations (invocation_id, occurrence_key, tool_id, origin, session_id, args_hash, tool_revision, effects_json, replay, owner_instance_id, run_id, state, effect_state, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, ?, 'open', 'prepared', ?, ?)`,
        )
        .run(
          invocationId,
          req.occurrenceKey,
          req.toolId,
          req.origin,
          req.sessionId,
          argsHash,
          toolRevision ?? null,
          JSON.stringify(req.effects),
          state!.ownerInstanceId,
          activeChainRunId,
          now,
          now,
        );
      state!.sessionScopes.set(req.sessionId, entry.handle.canonicalProjectRoot);
      return { status: 'started', invocationId };
    })
    .immediate();
}

export async function durableRecordEffectIntent(rec: GatewayEffectRecord): Promise<void> {
  if (rec.invocationId.startsWith('ro-') || !hasPersistingEffects(rec.effects)) return;
  if (!state || state.admissionStopped || state.closed)
    throw new Error('durable-runtime-admission-stopped');
  if (!rec.projectPath) throw new Error('durable-effect-project-path-required');
  const entry = openGatewayEntry(rec.projectPath, false);
  if (!entry || entry === 'missing-store')
    throw new Error(`durable-store-unavailable:${rec.projectPath}`);
  const resources = deriveTargetResources(
    entry.handle.projectId,
    entry.handle.canonicalProjectRoot,
    rec.params,
    rec.toolId,
  );
  const conservativeKey = `mutation:${entry.handle.projectId}`;
  const wantsConservative = resources.includes(conservativeKey);
  const now = entry.handle.clock.now();
  const effectsJson = JSON.stringify(rec.effects);
  entry.handle.db
    .transaction(() => {
      if (wantsConservative || resources.some((r) => r.startsWith('file:'))) {
        const blockedCons = entry.handle.db
          .prepare(
            "SELECT resource_id FROM closure_pi_gateway_claims WHERE resource_id = ? AND state = 'blocked-unknown'",
          )
          .get(conservativeKey) as { resource_id: string } | undefined;
        if (blockedCons) throw new Error(`resource-blocked-unknown:${blockedCons.resource_id}`);
      }
      if (wantsConservative) {
        const anyBlocked = entry.handle.db
          .prepare(
            "SELECT resource_id FROM closure_pi_gateway_claims WHERE state = 'blocked-unknown' LIMIT 1",
          )
          .get() as { resource_id: string } | undefined;
        if (anyBlocked) throw new Error(`resource-blocked-unknown:${anyBlocked.resource_id}`);
      }
      for (const resourceId of resources) {
        const cur = entry.handle.db
          .prepare(
            'SELECT state, holder_invocation_id FROM closure_pi_gateway_claims WHERE resource_id = ?',
          )
          .get(resourceId) as { state: string; holder_invocation_id: string | null } | undefined;
        if (cur && cur.state === 'blocked-unknown')
          throw new Error(`resource-blocked-unknown:${resourceId}`);
        if (cur && cur.state === 'held' && cur.holder_invocation_id !== rec.invocationId)
          throw new Error(`resource-held:${resourceId}`);
        entry.handle.db
          .prepare(
            `INSERT INTO closure_pi_gateway_claims (resource_id, holder_invocation_id, owner_instance_id, tool_id, replay, effects_json, state, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, 'never', ?, 'held', ?, ?)
         ON CONFLICT(resource_id) DO UPDATE SET holder_invocation_id=excluded.holder_invocation_id, owner_instance_id=excluded.owner_instance_id,
           tool_id=excluded.tool_id, replay=excluded.replay, effects_json=excluded.effects_json, state='held', detail=NULL, updated_at_ms=excluded.updated_at_ms`,
          )
          .run(
            resourceId,
            rec.invocationId,
            state!.ownerInstanceId,
            rec.toolId,
            effectsJson,
            now,
            now,
          );
      }
      const existing = entry.handle.db
        .prepare('SELECT invocation_id FROM closure_pi_gateway_invocations WHERE invocation_id = ?')
        .get(rec.invocationId);
      if (existing) {
        entry.handle.db
          .prepare(
            "UPDATE closure_pi_gateway_invocations SET effect_state='dispatching', effects_json=?, target_resources_json=?, updated_at_ms=? WHERE invocation_id=?",
          )
          .run(effectsJson, JSON.stringify(resources), now, rec.invocationId);
      } else {
        entry.handle.db
          .prepare(
            `INSERT INTO closure_pi_gateway_invocations (invocation_id, occurrence_key, tool_id, origin, session_id, args_hash, tool_revision, effects_json, replay, owner_instance_id, state, effect_state, target_resources_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'never', ?, 'open', 'dispatching', ?, ?, ?)`,
          )
          .run(
            rec.invocationId,
            `direct:${rec.invocationId}`,
            rec.toolId,
            rec.origin,
            rec.sessionId,
            canonicalArgsHash(rec.params),
            rec.manifestRevision ?? null,
            effectsJson,
            state!.ownerInstanceId,
            JSON.stringify(resources),
            now,
            now,
          );
      }
      state!.sessionScopes.set(rec.sessionId, entry.handle.canonicalProjectRoot);
    })
    .immediate();
}

export async function durableSettleEffect(settlement: GatewayEffectSettlement): Promise<void> {
  if (!state || settlement.invocationId.startsWith('ro-')) return;
  const scopePath =
    settlement.projectPath ??
    (settlement.sessionId ? state.sessionScopes.get(settlement.sessionId) : undefined);
  const candidates: ProjectEntry[] = [];
  if (scopePath) {
    const found = findEntryByRoot(scopePath);
    if (found) candidates.push(found);
  }
  for (const entry of state.projects.values())
    if (entry.handle.db.open && !candidates.includes(entry)) candidates.push(entry);
  const now = Date.now();
  for (const entry of candidates) {
    const row = entry.handle.db
      .prepare(
        'SELECT invocation_id, state FROM closure_pi_gateway_invocations WHERE invocation_id = ?',
      )
      .get(settlement.invocationId) as { invocation_id: string; state: string } | undefined;
    if (!row) continue;
    const isConfirmed =
      settlement.disposition === 'confirmed' ||
      (settlement.disposition === undefined && settlement.ok);
    const isNoEffectFail =
      settlement.disposition === 'failed-no-effect' ||
      (!isConfirmed &&
        !settlement.ok &&
        isDeterministicPreDispatchNoEffectFailure(settlement.detail));
    const nextState = isConfirmed ? 'confirmed' : isNoEffectFail ? 'failed' : 'unknown';
    const nextEffectState = isConfirmed
      ? 'confirmed'
      : isNoEffectFail
        ? 'failed-no-effect'
        : 'unknown';
    entry.handle.db
      .transaction(() => {
        entry.handle.db
          .prepare(
            'UPDATE closure_pi_gateway_invocations SET state=?, effect_state=?, outcome_ok=?, outcome_detail=?, updated_at_ms=? WHERE invocation_id=?',
          )
          .run(
            nextState,
            nextEffectState,
            isConfirmed ? 1 : 0,
            settlement.detail ?? null,
            now,
            settlement.invocationId,
          );
        if (isConfirmed || isNoEffectFail) {
          entry.handle.db
            .prepare(
              "UPDATE closure_pi_gateway_claims SET state='released', detail=?, updated_at_ms=? WHERE holder_invocation_id=? AND state='held'",
            )
            .run(settlement.detail ?? null, now, settlement.invocationId);
        } else {
          entry.handle.db
            .prepare(
              "UPDATE closure_pi_gateway_claims SET state='blocked-unknown', detail=?, updated_at_ms=? WHERE holder_invocation_id=? AND state='held'",
            )
            .run(settlement.detail ?? null, now, settlement.invocationId);
        }
      })
      .immediate();
    return;
  }
}

export function durableResolveExternalConfirmation(
  request: ExternalConfirmationRequest,
): ExternalConfirmationDecision {
  if (!state) return { status: 'unavailable', reason: 'durable facade not installed' };
  const { binding } = request;
  const projectPath = request.projectPath ?? state.sessionScopes.get(binding.sessionId);
  if (!projectPath) return { status: 'unavailable', reason: 'no project scope for session' };
  const entry = findEntryByRoot(projectPath);
  if (!entry) return { status: 'unavailable', reason: 'durable store not open for project' };
  if (request.projectPath !== undefined) {
    const scope = state.sessionScopes.get(binding.sessionId);
    if (!scope)
      return { status: 'denied', reason: `session-scope-unverifiable:${binding.sessionId}` };
    if (projectWriteKey(scope) !== projectWriteKey(entry.handle.canonicalProjectRoot))
      return { status: 'denied', reason: `session-project-mismatch:${binding.sessionId}` };
  }
  const row = entry.handle.db
    .prepare(
      'SELECT * FROM closure_pi_gateway_decisions WHERE occurrence_key = ? ORDER BY created_at_ms DESC LIMIT 1',
    )
    .get(binding.occurrenceKey) as Record<string, unknown> | undefined;
  if (!row) return { status: 'unavailable', reason: 'no-decision-recorded' };
  if (String(row.decision) !== 'approved') return { status: 'denied', reason: 'decision-denied' };
  if (
    String(row.tool_id) !== request.toolId ||
    String(row.args_hash) !== binding.argsHash ||
    String(row.session_id) !== binding.sessionId ||
    projectWriteKey(String(row.project_root)) !==
      projectWriteKey(entry.handle.canonicalProjectRoot) ||
    (binding.manifestRevision &&
      row.manifest_revision &&
      String(row.manifest_revision) !== binding.manifestRevision)
  ) {
    return { status: 'denied', reason: 'decision-binding-mismatch' };
  }
  return { status: 'approved', approvalRef: String(row.approval_ref ?? row.decision_id) };
}

export function durableListInvocations(query: {
  projectPath: string;
  limit?: number;
}): GatewayInvocationView[] {
  const entry = findEntryByRoot(query.projectPath);
  if (!entry) return [];
  const rows = entry.handle.db
    .prepare('SELECT * FROM closure_pi_gateway_invocations ORDER BY created_at_ms DESC LIMIT ?')
    .all(query.limit ?? 50) as Record<string, unknown>[];
  return rows.map(rowToInvocationView);
}

export function durableReadInvocation(query: {
  projectPath: string;
  invocationId: string;
}): GatewayInvocationView | null {
  const entry = findEntryByRoot(query.projectPath);
  if (!entry) return null;
  const row = entry.handle.db
    .prepare('SELECT * FROM closure_pi_gateway_invocations WHERE invocation_id = ?')
    .get(query.invocationId) as Record<string, unknown> | undefined;
  return row ? rowToInvocationView(row) : null;
}

export const durableRunBridgeImpl: DurableRunBridge = {
  get mode(): DurableRunsMode {
    return state?.mode ?? 'off';
  },
  async beginChainNodeExecution(input) {
    if (!state || state.closed) return null;
    const entry = openGatewayEntry(input.projectPath, false);
    if (!entry || entry === 'missing-store') return null;
    let active = entry.activeChains.get(input.parentSessionId);
    if (!active) {
      const existing = entry.handle.db
        .prepare(
          "SELECT run_id FROM closure_pi_gateway_checkpoints WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at_ms DESC LIMIT 1",
        )
        .get(input.parentSessionId) as { run_id: string } | undefined;
      active = { runId: existing?.run_id ?? `chain-${randomUUID()}`, nodeAttempts: new Map() };
      entry.activeChains.set(input.parentSessionId, active);
    }
    const prev = active.nodeAttempts.get(input.chainNodeId) ?? 0;
    const attempt = prev === 0 || input.deliberateReentry ? prev + 1 : prev;
    active.nodeAttempts.set(input.chainNodeId, attempt);
    return { runId: active.runId, nodeId: `chain-node:${input.chainNodeId}`, attempt };
  },
  async persistChainCheckpoint(input: DurableChainCheckpointInput) {
    if (!state || state.closed) return;
    const entry = openGatewayEntry(input.projectPath, false);
    if (!entry || entry === 'missing-store') return;
    const now = entry.handle.clock.now();
    const existing = entry.handle.db
      .prepare(
        "SELECT run_id, revision, seq FROM closure_pi_gateway_checkpoints WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at_ms DESC LIMIT 1",
      )
      .get(input.parentSessionId) as { run_id: string; revision: number; seq: number } | undefined;
    const runId =
      entry.activeChains.get(input.parentSessionId)?.runId ??
      existing?.run_id ??
      input.snapshot.runId ??
      `chain-${randomUUID()}`;
    const nextRev = (existing?.revision ?? 0) + 1;
    const nextSeq = (existing?.seq ?? 0) + 1;
    entry.handle.db
      .prepare(
        `INSERT INTO closure_pi_gateway_checkpoints (run_id, parent_session_id, status, revision, seq, snapshot_json, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET status=excluded.status, revision=closure_pi_gateway_checkpoints.revision+1, seq=closure_pi_gateway_checkpoints.seq+1, snapshot_json=excluded.snapshot_json, updated_at_ms=excluded.updated_at_ms`,
      )
      .run(
        runId,
        input.parentSessionId,
        input.status,
        nextRev,
        nextSeq,
        JSON.stringify(input.snapshot),
        now,
        now,
      );
    if (!entry.activeChains.has(input.parentSessionId))
      entry.activeChains.set(input.parentSessionId, { runId, nodeAttempts: new Map() });
    if (input.childSessionId) {
      state.childScopes.set(input.childSessionId, {
        canonicalRoot: entry.handle.canonicalProjectRoot,
        parentSessionId: input.parentSessionId,
      });
      state.sessionScopes.set(input.childSessionId, entry.handle.canonicalProjectRoot);
    }
    state.sessionScopes.set(input.parentSessionId, entry.handle.canonicalProjectRoot);
  },
  async loadChainSnapshotForResume(input) {
    if (!state || state.closed) return null;
    const entry = openGatewayEntry(input.projectPath, true);
    if (!entry || entry === 'missing-store') return null;
    const row = entry.handle.db
      .prepare(
        "SELECT run_id, snapshot_json FROM closure_pi_gateway_checkpoints WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at_ms DESC LIMIT 1",
      )
      .get(input.parentSessionId) as { run_id: string; snapshot_json: string } | undefined;
    if (!row) return null;
    try {
      const snap = JSON.parse(row.snapshot_json) as RunSnapshot;
      if (
        !Array.isArray(snap?.completedNodes) ||
        typeof snap?.artifacts !== 'object' ||
        snap.artifacts === null
      )
        return null;
      entry.activeChains.set(input.parentSessionId, { runId: row.run_id, nodeAttempts: new Map() });
      return snap;
    } catch {
      return null;
    }
  },
  async sealChainRun(input) {
    const entry = findEntryByRoot(input.projectPath);
    if (!entry) return;
    entry.handle.db
      .prepare(
        "UPDATE closure_pi_gateway_checkpoints SET status=?, updated_at_ms=? WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled')",
      )
      .run(input.status, entry.handle.clock.now(), input.parentSessionId);
    entry.activeChains.delete(input.parentSessionId);
    if (state)
      for (const [k, s] of state.childScopes)
        if (
          s.parentSessionId === input.parentSessionId &&
          projectWriteKey(s.canonicalRoot) === projectWriteKey(entry.handle.canonicalProjectRoot)
        )
          state.childScopes.delete(k);
  },
  async cancelChainRun(input) {
    const entry = findEntryByRoot(input.projectPath);
    if (!entry) return;
    entry.handle.db
      .prepare(
        "UPDATE closure_pi_gateway_checkpoints SET status='cancelled', cancel_generation=cancel_generation+1, updated_at_ms=? WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled')",
      )
      .run(entry.handle.clock.now(), input.parentSessionId);
    appendGatewayEvent(
      entry.handle.db,
      entry.activeChains.get(input.parentSessionId)?.runId ?? null,
      'chain-cancelled',
      { parentSessionId: input.parentSessionId, reason: input.reason },
    );
  },
  async bindChainEffectScope(input) {
    if (!state || state.closed) return;
    const entry = openGatewayEntry(input.projectPath, false);
    if (!entry || entry === 'missing-store') return;
    if (input.mode === 'fresh') {
      entry.handle.db
        .prepare(
          "UPDATE closure_pi_gateway_checkpoints SET status='cancelled', updated_at_ms=? WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled')",
        )
        .run(entry.handle.clock.now(), input.parentSessionId);
      entry.activeChains.set(input.parentSessionId, {
        runId: `chain-${randomUUID()}`,
        nodeAttempts: new Map(),
      });
    } else if (!entry.activeChains.has(input.parentSessionId)) {
      const open = entry.handle.db
        .prepare(
          "SELECT run_id FROM closure_pi_gateway_checkpoints WHERE parent_session_id=? AND status NOT IN ('completed','failed','cancelled') ORDER BY updated_at_ms DESC LIMIT 1",
        )
        .get(input.parentSessionId) as { run_id: string } | undefined;
      entry.activeChains.set(input.parentSessionId, {
        runId: open?.run_id ?? `chain-${randomUUID()}`,
        nodeAttempts: new Map(),
      });
    }
    state.childScopes.set(input.childSessionId, {
      canonicalRoot: entry.handle.canonicalProjectRoot,
      parentSessionId: input.parentSessionId,
    });
    state.sessionScopes.set(input.childSessionId, entry.handle.canonicalProjectRoot);
    state.sessionScopes.set(input.parentSessionId, entry.handle.canonicalProjectRoot);
  },
  unbindChainEffectScope(input) {
    state?.childScopes.delete(input.childSessionId);
  },
  resolveSessionProjectScope(sessionId: string): string | undefined {
    if (!state) return undefined;
    const cached = state.sessionScopes.get(sessionId);
    if (cached !== undefined) return cached;
    for (const entry of state.projects.values()) {
      if (!entry.handle.db.open) continue;
      if (
        entry.handle.db
          .prepare('SELECT 1 FROM closure_pi_gateway_invocations WHERE session_id=? LIMIT 1')
          .get(sessionId) ||
        entry.handle.db
          .prepare('SELECT 1 FROM closure_pi_gateway_checkpoints WHERE parent_session_id=? LIMIT 1')
          .get(sessionId)
      ) {
        return entry.handle.canonicalProjectRoot;
      }
    }
    return undefined;
  },
  async sealDialogueRun(_input) {
    /* single-track PiDurable owns conversation turns; no legacy dialogue envelope needed */
  },
};

export const durableTranscriptOutboxSource: TranscriptOutboxSource = {
  async listPending(scope): Promise<TranscriptOutboxEntry[]> {
    const entry = findEntryByRoot(scope.projectPath);
    if (!entry) return [];
    const res = listPendingGatewayOutbox(entry.handle, scope.sessionId);
    if (!res.ok)
      throw new Error(`transcript outbox listing failed: ${res.reason}: ${res.detail ?? ''}`);
    return res.value.map((r) => ({
      projectPath: entry.handle.canonicalProjectRoot,
      sessionId: r.sessionId,
      outboxId: r.outboxId,
      messageId: r.messageId,
      sequence: r.sequence,
      message: r.payload as unknown as TranscriptOutboxEntry['message'],
    }));
  },
  async acknowledge(ack) {
    if (!state) return;
    const now = Date.now();
    const first = findEntryByRoot(ack.projectPath);
    const list = first
      ? [first, ...[...state.projects.values()].filter((e) => e !== first)]
      : [...state.projects.values()];
    for (const entry of list) {
      if (!entry.handle.db.open) continue;
      const info = entry.handle.db
        .prepare(
          "UPDATE closure_pi_gateway_outbox SET state='delivered', delivered_at_ms=? WHERE outbox_id=? AND state='pending'",
        )
        .run(now, ack.outboxId);
      if (info.changes > 0) return;
    }
  },
};

export function closeDurableStoreForProject(projectPath: string): number {
  if (!state) return 0;
  let closedCount = 0;
  for (const [entryKey, entry] of [...state.projects.entries()]) {
    if (
      matchesProjectRoot(entryKey, projectPath) ||
      matchesProjectRoot(entry.handle.canonicalProjectRoot, projectPath)
    ) {
      try {
        entry.handle.close();
      } catch (err) {
        log().warn(
          { component: 'durable-gateway', projectPath, err },
          'closeDurableStoreForProject close failed',
        );
      }
      state.projects.delete(entryKey);
      evictProjectScopes(state, entry.handle.canonicalProjectRoot);
      closedCount++;
    }
  }
  evictProjectScopes(state, projectPath);
  return closedCount;
}

export function sealLegacyDurableForRestore(owner: NativeRestoreWriteOwner): void {
  const captured = state,
    key = projectWriteKey(owner.projectPath);
  const owned = captured
    ? [...captured.projects.entries()].filter(
        ([, e]) => projectWriteKey(e.handle.canonicalProjectRoot) === key,
      )
    : [];
  let closed = false;
  const assertSealed = () => {
    if (state !== captured || projectWriteKey(owner.projectPath) !== key)
      throw new Error('restore-legacy-owner-changed');
    if (!closed && owned.some(([k, e]) => captured?.projects.get(k) !== e))
      throw new Error('restore-legacy-handle-changed');
  };
  const assertQuiescent = (db: Database.Database) => {
    const hasClaims = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_gateway_claims'",
        )
        .get(),
    );
    if (
      hasClaims &&
      db
        .prepare(
          "SELECT 1 FROM closure_pi_gateway_claims WHERE state IN ('held','blocked-unknown') LIMIT 1",
        )
        .get()
    ) {
      throw new Error('legacy-unsettled-resource-claim');
    }
    const hasInv = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_gateway_invocations'",
        )
        .get(),
    );
    if (
      hasInv &&
      db
        .prepare(
          "SELECT 1 FROM closure_pi_gateway_invocations WHERE state IN ('open','unknown') LIMIT 1",
        )
        .get()
    ) {
      throw new Error('legacy-unsettled-invocation');
    }
  };
  owner.attach('legacy-durable', {
    assertSealed,
    async drain() {
      assertSealed();
    },
    async finishDrain() {
      assertSealed();
      for (const [, entry] of owned) if (entry.handle.db.open) assertQuiescent(entry.handle.db);
      if (owned.length === 0) {
        const dbFile = path.join(
          owner.projectPath,
          WORKSPACE_DIRECTORY_NAME,
          'runtime',
          'pi-durable.sqlite',
        );
        if (existsSync(dbFile)) {
          const ro = openManagedSqliteDatabase(dbFile, { readonly: true });
          try {
            assertQuiescent(ro);
          } finally {
            ro.close();
          }
        }
      }
      for (const [k, entry] of owned) {
        entry.handle.close();
        if (captured?.projects.get(k) === entry) captured.projects.delete(k);
      }
      if (captured) evictProjectScopes(captured, owner.projectPath);
      closed = true;
    },
    release() {
      assertSealed();
    },
  });
}

export function closeAllDurableStores(): void {
  if (!state) return;
  state.admissionStopped = true;
  if (state.closed) return;
  state.closed = true;
  for (const entry of state.projects.values()) {
    try {
      entry.handle.close();
    } catch {
      /* best-effort */
    }
  }
  state.projects.clear();
  state.childScopes.clear();
  state.sessionScopes.clear();
}
