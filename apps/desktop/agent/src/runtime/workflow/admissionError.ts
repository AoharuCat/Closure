const MODEL_ADMISSION_PREFIX_RE = /\bmodel request admission denied:\s*([^\r\n]+)$/i;
const LEADING_KEBAB_REASON_RE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=[:\s]|$)/i;

const KNOWN_ADMISSION_REASONS = new Set<string>([
  'admission-latch',
  'crash-dispatch-refused',
  'unknown-replay-refused',
  'budget-exhausted',
  'context-budget-exceeded',
  'invocation-carrier-invalid',
  'cli-observed-budget-policy-mismatch',
  'native-operation-tool-effect-unknown',
  'run-budget-native-operation-tool-effect-unknown',
  'native-chapter-source-occurrence-unsettled',
  'run-budget-native-chapter-source-occurrence-unsettled',
  'native-operation-domain-mismatch',
  'run-budget-native-operation-domain-mismatch',
  'native-operation-project-mismatch',
  'run-budget-native-operation-project-mismatch',
  'run-budget-exceeded',
  'run-budget-envelope-required',
  'run-budget-accounting-indeterminable',
  'run-budget-identity-unprovable',
  'run-budget-conversation-cancelled',
  'turn-conversation-cancelled',
  'turn-parent-cancelled',
  'turn-parent-cancel-generation-mismatch',
  'turn-original-cancel-generation-mismatch',
  'turn-stale-input',
  'global-llm-plan-unqualified',
  'workbench-recovery-explicit-continuation-required',
  'tool-error-rounds',
]);

export class StructuredModelAdmissionDeniedError extends Error {
  readonly code: string;
  readonly denialReason: string;

  constructor(message: string, denialReason: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ModelAdmissionDeniedError';
    this.denialReason = denialReason;
    const token = LEADING_KEBAB_REASON_RE.exec(denialReason.trim())?.[1]?.toLowerCase();
    this.code =
      token && KNOWN_ADMISSION_REASONS.has(token)
        ? `model-admission-denied:${token}`
        : 'model-admission-denied';
  }
}

export function preserveStructuredAdmissionError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const existingCode = (error as { code?: unknown }).code;
  const existingReason = (error as { denialReason?: unknown }).denialReason;
  if (
    error.name === 'ModelAdmissionDeniedError' &&
    typeof existingCode === 'string' &&
    typeof existingReason === 'string'
  ) {
    return error;
  }
  const match = MODEL_ADMISSION_PREFIX_RE.exec(error.message);
  if (!match?.[1]) return error;
  const wrapped = new StructuredModelAdmissionDeniedError(error.message, match[1].trim(), error);
  if (error.stack) wrapped.stack = error.stack;
  return wrapped;
}

export function readStructuredErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}
