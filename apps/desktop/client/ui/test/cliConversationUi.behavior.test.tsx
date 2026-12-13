/** Provider-scoped consent uses the existing conversation dialog and preserves unknown usage. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  formatCliBridgeConsentError,
  type CliBridgeConsentView,
  type CliProtocol,
  type ModelConfig,
  type UsageOverview,
} from '@closure/shared-contracts';
import { AgyBridgeConsentDialog } from '../src/features/agent-panel/AgyBridgeConsentDialog';
import { UsageSettingsPage } from '../src/features/usage/UsageSettingsPage';
import {
  __resetAgyBridgeStoreForTest,
  deriveBridgeLaneActive,
  parseBridgeConsentError,
  useAgyBridgeStore,
} from '../src/shared/store/agyBridgeStore';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const protocols: CliProtocol[] = ['antigravity-cli', 'codex-cli', 'claude-code-cli'];
const t = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
function view(
  protocol: CliProtocol,
  state: CliBridgeConsentView['state'] = 'missing-consent',
): CliBridgeConsentView {
  return { protocol, state, conflicts: [] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  __clearAgentEventTracks();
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
  useAppStore.setState({ resolvedLocale: 'en-US' });
  useToastStore.setState({ toasts: [] });
  (window as any).closureDesktop = {
    models: {
      getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => view(protocol)),
      setCliBridgeConsent: vi.fn(async (protocol: CliProtocol, value: string) =>
        view(protocol, value === 'granted' ? 'ok' : (value as 'declined' | 'revoked')),
      ),
      agyBridgeStatus: vi.fn(),
      agyBridgeSetConsent: vi.fn(),
    },
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('shared conversation consent routing', () => {
  it.each(protocols)(
    '%s machine errors open the existing dialog with their own provider identity',
    (protocol) => {
      const conflicts = ['fixture rule | with; delimiters'];
      const message = `Error invoking remote method: ${formatCliBridgeConsentError({ protocol, state: 'conflict', conflicts })}`;
      expect(parseBridgeConsentError(message)).toEqual({ protocol, state: 'conflict', conflicts });
      const store = create<AgentDispatchState>(
        () =>
          ({
            agentSessionId: 's1',
            agentMessages: [],
            activeSessionRunning: true,
            agentError: null,
            currentProject: { path: 'C:/fixture-project' },
            agentRunStates: {},
            chainRunBySession: {},
            chainRunAnchorByProject: {},
            setAgentRunState: vi.fn(),
            setPendingToolConfirm: vi.fn(),
            pushPendingDiff: vi.fn(),
            setPausedReview: vi.fn(),
            setPendingPatch: vi.fn(),
            fieldMetadata: {},
          }) as unknown as AgentDispatchState,
      );
      handleAgentStreamEvent(store, {
        type: 'error',
        data: { message },
        sessionId: 's1',
        projectPath: 'C:/fixture-project',
      } as AgentStreamWireEvent);
      expect(useAgyBridgeStore.getState().ask).toEqual({ protocol, state: 'conflict', conflicts });
      expect(store.getState().agentError).toBe('agent.bridgeConsentConflict');
      expect(store.getState().activeSessionRunning).toBe(false);
    },
  );

  it.each(protocols)('%s bridge badge uses only this provider consent', (protocol) => {
    const modelConfig: ModelConfig = {
      keys: [{ id: 'cli', protocol, cliExecutable: 'C:/fixture.exe', models: [] }],
    };
    const input = {
      modelConfig,
      activeModel: { keyId: 'cli', modelId: 'fixture-model' },
      taskDialogue: undefined,
      consentState: 'ok' as const,
    };
    expect(deriveBridgeLaneActive(input)).toBe(protocol === 'antigravity-cli');
    for (const state of ['ok', 'declined', 'revoked', 'conflict', 'missing-consent'] as const) {
      expect(
        deriveBridgeLaneActive({
          ...input,
          cliStatusByProtocol: { [protocol]: view(protocol, state) },
        }),
      ).toBe(state === 'ok');
    }
  });

  it('a late consent read cannot undo a newer revocation', async () => {
    const response = deferred<CliBridgeConsentView>();
    (window.closureDesktop.models.getCliBridgeConsent as any).mockReturnValue(response.promise);
    const reading = useAgyBridgeStore.getState().refreshCliStatus('codex-cli');
    useAgyBridgeStore.getState().setCliStatus(view('codex-cli', 'revoked'));
    response.resolve(view('codex-cli', 'ok'));
    await reading;
    expect(useAgyBridgeStore.getState().cliStatusByProtocol['codex-cli']?.state).toBe('revoked');
  });
});

describe('existing consent dialog for Codex and Claude', () => {
  it.each(['codex-cli', 'claude-code-cli'] as const)(
    '%s grants scoped access and asks the user to retry',
    async (protocol) => {
      useAgyBridgeStore.getState().openAsk({ protocol, state: 'missing-consent', conflicts: [] });
      render(<AgyBridgeConsentDialog />);
      await waitFor(() =>
        expect(window.closureDesktop.models.getCliBridgeConsent).toHaveBeenCalledWith(protocol),
      );
      expect(screen.getByRole('dialog').textContent).not.toContain('17MB');
      expect(screen.getByRole('dialog').textContent).toContain(
        t('settings.cliConsentIsolationHint'),
      );
      fireEvent.click(screen.getByRole('button', { name: t('settings.cliConsentGrant') }));
      await waitFor(() => expect(useAgyBridgeStore.getState().ask).toBeNull());
      expect(window.closureDesktop.models.setCliBridgeConsent).toHaveBeenCalledWith(
        protocol,
        'granted',
      );
      expect((window.closureDesktop as any).models.agyBridgeSetConsent).not.toHaveBeenCalled();
      expect(useAgyBridgeStore.getState().cliStatusByProtocol[protocol]?.state).toBe('ok');
      expect(useToastStore.getState().toasts.at(-1)?.message).toBe(t('settings.cliConsentRetry'));
    },
  );

  it.each(['codex-cli', 'claude-code-cli'] as const)(
    '%s declining persists text-only choice without granting another CLI',
    async (protocol) => {
      useAgyBridgeStore.getState().openAsk({ protocol, state: 'missing-consent', conflicts: [] });
      render(<AgyBridgeConsentDialog />);
      fireEvent.click(screen.getByRole('button', { name: t('settings.cliConsentTextOnly') }));
      await waitFor(() => expect(useAgyBridgeStore.getState().ask).toBeNull());
      expect(window.closureDesktop.models.setCliBridgeConsent).toHaveBeenCalledWith(
        protocol,
        'declined',
      );
      expect(useAgyBridgeStore.getState().cliStatusByProtocol).toEqual({
        [protocol]: view(protocol, 'declined'),
      });
    },
  );

  it('conflict without reported rules displays no invented rule and closing does not persist a choice', async () => {
    (window.closureDesktop.models.getCliBridgeConsent as any).mockResolvedValue(
      view('codex-cli', 'conflict'),
    );
    useAgyBridgeStore
      .getState()
      .openAsk({ protocol: 'codex-cli', state: 'conflict', conflicts: [] });
    render(<AgyBridgeConsentDialog />);
    await waitFor(() =>
      expect(window.closureDesktop.models.getCliBridgeConsent).toHaveBeenCalled(),
    );
    expect(screen.getByRole('dialog').textContent).not.toContain('mcp(*)');
    expect(screen.queryByRole('button', { name: t('settings.cliConsentGrant') })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: t('agyBridge.close') }).at(-1)!);
    expect(useAgyBridgeStore.getState().ask).toBeNull();
    expect(window.closureDesktop.models.setCliBridgeConsent).not.toHaveBeenCalled();
  });

  it('a late grant for a prior CLI cannot close a different CLI request', async () => {
    const result = deferred<CliBridgeConsentView>();
    (window.closureDesktop.models.setCliBridgeConsent as any).mockReturnValue(result.promise);
    useAgyBridgeStore
      .getState()
      .openAsk({ protocol: 'codex-cli', state: 'missing-consent', conflicts: [] });
    render(<AgyBridgeConsentDialog />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.cliConsentGrant') }));
    act(() =>
      useAgyBridgeStore
        .getState()
        .openAsk({ protocol: 'claude-code-cli', state: 'missing-consent', conflicts: [] }),
    );
    await act(async () => {
      result.resolve(view('codex-cli', 'ok'));
      await result.promise;
    });
    expect(useAgyBridgeStore.getState().ask?.protocol).toBe('claude-code-cli');
    expect(useAgyBridgeStore.getState().cliStatusByProtocol['codex-cli']?.state).toBe('ok');
  });
});

describe('CLI usage in the existing usage page', () => {
  it.each(['codex-cli', 'claude-code-cli'] as const)(
    '%s uses localized provider labels and keeps unreported tokens unknown',
    async (protocol) => {
      const totals = {
        calls: 1,
        failedCalls: 0,
        inputTokens: null,
        outputTokens: 12,
        thinkingTokens: null,
        cacheReadTokens: null,
        totalTokens: null,
      };
      const overview: UsageOverview = {
        today: totals,
        last7d: totals,
        total: totals,
        month: totals,
        retentionDays: 90,
        byTask: [],
        byModel: [{ ...totals, protocol, modelId: 'fixture-model', keyIds: ['fixture-key'] }],
        recent: [
          {
            id: 1,
            ts: 10,
            protocol,
            modelId: 'fixture-model',
            keyId: 'fixture-key',
            taskType: null,
            sessionKey: null,
            stream: true,
            success: true,
            errorKind: null,
            errorMessage: null,
            latencyMs: 10,
            firstDeltaMs: null,
            imageCount: null,
            inputTokens: null,
            outputTokens: 12,
            thinkingTokens: null,
            cacheReadTokens: null,
            totalTokens: null,
          },
        ],
      };
      (window.closureDesktop as any).models.usageOverview = vi.fn(async () => overview);
      render(<UsageSettingsPage t={t} />);
      const rows = await screen.findAllByRole('row');
      const modelRows = rows.filter((row) => row.textContent?.includes('fixture-model'));
      expect(modelRows).toHaveLength(2);
      const label = t(
        protocol === 'codex-cli' ? 'settings.protocolCodexCli' : 'settings.protocolClaudeCodeCli',
      );
      for (const row of modelRows) {
        expect(row.textContent).toContain(label);
        expect(row.textContent).toContain(t('usagePanel.tokensUnreported'));
        expect(within(row).queryByRole('cell', { name: '0' })).toBeNull();
      }
      expect(screen.queryByTestId('usage-budget-section')).toBeNull();
      expect(screen.getByText(t('settings.cliTosRiskNote'))).toBeInTheDocument();
    },
  );
});
