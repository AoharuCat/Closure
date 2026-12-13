declare module 'virtual:closure-i18n/manifest' {
  export const availableLocales: readonly string[];
  export const localeLoaders: Readonly<
    Record<string, () => Promise<{ default: Record<string, unknown> }>>
  >;
}

declare module 'virtual:closure-i18n/locale/*' {
  const messages: Record<string, unknown>;
  export default messages;
}
