import { createHash } from 'node:crypto';
import type { Json } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readRunBudgetFromBindingJson } from '../../runBudget';

export type CachedBindingJsonEntry = {
  parsed: unknown;
  canonicalSha256?: string;
  budget?: ReturnType<typeof readRunBudgetFromBindingJson>;
};

const bindingJsonCache = new Map<string, CachedBindingJsonEntry>();

export function readCachedBindingJson(raw: string): CachedBindingJsonEntry {
  const key = `${raw.length}:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
  let entry = bindingJsonCache.get(key);
  if (entry === undefined) {
    entry = { parsed: JSON.parse(raw) };
    if (bindingJsonCache.size >= 64) bindingJsonCache.delete(bindingJsonCache.keys().next().value!);
    bindingJsonCache.set(key, entry);
  }
  return entry;
}

export function cachedBindingCanonicalSha256(raw: string): string {
  const entry = readCachedBindingJson(raw);
  return (entry.canonicalSha256 ??= canonicalJsonHash(entry.parsed as Json));
}

export function cachedBindingRunBudget(
  raw: string,
): ReturnType<typeof readRunBudgetFromBindingJson> {
  const entry = readCachedBindingJson(raw);
  return (entry.budget ??= readRunBudgetFromBindingJson(raw));
}
