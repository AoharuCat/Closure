import type { ArcAuditResult } from '@closure/shared-contracts';

/** Legacy rows remain unverified. Only the repository's native envelope replay
 * can qualify current source; result, span, timestamps and refs cannot. */
export type ArcSummaryQualification =
  | {
      status: 'unverified';
      reason: 'native-completed-input-unrecorded' | 'corrupt-result' | 'degraded-audit';
      regeneration: 'native-completed-input-required';
    }
  | { status: 'current'; reason: 'native-completed-input-qualified' };

export function arcSummaryQualification(row: {
  result?: ArcAuditResult;
  corruptPayload?: boolean;
}): ArcSummaryQualification {
  return {
    status: 'unverified',
    reason:
      row.corruptPayload || !row.result
        ? 'corrupt-result'
        : row.result.degraded
          ? 'degraded-audit'
          : 'native-completed-input-unrecorded',
    regeneration: 'native-completed-input-required',
  };
}

/** Existing feedback and stagnation consumers read `summaries` directly. Keep
 * unproved history out of that input; explicit author navigation retains it. */
export function arcSummaryHistoryProjection<
  T extends {
    result?: ArcAuditResult;
    corruptPayload?: boolean;
    qualification?: ArcSummaryQualification;
  },
>(rows: readonly T[]) {
  const summaries = rows.filter((row) => row.qualification?.status === 'current');
  return {
    summaries,
    count: summaries.length,
    historyCount: rows.length,
    auditHistory: rows.map((row) => ({
      ...row,
      qualification: row.qualification ?? arcSummaryQualification(row),
    })),
    qualified: summaries.length > 0,
    qualification: summaries.length > 0 ? 'current' : 'unverified',
    ...(summaries.length ? {} : { gap: 'native-completed-input-unrecorded' }),
  };
}
