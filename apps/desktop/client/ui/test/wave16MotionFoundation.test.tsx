import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  AnimatedShortList,
  ContentTransition,
  CopyIconButton,
  EASE_ENTER,
  EASE_EXIT,
  MotionProvider,
  SHORT_LIST_LAYOUT_MAX,
  SPRING_GENTLE,
  SPRING_SNAPPY,
  STAGGER_CAP_MS,
  STAGGER_STEP_MS,
  SpringCollapse,
  useCopyFeedback,
  useMotionFeaturesReady,
} from '../src/shared/components/motion';
import { SegmentedControl } from '../src/shared/components/SegmentedControl';
import { AlertBanner, InlineNotice } from '../src/shared/components/feedback';
import { DetailPane } from '../src/shared/components/detail-pane';
import { PanelBody } from '../src/shared/components/panel';
import { useAppStore } from '../src/shared/store/appStore';

const HERE = dirname(fileURLToPath(import.meta.url));

function wrap(node: ReactNode) {
  return <ClosureFluentProvider>{node}</ClosureFluentProvider>;
}

beforeAll(async () => {
  function ReadyProbe() {
    const ready = useMotionFeaturesReady();
    return <span data-testid="motion-warmup-probe">{ready ? 'ready' : 'loading'}</span>;
  }
  const view = render(
    <MotionProvider reduced={false}>
      <ReadyProbe />
    </MotionProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('motion-warmup-probe')).toHaveTextContent('ready'));
  view.unmount();
});

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  document.documentElement.dataset.motion = 'full';
  useAppStore.setState({
    animationEffects: true,
    resolvedLocale: 'en-US',
  } as Partial<ReturnType<typeof useAppStore.getState>>);
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Wave 16 · Motion presets contract (1A / 2C)', () => {
  it('exports critically-damped Fluent 2 springs, curves, stagger and short-list thresholds', () => {
    expect(SPRING_SNAPPY).toEqual({ type: 'spring', stiffness: 520, damping: 38, mass: 0.7 });
    expect(SPRING_GENTLE).toEqual({ type: 'spring', stiffness: 420, damping: 38, mass: 0.8 });
    expect(EASE_ENTER).toEqual({ duration: 0.2, ease: [0.1, 0.9, 0.2, 1] });
    expect(EASE_EXIT).toEqual({ duration: 0.12, ease: [1, 0, 1, 1] });
    expect(STAGGER_STEP_MS).toBe(22);
    expect(STAGGER_CAP_MS).toBe(150);
    expect(SHORT_LIST_LAYOUT_MAX).toBe(20);
  });
});

describe('Wave 16 · ContentTransition', () => {
  it('renders static visible DOM in jsdom and degrades to reduced under reduced motion', () => {
    const { rerender } = render(
      wrap(
        <ContentTransition transitionKey="tab-a" data-testid="ct">
          <span>Panel A</span>
        </ContentTransition>,
      ),
    );
    expect(screen.getByTestId('ct')).toHaveAttribute('data-content-transition', 'static');
    expect(screen.getByText('Panel A')).toBeVisible();

    rerender(
      wrap(
        <ContentTransition transitionKey="tab-b" data-testid="ct">
          <span>Panel B</span>
        </ContentTransition>,
      ),
    );
    expect(screen.getByText('Panel B')).toBeVisible();
    expect(screen.queryByText('Panel A')).toBeNull();

    document.documentElement.dataset.motion = 'reduced';
    rerender(
      wrap(
        <ContentTransition transitionKey="tab-c" data-testid="ct">
          <span>Panel C</span>
        </ContentTransition>,
      ),
    );
    expect(screen.getByTestId('ct')).toHaveAttribute('data-content-transition', 'reduced');
    expect(screen.getByText('Panel C')).toBeVisible();
  });

  it('uses animated m.div branch in non-jsdom Chromium/Electron runtimes and falls back under reduced motion', () => {
    const uaSpy = vi
      .spyOn(window.navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Electron/37.0.0 Chrome/138.0.0.0',
      );
    try {
      const { rerender } = render(
        wrap(
          <ContentTransition transitionKey="tab-a" data-testid="ct">
            <span>Panel A</span>
          </ContentTransition>,
        ),
      );
      expect(screen.getByTestId('ct')).toHaveAttribute('data-content-transition', 'animated');
      expect(screen.getByText('Panel A')).toBeInTheDocument();

      document.documentElement.dataset.motion = 'reduced';
      rerender(
        wrap(
          <ContentTransition transitionKey="tab-b" data-testid="ct">
            <span>Panel B</span>
          </ContentTransition>,
        ),
      );
      expect(screen.getByTestId('ct')).toHaveAttribute('data-content-transition', 'reduced');
      expect(screen.getByText('Panel B')).toBeVisible();
    } finally {
      uaSpy.mockRestore();
    }
  });

  it('preserves mounted children across active toggle while setting hidden + inert', () => {
    const { rerender } = render(
      wrap(
        <ContentTransition transitionKey="atlas" active={true} data-testid="atlas-ct">
          <input aria-label="Atlas draft" defaultValue="Map A" />
        </ContentTransition>,
      ),
    );
    const input = screen.getByLabelText('Atlas draft') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Map Edited' } });
    expect(screen.getByTestId('atlas-ct')).not.toHaveAttribute('hidden');

    rerender(
      wrap(
        <ContentTransition transitionKey="atlas" active={false} data-testid="atlas-ct">
          <input aria-label="Atlas draft" defaultValue="Map A" />
        </ContentTransition>,
      ),
    );
    const hiddenWrap = screen.getByTestId('atlas-ct');
    expect(hiddenWrap).toHaveAttribute('hidden');
    expect(hiddenWrap.hasAttribute('inert')).toBe(true);
    expect(hiddenWrap).toHaveAttribute('aria-hidden', 'true');

    rerender(
      wrap(
        <ContentTransition transitionKey="atlas" active={true} data-testid="atlas-ct">
          <input aria-label="Atlas draft" defaultValue="Map A" />
        </ContentTransition>,
      ),
    );
    const restored = screen.getByLabelText('Atlas draft') as HTMLInputElement;
    expect(restored).toBe(input);
    expect(restored.value).toBe('Map Edited');
  });
});

describe('Wave 16 · AnimatedShortList', () => {
  const makeItems = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `k-${i}`, label: `Item ${i}` }));

  it('animates <=20 items, degrades >20 items to static zero-layout, and honors reduced motion', () => {
    const { rerender } = render(
      wrap(
        <AnimatedShortList
          items={makeItems(5)}
          getKey={(it) => it.id}
          renderItem={(it) => <span>{it.label}</span>}
          role="list"
          itemRole="listitem"
          data-testid="short-list"
        />,
      ),
    );
    expect(screen.getByTestId('short-list')).toHaveAttribute(
      'data-animated-short-list',
      'animated',
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(5);

    rerender(
      wrap(
        <AnimatedShortList
          items={makeItems(21)}
          getKey={(it) => it.id}
          renderItem={(it) => <span>{it.label}</span>}
          role="list"
          itemRole="listitem"
          data-testid="short-list"
        />,
      ),
    );
    expect(screen.getByTestId('short-list')).toHaveAttribute('data-animated-short-list', 'static');
    expect(screen.getAllByRole('listitem')).toHaveLength(21);

    document.documentElement.dataset.motion = 'reduced';
    rerender(
      wrap(
        <AnimatedShortList
          items={makeItems(3)}
          getKey={(it) => it.id}
          renderItem={(it) => <span>{it.label}</span>}
          role="list"
          itemRole="listitem"
          data-testid="short-list"
        />,
      ),
    );
    expect(screen.getByTestId('short-list')).toHaveAttribute('data-animated-short-list', 'static');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });
});

describe('Wave 16 · CopyIconFeedback (useCopyFeedback + CopyIconButton)', () => {
  it('writes clipboard, switches to copied state, and resets after resetMs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { result } = renderHook(() => useCopyFeedback(1200));
    expect(result.current.copied).toBe(false);

    await act(async () => {
      const ok = await result.current.copy('hello closure');
      expect(ok).toBe(true);
    });
    expect(writeText).toHaveBeenCalledWith('hello closure');
    expect(result.current.copied).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(result.current.copied).toBe(false);
  });

  it('CopyIconButton morphs icon/label and suppresses copied feedback on clipboard error', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(
      wrap(
        <CopyIconButton
          text="chapter-body"
          label="Copy"
          copiedLabel="Copied"
          resetMs={1000}
          tooltip={false}
        />,
      ),
    );

    const btn = screen.getByRole('button', { name: 'Copy' });
    expect(btn).toHaveAttribute('data-copied', 'false');

    await act(async () => {
      fireEvent.click(btn);
    });
    expect(writeText).toHaveBeenCalledWith('chapter-body');
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveAttribute('data-copied', 'true');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveAttribute('data-copied', 'false');

    // Clipboard failure must not falsely mark copied.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    });
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveAttribute('data-copied', 'false');
    warnSpy.mockRestore();
  });
});

describe('Wave 16 · SpringCollapse keepMounted + inert', () => {
  it('keeps DOM mounted while closed and toggles inert, aria-hidden, and hidden cleanly', () => {
    const { rerender } = render(
      wrap(
        <SpringCollapse open={false} keepMounted data-testid="sc">
          <input aria-label="Local draft" defaultValue="initial" />
        </SpringCollapse>,
      ),
    );
    const el = screen.getByTestId('sc');
    const input = screen.getByLabelText('Local draft') as HTMLInputElement;
    expect(el.hidden).toBe(true);
    expect(el.hasAttribute('inert')).toBe(true);
    expect(el).toHaveAttribute('aria-hidden', 'true');

    rerender(
      wrap(
        <SpringCollapse open={true} keepMounted data-testid="sc">
          <input aria-label="Local draft" defaultValue="initial" />
        </SpringCollapse>,
      ),
    );
    expect(el.hidden).toBe(false);
    expect(el.hasAttribute('inert')).toBe(false);
    expect(el).not.toHaveAttribute('aria-hidden');
    fireEvent.change(input, { target: { value: 'edited' } });

    // Closing immediately restores inert + aria-hidden so Tab cannot enter mid-collapse.
    rerender(
      wrap(
        <SpringCollapse open={false} keepMounted data-testid="sc">
          <input aria-label="Local draft" defaultValue="initial" />
        </SpringCollapse>,
      ),
    );
    expect(el.hasAttribute('inert')).toBe(true);
    expect(el).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByLabelText('Local draft')).toBe(input);
    expect(input.value).toBe('edited');
  });

  it('renders visible content without first-frame opacity: 0 in jsdom and animates in Chromium/Electron', () => {
    const { rerender, unmount } = render(
      wrap(
        <SpringCollapse open={true} data-testid="sc-plain">
          <span>Visible body</span>
        </SpringCollapse>,
      ),
    );
    expect(screen.getByTestId('sc-plain')).toBeVisible();
    expect(screen.getByText('Visible body')).toBeVisible();

    rerender(
      wrap(
        <SpringCollapse open={false} data-testid="sc-plain">
          <span>Visible body</span>
        </SpringCollapse>,
      ),
    );
    expect(screen.queryByTestId('sc-plain')).toBeNull();
    unmount();

    const uaSpy = vi
      .spyOn(window.navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Electron/37.0.0 Chrome/138.0.0.0',
      );
    try {
      render(
        wrap(
          <SpringCollapse open={true} initial data-testid="sc-browser">
            <span>Browser body</span>
          </SpringCollapse>,
        ),
      );
      const browserEl = screen.getByTestId('sc-browser');
      expect(browserEl).toHaveAttribute('data-open', 'true');
      expect(screen.getByText('Browser body')).toBeInTheDocument();
    } finally {
      uaSpy.mockRestore();
    }
  });
});

describe('Wave 16 · SegmentedControl sliding indicator & AlertBanner motion', () => {
  it('renders layoutId sliding indicator on pill/compact and degrades to static fill under reduced motion', () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      wrap(
        <SegmentedControl
          aria-label="View mode"
          value="a"
          onChange={onChange}
          options={[
            { value: 'a', label: 'Edit' },
            { value: 'b', label: 'Preview' },
          ]}
        />,
      ),
    );
    const group = screen.getByRole('radiogroup', { name: 'View mode' });
    expect(group).toHaveClass('closure-segmented--animated');
    expect(container.querySelectorAll('.closure-segmented__indicator')).toHaveLength(1);
    expect(
      screen.getByRole('radio', { name: 'Edit' }).querySelector('.closure-segmented__indicator'),
    ).not.toBeNull();
    expect(
      screen.getByRole('radio', { name: 'Edit' }).querySelector('.closure-segmented__content'),
    ).not.toBeNull();

    rerender(
      wrap(
        <SegmentedControl
          aria-label="View mode"
          value="b"
          onChange={onChange}
          options={[
            { value: 'a', label: 'Edit' },
            { value: 'b', label: 'Preview' },
          ]}
        />,
      ),
    );
    expect(
      screen.getByRole('radio', { name: 'Preview' }).querySelector('.closure-segmented__indicator'),
    ).not.toBeNull();
    expect(
      screen.getByRole('radio', { name: 'Edit' }).querySelector('.closure-segmented__indicator'),
    ).toBeNull();

    document.documentElement.dataset.motion = 'reduced';
    rerender(
      wrap(
        <SegmentedControl
          aria-label="View mode"
          value="b"
          onChange={onChange}
          options={[
            { value: 'a', label: 'Edit' },
            { value: 'b', label: 'Preview' },
          ]}
        />,
      ),
    );
    expect(screen.getByRole('radiogroup', { name: 'View mode' })).not.toHaveClass(
      'closure-segmented--animated',
    );
    expect(container.querySelector('.closure-segmented__indicator')).toBeNull();
  });

  it('AlertBanner supports animated m.div entrance and skips wrapper when animated=false or reduced motion', () => {
    const { container, rerender } = render(
      wrap(<AlertBanner intent="error">Network error</AlertBanner>),
    );
    expect(container.querySelector('.closure-alert-banner__motion')).not.toBeNull();
    expect(screen.getByRole('alert')).toHaveClass('closure-alert-banner', 'fui-MessageBar');

    rerender(
      wrap(
        <AlertBanner intent="error" animated={false}>
          Network error
        </AlertBanner>,
      ),
    );
    expect(container.querySelector('.closure-alert-banner__motion')).toBeNull();
    expect(screen.getByRole('alert')).toBeInTheDocument();

    document.documentElement.dataset.motion = 'reduced';
    rerender(wrap(<AlertBanner intent="error">Network error</AlertBanner>));
    expect(container.querySelector('.closure-alert-banner__motion')).toBeNull();
  });

  it('DetailPane tabs and PanelBody stateKey wrap content in ContentTransition', () => {
    const { container } = render(
      wrap(
        <>
          <DetailPane
            open
            onClose={() => {}}
            label="Details"
            closeLabel="Close"
            resizeLabel="Resize"
            width={360}
            onResize={() => {}}
            title="Item"
            tabs={[
              { value: 'info', label: 'Info' },
              { value: 'links', label: 'Links' },
            ]}
            selectedTab="info"
            onTabSelect={() => {}}
          >
            <p>Tab body</p>
          </DetailPane>
          <PanelBody stateKey="ready" data-testid="pb">
            <p>Loaded</p>
          </PanelBody>
        </>,
      ),
    );
    expect(container.querySelector('.closure-detail-pane__tab-content')).toHaveAttribute(
      'data-transition-key',
      'info',
    );
    expect(screen.getByTestId('pb').querySelector('.closure-panel__state')).toHaveAttribute(
      'data-transition-key',
      'ready',
    );
  });
});

describe('Wave 16 · CSS reduced-motion gate & closure-card source locks', () => {
  const globalCss = readFileSync(resolve(HERE, '../src/shared/styles/global.css'), 'utf8');
  const scalesCss = readFileSync(resolve(HERE, '../src/shared/styles/scales.css'), 'utf8');
  const motionCss = readFileSync(resolve(HERE, '../src/shared/styles/motion.css'), 'utf8');
  const materialsCss = readFileSync(resolve(HERE, '../src/shared/styles/materials.css'), 'utf8');
  const borderBeamCss = readFileSync(
    resolve(HERE, '../src/features/agent-panel/composer/border-beam-overlay.css'),
    'utf8',
  );

  it('uses three-tier reduced-motion rules without 0.01ms wildcard hammer, scale: none, or scale: 1', () => {
    expect(scalesCss).toMatch(/--duration-reduced-fade:\s*150ms;/);
    expect(scalesCss).toMatch(/--duration-reduced-color:\s*120ms;/);

    const reducedIdx = motionCss.indexOf('html[data-motion="reduced"] {');
    const mediaIdx = motionCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedIdx).toBeGreaterThan(-1);
    expect(mediaIdx).toBeGreaterThan(reducedIdx);

    const reducedBlock = motionCss.slice(reducedIdx);
    const appSwitchBlock = motionCss.slice(reducedIdx, mediaIdx);
    const osMediaBlock = motionCss.slice(mediaIdx);

    expect(reducedBlock).toMatch(/--duration-fast:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-base:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-slow:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-gentle:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-reduced-fade:\s*150ms/);
    expect(reducedBlock).toMatch(/--duration-reduced-color:\s*120ms/);
    expect(reducedBlock).toContain('animation: none !important;');
    expect(reducedBlock).toContain('.workspace-sidebar--closing');
    expect(reducedBlock).toContain('.icon-rail--motion');
    expect(reducedBlock).toContain('transform: none !important;');
    // P1-1: LightningCSS downgrades `scale: none` to `transform: scale(1)`, overriding `transform: none`.
    expect(reducedBlock).not.toMatch(/\bscale:\s*none\b/);
    expect(reducedBlock).not.toMatch(/\bscale:\s*1\b/);
    expect(reducedBlock).toContain('var(--duration-reduced-fade, 150ms)');
    expect(reducedBlock).toContain('scroll-behavior: auto !important;');
    expect(globalCss).not.toMatch(/0\.01ms/);
    expect(motionCss).not.toMatch(/0\.01ms/);
    expect(borderBeamCss).not.toMatch(/0\.01ms/);
    expect(borderBeamCss).toMatch(/transition-duration:\s*0ms;/);
    expect(motionCss).toMatch(/@keyframes\s+closure-fade-in\b/);

    // P1-2: @media (prefers-reduced-motion: reduce) mirrors html[data-motion="reduced"] specificity
    // via html:root (0,1,1) so early-imported motion.css beats later layout/feature CSS and Griffel 0.01ms.
    for (const selector of [
      'html:root .workspace-agent-pane--motion',
      'html:root .icon-rail .icon-rail-btn',
      'html:root .icon-rail .icon-rail-btn.closure-nav-control',
      'html:root .icon-rail:not(.icon-rail--labelled) .icon-rail-label',
      'html:root .closure-onb-step-dot::after',
      'html:root .fui-Button',
    ]) {
      expect(osMediaBlock).toContain(selector);
    }

    const tierBNavRuleRe =
      /\.icon-rail \.icon-rail-btn\.closure-nav-control,\s*(?:html\[data-motion="reduced"\]|html:root) \.fui-Button\s*\{([^}]*)\}/;
    for (const block of [appSwitchBlock, osMediaBlock]) {
      const match = block.match(tierBNavRuleRe);
      expect(match?.[1]).toBeTruthy();
      expect(match![1]).toContain('background-color var(--duration-reduced-color, 120ms) linear');
      expect(match![1]).toContain('color var(--duration-reduced-color, 120ms) linear');
      expect(match![1]).toContain('border-color var(--duration-reduced-color, 120ms) linear');
      expect(match![1]).toContain('opacity var(--duration-reduced-fade, 150ms) linear !important');
      expect(match![1]).not.toMatch(/\b(?:width|transform)\b/);
    }
  });

  it('materials.css .closure-card uses --curve-decelerate-max and scopes :active scale(0.99) to interactive cards', () => {
    const cardSection = materialsCss.slice(materialsCss.indexOf('.closure-card {'));
    expect(cardSection).toContain('var(--duration-faster) var(--curve-decelerate-max)');
    expect(cardSection).toMatch(
      /:is\([^)]*button[^)]*\)\.closure-card:not\(:disabled, \[aria-disabled="true"\]\):active[\s\S]*transform:\s*scale\(0\.99\)/,
    );
  });
});

describe('MotionProvider cache, cold-start latch & outside-LazyMotion guards', () => {
  it('keeps AlertBanner, InlineNotice, CopyIconButton, and AnimatedShortList visible outside MotionProvider', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { container, rerender } = render(
      <>
        <AlertBanner intent="error">Standalone alert</AlertBanner>
        <InlineNotice intent="warning" data-testid="standalone-notice">
          Standalone notice
        </InlineNotice>
        <CopyIconButton text="abc" label="Copy" copiedLabel="Copied" tooltip={false} />
        <AnimatedShortList
          items={[{ id: '1', label: 'Row 1' }]}
          getKey={(it) => it.id}
          renderItem={(it) => <span>{it.label}</span>}
          data-testid="standalone-list"
        />
      </>,
    );

    expect(container.querySelector('.closure-alert-banner__motion')).toBeNull();
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByTestId('standalone-notice')).toBeVisible();
    expect(screen.getByTestId('standalone-list')).toHaveAttribute(
      'data-animated-short-list',
      'static',
    );

    // Clicking CopyIconButton outside MotionProvider must toggle without opacity: 0 freeze.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    });
    const copiedBtn = screen.getByRole('button', { name: 'Copied' });
    expect(copiedBtn).toHaveAttribute('data-copied', 'true');
    expect(copiedBtn.querySelector('.closure-copy-icon__glyph')).toBeNull();

    // Appending a new item to AnimatedShortList outside MotionProvider must stay visible.
    rerender(
      <>
        <AlertBanner intent="error">Standalone alert</AlertBanner>
        <InlineNotice intent="warning" data-testid="standalone-notice">
          Standalone notice
        </InlineNotice>
        <CopyIconButton text="abc" label="Copy" copiedLabel="Copied" tooltip={false} />
        <AnimatedShortList
          items={[
            { id: '1', label: 'Row 1' },
            { id: '2', label: 'Row 2' },
          ]}
          getKey={(it) => it.id}
          renderItem={(it) => <span>{it.label}</span>}
          data-testid="standalone-list"
        />
      </>,
    );
    expect(screen.getByText('Row 2')).toBeVisible();
  });

  it('latches pre-load readiness to prevent cold-start remount flash and caches FeatureBundle for subsequent MotionProvider mounts', async () => {
    vi.resetModules();
    let resolveBundle!: (value: unknown) => void;
    const bundlePromise = new Promise((resolve) => {
      resolveBundle = resolve;
    });
    const actualMotion = await vi.importActual<typeof import('motion/react')>('motion/react');
    vi.doMock(
      '../src/shared/components/motion/motionFeatures',
      async () => (await bundlePromise) as { default: typeof actualMotion.domMax },
    );

    try {
      const freshMotion = await import('../src/shared/components/motion');
      const freshFeedback = await import('../src/shared/components/feedback');
      const { MotionProvider: FreshProvider, useMotionFeaturesReady: useFreshReady } = freshMotion;
      const { AlertBanner: FreshAlert, InlineNotice: FreshNotice } = freshFeedback;
      const { AnimatedShortList: FreshList, CopyIconButton: FreshCopy } = freshMotion;

      function StatusProbe() {
        const ready = useFreshReady();
        return <span data-testid="fresh-ready">{ready ? 'true' : 'false'}</span>;
      }

      const first = render(
        <FreshProvider reduced={false}>
          <StatusProbe />
          <FreshAlert intent="error">Cold alert</FreshAlert>
          <FreshNotice intent="info" data-testid="cold-notice">
            Cold notice
          </FreshNotice>
          <FreshCopy label="Copy cold" tooltip={false} />
          <FreshList
            items={[{ id: 'a', label: 'Cold item' }]}
            getKey={(it) => it.id}
            renderItem={(it) => <span>{it.label}</span>}
            data-testid="cold-list"
          />
        </FreshProvider>,
      );

      expect(screen.getByTestId('fresh-ready')).toHaveTextContent('false');
      const alertNodeBefore = screen.getByRole('alert');
      const noticeNodeBefore = screen.getByTestId('cold-notice');
      expect(first.container.querySelector('.closure-alert-banner__motion')).toBeNull();
      expect(screen.getByTestId('cold-list')).toHaveAttribute('data-animated-short-list', 'static');

      await act(async () => {
        resolveBundle({ default: actualMotion.domMax });
        await bundlePromise;
      });
      await waitFor(() => expect(screen.getByTestId('fresh-ready')).toHaveTextContent('true'));

      // Pre-load mounted components MUST stay static without unmounting/remounting/flashing.
      expect(screen.getByRole('alert')).toBe(alertNodeBefore);
      expect(screen.getByTestId('cold-notice')).toBe(noticeNodeBefore);
      expect(first.container.querySelector('.closure-alert-banner__motion')).toBeNull();
      expect(screen.getByTestId('cold-list')).toHaveAttribute('data-animated-short-list', 'static');
      first.unmount();

      // Second MotionProvider mount synchronously receives cached FeatureBundle & ready=true.
      const second = render(
        <FreshProvider reduced={false}>
          <StatusProbe />
          <FreshAlert intent="error">Warm alert</FreshAlert>
          <FreshList
            items={[{ id: 'b', label: 'Warm item' }]}
            getKey={(it) => it.id}
            renderItem={(it) => <span>{it.label}</span>}
            data-testid="warm-list"
          />
        </FreshProvider>,
      );
      expect(screen.getByTestId('fresh-ready')).toHaveTextContent('true');
      expect(second.container.querySelector('.closure-alert-banner__motion')).not.toBeNull();
      expect(screen.getByTestId('warm-list')).toHaveAttribute(
        'data-animated-short-list',
        'animated',
      );
      second.unmount();
    } finally {
      vi.doUnmock('../src/shared/components/motion/motionFeatures');
      vi.resetModules();
    }
  });
});
