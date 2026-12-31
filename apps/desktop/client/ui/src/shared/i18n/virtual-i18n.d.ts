declare module 'virtual:closure-i18n/manifest' {
  import type { I18nFeatureDomain } from './domains';

  export const availableLocales: readonly string[];
  export const i18nFeatureDomains: readonly I18nFeatureDomain[];
  export const topKeyToDomain: Readonly<Record<string, I18nFeatureDomain>>;
  export const localeCoreLoaders: Readonly<
    Record<string, () => Promise<{ default: Record<string, unknown> }>>
  >;
  export const localeDomainLoaders: Readonly<
    Record<
      string,
      Readonly<Record<I18nFeatureDomain, () => Promise<{ default: Record<string, unknown> }>>>
    >
  >;
}

declare module 'virtual:closure-i18n/locale/*' {
  const messages: Record<string, unknown>;
  export default messages;
}
