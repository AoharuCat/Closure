import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexLoginViewSchema, type CodexLoginView } from '@closure/shared-contracts';
import { CodexLoginSection } from '../src/features/model-settings/CodexLoginSection';
import { translate } from '../src/shared/i18n/useI18n';

const handle = 'owned-operation-0123456789';
const t = (key: string) => key;
function authorizing(
  overrides: Partial<Extract<CodexLoginView, { state: 'authorizing' }>> = {},
): CodexLoginView {
  return {
    state: 'authorizing',
    providerId: 'saved',
    handle,
    verificationUrl: 'https://auth.openai.com/codex/device',
    userCode: 'ONCE-2468',
    expiresAt: Date.now() + 20_000,
    ...overrides,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const props = () => ({
  providerId: 'saved',
  selection: 'saved-source-1',
  dirty: false,
  connected: false,
  onConnected: vi.fn(async () => {}),
  t,
});
async function clickStart() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.codexLogin.connect' }));
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  Object.assign(window, {
    closureDesktop: {
      models: {
        startCodexImageLogin: vi.fn(async () => authorizing()),
        getCodexImageLoginStatus: vi.fn(async () => authorizing()),
        cancelCodexImageLogin: vi.fn(async () => ({
          providerId: 'saved',
          handle,
          state: 'cancelled',
        })),
      },
      system: { openExternal: vi.fn() },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('dedicated Codex Settings action', () => {
  it('starts only on a user click under StrictMode and opens only the official URL on another click', async () => {
    render(
      <StrictMode>
        <CodexLoginSection {...props()} />
      </StrictMode>,
    );
    expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
    await clickStart();
    expect(window.closureDesktop.models.startCodexImageLogin).toHaveBeenCalledExactlyOnceWith({
      providerId: 'saved',
      actionId: expect.any(String),
    });
    expect(screen.getByLabelText('settings.codexLogin.code')).toHaveTextContent('ONCE-2468');
    expect(window.closureDesktop.system.openExternal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.codexLogin.openVerification' }));
    expect(window.closureDesktop.system.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://auth.openai.com/codex/device',
    );
  });

  it.each([
    { providerId: null, dirty: false },
    { providerId: 'saved', dirty: true },
  ])('requires a saved clean provider: %j', (overrides) => {
    render(<CodexLoginSection {...props()} {...overrides} />);
    expect(screen.getByRole('button', { name: 'settings.codexLogin.connect' })).toBeDisabled();
    expect(screen.getByText('settings.codexLogin.saveFirst')).toBeInTheDocument();
    expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
  });

  it('clears the code and cancels the exact operation when the source becomes dirty', async () => {
    const initial = props();
    const view = render(<CodexLoginSection {...initial} />);
    await clickStart();
    view.rerender(<CodexLoginSection {...initial} dirty />);
    expect(screen.queryByText('ONCE-2468')).toBeNull();
    expect(window.closureDesktop.models.cancelCodexImageLogin).toHaveBeenCalledExactlyOnceWith({
      providerId: 'saved',
      handle,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(window.closureDesktop.models.getCodexImageLoginStatus).not.toHaveBeenCalled();
  });

  it('cancels a late start response after unmount, without completing a connection', async () => {
    const pending = deferred<CodexLoginView>();
    vi.mocked(window.closureDesktop.models.startCodexImageLogin).mockReturnValue(pending.promise);
    const initial = props();
    const view = render(<CodexLoginSection {...initial} />);
    await clickStart();
    view.unmount();
    await act(async () => {
      pending.resolve(authorizing());
    });
    expect(window.closureDesktop.models.cancelCodexImageLogin).toHaveBeenCalledExactlyOnceWith({
      providerId: 'saved',
      handle,
    });
    expect(initial.onConnected).not.toHaveBeenCalled();
  });

  it('removes the code at finishing and refreshes the saved connection once after matching completion', async () => {
    const initial = props();
    render(<CodexLoginSection {...initial} />);
    await clickStart();
    vi.mocked(window.closureDesktop.models.getCodexImageLoginStatus)
      .mockResolvedValueOnce({ providerId: 'saved', handle, state: 'finishing' })
      .mockResolvedValueOnce({ providerId: 'saved', handle, state: 'connected' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.queryByText('ONCE-2468')).toBeNull();
    expect(initial.onConnected).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(initial.onConnected).toHaveBeenCalledExactlyOnceWith('saved');
    expect(screen.getByRole('status')).toHaveTextContent('settings.codexLogin.connected');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(window.closureDesktop.models.getCodexImageLoginStatus).toHaveBeenCalledTimes(2);
  });

  it('expires without extending the action deadline and removes the code before cancelling', async () => {
    vi.mocked(window.closureDesktop.models.startCodexImageLogin).mockResolvedValue(
      authorizing({ expiresAt: Date.now() + 5 }),
    );
    vi.mocked(window.closureDesktop.models.getCodexImageLoginStatus).mockResolvedValue(
      authorizing({ expiresAt: Date.now() + 50_000 }),
    );
    render(<CodexLoginSection {...props()} />);
    await clickStart();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(screen.queryByText('ONCE-2468')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('settings.codexLogin.expired');
    expect(window.closureDesktop.models.cancelCodexImageLogin).toHaveBeenCalledExactlyOnceWith({
      providerId: 'saved',
      handle,
    });
  });

  it('rejects a foreign status handle and cancels its own operation without surfacing service text', async () => {
    render(<CodexLoginSection {...props()} />);
    await clickStart();
    vi.mocked(window.closureDesktop.models.getCodexImageLoginStatus).mockResolvedValue({
      providerId: 'saved',
      handle: 'foreign-operation-12345678',
      state: 'connected',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.queryByText('ONCE-2468')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'settings.codexLogin.failures.official-login-failed',
    );
    expect(window.closureDesktop.models.cancelCodexImageLogin).toHaveBeenCalledExactlyOnceWith({
      providerId: 'saved',
      handle,
    });
  });

  it('ignores a late completion after selecting another provider', async () => {
    const initial = props();
    const view = render(<CodexLoginSection {...initial} />);
    await clickStart();
    const pending = deferred<CodexLoginView>();
    vi.mocked(window.closureDesktop.models.getCodexImageLoginStatus).mockReturnValue(
      pending.promise,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    view.rerender(<CodexLoginSection {...initial} providerId="other" selection="other-source" />);
    await act(async () => {
      pending.resolve({ providerId: 'saved', handle, state: 'connected' });
    });
    expect(initial.onConnected).not.toHaveBeenCalled();
    expect(screen.queryByText('ONCE-2468')).toBeNull();
    for (const [input] of vi.mocked(window.closureDesktop.models.cancelCodexImageLogin).mock.calls)
      expect(input).toEqual({ providerId: 'saved', handle });
  });

  it('keeps raw RPC failures out of the page', async () => {
    vi.mocked(window.closureDesktop.models.startCodexImageLogin).mockRejectedValue(
      new Error('synthetic-secret-service-error'),
    );
    render(<CodexLoginSection {...props()} />);
    await clickStart();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'settings.codexLogin.failures.official-login-failed',
    );
    expect(screen.queryByText(/synthetic-secret/)).toBeNull();
  });

  it('does not let an old connected readback failure erase a new provider operation', async () => {
    const pending = deferred<void>(),
      initial = props();
    initial.onConnected.mockImplementationOnce(() => pending.promise);
    vi.mocked(window.closureDesktop.models.startCodexImageLogin).mockResolvedValueOnce({
      providerId: 'saved',
      handle,
      state: 'connected',
    });
    const page = render(<CodexLoginSection {...initial} />);
    // Do not await the connected readback; it is the deliberately held old operation.
    fireEvent.click(screen.getByRole('button', { name: 'settings.codexLogin.connect' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(initial.onConnected).toHaveBeenCalledExactlyOnceWith('saved');
    page.rerender(<CodexLoginSection {...initial} providerId="other" selection="other-source" />);
    vi.mocked(window.closureDesktop.models.startCodexImageLogin).mockResolvedValueOnce(
      authorizing({ providerId: 'other', userCode: 'NEW-CODE' }),
    );
    await clickStart();
    expect(screen.getByLabelText('settings.codexLogin.code')).toHaveTextContent('NEW-CODE');
    await act(async () => {
      pending.reject(new Error('old-readback-error'));
    });
    expect(screen.getByLabelText('settings.codexLogin.code')).toHaveTextContent('NEW-CODE');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['zh-CN', 'en-US'] as const)('localizes every public failure in %s', (language) => {
    for (const reason of [
      'device-authorization-unavailable',
      'policy-disabled',
      'incompatible-protocol',
      'stale-selection',
      'provider-deleted',
      'cancelled',
      'expired',
      'storage-unavailable',
      'write-unconfirmed',
      'official-login-failed',
      'in-progress',
      'invalid-operation',
      'credential-invalid',
      'source-changed',
    ]) {
      const key = `settings.codexLogin.failures.${reason}`;
      expect(translate(language, key)).not.toBe(key);
    }
  });

  it.each([
    'https://evil.test/codex/device',
    'http://auth.openai.com/codex/device',
    'https://auth.openai.com@evil.test/codex/device',
    'https://auth.openai.com/codex/device?token=x',
    'https://auth.openai.com/codex/device#secret',
  ])('refuses an unsafe verification URL: %s', (verificationUrl) => {
    expect(codexLoginViewSchema.safeParse(authorizing({ verificationUrl })).success).toBe(false);
  });
});
