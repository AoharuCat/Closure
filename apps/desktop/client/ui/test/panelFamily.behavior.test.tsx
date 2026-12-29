/**
 * W1-C panel family (design §11.2): PanelShell states + accessible names,
 * PanelHeader action overflow, PanelSection keyboard toggle + aria-expanded,
 * PanelBody fade masks only while scrollable, PanelRow keyboard operation.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { ReactNode } from 'react';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelFooter,
  PanelHeader,
  PanelLoading,
  PanelRow,
  PanelSection,
  PanelShell,
  PanelToolbar,
  computeScrollEdges,
} from '../src/shared/components/panel';
import { FluentIcon } from '../src/shared/components/fluent';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({ theme: 'light', resolvedLocale: 'en-US' })) };
});

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');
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
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

const wrap = (node: ReactNode) =>
  render(<FluentProvider theme={webLightTheme}>{node}</FluentProvider>);
const icon = <FluentIcon name="add" />;

describe('PanelShell', () => {
  it('is named by its header title and maps surface to the shared material classes', () => {
    wrap(
      <>
        <PanelShell surface="chrome" data-testid="chrome">
          <PanelHeader title="Explorer" />
        </PanelShell>
        <PanelShell surface="layer" data-testid="layer">
          <PanelHeader title="Outline" titleAs="div" />
        </PanelShell>
        <PanelShell
          surface="floating"
          aria-label="Palette"
          data-testid="floating"
          className="legacy-selector"
        />
      </>,
    );
    const chrome = screen.getByRole('region', { name: 'Explorer' });
    expect(chrome).toBe(screen.getByTestId('chrome'));
    expect(chrome).toHaveClass('closure-panel', 'closure-panel--chrome');
    expect(chrome).not.toHaveClass('closure-layer');
    expect(screen.getByRole('heading', { name: 'Explorer', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Outline' })).toHaveClass('closure-layer');
    expect(screen.queryByRole('heading', { name: 'Outline' })).toBeNull();
    const floating = screen.getByRole('region', { name: 'Palette' });
    expect(floating).toHaveClass('closure-acrylic', 'legacy-selector');
    expect(floating).toHaveAttribute('data-surface', 'floating');
  });

  it('renders loading, empty and error states with accessible names', async () => {
    const onRetry = vi.fn();
    const onCreate = vi.fn();
    wrap(
      <PanelShell>
        <PanelHeader title="Search" count={3} subtitle="in project" />
        <PanelToolbar aria-label="filters" />
        <PanelLoading rows={3} />
        <PanelEmpty
          title="No results"
          description="Try another keyword"
          primaryAction={{ label: 'New file', onClick: onCreate }}
        />
        <PanelError message="Disk unavailable" onRetry={onRetry} />
        <PanelFooter>footer</PanelFooter>
      </PanelShell>,
    );
    const status = screen.getByRole('status', { name: 'Loading' });
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status.querySelectorAll('.closure-panel-loading__row')).toHaveLength(3);

    const empty = screen.getByRole('group', { name: 'No results' });
    expect(empty).toHaveAccessibleDescription('Try another keyword');
    expect(empty.querySelector('[data-sparkle]')?.closest('[aria-hidden="true"]')).not.toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: 'New file' }));
    expect(onCreate).toHaveBeenCalledTimes(1);

    expect(screen.getByText("Couldn't load")).toBeInTheDocument();
    expect(screen.getByText('Disk unavailable')).toBeInTheDocument();
    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toHaveAttribute('aria-label', 'Retry');
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    expect(screen.getByText('3')).toHaveClass('closure-panel__count');
  });
});

describe('PanelHeader actions', () => {
  it('shows at most three icon actions and moves the rest into the overflow menu', async () => {
    const calls: string[] = [];
    const actions = ['New', 'Refresh', 'Collapse', 'Reveal', 'Pin'].map((label, i) => ({
      key: label,
      label,
      icon,
      onClick: () => calls.push(label),
      ...(i === 1 ? { pressed: true } : {}),
      ...(i === 4 ? { pressed: false } : {}),
    }));
    wrap(
      <PanelShell>
        <PanelHeader title="Explorer" actions={actions} />
      </PanelShell>,
    );
    const header = screen.getByRole('region', { name: 'Explorer' });
    expect(within(header).getByRole('button', { name: 'New' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Refresh' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(header).getByRole('button', { name: 'Collapse' })).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'Reveal' })).toBeNull();

    fireEvent.click(within(header).getByRole('button', { name: 'New' }));
    const more = within(header).getByRole('button', { name: 'More actions' });
    act(() => more.focus());
    fireEvent.click(more);
    const reveal = await screen.findByRole('menuitem', { name: 'Reveal' });
    expect(screen.getByRole('menuitemcheckbox', { name: 'Pin' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    fireEvent.click(reveal);
    expect(calls).toEqual(['New', 'Reveal']);
  });
});

describe('PanelSection', () => {
  it('toggles with the keyboard and keeps aria-expanded in sync', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <PanelSection title="Chapters" count={2} onOpenChange={onOpenChange}>
        <p>Chapter one</p>
      </PanelSection>,
    );
    const toggle = screen.getByRole('button', { name: /Chapters/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('group', { name: /Chapters/ })).toHaveTextContent('Chapter one');
    expect(toggle).toHaveAttribute(
      'aria-controls',
      screen.getByRole('group', { name: /Chapters/ }).id,
    );

    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(screen.queryByText('Chapter one')).toBeNull());

    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Chapter one')).toBeInTheDocument();
  });

  it('starts collapsed with defaultOpen=false and renders nothing inside', () => {
    render(
      <PanelSection title="Archived" defaultOpen={false}>
        <p>hidden</p>
      </PanelSection>,
    );
    expect(screen.getByRole('button', { name: 'Archived' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByText('hidden')).toBeNull();
  });
});

describe('PanelBody fade masks', () => {
  it('computes edges only when content overflows', () => {
    expect(computeScrollEdges({ scrollTop: 0, scrollHeight: 100, clientHeight: 100 })).toEqual({
      top: false,
      bottom: false,
    });
    expect(computeScrollEdges({ scrollTop: 0, scrollHeight: 500, clientHeight: 100 })).toEqual({
      top: false,
      bottom: true,
    });
    expect(computeScrollEdges({ scrollTop: 200, scrollHeight: 500, clientHeight: 100 })).toEqual({
      top: true,
      bottom: true,
    });
    expect(computeScrollEdges({ scrollTop: 400, scrollHeight: 500, clientHeight: 100 })).toEqual({
      top: true,
      bottom: false,
    });
  });

  it('toggles data-scroll-top/bottom on scroll, and never shows masks when not scrollable', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    render(
      <PanelBody data-testid="body">
        <div>content</div>
      </PanelBody>,
    );
    const body = screen.getByTestId('body');
    expect(body).not.toHaveAttribute('data-scroll-top');
    expect(body).not.toHaveAttribute('data-scroll-bottom');

    const size = { scrollHeight: 500, clientHeight: 100, scrollTop: 0 };
    for (const key of ['scrollHeight', 'clientHeight'] as const) {
      Object.defineProperty(body, key, { configurable: true, get: () => size[key] });
    }
    Object.defineProperty(body, 'scrollTop', {
      configurable: true,
      get: () => size.scrollTop,
      set: (v) => {
        size.scrollTop = v;
      },
    });

    fireEvent.scroll(body);
    expect(body).toHaveAttribute('data-scroll-bottom', 'true');
    expect(body).not.toHaveAttribute('data-scroll-top');

    size.scrollTop = 200;
    fireEvent.scroll(body);
    expect(body).toHaveAttribute('data-scroll-top', 'true');
    expect(body).toHaveAttribute('data-scroll-bottom', 'true');

    size.scrollTop = 400;
    fireEvent.scroll(body);
    expect(body).toHaveAttribute('data-scroll-top', 'true');
    expect(body).not.toHaveAttribute('data-scroll-bottom');

    size.scrollHeight = 100;
    fireEvent.scroll(body);
    expect(body).not.toHaveAttribute('data-scroll-top');
    expect(body).not.toHaveAttribute('data-scroll-bottom');
  });
});

describe('PanelRow', () => {
  it('is keyboard operable when clickable and reflects selection', () => {
    const onClick = vi.fn();
    render(
      <>
        <PanelRow onClick={onClick} selected description="12 files" meta="3">
          Chapter 1
        </PanelRow>
        <PanelRow role="option" aria-selected={false} compact>
          Plain
        </PanelRow>
      </>,
    );
    const row = screen.getByRole('button', { name: /Chapter 1/ });
    expect(row).toHaveAttribute('tabindex', '0');
    expect(row).toHaveAttribute('data-selected', 'true');
    expect(row).toHaveClass('closure-panel-row--two-line');
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: ' ' });
    expect(onClick).toHaveBeenCalledTimes(2);
    const plain = screen.getByRole('option', { name: 'Plain' });
    expect(plain).toHaveAttribute('data-compact', 'true');
    expect(plain).not.toHaveAttribute('tabindex');
  });
});
