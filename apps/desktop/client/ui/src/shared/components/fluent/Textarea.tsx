import {
  forwardRef,
  isValidElement,
  useCallback,
  useRef,
  type ComponentType,
  type HTMLAttributes,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from 'react';
import {
  Textarea as FluentTextarea,
  type TextareaProps as FluentTextareaProps,
} from '@fluentui/react-components';
import { GlidingTextareaOverlay } from '../motion';

export interface TextareaProps extends FluentTextareaProps {
  /** Opt out of the typing reveal & gliding rectangular caret overlay. */
  disableTypingReveal?: boolean;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

/**
 * Shared Fluent 2 Textarea wrapper with opt-outable typing reveal & gliding caret.
 *
 * Mounts `GlidingTextareaOverlay` directly inside Fluent's internal `span.fui-Textarea`
 * root slot so no extra wrapper element is added outside `.fui-Textarea` (preserving all
 * `> .fui-Textarea` direct child selectors and forwarded `HTMLTextAreaElement` refs).
 */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { disableTypingReveal = false, root, textarea, value, disabled, readOnly, ...rest },
  forwardedRef,
) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);

  const textareaSlotObj =
    textarea && typeof textarea === 'object' && !isValidElement(textarea)
      ? (textarea as Record<string, unknown>)
      : null;
  const slotTextareaRef = textareaSlotObj?.ref as Ref<HTMLTextAreaElement> | undefined;

  const mergedTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null) => {
      internalRef.current = node;
      assignRef(forwardedRef, node);
      if (slotTextareaRef && slotTextareaRef !== forwardedRef) {
        assignRef(slotTextareaRef, node);
      }
    },
    [forwardedRef, slotTextareaRef],
  );

  const mergedTextareaSlot: FluentTextareaProps['textarea'] = textareaSlotObj
    ? ({ ...textareaSlotObj, ref: mergedTextareaRef } as FluentTextareaProps['textarea'])
    : textarea;

  const rootSlotObj =
    root && typeof root === 'object' && !isValidElement(root)
      ? (root as Record<string, unknown>)
      : null;
  const userRootChildren = rootSlotObj?.children;

  const mergedRootSlot: FluentTextareaProps['root'] = disableTypingReveal
    ? root
    : ({
        ...(rootSlotObj ?? {}),
        children: (
          Component: ComponentType<HTMLAttributes<HTMLSpanElement>>,
          slotProps: HTMLAttributes<HTMLSpanElement>,
        ) => {
          const inner =
            typeof userRootChildren === 'function' ? (
              (userRootChildren as (c: typeof Component, p: typeof slotProps) => ReactNode)(
                Component,
                slotProps,
              )
            ) : (
              <Component {...slotProps}>
                {slotProps.children}
                <GlidingTextareaOverlay
                  textareaRef={internalRef}
                  value={typeof value === 'string' ? value : undefined}
                  disabled={Boolean(disabled)}
                  readOnly={Boolean(readOnly)}
                />
              </Component>
            );
          return inner;
        },
      } as FluentTextareaProps['root']);

  return (
    <FluentTextarea
      ref={mergedTextareaRef}
      root={mergedRootSlot}
      textarea={mergedTextareaSlot}
      value={value}
      disabled={disabled}
      readOnly={readOnly}
      {...rest}
    />
  );
});
