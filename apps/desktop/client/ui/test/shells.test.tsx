import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { Toast } from '../src/shared/components/Toast';
import {
  AppConfirmDialog,
  AppDialog,
  AppDrawer,
  EmptyState,
  LoadingState,
  MarkdownView,
  requestConfirm,
  requestConfirmWithChoice,
  sanitizeMarkdownHref,
  showAppToast,
} from '../src/shared/components/shells';
import { getActiveConfirmVariant } from '../src/shared/components/shells/requestConfirm';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

function wrap(node: ReactNode) {
  return <ClosureFluentProvider>{node}</ClosureFluentProvider>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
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
  useModalStackStore.setState({ entries: [] });
  useConfirmStore.setState({
    confirmOpen: false,
    confirmOptions: null,
    confirmResolve: null,
    confirmChoiceResolve: null,
  });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('W4A Unified Shells', () => {
  describe('<AppDialog>', () => {
    it('registers with modalStackStore, respects top-of-stack Escape, and yields announcements', () => {
      const onAnnouncementDismiss = vi.fn();
      useModalStackStore.getState().pushModal({
        id: 'whats-new',
        priority: 'announcement',
        dismiss: onAnnouncementDismiss,
      });

      const onClose = vi.fn();
      render(
        wrap(
          <AppDialog
            modalId="test-app-dialog"
            open
            onClose={onClose}
            title="Edit Settings"
            subtitle="Configure workspace behavior"
            size="lg"
            footer={<button type="button">Save</button>}
          >
            <div>Dialog body content</div>
          </AppDialog>,
        ),
      );

      expect(onAnnouncementDismiss).toHaveBeenCalledTimes(1);
      expect(useModalStackStore.getState().isTopModal('test-app-dialog')).toBe(true);
      expect(screen.getByText('Edit Settings')).toBeTruthy();
      expect(screen.getByText('Configure workspace behavior')).toBeTruthy();
      expect(screen.getByText('Dialog body content')).toBeTruthy();

      // Push a higher-priority modal: Escape should NOT dismiss lower dialog.
      useModalStackStore.getState().pushModal({ id: 'upper-confirm', priority: 'confirm' });
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();

      // Remove higher-priority modal: Escape now closes the top dialog.
      useModalStackStore.getState().removeModal('upper-confirm');
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('ignores Escape when an open menu, listbox, or alertdialog sits above a non-confirm dialog', () => {
      const onClose = vi.fn();
      render(
        wrap(
          <>
            <AppDialog
              modalId="test-app-dialog-menu-guard"
              open
              onClose={onClose}
              title="Guarded Dialog"
              data-testid="guarded-dialog"
            >
              <div>Body</div>
            </AppDialog>
            <div role="menu">Menu overlay</div>
          </>,
        ),
      );

      fireEvent.keyDown(window, { key: 'Escape' });
      fireEvent.keyDown(screen.getByTestId('guarded-dialog'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('<AppDrawer>', () => {
    it('slides from left/right, registers in modalStackStore, closes on Escape and backdrop click', () => {
      const onClose = vi.fn();
      render(
        wrap(
          <AppDrawer
            modalId="test-app-drawer"
            open
            onClose={onClose}
            side="left"
            size="md"
            title="Inspector Drawer"
            subtitle="Inspect details"
            data-testid="inspector-drawer"
          >
            <div>Drawer body</div>
          </AppDrawer>,
        ),
      );

      const drawer = screen.getByTestId('inspector-drawer');
      expect(drawer.getAttribute('role')).toBe('dialog');
      expect(drawer.getAttribute('data-side')).toBe('left');
      expect(useModalStackStore.getState().isTopModal('test-app-drawer')).toBe(true);

      fireEvent.click(screen.getByTestId('inspector-drawer-backdrop'));
      expect(onClose).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(2);
    });
  });

  describe('requestConfirm() + <AppConfirmDialog>', () => {
    it('resolves boolean asynchronously and supports danger/warning/primary variants', async () => {
      render(wrap(<AppConfirmDialog modalId="shell-confirm" />));

      let promise!: Promise<boolean>;
      act(() => {
        promise = requestConfirm({
          title: 'Delete Chapter?',
          message: 'This moves the file to trash.',
          variant: 'danger',
          confirmLabel: 'Move to Trash',
          cancelLabel: 'Keep',
        });
      });

      expect(screen.getByText('Delete Chapter?')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Move to Trash' }));
      await expect(promise).resolves.toBe(true);

      let cancelPromise!: Promise<boolean>;
      act(() => {
        cancelPromise = requestConfirm({
          title: 'Overwrite Draft?',
          message: 'Unsaved edits will be replaced.',
          variant: 'warning',
          confirmLabel: 'Overwrite',
          cancelLabel: 'Cancel',
        });
      });

      expect(screen.getByText('Overwrite Draft?')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await expect(cancelPromise).resolves.toBe(false);
    });

    it('supports choice selection via requestConfirmWithChoice', async () => {
      render(wrap(<AppConfirmDialog modalId="shell-confirm-choice" />));

      let promise!: Promise<{ confirmed: boolean; choice?: string }>;
      act(() => {
        promise = requestConfirmWithChoice({
          title: 'Apply Change',
          message: 'Choose target scope.',
          variant: 'primary',
          confirmLabel: 'Apply',
          cancelLabel: 'Cancel',
          choice: {
            label: 'Scope',
            defaultValue: 'chapter',
            options: [
              { value: 'chapter', label: 'Current Chapter' },
              { value: 'book', label: 'Whole Book' },
            ],
          },
        });
      });

      fireEvent.click(screen.getByLabelText('Whole Book'));
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      await expect(promise).resolves.toEqual({ confirmed: true, choice: 'book' });
    });

    it('resets semantic variant in .finally() so consecutive warning -> default calls do not bleed warning styling', async () => {
      render(wrap(<AppConfirmDialog modalId="shell-confirm-reset" />));

      // 1. Trigger warning confirm and close it
      let warnPromise!: Promise<boolean>;
      act(() => {
        warnPromise = requestConfirm({
          title: 'Warning Step',
          message: 'Be careful.',
          variant: 'warning',
          confirmLabel: 'Proceed',
          cancelLabel: 'Back',
        });
      });

      expect(getActiveConfirmVariant()).toBe('warning');
      expect(document.querySelector('.closure-app-dialog__icon--warning')).not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await expect(warnPromise).resolves.toBe(false);
      await waitFor(() => expect(getActiveConfirmVariant()).toBe('primary'));

      // 2. Subsequent default call directly via confirmStore must NOT inherit warning styling
      let rawStoreDefaultPromise!: Promise<boolean>;
      act(() => {
        rawStoreDefaultPromise = useConfirmStore.getState().requestConfirm({
          title: 'Default Store Step',
          message: 'Ordinary confirm.',
          variant: 'default',
          confirmLabel: 'OK',
          cancelLabel: 'Cancel',
        });
      });

      expect(screen.getByText('Default Store Step')).toBeTruthy();
      expect(document.querySelector('.closure-app-dialog__icon--warning')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      await expect(rawStoreDefaultPromise).resolves.toBe(true);

      // 3. Consecutive requestConfirm({ variant: 'warning' }) -> requestConfirm({ variant: 'default' })
      let warnChoicePromise!: Promise<{ confirmed: boolean; choice?: string }>;
      act(() => {
        warnChoicePromise = requestConfirmWithChoice({
          title: 'Warning Choice',
          message: 'Pick one.',
          variant: 'warning',
          confirmLabel: 'Confirm Choice',
          cancelLabel: 'Dismiss',
          choice: {
            label: 'Mode',
            defaultValue: 'a',
            options: [{ value: 'a', label: 'Option A' }],
          },
        });
      });
      expect(getActiveConfirmVariant()).toBe('warning');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      await expect(warnChoicePromise).resolves.toEqual({ confirmed: false });
      await waitFor(() => expect(getActiveConfirmVariant()).toBe('primary'));

      let defaultPromise!: Promise<boolean>;
      act(() => {
        defaultPromise = requestConfirm({
          title: 'Default Step',
          message: 'Clean default confirm.',
          variant: 'default',
          confirmLabel: 'Confirm Default',
          cancelLabel: 'No',
        });
      });
      expect(getActiveConfirmVariant()).toBe('default');
      expect(document.querySelector('.closure-app-dialog__icon--warning')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Default' }));
      await expect(defaultPromise).resolves.toBe(true);
      await waitFor(() => expect(getActiveConfirmVariant()).toBe('primary'));
    });

    it('keeps topmost alertdialog accessible (not aria-hidden) after Tabster 250ms hiddenUpdate when opened over another AppDialog', async () => {
      render(
        wrap(
          <>
            <AppDialog open onClose={vi.fn()} title="Outer Modal" modalId="outer-modal">
              <button type="button">Outer Action</button>
            </AppDialog>
            <AppConfirmDialog modalId="stacked-confirm" />
          </>,
        ),
      );

      // Let Tabster's MutationObserver register and activate the outer modalizer first,
      // mirroring real flows like DrawVariantsModal -> Adopt confirm.
      await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

      let promise!: Promise<boolean>;
      act(() => {
        promise = requestConfirm({
          title: 'Adopt Candidate Variant?',
          message: 'Confirm overwrite.',
          variant: 'primary',
          confirmLabel: 'Adopt & Write',
          cancelLabel: 'Cancel',
        });
      });

      const confirmDialog = await screen.findByRole('alertdialog');
      // Cross Tabster's 250ms `_hiddenUpdateTimer` window deterministically (zero real sleep).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(320);
      });
      expect(confirmDialog.getAttribute('aria-hidden')).toBeNull();
      expect(confirmDialog.classList.contains('closure-confirm-dialog')).toBe(true);
      fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Adopt & Write' }));
      await expect(promise).resolves.toBe(true);
    });

    it('keeps a closed-and-reopened dialog accessible across Tabster 250ms hiddenUpdate (no stale aria-hidden)', async () => {
      render(wrap(<AppConfirmDialog modalId="reopen-confirm" />));

      let first!: Promise<boolean>;
      act(() => {
        first = requestConfirm({
          title: 'First Confirm',
          message: 'Round 1.',
          confirmLabel: 'Confirm 1',
          cancelLabel: 'Cancel 1',
        });
      });
      const dialog1 = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog1).getByRole('button', { name: 'Confirm 1' }));
      await expect(first).resolves.toBe(true);

      // Immediately reopen before Tabster's 250ms close timer settles, then cross 320ms.
      let second!: Promise<boolean>;
      act(() => {
        second = requestConfirm({
          title: 'Second Confirm',
          message: 'Round 2.',
          confirmLabel: 'Confirm 2',
          cancelLabel: 'Cancel 2',
        });
      });
      const dialog2 = await screen.findByRole('alertdialog');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(320);
      });
      expect(dialog2.getAttribute('aria-hidden')).toBeNull();
      fireEvent.click(within(dialog2).getByRole('button', { name: 'Confirm 2' }));
      await expect(second).resolves.toBe(true);
    });

    it('restores background accessibility synchronously (0ms) on AppDialog close while keeping background aria-hidden while open', async () => {
      function Harness({ open }: { open: boolean }) {
        return wrap(
          <>
            <button type="button">Background Action</button>
            <AppDialog open={open} onClose={vi.fn()} title="Transient Modal" modalId="bg-restore">
              <button type="button">Dialog Action</button>
            </AppDialog>
          </>,
        );
      }

      const { rerender } = render(<Harness open />);
      await screen.findByRole('dialog');

      // Cross Tabster's 250ms `_hiddenUpdateTimer` deterministically (zero real sleep).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(320);
      });
      expect(screen.queryByRole('button', { name: 'Background Action' })).toBeNull();
      const hiddenAncestor = document.querySelector('[aria-hidden="true"]');
      expect(hiddenAncestor).not.toBeNull();

      // Close the last modal: background must become synchronously accessible at 0ms without waiting 250ms.
      act(() => {
        rerender(<Harness open={false} />);
      });
      expect(screen.getByRole('button', { name: 'Background Action' })).toBeTruthy();
      expect(document.querySelector('body > div[aria-hidden="true"]')).toBeNull();
    });
  });

  describe('<Toast> + showAppToast()', () => {
    it('forwards showAppToast() into toastStore and renders via the single mounted <Toast /> shell', async () => {
      const onUndo = vi.fn();
      render(wrap(<Toast />));

      act(() => {
        showAppToast({
          message: 'Entity renamed across 4 chapters',
          level: 'success',
          duration: 60_000,
          action: { label: 'Undo', onClick: onUndo },
        });
      });

      expect(await screen.findByText('Entity renamed across 4 chapters')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

      expect(onUndo).toHaveBeenCalledTimes(1);
      await waitFor(() => {
        expect(useToastStore.getState().toasts).toHaveLength(0);
      });
    });
  });

  describe('<MarkdownView>', () => {
    it('renders GFM blocks safely via React AST and neutralizes XSS vectors', () => {
      const md = [
        '# Chapter Notes',
        '',
        'A **bold** move and `inlineCode` plus <系统提示：支线开启>.',
        '',
        '<script>window.__xss = 1;</script>',
        '[Safe](https://example.com) and [Evil](javascript:alert(1))',
        '',
        '| Key | Value |',
        '| --- | --- |',
        '| Arc | Rising |',
        '',
        '<tool_call_placeholder>hidden</tool_call_placeholder>',
      ].join('\n');

      const { container } = render(wrap(<MarkdownView content={md} />));

      expect(container.querySelector('h1')?.textContent).toBe('Chapter Notes');
      expect(container.querySelector('strong')?.textContent).toBe('bold');
      expect(container.querySelector('code')?.textContent).toBe('inlineCode');
      expect(container.querySelector('script')).toBeNull();
      expect(container.textContent).toContain('<系统提示：支线开启>');
      expect(container.textContent).not.toContain('tool_call_placeholder');
      expect(container.querySelector('table')).not.toBeNull();

      const links = [...container.querySelectorAll('a')];
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute('href')).toBe('https://example.com');
      expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
      expect(container.textContent).toContain('Evil');
    });

    it('sanitizes URLs strictly (including protocol-relative and UNC backslash paths)', () => {
      expect(sanitizeMarkdownHref('https://closure.app/docs')).toBe('https://closure.app/docs');
      expect(sanitizeMarkdownHref('mailto:test@example.com')).toBe('mailto:test@example.com');
      expect(sanitizeMarkdownHref('#section-1')).toBe('#section-1');
      expect(sanitizeMarkdownHref('/docs/guide')).toBe('/docs/guide');
      expect(sanitizeMarkdownHref('./local-note')).toBe('./local-note');
      expect(sanitizeMarkdownHref('javascript:alert(1)')).toBeNull();
      expect(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>')).toBeNull();
      expect(sanitizeMarkdownHref('vbscript:msgbox(1)')).toBeNull();
      expect(sanitizeMarkdownHref('//evil.com/a')).toBeNull();
      expect(sanitizeMarkdownHref('/\\server\\share')).toBeNull();
      expect(sanitizeMarkdownHref('\\\\server\\share')).toBeNull();

      const { container } = render(
        wrap(<MarkdownView content="[ProtoRel](//evil.com/a) [Unc](/\server\share)" />),
      );
      expect(container.querySelectorAll('a')).toHaveLength(0);
      expect(container.textContent).toContain('ProtoRel');
      expect(container.textContent).toContain('Unc');
    });
  });

  describe('<EmptyState> & <LoadingState>', () => {
    it('renders EmptyState with optional badge and LoadingState variants with busy status', () => {
      const onCreate = vi.fn();
      render(
        wrap(
          <>
            <EmptyState
              iconName="book"
              badge="0 items"
              title="No drafts yet"
              description="Create your first chapter to begin."
              primaryAction={{ label: 'New Chapter', onClick: onCreate }}
            />
            <LoadingState variant="skeleton" rows={3} twoLine label="Loading outline" />
            <LoadingState variant="spinner" label="Indexing corpus" description="Please wait" />
            <LoadingState variant="inline" label="Syncing" />
          </>,
        ),
      );

      expect(screen.getByText('0 items')).toBeTruthy();
      expect(screen.getByText('No drafts yet')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'New Chapter' }));
      expect(onCreate).toHaveBeenCalledTimes(1);

      expect(
        screen.getByRole('status', { name: 'Loading outline' }).getAttribute('aria-busy'),
      ).toBe('true');
      expect(screen.getByRole('status', { name: 'Indexing corpus' })).toBeTruthy();
      expect(screen.getByRole('status', { name: 'Syncing' })).toBeTruthy();
    });
  });
});
