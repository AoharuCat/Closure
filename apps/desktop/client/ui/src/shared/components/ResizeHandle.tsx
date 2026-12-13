import { useCallback, useEffect, useRef } from 'react';

type Props = {
  onResize: (delta: number) => void;
  direction?: 'horizontal' | 'vertical';
  className?: string;
  style?: React.CSSProperties;
  'aria-label'?: string;
  step?: number;
  largeStep?: number;
};

/**
 * Drag-to-resize grip (design §11.2「拖拽调宽的把手 hover 时显示强调色细线」).
 *
 * The track itself stays transparent (the 4px gap shows the window material /
 * chrome); a thin accent line (`::after`, workspace.css) fades in on hover, keyboard
 * focus and while dragging. `data-dragging` is toggled on the DOM node directly so a
 * drag never re-renders the layout; the line stays lit even when the pointer
 * leaves the grip mid-drag (pointer capture keeps the events here).
 */
export function ResizeHandle({
  onResize,
  direction = 'horizontal',
  className = '',
  style,
  'aria-label': ariaLabel = 'Resize',
  step = 4,
  largeStep = 16,
}: Props) {
  const onResizeRef = useRef(onResize);
  useEffect(() => {
    onResizeRef.current = onResize;
  });

  const isVertical = direction === 'vertical';

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const el = e.currentTarget;
      el.setPointerCapture(e.pointerId);
      el.dataset.dragging = 'true';
      let lastPos = isVertical ? e.clientY : e.clientX;

      const onMove = (ev: PointerEvent) => {
        const pos = isVertical ? ev.clientY : ev.clientX;
        const delta = pos - lastPos;
        lastPos = pos;
        onResizeRef.current(delta);
      };

      const onUp = (ev: PointerEvent) => {
        if (el.hasPointerCapture?.(ev.pointerId)) el.releasePointerCapture(ev.pointerId);
        delete el.dataset.dragging;
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        el.removeEventListener('lostpointercapture', onUp);
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      // Interrupted drags (window blur, OS gesture) must not leave the line lit.
      el.addEventListener('pointercancel', onUp);
      el.addEventListener('lostpointercapture', onUp);
    },
    [isVertical],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const positiveKey = isVertical ? 'ArrowDown' : 'ArrowRight';
      const negativeKey = isVertical ? 'ArrowUp' : 'ArrowLeft';
      const amount = e.shiftKey ? largeStep : step;

      if (e.key === positiveKey) {
        e.preventDefault();
        onResizeRef.current(amount);
      } else if (e.key === negativeKey) {
        e.preventDefault();
        onResizeRef.current(-amount);
      }
    },
    [isVertical, step, largeStep],
  );

  const cls = [
    'resize-handle',
    'closure-resize-handle',
    isVertical && 'resize-handle-vertical',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cls}
      style={style}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      role="separator"
      aria-orientation={isVertical ? 'horizontal' : 'vertical'}
      aria-label={ariaLabel}
      tabIndex={0}
    />
  );
}
