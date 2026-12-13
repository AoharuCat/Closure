import { createHash, randomUUID } from 'node:crypto';
import type { EnhancedCandidate, EnhancedData, EnhancedJson } from './types';

/** Canonical JSON at host/model boundaries. Reject non-JSON rather than silently losing it. */
export function enhancedCanonical(value: unknown): string {
  const seen = new Set<object>();
  function encode(item: unknown): string {
    if (item === null || typeof item === 'boolean' || typeof item === 'string')
      return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (!item || typeof item !== 'object' || seen.has(item))
      throw new TypeError('Expected acyclic JSON');
    seen.add(item);
    let result: string;
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length)
        throw new TypeError('Expected dense JSON array');
      result = `[${item.map(encode).join(',')}]`;
    } else {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        throw new TypeError('Expected JSON object');
      result = `{${Object.keys(item)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${encode((item as Record<string, unknown>)[key])}`)
        .join(',')}}`;
    }
    seen.delete(item);
    return result;
  }
  return encode(value);
}
export function enhancedHash(value: unknown): string {
  return createHash('sha256').update(enhancedCanonical(value)).digest('hex');
}
export function enhancedFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(enhancedFreeze);
    Object.freeze(value);
  }
  return value;
}
export function enhancedCopy<T>(value: T): T {
  return enhancedFreeze(JSON.parse(enhancedCanonical(value)) as T);
}
export function enhancedRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function createEnhancedCandidate(data: EnhancedData, revision = 1): EnhancedCandidate {
  const copy = enhancedCopy(data);
  if (!enhancedRecord(copy)) throw new TypeError('Data must be a JSON object');
  return enhancedFreeze({ id: randomUUID(), revision, hash: enhancedHash(copy), data: copy });
}
/** Preserve the native candidate identity across a JSON checkpoint, without trusting its hash. */
export function restoreEnhancedCandidate(value: EnhancedCandidate): EnhancedCandidate {
  const copy = enhancedCopy(value);
  if (
    !copy.id ||
    !Number.isSafeInteger(copy.revision) ||
    copy.revision < 1 ||
    !enhancedRecord(copy.data) ||
    enhancedHash(copy.data) !== copy.hash
  )
    throw new TypeError('enhanced-checkpoint:candidate-binding');
  return copy;
}
export function enhancedAt(
  data: EnhancedData,
  path: readonly (string | number)[],
): EnhancedJson | undefined {
  let value: EnhancedJson | undefined = data;
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string | number, EnhancedJson>)[key];
  }
  return value;
}
