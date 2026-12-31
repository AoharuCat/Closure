import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { GatewayInvocationView } from '@closure/desktop-agent';
import type { Json, OutboxRecord, StoreResult } from '@closure/shared-contracts';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import {
  defaultDurableStoreClock,
  storeFail,
  storeOk,
  type DurableRunStoreHandle,
} from '@closure/shell-core/core/storeRuntimeCore';
import { applyClosurePiHostSchema } from './hostSchema';
import { deriveTargetResources as deriveTargetResourcesBase } from './gatewayResourceTargets';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export function deriveTargetResources(
  projectId: string,
  canonicalRoot: string,
  params: unknown,
  toolId?: string,
): string[] {
  return deriveTargetResourcesBase(projectId, canonicalRoot, params, toolId, projectWriteKey);
}

export type PiDurableGatewayHandle = DurableRunStoreHandle;

export interface StaleBlockedClaimReconcileRecord {
  readonly resourceId: string;
  readonly holderEffectId: string | null;
  readonly runId: string | null;
  readonly previousOwnerInstanceId: string | null;
  readonly reason:
    | 'orphaned-claim-without-intent'
    | 'undispatched-prepared-intent'
    | 'deterministic-pre-dispatch-no-effect'
    | 'historical-conditional-readonly-no-effect'
    | 'cold-start-dead-previous-owner';
  readonly effectDetail: string | null;
}

export interface RetainedExternalBlockedClaimRecord {
  readonly resourceId: string;
  readonly holderEffectId: string;
  readonly runId: string | null;
  readonly previousOwnerInstanceId: string;
  readonly toolId: string;
  readonly replay: string;
  readonly reason: 'non-idempotent-external-or-billing-requires-explicit-resolution';
}

const DETERMINISTIC_PRE_DISPATCH_NO_EFFECT_PREFIXES: readonly string[] = [
  'workbench-source-effect-adapter-unavailable',
  'workbench-effect-target-required',
  'workbench-effect-target-unregistered',
  'workbench-effect-native-operation-required',
  'workbench-effect-manual-original-required',
  'workbench-summary-current-chain-required',
  'workbench-summary-original-required',
  'workbench-summary-body-receipt-required',
  'workbench-setting-qualified-project-required',
  'workbench-world-qualified-episode-required',
  'workbench-ledger-current-operation-required',
  'workbench-ledger-current-node-changed',
  'workbench-ledger-native-occurrence-required',
  'workbench-ledger-original-required',
  'workbench-ledger-transported-original-mismatch',
  'workbench-ledger-original-changed',
  'deep-inquiry-tools-forbidden-in-chapter-chain',
  'atlas-operation-root-gate-required',
  'showcase-sandbox-readonly',
  'effect-intent-record-failed:',
  'cannot-confirm-undispatched-effect',
];
const ANCHORED_ADAPTER_UNAVAILABLE_PATTERN = /^(?:[a-z0-9_-]+-)?adapter-unavailable(?::|$)/i;
const STRUCTURED_CONTENT_FAILURE_PREFIX = /^structured-content-reports-failure:/i;
const NON_IDEMPOTENT_EXTERNAL_OR_BILLING_TOOL_RE =
  /^(?:generate_image|visual_|image_|cover_|billing_|external_)/i;

/** Strict anchored pre-dispatch failure check (rejects free-text structured-content-reports-failure:*). */
export function isDeterministicPreDispatchNoEffectFailure(detail: string | undefined): boolean {
  if (typeof detail !== 'string') return false;
  const trimmed = detail.trim();
  if (!trimmed || STRUCTURED_CONTENT_FAILURE_PREFIX.test(trimmed)) return false;
  const normalized = trimmed.replace(/^(?:[A-Za-z][A-Za-z0-9_]*)?Error:\s*/, '');
  if (STRUCTURED_CONTENT_FAILURE_PREFIX.test(normalized)) return false;
  if (ANCHORED_ADAPTER_UNAVAILABLE_PATTERN.test(normalized)) return true;
  return DETERMINISTIC_PRE_DISPATCH_NO_EFFECT_PREFIXES.some((p) =>
    p.endsWith(':') ? normalized.startsWith(p) : normalized === p || normalized.startsWith(`${p}:`),
  );
}

const UNPROVEN_BUILTIN_NO_EVIDENCE_PREFIX = 'unproven-builtin-effect:no-application-evidence:';
const LIST_PRESETS_FOUND_RE = /^已找到 \d+ 套全局写作预设：/;

/**
 * Matches only historical `unproven-builtin-effect:no-application-evidence:<output>` rows whose
 * persisted output proves a side-effect-free read-only submode ran (never broad tool-ID matching).
 */
export function isProvablySideEffectFreeHistoricalFalsePositive(
  toolId: string,
  detail: string | null | undefined,
): boolean {
  if (typeof detail !== 'string') return false;
  const trimmed = detail.trim();
  if (!trimmed.startsWith(UNPROVEN_BUILTIN_NO_EVIDENCE_PREFIX)) return false;
  const payload = trimmed.slice(UNPROVEN_BUILTIN_NO_EVIDENCE_PREFIX.length).trim();
  if (!payload) return false;
  if (toolId === 'configure_writing_style_and_rules') {
    return (
      payload.startsWith('当前全局预设库（~/.closure/writing-presets/）尚无已保存预设。') ||
      LIST_PRESETS_FOUND_RE.test(payload)
    );
  }
  if (toolId === 'world_table_mutate') return payload.startsWith('[Dry-Run 模拟结果 — 未落盘]');
  if (toolId === 'run_audit_rescue') {
    return (
      payload.includes('仅生成候选预览（原章节文件未改动）') &&
      payload.includes('只读扫描预览未落盘快照')
    );
  }
  if (toolId === 'safe_entity_rename') {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const rec = parsed as Record<string, unknown>;
      return (
        typeof rec.baselineHash === 'string' &&
        typeof rec.chapterReplacementCount === 'number' &&
        !('changedFiles' in rec) &&
        !('snapshotId' in rec) &&
        !('undoPatch' in rec)
      );
    } catch {
      return false;
    }
  }
  return false;
}

function isNonIdempotentExternalOrBillingIntent(row: {
  tool_id: string;
  effects_json: string;
  replay: string;
}): boolean {
  if (row.replay === 'safe-read' || row.replay === 'idempotent-with-receipt') return false;
  try {
    const parsed: unknown = JSON.parse(row.effects_json);
    if (!Array.isArray(parsed)) return true;
    if (parsed.includes('external-mutation')) return true;
  } catch {
    return true;
  }
  return NON_IDEMPOTENT_EXTERNAL_OR_BILLING_TOOL_RE.test(row.tool_id);
}

export function appendGatewayEvent(
  db: Database.Database,
  runId: string | null,
  kind: string,
  detail?: Json,
): void {
  db.prepare(
    'INSERT INTO closure_pi_gateway_events (run_id, kind, detail_json, created_at_ms) VALUES (?, ?, ?, ?)',
  ).run(runId, kind, detail === undefined ? null : JSON.stringify(detail), Date.now());
}

export function reconcileStaleBlockedUnknownClaims(
  handle: PiDurableGatewayHandle,
  input: { currentOwnerInstanceId: string; includeDeadPreviousProcessOwners?: boolean },
): StoreResult<{
  readonly released: readonly StaleBlockedClaimReconcileRecord[];
  readonly retainedExternal: readonly RetainedExternalBlockedClaimRecord[];
}> {
  if (!handle.db.open) return storeFail('unavailable', 'handle-closed');
  const now = handle.clock.now();
  return storeOk(
    handle.db
      .transaction(() => {
        const blocked = handle.db
          .prepare(
            "SELECT * FROM closure_pi_gateway_claims WHERE state = 'blocked-unknown' ORDER BY resource_id",
          )
          .all() as Array<Record<string, unknown>>;
        const released: StaleBlockedClaimReconcileRecord[] = [];
        const retainedExternal: RetainedExternalBlockedClaimRecord[] = [];
        for (const claim of blocked) {
          const resourceId = String(claim.resource_id);
          const holderId =
            typeof claim.holder_invocation_id === 'string' ? claim.holder_invocation_id : null;
          const inv = holderId
            ? (handle.db
                .prepare('SELECT * FROM closure_pi_gateway_invocations WHERE invocation_id = ?')
                .get(holderId) as Record<string, unknown> | undefined)
            : undefined;
          const detail =
            typeof inv?.outcome_detail === 'string'
              ? inv.outcome_detail
              : typeof claim.detail === 'string'
                ? claim.detail
                : null;
          const prevOwner =
            typeof inv?.owner_instance_id === 'string'
              ? inv.owner_instance_id
              : String(claim.owner_instance_id);
          const runId = typeof inv?.run_id === 'string' ? inv.run_id : null;
          let reason: StaleBlockedClaimReconcileRecord['reason'] | null = null;
          let convergeEffectState: 'failed-no-effect' | 'abandoned' | null = null;
          if (!holderId || !inv) {
            reason = 'orphaned-claim-without-intent';
          } else if (String(inv.effect_state) === 'prepared') {
            reason = 'undispatched-prepared-intent';
            convergeEffectState = 'failed-no-effect';
          } else if (isDeterministicPreDispatchNoEffectFailure(detail ?? undefined)) {
            reason = 'deterministic-pre-dispatch-no-effect';
            convergeEffectState = 'failed-no-effect';
          } else if (
            input.includeDeadPreviousProcessOwners === true &&
            prevOwner !== input.currentOwnerInstanceId
          ) {
            const meta = {
              tool_id: String(inv.tool_id),
              effects_json: String(inv.effects_json),
              replay: String(inv.replay),
            };
            if (isNonIdempotentExternalOrBillingIntent(meta)) {
              const retained: RetainedExternalBlockedClaimRecord = {
                resourceId,
                holderEffectId: holderId,
                runId,
                previousOwnerInstanceId: prevOwner,
                toolId: meta.tool_id,
                replay: meta.replay,
                reason: 'non-idempotent-external-or-billing-requires-explicit-resolution',
              };
              retainedExternal.push(retained);
              appendGatewayEvent(handle.db, runId, 'cold-start-external-blocked-unknown-retained', {
                ...retained,
                currentOwnerInstanceId: input.currentOwnerInstanceId,
              });
              continue;
            }
            if (isProvablySideEffectFreeHistoricalFalsePositive(meta.tool_id, detail)) {
              reason = 'historical-conditional-readonly-no-effect';
              convergeEffectState = 'failed-no-effect';
            } else {
              reason = 'cold-start-dead-previous-owner';
              convergeEffectState = 'abandoned';
            }
          }
          if (!reason) continue;
          const releaseEvidenceRef = `cold-start-reconcile:${reason}`;
          handle.db
            .prepare(
              "UPDATE closure_pi_gateway_claims SET state='released', release_evidence_ref=?, release_actor='durable-startup-recovery', updated_at_ms=? WHERE resource_id=? AND state='blocked-unknown'",
            )
            .run(releaseEvidenceRef, now, resourceId);
          if (convergeEffectState && holderId) {
            handle.db
              .prepare(
                "UPDATE closure_pi_gateway_invocations SET state='failed', effect_state=?, outcome_ok=0, updated_at_ms=? WHERE invocation_id=? AND state IN ('open','unknown')",
              )
              .run(convergeEffectState, now, holderId);
          }
          appendGatewayEvent(handle.db, runId, 'stale-blocked-unknown-reconciled', {
            resourceId,
            holderEffectId: holderId,
            previousOwnerInstanceId: prevOwner,
            currentOwnerInstanceId: input.currentOwnerInstanceId,
            reason,
            releaseEvidenceRef,
            effectDetail: detail,
            convergedEffectState: convergeEffectState,
            convergedToFailedNoEffect: convergeEffectState === 'failed-no-effect',
          });
          released.push({
            resourceId,
            holderEffectId: holderId,
            runId,
            previousOwnerInstanceId: prevOwner,
            reason,
            effectDetail: detail,
          });
        }
        // Also heal orphaned unsettled invocations whose claims were already released earlier
        // (e.g. legacy cold-start recovery prior to invocation convergence) so restore sealing unblocks.
        const unsettledOrphans = handle.db
          .prepare(
            `SELECT inv.* FROM closure_pi_gateway_invocations inv
             WHERE inv.state IN ('open','unknown')
               AND NOT EXISTS (
                 SELECT 1 FROM closure_pi_gateway_claims c
                 WHERE c.holder_invocation_id = inv.invocation_id AND c.state IN ('held','blocked-unknown')
               )`,
          )
          .all() as Array<Record<string, unknown>>;
        for (const inv of unsettledOrphans) {
          const invId = String(inv.invocation_id);
          const toolId = String(inv.tool_id);
          const detail = typeof inv.outcome_detail === 'string' ? inv.outcome_detail : null;
          const prevOwner = String(inv.owner_instance_id);
          const runId = typeof inv.run_id === 'string' ? inv.run_id : null;
          let targetEffectState: 'failed-no-effect' | 'abandoned' | null = null;
          let reason: string | null = null;
          if (isDeterministicPreDispatchNoEffectFailure(detail ?? undefined)) {
            targetEffectState = 'failed-no-effect';
            reason = 'deterministic-pre-dispatch-no-effect';
          } else if (
            input.includeDeadPreviousProcessOwners === true &&
            prevOwner !== input.currentOwnerInstanceId
          ) {
            const meta = {
              tool_id: toolId,
              effects_json: String(inv.effects_json),
              replay: String(inv.replay),
            };
            if (!isNonIdempotentExternalOrBillingIntent(meta)) {
              if (isProvablySideEffectFreeHistoricalFalsePositive(toolId, detail)) {
                targetEffectState = 'failed-no-effect';
                reason = 'historical-conditional-readonly-no-effect';
              } else {
                targetEffectState = 'abandoned';
                reason = 'cold-start-dead-previous-owner';
              }
            }
          }
          if (!targetEffectState || !reason) continue;
          const releaseEvidenceRef = `cold-start-reconcile:${reason}`;
          handle.db
            .prepare(
              "UPDATE closure_pi_gateway_invocations SET state='failed', effect_state=?, outcome_ok=0, updated_at_ms=? WHERE invocation_id=? AND state IN ('open','unknown')",
            )
            .run(targetEffectState, now, invId);
          appendGatewayEvent(handle.db, runId, 'stale-unknown-invocation-converged', {
            invocationId: invId,
            toolId,
            previousOwnerInstanceId: prevOwner,
            currentOwnerInstanceId: input.currentOwnerInstanceId,
            reason,
            releaseEvidenceRef,
            convergedEffectState: targetEffectState,
          });
        }
        return { released, retainedExternal };
      })
      .immediate(),
  );
}

export function releaseGatewayResourceClaim(
  handle: PiDurableGatewayHandle,
  input: { resourceId: string; evidenceRef: string; actorSessionId: string },
): StoreResult<{ resourceId: string; holderInvocationId?: string | null }> {
  const now = handle.clock.now();
  return handle.db
    .transaction((): StoreResult<{ resourceId: string; holderInvocationId?: string | null }> => {
      const cur = handle.db
        .prepare(
          'SELECT state, holder_invocation_id FROM closure_pi_gateway_claims WHERE resource_id = ?',
        )
        .get(input.resourceId) as
        | { state: string; holder_invocation_id: string | null }
        | undefined;
      if (!cur) return storeFail('not-found', `claim-not-found:${input.resourceId}`);
      handle.db
        .prepare(
          "UPDATE closure_pi_gateway_claims SET state='released', release_evidence_ref=?, release_actor=?, updated_at_ms=? WHERE resource_id=?",
        )
        .run(input.evidenceRef, input.actorSessionId, now, input.resourceId);
      const holderId = cur.holder_invocation_id;
      let runId: string | null = null;
      if (holderId) {
        const remaining = handle.db
          .prepare(
            "SELECT 1 FROM closure_pi_gateway_claims WHERE holder_invocation_id=? AND state IN ('held','blocked-unknown') LIMIT 1",
          )
          .get(holderId);
        if (!remaining) {
          const invRow = handle.db
            .prepare('SELECT run_id FROM closure_pi_gateway_invocations WHERE invocation_id=?')
            .get(holderId) as { run_id: string | null } | undefined;
          runId = invRow?.run_id ?? null;
          handle.db
            .prepare(
              "UPDATE closure_pi_gateway_invocations SET state='failed', effect_state='abandoned', outcome_ok=0, updated_at_ms=? WHERE invocation_id=? AND state IN ('open','unknown')",
            )
            .run(now, holderId);
        }
      }
      appendGatewayEvent(handle.db, runId, 'gateway-claim-released', {
        resourceId: input.resourceId,
        holderInvocationId: holderId,
        releaseEvidenceRef: input.evidenceRef,
        releaseActor: input.actorSessionId,
      });
      return storeOk({ resourceId: input.resourceId, holderInvocationId: holderId });
    })
    .immediate();
}

export function recordGatewayExternalConfirmationDecision(
  handle: PiDurableGatewayHandle,
  input: {
    occurrenceKey: string;
    toolId: string;
    argsHash: string;
    manifestRevision?: string;
    sessionId: string;
    decision: 'approved' | 'denied';
    approvalRef?: string;
    actor?: string;
  },
): string {
  const decisionId = `dec-${randomUUID()}`;
  handle.db
    .prepare(
      `INSERT INTO closure_pi_gateway_decisions (decision_id, occurrence_key, tool_id, args_hash, manifest_revision, session_id, project_root, decision, approval_ref, actor, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      decisionId,
      input.occurrenceKey,
      input.toolId,
      input.argsHash,
      input.manifestRevision ?? null,
      input.sessionId,
      handle.canonicalProjectRoot,
      input.decision,
      input.approvalRef ?? decisionId,
      input.actor ?? 'author',
      handle.clock.now(),
    );
  return decisionId;
}

export function listPendingGatewayOutbox(
  handle: PiDurableGatewayHandle,
  sessionId?: string,
): StoreResult<readonly OutboxRecord[]> {
  if (!handle.db.open) return storeFail('unavailable', 'handle-closed');
  const rows = (
    sessionId === undefined
      ? handle.db
          .prepare(
            "SELECT * FROM closure_pi_gateway_outbox WHERE state='pending' ORDER BY session_id, sequence",
          )
          .all()
      : handle.db
          .prepare(
            "SELECT * FROM closure_pi_gateway_outbox WHERE state='pending' AND session_id=? ORDER BY sequence",
          )
          .all(sessionId)
  ) as Array<Record<string, unknown>>;
  return storeOk(
    rows.map((r) => ({
      outboxId: String(r.outbox_id),
      sessionId: String(r.session_id),
      messageId: String(r.message_id),
      sequence: Number(r.sequence),
      payload: JSON.parse(String(r.payload_json)) as Json,
      state: String(r.state) as OutboxRecord['state'],
      createdAt: Number(r.created_at_ms),
      ...(typeof r.delivered_at_ms === 'number' ? { deliveredAt: r.delivered_at_ms } : {}),
    })),
  );
}

export function bootstrapGatewayHostSchema(db: Database.Database): void {
  db.transaction(() => {
    const tx: Pick<BetterSqliteTransactionContext, 'execSync' | 'runSync' | 'getSync' | 'allSync'> =
      {
        execSync: (sql) => void db.exec(sql),
        runSync: (sql, ...p) => {
          const info = db.prepare(sql).run(...p);
          return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
        },
        getSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).get(...p) as T | undefined,
        allSync: <T extends object>(sql: string, ...p: unknown[]) =>
          db.prepare(sql).all(...p) as T[],
      };
    applyClosurePiHostSchema(tx as BetterSqliteTransactionContext, defaultDurableStoreClock.now());
  }).immediate();
}

export function rowToInvocationView(row: Record<string, unknown>): GatewayInvocationView {
  return {
    invocationId: String(row.invocation_id),
    occurrenceKey: String(row.occurrence_key),
    toolId: String(row.tool_id),
    origin: String(row.origin) as GatewayInvocationView['origin'],
    sessionId: String(row.session_id),
    state: String(row.state),
    argsHash: String(row.args_hash),
    ...(typeof row.tool_revision === 'string' ? { toolRevision: row.tool_revision } : {}),
    ...(typeof row.outcome_detail === 'string' ? { outcomeDetail: row.outcome_detail } : {}),
    ...(typeof row.created_at_ms === 'number' ? { createdAt: row.created_at_ms } : {}),
    ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
  };
}
