/** Exercise real Fluent portals; nested Escape and toast actions must not dismiss the parent. */
import { StrictMode, useMemo } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FluentSamples from '../src/dev/FluentSamples';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { ContextMenu } from '../src/shared/components/ContextMenu';
import { Tooltip } from '../src/shared/components/Tooltip';
import { LegacyMenuIcon } from '../src/shared/components/fluent/icons';
import { Toast } from '../src/shared/components/Toast';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { Button } from '@fluentui/react-components';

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
  // jsdom has no layout. Tabster deliberately treats a zero-size body as hidden.
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
  useAppStore.setState({ theme: 'light', resolvedLocale: 'en-US' });
  useToastStore.setState({ toasts: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function readPortalZIndex(portal: Element | null): string {
  if (!portal) return '';
  const computed = getComputedStyle(portal).zIndex;
  if (computed && computed !== 'auto') return computed;
  // jsdom 31 cssstyle returns 'auto' for unresolved CSS custom properties on z-index;
  // inspect the matching Griffel CSSStyleRule (inserted via sheet.insertRule) for the portal's classes.
  const classes = Array.from(portal.classList);
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (!('selectorText' in rule) || !('style' in rule)) continue;
      const styleRule = rule as CSSStyleRule;
      if (classes.some((cls) => styleRule.selectorText.includes(`.${cls}`))) {
        const z = styleRule.style.getPropertyValue('z-index').trim();
        if (z) return z;
      }
    }
  }
  return computed;
}

describe('Fluent shared overlays', () => {
  // Native events avoid user-event's read-only HTMLElement.focus descriptor,
  // which conflicts with Keyborg's native-focus instrumentation/teardown.
  const user = {
    click: async (element: HTMLElement) => {
      act(() => element.focus());
      fireEvent.click(element);
    },
    keyboard: async (_: '{Escape}') => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    },
    type: async (element: HTMLElement, value: string) => {
      fireEvent.change(element, { target: { value } });
    },
  };
  it('keeps the themed full-viewport feedback portal transparent without a toast', () => {
    render(
      <ClosureFluentProvider>
        <FluentSamples />
      </ClosureFluentProvider>,
    );
    const portal = document.querySelector('[data-closure-toast-portal]') as HTMLElement;
    expect(portal).not.toBeNull();
    expect(getComputedStyle(portal).position).toBe('fixed');
    expect(getComputedStyle(portal).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(screen.getByRole('heading', { name: 'Fluent component samples' })).toBeVisible();
  });
  it('supports dialog fields, nested menu and confirmation Escape, and focus return', async () => {
    const { container } = render(
      <StrictMode>
        <ClosureFluentProvider>
          <FluentSamples />
        </ClosureFluentProvider>
      </StrictMode>,
    );
    const trigger = screen.getByRole('button', { name: 'Open sample settings' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Settings dialog' });
    expect(container.contains(dialog)).toBe(false);
    expect(readPortalZIndex(dialog.closest('[data-portal-node]'))).toBe('var(--z-confirm-dialog)');
    const input = within(dialog).getByRole('textbox', { name: 'Sample profile name' });
    await waitFor(() => expect(input).toHaveFocus());
    await user.type(input, 'Preserved input');
    await user.click(within(dialog).getByRole('combobox'));
    const listbox = await screen.findByRole('listbox');
    expect(readPortalZIndex(listbox.closest('[data-portal-node]'))).toBe('var(--z-context-menu)');
    await user.click(await screen.findByRole('option', { name: 'Compact' }));
    const more = within(dialog).getByRole('button', { name: 'More actions' });
    await user.click(more);
    const menu = await screen.findByRole('menu');
    expect(menu).toBeInTheDocument();
    expect(readPortalZIndex(menu.closest('[data-portal-node]'))).toBe('var(--z-context-menu)');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(dialog).toBeInTheDocument();
    expect(more).toHaveFocus();
    await user.click(more);
    await user.click(await screen.findByRole('menuitem', { name: 'Reset sample fields' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reset these sample fields?' });
    await waitFor(() =>
      expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus(),
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(
      () => expect(screen.getByRole('dialog', { name: 'Settings dialog' })).toBeInTheDocument(),
      { timeout: 10000 },
    );
    await waitFor(() => expect(more).toHaveFocus());
    expect(input).toHaveValue('Preserved input');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('renders one toast for each store item in StrictMode and keeps actions usable with a modal open', async () => {
    const { container } = render(
      <StrictMode>
        <ClosureFluentProvider>
          <FluentSamples />
        </ClosureFluentProvider>
      </StrictMode>,
    );
    await user.click(screen.getByRole('button', { name: 'Open sample settings' }));
    await waitFor(() => expect(container).toHaveAttribute('aria-hidden', 'true'));
    const action = vi.fn();
    act(() =>
      useToastStore.setState({
        toasts: [
          {
            id: 'test-toast',
            message: 'Retry the save',
            level: 'error',
            duration: 10000,
            action: { label: 'Retry now', onClick: action },
          },
        ],
      }),
    );
    const retry = await screen.findByRole('button', { name: 'Retry now' });
    expect(screen.getAllByRole('button', { name: 'Retry now' })).toHaveLength(1);
    const toast = retry.closest('.fui-Toast')!;
    expect(container.contains(toast)).toBe(false);
    const portal = toast.closest('[data-closure-toast-portal]')!;
    expect(portal).toHaveAttribute('data-tabster-never-hide');
    const announcer = portal.querySelector('[aria-live="polite"]')!;
    await waitFor(() => expect(announcer).toHaveTextContent('Retry the save'));
    expect(portal.querySelector('[aria-live="assertive"]')).not.toHaveTextContent('Retry the save');
    expect(announcer.closest('[aria-hidden="true"]')).toBeNull();
    const modalInput = screen.getByRole('textbox', { name: 'Sample profile name' });
    expect(modalInput).toHaveFocus();
    fireEvent.keyDown(document, { key: 'M', code: '', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(toast.closest('[role="listitem"]')!.contains(document.activeElement)).toBe(true),
    );
    // Tabster may restore focus to the active modal after a deferred check.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(toast.closest('[role="listitem"]')).toContainElement(
      document.activeElement as HTMLElement,
    );
    await user.click(retry);
    expect(action).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Retry now' })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(modalInput).toHaveFocus());
  });

  it('keeps reopen-tab and toast focus shortcuts separate with both live handlers', async () => {
    const reopen = vi.fn();
    function IntegratedShortcuts() {
      const shortcuts = useMemo(() => ({ 'Shift+t': reopen }), []);
      useGlobalShortcuts(shortcuts);
      return (
        <>
          <Button>Editor</Button>
          <Toast />
        </>
      );
    }
    render(
      <ClosureFluentProvider>
        <IntegratedShortcuts />
      </ClosureFluentProvider>,
    );
    act(() =>
      useToastStore.setState({
        toasts: [{ id: 'notice', message: 'Saved draft', level: 'info', duration: 60000 }],
      }),
    );
    const editor = screen.getByRole('button', { name: 'Editor' });
    act(() => editor.focus());
    await screen.findByText('Saved draft');
    fireEvent.keyDown(document, { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(editor).toHaveFocus();
    fireEvent.keyDown(document, { key: 'M', code: 'KeyM', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(document.activeElement?.closest('[role="listitem"]')).not.toBeNull(),
    );
    expect(reopen).toHaveBeenCalledTimes(1);
    act(() => editor.focus());
    // Wrong ASCII letter must not misfire via physical KeyM (matchesKeyCode QWERTZ/AZERTY contract)
    fireEvent.keyDown(document, { key: 'X', code: 'KeyM', ctrlKey: true, shiftKey: true });
    expect(editor).toHaveFocus();
    // Remapped Latin layout (e.g. French AZERTY printed M on physical Semicolon) matches ASCII key
    fireEvent.keyDown(document, { key: 'M', code: 'Semicolon', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(document.activeElement?.closest('[role="listitem"]')).not.toBeNull(),
    );
    act(() => editor.focus());
    // Non-ASCII layout (e.g. Cyrillic) falls back to physical KeyM
    fireEvent.keyDown(document, { key: 'Ь', code: 'KeyM', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(document.activeElement?.closest('[role="listitem"]')).not.toBeNull(),
    );
    act(() => editor.focus());
    fireEvent.keyDown(document, { key: 'M', code: '', ctrlKey: true, shiftKey: true });
    await waitFor(() =>
      expect(document.activeElement?.closest('[role="listitem"]')).not.toBeNull(),
    );
    expect(reopen).toHaveBeenCalledTimes(1);
  });

  it('announces routine success once with the legacy polite priority', async () => {
    render(
      <ClosureFluentProvider>
        <FluentSamples />
      </ClosureFluentProvider>,
    );
    act(() =>
      useToastStore.setState({
        toasts: [{ id: 'saved', message: 'Saved draft', level: 'success', duration: 60000 }],
      }),
    );
    const portal = document.querySelector('[data-closure-toast-portal]')!;
    await waitFor(() =>
      expect(portal.querySelector('[aria-live="polite"]')).toHaveTextContent('Saved draft'),
    );
    expect(portal.querySelector('[aria-live="assertive"]')).not.toHaveTextContent('Saved draft');
    expect(
      screen.getAllByText('Saved draft').filter((node) => node.closest('.fui-Toast')),
    ).toHaveLength(1);
  });

  it('focuses cancel first and exposes the danger action in an alert confirmation', async () => {
    render(
      <ClosureFluentProvider>
        <FluentSamples />
      </ClosureFluentProvider>,
    );
    let result: Promise<boolean>;
    act(() => {
      result = useConfirmStore.getState().requestConfirm({
        title: 'Delete draft?',
        message: 'This cannot be undone.',
        variant: 'danger',
        confirmLabel: 'Delete draft',
      });
    });
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete draft?' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    const danger = within(dialog).getByRole('button', { name: 'Delete draft' });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(danger).toBeEnabled();
    expect(danger.className).not.toBe(cancel.className);
    fireEvent.click(danger);
    await expect(result!).resolves.toBe(true);
  });

  it('renders the legacy FileTabBar action icons rather than empty slots', () => {
    const names = [
      'push_pin',
      'close',
      'tab',
      'last_page',
      'history',
      'vertical_split',
      'horizontal_split',
      'view_sidebar',
    ];
    const { container } = render(
      <ClosureFluentProvider>
        <div>
          {names.map((name) => (
            <span key={name} data-action={name}>
              <LegacyMenuIcon name={name} />
            </span>
          ))}
        </div>
      </ClosureFluentProvider>,
    );
    for (const name of names)
      expect(container.querySelector(`[data-action="${name}"] svg`)).not.toBeNull();
  });

  it('opens context menu at a virtual pointer target, skips disabled actions and closes on Escape', async () => {
    const pick = vi.fn();
    const close = vi.fn();
    render(
      <ClosureFluentProvider>
        <ContextMenu
          x={100}
          y={120}
          onClose={close}
          items={[
            { type: 'item', label: 'Rename', icon: 'edit', onClick: pick },
            { type: 'item', label: 'Delete', icon: 'delete', disabled: true, onClick: pick },
            {
              type: 'item',
              label: 'Remove permanently',
              icon: 'delete',
              danger: true,
              onClick: pick,
            },
          ]}
        />
      </ClosureFluentProvider>,
    );
    const first = await screen.findByRole('menuitem', { name: 'Rename' });
    await waitFor(() => expect(first).toHaveFocus());
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(pick).not.toHaveBeenCalled();
    const danger = screen.getByRole('menuitem', { name: 'Remove permanently' });
    expect(danger.className).not.toBe(first.className);
    expect(danger).toBeEnabled();
    first.focus();
    await user.keyboard('{Escape}');
    expect(close).toHaveBeenCalled();
  });

  it('exposes descriptions on keyboard focus as well as hover', async () => {
    render(
      <ClosureFluentProvider>
        <Tooltip label="Helpful description" delay={0}>
          <Button>Help</Button>
        </Tooltip>
      </ClosureFluentProvider>,
    );
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', keyCode: 9 });
    act(() => screen.getByRole('button', { name: 'Help' }).focus());
    expect(screen.getByRole('button', { name: 'Help' })).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Helpful description');
    expect(readPortalZIndex(tooltip.closest('[data-portal-node]'))).toBe('var(--z-tooltip)');
  });

  it('passes plain content through the compatibility tooltip', () => {
    render(
      <ClosureFluentProvider>
        <Tooltip label="unused">Plain label</Tooltip>
      </ClosureFluentProvider>,
    );
    expect(screen.getByText('Plain label')).toBeInTheDocument();
  });
});
