import { useCallback, useRef, useState } from 'react';
import type { VisualContentRail } from '@closure/shared-contracts';
import { Button } from '../../../../shared/components/fluent';
import { SafeVisualImage, type VisualBackdropMode } from './SafeVisualImage';

export interface VisualCompareSliderProps {
  beforeSrc: string | null;
  afterSrc: string | null;
  beforeRail?: VisualContentRail;
  beforeBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
  afterRail?: VisualContentRail;
  afterBlurOverride?: 'auto' | 'force_blur' | 'force_clear';
  beforeLabel?: string;
  afterLabel?: string;
  initialPosition?: number;
  t: (key: string) => string;
}

/**
 * Zero-dependency Fluent v9 + Pointer Events A/B Curtain & Side-by-Side Compare Slider.
 * Supports checkerboard / light / dark backdrops and full keyboard navigation.
 */
export function VisualCompareSlider({
  beforeSrc,
  afterSrc,
  beforeRail = 'general',
  beforeBlurOverride = 'auto',
  afterRail = 'general',
  afterBlurOverride = 'auto',
  beforeLabel,
  afterLabel,
  initialPosition = 50,
  t,
}: VisualCompareSliderProps) {
  const [position, setPosition] = useState(() => Math.max(0, Math.min(100, initialPosition)));
  const [mode, setMode] = useState<'curtain' | 'side-by-side'>('curtain');
  const [backdrop, setBackdrop] = useState<VisualBackdropMode>('checker');
  const viewportRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  const labelBefore = beforeLabel ?? t('imageStudio.workbench.compare.beforeLabel');
  const labelAfter = afterLabel ?? t('imageStudio.workbench.compare.afterLabel');

  const updatePositionFromClientX = useCallback((clientX: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = ((clientX - rect.left) / rect.width) * 100;
    setPosition(Math.round(Math.max(0, Math.min(100, ratio))));
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // jsdom / synthetic pointer events may not carry an active pointer id
      }
    }
    updatePositionFromClientX(event.clientX);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updatePositionFromClientX(event.clientX);
  };

  const handlePointerUp = () => {
    draggingRef.current = false;
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setPosition((v) => Math.max(0, v - 5));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setPosition((v) => Math.min(100, v + 5));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setPosition(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setPosition(100);
    }
  };

  const backdropClass =
    backdrop === 'light'
      ? 'vs-safe-image--light'
      : backdrop === 'dark'
        ? 'vs-safe-image--dark'
        : 'vs-safe-image--checker';

  return (
    <div className="vs-compare-shell" data-testid="vs-compare-slider">
      <div className="vs-row-between">
        <div className="vs-row">
          <Button
            size="small"
            appearance={mode === 'curtain' ? 'primary' : 'subtle'}
            onClick={() => setMode('curtain')}
          >
            {t('imageStudio.workbench.compare.curtainMode')}
          </Button>
          <Button
            size="small"
            appearance={mode === 'side-by-side' ? 'primary' : 'subtle'}
            onClick={() => setMode('side-by-side')}
          >
            {t('imageStudio.workbench.compare.sideBySideMode')}
          </Button>
        </div>
        <div
          className="vs-row"
          role="group"
          aria-label={t('imageStudio.workbench.compare.backdropChecker')}
        >
          {(['checker', 'light', 'dark'] as const).map((nextBackdrop) => (
            <Button
              key={nextBackdrop}
              size="small"
              appearance={backdrop === nextBackdrop ? 'secondary' : 'subtle'}
              aria-pressed={backdrop === nextBackdrop}
              onClick={() => setBackdrop(nextBackdrop)}
            >
              {t(
                nextBackdrop === 'checker'
                  ? 'imageStudio.workbench.compare.backdropChecker'
                  : nextBackdrop === 'light'
                    ? 'imageStudio.workbench.compare.backdropLight'
                    : 'imageStudio.workbench.compare.backdropDark',
              )}
            </Button>
          ))}
        </div>
      </div>

      {mode === 'curtain' ? (
        <div
          ref={viewportRef}
          className={`vs-compare-viewport ${backdropClass}`}
          data-backdrop={backdrop}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          <div className="vs-compare-layer">
            <SafeVisualImage
              src={afterSrc}
              alt={labelAfter}
              rail={afterRail}
              blurOverride={afterBlurOverride}
              backdrop={backdrop}
              t={t}
            />
          </div>
          <div className="vs-compare-layer" style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}>
            <SafeVisualImage
              src={beforeSrc}
              alt={labelBefore}
              rail={beforeRail}
              blurOverride={beforeBlurOverride}
              backdrop={backdrop}
              t={t}
            />
          </div>
          <div className="vs-compare-divider" style={{ left: `${position}%` }} />
          <div
            role="slider"
            tabIndex={0}
            aria-label={t('imageStudio.workbench.compare.sliderLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={position}
            className="vs-compare-handle"
            style={{ left: `${position}%` }}
            onKeyDown={handleKeyDown}
          >
            ↔
          </div>
          <span className="vs-compare-tag vs-compare-tag--left">{labelBefore}</span>
          <span className="vs-compare-tag vs-compare-tag--right">{labelAfter}</span>
        </div>
      ) : (
        <div className="vs-two-col">
          <div className="vs-stack-sm">
            <span className="vs-muted">{labelBefore}</span>
            <SafeVisualImage
              src={beforeSrc}
              alt={labelBefore}
              rail={beforeRail}
              blurOverride={beforeBlurOverride}
              backdrop={backdrop}
              t={t}
            />
          </div>
          <div className="vs-stack-sm">
            <span className="vs-muted">{labelAfter}</span>
            <SafeVisualImage
              src={afterSrc}
              alt={labelAfter}
              rail={afterRail}
              blurOverride={afterBlurOverride}
              backdrop={backdrop}
              t={t}
            />
          </div>
        </div>
      )}
    </div>
  );
}
