import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';

/** Translator for default panel copy (`panel.*` keys, shared/i18n/<locale>/panel.yaml). */
export function usePanelI18n() {
  const locale = useAppStore((s) => s.resolvedLocale);
  return useI18n(locale).t;
}
