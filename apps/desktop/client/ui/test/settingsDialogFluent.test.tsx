import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useRestoreFocusTarget } from '../src/shared/components/fluent';

vi.mock('../src/shared/components/settings/GeneralSettingsPage', () => ({
  GeneralSettingsPage: () => <div>General content</div>,
}));
vi.mock('../src/shared/components/settings/AppearanceSettingsPage', () => ({
  AppearanceSettingsPage: () => <div>Appearance content</div>,
}));
vi.mock('../src/shared/components/settings/WritingSettingsPage', () => ({
  WritingSettingsPage: () => <div>Writing content</div>,
}));
vi.mock('../src/features/model-settings/ModelSettingsPage', () => ({
  ModelSettingsPage: () => <div>Model content</div>,
}));
vi.mock('../src/shared/components/settings/AgentSettingsPage', () => ({
  AgentSettingsPage: () => <div>Agent content</div>,
}));
vi.mock('../src/shared/components/settings/PersonaSettingsPage', () => ({
  PersonaSettingsPage: () => <div>Persona content</div>,
}));
vi.mock('../src/features/kb-index/KbIndexSettingsPage', () => ({
  KbIndexSettingsPage: () => <div>Index content</div>,
}));
vi.mock('../src/features/research-settings/ResearchSettingsPage', () => ({
  ResearchSettingsPage: () => <div>Research content</div>,
}));
vi.mock('../src/shared/components/settings/StudioServiceSettingsPage', () => ({
  StudioServiceSettingsPage: () => <div>Studio service content</div>,
}));
vi.mock('../src/shared/components/settings/StudioPreferencesSettingsPage', () => ({
  StudioPreferencesSettingsPage: () => <div>Studio preferences content</div>,
}));
vi.mock('../src/shared/components/settings/StudioDictionarySettingsPage', () => ({
  StudioDictionarySettingsPage: () => <div>Studio dictionary content</div>,
}));
vi.mock('../src/features/usage/UsageSettingsPage', () => ({
  UsageSettingsPage: () => <div>Usage content</div>,
}));
vi.mock('../src/features/observability/PrivacySettingsPage', () => ({
  PrivacySettingsPage: () => <div>Privacy content</div>,
}));
vi.mock('../src/features/cloud-sync/CloudSyncSettingsPage', () => ({
  CloudSyncSettingsPage: () => <div>Cloud sync content</div>,
}));
vi.mock('../src/shared/components/settings/AboutSettingsPage', () => ({
  AboutSettingsPage: () => <div>About content</div>,
}));

function Harness() {
  // Mirror the real host (TopBar): the store owns the open flag and its close
  // path clears the transient section target, so reopening lands on General.
  const open = useAppStore((s) => s.settingsDialogOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsDialogOpen);
  const opener = useRef<HTMLButtonElement>(null);
  const focusTarget = useRestoreFocusTarget();
  return (
    <ClosureFluentProvider>
      <button {...focusTarget} ref={opener} onClick={() => setSettingsOpen(true)}>
        Open settings
      </button>
      <SettingsDialog
        open={open}
        onClose={() => {
          setSettingsOpen(false);
          requestAnimationFrame(() => opener.current?.focus());
        }}
      />
    </ClosureFluentProvider>
  );
}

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
    settingsDialogOpen: false,
    settingsSectionTarget: null,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // module-scope spies persist across tests in this file — reset their mocked
  // configurations so each test re-seeds them in beforeEach (F3 review R-17).
  bodyRect.mockReset();
  offsetParent.mockReset();
});

describe('Fluent settings dialog', () => {
  it('keeps all fifteen sections reachable, searches setting names, and honors repeated section requests', async () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open settings' });
    act(() => opener.focus());
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const nav = within(dialog).getByRole('navigation');
    expect(nav.querySelectorAll('.settings-dialog-nav-item')).toHaveLength(15);
    // W5：导航选中指示条（NavIndicator）挂在 nav 内，跟随 aria-current 页面项。
    expect(nav.querySelector('[data-nav-indicator="vertical"]')).not.toBeNull();
    expect(within(nav).getByRole('button', { name: /General/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(await within(dialog).findByText('General content')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Search settings pages' }), {
      target: { value: 'font' },
    });
    expect(nav.querySelectorAll('.settings-dialog-nav-item')).toHaveLength(2);
    expect(within(nav).getByRole('button', { name: /About/ })).toBeInTheDocument();
    fireEvent.click(within(nav).getByRole('button', { name: /Appearance/ }));
    expect(await within(dialog).findByText('Appearance content')).toBeInTheDocument();
    expect(nav.querySelectorAll('.settings-dialog-nav-item')).toHaveLength(15);

    act(() => useAppStore.getState().openSettingsSection('privacy'));
    expect(await within(dialog).findByText('Privacy content')).toBeInTheDocument();
    act(() => useAppStore.getState().openSettingsSection('cloud-sync'));
    expect(await within(dialog).findByText('Cloud sync content')).toBeInTheDocument();
    act(() => useAppStore.getState().openSettingsSection('persona'));
    expect(await within(dialog).findByText('Persona content')).toBeInTheDocument();
    act(() => useAppStore.getState().openSettingsSection('model'));
    expect(await within(dialog).findByText('Model content')).toBeInTheDocument();
    act(() => useAppStore.getState().openSettingsSection('studio-service'));
    expect(await within(dialog).findByText('Studio service content')).toBeInTheDocument();
    fireEvent.click(within(nav).getByRole('button', { name: /About/ }));
    expect(await within(dialog).findByText('About content')).toBeInTheDocument();
    act(() => useAppStore.getState().openSettingsSection('model'));
    expect(await within(dialog).findByText('Model content')).toBeInTheDocument();

    const close = within(dialog).getByRole('button', { name: 'Close settings' });
    act(() => close.focus());
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Open settings' })).toHaveFocus(),
    );

    // Reopening the host dialog resets to General (internal state; the harness
    // controls `open` locally — the store flag is not part of this contract).
    fireEvent.click(opener);
    expect(
      await within(await screen.findByRole('dialog', { name: 'Settings' })).findByText(
        'General content',
      ),
    ).toBeInTheDocument();
  });

  it('resets the right settings scroll container to top whenever switching sidebar pages (P1-2)', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const nav = within(dialog).getByRole('navigation');
    const scrollContainer = dialog.querySelector<HTMLElement>('.settings-dialog-page')!;
    expect(scrollContainer).not.toBeNull();

    scrollContainer.scrollTop = 340;
    expect(scrollContainer.scrollTop).toBe(340);

    fireEvent.click(within(nav).getByRole('button', { name: /Appearance/ }));
    expect(await within(dialog).findByText('Appearance content')).toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(0);

    scrollContainer.scrollTop = 520;
    act(() => useAppStore.getState().openSettingsSection('research'));
    expect(await within(dialog).findByText('Research content')).toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(0);
  });
});
