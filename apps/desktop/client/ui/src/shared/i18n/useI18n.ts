/// <reference path="./virtual-i18n.d.ts" />
import { useCallback, useEffect, useRef, useState } from 'react';
import { availableLocales as manifestLocales, localeLoaders } from 'virtual:closure-i18n/manifest';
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
  type LocaleMeta,
  type SupportedLocale,
};

/** Available locales discovered from `i18n/<locale>/*.yaml` at compile time. */
export const availableLocales: readonly string[] = manifestLocales;

export type Messages = Record<string, unknown>;
export type TranslateVars = Record<string, string | number>;

const LOCALE_HINT_STORAGE_KEY = STORAGE_KEYS.localeHint;

const cache = new Map<string, Messages>();
const inflightLoads = new Map<string, Promise<Messages | null>>();
const listeners = new Set<() => void>();
let cacheResetEpoch = 0;

function notifyLocaleListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Never let one subscriber break others.
    }
  }
}

function resolveCanonicalKey(locale: string): string {
  if (locale in localeLoaders) return locale;
  const normalized = normalizeLocaleTag(locale, availableLocales);
  return normalized in localeLoaders ? normalized : DEFAULT_FALLBACK_LOCALE;
}

function getMessages(locale: string): Messages | null {
  if (cache.has(locale)) return cache.get(locale) ?? null;
  const canonical = resolveCanonicalKey(locale);
  return cache.get(canonical) ?? null;
}

/** Whether `locale`'s precompiled JSON bundle is already resident in memory. */
export function isLocaleLoaded(locale: string): boolean {
  return getMessages(locale) !== null;
}

/** Return the list of locale codes currently cached in memory. */
export function getLoadedLocales(): string[] {
  return [...cache.keys()];
}

/**
 * Lazily load a single locale's precompiled JSON chunk and cache it in memory.
 * Concurrent calls for the same locale share one in-flight dynamic import.
 */
export async function loadLocale(locale: string): Promise<Messages | null> {
  const canonical = resolveCanonicalKey(locale);
  const existing = cache.get(canonical);
  if (existing) return existing;

  const inflight = inflightLoads.get(canonical);
  if (inflight) return inflight;

  const loader = localeLoaders[canonical];
  if (!loader) return null;

  const promise = loader()
    .then((mod: { default?: Messages } | Messages) => {
      const messages = ('default' in mod && mod.default ? mod.default : mod) as Messages;
      if (messages && typeof messages === 'object') {
        cache.set(canonical, messages);
        notifyLocaleListeners();
        return messages;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inflightLoads.delete(canonical);
    });

  inflightLoads.set(canonical, promise);
  return promise;
}

/**
 * Preloads the target locale chunk before committing a UI locale transition so
 * switching languages never flashes the English fallback bundle mid-transition.
 */
export async function preloadLocaleForSwitch(locale: string): Promise<string> {
  const canonical = resolveCanonicalKey(locale);
  if (!cache.has(canonical)) {
    await loadLocale(canonical);
  }
  return canonical;
}

/** Test-only helper: clear cached locales & in-flight promises to verify cold lazy loading. */
export function _resetI18nCacheForTest(): void {
  cache.clear();
  inflightLoads.clear();
  cacheResetEpoch += 1;
  notifyLocaleListeners();
}

/** Test-only helper: seed an in-memory message bundle directly. */
export function _seedI18nMessagesForTest(locale: string, messages: Messages): void {
  cache.set(locale, messages);
  notifyLocaleListeners();
}

function readStoredLocaleHint(): string | null {
  const raw = readTypedStorage(LOCALE_HINT_STORAGE_KEY);
  return raw && raw in localeLoaders ? raw : null;
}

function writeStoredLocaleHint(locale: string): void {
  if (locale in localeLoaders) {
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

function resolveMessageValue(locale: string, key: string): unknown {
  const primary = getMessages(locale);
  if (!primary) {
    void loadLocale(locale);
  } else {
    const hit = get(primary, key);
    if (hit !== undefined) return hit;
  }

  const canonical = resolveCanonicalKey(locale);
  if (canonical !== DEFAULT_FALLBACK_LOCALE) {
    const fallback = getMessages(DEFAULT_FALLBACK_LOCALE);
    if (fallback) {
      return get(fallback, key);
    }
    // Only lazily pull en-US fallback when an actual key lookup misses.
    void loadLocale(DEFAULT_FALLBACK_LOCALE);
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
// loading ONLY the single active locale (stored hint or OS locale) in parallel with
// React's initial mount — zero eager loading of the other 9 locales, zero YAML parsing.
const isVitestRuntime = typeof process !== 'undefined' && Boolean(process.env?.VITEST);

if (typeof window !== 'undefined' && !isVitestRuntime) {
  const bootLocale = readStoredLocaleHint() ?? detectSystemLocale();
  void loadLocale(bootLocale);
}

/* ── Hook ── */
export function useI18n(locale: string) {
  const canonical = resolveCanonicalKey(locale);
  const [, setTick] = useState(0);
  const lastLoadedRef = useRef<{ epoch: number; locale: string; messages: Messages } | null>(null);

  useEffect(() => {
    const onUpdate = () => setTick((n) => n + 1);
    listeners.add(onUpdate);

    writeStoredLocaleHint(canonical);
    if (!cache.has(canonical)) {
      void loadLocale(canonical);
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
      if (canonical !== DEFAULT_FALLBACK_LOCALE) {
        if (fallback) return get(fallback, key);
        if (directMessages) {
          // Primary is loaded but key is absent: lazily fetch en-US fallback.
          void loadLocale(DEFAULT_FALLBACK_LOCALE);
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
