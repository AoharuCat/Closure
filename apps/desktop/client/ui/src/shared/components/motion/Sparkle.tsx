import { useId, type CSSProperties, type SVGProps } from 'react';

/**
 * Static ✦ / ✧ sparkle (design §6). Purely decorative: `aria-hidden`, not focusable.
 * Colors come from CSS variables — `accent → accent-2` gradient by default — so every
 * theme preset recolors it without new color sources.
 */
export type SparkleSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
const SIZE_PX: Record<SparkleSize, number> = { xs: 10, sm: 12, md: 16, lg: 24, xl: 32 };

export type SparkleProps = Omit<SVGProps<SVGSVGElement>, 'ref' | 'fill' | 'stroke'> & {
  /** `filled` = ✦, `outline` = ✧ line art. */
  variant?: 'filled' | 'outline';
  /** Named size or px number (default 'md' = 16px). */
  size?: SparkleSize | number;
  /** `gradient` (accent → accent-2), `accent` (solid accent), `current` (currentColor). */
  tone?: 'gradient' | 'accent' | 'current';
};

/** Four-point star with concave sides, 24×24 viewBox. */
export const SPARKLE_PATH =
  'M12 2C12.9 7.6 16.4 11.1 22 12C16.4 12.9 12.9 16.4 12 22C11.1 16.4 7.6 12.9 2 12C7.6 11.1 11.1 7.6 12 2Z';

export function Sparkle({
  variant = 'filled',
  size = 'md',
  tone = 'gradient',
  className,
  style,
  ...rest
}: SparkleProps) {
  const gradientId = `closure-sparkle-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const px = typeof size === 'number' ? size : SIZE_PX[size];
  const paint =
    tone === 'gradient'
      ? `url(#${gradientId})`
      : tone === 'accent'
        ? 'var(--accent)'
        : 'currentColor';
  const stop1: CSSProperties = { stopColor: 'var(--accent)' };
  const stop2: CSSProperties = { stopColor: 'var(--accent-2, var(--accent-strong))' };
  return (
    <svg
      {...rest}
      className={['closure-sparkle', `closure-sparkle--${variant}`, className]
        .filter(Boolean)
        .join(' ')}
      style={style}
      width={px}
      height={px}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-sparkle={variant}
    >
      {tone === 'gradient' && (
        <defs>
          <linearGradient
            id={gradientId}
            x1="0"
            y1="0"
            x2="24"
            y2="24"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0" style={stop1} />
            <stop offset="1" style={stop2} />
          </linearGradient>
        </defs>
      )}
      {variant === 'filled' ? (
        <path d={SPARKLE_PATH} fill={paint} />
      ) : (
        <path
          d={SPARKLE_PATH}
          fill="none"
          stroke={paint}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
