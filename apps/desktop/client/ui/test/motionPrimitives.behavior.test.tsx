/**
 * W1-C motion primitives: reduced-motion signal (w1-seams §5), presence motions
 * jump to their final state under reduced motion, stagger cap, SparkleBurst is a
 * no-op under reduced motion and cleans up its particles, NavIndicator positions
 * onto the selected item and moves instantly under reduced motion.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
  CollapseMotion,
  FadeRise,
  ScaleFade,
  SlideIn,
  StaggerGroup,
  collapseMotion,
  fadeRiseMotion,
  isReducedMotion,
  scaleFadeMotion,
  slideInMotion,
  staggerDelay,
  useReducedMotion,
  useSparkleBurst,
  Sparkle,
} from '../src/shared/components/motion';
import { NavIndicator } from '../src/shared/components/NavIndicator';
import { useGlassPointer } from '../src/shared/components/useGlassPointer';
import { useRef } from 'react';

type AnimateCall = { keyframes: Keyframe[]; options: KeyframeAnimationOptions };
let animateCalls: AnimateCall[] = [];

function installAnimate() {
  animateCalls = [];
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    writable: true,
    value(this: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      animateCalls.push({ keyframes, options });
      return {
        cancel() {},
        finish() {},
        pause() {},
        play() {},
        reverse() {},
        persist() {},
        playState: 'finished',
        onfinish: null,
        oncancel: null,
      } as unknown as Animation;
    },
  });
}
function removeAnimate() {
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
}

beforeEach(() => {
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.transparency;
});
afterEach(() => {
  cleanup();
  removeAnimate();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.transparency;
});

describe('isReducedMotion / useReducedMotion', () => {
  it('reads data-motion first, then the system query; no matchMedia means not reduced', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(isReducedMotion()).toBe(false);
    document.documentElement.dataset.motion = 'reduced';
    expect(isReducedMotion()).toBe(true);
    document.documentElement.dataset.motion = 'full';
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    expect(isReducedMotion()).toBe(true);
  });

  it('re-evaluates when the data-motion attribute changes', async () => {
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(false);
    act(() => {
      document.documentElement.dataset.motion = 'reduced';
    });
    await waitFor(() => expect(result.current).toBe(true));
    act(() => {
      document.documentElement.dataset.motion = 'full';
    });
    await waitFor(() => expect(result.current).toBe(false));
  });
});

describe('presence motions', () => {
  const base = { reduced: false, delay: 0, duration: 0 };
  it('use zero-duration final-state atoms when reduced', () => {
    const element = document.createElement('div');
    const cases = [
      fadeRiseMotion({ ...base, reduced: true, distance: 8 }),
      scaleFadeMotion({ ...base, reduced: true, scale: 0.96 }),
      slideInMotion({ ...base, reduced: true, from: 'right', distance: 16 }),
      collapseMotion({ ...base, reduced: true, element }),
    ];
    for (const motion of cases) {
      for (const direction of ['enter', 'exit'] as const) {
        const atom = motion[direction] as { keyframes: Keyframe[]; duration: number };
        expect(atom.duration).toBe(0);
        expect(atom.keyframes[0]).toEqual(atom.keyframes[atom.keyframes.length - 1]);
      }
    }
    expect((cases[0].enter as { keyframes: Keyframe[] }).keyframes[0]).toMatchObject({
      opacity: 1,
    });
  });

  it('animate normally otherwise; enter never persists styles after it ends', () => {
    const enter = fadeRiseMotion({ ...base, delay: 70, distance: 8 }).enter as {
      keyframes: Keyframe[];
      duration: number;
      delay: number;
      fill: string;
    };
    expect(enter.duration).toBeGreaterThan(0);
    expect(enter.delay).toBe(70);
    expect(enter.fill).toBe('backwards');
    expect(enter.keyframes[0]).toMatchObject({ opacity: 0, transform: 'translateY(8px)' });
  });

  it('caps the stagger delay', () => {
    expect(staggerDelay(0)).toBe(0);
    expect(staggerDelay(2)).toBe(44);
    expect(staggerDelay(100)).toBe(150);
    expect(staggerDelay(3, 40, 100)).toBe(100);
  });

  it('render children in their final state under reduced motion', async () => {
    installAnimate();
    document.documentElement.dataset.motion = 'reduced';
    render(
      <>
        <FadeRise>
          <div data-testid="fade">page</div>
        </FadeRise>
        <ScaleFade>
          <div data-testid="scale">card</div>
        </ScaleFade>
        <SlideIn from="left">
          <div data-testid="slide">drawer</div>
        </SlideIn>
        <CollapseMotion visible appear>
          <div data-testid="collapse">body</div>
        </CollapseMotion>
        <StaggerGroup>
          {['a', 'b', 'c'].map((k) => (
            <div key={k} data-testid={`item-${k}`}>
              {k}
            </div>
          ))}
        </StaggerGroup>
      </>,
    );
    for (const id of ['fade', 'scale', 'slide', 'collapse', 'item-a', 'item-b', 'item-c']) {
      expect(screen.getByTestId(id)).toBeVisible();
    }
    expect(animateCalls.length).toBeGreaterThan(0);
    for (const call of animateCalls) {
      expect(call.options.duration).toBe(0);
      expect(call.keyframes[0]).toEqual(call.keyframes[call.keyframes.length - 1]);
    }
  });

  it('stagger the initial batch when motion is on', () => {
    installAnimate();
    render(
      <StaggerGroup>
        {['a', 'b', 'c'].map((k) => (
          <div key={k}>{k}</div>
        ))}
      </StaggerGroup>,
    );
    const delays = animateCalls.map((c) => c.options.delay);
    expect(delays).toEqual([0, 22, 44]);
    expect(animateCalls.every((c) => (c.options.duration as number) > 0)).toBe(true);
  });
});

function BurstHost() {
  const { burst, node } = useSparkleBurst();
  return (
    <div style={{ position: 'relative' }}>
      <button onClick={burst}>send</button>
      {node}
    </div>
  );
}

describe('SparkleBurst', () => {
  it('spawns six decorative particles and removes them after the lifetime', () => {
    vi.useFakeTimers();
    const { container } = render(<BurstHost />);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    const layer = container.querySelector('.closure-sparkle-burst');
    expect(layer).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelectorAll('.closure-sparkle-burst__particle')).toHaveLength(6);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(container.querySelector('.closure-sparkle-burst')).toBeNull();
  });

  it('is a no-op under reduced motion', () => {
    document.documentElement.dataset.motion = 'reduced';
    const { container } = render(<BurstHost />);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(container.querySelector('.closure-sparkle-burst__particle')).toBeNull();
  });

  it('Sparkle is hidden from assistive tech', () => {
    const { container } = render(<Sparkle variant="outline" size="lg" />);
    const svg = container.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('width', '24');
  });
});

describe('NavIndicator', () => {
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
  beforeEach(() => {
    rectSpy.mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'list')
        return DOMRect.fromRect({ x: 20, y: 100, width: 200, height: 300 });
      const index = ['a', 'b', 'c'].indexOf(this.dataset.k ?? '');
      if (index >= 0)
        return DOMRect.fromRect({ x: 24, y: 100 + index * 36, width: 180, height: 36 });
      return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });
  });
  afterAll(() => {
    rectSpy.mockRestore();
  });

  function Nav({ selected }: { selected: string | null }) {
    return (
      <div data-testid="list" style={{ position: 'relative' }}>
        {['a', 'b', 'c'].map((k) => (
          <button key={k} data-k={k} aria-current={selected === k ? 'page' : undefined}>
            {k}
          </button>
        ))}
        <NavIndicator selector='[aria-current="page"]' selectionKey={selected} />
      </div>
    );
  }
  const indicator = () => document.querySelector<HTMLElement>('[data-nav-indicator]')!;

  it('places onto the selected item and animates the stretch-then-settle move', () => {
    installAnimate();
    const { rerender } = render(<Nav selected="a" />);
    expect(indicator()).toHaveAttribute('aria-hidden', 'true');
    expect(indicator().style.transform).toBe('translate(4px, 10px) scaleY(1)');
    expect(indicator().style.height).toBe('16px');
    expect(animateCalls).toHaveLength(0); // first placement is instant

    rerender(<Nav selected="c" />);
    expect(indicator().style.transform).toBe('translate(4px, 82px) scaleY(1)');
    expect(animateCalls).toHaveLength(1);
    const [from, stretch, settle] = animateCalls[0].keyframes;
    expect(from.transform).toBe('translate(4px, 10px) scaleY(1)');
    expect(stretch.transform).toBe('translate(4px, 10px) scaleY(5.5)');
    expect(settle.transform).toBe('translate(4px, 82px) scaleY(1)');
  });

  it('moves instantly under reduced motion and hides without a selection', () => {
    installAnimate();
    document.documentElement.dataset.motion = 'reduced';
    const { rerender } = render(<Nav selected="a" />);
    rerender(<Nav selected="b" />);
    expect(indicator().style.transform).toBe('translate(4px, 46px) scaleY(1)');
    expect(animateCalls).toHaveLength(0);
    rerender(<Nav selected={null} />);
    expect(indicator()).toHaveAttribute('data-hidden', 'true');
  });

  it('works without ResizeObserver or Web Animations (jsdom guards)', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { rerender } = render(<Nav selected="a" />);
    rerender(<Nav selected="b" />);
    expect(indicator().style.transform).toBe('translate(4px, 46px) scaleY(1)');
  });
});

describe('useGlassPointer', () => {
  function Glass() {
    const ref = useRef<HTMLDivElement>(null);
    useGlassPointer(ref);
    return (
      <div ref={ref} data-testid="glass" className="closure-glass closure-glass--interactive" />
    );
  }
  // jsdom has no PointerEvent (fireEvent.pointerMove drops clientX); a MouseEvent
  // carrying the pointer type exercises the same listener.
  const pointerMove = (el: HTMLElement, clientX: number, clientY: number) =>
    act(() => {
      el.dispatchEvent(new MouseEvent('pointermove', { clientX, clientY, bubbles: true }));
    });
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  it('writes pointer percentages and resets on leave', () => {
    render(<Glass />);
    const el = screen.getByTestId('glass');
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 100, y: 100, width: 200, height: 100 }),
    );
    pointerMove(el, 150, 175);
    expect(el.style.getPropertyValue('--glass-x')).toBe('25%');
    expect(el.style.getPropertyValue('--glass-y')).toBe('75%');
    fireEvent.pointerLeave(el);
    expect(el.style.getPropertyValue('--glass-x')).toBe('');
  });

  it('is a no-op with reduced motion or transparency off', () => {
    render(<Glass />);
    const el = screen.getByTestId('glass');
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 100, height: 100 }),
    );
    document.documentElement.dataset.transparency = 'off';
    pointerMove(el, 50, 50);
    expect(el.style.getPropertyValue('--glass-x')).toBe('');
    delete document.documentElement.dataset.transparency;
    document.documentElement.dataset.motion = 'reduced';
    pointerMove(el, 50, 50);
    expect(el.style.getPropertyValue('--glass-x')).toBe('');
  });
});
