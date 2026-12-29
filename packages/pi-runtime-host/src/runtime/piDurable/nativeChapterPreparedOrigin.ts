import type Database from 'better-sqlite3';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import {
  type NativeLiveToolProducer,
  qualifyNativeConfiguredRoleToolProducer,
  qualifyNativeWorkbenchToolProducer,
} from './nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from './nativePreparationWitness';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { readWorkbenchInputOrigin } from './workbenchInputOrigin';

export type NativeTxReader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;

export interface PreparedOriginSingleInput {
  readonly version: 1;
  readonly conversationId: number;
  readonly submissionId: number;
  readonly requestId: string;
  readonly inputEntryId: number;
  readonly taskId: number;
}

export interface PreparedOriginGeneric {
  readonly version: 1;
  readonly kind: 'generic';
  readonly conversationId: number;
  readonly taskId: number;
  readonly inputs: readonly number[];
  readonly authority: Record<string, unknown>;
}

export type PreparedOriginRecord = PreparedOriginSingleInput | PreparedOriginGeneric;

const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Live chapter tool producer qualification: dispatches to workbench witness on mid-run generic memo. */
export function qualifyNativeChapterToolProducer(
  tx: NativeTxReader,
  facts: Parameters<typeof qualifyNativeConfiguredRoleToolProducer>[0],
  projectPath: string,
): NativeLiveToolProducer {
  const memo =
    isPlainObject(facts.generation) && isPlainObject(facts.generation.memos)
      ? facts.generation.memos[PREPARATION_ORIGIN_MEMO]
      : undefined;
  if (isPlainObject(memo) && memo.kind === 'generic') {
    return qualifyNativeWorkbenchToolProducer(tx, facts, projectPath);
  }
  return qualifyNativeConfiguredRoleToolProducer(facts);
}

/** Freeze the live `closure.preparation-origin` memo (generic workbench or single-input 6-key). */
export function captureChapterPreparedOrigin(
  generation: unknown,
  fallbackSixKey: PreparedOriginSingleInput,
): PreparedOriginRecord {
  const memo =
    isPlainObject(generation) && isPlainObject(generation.memos)
      ? generation.memos[PREPARATION_ORIGIN_MEMO]
      : undefined;
  if (isPlainObject(memo) && memo.kind === 'generic') {
    return structuredClone(memo) as unknown as PreparedOriginGeneric;
  }
  return fallbackSixKey;
}

/** Validate a stored chapter `preparedOrigin` (either exact 6-key single-input or generic workbench memo). */
export function isValidChapterPreparedOrigin(
  value: unknown,
  expected: {
    readonly conversationId: number;
    readonly submissionId: number;
    readonly requestId: string;
    readonly inputEntryId: number;
    readonly taskId: number;
  },
): value is PreparedOriginRecord {
  if (!isPlainObject(value) || value.version !== 1) return false;
  if (value.kind === 'generic') {
    const keys = Object.keys(value);
    const hasValidAuthority =
      isPlainObject(value.authority) && Object.keys(value.authority).length > 0;
    return (
      keys.length === 6 &&
      value.conversationId === expected.conversationId &&
      value.taskId === expected.taskId &&
      Array.isArray(value.inputs) &&
      value.inputs.length >= 1 &&
      value.inputs.length <= 101 &&
      value.inputs.every(positiveInt) &&
      new Set(value.inputs).size === value.inputs.length &&
      hasValidAuthority
    );
  }
  return (
    Object.keys(value).length === 6 &&
    value.conversationId === expected.conversationId &&
    value.submissionId === expected.submissionId &&
    value.requestId === expected.requestId &&
    value.inputEntryId === expected.inputEntryId &&
    value.taskId === expected.taskId
  );
}

/** Thin readonly transaction adapter over a raw better-sqlite3 Database for detached proof readers. */
export function sqliteDbAsReadTx(db: Pick<Database.Database, 'prepare'>): NativeTxReader {
  return {
    getSync: <T extends object>(sql: string, ...args: SqliteValue[]) =>
      db.prepare(sql).get(...args) as T | undefined,
    allSync: <T extends object>(sql: string, ...args: SqliteValue[]) =>
      db.prepare(sql).all(...args) as T[],
  };
}

/** Fail-closed resolution of originalRequestId for a generation task holding a `kind: 'generic'` workbench memo. */
export function resolveGenericWorkbenchTaskRequestId(
  tx: NativeTxReader,
  input: {
    readonly conversationId: string;
    readonly taskId: string;
    readonly memo: unknown;
    readonly projectPath: string;
  },
): string | undefined {
  const { memo, conversationId, taskId, projectPath } = input;
  if (
    !isPlainObject(memo) ||
    memo.kind !== 'generic' ||
    memo.version !== 1 ||
    String(memo.conversationId) !== conversationId ||
    String(memo.taskId) !== taskId ||
    !Array.isArray(memo.inputs) ||
    memo.inputs.length < 1 ||
    memo.inputs.length > 101 ||
    !memo.inputs.every(positiveInt)
  )
    return undefined;
  const attempts = tx.allSync<{ outcome_json: string | null }>(
    "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' LIMIT 129",
    conversationId,
    taskId,
  );
  if (attempts.length > 128) return undefined;
  const expectedInputsHash = canonicalJsonHash(memo.inputs as unknown as Json);
  const requestIds = new Set<string>();
  for (const row of attempts) {
    const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
    const candidate = isPlainObject(outcome) ? outcome.workbenchInputOrigin : undefined;
    const reqId =
      isPlainObject(candidate) && typeof candidate.originalRequestId === 'string'
        ? candidate.originalRequestId
        : undefined;
    if (!reqId) continue;
    const origin = readWorkbenchInputOrigin(tx, {
      conversationId,
      taskId,
      originalRequestId: reqId,
      candidate,
      projectPath,
    });
    if (
      origin &&
      canonicalJsonHash(origin.inputs.map((item) => item.submissionId) as unknown as Json) ===
        expectedInputsHash
    )
      requestIds.add(origin.originalRequestId);
  }
  return requestIds.size === 1 ? requestIds.values().next().value : undefined;
}
