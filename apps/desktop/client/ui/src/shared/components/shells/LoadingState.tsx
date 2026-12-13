import { memo, type HTMLAttributes, type ReactNode } from 'react';
import { SkeletonItem, Spinner } from '../fluent';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import './shells.css';

export type LoadingStateVariant = 'skeleton' | 'spinner' | 'inline';
export type LoadingStateSize = 'compact' | 'default';

export interface LoadingStateProps extends HTMLAttributes<HTMLDivElement> {
  variant?: LoadingStateVariant;
  size?: LoadingStateSize;
  /** Accessible status label (and visible caption for spinner/inline variants). Defaults to `panel.loading`. */
  label?: string;
  /** Optional secondary description line (spinner/skeleton variants). */
  description?: ReactNode;
  /** Skeleton row count when `variant="skeleton"` (default 4). */
  rows?: number;
  /** Render two skeleton lines per row (default false). */
  twoLine?: boolean;
  /** Show leading avatar/icon placeholder per skeleton row (default true). */
  showIconPlaceholder?: boolean;
}

const SKELETON_WIDTHS = ['82%', '68%', '90%', '58%', '76%', '64%'] as const;

/**
 * Unified loading / skeleton state primitive (W4A):
 * - Uses Fluent `<Spinner>` / `<SkeletonItem>` with `role="status"` and `aria-busy="true"`
 * - Zero painted Emoji, readable typography (>= 12px), compact & default densities
 */
export const LoadingState = memo(function LoadingState({
  variant = 'skeleton',
  size = 'default',
  label,
  description,
  rows = 4,
  twoLine = false,
  showIconPlaceholder = true,
  className,
  ...rest
}: LoadingStateProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const resolvedLabel = label ?? t('panel.loading');
  const count = Math.max(1, Math.min(12, Math.floor(rows)));

  if (variant === 'inline') {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={resolvedLabel}
        {...rest}
        className={['closure-loading-state', 'closure-loading-state--inline', className]
          .filter(Boolean)
          .join(' ')}
      >
        <Spinner size="tiny" />
        <span className="closure-loading-state__label">{resolvedLabel}</span>
      </div>
    );
  }

  if (variant === 'spinner') {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={resolvedLabel}
        {...rest}
        className={[
          'closure-loading-state',
          'closure-loading-state--spinner',
          size === 'compact' ? 'closure-loading-state--compact' : '',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <Spinner size={size === 'compact' ? 'small' : 'medium'} />
        <span className="closure-loading-state__label">{resolvedLabel}</span>
        {description && <p className="closure-loading-state__description">{description}</p>}
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={resolvedLabel}
      {...rest}
      className={[
        'closure-loading-state',
        size === 'compact' ? 'closure-loading-state--compact' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="closure-loading-state__skeleton-list" aria-hidden="true">
        {Array.from({ length: count }, (_, idx) => (
          <div key={idx} className="closure-loading-state__skeleton-row">
            {showIconPlaceholder && (
              <SkeletonItem shape="circle" size={size === 'compact' ? 20 : 28} />
            )}
            <div className="closure-loading-state__skeleton-lines">
              <SkeletonItem
                shape="rectangle"
                style={{
                  width: SKELETON_WIDTHS[idx % SKELETON_WIDTHS.length],
                  height: size === 'compact' ? '12px' : '14px',
                }}
              />
              {twoLine && (
                <SkeletonItem
                  shape="rectangle"
                  style={{
                    width: '48%',
                    height: '11px',
                  }}
                />
              )}
            </div>
          </div>
        ))}
      </div>
      {description && <p className="closure-loading-state__description">{description}</p>}
    </div>
  );
});
