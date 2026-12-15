import { AnimatePresence, m } from 'motion/react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type MouseEvent,
} from 'react';
import { Button, FluentIcon, Tooltip, type ButtonProps } from '../fluent';
import { useMotionFeaturesReady } from './MotionProvider';
import { SPRING_SNAPPY } from './presets';
import { useReducedMotion } from './reducedMotion';

export interface CopyFeedbackState {
  /** Whether the copied confirmation state is currently active. */
  copied: boolean;
  /** Manually trigger the copied confirmation state and restart the reset timer. */
  trigger: () => void;
  /** Write `text` to the system clipboard (Wayland-safe) and trigger feedback on success. */
  copy: (text: string) => Promise<boolean>;
  /** Immediately reset back to idle state. */
  reset: () => void;
}

/**
 * Shared copy-to-clipboard feedback timer hook (default `1600ms`).
 * Guards `navigator.clipboard?.writeText` for headless/Wayland safety and clears
 * pending timers on unmount.
 */
export function useCopyFeedback(resetMs = 1600): CopyFeedbackState {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const reset = useCallback(() => {
    clearTimer();
    setCopied(false);
  }, [clearTimer]);

  const trigger = useCallback(() => {
    clearTimer();
    setCopied(true);
    if (resetMs > 0) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, resetMs);
    }
  }, [clearTimer, resetMs]);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      if (
        typeof navigator === 'undefined' ||
        typeof navigator.clipboard?.writeText !== 'function'
      ) {
        return false;
      }
      try {
        await navigator.clipboard.writeText(text);
        trigger();
        return true;
      } catch (err) {
        console.warn('[CopyIconFeedback] clipboard write failed', err);
        return false;
      }
    },
    [trigger],
  );

  return { copied, trigger, copy, reset };
}

export interface CopyIconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onClick' | 'onCopy' | 'type'>,
    Pick<ButtonProps, 'size' | 'appearance' | 'shape' | 'disabledFocusable'> {
  /** Controlled copied state. When omitted, managed internally via `useCopyFeedback(resetMs)`. */
  copied?: boolean;
  /** Optional text (or getter) written directly to clipboard on click. */
  text?: string | (() => string);
  /**
   * Optional click handler. Returning `false` (or rejecting) suppresses the
   * uncontrolled copied confirmation state.
   */
  onCopy?: (event: MouseEvent<HTMLButtonElement>) => boolean | void | Promise<boolean | void>;
  /** Uncontrolled reset delay in ms (default `1600`). */
  resetMs?: number;
  /** Caller-supplied localized label for the idle copy state (never hardcoded). */
  label: string;
  /** Caller-supplied localized label for the copied state (defaults to `label`). */
  copiedLabel?: string;
  /** Render as an icon-only button (default `true`). When `false`, displays `label` / `copiedLabel`. */
  iconOnly?: boolean;
  /** Optional tooltip text; defaults to active label when `iconOnly` is `true`. Pass `false` to omit tooltip. */
  tooltip?: string | false;
  /** Optional tooltip text while copied (defaults to `copiedLabel ?? label`). */
  copiedTooltip?: string;
  /** Optional FluentIcon size override in px. */
  iconSize?: number;
}

/**
 * Unified Fluent `<Button>` with `copy` -> `check` spring micro-morph feedback.
 * Callers supply all localized labels/tooltips (zero hardcoded strings).
 */
export function CopyIconButton({
  copied: controlledCopied,
  text,
  onCopy,
  resetMs = 1600,
  label,
  copiedLabel,
  iconOnly = true,
  tooltip,
  copiedTooltip,
  iconSize,
  size = 'small',
  appearance = 'subtle',
  className,
  disabled,
  ...rest
}: CopyIconButtonProps) {
  const reduced = useReducedMotion();
  const motionReady = useMotionFeaturesReady();
  const [animateOnMount] = useState(motionReady);
  const feedback = useCopyFeedback(resetMs);
  const isControlled = typeof controlledCopied === 'boolean';
  const isCopied = isControlled ? controlledCopied : feedback.copied;

  const activeLabel = isCopied ? (copiedLabel ?? label) : label;
  const resolvedTooltip =
    tooltip === false
      ? null
      : isCopied
        ? (copiedTooltip ?? copiedLabel ?? (typeof tooltip === 'string' ? tooltip : label))
        : typeof tooltip === 'string'
          ? tooltip
          : iconOnly
            ? label
            : null;

  const handleClick = useCallback(
    async (event: MouseEvent<HTMLButtonElement>) => {
      let ok = true;
      if (text !== undefined) {
        const payload = typeof text === 'function' ? text() : text;
        if (isControlled) {
          if (
            typeof navigator !== 'undefined' &&
            typeof navigator.clipboard?.writeText === 'function'
          ) {
            try {
              await navigator.clipboard.writeText(payload);
            } catch (err) {
              console.warn('[CopyIconFeedback] clipboard write failed', err);
              ok = false;
            }
          } else {
            ok = false;
          }
        } else {
          ok = await feedback.copy(payload);
        }
      }

      if (onCopy) {
        try {
          const res = await onCopy(event);
          if (res === false) {
            ok = false;
          } else if (text === undefined && !isControlled && ok) {
            feedback.trigger();
          }
        } catch (err) {
          console.warn('[CopyIconFeedback] onCopy handler failed', err);
          ok = false;
        }
      } else if (text === undefined && !isControlled && ok) {
        feedback.trigger();
      }
    },
    [feedback, isControlled, onCopy, text],
  );

  const iconStyle = iconSize ? { fontSize: iconSize } : undefined;
  const iconNode =
    reduced || !animateOnMount ? (
      <span className="closure-copy-icon" data-copied={isCopied ? 'true' : 'false'}>
        <FluentIcon name={isCopied ? 'check' : 'copy'} style={iconStyle} />
      </span>
    ) : (
      <span className="closure-copy-icon" data-copied={isCopied ? 'true' : 'false'}>
        <AnimatePresence mode="wait" initial={false}>
          <m.span
            key={isCopied ? 'copied' : 'copy'}
            className="closure-copy-icon__glyph"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.6 }}
            transition={SPRING_SNAPPY}
          >
            <FluentIcon name={isCopied ? 'check' : 'copy'} style={iconStyle} />
          </m.span>
        </AnimatePresence>
      </span>
    );

  const buttonClasses = [
    'closure-copy-btn',
    isCopied ? 'closure-copy-btn--copied' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const button = (
    <Button
      {...rest}
      type="button"
      size={size}
      appearance={appearance}
      disabled={disabled}
      className={buttonClasses}
      icon={iconNode}
      aria-label={iconOnly ? activeLabel : rest['aria-label']}
      data-copied={isCopied ? 'true' : 'false'}
      onClick={handleClick}
    >
      {iconOnly ? undefined : activeLabel}
    </Button>
  );

  if (!resolvedTooltip) return button;
  return <Tooltip label={resolvedTooltip}>{button}</Tooltip>;
}
