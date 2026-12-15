import { PI_AUTHORITY_REFUSAL_CODES } from '@closure/shared-contracts/server';

const RUN_BUDGET_DERIVABLE_REASONS: readonly string[] = [
  'native-operation-tool-effect-unknown',
  'native-chapter-source-occurrence-unsettled',
  'native-operation-tool-accounting-window-exhausted',
  'native-operation-tool-original-authority-corrupt',
  'native-operation-tool-original-authority-conflict',
  'native-operation-tool-original-authority-unavailable',
  'native-operation-tool-original-result-unavailable',
  'native-operation-tool-application-evidence-corrupt',
  'native-operation-tool-application-evidence-mismatch',
  'native-operation-tool-manifest-conflict',
  'native-operation-tool-unavailable',
  'native-operation-tool-producer-corrupt',
  'native-operation-plan-unresolvable',
  'native-operation-domain-mismatch',
  'native-operation-project-mismatch',
  'native-one-shot-original-reference-unsupported',
  'native-one-shot-original-live-producer-unsupported',
  'native-one-shot-original-domain-mismatch',
  'native-session-parent-witness-unsupported',
  'native-session-parent-cancel-generation-mismatch',
  'native-session-budget-domain-drift',
  'native-atlas-link-mismatch',
  'native-mention-original-receipt-mismatch',
  'native-arc-original-publication-mismatch',
  'native-arc-original-record-mismatch',
];

const STATIC_MODEL_ADMISSION_DENIAL_REASONS: readonly string[] = [
  'admission-latch',
  'crash-dispatch-refused',
  'unknown-replay-refused',
  'budget-exhausted',
  'context-budget-exceeded',
  'invocation-carrier-invalid',
  'cli-observed-budget-policy-mismatch',
  ...RUN_BUDGET_DERIVABLE_REASONS,
  ...RUN_BUDGET_DERIVABLE_REASONS.map((reason) => `run-budget-${reason}`),
  'native-author-question-recovery-controls-unavailable',
  'native-preparation-attempt-unavailable',
  'native-preparation-http-workbench-unqualified',
  'native-preparation-generic-task-or-authority-unsupported',
  'native-preparation-generic-authority-drift',
  'native-preparation-generic-source-drift',
  'native-preparation-generic-attempt-unavailable',
  'native-preparation-reference-invalid',
  'native-preparation-task-unavailable',
  'native-preparation-origin-unavailable',
  'native-preparation-submission-unavailable',
  'chatgpt-plan-native-hold-unqualified',
  'chatgpt-plan-capability-mismatch',
  'chatgpt-plan-selected-model-unqualified',
  'chatgpt-plan-lease-stale',
  'chatgpt-plan-registration-drift',
  'chatgpt-plan-history-provenance-unavailable',
  'chatgpt-plan-history-provenance-conflict',
  'chatgpt-plan-selection-mismatch',
  'run-budget-envelope-required',
  'run-budget-money-bound-unavailable',
  'run-budget-no-justifiable-request-bound',
  'run-budget-currency-unconfigured',
  'run-budget-violation-pending-reconciliation',
  'run-budget-exceeded',
  'run-budget-settlement-conflict',
  'run-budget-binding-corrupt',
  'run-budget-binding-unsupported',
  'run-budget-scan-exhausted',
  'run-budget-attempt-already-dispatched',
  'run-budget-accounting-indeterminable',
  'run-budget-plan-unresolvable',
  'run-budget-domain-unresolvable',
  'run-budget-ceiling-invalid',
  'run-budget-unprovable',
  'run-budget-identity-unprovable',
  'run-budget-reseed-conflict',
  'turn-original-cancel-generation-mismatch',
  'turn-parent-cancel-generation-mismatch',
  'turn-parent-cancelled',
  'enhanced-preflight',
  'external-owner-authority-drift',
  'native-compaction-source-validator-unavailable',
  'workbench-recovery-explicit-continuation-required',
  'tool-error-rounds',
  'tool-refresh-owner-unsupported',
  'tool-refresh-aborted',
  'tool-refresh-required',
  'tool-refresh-state-unsupported',
  'global-llm-plan-unqualified',
  'native-decision-admission-latched',
  'native-decision-original-binding-mismatch',
  'native-decision-original-task-mismatch',
  'native-decision-original-assistant-mismatch',
  'native-decision-original-submission-mismatch',
  'native-decision-frozen-role-mismatch',
  'native-decision-billing-receipt-mismatch',
  'native-decision-cost-envelope-corrupt',
  'native-decision-original-authority-changed',
  'native-decision-dispatch-issuer-unavailable',
  'native-decision-invalid-reported-units',
  'native-decision-reported-units-corrupt',
  'sdk-nwm-embedding-admission-latched',
  'sdk-nwm-embedding-project-original-required',
  'sdk-nwm-embedding-original-binding-mismatch',
  'sdk-nwm-embedding-original-authority-changed',
  'sdk-nwm-embedding-original-purpose-mismatch',
  'sdk-nwm-embedding-native-task-mismatch',
  'sdk-nwm-embedding-native-task-required',
  'sdk-nwm-embedding-no-justifiable-input-bound',
  'external-target-outcome-corrupt',
  'external-target-authority-changed',
  'external-target-invocation-corrupt',
  'external-fallback-retirement-unqualified',
  'external-native-compaction-successor-unqualified',
  'external-continuation-latched',
  'external-continuation-identity-mismatch',
  'external-continuation-original-attempt-unavailable',
  'external-continuation-authority-snapshot-mismatch',
  'external-native-completion-unqualified',
  'external-summary-attempt-mismatch',
  'external-summary-native-attempt-unavailable',
  'external-model-identity-original-attempt-corrupt',
  'external-model-identity-original-attempt-unavailable',
  'external-usage-original-attempt-unavailable',
  'native-model-budget-receipt-mismatch',
  'native-model-price-settlement-usage-not-final',
  'native-model-price-settlement-mismatch',
  'workbench-input-outcome-corrupt',
  'workbench-input-origin-unqualified',
  'native-input-origin-memo-corrupt',
  'native-input-origin-mismatch',
  'cli-provider-completion-outcome-corrupt',
  'cli-provider-completion-conflict-mismatch',
  'cli-provider-completion-attempt-mismatch',
  'cli-provider-completion-invocation-mismatch',
  'cli-provider-completion-binding-mismatch',
  'cli-provider-completion-target-mismatch',
  'cli-provider-completion-origin-mismatch',
  'cli-provider-completion-authority-mismatch',
  'cli-provider-completion-task-mismatch',
  'cli-provider-completion-state-mismatch',
  'cli-provider-completion-completion-time-mismatch',
  'model-usage-observation-invalid',
  'model-usage-observation-attempt-mismatch',
  'model-usage-observation-state-unavailable',
  'model-usage-observation-original-corrupt',
  'native-compaction-preparation-staging-unavailable',
  'native-compaction-preparation-attempt-mismatch',
  'native-compaction-preparation-task-mismatch',
  'native-compaction-preparation-invocation-mismatch',
  'native-compaction-preparation-fallback-origin-mismatch',
  'native-compaction-preparation-entry-unavailable',
  'native-compaction-preparation-anchor-unavailable',
];

const AUTHORITY_DERIVED_REASONS: readonly string[] = PI_AUTHORITY_REFUSAL_CODES.flatMap((code) => [
  `authority-${code}`,
  `external-continuation-${code}`,
  `research-summary-${code}`,
  `native-compaction-preparation-authority-${code}`,
  `native-preparation-${code}`,
  `run-budget-${code}`,
  `turn-${code}`,
  `turn-parent-${code}`,
]);

/**
 * Closed allowlist of canonical lowercase kebab-case `ModelAdmissionDeniedError` reason codes
 * safe to surface in structured main-process diagnostics and error codes without risking
 * secret, prompt, or arbitrary payload leakage.
 */
export const KNOWN_MODEL_ADMISSION_DENIAL_REASONS: ReadonlySet<string> = new Set<string>([
  ...STATIC_MODEL_ADMISSION_DENIAL_REASONS,
  ...AUTHORITY_DERIVED_REASONS,
]);

const LEADING_KEBAB_REASON_RE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=[:\s]|$)/i;
const STRICT_KEBAB_REASON_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function isAllowedModelAdmissionReason(reason: string): boolean {
  return STRICT_KEBAB_REASON_RE.test(reason) && KNOWN_MODEL_ADMISSION_DENIAL_REASONS.has(reason);
}

/**
 * Extracts only the leading canonical kebab-case reason code before `:` or whitespace,
 * verifies it against the closed allowlist, and falls back to `'model-admission-denied'`
 * for any unknown, underscored, colon-suffixed, or credential-like string.
 */
export function formatModelAdmissionErrorCode(denialReason: string): string {
  const token = LEADING_KEBAB_REASON_RE.exec(denialReason.trim())?.[1]?.toLowerCase();
  if (token && isAllowedModelAdmissionReason(token)) {
    return `model-admission-denied:${token}`;
  }
  return 'model-admission-denied';
}

export function isSafeModelAdmissionErrorCode(code: string): boolean {
  const lower = code.toLowerCase();
  if (lower === 'model-admission-denied') return true;
  if (!lower.startsWith('model-admission-denied:')) return false;
  const suffix = lower.slice('model-admission-denied:'.length);
  return isAllowedModelAdmissionReason(suffix);
}
