import { m, type Transition } from 'motion/react';
import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { Button, FluentIcon, type FluentIconName } from '../fluent';
import { useMotionFeaturesReady, useReducedMotion } from '../motion';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import type { AlertBannerAction } from './AlertBanner';
import './feedback.css';

export type InlineNoticeIntent = 'info' | 'warning' | 'success' | 'neutral';

export interface InlineNoticeProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** Subtle semantic tone (`info` | `warning` | `success` | `neutral`, default `'info'`). */
  intent?: InlineNoticeIntent;
  /** Optional custom icon override; defaults to the semantic Fluent icon for `intent`. */
  iconName?: FluentIconName;
  /** Optional custom leading icon element; pass `null` or `false` to omit the leading icon completely. */
  icon?: ReactNode | null;
  /** Optional short title rendered inline before the body. */
  title?: ReactNode;
  /** Notice message body (rendered at 12px `--on-surface-variant`, never `--outline`). */
  children: ReactNode;
  /** Optional single Fluent action button. */
  action?: AlertBannerAction;
  /** Optional dismiss handler; renders a compact Fluent dismiss button. */
  onDismiss?: () => void;
  /** Accessible label for the dismiss button (defaults to localized `fluent.close`). */
  dismissLabel?: string;
  /** Compact density for tight cards or drawers. */
  compact?: boolean;
  /** Enable spring enter/exit animation via `motion/react` `m.div` (default `true`, skipped in reduced motion). */
  animated?: boolean;
  /** Optional explicit locale override for the default dismiss label. */
  locale?: string;
}

const INTENT_ICON: Record<InlineNoticeIntent, FluentIconName> = {
  info: 'info',
  warning: 'warning',
  success: 'check',
  neutral: 'info',
};

const NOTICE_SPRING: Transition = {
  type: 'spring',
  stiffness: 460,
  damping: 36,
  mass: 0.7,
};

/**
 * Lightweight non-blocking inline notice strip (`1px --border-subtle`, `--radius-md`,
 * `12px --on-surface-variant` body, `14px` FluentIcon). Supports light spring
 * enter/exit via `m.div` under `LazyMotion strict`, falling back cleanly in reduced motion.
 */
export function InlineNotice({
  intent = 'info',
  iconName,
  icon,
  title,
  children,
  action,
  onDismiss,
  dismissLabel,
  compact = false,
  animated = true,
  locale,
  className,
  role,
  style,
  id,
  'aria-label': ariaLabel,
  'aria-live': ariaLive,
  ...rest
}: InlineNoticeProps) {
  const reduced = useReducedMotion();
  const motionReady = useMotionFeaturesReady();
  const [animateOnMount] = useState(motionReady);
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale ?? storeLocale);

  const resolvedDismissLabel = dismissLabel ?? t('fluent.close');
  const resolvedRole = role ?? (intent === 'warning' ? 'status' : 'note');
  const classes = [
    'closure-inline-notice',
    `closure-inline-notice--${intent}`,
    compact ? 'closure-inline-notice--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const content = (
    <>
      {icon === null || icon === false ? null : (
        <span className="closure-inline-notice__icon" aria-hidden="true">
          {icon !== undefined ? icon : <FluentIcon name={iconName ?? INTENT_ICON[intent]} />}
        </span>
      )}
      <div className="closure-inline-notice__body">
        {title ? <span className="closure-inline-notice__title">{title}</span> : null}
        <span className="closure-inline-notice__text">{children}</span>
      </div>
      {(action || onDismiss) && (
        <div className="closure-inline-notice__actions">
          {action && (
            <Button
              appearance={action.appearance ?? 'subtle'}
              size="small"
              icon={action.icon}
              disabled={action.disabled}
              data-testid={action['data-testid']}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
          )}
          {onDismiss && (
            <Button
              appearance="transparent"
              size="small"
              icon={<FluentIcon name="close" />}
              aria-label={resolvedDismissLabel}
              onClick={onDismiss}
            />
          )}
        </div>
      )}
    </>
  );

  if (!animated || reduced || !animateOnMount) {
    return (
      <div
        {...rest}
        id={id}
        role={resolvedRole}
        aria-label={ariaLabel}
        aria-live={ariaLive}
        style={style}
        className={classes}
        data-notice-intent={intent}
      >
        {content}
      </div>
    );
  }

  return (
    <m.div
      id={id}
      role={resolvedRole}
      aria-label={ariaLabel}
      aria-live={ariaLive}
      style={style}
      className={classes}
      data-notice-intent={intent}
      data-testid={(rest as Record<string, unknown>)['data-testid'] as string | undefined}
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={NOTICE_SPRING}
    >
      {content}
    </m.div>
  );
}
