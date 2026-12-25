import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installHoverEllipsisScroll,
  MARQUEE_END_PAUSE_MS,
  MARQUEE_HOVER_DELAY_MS,
  MARQUEE_START_PAUSE_MS,
} from '../src/shared/components/motion/hoverEllipsisScroll';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { Select } from '../src/shared/components/fluent/overlays';
import { useAppStore } from '../src/shared/store/appStore';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return {
    useAppStore: create(() => ({
      theme: 'light',
      themePalette: 'sakura',
      transparencyEffects: true,
      animationEffects: true,
      resolvedLocale: 'zh-CN',
    })),
  };
});

function setOverflowMetrics(el: HTMLElement, clientWidth: number, scrollWidth: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => clientWidth });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => scrollWidth });
}

function setSingleLineEllipsisStyle(el: HTMLElement, extra?: Partial<CSSStyleDeclaration>): void {
  el.style.whiteSpace = 'nowrap';
  el.style.overflowX = 'hidden';
  el.style.overflow = 'hidden';
  el.style.textOverflow = 'ellipsis';
  if (extra) {
    Object.assign(el.style, extra);
  }
}

function mockAnchorRect(el: HTMLElement, rect: Partial<DOMRect>): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: rect.left ?? 40,
    y: rect.top ?? 120,
    left: rect.left ?? 40,
    top: rect.top ?? 120,
    right: (rect.left ?? 40) + (rect.width ?? 160),
    bottom: (rect.top ?? 120) + (rect.height ?? 28),
    width: rect.width ?? 160,
    height: rect.height ?? 28,
    toJSON: () => ({}),
  });
}

describe('hoverEllipsisScroll', () => {
  let reducedMotionMatches = false;
  let nowMs = 0;
  let rafSeq = 0;
  let rafQueue = new Map<number, FrameRequestCallback>();

  const flushFrame = (deltaMs: number) => {
    nowMs += deltaMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
  };

  const advanceFrames = (totalMs: number, stepMs = totalMs) => {
    let remaining = totalMs;
    while (remaining > 0) {
      const dt = Math.min(stepMs, remaining);
      flushFrame(dt);
      remaining -= dt;
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    reducedMotionMatches = false;
    nowMs = 1000;
    rafSeq = 0;
    rafQueue = new Map();

    delete document.documentElement.dataset.motion;
    document.documentElement.lang = '';

    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' && reducedMotionMatches,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });

    useAppStore.setState({
      theme: 'light',
      themePalette: 'sakura',
      transparencyEffects: true,
      animationEffects: true,
      resolvedLocale: 'zh-CN',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.motion;
    document.querySelectorAll('[data-closure-marquee-tooltip]').forEach((el) => el.remove());
  });

  it('does not trigger for non-overflowing or sub-pixel (<2px) elements', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { container } = render(
        <div>
          <span data-testid="fit">Short label</span>
          <span data-testid="subpixel">Almost fitting label</span>
        </div>,
      );
      const fit = container.querySelector<HTMLElement>('[data-testid="fit"]')!;
      const subpixel = container.querySelector<HTMLElement>('[data-testid="subpixel"]')!;
      setSingleLineEllipsisStyle(fit);
      setSingleLineEllipsisStyle(subpixel);
      setOverflowMetrics(fit, 120, 120);
      setOverflowMetrics(subpixel, 120, 121); // 1px < 2px threshold (DPI tolerance)

      fireEvent.pointerOver(fit, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 100);
      flushFrame(50);
      expect(fit).not.toHaveClass('closure-marquee-active');
      expect(fit.scrollLeft).toBe(0);

      fireEvent.pointerOver(subpixel, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 100);
      flushFrame(50);
      expect(subpixel).not.toHaveClass('closure-marquee-active');
      expect(subpixel.scrollLeft).toBe(0);
    } finally {
      uninstall();
    }
  });

  it('starts smooth ping-pong scrollLeft after 240ms dwell, updates edge masks, and resets on leave/pointerdown/wheel', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { getByTestId } = render(
        <div data-testid="outside">
          <span data-testid="ellipsis">这是一段非常长而且会被省略号截断的标题文字内容</span>
        </div>,
      );
      const el = getByTestId('ellipsis');
      const outside = getByTestId('outside');
      setSingleLineEllipsisStyle(el);
      setOverflowMetrics(el, 100, 180); // maxScroll = 80px -> ~2s at 40px/s

      fireEvent.pointerOver(el, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS - 40);
      expect(el).not.toHaveClass('closure-marquee-active');

      vi.advanceTimersByTime(40);
      expect(el).toHaveClass('closure-marquee-active');
      expect(el.getAttribute('data-marquee-edge')).toBe('right');

      // First frame anchors timestamp; next 1000ms advances ~40px (middle -> both edges faded)
      flushFrame(0);
      advanceFrames(1000, 100);
      expect(el.scrollLeft).toBeGreaterThan(35);
      expect(el.scrollLeft).toBeLessThan(45);
      expect(el.getAttribute('data-marquee-edge')).toBe('both');

      // Advance another 1100ms to reach maxScroll = 80px (end -> left edge faded only)
      advanceFrames(1100, 100);
      expect(el.scrollLeft).toBe(80);
      expect(el.getAttribute('data-marquee-edge')).toBe('left');

      // Stays paused at end during 900ms pause
      advanceFrames(MARQUEE_END_PAUSE_MS - 100, 100);
      expect(el.scrollLeft).toBe(80);

      // Completes pause and returns smoothly to 0
      advanceFrames(2000, 100);
      expect(el.scrollLeft).toBe(0);
      expect(el.getAttribute('data-marquee-edge')).toBe('right');

      // After 700ms start pause, loops forward again
      advanceFrames(MARQUEE_START_PAUSE_MS + 500, 100);
      expect(el.scrollLeft).toBeGreaterThan(0);

      // Leaving resets scrollLeft to 0 and clears active class & edge attribute
      fireEvent.pointerOut(el, { relatedTarget: outside });
      expect(el.scrollLeft).toBe(0);
      expect(el).not.toHaveClass('closure-marquee-active');
      expect(el.hasAttribute('data-marquee-edge')).toBe(false);

      // Re-activate and verify pointerdown stops & resets immediately
      fireEvent.pointerOver(el, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(600, 50);
      expect(el.scrollLeft).toBeGreaterThan(0);
      fireEvent.pointerDown(el);
      expect(el.scrollLeft).toBe(0);
      expect(el).not.toHaveClass('closure-marquee-active');

      // Re-activate and verify wheel stops & resets immediately
      fireEvent.pointerOver(el, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(600, 50);
      expect(el.scrollLeft).toBeGreaterThan(0);
      fireEvent.wheel(el);
      expect(el.scrollLeft).toBe(0);
      expect(el).not.toHaveClass('closure-marquee-active');
    } finally {
      uninstall();
    }
  });

  it('resolves child text leaf when hovering an icon inside an atlas-row button or Fluent Option without scrolling the icon', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { container } = render(
        <div>
          <button
            type="button"
            className="fui-Button atlas-row"
            title="学园银杏通学道（280m · 步行5分钟）"
          >
            <span className="fui-Button__icon" data-testid="quote-icon">
              <svg width="16" height="16">
                <path data-testid="quote-svg-path" d="M0 0h16v16H0z" />
              </svg>
            </span>
            <span className="atlas-row__title" data-testid="atlas-title">
              学园银杏通学道（280m · 步行5分钟）
            </span>
          </button>

          <div role="option" className="fui-Option" aria-selected="true" data-testid="option-row">
            <span className="fui-Option__checkIcon" data-testid="option-check">
              <svg width="16" height="16" />
            </span>
            <span className="closure-option__text" data-testid="option-text">
              一个特别长的模型配置下拉选项名称（带版本号与额外说明）
            </span>
          </div>
        </div>,
      );

      const atlasBtn = container.querySelector<HTMLElement>('.atlas-row')!;
      const quotePath = container.querySelector<SVGPathElement>('[data-testid="quote-svg-path"]')!;
      const atlasTitle = container.querySelector<HTMLElement>('[data-testid="atlas-title"]')!;
      setSingleLineEllipsisStyle(atlasTitle);
      setOverflowMetrics(atlasTitle, 140, 260);

      // Hover directly on the SVG <path> inside the left quote icon
      fireEvent.pointerOver(quotePath, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(500, 50);

      expect(atlasTitle).toHaveClass('closure-marquee-active');
      expect(atlasTitle.scrollLeft).toBeGreaterThan(10);
      expect(atlasBtn).not.toHaveClass('closure-marquee-active');
      expect(atlasBtn.scrollLeft).toBe(0);

      // Moving pointer from icon onto title inside the same .atlas-row keeps scrolling uninterrupted
      const midScroll = atlasTitle.scrollLeft;
      fireEvent.pointerOut(quotePath, { relatedTarget: atlasTitle });
      fireEvent.pointerOver(atlasTitle, { pointerType: 'mouse' });
      advanceFrames(250, 50);
      expect(atlasTitle.scrollLeft).toBeGreaterThan(midScroll);

      // Now hover check icon inside a Fluent Option
      const optionCheck = container.querySelector<HTMLElement>('[data-testid="option-check"]')!;
      const optionText = container.querySelector<HTMLElement>('[data-testid="option-text"]')!;
      setSingleLineEllipsisStyle(optionText);
      setOverflowMetrics(optionText, 120, 280);

      fireEvent.pointerOut(atlasTitle, { relatedTarget: optionCheck });
      expect(atlasTitle.scrollLeft).toBe(0);

      fireEvent.pointerOver(optionCheck, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(500, 50);

      expect(optionText).toHaveClass('closure-marquee-active');
      expect(optionText.scrollLeft).toBeGreaterThan(10);
      expect(optionCheck.scrollLeft).toBe(0);
    } finally {
      uninstall();
    }
  });

  it('suppresses duplicate native title during active scroll and restores it on leave, while keeping explanatory titles intact', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const fullText = '学园银杏通学道（280m · 步行5分钟）';
      const { getByTestId } = render(
        <div data-testid="outside">
          <button type="button" className="atlas-row" title={fullText} data-testid="dup-btn">
            <span className="atlas-row__title" data-testid="dup-title">
              {fullText}
            </span>
          </button>
          <button
            type="button"
            className="atlas-row"
            title="点击切换到该地点并定位画布"
            data-testid="hint-btn"
          >
            <span className="atlas-row__title" data-testid="hint-title">
              {fullText}
            </span>
          </button>
        </div>,
      );

      const outside = getByTestId('outside');
      const dupBtn = getByTestId('dup-btn');
      const dupTitle = getByTestId('dup-title');
      setSingleLineEllipsisStyle(dupTitle);
      setOverflowMetrics(dupTitle, 100, 240);

      fireEvent.pointerOver(dupBtn, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      expect(dupBtn.hasAttribute('title')).toBe(false);

      fireEvent.pointerOut(dupBtn, { relatedTarget: outside });
      expect(dupBtn.getAttribute('title')).toBe(fullText);

      // Explanatory title that does not match/contain the target text must stay intact
      const hintBtn = getByTestId('hint-btn');
      const hintTitle = getByTestId('hint-title');
      setSingleLineEllipsisStyle(hintTitle);
      setOverflowMetrics(hintTitle, 100, 240);

      fireEvent.pointerOver(hintBtn, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      expect(hintTitle).toHaveClass('closure-marquee-active');
      expect(hintBtn.getAttribute('title')).toBe('点击切换到该地点并定位画布');
    } finally {
      uninstall();
    }
  });

  it('strictly excludes inputs, textareas, contenteditable, tiptap/ProseMirror, multiline clamps, scrollable overflow, and data-marquee-ignore', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { getByTestId } = render(
        <div>
          <input data-testid="input" defaultValue="Very long input value that overflows" />
          <textarea data-testid="textarea" defaultValue="Very long textarea value" />
          <div data-testid="ce" contentEditable suppressContentEditableWarning>
            Editable text that overflows
          </div>
          <div className="tiptap">
            <span data-testid="tiptap-child">Text inside tiptap editor</span>
          </div>
          <div className="ProseMirror">
            <span data-testid="pm-child">Text inside ProseMirror</span>
          </div>
          <div data-testid="multiline">Multi-line clamped paragraph text</div>
          <div data-testid="scrollable">Already scrollable overflow-x auto text</div>
          <div data-marquee-ignore="true">
            <span data-testid="ignored">Explicitly ignored ellipsis text</span>
          </div>
        </div>,
      );

      const excludedIds = [
        'input',
        'textarea',
        'ce',
        'tiptap-child',
        'pm-child',
        'ignored',
      ] as const;
      for (const id of excludedIds) {
        const el = getByTestId(id);
        setSingleLineEllipsisStyle(el);
        setOverflowMetrics(el, 80, 240);
        fireEvent.pointerOver(el, { pointerType: 'mouse' });
        vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 50);
        flushFrame(50);
        expect(el).not.toHaveClass('closure-marquee-active');
        expect(el.scrollLeft).toBe(0);
        expect(screen.queryByRole('tooltip')).toBeNull();
      }

      const multiline = getByTestId('multiline');
      multiline.style.whiteSpace = 'normal';
      multiline.style.overflow = 'hidden';
      multiline.style.textOverflow = 'ellipsis';
      setOverflowMetrics(multiline, 80, 240);
      fireEvent.pointerOver(multiline, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 50);
      expect(multiline).not.toHaveClass('closure-marquee-active');

      const scrollable = getByTestId('scrollable');
      scrollable.style.whiteSpace = 'nowrap';
      scrollable.style.overflowX = 'auto';
      scrollable.style.textOverflow = 'ellipsis';
      setOverflowMetrics(scrollable, 80, 240);
      fireEvent.pointerOver(scrollable, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 50);
      expect(scrollable).not.toHaveClass('closure-marquee-active');
    } finally {
      uninstall();
    }
  });

  it('falls back to singleton acrylic tooltip without scrolling when reduced motion is enabled or on mixed icon+text containers', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { getByTestId } = render(
        <div data-testid="outside">
          <span data-testid="rm-leaf" title="减动效模式下应当以亚克力气泡展示完整内容">
            减动效模式下应当以亚克力气泡展示完整内容
          </span>
          <button type="button" data-testid="mixed-btn">
            <svg width="14" height="14" aria-hidden="true" />
            混合容器直接包含图标与裸文本
          </button>
        </div>,
      );
      const outside = getByTestId('outside');
      const rmLeaf = getByTestId('rm-leaf');
      setSingleLineEllipsisStyle(rmLeaf);
      setOverflowMetrics(rmLeaf, 100, 260);
      mockAnchorRect(rmLeaf, { left: 60, top: 180, width: 100, height: 24 });

      // Enable reduced motion via html[data-motion="reduced"]
      document.documentElement.dataset.motion = 'reduced';

      fireEvent.pointerOver(rmLeaf, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(100);

      expect(rmLeaf).not.toHaveClass('closure-marquee-active');
      expect(rmLeaf.scrollLeft).toBe(0);
      expect(rmLeaf.hasAttribute('title')).toBe(false);

      const tooltip = screen.getByRole('tooltip');
      expect(tooltip).toHaveClass('closure-marquee-tooltip', 'closure-acrylic', 'closure-tooltip');
      expect(tooltip).toHaveTextContent('减动效模式下应当以亚克力气泡展示完整内容');

      // Leaving removes tooltip and restores title
      fireEvent.pointerOut(rmLeaf, { relatedTarget: outside });
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(rmLeaf.getAttribute('title')).toBe('减动效模式下应当以亚克力气泡展示完整内容');

      // Also verify OS prefers-reduced-motion fallback
      delete document.documentElement.dataset.motion;
      reducedMotionMatches = true;
      fireEvent.pointerOver(rmLeaf, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      expect(rmLeaf).not.toHaveClass('closure-marquee-active');
      expect(screen.getByRole('tooltip')).toHaveTextContent(
        '减动效模式下应当以亚克力气泡展示完整内容',
      );
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('tooltip')).toBeNull();

      // Normal motion + mixed icon+bare-text container -> must NOT scroll icon, falls back to tooltip
      reducedMotionMatches = false;
      const mixedBtn = getByTestId('mixed-btn');
      setSingleLineEllipsisStyle(mixedBtn);
      setOverflowMetrics(mixedBtn, 90, 220);
      mockAnchorRect(mixedBtn, { left: 20, top: 10, width: 90, height: 28 });

      fireEvent.pointerOver(mixedBtn, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      expect(mixedBtn).not.toHaveClass('closure-marquee-active');
      expect(mixedBtn.scrollLeft).toBe(0);
      const mixedTip = screen.getByRole('tooltip');
      expect(mixedTip).toHaveTextContent('混合容器直接包含图标与裸文本');
      expect(mixedTip.dataset.placement).toBe('bottom'); // near top edge -> flips below anchor
    } finally {
      uninstall();
    }
  });

  it('activates on keyboard focus-visible and stops when text is selected or window blurs', () => {
    const uninstall = installHoverEllipsisScroll(document);
    try {
      const { getByTestId } = render(
        <div>
          <button type="button" className="atlas-row" data-testid="focus-btn">
            <span className="atlas-row__title" data-testid="focus-title">
              键盘焦点切换时也能平滑滚动显示的超长选项标题
            </span>
          </button>
          <button type="button" data-testid="other-btn">
            Other
          </button>
        </div>,
      );

      const focusBtn = getByTestId('focus-btn');
      const focusTitle = getByTestId('focus-title');
      const otherBtn = getByTestId('other-btn');
      setSingleLineEllipsisStyle(focusTitle);
      setOverflowMetrics(focusTitle, 110, 260);

      fireEvent.keyDown(document, { key: 'Tab' });
      fireEvent.focusIn(focusBtn);
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(500, 50);

      expect(focusTitle).toHaveClass('closure-marquee-active');
      expect(focusTitle.scrollLeft).toBeGreaterThan(10);

      // Focus moves away -> stops & resets
      fireEvent.focusOut(focusBtn, { relatedTarget: otherBtn });
      expect(focusTitle).not.toHaveClass('closure-marquee-active');
      expect(focusTitle.scrollLeft).toBe(0);

      // Window blur stops an active scroll
      fireEvent.pointerOver(focusBtn, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
      flushFrame(0);
      advanceFrames(400, 50);
      expect(focusTitle.scrollLeft).toBeGreaterThan(0);

      fireEvent(window, new Event('blur'));
      expect(focusTitle).not.toHaveClass('closure-marquee-active');
      expect(focusTitle.scrollLeft).toBe(0);

      // Active text selection prevents / cancels scrolling
      const getSelectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        isCollapsed: false,
        toString: () => '滚动显示',
      } as Selection);
      fireEvent.pointerOver(focusBtn, { pointerType: 'mouse' });
      vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS + 50);
      expect(focusTitle).not.toHaveClass('closure-marquee-active');
      getSelectionSpy.mockRestore();
    } finally {
      uninstall();
    }
  });

  it('mounts globally in ClosureFluentProvider (StrictMode safe) and syncs html.lang from resolvedLocale', () => {
    const view = render(
      <StrictMode>
        <ClosureFluentProvider>
          <span data-testid="provider-leaf">全局挂在 ClosureFluentProvider 下的长标题文本</span>
        </ClosureFluentProvider>
      </StrictMode>,
    );

    expect(document.documentElement.lang).toBe('zh-CN');
    act(() => {
      useAppStore.setState({ resolvedLocale: 'ja-JP' });
    });
    expect(document.documentElement.lang).toBe('ja-JP');

    const leaf = screen.getByTestId('provider-leaf');
    setSingleLineEllipsisStyle(leaf);
    setOverflowMetrics(leaf, 80, 200);

    fireEvent.pointerOver(leaf, { pointerType: 'mouse' });
    vi.advanceTimersByTime(MARQUEE_HOVER_DELAY_MS);
    flushFrame(0);
    advanceFrames(500, 50);
    expect(leaf).toHaveClass('closure-marquee-active');
    expect(leaf.scrollLeft).toBeGreaterThan(10);

    view.unmount();
    expect(leaf).not.toHaveClass('closure-marquee-active');
    expect(leaf.scrollLeft).toBe(0);
  });

  it('wraps Select <Option> label inside .closure-option__text in non-jsdom runtime while keeping text & selection intact', () => {
    const uaDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 ClosureElectron/1.0 Chrome/130.0.0.0',
    });
    const onChange = vi.fn();
    try {
      render(
        <ClosureFluentProvider>
          <Select aria-label="Model selector" value="a" onChange={onChange}>
            <option value="a">Short option A</option>
            <option value="b">Very long option B description that should scroll smoothly</option>
          </Select>
        </ClosureFluentProvider>,
      );

      const trigger = screen.getByRole('combobox', { name: 'Model selector' });
      fireEvent.click(trigger);

      const optionB = screen.getByRole('option', {
        name: 'Very long option B description that should scroll smoothly',
      });
      const textLeaf = optionB.querySelector('.closure-option__text');
      expect(textLeaf).not.toBeNull();
      expect(textLeaf).toHaveTextContent(
        'Very long option B description that should scroll smoothly',
      );

      fireEvent.click(optionB);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0][1]).toEqual({ value: 'b' });
    } finally {
      if (uaDescriptor) {
        Object.defineProperty(window.navigator, 'userAgent', uaDescriptor);
      }
    }
  });
});
