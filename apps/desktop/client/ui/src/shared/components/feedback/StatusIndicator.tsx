import type { HTMLAttributes, ReactNode } from 'react';
import {
  CounterBadge,
  FluentIcon,
  PresenceBadge,
  Spinner,
  type CounterBadgeProps,
  type FluentIconName,
  type PresenceBadgeProps,
} from '../fluent';
import { AnimatedMetric } from '../motion/AnimatedMetric';
import { useReducedMotion } from '../motion/reducedMotion';
import './feedback.css';

export type StatusIndicatorStatus =
  'running' | 'pending' | 'success' | 'warning' | 'error' | 'idle';

export interface StatusIndicatorProps extends HTMLAttributes<HTMLSpanElement> {
  /** Semantic status state. */
  status: StatusIndicatorStatus;
  /** Optional readable label rendered next to the indicator (>= 12px). */
  label?: ReactNode;
  /** Optional numeric count rendered via Fluent `<CounterBadge size="small">`. */
  count?: number;
  /** Show count badge even when `count === 0` (default `false`). */
  showZeroCount?: boolean;
  /** Maximum count before `+` overflow notation (default `99`). */
  overflowCount?: number;
  /** Animate count transitions via `<AnimatedMetric>` when below overflowCount (default `true`). */
  animatedCount?: boolean;
  /** When `true` and `status="running"`, degrade spinner to a calm static ring (obeys single-loop motion budget). */
  static?: boolean;
  /** Choose Fluent `PresenceBadge` (default, replaces raw 6px dots) or semantic `FluentIcon`. */
  visual?: 'presence' | 'icon';
}

const PRESENCE_MAP: Record<
  Exclude<StatusIndicatorStatus, 'running'>,
  { status: PresenceBadgeProps['status']; outOfOffice?: boolean }
> = {
  pending: { status: 'away', outOfOffice: true },
  success: { status: 'available' },
  warning: { status: 'away' },
  error: { status: 'do-not-disturb' },
  idle: { status: 'offline' },
};

const ICON_MAP: Record<Exclude<StatusIndicatorStatus, 'running'>, FluentIconName> = {
  pending: 'info',
  success: 'check',
  warning: 'warning',
  error: 'error',
  idle: 'info',
};

const COUNTER_COLOR_MAP: Record<StatusIndicatorStatus, NonNullable<CounterBadgeProps['color']>> = {
  running: 'brand',
  pending: 'important',
  success: 'informative',
  warning: 'important',
  error: 'danger',
  idle: 'informative',
};

/**
 * Application-wide micro status indicator replacing ad-hoc 6px CSS circles:
 * - `running`: Fluent `<Spinner size="extra-tiny" />` (degrades to a calm static badge when `static` or reduced motion)
 * - `pending` / `success` / `warning` / `error` / `idle`: Fluent `<PresenceBadge size="extra-small" />` (or `<FluentIcon>`)
 * - Optional `count`: Fluent `<CounterBadge size="small" />` paired with `<AnimatedMetric>`
 */
export function StatusIndicator({
  status,
  label,
  count,
  showZeroCount = false,
  overflowCount = 99,
  animatedCount = true,
  static: isStatic = false,
  visual = 'presence',
  className,
  ...rest
}: StatusIndicatorProps) {
  const reduced = useReducedMotion();
  const classes = [
    'closure-status-indicator',
    `closure-status-indicator--${status}`,
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  let glyph: ReactNode;
  if (status === 'running') {
    glyph =
      isStatic || reduced ? (
        <PresenceBadge
          size="extra-small"
          status="busy"
          outOfOffice
          aria-hidden="true"
          className="closure-status-indicator__presence"
        />
      ) : (
        <Spinner
          size="extra-tiny"
          aria-hidden="true"
          className="closure-status-indicator__spinner"
        />
      );
  } else if (visual === 'icon') {
    glyph = (
      <span className="closure-status-indicator__icon" aria-hidden="true">
        <FluentIcon name={ICON_MAP[status]} />
      </span>
    );
  } else if (status === 'idle') {
    glyph = <span className="closure-status-indicator__idle-ring" aria-hidden="true" />;
  } else {
    const mapped = PRESENCE_MAP[status];
    glyph = (
      <PresenceBadge
        size="extra-small"
        status={mapped.status}
        outOfOffice={mapped.outOfOffice}
        aria-hidden="true"
        className="closure-status-indicator__presence"
      />
    );
  }

  const shouldShowCount =
    typeof count === 'number' && Number.isFinite(count) && (showZeroCount || count > 0);
  const useAnimatedCounter = animatedCount && shouldShowCount && count <= overflowCount;

  return (
    <span {...rest} className={classes} data-status={status}>
      <span className="closure-status-indicator__glyph" aria-hidden="true">
        {glyph}
      </span>
      {label !== undefined && label !== null && label !== false ? (
        <span className="closure-status-indicator__label">{label}</span>
      ) : null}
      {shouldShowCount ? (
        <CounterBadge
          size="small"
          appearance="filled"
          color={COUNTER_COLOR_MAP[status]}
          count={count}
          showZero={showZeroCount}
          overflowCount={overflowCount}
          className="closure-status-indicator__count"
        >
          {useAnimatedCounter ? <AnimatedMetric value={count} /> : undefined}
        </CounterBadge>
      ) : null}
    </span>
  );
}
