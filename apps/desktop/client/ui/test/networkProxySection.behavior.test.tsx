import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ResearchConfigSave,
  ResearchConfigView,
  ResearchProxyTestResult,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import {
  buildProxyNetPayload,
  NetworkProxySection,
  seedProxyDraft,
  validateProxyDraft,
} from '../src/features/research-settings/NetworkProxySection';
import { testResearchProxy } from '../src/shared/api/researchConfig';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { translate } from '../src/shared/i18n/useI18n';
import { useToastStore } from '../src/shared/store/toastStore';

const tKey = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}: ${Object.values(vars).join(' | ')}` : key;
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

function makeResearchView(
  netOverrides: Partial<ResearchConfigView['net']> = {},
): ResearchConfigView {
  return {
    net: {
      proxyMode: 'system',
      detectedSystemProxy: null,
      ...netOverrides,
    },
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
}

describe('NetworkProxySection pure draft helpers', () => {
  it('validates all supported proxy schemes, per-protocol rules, and PAC URLs cleanly', () => {
    for (const url of [
      'http://127.0.0.1:7890',
      'https://proxy.example.com:8443',
      'socks4://127.0.0.1:1080',
      'socks4a://127.0.0.1:1080',
      'socks5://127.0.0.1:7891',
      'socks5h://127.0.0.1:7891',
    ]) {
      const draft = { ...seedProxyDraft(undefined), proxyMode: 'custom' as const, proxyUrl: url };
      expect(validateProxyDraft(draft), url).toBeNull();
    }

    expect(
      validateProxyDraft({ ...seedProxyDraft(undefined), proxyMode: 'custom', proxyUrl: '' }),
    ).toBe('researchSettings.validationProxyUrl');
    expect(
      validateProxyDraft({
        ...seedProxyDraft(undefined),
        proxyMode: 'custom',
        proxyUrl: 'ftp://127.0.0.1:21',
      }),
    ).toBe('researchSettings.proxyTestError_invalid_config');
    expect(
      validateProxyDraft({
        ...seedProxyDraft(undefined),
        proxyMode: 'custom',
        proxyProtocolMode: 'per_protocol',
      }),
    ).toBe('researchSettings.validationProxyPerProtocol');
    expect(
      validateProxyDraft({
        ...seedProxyDraft(undefined),
        proxyMode: 'pac',
        proxyPacUrl: 'file:///etc/proxy.pac',
      }),
    ).toBe('researchSettings.validationProxyPacUrl');
    expect(
      validateProxyDraft({
        ...seedProxyDraft(undefined),
        proxyMode: 'pac',
        proxyPacUrl: 'https://corp.example.com/proxy.pac',
      }),
    ).toBeNull();
  });

  it('builds minimal backward-compatible payloads and preserves explicit username clearing', () => {
    const simpleUnified = {
      ...seedProxyDraft(undefined),
      proxyMode: 'custom' as const,
      proxyUrl: 'http://127.0.0.1:7890',
    };
    expect(buildProxyNetPayload(simpleUnified)).toEqual({
      proxyMode: 'custom',
      proxyUrl: 'http://127.0.0.1:7890',
    });

    const clearedUser = {
      ...seedProxyDraft({
        proxyMode: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        proxyUsername: 'alice',
        hasProxyPassword: true,
      }),
      proxyUsername: '',
      clearProxyPassword: true,
    };
    expect(buildProxyNetPayload(clearedUser)).toEqual({
      proxyMode: 'custom',
      proxyUrl: 'http://127.0.0.1:7890',
      proxyUsername: '',
      clearProxyPassword: true,
    });
  });
});

describe('NetworkProxySection & ResearchSettingsPage full-protocol proxy UI', () => {
  let saved: ResearchConfigView;
  let load: ReturnType<typeof vi.fn>;
  let save: ReturnType<typeof vi.fn>;
  let testProxy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    saved = makeResearchView({ detectedSystemProxy: 'http://127.0.0.1:7890' });
    load = vi.fn().mockImplementation(async () => structuredClone(saved));
    save = vi.fn().mockImplementation(async (payload: ResearchConfigSave) => {
      const prevHasPw = Boolean(saved.net.hasProxyPassword);
      const nextHasPw = payload.net.clearProxyPassword
        ? false
        : payload.net.proxyPassword && payload.net.proxyPassword.length > 0
          ? true
          : prevHasPw;
      saved = {
        ...saved,
        net: {
          proxyMode: payload.net.proxyMode,
          ...(payload.net.proxyProtocolMode
            ? { proxyProtocolMode: payload.net.proxyProtocolMode }
            : {}),
          ...(payload.net.proxyUrl ? { proxyUrl: payload.net.proxyUrl } : {}),
          ...(payload.net.proxyHttpUrl ? { proxyHttpUrl: payload.net.proxyHttpUrl } : {}),
          ...(payload.net.proxyHttpsUrl ? { proxyHttpsUrl: payload.net.proxyHttpsUrl } : {}),
          ...(payload.net.proxySocksUrl ? { proxySocksUrl: payload.net.proxySocksUrl } : {}),
          ...(payload.net.proxyPacUrl ? { proxyPacUrl: payload.net.proxyPacUrl } : {}),
          ...(payload.net.proxyBypass ? { proxyBypass: payload.net.proxyBypass } : {}),
          ...(payload.net.proxyUsername ? { proxyUsername: payload.net.proxyUsername } : {}),
          hasProxyPassword: nextHasPw,
          detectedSystemProxy: saved.net.detectedSystemProxy ?? null,
        },
      };
    });
    testProxy = vi.fn().mockResolvedValue({
      ok: true,
      latencyMs: 68,
      resolvedProxy: 'PROXY 127.0.0.1:7890',
      statusCode: 204,
    } satisfies ResearchProxyTestResult);

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      settings: { loadResearchConfig: load, saveResearchConfig: save },
      research: { testResearchProxy: testProxy },
      system: { platform: 'win32', openExternal: vi.fn() },
    };
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  async function openPage(tFn = tKey) {
    render(
      <ClosureFluentProvider>
        <ResearchSettingsPage t={tFn} />
      </ClosureFluentProvider>,
    );
    await screen.findByTestId('research-card-network-proxy');
  }

  async function commitSave(tFn = tKey) {
    const before = save.mock.calls.length;
    const btn = screen.getByRole('button', { name: tFn('researchSettings.save') });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(before + 1);
      expect(screen.queryByTestId('research-unsaved-indicator')).toBeNull();
      expect(btn).toBeDisabled();
    });
  }

  it('echoes real-time detectedSystemProxy in system mode and explicit fallback when absent', async () => {
    await openPage(tZh);
    expect(screen.getByTestId('proxy-system-status')).toHaveTextContent(
      '已探测到系统代理：http://127.0.0.1:7890',
    );
    expect(screen.getByTestId('research-card-network-proxy')).toHaveTextContent('全局生效');

    cleanup();
    saved = makeResearchView({ detectedSystemProxy: null });
    await openPage(tZh);
    expect(screen.getByTestId('proxy-system-status')).toHaveTextContent(
      '未检测到系统代理，当前将直接连接。',
    );
  });

  it('supports switching all 4 modes (system / custom unified & per_protocol / pac / off) and saves per-protocol + PAC cleanly', async () => {
    await openPage();

    // 1. Direct (off) shows clear direct notice
    fireEvent.click(screen.getByTestId('proxy-mode-off'));
    expect(screen.getByTestId('proxy-off-notice')).toHaveTextContent(
      'researchSettings.proxyOffNotice',
    );

    // 2. PAC mode validates non-http URL and saves valid https PAC + bypass
    fireEvent.click(screen.getByTestId('proxy-mode-pac'));
    const pacInput = screen.getByLabelText('researchSettings.proxyPacUrlLabel');
    fireEvent.change(pacInput, { target: { value: 'ftp://invalid/proxy.pac' } });
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
    expect(save).not.toHaveBeenCalled();

    fireEvent.change(pacInput, { target: { value: 'https://corp.example.com/proxy.pac' } });
    fireEvent.change(screen.getByLabelText('researchSettings.proxyBypassLabel'), {
      target: { value: '*.corp.local' },
    });
    await commitSave();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].net).toEqual({
      proxyMode: 'pac',
      proxyPacUrl: 'https://corp.example.com/proxy.pac',
      proxyBypass: '*.corp.local',
    });

    // 3. Custom per-protocol mode: blocks empty save, then saves HTTP + SOCKS5h cleanly
    fireEvent.click(screen.getByTestId('proxy-mode-custom'));
    fireEvent.click(screen.getByTestId('proxy-protocol-mode-per_protocol'));
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
    expect(save).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('researchSettings.proxyHttpUrlLabel'), {
      target: { value: 'http://127.0.0.1:7890' },
    });
    fireEvent.change(screen.getByLabelText('researchSettings.proxySocksUrlLabel'), {
      target: { value: 'socks5h://127.0.0.1:7891' },
    });
    await commitSave();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].net).toEqual({
      proxyMode: 'custom',
      proxyProtocolMode: 'per_protocol',
      proxyHttpUrl: 'http://127.0.0.1:7890',
      proxySocksUrl: 'socks5h://127.0.0.1:7891',
      proxyBypass: '*.corp.local',
    });
  });

  it('handles write-only proxy password, clears plaintext state immediately even when readback fails, and supports clear/undo', async () => {
    await openPage();
    fireEvent.click(screen.getByTestId('proxy-mode-custom'));
    fireEvent.change(screen.getByLabelText('researchSettings.proxyUrlLabel'), {
      target: { value: 'socks5h://127.0.0.1:1080' },
    });
    fireEvent.change(screen.getByLabelText('researchSettings.proxyUsernameLabel'), {
      target: { value: 'proxy-user' },
    });

    const passInput = screen.getByLabelText(
      'researchSettings.proxyPasswordLabel',
    ) as HTMLInputElement;
    expect(passInput.type).toBe('password');
    fireEvent.change(passInput, { target: { value: 'super-secret-proxy-pw' } });

    // Force post-save readback failure — plaintext password MUST STILL be wiped from component state
    load.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.save' }));
    await screen.findByText('researchSettings.savedReadbackUnavailable');

    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].net).toEqual({
      proxyMode: 'custom',
      proxyUrl: 'socks5h://127.0.0.1:1080',
      proxyUsername: 'proxy-user',
      proxyPassword: 'super-secret-proxy-pw',
    });
    expect(passInput.value).toBe('');
    expect(document.body.textContent).not.toContain('super-secret-proxy-pw');
    expect(screen.getByTestId('proxy-password-status-badge')).toHaveTextContent(
      'researchSettings.proxyAuthSavedBadge',
    );

    // Reload saved state -> shows encrypted badge & clear button, supports undo & clear
    fireEvent.click(screen.getByRole('button', { name: 'researchSettings.reloadSaved' }));
    await waitFor(() => expect(screen.getByTestId('proxy-password-clear-btn')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('proxy-password-clear-btn'));
    expect(screen.getByTestId('proxy-password-status-badge')).toHaveTextContent(
      'researchSettings.proxyAuthClearPendingBadge',
    );
    fireEvent.click(screen.getByTestId('proxy-password-clear-btn'));
    expect(screen.getByTestId('proxy-password-status-badge')).toHaveTextContent(
      'researchSettings.proxyAuthSavedBadge',
    );
    fireEvent.click(screen.getByTestId('proxy-password-clear-btn'));
    await commitSave();

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].net).toMatchObject({
      proxyMode: 'custom',
      proxyUrl: 'socks5h://127.0.0.1:1080',
      proxyUsername: 'proxy-user',
      clearProxyPassword: true,
    });
    expect(save.mock.calls[1][0].net.proxyPassword).toBeUndefined();
    expect(screen.queryByTestId('proxy-password-status-badge')).toBeNull();
  });

  it('tests unsaved draft proxy directly, localizes success/failure results, and guards against out-of-order & unmount races', async () => {
    const { unmount } = render(
      <ClosureFluentProvider>
        <ResearchSettingsPage t={tEn} />
      </ClosureFluentProvider>,
    );
    await screen.findByTestId('research-card-network-proxy');

    // Switch to custom without saving -> empty URL fails client validation without calling bridge
    fireEvent.click(screen.getByTestId('proxy-mode-custom'));
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    expect(testProxy).not.toHaveBeenCalled();
    expect(screen.getByTestId('proxy-test-result')).toHaveAttribute('data-status', 'error');

    // Fill draft URL and click Test -> calls testResearchProxy directly without calling save
    fireEvent.change(screen.getByLabelText(tEn('researchSettings.proxyUrlLabel')), {
      target: { value: 'socks5h://127.0.0.1:7891' },
    });
    fireEvent.click(screen.getByTestId('proxy-test-btn'));

    const okBar = await screen.findByTestId('proxy-test-result');
    expect(okBar).toHaveAttribute('data-status', 'ok');
    expect(okBar).toHaveTextContent('68 ms');
    expect(okBar).toHaveTextContent('PROXY 127.0.0.1:7890');
    expect(save).not.toHaveBeenCalled();
    expect(testProxy).toHaveBeenCalledWith({
      net: { proxyMode: 'custom', proxyUrl: 'socks5h://127.0.0.1:7891' },
    });

    // HTTP 407 / auth_failed renders localized error
    testProxy.mockResolvedValueOnce({
      ok: false,
      latencyMs: 12,
      statusCode: 407,
      errorCode: 'auth_failed',
    });
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('proxy-test-result')).toHaveAttribute('data-status', 'error'),
    );
    expect(screen.getByTestId('proxy-test-result')).toHaveTextContent('HTTP 407');

    // Out-of-order race: slow test #1 invalidated by editing draft + running test #2
    const slowTest = deferred<ResearchProxyTestResult>();
    testProxy.mockReturnValueOnce(slowTest.promise);
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    expect(screen.getByTestId('proxy-test-btn')).toBeDisabled();

    fireEvent.change(screen.getByLabelText(tEn('researchSettings.proxyUrlLabel')), {
      target: { value: 'http://127.0.0.1:7890' },
    });
    expect(screen.queryByTestId('proxy-test-result')).toBeNull();

    testProxy.mockResolvedValueOnce({
      ok: true,
      latencyMs: 25,
      resolvedProxy: 'PROXY 127.0.0.1:7890',
    });
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('proxy-test-result')).toHaveAttribute('data-status', 'ok'),
    );

    await act(async () => {
      slowTest.resolve({ ok: false, latencyMs: 999, errorMessage: 'STALE_PROXY_ERR' });
    });
    expect(screen.getByTestId('proxy-test-result')).toHaveAttribute('data-status', 'ok');
    expect(screen.getByTestId('proxy-test-result').textContent).not.toContain('STALE_PROXY_ERR');

    // Unmount during in-flight test resolves cleanly
    const unmountTest = deferred<ResearchProxyTestResult>();
    testProxy.mockReturnValueOnce(unmountTest.promise);
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    unmount();
    await act(async () => {
      unmountTest.resolve({ ok: true, latencyMs: 10 });
    });
  });

  it('testResearchProxy degrades gracefully when preload bridge is absent', async () => {
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {};
    await expect(testResearchProxy({ net: { proxyMode: 'system' } })).resolves.toBeNull();

    render(
      <ClosureFluentProvider>
        <NetworkProxySection
          draft={seedProxyDraft({ proxyMode: 'system' })}
          onChange={vi.fn()}
          disabled={false}
          t={tKey}
        />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('proxy-test-btn'));
    const bar = await screen.findByTestId('proxy-test-result');
    expect(bar).toHaveAttribute('data-status', 'error');
    expect(bar).toHaveTextContent('researchSettings.proxyTestUnavailable');
  });

  it('resolves all new network proxy keys cleanly across all 10 locales', () => {
    const keys = [
      'proxyTitle',
      'proxySubtitle',
      'proxyMode',
      'proxy_system',
      'proxy_custom',
      'proxy_pac',
      'proxy_off',
      'proxySystemDetected',
      'proxySystemNotDetected',
      'proxyOffNotice',
      'proxyProtocolModeLabel',
      'proxyProtocolUnified',
      'proxyProtocolPerProtocol',
      'proxyUrlLabel',
      'proxyUrlPlaceholder',
      'proxyUrlSchemeHint',
      'proxyHttpUrlLabel',
      'proxyHttpsUrlLabel',
      'proxySocksUrlLabel',
      'proxyPerProtocolHint',
      'proxyAuthTitle',
      'proxyAuthSavedBadge',
      'proxyAuthClearPendingBadge',
      'proxyAuthClearBtn',
      'proxyAuthClearUndoBtn',
      'proxyUsernameLabel',
      'proxyUsernamePlaceholder',
      'proxyPasswordLabel',
      'proxyPasswordPlaceholder',
      'proxyPasswordSavedPlaceholder',
      'proxyPasswordClearPendingPlaceholder',
      'proxyAuthHint',
      'proxyPacUrlLabel',
      'proxyPacUrlPlaceholder',
      'proxyPacUrlHint',
      'proxyBypassLabel',
      'proxyBypassHint',
      'proxyAuthNote',
      'proxyTestBtn',
      'proxyTesting',
      'proxyTestDraftHint',
      'proxyTestOkTitle',
      'proxyTestOk',
      'proxyTestOkWithProxy',
      'proxyTestFailedTitle',
      'proxyTestFailed',
      'proxyTestFailedGeneric',
      'proxyTestUnavailable',
      'proxyTestError_invalid_config',
      'proxyTestError_auth_failed',
      'proxyTestError_timeout',
      'proxyTestError_connection_refused',
      'proxyTestError_pac_failed',
      'studioUnifiedProxyNotice',
      'studioOpenGlobalProxyBtn',
      'validationProxyUrl',
      'validationProxyPerProtocol',
      'validationProxyPacUrl',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const key of keys) {
        const fullKey = `researchSettings.${key}`;
        const val = translate(locale, fullKey, {
          proxy: 'http://127.0.0.1:7890',
          ms: 42,
          detail: 'ECONNREFUSED',
        });
        expect(val, `${locale} ${fullKey}`).not.toBe(fullKey);
        expect(val.trim().length, `${locale} ${fullKey}`).toBeGreaterThan(0);
        expect(val, `${locale} ${fullKey} unexpanded var`).not.toMatch(/\{(proxy|ms|detail)\}/);
      }
    }
  });
});
