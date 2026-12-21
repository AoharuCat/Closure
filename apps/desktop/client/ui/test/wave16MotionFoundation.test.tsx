import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  AnimatedShortList,
  CopyIconButton,
  MotionProvider,
  useMotionFeaturesReady,
} from '../src/shared/components/motion';
import { AlertBanner, InlineNotice } from '../src/shared/components/feedback';
import { useAppStore } from '../src/shared/store/appStore';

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

describe('Wave 16 · CopyIconButton clipboard error guard', () => {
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
