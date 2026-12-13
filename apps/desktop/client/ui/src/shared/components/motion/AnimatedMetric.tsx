import NumberFlow, { type Format, type Trend } from '@number-flow/react';
import { Component, type HTMLAttributes, type ReactNode } from 'react';
import { useReducedMotion } from './reducedMotion';

export interface AnimatedMetricProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'prefix'> {
  /** Numeric value to format and smoothly roll when updated. */
  value: number;
  /** `Intl.NumberFormatOptions` passed to `@number-flow/react` and the static fallback. */
  format?: Format;
  /** Static text rendered before the formatted number. */
  prefix?: string;
  /** Static text rendered after the formatted number. */
  suffix?: string;
  /** Optional BCP-47 locale(s) for number formatting. */
  locales?: Intl.LocalesArgument;
  /** Apply `font-variant-numeric: tabular-nums` to prevent horizontal jitter (default `true`). */
  tabularNums?: boolean;
  /** Optional roll direction override (`1` up, `-1` down, `0` shortest). */
  trend?: Trend;
}

function canRenderNumberFlow(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  if (typeof customElements === 'undefined' || typeof customElements.define !== 'function')
    return false;
  if (typeof ResizeObserver === 'undefined') return false;
  return true;
}

export function formatAnimatedMetricText(
  value: number,
  locales?: Intl.LocalesArgument,
  format?: Format,
  prefix?: string,
  suffix?: string,
): string {
  let formatted: string;
  if (!Number.isFinite(value)) {
    formatted = String(value);
  } else {
    try {
      formatted = new Intl.NumberFormat(locales, format).format(value);
    } catch {
      formatted = String(value);
    }
  }
  return `${prefix ?? ''}${formatted}${suffix ?? ''}`;
}

interface MetricErrorBoundaryProps {
  fallback: ReactNode;
  children: ReactNode;
}

interface MetricErrorBoundaryState {
  failed: boolean;
}

class NumberFlowErrorBoundary extends Component<
  MetricErrorBoundaryProps,
  MetricErrorBoundaryState
> {
  state: MetricErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): MetricErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(): void {
    // Gracefully degrade to static text span when CustomElements/NumberFlow is unavailable.
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * Animated numeric readout wrapping `@number-flow/react`.
 * Automatically falls back to a static `<span>` when reduced motion is enabled,
 * when the value is non-finite, or in jsdom/SSR/non-CustomElements runtimes.
 */
export function AnimatedMetric({
  value,
  format,
  prefix,
  suffix,
  locales,
  tabularNums = true,
  trend,
  className,
  ...rest
}: AnimatedMetricProps) {
  const reduced = useReducedMotion();
  const classes = [
    'closure-animated-metric',
    tabularNums ? 'closure-animated-metric--tabular' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const staticText = formatAnimatedMetricText(value, locales, format, prefix, suffix);
  const staticFallback = (
    <span {...rest} className={classes} data-animated-metric="static">
      {staticText}
    </span>
  );

  if (reduced || !Number.isFinite(value) || !canRenderNumberFlow()) {
    return staticFallback;
  }

  return (
    <NumberFlowErrorBoundary fallback={staticFallback}>
      <span {...rest} className={classes} data-animated-metric="flow">
        <NumberFlow
          value={value}
          format={format}
          prefix={prefix}
          suffix={suffix}
          locales={locales}
          trend={trend}
          respectMotionPreference
        />
      </span>
    </NumberFlowErrorBoundary>
  );
}
