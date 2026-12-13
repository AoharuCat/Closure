import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  AlertBanner,
  FieldError,
  InlineNotice,
  StatusIndicator,
} from '../src/shared/components/feedback';
import { AnimatedMetric, SpringCollapse } from '../src/shared/components/motion';
import { EnhancedRuntimeErrorBanner } from '../src/shared/components/enhanced/EnhancedRuntimeErrorBanner';
import { useAppStore } from '../src/shared/store/appStore';

function wrap(node: ReactNode) {
  return <ClosureFluentProvider>{node}</ClosureFluentProvider>;
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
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
  useAppStore.setState({ animationEffects: true, resolvedLocale: 'zh-CN' } as Partial<
    ReturnType<typeof useAppStore.getState>
  >);
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  vi.unstubAllGlobals();
});

describe('Wave 15 · Feedback Primitives & Motion Foundation', () => {
  it('AlertBanner wraps Fluent MessageBar with Fluent Button actions and dismiss handler', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();

    const { container } = render(
      wrap(
        <AlertBanner
          intent="error"
          title="连接失败"
          action={{ label: '重试', onClick: onRetry }}
          onDismiss={onDismiss}
          dismissLabel="关闭告警"
          compact
        >
          服务暂时不可用
        </AlertBanner>,
      ),
    );

    const banner = screen.getByRole('alert');
    expect(banner.className).toContain('closure-alert-banner');
    expect(banner.className).toContain('closure-alert-banner--compact');
    expect(banner.className).toContain('fui-MessageBar');
    expect(screen.getByText('连接失败')).toBeTruthy();
    expect(screen.getByText('服务暂时不可用')).toBeTruthy();

    // All buttons inside AlertBanner are Fluent Buttons.
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.length).toBe(2);
    expect(buttons.every((btn) => btn.className.includes('fui-Button'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '关闭告警' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('EnhancedRuntimeErrorBanner delegates to AlertBanner and keeps testid/retry semantics', () => {
    const onRetry = vi.fn();
    render(wrap(<EnhancedRuntimeErrorBanner onRetry={onRetry} locale="zh-CN" compact />));

    const el = screen.getByTestId('enhanced-runtime-error');
    expect(el.getAttribute('role')).toBe('alert');
    expect(el.className).toContain('closure-alert-banner');
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('InlineNotice renders semantic intents, action, dismiss, and respects reduced motion', () => {
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    document.documentElement.dataset.motion = 'reduced';

    render(
      wrap(
        <InlineNotice
          intent="warning"
          title="上下文接近上限"
          action={{ label: '压缩', onClick: onAction }}
          onDismiss={onDismiss}
          dismissLabel="收起提示"
          data-testid="inline-notice"
        >
          建议压缩历史消息
        </InlineNotice>,
      ),
    );

    const notice = screen.getByTestId('inline-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.getAttribute('data-notice-intent')).toBe('warning');
    expect(screen.getByText('上下文接近上限')).toBeTruthy();
    expect(screen.getByText('建议压缩历史消息')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '压缩' }));
    expect(onAction).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '收起提示' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('FieldError renders compact alert row and returns null for empty children', () => {
    const { container, rerender } = render(wrap(<FieldError>{''}</FieldError>));
    expect(container.querySelector('[role="alert"]')).toBeNull();

    rerender(wrap(<FieldError>文件名不能为空</FieldError>));
    expect(screen.getByRole('alert').textContent).toContain('文件名不能为空');
  });

  it('StatusIndicator uses Fluent Spinner / PresenceBadge / CounterBadge and degrades running in static or reduced mode', () => {
    const { container, rerender } = render(
      wrap(<StatusIndicator status="running" label="同步中" count={3} />),
    );

    expect(container.querySelector('.fui-Spinner')).not.toBeNull();
    expect(screen.getByText('同步中')).toBeTruthy();
    expect(container.querySelector('.fui-CounterBadge')?.textContent).toBe('3');

    rerender(wrap(<StatusIndicator status="running" static label="静默运行" />));
    expect(container.querySelector('.fui-Spinner')).toBeNull();
    expect(container.querySelector('.fui-PresenceBadge')).not.toBeNull();

    rerender(wrap(<StatusIndicator status="success" label="完成" />));
    expect(container.querySelector('.fui-PresenceBadge')).not.toBeNull();

    rerender(wrap(<StatusIndicator status="error" visual="icon" label="异常" />));
    expect(container.querySelector('.closure-status-indicator__icon')).not.toBeNull();
  });

  it('AnimatedMetric cleanly falls back to static formatted span in jsdom and reduced motion', () => {
    render(
      wrap(
        <AnimatedMetric
          value={1234.5}
          locales="en-US"
          format={{ maximumFractionDigits: 1 }}
          prefix="~"
          suffix=" tok/s"
          data-testid="metric"
        />,
      ),
    );

    const el = screen.getByTestId('metric');
    expect(el.getAttribute('data-animated-metric')).toBe('static');
    expect(el.className).toContain('closure-animated-metric--tabular');
    expect(el.textContent).toBe('~1,234.5 tok/s');
  });

  it('SpringCollapse expands and collapses cleanly under both full and reduced motion', () => {
    const { rerender } = render(
      wrap(
        <SpringCollapse open={false}>
          <div>折叠内容</div>
        </SpringCollapse>,
      ),
    );
    expect(screen.queryByText('折叠内容')).toBeNull();

    rerender(
      wrap(
        <SpringCollapse open>
          <div>折叠内容</div>
        </SpringCollapse>,
      ),
    );
    expect(screen.getByText('折叠内容')).toBeTruthy();

    document.documentElement.dataset.motion = 'reduced';
    rerender(
      wrap(
        <SpringCollapse open={false}>
          <div>折叠内容</div>
        </SpringCollapse>,
      ),
    );
    expect(screen.queryByText('折叠内容')).toBeNull();
  });
});
