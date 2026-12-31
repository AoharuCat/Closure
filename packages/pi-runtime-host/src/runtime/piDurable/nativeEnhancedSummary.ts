import { createHash } from 'node:crypto';
import type {
  PiNativeEnhancedGoalRef,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type {
  DocSummaryNativeContext,
  DocSummaryTarget,
} from '@closure/storage-engine/db/docSummaryNativeRoute';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';

/** A capture of an actual native tool's derived summary, never a new run or grant. */
export interface NativeEnhancedSummaryIntake {
  readonly version: 1;
  readonly ref: PiNativeEnhancedGoalRef;
  readonly toolId: 'setting_md_update' | 'save_craft_doc';
  readonly occurrence: PiNativeLiveToolOccurrence;
  readonly producer: {
    readonly taskId: number;
    readonly toolTaskId: number;
    readonly paramsHash: string;
  };
  readonly bindingSha256: string;
  readonly cancelGeneration: number;
  readonly context: Omit<DocSummaryNativeContext, 'abortSignal'>;
  readonly docKey: string;
  readonly body: string;
  readonly target: DocSummaryTarget;
  readonly original: string;
  readonly cachedText?: string;
}
export const nativeSummaryBodyHash = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');
export const nativeSummaryGoalRef = (
  operation: PiNativeOperationRef,
  occurrence: PiNativeLiveToolOccurrence,
  docKey: string,
  target: DocSummaryTarget,
): PiNativeEnhancedGoalRef => ({
  operation,
  goalKey: `summary:${nativeDecisionIdentity({ occurrence, docKey, target })}`,
});

export function installNativeEnhancedSummarySchema(tx: BetterSqliteTransactionContext): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS closure_pi_enhanced_summary_inputs (
    goal_id TEXT PRIMARY KEY, operation_json TEXT NOT NULL, occurrence_json TEXT NOT NULL,
    capture_json TEXT NOT NULL, capture_sha256 TEXT NOT NULL
  ) STRICT`);
}
export function readNativeEnhancedSummaryIntake(
  tx: BetterSqliteTransactionContext,
  ref: PiNativeEnhancedGoalRef,
): NativeEnhancedSummaryIntake | undefined {
  const row = tx.getSync<{
    capture_json: string;
    capture_sha256: string;
    operation_json: string;
    occurrence_json: string;
  }>(
    'SELECT capture_json,capture_sha256,operation_json,occurrence_json FROM closure_pi_enhanced_summary_inputs WHERE goal_id=?',
    nativeDecisionIdentity(ref),
  );
  if (!row) return undefined;
  const value = JSON.parse(row.capture_json) as NativeEnhancedSummaryIntake;
  if (
    nativeDecisionIdentity(value) !== row.capture_sha256 ||
    value.version !== 1 ||
    nativeDecisionIdentity(value.ref) !== nativeDecisionIdentity(ref) ||
    nativeDecisionIdentity(JSON.parse(row.operation_json)) !==
      nativeDecisionIdentity(ref.operation) ||
    nativeDecisionIdentity(JSON.parse(row.occurrence_json)) !==
      nativeDecisionIdentity(value.occurrence) ||
    !['setting_md_update', 'save_craft_doc'].includes(value.toolId) ||
    value.occurrence.toolName !== value.toolId ||
    typeof value.body !== 'string' ||
    nativeSummaryBodyHash(value.body) !== value.target.bodySha256 ||
    nativeDecisionIdentity(
      nativeSummaryGoalRef(ref.operation, value.occurrence, value.docKey, value.target),
    ) !== nativeDecisionIdentity(ref) ||
    value.context.origin.sessionId !== ref.operation.sessionId ||
    value.context.originalRequestId !== ref.operation.originalRequestId ||
    !Number.isSafeInteger(value.producer.taskId) ||
    !Number.isSafeInteger(value.producer.toolTaskId) ||
    !Number.isSafeInteger(value.cancelGeneration)
  )
    throw new Error('native-enhanced-summary-capture-corrupt');
  return value;
}
export function writeNativeEnhancedSummaryIntake(
  tx: BetterSqliteTransactionContext,
  value: NativeEnhancedSummaryIntake,
): void {
  const existing = readNativeEnhancedSummaryIntake(tx, value.ref);
  if (existing) {
    if (nativeDecisionIdentity(existing) !== nativeDecisionIdentity(value))
      throw new Error('native-enhanced-summary-capture-conflict');
    return;
  }
  tx.runSync(
    'INSERT INTO closure_pi_enhanced_summary_inputs(goal_id,operation_json,occurrence_json,capture_json,capture_sha256) VALUES(?,?,?,?,?)',
    nativeDecisionIdentity(value.ref),
    JSON.stringify(value.ref.operation),
    JSON.stringify(value.occurrence),
    JSON.stringify(value),
    nativeDecisionIdentity(value),
  );
}
