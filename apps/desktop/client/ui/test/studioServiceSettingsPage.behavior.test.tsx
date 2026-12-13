import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  NOVELAI_OFFICIAL_BASE_URL,
  StudioServiceSettingsPage,
} from '../src/shared/components/settings/StudioServiceSettingsPage';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

describe('StudioServiceSettingsPage draft form, security DTO & fake-Opus guard (M-P0-04 / P1-2 / P2-7)', () => {
  let requestMock: ReturnType<typeof vi.fn>;
  let serverHasToken: boolean;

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
    serverHasToken = true;

    requestMock = vi.fn(
      async (req: { action: string; name: string; input?: Record<string, unknown> }) => {
        if (req.name === 'account.get') {
          return {
            ok: true,
            data: {
              hasToken: serverHasToken,
              mode: 'official',
              baseUrl: NOVELAI_OFFICIAL_BASE_URL,
              subscription: null,
              subscriptionLabel: null,
              balance: 0,
              opusFree: false,
            },
          };
        }
        if (req.name === 'settings.network.get') {
          return {
            ok: true,
            data: {
              mode: 'custom',
              proxyMode: 'custom',
              proxyUrl: 'http://127.0.0.1:7890',
              username: 'proxy-user',
              hasProxyAuth: true,
              // Even if a legacy stub injected a password field, UI must NEVER backfill it
              password: 'should-never-appear-in-ui',
            },
          };
        }
        if (req.name === 'usage.get') {
          return { ok: true, data: { todayImages: 2, weekImages: 9, todayAnlas: 15 } };
        }
        if (req.name === 'account.save') {
          if (req.input?.clearToken === true) {
            serverHasToken = false;
          } else if (typeof req.input?.token === 'string') {
            serverHasToken = Boolean(req.input.token.trim());
          }
          return {
            ok: true,
            data: {
              hasToken: serverHasToken,
              mode: req.input?.mode ?? 'official',
              baseUrl: req.input?.baseUrl ?? NOVELAI_OFFICIAL_BASE_URL,
              subscription: null,
            },
          };
        }
        if (req.name === 'account.test') {
          return {
            ok: true,
            data: {
              ok: true,
              connected: true,
              hasToken: true,
              message: '已连接 NovelAI 账号',
              subscription: {
                active: true,
                tierName: 'Scroll',
                totalAnlas: 1234,
                isOpus: false,
              },
            },
          };
        }
        if (req.name === 'settings.network.save') {
          return {
            ok: true,
            data: {
              ok: true,
              proxyMode: req.input?.proxyMode ?? 'system',
              proxyUrl: req.input?.proxyUrl ?? '',
              hasProxyAuth: req.input?.clearProxyAuth
                ? false
                : Boolean(req.input?.password || req.input?.username),
            },
          };
        }
        return { ok: true, data: null };
      },
    );

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      imageStudio: { request: requestMock },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      theme: 'light',
      modelConfig: {
        keys: [
          {
            id: 'novelai-official',
            name: 'NovelAI',
            protocol: 'openai-compatible',
            baseUrl: NOVELAI_OFFICIAL_BASE_URL,
            apiKey: 'pst-existing-secret-token',
            models: [
              {
                id: 'nai-diffusion-4-5-full',
                alias: 'NovelAI Diffusion V4.5 Full',
                capability: 'image',
                imageApi: 'novelai',
                enabled: true,
              },
            ],
          },
        ],
      },
      setModelConfig: vi.fn(async (next: ModelConfig) => {
        useAppStore.setState({ modelConfig: next });
      }),
      openSettingsSection: vi.fn(),
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('allows clearing existing token without snapping back and keeps relay baseUrl while editing token', async () => {
    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const tokenInput = screen.getByLabelText(t('settings.studioTokenLabel')) as HTMLInputElement;
    const modeSelect = screen.getByLabelText(
      t('settings.studioConnectionMode'),
    ) as HTMLSelectElement;
    const baseUrlInput = screen.getByLabelText(
      t('settings.studioBaseUrlLabel'),
    ) as HTMLInputElement;

    expect(tokenInput.value).toBe('pst-existing-secret-token');
    expect(tokenInput.type).toBe('password');

    // Toggle password eye button
    const eyeBtn = screen.getByRole('button', { name: t('settings.studioTokenShow') });
    fireEvent.click(eyeBtn);
    expect(tokenInput.type).toBe('text');

    // Clear token completely — must NOT snap back to existing token
    fireEvent.change(tokenInput, { target: { value: '' } });
    expect(tokenInput.value).toBe('');

    // Switch to relay, edit baseUrl, then type new token — mode and baseUrl must NOT roll back
    fireEvent.change(modeSelect, { target: { value: 'relay' } });
    fireEvent.change(baseUrlInput, { target: { value: 'https://relay.example.com' } });
    fireEvent.change(tokenInput, { target: { value: 'pst-new-relay-key' } });

    expect(modeSelect.value).toBe('relay');
    expect(baseUrlInput.value).toBe('https://relay.example.com');
    expect(tokenInput.value).toBe('pst-new-relay-key');

    // Clear again and save -> clears stored key cleanly
    fireEvent.change(tokenInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioSaveAndSync') }));

    await waitFor(() => {
      const savedKey = useAppStore
        .getState()
        .modelConfig.keys.find((k) => k.id === 'novelai-official');
      expect(savedKey?.apiKey).toBe('');
      expect(savedKey?.baseUrl).toBe('https://relay.example.com');
    });
  });

  it('never shows fake Opus 10,000 balance before verification and displays verified balance after Test Connection', async () => {
    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'account.get' }));
    });

    // Unverified state: honest notice, NO fake Opus 10,000
    expect(screen.getByText(t('settings.studioSubscriptionUnverified'))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('10000');
    expect(document.body.textContent).not.toContain('10,000');
    expect(document.body.textContent).not.toContain('Opus');

    // Test connection reveals real verified subscription from backend response
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioTestConnection') }));
    await waitFor(() => {
      expect(screen.getByText('Scroll · 当前余额 1234 Anlas')).toBeInTheDocument();
    });
  });

  it('replaces duplicate studio proxy form with unified global proxy redirect to research settings', async () => {
    const openSettingsSection = vi.fn();
    useAppStore.setState({ openSettingsSection } as never);

    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const card = screen.getByTestId('studio-unified-proxy-card');
    expect(card).toHaveTextContent(t('researchSettings.studioUnifiedProxyNotice'));

    // Duplicate studio proxy inputs / save controls are completely removed
    expect(screen.queryByRole('button', { name: t('settings.studioProxySaveBtn') })).toBeNull();
    expect(screen.queryByLabelText(t('settings.studioProxyPasswordPlaceholder'))).toBeNull();
    expect(requestMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'settings.network.get' }),
    );

    fireEvent.click(screen.getByTestId('studio-open-global-proxy-btn'));
    expect(openSettingsSection).toHaveBeenCalledExactlyOnceWith('research');
  });

  it('CR-waves-acd-5: preserves stored redacted NovelAI token when saving mode/baseUrl without re-entering token, and only updates or clears explicitly', async () => {
    // Simulate real config:load-model redaction (`apiKey: ''`) while account.get reports `hasToken: true`
    useAppStore.setState({
      modelConfig: {
        keys: [
          {
            id: 'novelai-official',
            name: 'NovelAI',
            protocol: 'openai-compatible',
            baseUrl: NOVELAI_OFFICIAL_BASE_URL,
            apiKey: '',
            models: [
              {
                id: 'nai-diffusion-4-5-full',
                alias: 'NovelAI Diffusion V4.5 Full',
                capability: 'image',
                imageApi: 'novelai',
                enabled: true,
              },
            ],
          },
        ],
      },
    } as never);

    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const tokenInput = screen.getByLabelText(t('settings.studioTokenLabel')) as HTMLInputElement;
    const modeSelect = screen.getByLabelText(
      t('settings.studioConnectionMode'),
    ) as HTMLSelectElement;
    const baseUrlInput = screen.getByLabelText(
      t('settings.studioBaseUrlLabel'),
    ) as HTMLInputElement;

    await waitFor(() => {
      expect(tokenInput.placeholder).toBe(t('settings.studioTokenSavedPlaceholder'));
    });
    expect(tokenInput.value).toBe('');
    expect(screen.getByText(t('settings.studioStatusConfigured'))).toBeInTheDocument();

    // 1. Switch to relay & edit baseUrl WITHOUT touching token -> account.save MUST omit `token` & `clearToken`
    fireEvent.change(modeSelect, { target: { value: 'relay' } });
    fireEvent.change(baseUrlInput, { target: { value: 'https://relay.keep-token.example' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioSaveAndSync') }));

    await waitFor(() => {
      const saveCalls = requestMock.mock.calls.filter((c) => c[0]?.name === 'account.save');
      expect(saveCalls).toHaveLength(1);
      const payload = saveCalls[0]![0].input as Record<string, unknown>;
      expect(payload).toEqual({
        baseUrl: 'https://relay.keep-token.example',
        mode: 'relay',
      });
      expect('token' in payload).toBe(false);
      expect(payload.clearToken).toBeUndefined();
    });
    expect(serverHasToken).toBe(true);
    expect(screen.getByText(t('settings.studioStatusConfigured'))).toBeInTheDocument();

    // 2. Typing into redacted token input and backspacing back to empty still honors "leave blank to keep unchanged"
    fireEvent.change(tokenInput, { target: { value: 'p' } });
    fireEvent.change(tokenInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioSaveAndSync') }));

    await waitFor(() => {
      const saveCalls = requestMock.mock.calls.filter((c) => c[0]?.name === 'account.save');
      expect(saveCalls).toHaveLength(2);
      const payload = saveCalls[1]![0].input as Record<string, unknown>;
      expect('token' in payload).toBe(false);
      expect(payload.clearToken).toBeUndefined();
    });
    expect(serverHasToken).toBe(true);

    // 3. Explicit "Clear key" button sends `clearToken: true` (and no empty `token` string)
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioTokenClearBtn') }));
    await waitFor(() => {
      const saveCalls = requestMock.mock.calls.filter((c) => c[0]?.name === 'account.save');
      expect(saveCalls).toHaveLength(3);
      const payload = saveCalls[2]![0].input as Record<string, unknown>;
      expect(payload).toEqual({
        baseUrl: 'https://relay.keep-token.example',
        mode: 'relay',
        clearToken: true,
      });
      expect('token' in payload).toBe(false);
    });
    expect(serverHasToken).toBe(false);
    expect(screen.getByText(t('settings.studioStatusUnconfigured'))).toBeInTheDocument();

    // 4. Explicitly entering a replacement token sends `token` without `clearToken`
    fireEvent.change(tokenInput, { target: { value: 'pst-replacement-key-999' } });
    fireEvent.click(screen.getByRole('button', { name: t('settings.studioSaveAndSync') }));
    await waitFor(() => {
      const saveCalls = requestMock.mock.calls.filter((c) => c[0]?.name === 'account.save');
      expect(saveCalls).toHaveLength(4);
      const payload = saveCalls[3]![0].input as Record<string, unknown>;
      expect(payload).toEqual({
        baseUrl: 'https://relay.keep-token.example',
        mode: 'relay',
        token: 'pst-replacement-key-999',
      });
      expect(payload.clearToken).toBeUndefined();
    });
    expect(serverHasToken).toBe(true);
  });

  it('catches setModelConfig rejection in handleSaveService and renders localized error notice without unhandled rejection', async () => {
    const failingSave = vi.fn().mockRejectedValueOnce(new Error('model config save failed'));
    useAppStore.setState({ setModelConfig: failingSave } as never);

    render(
      <ClosureFluentProvider>
        <StudioServiceSettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const saveBtn = screen.getByRole('button', { name: t('settings.studioSaveAndSync') });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(t('settings.modelSaveRejected'));
    });
    expect(saveBtn).not.toBeDisabled();
  });
});
