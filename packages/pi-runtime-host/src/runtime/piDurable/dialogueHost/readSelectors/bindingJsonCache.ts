import { createHash } from 'node:crypto';
import type { Json } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readRunBudgetFromBindingJson } from '../../runBudget';

export type CachedBindingJsonEntry = {
  parsed: unknown;
  canonicalSha256?: string;
  budget?: ReturnType<typeof readRunBudgetFromBindingJson>;
};

interface InternalBindingCacheEntry extends CachedBindingJsonEntry {
  readonly raw: string;
  readonly bytes: number;
}

interface InternalRevisionsCacheEntry {
  readonly parsed: unknown;
  readonly bytes: number;
}

const BINDING_JSON_CACHE_MAX_ENTRIES = 512;
const BINDING_JSON_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const REVISIONS_JSON_CACHE_MAX_ENTRIES = 512;
const REVISIONS_JSON_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const bindingJsonCache = new Map<string, InternalBindingCacheEntry>();
let bindingJsonCacheBytes = 0;

const revisionsJsonCache = new Map<string, InternalRevisionsCacheEntry>();
let revisionsJsonCacheBytes = 0;

function sha256RawKey(raw: string): string {
  return `${raw.length}:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
}

function touchBindingEntry(key: string, entry: InternalBindingCacheEntry): void {
  bindingJsonCache.delete(key);
  bindingJsonCache.set(key, entry);
}

function insertBindingEntry(key: string, entry: InternalBindingCacheEntry): void {
  const existing = bindingJsonCache.get(key);
  if (existing !== undefined) {
    bindingJsonCacheBytes -= existing.bytes;
    bindingJsonCache.delete(key);
  }
  bindingJsonCache.set(key, entry);
  bindingJsonCacheBytes += entry.bytes;
  while (
    bindingJsonCache.size > 1 &&
    (bindingJsonCache.size > BINDING_JSON_CACHE_MAX_ENTRIES ||
      bindingJsonCacheBytes > BINDING_JSON_CACHE_MAX_BYTES)
  ) {
    const oldestKey = bindingJsonCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = bindingJsonCache.get(oldestKey);
    bindingJsonCache.delete(oldestKey);
    if (oldest !== undefined) bindingJsonCacheBytes -= oldest.bytes;
  }
}

/**
 * Bounded LRU cache for parsed `closure_pi_bindings.binding_json` payloads.
 * When `cacheKey` (for example `payload_hash`) is supplied, hit lookup avoids
 * SHA-256 over large raw JSON while still verifying exact `entry.raw === raw`
 * equality so tampered rows with matching keys always fail closed.
 */
export function readCachedBindingJson(raw: string, cacheKey?: string): CachedBindingJsonEntry {
  const fastKey =
    cacheKey !== undefined && cacheKey.length > 0 ? `k:${cacheKey}:${raw.length}` : undefined;
  if (fastKey !== undefined) {
    const hit = bindingJsonCache.get(fastKey);
    if (hit !== undefined && hit.raw === raw) {
      touchBindingEntry(fastKey, hit);
      return hit;
    }
    if (hit !== undefined) {
      // Exact raw mismatch under the same pre-computed key: fall through to content-addressed SHA-256.
      const exactKey = sha256RawKey(raw);
      const exactHit = bindingJsonCache.get(exactKey);
      if (exactHit !== undefined && exactHit.raw === raw) {
        touchBindingEntry(exactKey, exactHit);
        return exactHit;
      }
      const created: InternalBindingCacheEntry = {
        raw,
        bytes: raw.length,
        parsed: JSON.parse(raw),
      };
      insertBindingEntry(exactKey, created);
      return created;
    }
    const created: InternalBindingCacheEntry = {
      raw,
      bytes: raw.length,
      parsed: JSON.parse(raw),
    };
    insertBindingEntry(fastKey, created);
    return created;
  }

  const key = sha256RawKey(raw);
  const hit = bindingJsonCache.get(key);
  if (hit !== undefined && hit.raw === raw) {
    touchBindingEntry(key, hit);
    return hit;
  }
  const created: InternalBindingCacheEntry = {
    raw,
    bytes: raw.length,
    parsed: JSON.parse(raw),
  };
  insertBindingEntry(key, created);
  return created;
}

export function cachedBindingCanonicalSha256(raw: string, cacheKey?: string): string {
  const entry = readCachedBindingJson(raw, cacheKey);
  return (entry.canonicalSha256 ??= canonicalJsonHash(entry.parsed as Json));
}

export function cachedBindingRunBudget(
  raw: string,
  cacheKey?: string,
): ReturnType<typeof readRunBudgetFromBindingJson> {
  const entry = readCachedBindingJson(raw, cacheKey);
  return (entry.budget ??= readRunBudgetFromBindingJson(raw));
}

/** Bounded LRU cache for immutable parsed `closure_pi_authority.revisions_json` objects. */
export function readCachedRevisionsJson(raw: string): unknown {
  const key = sha256RawKey(raw);
  const hit = revisionsJsonCache.get(key);
  if (hit !== undefined) {
    revisionsJsonCache.delete(key);
    revisionsJsonCache.set(key, hit);
    return hit.parsed;
  }
  const parsed: unknown = JSON.parse(raw);
  const entry: InternalRevisionsCacheEntry = { parsed, bytes: raw.length };
  revisionsJsonCache.set(key, entry);
  revisionsJsonCacheBytes += entry.bytes;
  while (
    revisionsJsonCache.size > 1 &&
    (revisionsJsonCache.size > REVISIONS_JSON_CACHE_MAX_ENTRIES ||
      revisionsJsonCacheBytes > REVISIONS_JSON_CACHE_MAX_BYTES)
  ) {
    const oldestKey = revisionsJsonCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = revisionsJsonCache.get(oldestKey);
    revisionsJsonCache.delete(oldestKey);
    if (oldest !== undefined) revisionsJsonCacheBytes -= oldest.bytes;
  }
  return parsed;
}
