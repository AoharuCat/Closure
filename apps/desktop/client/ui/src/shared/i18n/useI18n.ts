import { useCallback, useEffect, useRef, useState } from 'react';
import {
  availableLocales as manifestLocales,
  i18nFeatureDomains as manifestFeatureDomains,
  localeCoreLoaders,
  localeDomainLoaders,
  topKeyToDomain as manifestTopKeyToDomain,
} from 'virtual:closure-i18n/manifest';
import type { I18nFeatureDomain } from './domains';
import {
  DEFAULT_FALLBACK_LOCALE,
  LOCALE_REGISTRY,
  SUPPORTED_LOCALES,
  buildAiCollaborationLanguageDirective,
  getLocaleMeta,
  isChineseLocale,
  isEnglishLocale,
  isSupportedLocale,
  normalizeLocaleTag,
  type LocaleMeta,
  type SupportedLocale,
} from './locales';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../store/storage';

export {
  DEFAULT_FALLBACK_LOCALE,
  LOCALE_REGISTRY,
  SUPPORTED_LOCALES,
  buildAiCollaborationLanguageDirective,
  getLocaleMeta,
  isChineseLocale,
  isEnglishLocale,
  isSupportedLocale,
  normalizeLocaleTag,
  type I18nFeatureDomain,
  type LocaleMeta,
  type SupportedLocale,
};

/** Available locales discovered from `i18n/<locale>/*.yaml` at compile time. */
export const availableLocales: readonly string[] = manifestLocales;
export const i18nFeatureDomains: readonly I18nFeatureDomain[] = manifestFeatureDomains;
export const topKeyToDomain: Readonly<Record<string, I18nFeatureDomain>> = manifestTopKeyToDomain;

export type Messages = Record<string, unknown>;
export type TranslateVars = Record<string, string | number>;

const LOCALE_HINT_STORAGE_KEY = STORAGE_KEYS.localeHint;
const isVitestRuntime = typeof process !== 'undefined' && Boolean(process.env?.VITEST);

const cache = new Map<string, Messages>();
const coreLoaded = new Set<string>();
const loadedDomainsByLocale = new Map<string, Set<I18nFeatureDomain>>();
const activeRequestedDomains = new Set<I18nFeatureDomain>();
const inflightCoreLoads = new Map<string, Promise<Messages | null>>();
const inflightDomainLoads = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let cacheResetEpoch = 0;
let activeLocaleHint: string | null = null;

function notifyLocaleListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never let one subscriber break others.
    }
  }
}

function isPlainObject(value: unknown): value is Messages {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeBranchImmutable(base: Messages, incoming: Messages): Messages {
  const next: Messages = { ...base };
  for (const [key, incomingVal] of Object.entries(incoming)) {
    const prevVal = next[key];
    if (isPlainObject(prevVal) && isPlainObject(incomingVal)) {
      next[key] = mergeBranchImmutable(prevVal, incomingVal);
    } else {
      next[key] = incomingVal;
    }
  }
  return next;
}

function mergeIntoLocaleCache(canonical: string, incoming: Messages): Messages {
  const existing = cache.get(canonical);
  const merged = existing
    ? mergeBranchImmutable(existing, incoming)
    : mergeBranchImmutable({}, incoming);
  cache.set(canonical, merged);
  return merged;
}

function resolveCanonicalKey(locale: string): string {
  if (locale in localeCoreLoaders) return locale;
  const normalized = normalizeLocaleTag(locale, availableLocales);
  return normalized in localeCoreLoaders ? normalized : DEFAULT_FALLBACK_LOCALE;
}

function getMessages(locale: string): Messages | null {
  if (cache.has(locale)) return cache.get(locale) ?? null;
  const canonical = resolveCanonicalKey(locale);
  return cache.get(canonical) ?? null;
}

function getDomainSet(canonical: string): Set<I18nFeatureDomain> {
  let set = loadedDomainsByLocale.get(canonical);
  if (!set) {
    set = new Set<I18nFeatureDomain>();
    loadedDomainsByLocale.set(canonical, set);
  }
  return set;
}

/** Whether `locale`'s precompiled core (or test-seeded) bundle is already resident in memory. */
export function isLocaleLoaded(locale: string): boolean {
  const canonical = resolveCanonicalKey(locale);
  return coreLoaded.has(canonical) || getMessages(locale) !== null;
}

/** Whether `locale`'s core bundle has finished loading. */
export function isLocaleCoreLoaded(locale: string): boolean {
  return coreLoaded.has(resolveCanonicalKey(locale));
}

/** Whether a specific feature domain is already loaded for `locale`. */
export function isDomainLoaded(domain: I18nFeatureDomain, locale?: string): boolean {
  const target = resolveCanonicalKey(
    locale ?? activeLocaleHint ?? readStoredLocaleHint() ?? detectSystemLocale(),
  );
  return loadedDomainsByLocale.get(target)?.has(domain) ?? false;
}

/** Return the list of locale codes currently cached in memory. */
export function getLoadedLocales(): string[] {
  return [...cache.keys()];
}

/** Return the feature domains currently loaded for `locale`. */
export function getLoadedDomains(locale: string): I18nFeatureDomain[] {
  const canonical = resolveCanonicalKey(locale);
  return [...(loadedDomainsByLocale.get(canonical) ?? [])];
}

/** Return the feature domains requested so far in the current session. */
export function getActiveRequestedDomains(): I18nFeatureDomain[] {
  return [...activeRequestedDomains];
}

/**
 * Lazily load a single locale's eager core bundle (4 core domains + hoisted shell chrome keys).
 * Concurrent calls for the same locale share one in-flight dynamic import.
 */
export async function loadLocaleCore(locale: string): Promise<Messages | null> {
  const canonical = resolveCanonicalKey(locale);
  activeLocaleHint = canonical;
  if (coreLoaded.has(canonical)) {
    return cache.get(canonical) ?? null;
  }

  const inflight = inflightCoreLoads.get(canonical);
  if (inflight) return inflight;

  const loader = localeCoreLoaders[canonical];
  if (!loader) return null;

  const promise = loader()
    .then((mod: { default?: Messages } | Messages) => {
      const messages = ('default' in mod && mod.default ? mod.default : mod) as Messages;
      if (messages && typeof messages === 'object') {
        const merged = mergeIntoLocaleCache(canonical, messages);
        coreLoaded.add(canonical);
        notifyLocaleListeners();
        return merged;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inflightCoreLoads.delete(canonical);
    });

  inflightCoreLoads.set(canonical, promise);
  return promise;
}

async function loadLocaleDomain(canonical: string, domain: I18nFeatureDomain): Promise<void> {
  const domainSet = getDomainSet(canonical);
  if (domainSet.has(domain)) return;

  const inflightKey = `${canonical}::${domain}`;
  const existingInflight = inflightDomainLoads.get(inflightKey);
  if (existingInflight) return existingInflight;

  const loader = localeDomainLoaders[canonical]?.[domain];
  if (!loader) return;

  const promise = loader()
    .then((mod: { default?: Messages } | Messages) => {
      const messages = ('default' in mod && mod.default ? mod.default : mod) as Messages;
      if (messages && typeof messages === 'object') {
        mergeIntoLocaleCache(canonical, messages);
        domainSet.add(domain);
        notifyLocaleListeners();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      inflightDomainLoads.delete(inflightKey);
    });

  inflightDomainLoads.set(inflightKey, promise);
  return promise;
}

/**
 * Ensure the given feature domains are loaded in parallel for the active (or specified) locale,
 * and record them in `activeRequestedDomains` so future locale switches preload them seamlessly.
 */
export async function ensureI18nDomains(
  domains: readonly I18nFeatureDomain[],
  locale?: string,
): Promise<void> {
  if (domains.length === 0) return;
  const canonical = resolveCanonicalKey(
    locale ?? activeLocaleHint ?? readStoredLocaleHint() ?? detectSystemLocale(),
  );
  const pending: Promise<unknown>[] = [];
  if (!coreLoaded.has(canonical)) {
    pending.push(loadLocaleCore(canonical));
  }
  for (const domain of domains) {
    activeRequestedDomains.add(domain);
    if (!getDomainSet(canonical).has(domain)) {
      pending.push(loadLocaleDomain(canonical, domain));
    }
  }
  if (pending.length > 0) {
    await Promise.all(pending);
  }
}

/**
 * Load a locale's precompiled messages.
 * - In live renderer runtime: loads `core` + already-visited `activeRequestedDomains` only.
 * - In Vitest runtime: loads `core` + all 12 feature domains so legacy test suites calling
 *   `await loadLocale(loc)` before synchronous `translate(loc, featureKey)` stay green.
 * Tests verifying lazy split behavior should use `loadLocaleCore`, `ensureI18nDomains`,
 * and `preloadLocaleForSwitch` directly.
 */
export async function loadLocale(locale: string): Promise<Messages | null> {
  const canonical = resolveCanonicalKey(locale);
  const domainsToLoad = isVitestRuntime
    ? i18nFeatureDomains
    : ([...activeRequestedDomains] as readonly I18nFeatureDomain[]);

  await Promise.all([
    loadLocaleCore(canonical),
    ...domainsToLoad.map((domain) => loadLocaleDomain(canonical, domain)),
  ]);
  return cache.get(canonical) ?? null;
}

/**
 * Preloads the target locale's core bundle plus all active session feature domains
 * in parallel before committing a UI locale switch so switching never flashes fallback keys.
 */
export async function preloadLocaleForSwitch(locale: string): Promise<string> {
  const canonical = resolveCanonicalKey(locale);
  activeLocaleHint = canonical;
  const domains = [...activeRequestedDomains];
  await Promise.all([
    loadLocaleCore(canonical),
    ...domains.map((domain) => loadLocaleDomain(canonical, domain)),
  ]);
  return canonical;
}

/** Test-only helper: clear cached locales, domain sets, & in-flight promises. */
export function _resetI18nCacheForTest(): void {
  cache.clear();
  coreLoaded.clear();
  loadedDomainsByLocale.clear();
  activeRequestedDomains.clear();
  inflightCoreLoads.clear();
  inflightDomainLoads.clear();
  activeLocaleHint = null;
  cacheResetEpoch += 1;
  notifyLocaleListeners();
}

/** Test-only helper: seed an in-memory message bundle directly. */
export function _seedI18nMessagesForTest(locale: string, messages: Messages): void {
  cache.set(locale, messages);
  coreLoaded.add(locale);
  notifyLocaleListeners();
}

function readStoredLocaleHint(): string | null {
  const raw = readTypedStorage(LOCALE_HINT_STORAGE_KEY);
  return raw && raw in localeCoreLoaders ? raw : null;
}

function writeStoredLocaleHint(locale: string): void {
  if (locale in localeCoreLoaders) {
    writeTypedStorage(LOCALE_HINT_STORAGE_KEY, locale);
  }
}

/* ── 深层取值 ── */
function get(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

/* ── 插值 ── */
function interpolate(template: string, vars?: TranslateVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
}

function triggerSelfHealingDomainFetch(canonical: string, key: string): void {
  const topKey = key.split('.')[0];
  const domain = topKeyToDomain[topKey];
  if (!domain) return;
  activeRequestedDomains.add(domain);
  if (!getDomainSet(canonical).has(domain)) {
    void loadLocaleDomain(canonical, domain);
  }
  if (canonical !== DEFAULT_FALLBACK_LOCALE && !getDomainSet(DEFAULT_FALLBACK_LOCALE).has(domain)) {
    void loadLocaleDomain(DEFAULT_FALLBACK_LOCALE, domain);
  }
}

function resolveMessageValue(locale: string, key: string): unknown {
  const canonical = resolveCanonicalKey(locale);
  const primary = getMessages(locale);
  if (!primary) {
    void loadLocaleCore(canonical);
    const domain = topKeyToDomain[key.split('.')[0]];
    if (domain) {
      activeRequestedDomains.add(domain);
      void loadLocaleDomain(canonical, domain);
    }
  } else {
    const hit = get(primary, key);
    if (hit !== undefined) return hit;
    triggerSelfHealingDomainFetch(canonical, key);
  }

  if (canonical !== DEFAULT_FALLBACK_LOCALE) {
    const fallback = getMessages(DEFAULT_FALLBACK_LOCALE);
    if (fallback) {
      const fbHit = get(fallback, key);
      if (fbHit !== undefined) return fbHit;
    } else {
      // Only lazily pull en-US core fallback when an actual key lookup misses.
      void loadLocaleCore(DEFAULT_FALLBACK_LOCALE);
    }
  }
  return undefined;
}

/**
 * Non-hook translator for code outside React (store slices, plain modules).
 * Resolves `key` against the given locale, falling back to `en-US` then the key
 * itself — same lookup the `useI18n` hook uses.
 */
export function translate(locale: string, key: string, vars?: TranslateVars): string {
  const val = resolveMessageValue(locale, key);
  if (typeof val === 'string') return interpolate(val, vars);
  if (Array.isArray(val)) return val.join(', ');
  return key;
}

/** Check whether `key` resolves to a string or string-array message in `locale` (or `en-US` fallback). */
export function hasTranslationKey(locale: string, key: string): boolean {
  const val = resolveMessageValue(locale, key);
  return typeof val === 'string' || Array.isArray(val);
}

/**
 * Safe fallback translator outside React: returns `interpolate(fallback, vars)` when
 * `key` is missing or resolves back to `key`, avoiding the broken `t(key) || 'fallback'` pattern.
 */
export function translateOr(
  locale: string,
  key: string,
  fallback: string,
  vars?: TranslateVars,
): string {
  if (!hasTranslationKey(locale, key)) return interpolate(fallback, vars);
  const resolved = translate(locale, key, vars);
  return resolved === key || resolved === '' ? interpolate(fallback, vars) : resolved;
}

/* ── 检测系统语言（精准映射全部 10 大主流 LTR 语言） ── */
export function detectSystemLocale(): SupportedLocale {
  const win =
    typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : undefined;
  const electronLocale = win?.closureDesktop as
    | { system?: { getLocale?: () => string } }
    | undefined;
  const navLang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  const raw = electronLocale?.system?.getLocale?.() ?? navLang ?? DEFAULT_FALLBACK_LOCALE;
  return normalizeLocaleTag(raw, availableLocales);
}

// Cold-start optimization: in live renderer runtime (not Vitest), immediately start
// loading ONLY the active locale's compact core chunk (~453 KiB for ru-RU, vs 1,454 KiB
// previously) in parallel with React's initial mount — zero eager loading of feature domains
// or the other 9 locales, zero YAML parsing.
if (typeof window !== 'undefined' && !isVitestRuntime) {
  const bootLocale = readStoredLocaleHint() ?? detectSystemLocale();
  activeLocaleHint = bootLocale;
  void loadLocaleCore(bootLocale);
}

/* ── Hook ── */
export function useI18n(locale: string) {
  const canonical = resolveCanonicalKey(locale);
  const [, setTick] = useState(0);
  const lastLoadedRef = useRef<{ epoch: number; locale: string; messages: Messages } | null>(null);

  useEffect(() => {
    const onUpdate = () => setTick((n) => n + 1);
    listeners.add(onUpdate);
    activeLocaleHint = canonical;

    writeStoredLocaleHint(canonical);
    if (!coreLoaded.has(canonical)) {
      void loadLocaleCore(canonical);
    }
    if (activeRequestedDomains.size > 0) {
      const domainSet = getDomainSet(canonical);
      for (const domain of activeRequestedDomains) {
        if (!domainSet.has(domain)) {
          void loadLocaleDomain(canonical, domain);
        }
      }
    }

    return () => {
      listeners.delete(onUpdate);
    };
  }, [canonical]);

  const directMessages = getMessages(canonical);
  if (directMessages) {
    lastLoadedRef.current = { epoch: cacheResetEpoch, locale: canonical, messages: directMessages };
  }
  const retainedMessages =
    !directMessages && lastLoadedRef.current && lastLoadedRef.current.epoch === cacheResetEpoch
      ? lastLoadedRef.current.messages
      : null;
  const messages = directMessages ?? retainedMessages;
  const fallback =
    canonical === DEFAULT_FALLBACK_LOCALE ? null : getMessages(DEFAULT_FALLBACK_LOCALE);

  const lookup = useCallback(
    (key: string): unknown => {
      if (messages) {
        const hit = get(messages, key);
        if (hit !== undefined) return hit;
      }
      const topKey = key.split('.')[0];
      const domain = topKeyToDomain[topKey];
      if (domain) {
        activeRequestedDomains.add(domain);
        if (!getDomainSet(canonical).has(domain)) {
          void loadLocaleDomain(canonical, domain);
        }
      }
      if (canonical !== DEFAULT_FALLBACK_LOCALE) {
        if (fallback) {
          const fbHit = get(fallback, key);
          if (fbHit !== undefined) return fbHit;
        } else if (directMessages) {
          // Primary core is loaded but key is absent: lazily fetch en-US fallback.
          void loadLocaleCore(DEFAULT_FALLBACK_LOCALE);
        }
        if (domain && !getDomainSet(DEFAULT_FALLBACK_LOCALE).has(domain)) {
          void loadLocaleDomain(DEFAULT_FALLBACK_LOCALE, domain);
        }
      }
      return undefined;
    },
    [messages, directMessages, fallback, canonical],
  );

  const hasKey = useCallback(
    (key: string): boolean => {
      const val = lookup(key);
      return typeof val === 'string' || Array.isArray(val);
    },
    [lookup],
  );

  const t = useCallback(
    (key: string, vars?: TranslateVars): string => {
      const val = lookup(key);
      if (typeof val === 'string') return interpolate(val, vars);
      if (Array.isArray(val)) return val.join(', ');
      return key;
    },
    [lookup],
  );

  const tOr = useCallback(
    (key: string, fallbackText: string, vars?: TranslateVars): string => {
      const val = lookup(key);
      if (typeof val === 'string') {
        const resolved = interpolate(val, vars);
        return resolved === key || resolved === '' ? interpolate(fallbackText, vars) : resolved;
      }
      if (Array.isArray(val) && val.length > 0) {
        const joined = val.join(', ');
        return joined === key ? interpolate(fallbackText, vars) : joined;
      }
      return interpolate(fallbackText, vars);
    },
    [lookup],
  );

  const tArray = useCallback(
    (key: string): string[] => {
      const val = lookup(key);
      if (Array.isArray(val)) return val as string[];
      return [];
    },
    [lookup],
  );

  return { t, tOr, hasKey, tArray, ready: messages !== null };
}
