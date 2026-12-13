import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatGPTActionResult,
  ChatGPTDesktopApi,
  ChatGPTSnapshot,
} from '@closure/shared-contracts/contracts/chatgpt';
import { ChatGPTConnectionSection } from '../src/features/model-settings/ChatGPTConnectionSection';
import { chatGPTApi } from '../src/shared/api/chatgpt';
import { translate } from '../src/shared/i18n/useI18n';

const connectionA = '00000000-0000-4000-8000-000000000001';
const connectionB = '00000000-0000-4000-8000-000000000002';
const connectionC = '00000000-0000-4000-8000-000000000004';
const attemptId = '00000000-0000-4000-8000-000000000003';
const t = (key: string) => key;
function snapshot(): ChatGPTSnapshot {
  return {
    planNoticeRequired: false,
    connections: [
      {
        connectionId: connectionA,
        authRef: `chatgpt-plan:v1:${connectionA}`,
        label: 'Writing account',
        identity: 'verified',
        plan: 'authorized',
        status: 'connected',
        remoteRevocation: 'not-requested',
      },
    ],
    selectedConnectionId: connectionA,
    catalog: {
      status: 'ready',
      connectionId: connectionA,
      models: [{ slug: 'model-a', displayName: 'Account A model' }],
    },
  };
}
const ok = (value: ChatGPTSnapshot): ChatGPTActionResult => ({ ok: true, snapshot: value });
function apiFor(value = snapshot()): ChatGPTDesktopApi {
  return {
    getChatGPTSnapshot: vi.fn().mockResolvedValue(ok(value)),
    startChatGPTLogin: vi
      .fn()
      .mockResolvedValue(ok({ ...value, attempt: { attemptId, status: 'pending' } })),
    cancelChatGPTLogin: vi
      .fn()
      .mockResolvedValue(ok({ ...value, attempt: { attemptId, status: 'cancelled' } })),
    selectChatGPTConnection: vi.fn().mockResolvedValue(ok(value)),
    disconnectChatGPTConnection: vi.fn().mockResolvedValue(ok(value)),
    deleteChatGPTConnection: vi.fn().mockResolvedValue(ok(value)),
    refreshChatGPTModels: vi.fn().mockResolvedValue(ok(value)),
    openChatGPTUsage: vi.fn().mockResolvedValue(ok(value)),
    acknowledgeChatGPTPlanNotice: vi
      .fn()
      .mockResolvedValue(ok({ ...value, planNoticeRequired: false })),
  };
}
async function ready() {
  await screen.findByText('settings.chatgpt.status.connected', { exact: false });
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ChatGPT connection settings', () => {
  it('materializes only an explicitly clicked current catalog model through the normal configuration callback', async () => {
    const api = apiFor();
    const onUseModel = vi.fn().mockResolvedValue(true);
    render(<ChatGPTConnectionSection t={t} api={api} onUseModel={onUseModel} />);
    await ready();
    expect(onUseModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.useModel' }));
    await waitFor(() => expect(onUseModel).toHaveBeenCalledExactlyOnceWith(snapshot(), 'model-a'));
    expect(api.startChatGPTLogin).not.toHaveBeenCalled();
    expect(api.selectChatGPTConnection).not.toHaveBeenCalled();
  });
  it('requires the plan notice for a new registration and cancels only its own browser attempt', async () => {
    const api = apiFor();
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    const connect = screen.getByRole('button', { name: 'settings.chatgpt.addAccount' });
    expect(connect).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'settings.chatgpt.disclosure' }));
    fireEvent.click(connect);
    await waitFor(() => expect(api.startChatGPTLogin).toHaveBeenCalledWith({ enablePlan: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.chatgpt.cancel' }));
    await waitFor(() => expect(api.cancelChatGPTLogin).toHaveBeenCalledWith({ attemptId }));
    expect(screen.getByRole('combobox')).toHaveValue(connectionA);
  });

  it('keeps the selected connection on failed reauthentication and presents a finite error', async () => {
    const api = apiFor();
    vi.mocked(api.startChatGPTLogin).mockResolvedValue({
      ok: false,
      error: 'identity-mismatch',
      snapshot: snapshot(),
    });
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
    await screen.findByText('settings.chatgpt.errors.identity-mismatch');
    expect(screen.getByRole('combobox')).toHaveValue(connectionA);
    expect(api.selectChatGPTConnection).not.toHaveBeenCalled();
  });

  it('hides the prior account catalog immediately when selection returns a new identity', async () => {
    const value = snapshot();
    value.connections.push({
      ...value.connections[0]!,
      connectionId: connectionB,
      authRef: `chatgpt-plan:v1:${connectionB}`,
      label: 'Other workspace',
    });
    const api = apiFor(value);
    vi.mocked(api.selectChatGPTConnection).mockResolvedValue(
      ok({ ...value, selectedConnectionId: connectionB }),
    );
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    expect(screen.getByText('Account A model')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: connectionB } });
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue(connectionB));
    expect(screen.queryByText('Account A model')).toBeNull();
    expect(screen.queryByText('settings.chatgpt.noModels')).toBeNull();
  });

  it('distinguishes local disconnect from unconfirmed remote revocation', async () => {
    const value = snapshot();
    const api = apiFor(value);
    vi.mocked(api.disconnectChatGPTConnection).mockResolvedValue(
      ok({
        ...value,
        selectedConnectionId: undefined,
        catalog: { status: 'idle', models: [] },
        connections: [
          { ...value.connections[0]!, status: 'disconnected', remoteRevocation: 'unknown' },
        ],
      }),
    );
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.disconnect' }));
    await screen.findByText('settings.chatgpt.revocationUnknown');
    expect(screen.getByRole('button', { name: 'settings.chatgpt.refreshModels' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'settings.chatgpt.remove' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
    await waitFor(() =>
      expect(api.startChatGPTLogin).toHaveBeenCalledWith({
        connectionId: connectionA,
        enablePlan: undefined,
      }),
    );
  });

  it('does not cancel another view login and cancels a self-owned attempt on unmount', async () => {
    const api = apiFor({ ...snapshot(), attempt: { attemptId, status: 'pending' } });
    const mounted = render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    expect(screen.queryByRole('button', { name: 'settings.chatgpt.cancel' })).toBeNull();
    mounted.unmount();
    expect(api.cancelChatGPTLogin).not.toHaveBeenCalled();
    vi.mocked(api.getChatGPTSnapshot).mockResolvedValue(ok(snapshot()));
    const owned = render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
    await screen.findByRole('button', { name: 'settings.chatgpt.cancel' });
    owned.unmount();
    expect(api.cancelChatGPTLogin).toHaveBeenCalledWith({ attemptId });
  });

  it('ignores a poll result that arrives after cancellation', async () => {
    const api = apiFor();
    let release!: (value: ChatGPTActionResult) => void;
    vi.mocked(api.getChatGPTSnapshot)
      .mockResolvedValueOnce(ok(snapshot()))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
    await waitFor(() => expect(api.getChatGPTSnapshot).toHaveBeenCalledTimes(2), { timeout: 2500 });
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'settings.chatgpt.cancel' })).toBeNull(),
    );
    await act(async () =>
      release(ok({ ...snapshot(), attempt: { attemptId, status: 'pending' } })),
    );
    expect(screen.queryByRole('button', { name: 'settings.chatgpt.cancel' })).toBeNull();
  });

  it('preserves cancellation ownership when polling fails without a replacement snapshot', async () => {
    const api = apiFor();
    vi.mocked(api.getChatGPTSnapshot)
      .mockResolvedValueOnce(ok(snapshot()))
      .mockResolvedValue({ ok: false, error: 'storage-failed' });
    const mounted = render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
    await screen.findByRole('button', { name: 'settings.chatgpt.cancel' });
    await screen.findByText('settings.chatgpt.errors.storage-failed', {}, { timeout: 2500 });
    expect(screen.getByRole('button', { name: 'settings.chatgpt.cancel' })).not.toBeDisabled();
    mounted.unmount();
    expect(api.cancelChatGPTLogin).toHaveBeenCalledWith({ attemptId });
  });

  it.each(['ipc-throw', 'network', 'storage-failed'] as const)(
    'recovers status after %s through an explicit read without replaying login or switching accounts',
    async (failure) => {
      const api = apiFor();
      const reads = vi.mocked(api.getChatGPTSnapshot).mockResolvedValueOnce(ok(snapshot()));
      if (failure === 'ipc-throw')
        reads.mockRejectedValueOnce(new Error('private transport detail'));
      else reads.mockResolvedValueOnce({ ok: false, error: failure });
      reads
        .mockResolvedValueOnce(ok({ ...snapshot(), attempt: { attemptId, status: 'pending' } }))
        .mockResolvedValueOnce(ok({ ...snapshot(), attempt: { attemptId, status: 'succeeded' } }));
      render(<ChatGPTConnectionSection t={t} api={api} />);
      await ready();
      fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' }));
      const retry = await screen.findByRole(
        'button',
        { name: 'settings.chatgpt.retryStatus' },
        { timeout: 2500 },
      );
      expect(reads).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: 'settings.chatgpt.cancel' })).not.toBeDisabled();
      expect(screen.getByRole('combobox')).toHaveValue(connectionA);
      expect(screen.queryByText('private transport detail')).toBeNull();
      fireEvent.click(retry);
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
      expect(screen.queryByRole('button', { name: 'settings.chatgpt.retryStatus' })).toBeNull();
      expect(screen.getByRole('button', { name: 'settings.chatgpt.cancel' })).not.toBeDisabled();
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(4), { timeout: 2500 });
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'settings.chatgpt.cancel' })).toBeNull(),
      );
      expect(screen.getByRole('combobox')).toHaveValue(connectionA);
      expect(api.startChatGPTLogin).toHaveBeenCalledTimes(1);
      expect(api.selectChatGPTConnection).not.toHaveBeenCalled();
      expect(api.cancelChatGPTLogin).not.toHaveBeenCalled();
    },
  );

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'applies terminal %s status retry without replaying login or leaving stale controls',
    async (outcome) => {
      const value = snapshot();
      value.connections.push({
        ...value.connections[0]!,
        connectionId: connectionB,
        authRef: `chatgpt-plan:v1:${connectionB}`,
        label: 'Offline workspace',
        status: 'disconnected',
      });
      const api = apiFor(value);
      const terminal: ChatGPTSnapshot =
        outcome === 'succeeded'
          ? {
              ...value,
              connections: [
                ...value.connections,
                {
                  ...value.connections[0]!,
                  connectionId: connectionC,
                  authRef: `chatgpt-plan:v1:${connectionC}`,
                  label: 'New workspace',
                },
              ],
              selectedConnectionId: connectionC,
              attempt: { attemptId, status: 'succeeded' },
            }
          : {
              ...value,
              attempt:
                outcome === 'failed'
                  ? { attemptId, status: 'failed', error: 'network' }
                  : { attemptId, status: 'cancelled' },
            };
      vi.mocked(api.getChatGPTSnapshot)
        .mockResolvedValueOnce(ok(value))
        .mockRejectedValueOnce(new Error('transient status read failure'))
        .mockResolvedValueOnce(ok(terminal));

      render(<ChatGPTConnectionSection t={t} api={api} />);
      await ready();
      fireEvent.change(screen.getByRole('combobox'), { target: { value: connectionB } });
      expect(screen.getByRole('combobox')).toHaveValue(connectionB);
      fireEvent.click(screen.getByRole('checkbox', { name: 'settings.chatgpt.disclosure' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.addAccount' }));
      await screen.findByRole('button', { name: 'settings.chatgpt.cancel' });
      fireEvent.click(
        await screen.findByRole(
          'button',
          { name: 'settings.chatgpt.retryStatus' },
          { timeout: 2500 },
        ),
      );
      await waitFor(() => expect(api.getChatGPTSnapshot).toHaveBeenCalledTimes(3));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'settings.chatgpt.cancel' })).toBeNull(),
      );

      expect(screen.queryByRole('button', { name: 'settings.chatgpt.retryStatus' })).toBeNull();
      if (outcome === 'succeeded') {
        const account = screen.getByRole('combobox') as HTMLSelectElement;
        expect(account).toHaveValue(connectionC);
        expect(account.selectedOptions[0]?.textContent).toBe('New workspace');
        expect(screen.queryByText('settings.chatgpt.errors.operation-failed')).toBeNull();
      } else {
        expect(screen.getByRole('combobox')).toHaveValue(connectionB);
        expect(
          screen.getByText('settings.chatgpt.status.disconnected', { exact: false }),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'settings.chatgpt.remove' })).toBeEnabled();
        if (outcome === 'failed')
          expect(screen.getByText('settings.chatgpt.errors.network')).toBeInTheDocument();
        else expect(screen.queryByText('settings.chatgpt.errors.operation-failed')).toBeNull();
      }
      expect(api.startChatGPTLogin).toHaveBeenCalledTimes(1);
      expect(api.selectChatGPTConnection).not.toHaveBeenCalled();
      expect(api.cancelChatGPTLogin).not.toHaveBeenCalled();
      expect(api.refreshChatGPTModels).not.toHaveBeenCalled();
    },
  );

  it('loads correctly with StrictMode mount replay', async () => {
    render(
      <StrictMode>
        <ChatGPTConnectionSection t={t} api={apiFor()} />
      </StrictMode>,
    );
    await ready();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'settings.chatgpt.reconnect' })).not.toBeDisabled(),
    );
  });

  it('retains unconfirmed remote revocation after deleting the final disconnected row', async () => {
    const value = snapshot();
    value.selectedConnectionId = undefined;
    value.connections[0]!.status = 'disconnected';
    value.connections[0]!.remoteRevocation = 'unknown';
    const api = apiFor(value);
    vi.mocked(api.deleteChatGPTConnection).mockResolvedValue({
      ok: true,
      snapshot: {
        connections: [],
        planNoticeRequired: false,
        catalog: { status: 'idle', models: [] },
      },
      revocation: { connectionId: connectionA, status: 'unknown' },
    });
    render(<ChatGPTConnectionSection t={t} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.chatgpt.remove' }));
    await screen.findByText('settings.chatgpt.removedRevocationUnknown');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(api.deleteChatGPTConnection).toHaveBeenCalledWith({ connectionId: connectionA });
  });

  it('keeps the welcome notice until Main persists acknowledgement and does not repeat it after reload', async () => {
    const value = { ...snapshot(), planNoticeRequired: true };
    const api = apiFor(value);
    vi.mocked(api.acknowledgeChatGPTPlanNotice).mockResolvedValueOnce({
      ok: false,
      error: 'storage-failed',
      snapshot: value,
    });
    const mounted = render(<ChatGPTConnectionSection t={t} api={api} />);
    const dialog = await screen.findByRole('alertdialog', {
      name: 'settings.chatgpt.welcomeTitle',
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.gotIt' }));
    await waitFor(() => expect(dialog).toHaveTextContent('settings.chatgpt.errors.storage-failed'));
    expect(dialog).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.gotIt' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.acknowledgeChatGPTPlanNotice).toHaveBeenCalledTimes(2);
    mounted.unmount();
    vi.mocked(api.getChatGPTSnapshot).mockResolvedValue(ok(snapshot()));
    render(<ChatGPTConnectionSection t={t} api={api} />);
    await ready();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.acknowledgeChatGPTPlanNotice).toHaveBeenCalledTimes(2);
  });
});

describe('renderer ChatGPT boundary', () => {
  it.each(['en-US', 'zh-CN'] as const)(
    '%s uses the official sign-in label and localized welcome notice',
    (locale) => {
      expect(translate(locale, 'settings.chatgpt.continue')).toBe('Continue with ChatGPT');
      expect(translate(locale, 'settings.chatgpt.addAccount')).toBe('Continue with ChatGPT');
      for (const key of [
        'welcomeTitle',
        'welcomeBody',
        'gotIt',
        'retryStatus',
        'useModel',
        'modelAdded',
        'modelSelectionHint',
      ]) {
        expect(translate(locale, `settings.chatgpt.${key}`)).not.toBe(`settings.chatgpt.${key}`);
      }
    },
  );
  it('rejects unexpected credential fields and never returns raw bridge exceptions', async () => {
    const diagnostics = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    window.closureDesktop = {
      models: {
        getChatGPTSnapshot: vi
          .fn()
          .mockResolvedValue({ ...ok(snapshot()), accessToken: 'private-fixture-secret' }),
      },
    } as unknown as typeof window.closureDesktop;
    await expect(chatGPTApi.getChatGPTSnapshot()).resolves.toEqual({
      ok: false,
      error: 'invalid-response',
    });
    vi.mocked(window.closureDesktop!.models.getChatGPTSnapshot).mockRejectedValue(
      new Error('private-fixture-secret'),
    );
    await expect(chatGPTApi.getChatGPTSnapshot()).resolves.toEqual({
      ok: false,
      error: 'operation-failed',
    });
    expect(diagnostics).toHaveBeenCalledWith('ChatGPT action failed', {
      phase: 'renderer-response',
      code: 'invalid-response',
    });
    expect(diagnostics).toHaveBeenCalledWith('ChatGPT action failed', {
      phase: 'renderer-invoke',
      code: 'operation-failed',
    });
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('private-fixture-secret');
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('accessToken');
  });
});
