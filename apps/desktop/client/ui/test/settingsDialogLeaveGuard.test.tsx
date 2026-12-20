import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

const guardControl = vi.hoisted(() => ({
  guard: vi.fn<() => Promise<boolean>>(),
}));

vi.mock('../src/shared/components/settings/GeneralSettingsPage', async () => {
  const { useSettingsLeaveGuard } = await import(
    '../src/shared/components/settings/settingsLeaveGuard'
  );
  return {
    GeneralSettingsPage: () => {
      useSettingsLeaveGuard(guardControl.guard);
      return <div>General content</div>;
    },
  };
});
vi.mock('../src/shared/components/settings/AppearanceSettingsPage', () => ({
  AppearanceSettingsPage: () => <div>Appearance content</div>,
}));

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');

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
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    theme: 'light',
    settingsDialogOpen: true,
    settingsSectionTarget: null,
  });
  guardControl.guard.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  bodyRect.mockReset();
  offsetParent.mockReset();
});

async function openDialog(onClose = vi.fn()) {
  render(
    <ClosureFluentProvider>
      <SettingsDialog open onClose={onClose} />
    </ClosureFluentProvider>,
  );
  const dialog = await screen.findByRole('dialog', { name: 'Settings' });
  await within(dialog).findByText('General content');
  return { dialog, onClose };
}

describe('SettingsDialog leave guard', () => {
  it('blocks backdrop mouse and pointer presses while a leave guard is registered', async () => {
    guardControl.guard.mockResolvedValue(false);
    await openDialog();
    const backdrop = document.querySelector('.fui-DialogSurface__backdrop') as HTMLElement;
    expect(backdrop).not.toBeNull();
    expect(fireEvent.mouseDown(backdrop)).toBe(false);
    expect(fireEvent.pointerDown(backdrop)).toBe(false);
  });

  it('asks once for repeated close requests and restores focus into the dialog on cancel', async () => {
    let answer: (ok: boolean) => void = () => {};
    guardControl.guard.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    const { dialog, onClose } = await openDialog();
    const close = within(dialog).getByRole('button', { name: 'Close settings' });
    fireEvent.click(close);
    fireEvent.click(close);
    expect(guardControl.guard).toHaveBeenCalledTimes(1);
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    await act(async () => answer(false));
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(close);
    expect(guardControl.guard).toHaveBeenCalledTimes(2);
  });
});
