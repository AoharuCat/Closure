/**
 * Authoritative 10-locale LTR registry for Closure 0.5.0+
 *
 * Single source of truth for locale codes, native display names, BCP-47 tags,
 * system-locale detection, and AI collaboration language directives.
 */

export const SUPPORTED_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export interface LocaleMeta {
  readonly code: SupportedLocale;
  readonly nativeName: string;
  /** Compact 2–4 char badge label for tight chrome (e.g. onboarding modal header). */
  readonly shortLabel: string;
  readonly englishName: string;
  readonly bcp47: string;
  readonly dir: 'ltr';
  readonly htmlLang: string;
  /** Primary language label used in AI collaboration language directives. */
  readonly aiLanguageName: string;
}

export const LOCALE_REGISTRY: readonly LocaleMeta[] = Object.freeze([
  {
    code: 'zh-CN',
    nativeName: '简体中文',
    shortLabel: '简中',
    englishName: 'Simplified Chinese',
    bcp47: 'zh-Hans-CN',
    dir: 'ltr',
    htmlLang: 'zh-CN',
    aiLanguageName: 'Simplified Chinese (简体中文)',
  },
  {
    code: 'zh-TW',
    nativeName: '繁體中文',
    shortLabel: '繁中',
    englishName: 'Traditional Chinese',
    bcp47: 'zh-Hant-TW',
    dir: 'ltr',
    htmlLang: 'zh-TW',
    aiLanguageName: 'Traditional Chinese (繁體中文)',
  },
  {
    code: 'en-US',
    nativeName: 'English',
    shortLabel: 'EN',
    englishName: 'English',
    bcp47: 'en-US',
    dir: 'ltr',
    htmlLang: 'en-US',
    aiLanguageName: 'English',
  },
  {
    code: 'ja-JP',
    nativeName: '日本語',
    shortLabel: '日本語',
    englishName: 'Japanese',
    bcp47: 'ja-JP',
    dir: 'ltr',
    htmlLang: 'ja-JP',
    aiLanguageName: 'Japanese (日本語)',
  },
  {
    code: 'ko-KR',
    nativeName: '한국어',
    shortLabel: '한국어',
    englishName: 'Korean',
    bcp47: 'ko-KR',
    dir: 'ltr',
    htmlLang: 'ko-KR',
    aiLanguageName: 'Korean (한국어)',
  },
  {
    code: 'es-ES',
    nativeName: 'Español',
    shortLabel: 'ES',
    englishName: 'Spanish',
    bcp47: 'es-ES',
    dir: 'ltr',
    htmlLang: 'es-ES',
    aiLanguageName: 'Spanish (Español)',
  },
  {
    code: 'fr-FR',
    nativeName: 'Français',
    shortLabel: 'FR',
    englishName: 'French',
    bcp47: 'fr-FR',
    dir: 'ltr',
    htmlLang: 'fr-FR',
    aiLanguageName: 'French (Français)',
  },
  {
    code: 'de-DE',
    nativeName: 'Deutsch',
    shortLabel: 'DE',
    englishName: 'German',
    bcp47: 'de-DE',
    dir: 'ltr',
    htmlLang: 'de-DE',
    aiLanguageName: 'German (Deutsch)',
  },
  {
    code: 'pt-BR',
    nativeName: 'Português (Brasil)',
    shortLabel: 'PT',
    englishName: 'Portuguese (Brazil)',
    bcp47: 'pt-BR',
    dir: 'ltr',
    htmlLang: 'pt-BR',
    aiLanguageName: 'Brazilian Portuguese (Português do Brasil)',
  },
  {
    code: 'ru-RU',
    nativeName: 'Русский',
    shortLabel: 'RU',
    englishName: 'Russian',
    bcp47: 'ru-RU',
    dir: 'ltr',
    htmlLang: 'ru-RU',
    aiLanguageName: 'Russian (Русский)',
  },
]);

export const DEFAULT_FALLBACK_LOCALE: SupportedLocale = 'en-US';

const LOCALE_META_MAP = new Map<string, LocaleMeta>(
  LOCALE_REGISTRY.map((entry) => [entry.code, entry]),
);

const LOCALE_LOWER_MAP = new Map<string, SupportedLocale>(
  LOCALE_REGISTRY.map((entry) => [entry.code.toLowerCase(), entry.code]),
);

export function isSupportedLocale(locale: string): locale is SupportedLocale {
  return LOCALE_META_MAP.has(locale);
}

export function getLocaleMeta(locale: string): LocaleMeta {
  const normalized = normalizeLocaleTag(locale);
  return LOCALE_META_MAP.get(normalized) ?? LOCALE_META_MAP.get(DEFAULT_FALLBACK_LOCALE)!;
}

export function isChineseLocale(locale: string): boolean {
  const normalized = normalizeLocaleTag(locale);
  return normalized === 'zh-CN' || normalized === 'zh-TW';
}

export function isEnglishLocale(locale: string): boolean {
  return normalizeLocaleTag(locale) === 'en-US';
}

/**
 * Normalize an arbitrary OS/browser BCP-47 locale tag (e.g. `zh-Hant-HK`, `pt`, `ja`,
 * `es-MX`, `fr_CA`, `de-AT`, `ru`) into one of the 10 supported Closure locales.
 *
 * When `available` is provided, guarantees the returned locale exists in `available`
 * (falling back to `en-US` if present, else the first available locale).
 */
export function normalizeLocaleTag(
  raw: string | null | undefined,
  available?: readonly string[],
): SupportedLocale {
  const pickIfAvailable = (candidate: SupportedLocale): SupportedLocale => {
    if (!available || available.length === 0) return candidate;
    if (available.includes(candidate)) return candidate;
    if (available.includes(DEFAULT_FALLBACK_LOCALE)) return DEFAULT_FALLBACK_LOCALE;
    const first = available[0];
    return isSupportedLocale(first) ? first : DEFAULT_FALLBACK_LOCALE;
  };

  if (!raw || typeof raw !== 'string') {
    return pickIfAvailable(DEFAULT_FALLBACK_LOCALE);
  }
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned) {
    return pickIfAvailable(DEFAULT_FALLBACK_LOCALE);
  }

  const lower = cleaned.toLowerCase();
  const exact = LOCALE_LOWER_MAP.get(lower);
  if (exact) {
    return pickIfAvailable(exact);
  }

  const segments = lower.split('-').filter(Boolean);
  const primary = segments[0];

  if (primary === 'zh') {
    const isTraditional = segments.some(
      (seg) => seg === 'hant' || seg === 'tw' || seg === 'hk' || seg === 'mo',
    );
    return pickIfAvailable(isTraditional ? 'zh-TW' : 'zh-CN');
  }

  switch (primary) {
    case 'en':
      return pickIfAvailable('en-US');
    case 'ja':
      return pickIfAvailable('ja-JP');
    case 'ko':
      return pickIfAvailable('ko-KR');
    case 'es':
      return pickIfAvailable('es-ES');
    case 'fr':
      return pickIfAvailable('fr-FR');
    case 'de':
      return pickIfAvailable('de-DE');
    case 'pt':
      return pickIfAvailable('pt-BR');
    case 'ru':
      return pickIfAvailable('ru-RU');
    default:
      return pickIfAvailable(DEFAULT_FALLBACK_LOCALE);
  }
}

/**
 * Build a concise, unambiguous AI collaboration language directive for prompts
 * when the user switches interface language or authors in a target manuscript language.
 *
 * Future-proofed for 0.6.0+ multi-language authoring / cross-language translation:
 * supports separating UI collaboration language (`uiLocale`) from manuscript writing
 * language (`projectLanguage`, e.g. from `project.yaml`).
 */
export function buildAiCollaborationLanguageDirective(
  uiLocale: string,
  projectLanguage?: string | null,
): string {
  const uiMeta = getLocaleMeta(uiLocale);
  const normalizedProject =
    typeof projectLanguage === 'string' && projectLanguage.trim().length > 0
      ? normalizeLocaleTag(projectLanguage)
      : null;

  if (normalizedProject && normalizedProject !== uiMeta.code) {
    const projectMeta = getLocaleMeta(normalizedProject);
    return [
      `[Collaboration Language] Communicate with the author (explanations, planning, feedback, tool summaries) in ${uiMeta.aiLanguageName} [${uiMeta.code}].`,
      `Write and revise novel manuscript prose, dialogue, and chapter drafts in ${projectMeta.aiLanguageName} [${projectMeta.code}] unless the author explicitly requests another language.`,
    ].join(' ');
  }

  return `[Collaboration Language] Communicate with the author and generate creative writing assistance in ${uiMeta.aiLanguageName} [${uiMeta.code}] unless the author or manuscript explicitly uses another language.`;
}
