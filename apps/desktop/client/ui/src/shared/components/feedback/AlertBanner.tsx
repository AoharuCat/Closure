import { m } from 'motion/react';
import { useState, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  type ButtonProps,
  type MessageBarProps,
} from '../fluent';
import { SPRING_SNAPPY, useMotionFeaturesReady, useReducedMotion } from '../motion';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import './feedback.css';

export type AlertBannerIntent = NonNullable<MessageBarProps['intent']>;

export interface AlertBannerAction {
  label: string;
  onClick: () => void;
  appearance?: ButtonProps['appearance'];
  icon?: ReactElement;
  disabled?: boolean;
  'data-testid'?: string;
}

export interface AlertBannerProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** Semantic severity mapped directly to Fluent `MessageBar` (`info` | `warning` | `error` | `success`). */
  intent?: AlertBannerIntent;
  /** Optional bold lead-in title rendered inside `<MessageBarTitle>`. */
  title?: ReactNode;
  /** Main message body. */
  children: ReactNode;
  /** Convenience single Fluent action button. */
  action?: AlertBannerAction;
  /** Multiple Fluent action buttons rendered inside `<MessageBarActions>`. */
  actions?: readonly AlertBannerAction[];
  /** Extra custom Fluent action nodes appended inside `<MessageBarActions>`. */
  extraActions?: ReactNode;
  /** Optional dismiss handler; renders a Fluent dismiss button in `containerAction`. */
  onDismiss?: () => void;
  /** Accessible label for the dismiss button (defaults to localized `fluent.close`). */
  dismissLabel?: string;
  /** Compact padding density for narrow sidebars or embedded cards. */
  compact?: boolean;
  /** Optional explicit locale override for the default dismiss label. */
  locale?: string;
  /** Optional politeness override forwarded to Fluent `MessageBar`. */
  politeness?: MessageBarProps['politeness'];
  /** Enable spring enter/exit animation via `motion/react` `m.div` (default `true`, skipped in reduced motion). */
  animated?: boolean;
}

/**
 * Application-wide unified alert/error/warning banner backed by Fluent v9 `<MessageBar layout="multiline">`.
 * Prevents narrow-column (36px) body collapse via `.closure-alert-banner.fui-MessageBar`
 * flex-column wrapping and enforces Fluent `<Button size="small">` for all actions.
 */
export function AlertBanner({
  intent = 'info',
  title,
  children,
  action,
  actions,
  extraActions,
  onDismiss,
  dismissLabel,
  compact = false,
  locale,
  politeness,
  animated = true,
  className,
  role,
  ...rest
}: AlertBannerProps) {
  const reduced = useReducedMotion();
  const motionReady = useMotionFeaturesReady();
  const [animateOnMount] = useState(motionReady);
  const storeLocale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale ?? storeLocale);

  const actionList: AlertBannerAction[] = [...(action ? [action] : []), ...(actions ?? [])];
  const hasActions = actionList.length > 0 || Boolean(extraActions) || Boolean(onDismiss);
  const resolvedDismissLabel = dismissLabel ?? t('fluent.close');
  const resolvedRole =
    role ??
    (politeness === 'polite'
      ? 'status'
      : politeness === 'assertive'
        ? 'alert'
        : intent === 'error' || intent === 'warning'
          ? 'alert'
          : 'status');

  const classes = [
    'closure-alert-banner',
    `closure-alert-banner--${intent}`,
    compact ? 'closure-alert-banner--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const banner = (
    <MessageBar
      {...rest}
      intent={intent}
      layout="multiline"
      politeness={politeness}
      role={resolvedRole}
      className={classes}
    >
      <MessageBarBody className="closure-alert-banner__body">
        {title ? (
          <MessageBarTitle className="closure-alert-banner__title">{title}</MessageBarTitle>
        ) : null}
        <span className="closure-alert-banner__content">{children}</span>
      </MessageBarBody>
      {hasActions && (
        <MessageBarActions
          className="closure-alert-banner__actions"
          containerAction={
            onDismiss ? (
              <Button
                appearance="transparent"
                size="small"
                icon={<FluentIcon name="close" />}
                aria-label={resolvedDismissLabel}
                onClick={onDismiss}
              />
            ) : undefined
          }
        >
          {actionList.map((item, idx) => (
            <Button
              key={`${item.label}-${idx}`}
              appearance={item.appearance ?? (idx === 0 ? 'secondary' : 'subtle')}
              size="small"
              icon={item.icon}
              disabled={item.disabled}
              data-testid={item['data-testid']}
              onClick={item.onClick}
            >
              {item.label}
            </Button>
          ))}
          {extraActions}
        </MessageBarActions>
      )}
    </MessageBar>
  );

  if (!animated || reduced || !animateOnMount) {
    return banner;
  }

  return (
    <m.div
      className="closure-alert-banner__motion"
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={SPRING_SNAPPY}
    >
      {banner}
    </m.div>
  );
}
