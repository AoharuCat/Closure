import {
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { m } from 'motion/react';
import { SPRING_SNAPPY, useReducedMotion } from './motion';
import './segmented-control.css';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export type SegmentedControlSize = 'sm' | 'md';
export type SegmentedControlVariant = 'pill' | 'card' | 'compact' | 'unstyled';
export type SegmentedControlOrientation = 'horizontal' | 'vertical';

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined;
};

export type SegmentedOptionButtonExtraProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'role' | 'aria-checked' | 'tabIndex' | 'disabled' | 'onClick' | 'className' | 'title'
> &
  DataAttributes;

export type SegmentedOption<T extends string = string> = {
  value: T;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
  className?: string;
  activeClassName?: string;
  testId?: string;
  title?: string;
  buttonProps?: SegmentedOptionButtonExtraProps;
};

export type SegmentedOptionButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  DataAttributes & {
    ref: (el: HTMLButtonElement | null) => void;
    type: 'button';
    role: 'radio';
    'aria-checked': boolean;
    tabIndex: 0 | -1;
    disabled: boolean;
    onClick: () => void;
    'data-testid'?: string;
  };

export type SegmentedOptionRenderContext<T extends string = string> = {
  option: SegmentedOption<T>;
  index: number;
  selected: boolean;
  disabled: boolean;
  buttonProps: SegmentedOptionButtonProps;
};

export type SegmentedControlProps<T extends string = string> = Omit<
  HTMLAttributes<HTMLDivElement>,
  'onChange' | 'role'
> &
  DataAttributes & {
    options: readonly SegmentedOption<T>[];
    value: T | null | undefined;
    onChange: (value: T) => void;
    disabled?: boolean;
    size?: SegmentedControlSize;
    variant?: SegmentedControlVariant;
    orientation?: SegmentedControlOrientation;
    optionClassName?: string;
    activeOptionClassName?: string;
    renderOption?: (context: SegmentedOptionRenderContext<T>) => ReactNode;
    /** Optional inline node appended inside the radiogroup container (e.g. unset hint). */
    trailing?: ReactNode;
    /** Optional fallback node rendered when `options` is empty. */
    emptyState?: ReactNode;
  };

/**
 * Shared Fluent 2 SegmentedControl primitive (design-system §15.2b).
 *
 * Renders a semantic `role="radiogroup"` containing `<button type="button" role="radio">`
 * options with WAI-ARIA roving tabindex (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/
 * `Home`/`End`), automatic skipping of disabled options, zero-specificity `:where()`
 * default styles, and a `renderOption` slot for card/tooltip/composite layouts.
 */
export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  disabled = false,
  size = 'sm',
  variant = 'pill',
  orientation,
  className,
  optionClassName,
  activeOptionClassName,
  renderOption,
  trailing,
  emptyState,
  onKeyDown,
  ...rest
}: SegmentedControlProps<T>) {
  const instanceId = useId();
  const reduced = useReducedMotion();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  optionRefs.current.length = options.length;
  const useSlidingIndicator =
    (variant === 'pill' || variant === 'compact') && !renderOption && !reduced;

  const isOptionDisabled = (index: number): boolean =>
    Boolean(disabled || options[index]?.disabled);

  const enabledIndices: number[] = [];
  for (let i = 0; i < options.length; i++) {
    if (!isOptionDisabled(i)) enabledIndices.push(i);
  }

  const selectedIndex =
    value !== undefined && value !== null ? options.findIndex((opt) => opt.value === value) : -1;

  const tabStopIndex =
    selectedIndex >= 0 && !isOptionDisabled(selectedIndex)
      ? selectedIndex
      : (enabledIndices[0] ?? -1);

  const handleGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || disabled || enabledIndices.length === 0) return;

    const key = event.key;
    if (
      key !== 'ArrowRight' &&
      key !== 'ArrowDown' &&
      key !== 'ArrowLeft' &&
      key !== 'ArrowUp' &&
      key !== 'Home' &&
      key !== 'End'
    ) {
      return;
    }

    // Do not hijack arrow keys when focus is inside a nested sibling control
    // (e.g., card action buttons or detail toggles inside a custom renderOption wrapper).
    const target = event.target;
    let currentIndex = -1;
    if (target instanceof Element && target !== event.currentTarget) {
      const radioEl = target.closest('[role="radio"]');
      if (!radioEl || !event.currentTarget.contains(radioEl)) return;
      currentIndex = optionRefs.current.findIndex((el) => el === radioEl);
    }
    if (currentIndex < 0) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl instanceof Element && event.currentTarget.contains(activeEl)) {
        currentIndex = optionRefs.current.findIndex((el) => el === activeEl);
      }
    }
    if (currentIndex < 0) {
      currentIndex = selectedIndex;
    }

    let nextIndex: number;
    if (key === 'Home') {
      nextIndex = enabledIndices[0]!;
    } else if (key === 'End') {
      nextIndex = enabledIndices[enabledIndices.length - 1]!;
    } else if (key === 'ArrowRight' || key === 'ArrowDown') {
      const forward = enabledIndices.find((idx) => idx > currentIndex);
      nextIndex = forward !== undefined ? forward : enabledIndices[0]!;
    } else {
      let backward: number | undefined;
      for (let i = enabledIndices.length - 1; i >= 0; i--) {
        if (enabledIndices[i]! < currentIndex) {
          backward = enabledIndices[i];
          break;
        }
      }
      nextIndex = backward !== undefined ? backward : enabledIndices[enabledIndices.length - 1]!;
    }

    event.preventDefault();
    optionRefs.current[nextIndex]?.focus();
    const nextOption = options[nextIndex];
    if (nextOption && nextOption.value !== value) {
      onChange(nextOption.value);
    }
  };

  const rootClassName = cx(
    variant !== 'unstyled' && 'closure-segmented',
    variant !== 'unstyled' && `closure-segmented--${variant}`,
    variant !== 'unstyled' && `closure-segmented--${size}`,
    variant !== 'unstyled' && orientation === 'vertical' && 'closure-segmented--vertical',
    useSlidingIndicator && 'closure-segmented--animated',
    className,
  );

  return (
    <div
      {...rest}
      role="radiogroup"
      aria-orientation={orientation}
      aria-disabled={disabled || undefined}
      className={rootClassName || undefined}
      onKeyDown={handleGroupKeyDown}
    >
      {options.length === 0
        ? (emptyState ?? null)
        : options.map((option, index) => {
            const selected = value !== undefined && value !== null && option.value === value;
            const optDisabled = isOptionDisabled(index);
            const isTabStop = index === tabStopIndex && !optDisabled;
            const composedOptionClassName = cx(
              variant !== 'unstyled' && 'closure-segmented__option',
              optionClassName,
              option.className,
              selected && activeOptionClassName,
              selected && option.activeClassName,
            );

            const buttonProps: SegmentedOptionButtonProps = {
              ...(option.buttonProps ?? {}),
              ref: (el) => {
                optionRefs.current[index] = el;
              },
              type: 'button',
              role: 'radio',
              'aria-checked': selected,
              tabIndex: isTabStop ? 0 : -1,
              disabled: optDisabled,
              title: option.title,
              'data-testid': option.testId,
              className: composedOptionClassName || undefined,
              onClick: () => {
                if (optDisabled) return;
                onChange(option.value);
              },
            };

            if (renderOption) {
              return renderOption({
                option,
                index,
                selected,
                disabled: optDisabled,
                buttonProps,
              });
            }

            const hasRichParts = Boolean(option.icon || option.badge || option.description);
            const optionContent = !hasRichParts ? (
              option.label
            ) : option.description ? (
              <>
                <span className="closure-segmented__head">
                  {option.icon ? (
                    <span className="closure-segmented__icon">{option.icon}</span>
                  ) : null}
                  <span className="closure-segmented__label">{option.label}</span>
                  {option.badge ? (
                    <span className="closure-segmented__badge">{option.badge}</span>
                  ) : null}
                </span>
                <span className="closure-segmented__desc">{option.description}</span>
              </>
            ) : (
              <>
                {option.icon ? (
                  <span className="closure-segmented__icon">{option.icon}</span>
                ) : null}
                <span>{option.label}</span>
                {option.badge ? (
                  <span className="closure-segmented__badge">{option.badge}</span>
                ) : null}
              </>
            );

            return (
              <button key={option.value} {...buttonProps}>
                {useSlidingIndicator && selected ? (
                  <m.span
                    layoutId={`closure-segmented-indicator-${instanceId}`}
                    className="closure-segmented__indicator"
                    aria-hidden="true"
                    transition={SPRING_SNAPPY}
                  />
                ) : null}
                {useSlidingIndicator ? (
                  <span className="closure-segmented__content">{optionContent}</span>
                ) : (
                  optionContent
                )}
              </button>
            );
          })}
      {trailing}
    </div>
  );
}
