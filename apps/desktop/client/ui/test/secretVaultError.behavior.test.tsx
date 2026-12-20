import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  ModelConfig,
  ResearchConfigView,
  ResearchManagedToolsSnapshot,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  getKeyEncryptionDiagnostics,
  type KeyEncryptionDiagnostics,
} from '../src/shared/api/settings';
import {
  isSecretVaultError,
  isWeakLinuxKeyringDiagnostic,
  isWeakLinuxKeyringError,
  resolveSecretVaultDiagnosticMessage,
  resolveSecretVaultErrorKey,
  resolveSecretVaultErrorMessage,
} from '../src/shared/utils/secretVaultError';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { GoogleConnectionSection } from '../src/features/model-settings/GoogleConnectionSection';
import { keyToDraft } from '../src/features/model-settings/utils';
import {
  NOVELAI_OFFICIAL_BASE_URL,
  StudioServiceSettingsPage,
} from '../src/shared/components/settings/StudioServiceSettingsPage';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const tKey = (key: string) => key;
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const WEAK_LINUX_DIAG: KeyEncryptionDiagnostics = {
  available: false,
  platform: 'linux',
  backend: 'basic_text',
  reason: 'weak-linux-backend',
  remediationCode: 'linux-keyring-unlock-required',
};

const HEADLESS_LINUX_DIAG: KeyEncryptionDiagnostics = {
  available: false,
  platform: 'linux',
  backend: 'basic_text',
  reason: 'weak-linux-backend',
  remediationCode: 'linux-headless-session-only',
};

const UNAVAILABLE_DIAG: KeyEncryptionDiagnostics = {
  available: false,
  platform: 'win32',
  backend: null,
  reason: 'safe-storage-unavailable',
  remediationCode: 'os-encryption-unavailable',
};

const OK_DIAG: KeyEncryptionDiagnostics = {
  available: true,
  platform: 'linux',
  backend: 'gnome_libsecret',
  reason: 'ok',
  remediationCode: 'none',
};

const baseKey: ApiKeyEntry = {
  id: 'key_001',
  name: 'OpenAI Provider',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com',
  apiKey: '',
  models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
};

const baseResearchView: ResearchConfigView = {
  net: { proxyMode: 'system' },
  search: {
    jinaFallbackEnabled: false,
    tavilyApiKey: '',
    bochaApiKey: '',
    anysearchApiKey: '',
    braveApiKey: '',
    exaApiKey: '',
    tavilyApiKeySet: false,
    bochaApiKeySet: false,
    anysearchApiKeySet: false,
    braveApiKeySet: false,
    exaApiKeySet: false,
  },
  docParser: {},
  wikiPresets: [],
};

const baseManagedSnapshot: ResearchManagedToolsSnapshot = {
  asrMode: 'api',
  whisperModelReady: false,
  tools: {
    browser: { id: 'browser', state: 'missing', source: 'none', canDownload: false },
    ffmpeg: { id: 'ffmpeg', state: 'missing', source: 'none', canDownload: false },
    ytDlp: { id: 'ytDlp', state: 'missing', source: 'none', canDownload: false },
    whisper: { id: 'whisper', state: 'missing', source: 'none', canDownload: false },
  },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});

describe('secretVaultError pure helpers & diagnostics API', () => {
  it('classifies weak Linux backend, headless session, and general safeStorage errors accurately', () => {
    expect(isWeakLinuxKeyringError(new Error('[VAULT_WEAK_OS_BACKEND] basic_text rejected'))).toBe(
      true,
    );
    expect(isWeakLinuxKeyringError('VAULT_WEAK_OS_BACKEND')).toBe(true);
    expect(isWeakLinuxKeyringError('Electron safeStorage backend basic_text refused')).toBe(true);
    expect(resolveSecretVaultErrorKey(new Error('[VAULT_WEAK_OS_BACKEND] basic_text'))).toBe(
      'settings.secretVaultWeakLinuxBackendDesc',
    );
    expect(
      resolveSecretVaultErrorKey(new Error('[VAULT_WEAK_OS_BACKEND] linux-headless-session-only')),
    ).toBe('settings.secretVaultLinuxHeadlessDesc');

    expect(isSecretVaultError(new Error('[VAULT_ENCRYPTION_UNAVAILABLE] no keyring'))).toBe(true);
    expect(isSecretVaultError(new Error('google-credential-encryption-unavailable'))).toBe(true);
    expect(isSecretVaultError(new Error('safeStorage encryption is not available'))).toBe(true);
    expect(
      resolveSecretVaultErrorMessage(new Error('google-credential-encryption-unavailable'), tKey),
    ).toBe('settings.secretVaultUnavailableDesc');

    expect(isSecretVaultError(new Error('Validation failed: invalid baseUrl'))).toBe(false);
    expect(resolveSecretVaultErrorMessage(new Error('Network timeout'), tKey)).toBeNull();
  });

  it('maps KeyEncryptionDiagnostics into localized preventive banner messages', () => {
    expect(isWeakLinuxKeyringDiagnostic(WEAK_LINUX_DIAG)).toBe(true);
    expect(isWeakLinuxKeyringDiagnostic(HEADLESS_LINUX_DIAG)).toBe(true);
    expect(isWeakLinuxKeyringDiagnostic(UNAVAILABLE_DIAG)).toBe(false);
    expect(isWeakLinuxKeyringDiagnostic(OK_DIAG)).toBe(false);

    expect(resolveSecretVaultDiagnosticMessage(OK_DIAG, tKey)).toBeNull();
    expect(resolveSecretVaultDiagnosticMessage(null, tKey)).toBeNull();
    expect(resolveSecretVaultDiagnosticMessage(WEAK_LINUX_DIAG, tKey)).toEqual({
      title: 'settings.secretVaultUnavailableTitle',
      body: 'settings.secretVaultWeakLinuxBackendDesc',
    });
    expect(resolveSecretVaultDiagnosticMessage(HEADLESS_LINUX_DIAG, tKey)).toEqual({
      title: 'settings.secretVaultUnavailableTitle',
      body: 'settings.secretVaultLinuxHeadlessDesc',
    });
    expect(resolveSecretVaultDiagnosticMessage(UNAVAILABLE_DIAG, tKey)).toEqual({
      title: 'settings.secretVaultUnavailableTitle',
      body: 'settings.secretVaultUnavailableDesc',
    });
  });

  it('reads getKeyEncryptionDiagnostics with graceful fallback to isKeyEncryptionAvailable and absent bridge', async () => {
    expect(await getKeyEncryptionDiagnostics()).toBeNull();

    window.closureDesktop = {
      settings: { getKeyEncryptionDiagnostics: vi.fn().mockResolvedValue(WEAK_LINUX_DIAG) },
    } as unknown as typeof window.closureDesktop;
    expect(await getKeyEncryptionDiagnostics()).toEqual(WEAK_LINUX_DIAG);

    window.closureDesktop = {
      system: { platform: 'linux' },
      settings: { isKeyEncryptionAvailable: vi.fn().mockResolvedValue(false) },
    } as unknown as typeof window.closureDesktop;
    expect(await getKeyEncryptionDiagnostics()).toMatchObject({
      available: false,
      platform: 'linux',
      reason: 'weak-linux-backend',
      remediationCode: 'linux-keyring-unlock-required',
    });
  });
});

describe('StrictSecretVault UI integration across settings pages', () => {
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
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
  });

  it('ModelSettingsPage renders preventive Linux keyring banner on API tab and surfaces vault error on save', async () => {
    window.closureDesktop = {
      settings: { getKeyEncryptionDiagnostics: vi.fn().mockResolvedValue(WEAK_LINUX_DIAG) },
      models: {
        listRemoteModels: vi.fn().mockResolvedValue([]),
        discoverCliProvider: vi.fn().mockResolvedValue(null),
      },
    } as unknown as typeof window.closureDesktop;
    useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as never);

    const setModelConfig = vi
      .fn()
      .mockRejectedValue(new Error('[VAULT_WEAK_OS_BACKEND] basic_text backend refused'));
    render(
      <ModelSettingsPage
        t={tKey}
        modelConfig={{ keys: [baseKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    const banner = await screen.findByTestId('secret-vault-warning-banner');
    expect(banner.textContent).toContain('settings.secretVaultUnavailableTitle');
    expect(banner.textContent).toContain('settings.secretVaultWeakLinuxBackendDesc');

    fireEvent.click(screen.getByRole('button', { name: /^OpenAI Provider/ }));
    fireEvent.change(screen.getByLabelText('settings.apiKey'), {
      target: { value: 'sk-test-linux-secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'settings.secretVaultWeakLinuxBackendDesc',
      );
    });
  });

  it('StudioServiceSettingsPage shows warning banner and refuses fake success when account token save returns { ok: false }', async () => {
    const requestMock = vi.fn(async (req: { action: string; name: string }) => {
      if (req.name === 'account.get') {
        return {
          ok: true,
          data: { hasToken: false, mode: 'official', baseUrl: NOVELAI_OFFICIAL_BASE_URL },
        };
      }
      if (req.name === 'usage.get') {
        return { ok: true, data: { todayImages: 0, weekImages: 0, totalAnlas: 0 } };
      }
      if (req.name === 'account.save') {
        return {
          ok: false,
          error: '[VAULT_WEAK_OS_BACKEND] Refusing to persist NovelAI token using basic_text',
        };
      }
      return { ok: true, data: null };
    });

    window.closureDesktop = {
      settings: { getKeyEncryptionDiagnostics: vi.fn().mockResolvedValue(WEAK_LINUX_DIAG) },
      imageStudio: { request: requestMock },
    } as unknown as typeof window.closureDesktop;

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      theme: 'light',
      modelConfig: { keys: [] } as ModelConfig,
      setModelConfig: vi.fn().mockResolvedValue(undefined),
      openSettingsSection: vi.fn(),
    } as never);

    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={tZh} />
      </ClosureFluentProvider>,
    );

    const banner = await screen.findByTestId('secret-vault-warning-banner');
    expect(banner.textContent).toContain(tZh('settings.secretVaultUnavailableTitle'));
    expect(banner.textContent).toContain(tZh('settings.secretVaultWeakLinuxBackendDesc'));

    const tokenInput = screen.getByLabelText(tZh('settings.studioTokenLabel')) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: 'pst-secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: tZh('settings.studioSaveAndSync') }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        tZh('settings.secretVaultWeakLinuxBackendDesc'),
      );
    });
    expect(screen.queryByText(tZh('settings.studioServiceSavedNotice'))).toBeNull();
    expect(tokenInput.value).toBe('pst-secret-123');
  });

  it('ResearchSettingsPage displays headless warning banner and surfaces StrictSecretVault save rejection', async () => {
    const loadResearchConfig = vi.fn().mockResolvedValue(structuredClone(baseResearchView));
    const saveResearchConfig = vi
      .fn()
      .mockRejectedValue(new Error('[VAULT_WEAK_OS_BACKEND] basic_text backend rejected'));

    window.closureDesktop = {
      settings: {
        loadResearchConfig,
        saveResearchConfig,
        getKeyEncryptionDiagnostics: vi.fn().mockResolvedValue(HEADLESS_LINUX_DIAG),
      },
      research: {
        probeResearchDocParser: vi.fn(),
        getResearchManagedToolsStatus: vi.fn().mockResolvedValue(baseManagedSnapshot),
        runResearchManagedToolAction: vi.fn().mockResolvedValue(baseManagedSnapshot),
        onResearchManagedToolsProgress: vi.fn(() => () => {}),
      },
      models: { canaryProbeVision: vi.fn() },
      system: { openExternal: vi.fn() },
    } as unknown as typeof window.closureDesktop;

    useAppStore.setState({ modelConfig: { keys: [baseKey] }, setModelConfig: vi.fn() } as never);

    render(<ResearchSettingsPage t={tKey} />);
    await screen.findByTestId('research-card-search-wiki');

    const banner = await screen.findByTestId('secret-vault-warning-banner');
    expect(banner.textContent).toContain('settings.secretVaultLinuxHeadlessDesc');

    // Mark page dirty before saving (Save button stays disabled while untouched)
    fireEvent.click(screen.getByTestId('proxy-mode-off'));
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'settings.secretVaultWeakLinuxBackendDesc',
      );
    });
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
      'settings.secretVaultWeakLinuxBackendDesc',
    );
    expect(screen.getByRole('button', { name: 'researchSettings.save' })).not.toBeDisabled();
  });

  it('GoogleConnectionSection maps google-credential-encryption-unavailable to localized vault error', async () => {
    const vertex: ApiKeyEntry = {
      id: 'google-vertex-1',
      name: 'Vertex',
      protocol: 'google-vertex',
      google: {
        channel: 'vertex',
        identity: 'user@example.invalid',
        project: 'test-gcp-project',
        location: 'global',
        credentialRef: '',
      },
      models: [],
    };
    window.closureDesktop = {
      settings: {
        selectGoogleCredential: vi
          .fn()
          .mockRejectedValue(new Error('google-credential-encryption-unavailable')),
      },
    } as unknown as typeof window.closureDesktop;

    render(<GoogleConnectionSection draft={keyToDraft(vertex)} onChange={vi.fn()} t={tKey} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('settings.secretVaultUnavailableDesc');
    });
  });
});
