import { READ_CONTEXT_SOURCE_CHANGED_REASON } from './readContextRefusalGuidance';

export function isReadContextSourceChangedError(reason: unknown): boolean {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return (
    text === READ_CONTEXT_SOURCE_CHANGED_REASON ||
    text === 'read-context-source-changed' ||
    text.includes('source-changed')
  );
}

const READ_CONTEXT_DELIVERY_REFUSAL_PATTERNS = [
  'source-changed',
  'dependency-changed',
  'read-context-',
  'read-source-',
  'author-plan-scope-required',
  'admission-authority(',
  'policy-denied',
  'native-original-request-',
  'drift',
  'unavailable',
  'changed',
  'stale',
  'superseded',
  'mismatch',
  'revoked',
  'cancelled',
  'canceled',
  'unverified',
  'unqualified',
] as const;

/**
 * Classifies whether an error thrown by post-handler `assertSourceOccurrenceDelivery()`
 * is a genuine read-context / source-drift / witness-invalidation refusal (which should
 * surface via `readGuidanceRefusal`) vs a runtime/budget error (such as `atlas-read-budget`)
 * that MUST propagate as its real error instead of falsely reporting `readContextStatus: "unavailable"`.
 */
export function isReadContextDeliveryRefusalError(reason: unknown): boolean {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  if (!text) return false;
  if (text === 'atlas-read-budget' || text.includes('read-budget')) return false;
  return READ_CONTEXT_DELIVERY_REFUSAL_PATTERNS.some((pattern) => text.includes(pattern));
}
