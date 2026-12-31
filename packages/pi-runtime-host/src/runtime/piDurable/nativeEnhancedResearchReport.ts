import type {
  Json,
  PiNativeEnhancedGoalRef,
  PiNativeLiveToolOccurrence,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

/** The original live dispatch and its full arguments. This is a private
 * locator, not a replacement permission, model, or budget grant. */
export interface NativeEnhancedResearchReportIntake {
  readonly version: 1;
  readonly ref: PiNativeEnhancedGoalRef;
  readonly occurrence: PiNativeLiveToolOccurrence;
  readonly params: Readonly<Record<string, Json>>;
  readonly bindingSha256: string;
  readonly original: string;
}

const TABLE = 'closure_pi_enhanced_research_reports';
const hash = (value: unknown) => canonicalJsonHash(value as Json);

export function installNativeEnhancedResearchReportSchema(
  tx: BetterSqliteTransactionContext,
): void {
  tx.execSync(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (goal_key TEXT PRIMARY KEY, intake_json TEXT NOT NULL)`,
  );
}

export function readNativeEnhancedResearchReportIntake(
  tx: BetterSqliteTransactionContext,
  ref: PiNativeEnhancedGoalRef,
): NativeEnhancedResearchReportIntake | undefined {
  const row = tx.getSync<{ intake_json: string }>(
    `SELECT intake_json FROM ${TABLE} WHERE goal_key=?`,
    hash(ref),
  );
  if (!row) return undefined;
  const intake = JSON.parse(row.intake_json) as NativeEnhancedResearchReportIntake;
  if (
    intake.version !== 1 ||
    hash(intake.ref) !== hash(ref) ||
    intake.occurrence.toolName !== 'dispatch_researcher' ||
    typeof intake.original !== 'string' ||
    hash(JSON.parse(JSON.parse(intake.original).content)) !== hash(intake.params)
  )
    throw new Error('native-enhanced-research-report-intake-corrupt');
  return intake;
}

export function writeNativeEnhancedResearchReportIntake(
  tx: BetterSqliteTransactionContext,
  intake: NativeEnhancedResearchReportIntake,
): void {
  const previous = readNativeEnhancedResearchReportIntake(tx, intake.ref);
  if (previous) {
    if (hash(previous) !== hash(intake))
      throw new Error('native-enhanced-research-report-intake-conflict');
    return;
  }
  tx.runSync(
    `INSERT INTO ${TABLE}(goal_key,intake_json) VALUES(?,?)`,
    hash(intake.ref),
    JSON.stringify(intake),
  );
}
