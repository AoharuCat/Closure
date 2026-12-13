import { translate } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';

let lastSandboxReadonlyToastAt = 0;

export function isSandboxShowcaseMeta(project: unknown): boolean {
  if (!project || typeof project !== 'object') return false;
  return Boolean((project as { isSandboxShowcase?: boolean }).isSandboxShowcase);
}

export function notifySandboxReadonly(locale?: string | null): void {
  const now = Date.now();
  if (now - lastSandboxReadonlyToastAt < 1800) return;
  lastSandboxReadonlyToastAt = now;
  const activeLocale = typeof locale === 'string' && locale.trim() ? locale : 'zh-CN';
  useToastStore
    .getState()
    .showToast(translate(activeLocale, 'guide.tour.sandboxReadonlyToast'), 'info');
}
