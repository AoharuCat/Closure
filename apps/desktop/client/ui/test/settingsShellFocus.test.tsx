import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../src/features/top-bar/TopBar';
import { SideNav } from '../src/features/side-nav/SideNav';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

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
vi.mock('../src/shared/components/settings/AboutSettingsPage', () => ({
  AboutSettingsPage: () => <div>About content</div>,
}));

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
  useAppStore.setState({
    resolvedLocale: 'en-US',
    theme: 'light',
    settingsDialogOpen: false,
    settingsSectionTarget: null,
    currentProject: null,
  } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('persistent shell settings opener', () => {
  it('returns focus to the View menu trigger after closing settings', async () => {
    render(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );
    const view = screen.getByRole('button', { name: 'View' });
    await userEvent.click(view);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    // MenuDropdown runs the selected action on its next animation frame.
    await waitFor(() => expect(useAppStore.getState().settingsDialogOpen).toBe(true));
    // jsdom-only: opening from the menu's deferred action lands focus on the
    // surface before the test environment's Keyborg/Tabster has processed the
    // modalizer registration, so Tabster's delayed hidden-update aria-hides
    // the surface (DOM focus and content are correct throughout; real
    // Chromium delivers native focus without this race — the View-menu open/
    // close/focus-return path is additionally covered by native Computer Use
    // acceptance). Re-assert focus so the modalizer activates and the dialog
    // becomes queryable for the close step below.
    // Batch-parallel starvation can stretch jsdom timers by seconds (C3.2
    // lesson, see vitest.config.ts); 15s absorbs it while 30s testTimeout
    // still bounds the test.
    // aria-hidden nodes have no accessible name even with hidden:true. Activate
    // the existing surface before asserting its public accessible identity.
    const dialog = await screen.findByRole('dialog', { hidden: true }, { timeout: 15_000 });
    await act(async () => {
      dialog.blur();
      dialog.focus();
    });
    expect(await screen.findByRole('dialog', { name: 'Settings' })).toBe(dialog);
    await waitFor(() => expect(dialog).toHaveAccessibleName('Settings'));
    fireEvent.click(
      await within(dialog).findByRole('button', { name: 'Close settings' }, { timeout: 5000 }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull());
    await waitFor(() => expect(view).toHaveFocus());
  });

  it('returns focus to the surviving navigation settings button in workspace mode', async () => {
    useAppStore.setState({
      currentProject: { name: 'Demo Novel', path: '/demo-novel', type: 'novel' },
    } as never);
    render(
      <ClosureFluentProvider>
        <TopBar />
        <SideNav />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('topbar-welcome-settings-btn')).toBeNull();
    const settings = screen.getByRole('button', { name: 'Settings' });
    act(() => settings.focus());
    fireEvent.click(settings);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));
    await waitFor(() => expect(settings).toHaveFocus());
  });

  it('exposes a visible TopBar Settings button in welcome mode (no open project) and returns focus on close', async () => {
    render(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );
    const welcomeSettings = screen.getByTestId('topbar-welcome-settings-btn');
    expect(welcomeSettings).toHaveAccessibleName('Settings');
    act(() => welcomeSettings.focus());
    fireEvent.click(welcomeSettings);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull());
    await waitFor(() => expect(welcomeSettings).toHaveFocus());
  });
});
