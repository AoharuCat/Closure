import type { HTMLAttributes, ReactNode } from 'react';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
} from '../fluent';
import { EmptyState, type EmptyStateProps } from '../EmptyState';
import { usePanelI18n } from './usePanelI18n';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/* ── PanelLoading ─────────────────────────────────────────────────────────── */

export type PanelLoadingProps = HTMLAttributes<HTMLDivElement> & {
  /** Skeleton row count (default 4). */
  rows?: number;
  /** Accessible status label (default: t('panel.loading')). */
  label?: string;
  /** Two-line skeleton rows. */
  twoLine?: boolean;
};

/** Skeleton rows with the shared `closure-shimmer` sweep; announced as a busy status. */
export function PanelLoading({
  rows = 4,
  label,
  twoLine = false,
  className,
  ...rest
}: PanelLoadingProps) {
  const t = usePanelI18n();
  const count = Math.max(1, Math.floor(rows));
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label ?? t('panel.loading')}
      {...rest}
      className={cx('closure-panel-loading', className)}
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="closure-panel-loading__row" aria-hidden="true">
          <span className="closure-panel-skeleton closure-panel-skeleton--icon" />
          <span className="closure-panel-loading__lines">
            <span
              className="closure-panel-skeleton closure-panel-skeleton--line"
              style={{ width: `${88 - (i % 3) * 16}%` }}
            />
            {twoLine && (
              <span className="closure-panel-skeleton closure-panel-skeleton--line closure-panel-skeleton--short" />
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

/* ── PanelEmpty ───────────────────────────────────────────────────────────── */

export type PanelEmptyProps = EmptyStateProps;
/** Panel empty state = shared `EmptyState` (compact by default for side panels). */
export function PanelEmpty({ size = 'compact', className, ...rest }: PanelEmptyProps) {
  return <EmptyState size={size} {...rest} className={cx('closure-panel-empty', className)} />;
}

/* ── PanelError ───────────────────────────────────────────────────────────── */

export type PanelErrorProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  /** Headline (default: t('panel.errorTitle')). */
  title?: ReactNode;
  /** Error detail shown in the message body. */
  message?: ReactNode;
  /** Shows a retry button when provided. */
  onRetry?: () => void;
  /** Retry button label (default: t('panel.retry')). */
  retryLabel?: string;
  retryDisabled?: boolean;
};

/** Fluent error MessageBar (role/politeness from Fluent) + optional retry. */
export function PanelError({
  title,
  message,
  onRetry,
  retryLabel,
  retryDisabled,
  className,
  ...rest
}: PanelErrorProps) {
  const t = usePanelI18n();
  return (
    <div {...rest} className={cx('closure-panel-error', className)}>
      <MessageBar intent="error" layout="multiline">
        <MessageBarBody>
          <MessageBarTitle>{title ?? t('panel.errorTitle')}</MessageBarTitle>
          {message}
        </MessageBarBody>
        {onRetry && (
          <MessageBarActions>
            <Button
              size="small"
              icon={<FluentIcon name="refresh" />}
              disabled={retryDisabled}
              onClick={onRetry}
            >
              {retryLabel ?? t('panel.retry')}
            </Button>
          </MessageBarActions>
        )}
      </MessageBar>
    </div>
  );
}
