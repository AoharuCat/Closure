import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GlidingStreamCaret,
  MotionProvider,
  STREAM_CARET_ANCHOR_ATTR,
} from '../src/shared/components/motion';
import {
  closeIncompleteMarkdownForStream,
  injectActiveBlockStreamAnchor,
  renderAgentMessageMarkdown,
} from '../src/features/agent-panel/markdown';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.streamCaret;
  vi.restoreAllMocks();
});

function CaretHarness({
  active,
  disabled = false,
  measureKey,
  containerRect,
  anchorRect,
}: {
  active: boolean;
  disabled?: boolean;
  measureKey: number;
  containerRect?: Partial<DOMRect>;
  anchorRect?: Partial<DOMRect>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  return (
    <MotionProvider reduced={false}>
      <div
        ref={(el) => {
          (containerRef as { current: HTMLDivElement | null }).current = el;
          if (el && containerRect) {
            el.getBoundingClientRect = () => ({
              left: 0,
              top: 0,
              right: 400,
              bottom: 120,
              width: 400,
              height: 120,
              x: 0,
              y: 0,
              toJSON: () => ({}),
              ...containerRect,
            });
          }
        }}
        className="test-caret-host"
      >
        <p>
          <span>Streaming text</span>
          <span
            {...{ [STREAM_CARET_ANCHOR_ATTR]: 'true' }}
            ref={(el) => {
              if (el && anchorRect) {
                el.getBoundingClientRect = () => ({
                  left: 80,
                  top: 10,
                  right: 80,
                  bottom: 30,
                  width: 0,
                  height: 20,
                  x: 80,
                  y: 10,
                  toJSON: () => ({}),
                  ...anchorRect,
                });
              }
            }}
          />
        </p>
        <GlidingStreamCaret
          containerRef={containerRef}
          active={active}
          disabled={disabled}
          measureKey={measureKey}
        />
      </div>
    </MotionProvider>
  );
}

describe('GlidingStreamCaret & injectActiveBlockStreamAnchor (Wave 15 Phase 1)', () => {
  it('degrades gracefully with zero errors in jsdom when geometry is 0x0', () => {
    const { container } = render(<CaretHarness active measureKey={1} />);
    expect(container.querySelector('.closure-gliding-stream-caret')).toBeNull();
  });

  it('glides horizontally on same line and snaps cleanly on line wraps (|dy| > 6px)', () => {
    const { container, rerender } = render(
      <CaretHarness
        active
        measureKey={1}
        containerRect={{ left: 10, top: 20, width: 400, height: 120 }}
        anchorRect={{ left: 60, top: 24, height: 20 }}
      />,
    );

    const first = container.querySelector('.closure-gliding-stream-caret') as HTMLElement;
    expect(first).not.toBeNull();
    expect(first.getAttribute('data-caret-snap')).toBe('wrap');

    // Same line rightward shift (dy = 0 <= 6px) -> smooth glide
    rerender(
      <CaretHarness
        active
        measureKey={2}
        containerRect={{ left: 10, top: 20, width: 400, height: 120 }}
        anchorRect={{ left: 120, top: 24, height: 20 }}
      />,
    );
    expect(
      container.querySelector('.closure-gliding-stream-caret')?.getAttribute('data-caret-snap'),
    ).toBe('glide');

    // Wrap to next line (dy = +24 > 6px) -> quick snap without diagonal flight
    rerender(
      <CaretHarness
        active
        measureKey={3}
        containerRect={{ left: 10, top: 20, width: 400, height: 120 }}
        anchorRect={{ left: 20, top: 48, height: 20 }}
      />,
    );
    expect(
      container.querySelector('.closure-gliding-stream-caret')?.getAttribute('data-caret-snap'),
    ).toBe('wrap');
  });

  it('unmounts cleanly when streaming ends, reduced motion is on, or data-stream-caret="off"', async () => {
    const { container, rerender } = render(
      <CaretHarness
        active
        measureKey={1}
        containerRect={{ left: 0, top: 0, width: 400, height: 100 }}
        anchorRect={{ left: 80, top: 10, height: 20 }}
      />,
    );
    expect(container.querySelector('.closure-gliding-stream-caret')).not.toBeNull();

    // data-stream-caret="off" hides caret immediately
    await act(async () => {
      document.documentElement.setAttribute('data-stream-caret', 'off');
    });
    expect(container.querySelector('.closure-gliding-stream-caret')).toBeNull();

    await act(async () => {
      document.documentElement.removeAttribute('data-stream-caret');
    });
    expect(container.querySelector('.closure-gliding-stream-caret')).not.toBeNull();

    // data-motion="reduced" hides caret immediately
    await act(async () => {
      document.documentElement.setAttribute('data-motion', 'reduced');
    });
    expect(container.querySelector('.closure-gliding-stream-caret')).toBeNull();

    await act(async () => {
      document.documentElement.removeAttribute('data-motion');
    });
    expect(container.querySelector('.closure-gliding-stream-caret')).not.toBeNull();

    // active=false unmounts immediately
    rerender(
      <CaretHarness
        active={false}
        measureKey={2}
        containerRect={{ left: 0, top: 0, width: 400, height: 100 }}
        anchorRect={{ left: 80, top: 10, height: 20 }}
      />,
    );
    expect(container.querySelector('.closure-gliding-stream-caret')).toBeNull();
  });

  it('injects inline anchor inside bold, fenced code (before synthetic trailing newline), and GFM table cells', () => {
    const boldHtml = renderAgentMessageMarkdown(
      closeIncompleteMarkdownForStream('重点：**正在流式'),
    );
    const injectedBold = injectActiveBlockStreamAnchor(boldHtml, {
      includeCaretAnchor: true,
      freshTailChars: 2,
    });
    expect(injectedBold).toMatch(
      /<strong>正在<span class="stream-chunk(?:\s+closure-stream-reveal)?\s+is-fresh"[^>]*>流式<\/span><span data-stream-caret-anchor="true"/,
    );

    const codeHtml = renderAgentMessageMarkdown(
      closeIncompleteMarkdownForStream('```ts\nconst x = 1;'),
    );
    const injectedCode = injectActiveBlockStreamAnchor(codeHtml, {
      includeCaretAnchor: true,
      freshTailChars: 2,
    });
    expect(injectedCode).toMatch(
      /<span class="stream-chunk(?:\s+closure-stream-reveal)?\s+is-fresh"[^>]*>1;<\/span><span data-stream-caret-anchor="true"/,
    );
    expect(injectedCode).toMatch(/closure-stream-caret-anchor"><\/span>\n<\/code>/);

    const tableHtml = renderAgentMessageMarkdown(
      closeIncompleteMarkdownForStream('| 角色 | 状态 |\n| --- | --- |\n| 林渊 | **在线'),
    );
    const injectedTable = injectActiveBlockStreamAnchor(tableHtml, {
      includeCaretAnchor: true,
      freshTailChars: 2,
    });
    expect(injectedTable).toMatch(
      /<strong><span class="stream-chunk(?:\s+closure-stream-reveal)?\s+is-fresh"[^>]*>在线<\/span><span data-stream-caret-anchor="true"/,
    );
  });

  it('reuses a single ResizeObserver across streaming measureKey updates without re-observing per token', () => {
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observeSpy;
        unobserve = vi.fn();
        disconnect = disconnectSpy;
      },
    );

    const { rerender, unmount } = render(
      <CaretHarness
        active
        measureKey={1}
        containerRect={{ left: 0, top: 0, width: 400, height: 100 }}
        anchorRect={{ left: 40, top: 10, height: 20 }}
      />,
    );
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(0);

    for (let k = 2; k <= 5; k += 1) {
      rerender(
        <CaretHarness
          active
          measureKey={k}
          containerRect={{ left: 0, top: 0, width: 400, height: 100 }}
          anchorRect={{ left: 40 + k * 10, top: 10, height: 20 }}
        />,
      );
    }
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(0);

    unmount();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('inserts caret anchor after RCDATA/foreign-namespace trailing elements (<textarea>/<svg>) instead of inside them', () => {
    const taHtml = '<p>预览</p><textarea>draft</textarea>';
    const injectedTa = injectActiveBlockStreamAnchor(taHtml, {
      includeCaretAnchor: true,
      freshTailChars: 2,
    });
    expect(injectedTa).toContain('<textarea>draft</textarea><span data-stream-caret-anchor="true"');

    const svgHtml = '<p>图标</p><svg><text>Hi</text></svg>';
    const injectedSvg = injectActiveBlockStreamAnchor(svgHtml, {
      includeCaretAnchor: true,
      freshTailChars: 2,
    });
    expect(injectedSvg).toContain(
      '<svg><text>Hi</text></svg><span data-stream-caret-anchor="true"',
    );
  });
});
