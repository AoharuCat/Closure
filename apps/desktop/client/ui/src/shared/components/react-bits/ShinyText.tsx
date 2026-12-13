import './shiny-text.css';

export interface ShinyTextProps {
  text: string;
  /** Stops the sweep (the text stays readable in the base color). */
  disabled?: boolean;
  /** Seconds per sweep. */
  speed?: number;
  className?: string;
}

/**
 * React Bits ShinyText (CSS variant), copied as source with no dependencies:
 * a highlight sweeps across the text through `background-clip: text`.
 * Reduced motion is handled by the shared `closure-*` motion switch.
 */
export function ShinyText({ text, disabled = false, speed = 2.6, className = '' }: ShinyTextProps) {
  return (
    <span
      className={`closure-shiny-text${disabled ? ' is-disabled' : ''} ${className}`.trim()}
      style={{ animationDuration: `${speed}s` }}
    >
      {text}
    </span>
  );
}
