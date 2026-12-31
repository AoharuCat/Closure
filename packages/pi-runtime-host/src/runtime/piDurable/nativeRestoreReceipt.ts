import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { openClosurePiStorage } from './storage';
import {
  checkRestoreLatchCleanCache,
  clearRestoreLatchEntryForFile,
  invalidateNativeDurableCachesForProject,
  storeRestoreLatchCleanCache,
} from './nativeReadonlyCacheState';
import { tryProbeInActiveNativeReadonlyScope } from './nativeReadonlySnapshot';
export {
  getNativeRestoreLatchCacheStats,
  invalidateNativeRestoreLatchCache,
  resetNativeRestoreLatchCacheStats,
} from './nativeReadonlyCacheState';
import type {
  GitRestoreInput,
  GitRestoreNativeLocator,
  GitRestoreResult,
} from '@closure/shared-contracts';
import {
  gitRestoreInputSchema,
  gitRestoreResultSchema,
  gitRestoreNativeLocatorSchema,
} from '@closure/shared-contracts';
import type { NativeRestoreWriteOwner } from './nativeRestoreAuthorWrite';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';

export interface NativeRestoreCheckpoint {
  version: 1;
  kind: 'git-restore';
  request: GitRestoreInput;
  locator: GitRestoreNativeLocator;
  latchReason: string;
  terminal: boolean;
  result: GitRestoreResult;
  phases: Array<{
    phase: GitRestoreResult['phase'];
    effect: GitRestoreResult['effect'];
    state: GitRestoreResult['state'];
    recordedAtMs: number;
  }>;
}
const fileOf = (projectPath: string) =>
  path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
function parse(raw: string): NativeRestoreCheckpoint {
  const value = JSON.parse(raw) as NativeRestoreCheckpoint;
  if (
    value.version !== 1 ||
    value.kind !== 'git-restore' ||
    typeof value.terminal !== 'boolean' ||
    typeof value.latchReason !== 'string' ||
    !gitRestoreInputSchema.safeParse(value.request).success ||
    !gitRestoreResultSchema.safeParse(value.result).success ||
    !gitRestoreNativeLocatorSchema.safeParse(value.locator).success ||
    !Array.isArray(value.phases) ||
    value.phases.length > 32 ||
    value.locator?.projectPath !== value.request.projectPath ||
    value.result.actionId !== value.request.actionId
  )
    throw new Error('native-restore-checkpoint-corrupt');
  return value;
}
type ReadOne = (sql: string, ...params: (string | number)[]) => unknown;
/** Checkpoint prose cannot substitute for its actual committed native write/binding. */
function qualifyOriginal(
  read: ReadOne,
  locator: GitRestoreNativeLocator,
  request: GitRestoreInput,
): void {
  const row = read(
    'SELECT binding_json,payload_hash FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    locator.conversationId,
    locator.requestId,
  ) as { binding_json: string; payload_hash: string } | undefined;
  const submissionRow = read(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(locator.conversationId),
    locator.requestId,
  ) as { record: string } | undefined;
  const entryRow = read('SELECT record FROM entries WHERE id=?', Number(locator.entryId)) as
    | { record: string }
    | undefined;
  if (!row || !submissionRow || !entryRow) throw new Error('native-restore-original-missing');
  const binding = JSON.parse(row.binding_json),
    submission = JSON.parse(submissionRow.record),
    entry = JSON.parse(entryRow.record),
    packet = entry?.data?.packet;
  const payload = nativeSourceHash({
    type: 'write',
    requestId: locator.requestId,
    entry: { kind: 'closure.git-restore-action', data: entry?.data },
  });
  if (
    nativeSourceHash(binding) !== locator.bindingSha256 ||
    binding.payloadHash !== payload ||
    row.payload_hash !== payload ||
    binding.conversationId !== locator.conversationId ||
    binding.requestId !== locator.requestId ||
    binding.runBudget !== undefined ||
    binding.authority?.projectPath !== request.projectPath ||
    binding.authority.role !== 'git-restore' ||
    nativeSourceHash(binding.authority.permissions) !== nativeSourceHash(['readonly']) ||
    binding.authority.revisions?.['closure.git-restore-action'] !== nativeSourceHash(entry?.data) ||
    submission.type !== 'write' ||
    submission.status !== 'done' ||
    submission.requestId !== locator.requestId ||
    String(submission.conversationId) !== locator.conversationId ||
    String(submission.entry) !== locator.entryId ||
    String(entry.id) !== locator.entryId ||
    String(entry.conversationId) !== locator.conversationId ||
    entry.kind !== 'closure.git-restore-action' ||
    packet?.purpose !== 'git-restore' ||
    packet.budget !== null ||
    packet.projectPath !== request.projectPath ||
    packet.actionId !== request.actionId ||
    packet.targetOid !== request.targetOid
  )
    throw new Error('native-restore-original-conflict');
}
/** Pure cold inspection. Never opens Harness, takes an owner or replays work. */
export function readNativeRestoreCheckpoint(
  projectPath: string,
  actionId?: string,
): NativeRestoreCheckpoint | undefined {
  const file = fileOf(projectPath);
  if (!existsSync(file)) return undefined;
  const db = openManagedSqliteDatabase(file, { readonly: true });
  try {
    return readNativeRestoreCheckpointInDb(db, projectPath, actionId);
  } finally {
    db.close();
  }
}
function uncheckpointedOriginalsSql(actionId?: string): string {
  return `SELECT e.record entry_record,b.conversation_id,b.request_id,b.binding_json
      FROM entries e JOIN submissions s ON json_extract(s.record,'$.entry')=e.id AND s.conversation_id=e.conversation_id
      JOIN closure_pi_bindings b ON b.conversation_id=CAST(e.conversation_id AS TEXT) AND s.request_id=b.request_id
      WHERE json_extract(e.record,'$.kind')='closure.git-restore-action'
        AND json_extract(e.record,'$.data.packet.projectPath')=?
        ${actionId ? "AND json_extract(e.record,'$.data.packet.actionId')=?" : ''}
        AND NOT EXISTS(SELECT 1 FROM closure_pi_workbench_checkpoints c WHERE c.conversation_id=b.conversation_id AND c.request_id=b.request_id AND json_extract(c.record_json,'$.kind')='git-restore')
      ORDER BY e.id DESC LIMIT 2`;
}
function readNativeRestoreCheckpointInDb(
  db: Database.Database,
  projectPath: string,
  actionId?: string,
): NativeRestoreCheckpoint | undefined {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_workbench_checkpoints'",
      )
      .get()
  )
    throw new Error('native-restore-store-incomplete');
  const selection = actionId
    ? "json_extract(record_json,'$.request.actionId')=?"
    : "json_extract(record_json,'$.terminal')=0";
  const rows = db
    .prepare(
      `SELECT record_json FROM closure_pi_workbench_checkpoints WHERE json_extract(record_json,'$.kind')='git-restore' AND ${selection} ORDER BY rowid DESC LIMIT 2`,
    )
    .all(...(actionId ? [actionId] : [])) as { record_json: string }[];
  if (rows.length > 1) throw new Error('native-restore-action-or-pending-ambiguous');
  for (const row of rows) {
    const record = parse(row.record_json);
    if (record.request.projectPath !== projectPath)
      throw new Error('native-restore-checkpoint-project-mismatch');
    qualifyOriginal(
      (sql, ...params) => db.prepare(sql).get(...params),
      record.locator,
      record.request,
    );
    return record;
  }
  // A lost acknowledgement may leave a genuine native original without a checkpoint.
  // It is a cold pending fact, never permission to create another original or replay checkout.
  const originals = db
    .prepare(uncheckpointedOriginalsSql(actionId))
    .all(projectPath, ...(actionId ? [actionId] : [])) as Array<{
    entry_record: string;
    conversation_id: string;
    request_id: string;
    binding_json: string;
  }>;
  if (originals.length > 1) throw new Error('native-restore-uncheckpointed-original-ambiguous');
  const original = originals[0];
  if (!original) return undefined;
  const entry = JSON.parse(original.entry_record),
    packet = entry?.data?.packet;
  const request = gitRestoreInputSchema.parse({
    projectPath: packet?.projectPath,
    targetOid: packet?.targetOid,
    actionId: packet?.actionId,
    ...(packet?.message !== null ? { message: packet?.message } : {}),
  });
  const locator: GitRestoreNativeLocator = {
    projectPath,
    conversationId: original.conversation_id,
    requestId: original.request_id,
    entryId: String(entry.id),
    bindingSha256: nativeSourceHash(JSON.parse(original.binding_json)),
  };
  qualifyOriginal((sql, ...params) => db.prepare(sql).get(...params), locator, request);
  const result = gitRestoreResultSchema.parse({
    version: 1,
    state: 'refused-before-checkout',
    phase: 'native-original',
    effect: 'none',
    projectPath,
    actionId: request.actionId,
    selectedOid: request.targetOid,
    work: packet.work,
    native: locator,
    invalidation: { state: 'not-started' },
    reconcile: { state: 'not-started' },
    error: {
      code: 'pending-restore',
      detail: 'Genuine native original exists without phase checkpoint; no checkout replay',
    },
  });
  return {
    version: 1,
    kind: 'git-restore',
    request,
    locator,
    latchReason: `git-restore:${createHash('sha256').update(request.actionId).digest('hex')}`,
    terminal: false,
    result,
    phases: [],
  };
}
function probeNoPendingNativeRestoreInDb(db: Database.Database, projectPath: string): void {
  const tables = db
    .prepare(`SELECT MAX(name='closure_pi_workbench_checkpoints') AS checkpoints,
      MAX(name='closure_pi_admission_latch') AS latch,
      MAX(name='entries') AS entries,
      MAX(name='submissions') AS submissions FROM sqlite_master
      WHERE type='table' AND name IN ('closure_pi_workbench_checkpoints','closure_pi_admission_latch','entries','submissions')`)
    .get() as {
    checkpoints: number | null;
    latch: number | null;
    entries: number | null;
    submissions: number | null;
  };
  if (!tables.checkpoints) throw new Error('native-restore-store-incomplete');
  const hasNativeConversationTables = Boolean(tables.entries && tables.submissions);
  const row = hasNativeConversationTables
    ? (db
        .prepare(`SELECT CASE WHEN EXISTS(
          SELECT 1 FROM closure_pi_workbench_checkpoints WHERE json_extract(record_json,'$.kind')='git-restore'
            AND json_extract(record_json,'$.terminal')=0) THEN 1 ELSE EXISTS(${uncheckpointedOriginalsSql()}) END AS pending,
          ${tables.latch ? 'l.latched,l.reason FROM (SELECT 1) LEFT JOIN closure_pi_admission_latch l ON l.singleton=1' : 'NULL AS latched,NULL AS reason'}`)
        .get(projectPath) as { pending: number; latched: number | null; reason: string | null })
    : (db
        .prepare(`SELECT EXISTS(
          SELECT 1 FROM closure_pi_workbench_checkpoints WHERE json_extract(record_json,'$.kind')='git-restore'
            AND json_extract(record_json,'$.terminal')=0) AS pending,
          ${tables.latch ? 'l.latched,l.reason FROM (SELECT 1) LEFT JOIN closure_pi_admission_latch l ON l.singleton=1' : 'NULL AS latched,NULL AS reason'}`)
        .get() as { pending: number; latched: number | null; reason: string | null });
  if (row.pending) {
    readNativeRestoreCheckpointInDb(db, projectPath);
    throw new Error('native-restore-pending');
  }
  if (row.latched === 1 && row.reason?.startsWith('git-restore:'))
    throw new Error('native-restore-pending');
}
export function assertNoPendingNativeRestore(projectPath: string): void {
  const file = fileOf(projectPath);
  if (!existsSync(file)) {
    clearRestoreLatchEntryForFile(file);
    return;
  }
  const cacheCheck = checkRestoreLatchCleanCache(projectPath, file);
  if (cacheCheck.hit) return;
  if (
    !tryProbeInActiveNativeReadonlyScope(projectPath, (db) => {
      probeNoPendingNativeRestoreInDb(db, projectPath);
    })
  ) {
    const db = openManagedSqliteDatabase(file, { readonly: true });
    try {
      probeNoPendingNativeRestoreInDb(db, projectPath);
    } finally {
      db.close();
    }
  }
  storeRestoreLatchCleanCache(projectPath, file, cacheCheck.preStat);
}
export function writeNativeRestoreCheckpointInTx(
  tx: BetterSqliteTransactionContext,
  owner: NativeRestoreWriteOwner,
  locator: GitRestoreNativeLocator,
  result: GitRestoreResult,
  terminal: boolean,
): void {
  owner.assertPhaseCurrent();
  if (
    locator.projectPath !== owner.projectPath ||
    result.projectPath !== owner.projectPath ||
    result.actionId !== owner.request.actionId
  )
    throw new Error('native-restore-checkpoint-owner-mismatch');
  qualifyOriginal((sql, ...params) => tx.getSync(sql, ...params), locator, owner.request);
  const binding = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    locator.conversationId,
    locator.requestId,
  );
  if (!binding || nativeSourceHash(JSON.parse(binding.binding_json)) !== locator.bindingSha256)
    throw new Error('native-restore-checkpoint-binding-missing');
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(locator.conversationId),
      locator.requestId,
    )?.record ?? 'null',
  );
  const entry = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', Number(locator.entryId))
      ?.record ?? 'null',
  );
  if (
    submission?.type !== 'write' ||
    submission.status !== 'done' ||
    String(submission.entry) !== locator.entryId ||
    entry?.kind !== 'closure.git-restore-action' ||
    entry.data?.packet?.purpose !== 'git-restore' ||
    entry.data.packet.actionId !== owner.request.actionId ||
    entry.data.packet.targetOid !== owner.request.targetOid
  )
    throw new Error('native-restore-checkpoint-original-mismatch');
  const latch = tx.getSync<{ latched: number; reason: string }>(
    'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
  );
  if (latch?.latched !== 1 || (!owner.finalizing && latch.reason !== owner.latchReason))
    throw new Error('native-restore-checkpoint-latch-changed');
  const previous = tx.getSync<{ record_json: string }>(
    'SELECT record_json FROM closure_pi_workbench_checkpoints WHERE conversation_id=? AND request_id=?',
    locator.conversationId,
    locator.requestId,
  );
  const phases: NativeRestoreCheckpoint['phases'] = previous
    ? parse(previous.record_json).phases
    : [];
  if (phases.length >= 32) throw new Error('native-restore-phase-limit');
  phases.push({
    phase: result.phase,
    effect: result.effect,
    state: result.state,
    recordedAtMs: Date.now(),
  });
  const record: NativeRestoreCheckpoint = {
    version: 1,
    kind: 'git-restore',
    request: { ...owner.request, projectPath: owner.projectPath },
    locator,
    latchReason: owner.latchReason,
    terminal,
    phases,
    result: gitRestoreResultSchema.parse(result),
  };
  tx.runSync(
    'INSERT INTO closure_pi_workbench_checkpoints(conversation_id,request_id,record_json) VALUES(?,?,?) ON CONFLICT(conversation_id,request_id) DO UPDATE SET record_json=excluded.record_json',
    locator.conversationId,
    locator.requestId,
    JSON.stringify(record),
  );
  invalidateNativeDurableCachesForProject(owner.projectPath);
}
export async function writeNativeRestoreCheckpoint(
  adapter: BetterSqliteAdapter,
  owner: NativeRestoreWriteOwner,
  locator: GitRestoreNativeLocator,
  result: GitRestoreResult,
  terminal = false,
): Promise<void> {
  invalidateNativeDurableCachesForProject(owner.projectPath);
  await adapter.transactionSyncQueued((tx) =>
    writeNativeRestoreCheckpointInTx(tx, owner, locator, result, terminal),
  );
  invalidateNativeDurableCachesForProject(owner.projectPath);
}

/** Phase facts use the existing checkpoint row with the same verified native original. */
export async function persistNativeRestorePhase(
  owner: NativeRestoreWriteOwner,
  locator: GitRestoreNativeLocator,
  result: GitRestoreResult,
  terminal = false,
): Promise<void> {
  invalidateNativeDurableCachesForProject(owner.projectPath);
  const storage = await openClosurePiStorage({
    dbPath: fileOf(owner.projectPath),
    openMode: 'existing-only',
    ownerId: `desktop-main:${owner.projectPath}`,
  });
  try {
    await writeNativeRestoreCheckpoint(storage.adapter, owner, locator, result, terminal);
  } finally {
    await storage.storage.close(BACKGROUND_CONTEXT);
    invalidateNativeDurableCachesForProject(owner.projectPath);
  }
}

import { registerWriteLockNativeHooks } from '@closure/shell-core/core/writeLockHooks';
registerWriteLockNativeHooks({ assertNoPendingNativeRestore });
