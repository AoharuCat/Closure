import { AlertBanner } from '../feedback';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';

export interface EnhancedRuntimeErrorBannerProps {
  onRetry?: () => void;
  onDismiss?: () => void;
  compact?: boolean;
  locale?: string;
  className?: string;
}

/**
 * Visible error banner when enhanced runtime state fails to read from host IPC.
 * Thin wrapper over the unified `<AlertBanner>` primitive.
 */
export function EnhancedRuntimeErrorBanner({
  onRetry,
  onDismiss,
  compact = false,
  locale,
  className,
}: EnhancedRuntimeErrorBannerProps) {
  const storeLocale = useAppStore(
    (s) => (s as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN',
  );
  const activeLocale = locale ?? storeLocale;
  const { t } = useI18n(activeLocale);

  return (
    <AlertBanner
      intent="error"
      role="alert"
      compact={compact}
      locale={activeLocale}
      className={className}
      data-testid="enhanced-runtime-error"
      onDismiss={onDismiss}
      action={
        onRetry
          ? {
              label: t('enhancedRuntime.actions.retryRead'),
              onClick: onRetry,
              appearance: 'subtle',
            }
          : undefined
      }
    >
      {t('enhancedRuntime.errors.read-failed')}
    </AlertBanner>
  );
}
