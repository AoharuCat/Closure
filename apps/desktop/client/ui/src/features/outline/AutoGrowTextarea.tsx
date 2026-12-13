import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Textarea, type TextareaProps } from '../../shared/components/fluent';

/**
 * W11c（design §16.4「Fluent Textarea 自增高」）：Fluent `Textarea` + 按内容自增高。
 *
 * 每次值变化、容器宽度变化（ResizeObserver）或字体就绪时把原生 textarea 高度设为
 * `scrollHeight + borderY`（先归 0 再量，内容变短也能收回，避免 border-box 下底行微裁）；
 * jsdom 无布局（scrollHeight 恒 0）时清空内联高度，保持 rows 给的初始高。
 * `textareaClassName` 挂在原生 textarea 上（测试 / 样式锚；Fluent 把 `className` 给根 span）。
 */
export type AutoGrowTextareaProps = Omit<TextareaProps, 'resize'> & {
  textareaClassName?: string;
  textareaTestId?: string;
};

export const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  function AutoGrowTextarea(
    { value, textareaClassName, textareaTestId, textarea, ...rest },
    forwardedRef,
  ) {
    const localRef = useRef<HTMLTextAreaElement | null>(null);
    const setRef = useCallback(
      (node: HTMLTextAreaElement | null) => {
        localRef.current = node;
        if (typeof forwardedRef === 'function') forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      },
      [forwardedRef],
    );

    const syncHeight = useCallback(() => {
      const el = localRef.current;
      if (!el) return;
      el.style.height = '0px';
      if (el.scrollHeight > 0) {
        const computed = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
        const borderY = computed
          ? (parseFloat(computed.borderTopWidth) || 0) +
            (parseFloat(computed.borderBottomWidth) || 0)
          : 0;
        el.style.height = `${Math.ceil(el.scrollHeight + borderY)}px`;
      } else {
        el.style.height = '';
      }
    }, []);

    useLayoutEffect(() => {
      syncHeight();
    }, [value, syncHeight]);

    useEffect(() => {
      const el = localRef.current;
      if (!el) return;
      let observer: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        let lastWidth = el.clientWidth;
        observer = new ResizeObserver(() => {
          if (el.clientWidth !== lastWidth) {
            lastWidth = el.clientWidth;
            syncHeight();
          }
        });
        observer.observe(el);
      }
      let cancelled = false;
      const fontsReady =
        typeof document !== 'undefined'
          ? (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready
          : undefined;
      if (fontsReady && typeof fontsReady.then === 'function') {
        void fontsReady.then(() => {
          if (!cancelled) syncHeight();
        });
      }
      return () => {
        cancelled = true;
        observer?.disconnect();
      };
    }, [syncHeight]);

    const baseSlot = typeof textarea === 'object' && textarea !== null ? textarea : {};
    const mergedClassName =
      [(baseSlot as { className?: string }).className, textareaClassName]
        .filter(Boolean)
        .join(' ') || undefined;
    const textareaSlot = {
      ...baseSlot,
      ...(mergedClassName ? { className: mergedClassName } : {}),
      ...(textareaTestId ? { 'data-testid': textareaTestId } : {}),
    } as TextareaProps['textarea'];

    return <Textarea {...rest} ref={setRef} value={value} resize="none" textarea={textareaSlot} />;
  },
);
