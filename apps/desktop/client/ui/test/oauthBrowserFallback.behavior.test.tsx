import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  type ChatGPTActionResult,
  type ChatGPTDesktopApi,
  type ChatGPTSnapshot,
  type ModelConfig,
  type OpenRouterDesktopApi,
  type OpenRouterSignInResult,
  type OpenRouterSnapshot,
} from '@closure/shared-contracts';
import { ChatGPTConnectionSection } from '../src/features/model-settings/ChatGPTConnectionSection';
import {
  OAuthBrowserFallbackCard,
  isSafeOAuthAuthorizeUrl,
} from '../src/features/model-settings/OAuthBrowserFallbackCard';
import { OpenRouterOAuthSection } from '../src/features/model-settings/OpenRouterOAuthSection';
import { emptyKeyDraft } from '../src/features/model-settings/utils';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

const CHATGPT_AUTH_URL =
  'https://auth.openai.com/oauth/authorize?client_id=dynamic_agent_client&code_challenge=abc123&code_challenge_method=S256&state=st-1';
const OPENROUTER_AUTH_URL =
  'https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback%3Fstate%3Dst-2&code_challenge=xyz789&code_challenge_method=S256';

const CONNECTION_A = '00000000-0000-4000-8000-000000000001';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000003';

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function makeChatGPTSnapshot(patch: Partial<ChatGPTSnapshot> = {}): ChatGPTSnapshot {
  return {
    planNoticeRequired: false,
    connections: [
      {
        connectionId: CONNECTION_A,
        authRef: `chatgpt-plan:v1:${CONNECTION_A}`,
        label: 'Writing account',
        email: 'author@example.com',
        identity: 'verified',
        plan: 'authorized',
        status: 'connected',
        remoteRevocation: 'not-requested',
      },
    ],
    selectedConnectionId: CONNECTION_A,
    catalog: {
      status: 'ready',
      connectionId: CONNECTION_A,
      models: [{ slug: 'gpt-5', displayName: 'GPT-5' }],
    },
    ...patch,
  };
}

function makeChatGPTApi(initial = makeChatGPTSnapshot()): ChatGPTDesktopApi {
  const ok = (snapshot: ChatGPTSnapshot): ChatGPTActionResult => ({ ok: true, snapshot });
  return {
    getChatGPTSnapshot: vi.fn().mockResolvedValue(ok(initial)),
    startChatGPTLogin: vi
      .fn()
      .mockResolvedValue(ok({ ...initial, attempt: { attemptId: ATTEMPT_ID, status: 'pending' } })),
    cancelChatGPTLogin: vi
      .fn()
      .mockResolvedValue(
        ok({ ...initial, attempt: { attemptId: ATTEMPT_ID, status: 'cancelled' } }),
      ),
    selectChatGPTConnection: vi.fn().mockResolvedValue(ok(initial)),
    disconnectChatGPTConnection: vi.fn().mockResolvedValue(ok(initial)),
    deleteChatGPTConnection: vi.fn().mockResolvedValue(ok(initial)),
    refreshChatGPTModels: vi.fn().mockResolvedValue(ok(initial)),
    openChatGPTUsage: vi.fn().mockResolvedValue(ok(initial)),
    acknowledgeChatGPTPlanNotice: vi
      .fn()
      .mockResolvedValue(ok({ ...initial, planNoticeRequired: false })),
  };
}

function makeOpenRouterSnapshot(patch: Partial<OpenRouterSnapshot> = {}): OpenRouterSnapshot {
  return {
    status: 'disconnected',
    endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    hasStoredKey: false,
    models: [],
    ...patch,
  };
}

function makeModelConfig(): ModelConfig {
  return { keys: [] };
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function mockNavigatorClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value,
  });
}

function restoreNavigatorClipboard() {
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'clipboard');
  }
}

beforeEach(() => {
  Reflect.deleteProperty(window, 'closureDesktop');
  restoreNavigatorClipboard();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'closureDesktop');
  restoreNavigatorClipboard();
});

describe('OAuthBrowserFallbackCard URL guard and presentation', () => {
  it('validates only safe public https authorize URLs and blocks schemes, credentials, and secret params', () => {
    expect(isSafeOAuthAuthorizeUrl(CHATGPT_AUTH_URL)).toBe(true);
    expect(isSafeOAuthAuthorizeUrl(OPENROUTER_AUTH_URL)).toBe(true);

    expect(isSafeOAuthAuthorizeUrl('')).toBe(false);
    expect(isSafeOAuthAuthorizeUrl('http://auth.openai.com/oauth/authorize')).toBe(false);
    expect(isSafeOAuthAuthorizeUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeOAuthAuthorizeUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeOAuthAuthorizeUrl('https://user:pass@auth.openai.com/oauth/authorize')).toBe(
      false,
    );
    expect(
      isSafeOAuthAuthorizeUrl('https://openrouter.ai/auth?code_verifier=secret-verifier'),
    ).toBe(false);
    expect(
      isSafeOAuthAuthorizeUrl('https://auth.openai.com/oauth/authorize?CLIENT_SECRET=top-secret'),
    ).toBe(false);
    expect(
      isSafeOAuthAuthorizeUrl('https://auth.openai.com/oauth/authorize?access_token=tok'),
    ).toBe(false);
    expect(
      isSafeOAuthAuthorizeUrl('https://auth.openai.com/oauth/authorize?refresh_token=rtok'),
    ).toBe(false);
    expect(isSafeOAuthAuthorizeUrl(`https://openrouter.ai/auth?q=${'a'.repeat(4200)}`)).toBe(false);
  });

  it('renders nothing when fallback data is absent or URL fails fail-closed validation', () => {
    const { container, rerender } = render(
      <OAuthBrowserFallbackCard browserFallback={undefined} t={tZh} />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
          authorizeUrl: 'https://openrouter.ai/auth?code_verifier=secret-123',
        }}
        t={tZh}
      />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_FAILED',
          authorizeUrl: 'http://127.0.0.1:8080/login',
        }}
        t={tZh}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it.each([
    'EXTERNAL_OPEN_LINUX_HEADLESS',
    'EXTERNAL_OPEN_XDG_OPEN_MISSING',
    'EXTERNAL_OPEN_LINUX_FAILED',
    'EXTERNAL_OPEN_FAILED',
  ] as const)('displays localized reason copy and read-only monospace URL for %s', (reasonCode) => {
    render(
      <OAuthBrowserFallbackCard
        browserFallback={{ reasonCode, authorizeUrl: OPENROUTER_AUTH_URL }}
        t={tZh}
      />,
    );

    expect(screen.getByText(tZh('oauthBrowserFallback.title'))).toBeInTheDocument();
    expect(screen.getByText(tZh('oauthBrowserFallback.listeningBadge'))).toBeInTheDocument();
    expect(screen.getByText(tZh(`oauthBrowserFallback.reasons.${reasonCode}`))).toBeInTheDocument();
    expect(screen.getByText(tZh('oauthBrowserFallback.waitingHint'))).toBeInTheDocument();

    const input = screen.getByLabelText(
      tZh('oauthBrowserFallback.urlInputLabel'),
    ) as HTMLInputElement;
    expect(input).toHaveValue(OPENROUTER_AUTH_URL);
    expect(input).toHaveAttribute('readonly');
  });

  it('falls back to EXTERNAL_OPEN_FAILED localization for unrecognized reason codes', () => {
    render(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_FUTURE_UNKNOWN',
          authorizeUrl: CHATGPT_AUTH_URL,
        }}
        t={tEn}
      />,
    );
    expect(
      screen.getByText(tEn('oauthBrowserFallback.reasons.EXTERNAL_OPEN_FAILED')),
    ).toBeInTheDocument();
  });

  it('copies the URL cleanly via navigator.clipboard.writeText and shows honest success feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    mockNavigatorClipboard({ writeText });

    render(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
          authorizeUrl: CHATGPT_AUTH_URL,
        }}
        t={tZh}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: tZh('oauthBrowserFallback.copyUrl') }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CHATGPT_AUTH_URL));
    expect(
      await screen.findByRole('button', { name: tZh('oauthBrowserFallback.copiedUrl') }),
    ).toBeInTheDocument();
    expect(screen.getByText(tZh('oauthBrowserFallback.copySuccessHint'))).toBeInTheDocument();
  });

  it('handles Wayland unfocused clipboard rejection without unhandled rejection and never falsely reports copied', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused.'));
    mockNavigatorClipboard({ writeText });

    render(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
          authorizeUrl: OPENROUTER_AUTH_URL,
        }}
        t={tZh}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: tZh('oauthBrowserFallback.copyUrl') }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(tZh('oauthBrowserFallback.copyFailedHint'));
    expect(
      screen.queryByRole('button', { name: tZh('oauthBrowserFallback.copiedUrl') }),
    ).toBeNull();
    expect(screen.queryByText(tZh('oauthBrowserFallback.copySuccessHint'))).toBeNull();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('handles missing navigator.clipboard and sync throw honestly without throwing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockNavigatorClipboard(undefined);

    const { rerender } = render(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
          authorizeUrl: CHATGPT_AUTH_URL,
        }}
        t={tEn}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: tEn('oauthBrowserFallback.copyUrl') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      tEn('oauthBrowserFallback.copyFailedHint'),
    );
    expect(
      screen.queryByRole('button', { name: tEn('oauthBrowserFallback.copiedUrl') }),
    ).toBeNull();

    mockNavigatorClipboard({
      writeText: vi.fn(() => {
        throw new Error('sync clipboard blocked');
      }),
    });
    rerender(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
          authorizeUrl: OPENROUTER_AUTH_URL,
        }}
        t={tEn}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: tEn('oauthBrowserFallback.copyUrl') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      tEn('oauthBrowserFallback.copyFailedHint'),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('retries opening the external browser safely for resolve, reject, sync throw, and missing bridge', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.closureDesktop = { system: { openExternal } } as unknown as typeof window.closureDesktop;

    render(
      <OAuthBrowserFallbackCard
        browserFallback={{
          reasonCode: 'EXTERNAL_OPEN_LINUX_FAILED',
          authorizeUrl: CHATGPT_AUTH_URL,
        }}
        t={tZh}
      />,
    );

    const retryBtn = screen.getByRole('button', {
      name: tZh('oauthBrowserFallback.retryOpenBrowser'),
    });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(CHATGPT_AUTH_URL));
    expect(
      await screen.findByText(tZh('oauthBrowserFallback.reopenTriggered')),
    ).toBeInTheDocument();

    openExternal.mockRejectedValueOnce(new Error('xdg-open failed'));
    fireEvent.click(retryBtn);
    expect(await screen.findByText(tZh('oauthBrowserFallback.reopenFailed'))).toBeInTheDocument();
    expect(warnSpy).toHaveBeenCalled();

    Reflect.deleteProperty(window, 'closureDesktop');
    fireEvent.click(retryBtn);
    expect(await screen.findByText(tZh('oauthBrowserFallback.reopenFailed'))).toBeInTheDocument();
  });
});

describe('ChatGPTConnectionSection OAuth browser fallback integration', () => {
  it('shows the fallback card when pending attempt receives browserFallback and hides it on terminal state (draft mode)', async () => {
    const initial = makeChatGPTSnapshot();
    const pendingWithFallback: ChatGPTSnapshot = {
      ...initial,
      attempt: {
        attemptId: ATTEMPT_ID,
        status: 'pending',
        browserFallback: {
          reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
          authorizeUrl: CHATGPT_AUTH_URL,
        },
      },
    };
    const succeeded: ChatGPTSnapshot = {
      ...initial,
      attempt: { attemptId: ATTEMPT_ID, status: 'succeeded' },
    };

    const api = makeChatGPTApi(initial);
    vi.mocked(api.getChatGPTSnapshot)
      .mockResolvedValueOnce({ ok: true, snapshot: initial })
      .mockResolvedValueOnce({ ok: true, snapshot: pendingWithFallback })
      .mockResolvedValue({ ok: true, snapshot: succeeded });

    const draft = {
      ...emptyKeyDraft(),
      protocol: 'openai-chatgpt' as const,
      id: CONNECTION_A,
      name: 'ChatGPT',
    };

    render(<ChatGPTConnectionSection draft={draft} t={tZh} api={api} />);
    await screen.findByText('author@example.com');

    fireEvent.click(screen.getByRole('button', { name: tZh('settings.chatgpt.addAccount') }));
    expect(
      await screen.findByText(
        tZh('oauthBrowserFallback.reasons.EXTERNAL_OPEN_XDG_OPEN_MISSING'),
        {},
        { timeout: 2500 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toHaveValue(
      CHATGPT_AUTH_URL,
    );
    expect(screen.getByRole('button', { name: tZh('settings.chatgpt.cancel') })).toBeEnabled();

    await waitFor(
      () => expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
      { timeout: 2500 },
    );
  });

  it('shows and cancels the fallback card cleanly in standalone mode without breaking cancel ownership', async () => {
    const initial = makeChatGPTSnapshot();
    const pendingWithFallback: ChatGPTSnapshot = {
      ...initial,
      attempt: {
        attemptId: ATTEMPT_ID,
        status: 'pending',
        browserFallback: {
          reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
          authorizeUrl: CHATGPT_AUTH_URL,
        },
      },
    };
    const api = makeChatGPTApi(initial);
    vi.mocked(api.startChatGPTLogin).mockResolvedValueOnce({
      ok: true,
      snapshot: pendingWithFallback,
    });

    render(<ChatGPTConnectionSection t={tZh} api={api} />);
    await screen.findByText(tZh('settings.chatgpt.status.connected'), { exact: false });

    fireEvent.click(screen.getByRole('button', { name: tZh('settings.chatgpt.reconnect') }));
    expect(
      await screen.findByText(tZh('oauthBrowserFallback.reasons.EXTERNAL_OPEN_LINUX_HEADLESS')),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toHaveValue(
      CHATGPT_AUTH_URL,
    );

    fireEvent.click(screen.getByRole('button', { name: tZh('settings.chatgpt.cancel') }));
    await waitFor(() =>
      expect(api.cancelChatGPTLogin).toHaveBeenCalledWith({ attemptId: ATTEMPT_ID }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
    );
  });
});

describe('OpenRouterOAuthSection OAuth browser fallback integration', () => {
  it('polls during signing-in to reveal browserFallback, preserves cancel, and clears card on cancel', async () => {
    const pendingSignIn = deferred<OpenRouterSignInResult>();
    const fallbackSnapshot = makeOpenRouterSnapshot({
      status: 'signing-in',
      attemptId: 'or-attempt-1',
      browserFallback: {
        reasonCode: 'EXTERNAL_OPEN_LINUX_HEADLESS',
        authorizeUrl: OPENROUTER_AUTH_URL,
      },
    });
    const disconnectedSnapshot = makeOpenRouterSnapshot({ status: 'disconnected' });

    const api: OpenRouterDesktopApi = {
      getSnapshot: vi
        .fn()
        .mockResolvedValueOnce(disconnectedSnapshot)
        .mockResolvedValue(fallbackSnapshot),
      signIn: vi.fn().mockReturnValue(pendingSignIn.promise),
      cancelSignIn: vi.fn().mockResolvedValue({ ok: true, snapshot: disconnectedSnapshot }),
      signOut: vi.fn().mockResolvedValue({ ok: true, snapshot: disconnectedSnapshot }),
      listDecisionModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
      syncConnection: vi.fn().mockResolvedValue({
        ok: true,
        keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        enabledModelIds: [],
        snapshot: disconnectedSnapshot,
      }),
    };

    render(
      <OpenRouterOAuthSection
        t={tZh}
        modelConfig={makeModelConfig()}
        onReloadConfig={vi.fn(async () => undefined)}
        api={api}
      />,
    );

    const signInBtn = await screen.findByRole('button', { name: tZh('openrouter.signIn') });
    await waitFor(() => expect(signInBtn).toBeEnabled());
    fireEvent.click(signInBtn);
    expect(
      await screen.findByText(
        tZh('oauthBrowserFallback.reasons.EXTERNAL_OPEN_LINUX_HEADLESS'),
        {},
        { timeout: 2500 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toHaveValue(
      OPENROUTER_AUTH_URL,
    );

    fireEvent.click(screen.getByRole('button', { name: tZh('openrouter.cancelSignIn') }));
    await waitFor(() =>
      expect(api.cancelSignIn).toHaveBeenCalledWith({ attemptId: 'or-attempt-1' }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
    );

    await act(async () => {
      pendingSignIn.resolve({
        ok: true,
        snapshot: makeOpenRouterSnapshot({ status: 'connected', hasStoredKey: true }),
      });
    });
    expect(screen.getByText(tZh('openrouter.status.disconnected'))).toBeInTheDocument();
  });

  it('hides the OpenRouter fallback card automatically when signing-in completes or times out, and cleans up polling on unmount', async () => {
    const pendingSignIn = deferred<OpenRouterSignInResult>();
    const fallbackSnapshot = makeOpenRouterSnapshot({
      status: 'signing-in',
      attemptId: 'or-attempt-2',
      browserFallback: {
        reasonCode: 'EXTERNAL_OPEN_LINUX_FAILED',
        authorizeUrl: OPENROUTER_AUTH_URL,
      },
    });
    const connectedSnapshot = makeOpenRouterSnapshot({
      status: 'connected',
      hasStoredKey: true,
      connectedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
    });

    const getSnapshot = vi
      .fn()
      .mockResolvedValueOnce(makeOpenRouterSnapshot({ status: 'disconnected' }))
      .mockResolvedValue(fallbackSnapshot);
    const api: OpenRouterDesktopApi = {
      getSnapshot,
      signIn: vi.fn().mockReturnValue(pendingSignIn.promise),
      cancelSignIn: vi.fn().mockResolvedValue({ ok: true, snapshot: makeOpenRouterSnapshot() }),
      signOut: vi.fn().mockResolvedValue({ ok: true, snapshot: makeOpenRouterSnapshot() }),
      listDecisionModels: vi.fn().mockResolvedValue({ ok: true, models: [] }),
      syncConnection: vi.fn().mockResolvedValue({
        ok: true,
        keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        enabledModelIds: [],
        snapshot: connectedSnapshot,
      }),
    };

    const mounted = render(
      <OpenRouterOAuthSection
        t={tZh}
        modelConfig={makeModelConfig()}
        onReloadConfig={vi.fn(async () => undefined)}
        api={api}
      />,
    );

    const signInBtn = await screen.findByRole('button', { name: tZh('openrouter.signIn') });
    await waitFor(() => expect(signInBtn).toBeEnabled());
    fireEvent.click(signInBtn);
    expect(
      await screen.findByLabelText(
        tZh('oauthBrowserFallback.urlInputLabel'),
        {},
        { timeout: 2500 },
      ),
    ).toHaveValue(OPENROUTER_AUTH_URL);

    await act(async () => {
      pendingSignIn.resolve({ ok: true, snapshot: connectedSnapshot });
    });
    await waitFor(() =>
      expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
    );
    expect(screen.getByText(tZh('openrouter.status.connected'))).toBeInTheDocument();

    // Timeout clears fallback card cleanly as well.
    const timeoutSignIn = deferred<OpenRouterSignInResult>();
    vi.mocked(api.signIn).mockReturnValueOnce(timeoutSignIn.promise);
    const reauthBtn = screen.getByRole('button', { name: tZh('openrouter.reauthorize') });
    await waitFor(() => expect(reauthBtn).toBeEnabled());
    fireEvent.click(reauthBtn);
    expect(
      await screen.findByLabelText(
        tZh('oauthBrowserFallback.urlInputLabel'),
        {},
        { timeout: 2500 },
      ),
    ).toHaveValue(OPENROUTER_AUTH_URL);

    await act(async () => {
      timeoutSignIn.resolve({
        ok: false,
        errorCode: 'timeout',
        error: 'OpenRouter sign-in timed out.',
        snapshot: makeOpenRouterSnapshot({
          status: 'error',
          errorCode: 'timeout',
          error: 'timeout',
        }),
      });
    });
    await waitFor(() =>
      expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
    );
    expect(screen.getByText(tZh('openrouter.errors.timeout'))).toBeInTheDocument();

    // Verify unmount during active signing-in cleans up polling timers cleanly.
    const unmountSignIn = deferred<OpenRouterSignInResult>();
    vi.mocked(api.signIn).mockReturnValueOnce(unmountSignIn.promise);
    const retrySignInBtn = screen.getByRole('button', { name: tZh('openrouter.signIn') });
    await waitFor(() => expect(retrySignInBtn).toBeEnabled());
    fireEvent.click(retrySignInBtn);
    const callsAtUnmount = getSnapshot.mock.calls.length;
    mounted.unmount();
    await new Promise((r) => setTimeout(r, 700));
    expect(getSnapshot.mock.calls.length).toBe(callsAtUnmount);
  });

  it('shows browserFallback immediately when mounted into an already signing-in snapshot and hides once completed', async () => {
    const fallbackSnapshot = makeOpenRouterSnapshot({
      status: 'signing-in',
      attemptId: 'or-external-1',
      browserFallback: {
        reasonCode: 'EXTERNAL_OPEN_XDG_OPEN_MISSING',
        authorizeUrl: OPENROUTER_AUTH_URL,
      },
    });
    const connectedSnapshot = makeOpenRouterSnapshot({
      status: 'connected',
      hasStoredKey: true,
      connectedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
    });
    const onReloadConfig = vi.fn(async () => undefined);
    const api: OpenRouterDesktopApi = {
      getSnapshot: vi
        .fn()
        .mockResolvedValueOnce(fallbackSnapshot)
        .mockResolvedValue(connectedSnapshot),
      signIn: vi.fn(),
      cancelSignIn: vi.fn(),
      signOut: vi.fn(),
      listDecisionModels: vi.fn(),
      syncConnection: vi.fn(),
    };

    render(
      <OpenRouterOAuthSection
        t={tZh}
        modelConfig={makeModelConfig()}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    expect(await screen.findByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toHaveValue(
      OPENROUTER_AUTH_URL,
    );
    await waitFor(
      () => expect(screen.queryByLabelText(tZh('oauthBrowserFallback.urlInputLabel'))).toBeNull(),
      {
        timeout: 2500,
      },
    );
    expect(screen.getByText(tZh('openrouter.status.connected'))).toBeInTheDocument();
    expect(onReloadConfig).toHaveBeenCalledTimes(1);
  });
});

describe('10-locale models.yaml parity for oauthBrowserFallback', () => {
  const REQUIRED_KEYS = [
    'title',
    'listeningBadge',
    'waitingHint',
    'urlInputLabel',
    'copyUrl',
    'copiedUrl',
    'copySuccessHint',
    'copyFailedHint',
    'retryOpenBrowser',
    'reopenTriggered',
    'reopenFailed',
    'reasons.EXTERNAL_OPEN_LINUX_HEADLESS',
    'reasons.EXTERNAL_OPEN_XDG_OPEN_MISSING',
    'reasons.EXTERNAL_OPEN_LINUX_FAILED',
    'reasons.EXTERNAL_OPEN_FAILED',
  ] as const;

  it('defines all 15 non-empty oauthBrowserFallback leaf keys across all 10 supported locales', () => {
    const i18nRoot = resolve(import.meta.dirname, '../src/shared/i18n');
    expect(SUPPORTED_LOCALES).toHaveLength(10);

    for (const locale of SUPPORTED_LOCALES) {
      const yamlPath = resolve(i18nRoot, locale, 'models.yaml');
      const parsed = loadYamlDocument(readFileSync(yamlPath, 'utf8')) as {
        oauthBrowserFallback?: Record<string, unknown>;
      };
      expect(
        parsed.oauthBrowserFallback,
        `${locale}/models.yaml missing oauthBrowserFallback`,
      ).toBeDefined();

      for (const relKey of REQUIRED_KEYS) {
        const value = relKey
          .split('.')
          .reduce<unknown>(
            (acc, seg) =>
              acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[seg] : undefined,
            parsed.oauthBrowserFallback,
          );
        expect(typeof value, `${locale} oauthBrowserFallback.${relKey} must be string`).toBe(
          'string',
        );
        expect(
          (value as string).trim().length,
          `${locale} oauthBrowserFallback.${relKey} non-empty`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
