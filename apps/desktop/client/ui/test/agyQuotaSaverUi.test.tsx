import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyBridgeStatusView, UserPreferencesConfig } from '@closure/shared-contracts';
import { AgyBridgeSection } from '../src/features/model-settings/AgyBridgeSection';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const tZh = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>): string =>
  translate('en-US', key, vars);

function okBridgeView(): AgyBridgeStatusView {
  return {
    state: 'ok',
    conflicts: [],
    consent: 'allowed',
    homeRoot: 'C:/Users/reader/.closure/agy-bridge/home',
    consentFilePath: 'C:/Users/reader/.closure/agy-bridge/consent.json',
  };
}

let loadUserPreferencesMock: ReturnType<typeof vi.fn>;
let saveUserPreferencesMock: ReturnType<typeof vi.fn>;
let agyBridgeStatusMock: ReturnType<typeof vi.fn>;
let discoverCliProviderMock: ReturnType<typeof vi.fn>;

function installDesktopMocks(options?: {
  version?: string;
  discoveryStatus?:
    | 'ready'
    | 'catalog'
    | 'not-installed'
    | 'not-authenticated'
    | 'unsupported-version'
    | 'unavailable';
  bridgeStatus?: AgyBridgeStatusView | null;
  omitDiscovery?: boolean;
}) {
  loadUserPreferencesMock = vi.fn().mockResolvedValue({
    theme: 'system',
    locale: 'zh-CN',
    agyAcpQuotaSaver: false,
    agyAcpConservativeConcurrency: false,
  } satisfies Partial<UserPreferencesConfig>);
  saveUserPreferencesMock = vi.fn().mockResolvedValue(undefined);
  agyBridgeStatusMock = vi
    .fn()
    .mockResolvedValue(
      options && 'bridgeStatus' in options ? options.bridgeStatus : okBridgeView(),
    );
  discoverCliProviderMock = vi.fn().mockResolvedValue({
    protocol: 'antigravity-cli',
    status: options?.discoveryStatus ?? 'ready',
    ...(options?.version !== undefined ? { version: options.version } : {}),
    checkedAt: 1,
    models: [],
  });

  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    settings: {
      loadUserPreferences: loadUserPreferencesMock,
      saveUserPreferences: saveUserPreferencesMock,
      listImportedFonts: vi.fn().mockResolvedValue([]),
    },
    models: {
      agyBridgeStatus: agyBridgeStatusMock,
      agyBridgeSetConsent: vi.fn(),
      agyBridgeRevoke: vi.fn(),
      ...(options?.omitDiscovery ? {} : { discoverCliProvider: discoverCliProviderMock }),
    },
  };
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useConfirmStore.getState().resolveConfirm(false);
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agyAcpQuotaSaver: false,
    agyAcpConservativeConcurrency: false,
    modelConfig: {
      keys: [
        {
          id: 'key_agy',
          name: 'Antigravity',
          protocol: 'antigravity-cli',
          cliExecutable: 'C:/agy/bin/agy.exe',
          models: [],
        },
      ],
    },
  });
  installDesktopMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Antigravity CLI quota-saver & conservative-concurrency store preferences', () => {
  it('hydrates both booleans from loadUserPreferences and falls back cleanly on missing/invalid values', async () => {
    loadUserPreferencesMock.mockResolvedValueOnce({
      theme: 'dark',
      locale: 'zh-CN',
      agyAcpQuotaSaver: true,
      agyAcpConservativeConcurrency: true,
    });
    await useAppStore.getState().loadUserPreferences();
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(true);
    expect(useAppStore.getState().agyAcpConservativeConcurrency).toBe(true);

    loadUserPreferencesMock.mockResolvedValueOnce({
      theme: 'light',
      locale: 'zh-CN',
      agyAcpQuotaSaver: 'invalid' as unknown as boolean,
      agyAcpConservativeConcurrency: undefined,
    });
    await useAppStore.getState().loadUserPreferences();
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(false);
    expect(useAppStore.getState().agyAcpConservativeConcurrency).toBe(false);
  });

  it('persists snapshot via saveUserPreferences and keeps both flags intact across unrelated preference saves', () => {
    useAppStore.getState().setAgyAcpQuotaSaver(true);
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(true);
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agyAcpQuotaSaver: true,
        agyAcpConservativeConcurrency: false,
      }),
    );

    useAppStore.getState().setAgyAcpConservativeConcurrency(true);
    expect(useAppStore.getState().agyAcpConservativeConcurrency).toBe(true);
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agyAcpQuotaSaver: true,
        agyAcpConservativeConcurrency: true,
      }),
    );

    // Unrelated preference save must preserve both flags in the full snapshot.
    useAppStore.getState().setAutoCheckUpdates(false);
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        autoCheckUpdates: false,
        agyAcpQuotaSaver: true,
        agyAcpConservativeConcurrency: true,
      }),
    );
  });
});

describe('AgyBridgeSection quota-saver UI & 1.5.17–1.5.29 version warning', () => {
  it('renders both switches with static accessible names and persists toggles even when bridge status fails', async () => {
    installDesktopMocks({ bridgeStatus: null, omitDiscovery: true });
    render(<AgyBridgeSection t={tZh} />);
    await waitFor(() => expect(screen.getByText(tZh('agyBridge.statusFailed'))).toBeTruthy());

    const quotaSwitch = screen.getByRole('switch', { name: tZh('agyBridge.quotaSaverTitle') });
    const concurrencySwitch = screen.getByRole('switch', {
      name: tZh('agyBridge.conservativeConcurrencyTitle'),
    });
    expect(quotaSwitch).not.toBeChecked();
    expect(concurrencySwitch).not.toBeChecked();
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();

    fireEvent.click(quotaSwitch);
    expect(screen.getByRole('switch', { name: tZh('agyBridge.quotaSaverTitle') })).toBeChecked();
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(true);
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agyAcpQuotaSaver: true }),
    );

    fireEvent.click(concurrencySwitch);
    expect(
      screen.getByRole('switch', { name: tZh('agyBridge.conservativeConcurrencyTitle') }),
    ).toBeChecked();
    expect(useAppStore.getState().agyAcpConservativeConcurrency).toBe(true);
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agyAcpQuotaSaver: true, agyAcpConservativeConcurrency: true }),
    );
  });

  it('does not show the 4x warning when detected version is missing, not-installed, or < 1.5.17', async () => {
    installDesktopMocks({ version: '1.5.14' });
    const { unmount } = render(<AgyBridgeSection t={tZh} />);
    await waitFor(() =>
      expect(discoverCliProviderMock).toHaveBeenCalledWith({
        protocol: 'antigravity-cli',
        executable: 'C:/agy/bin/agy.exe',
      }),
    );
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
    unmount();

    installDesktopMocks({ version: '1.5.16' });
    const second = render(<AgyBridgeSection t={tZh} />);
    await waitFor(() => expect(discoverCliProviderMock).toHaveBeenCalled());
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
    second.unmount();

    installDesktopMocks({ version: '1.5.17', discoveryStatus: 'not-installed' });
    render(<AgyBridgeSection t={tZh} />);
    await waitFor(() => expect(discoverCliProviderMock).toHaveBeenCalled());
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
  });

  it('shows warning MessageBar on 1.5.17+ when quota saver is off, and one-click button enables & hides it', async () => {
    installDesktopMocks({ version: '1.5.17' });
    render(<AgyBridgeSection t={tZh} />);

    const banner = await screen.findByTestId('agy-quota-version-warning');
    expect(banner.textContent).toContain('1.5.17');
    expect(banner.textContent).not.toContain('{version}');

    const enableButton = within(banner).getByRole('button', {
      name: tZh('agyBridge.quotaVersionWarningAction'),
    });
    fireEvent.click(enableButton);

    await waitFor(() => expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull());
    expect(useAppStore.getState().agyAcpQuotaSaver).toBe(true);
    expect(screen.getByRole('switch', { name: tZh('agyBridge.quotaSaverTitle') })).toBeChecked();
    expect(saveUserPreferencesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agyAcpQuotaSaver: true }),
    );

    // Turning the switch back off gently re-displays the warning for 1.5.17+.
    fireEvent.click(screen.getByRole('switch', { name: tZh('agyBridge.quotaSaverTitle') }));
    expect(await screen.findByTestId('agy-quota-version-warning')).toBeTruthy();
  });

  it('hides the 4x warning on 1.5.30+ even when quota saver is off', async () => {
    installDesktopMocks({ version: '1.5.30' });
    const first = render(<AgyBridgeSection t={tZh} />);
    await waitFor(() => expect(discoverCliProviderMock).toHaveBeenCalled());
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
    expect(screen.queryByTestId('agy-cli-upgrade-advisory')).toBeNull();
    first.unmount();

    installDesktopMocks({ version: '1.6.0' });
    render(<AgyBridgeSection t={tEn} />);
    await waitFor(() => expect(discoverCliProviderMock).toHaveBeenCalled());
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();
  });

  it('interpolates version cleanly in en-US and suppresses warning when quota saver is already enabled', async () => {
    useAppStore.setState({ agyAcpQuotaSaver: true });
    installDesktopMocks({ version: '1.5.20' });
    const { rerender } = render(<AgyBridgeSection t={tEn} />);
    await waitFor(() => expect(discoverCliProviderMock).toHaveBeenCalled());
    expect(screen.queryByTestId('agy-quota-version-warning')).toBeNull();

    useAppStore.setState({ agyAcpQuotaSaver: false });
    rerender(<AgyBridgeSection t={tEn} />);
    const banner = await screen.findByTestId('agy-quota-version-warning');
    expect(banner.textContent).toContain('1.5.20');
    expect(banner.textContent).toContain('4×');
    expect(
      within(banner).getByRole('button', { name: tEn('agyBridge.quotaVersionWarningAction') }),
    ).toBeTruthy();
  });
});

describe('SettingsDialog model page search keywords for quota saver & concurrency', () => {
  it('routes zh-CN and en-US quota/concurrency queries to the Models settings page', async () => {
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
    useAppStore.setState({ resolvedLocale: 'zh-CN', theme: 'light' });

    const { rerender } = render(
      <ClosureFluentProvider>
        <SettingsDialog open onClose={() => {}} />
      </ClosureFluentProvider>,
    );
    const dialog = await screen.findByRole('dialog');
    const searchInput = within(dialog).getByRole('textbox', { name: tZh('settings.searchPages') });
    const nav = within(dialog).getByRole('navigation');

    for (const query of ['配额', '额度', '并发']) {
      fireEvent.change(searchInput, { target: { value: query } });
      expect(
        within(nav).getByRole('button', { name: new RegExp(tZh('settings.modelConfig')) }),
      ).toBeTruthy();
    }

    useAppStore.setState({ resolvedLocale: 'en-US' });
    rerender(
      <ClosureFluentProvider>
        <SettingsDialog open onClose={() => {}} />
      </ClosureFluentProvider>,
    );
    const enSearch = within(dialog).getByRole('textbox', { name: tEn('settings.searchPages') });
    for (const query of ['quota', 'concurrency']) {
      fireEvent.change(enSearch, { target: { value: query } });
      expect(
        within(nav).getByRole('button', { name: new RegExp(tEn('settings.modelConfig')) }),
      ).toBeTruthy();
    }
  });
});
