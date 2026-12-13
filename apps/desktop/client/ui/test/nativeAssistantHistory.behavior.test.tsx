// A reload must preserve exact native failure metadata beside partial prose; empty success is not an inferred error.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  (globalThis as unknown as { window: { closureDesktop: object } }).window.closureDesktop = {};
});
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import type { AgentMessage } from '../src/shared/api/agent';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const projectPath = 'fixture-project';
const assistant = (extra: Partial<AgentMessage> = {}): AgentMessage => ({
  id: 'pi@11',
  nativeEntryId: '11',
  role: 'assistant',
  content: '',
  createdAt: 1,
  settledHistory: true,
  ...extra,
});
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const bridge = window.closureDesktop as unknown as Record<string, Record<string, unknown>>;
  bridge.agent = { ...(bridge.agent ?? {}), getAgentSession: vi.fn(async () => null) };
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { projectId: 'p1', path: projectPath, name: 'Fixture', type: 'novel' },
    resolvedLocale: 'en-US',
    agentRunStates: {},
    agentSessionId: null,
    streamTextEffect: 'none',
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('native assistant failure after session reload', () => {
  it.each(['en-US', 'zh-CN'])(
    'renders managed Codex recovery in %s without rewriting the native failure',
    (locale) => {
      useAppStore.setState({ resolvedLocale: locale });
      const raw = 'codex-managed-auth-encryption-unavailable';
      const message = assistant({ nativeOutcome: { status: 'failed', errorMessage: raw } });
      render(<AgentMessageItem message={message} />);
      expect(
        screen.getByText(translate(locale, 'settings.cliManagedSecureStorageUnavailable')),
      ).toBeVisible();
      expect(screen.queryByText(raw)).toBeNull();
      expect(message.nativeOutcome).toEqual({ status: 'failed', errorMessage: raw });
    },
  );

  it('restores exact native identity and failure through normal session fetch and switch', async () => {
    const message = assistant({
      nativeOutcome: { status: 'failed', errorMessage: 'HTTP401 fixture' },
    });
    const get = vi.fn(async () => ({
      id: 'session-1',
      status: 'idle',
      messages: [{ id: 'u1', role: 'user', content: 'fixture request', createdAt: 1 }, message],
    }));
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{ getAgentSession: get },
    }),
      window.closureDesktop;
    await useAppStore.getState().switchAgentSession('session-1', { autoResume: true });
    expect(get).toHaveBeenCalledWith('session-1', projectPath);
    const restored = useAppStore.getState().agentMessages;
    expect(restored[0].content).toBe('fixture request');
    expect(restored[1]).toMatchObject({
      nativeEntryId: '11',
      content: '',
      nativeOutcome: message.nativeOutcome,
    });
    render(<AgentMessageItem message={restored[1]} />);
    expect(screen.getByText('Response failed')).toBeDefined();
    expect(screen.getByText('HTTP401 fixture')).toBeDefined();
  });

  it('retains partial body and reasoning beside the failure, as text rather than executable markup', () => {
    render(
      <AgentMessageItem
        message={assistant({
          content: 'partial body',
          reasoning: 'partial reasoning',
          nativeOutcome: { status: 'failed', errorMessage: '<script>fixture</script>' },
        })}
      />,
    );
    expect(screen.getByText('partial body')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('partial reasoning')).toBeDefined();
    expect(screen.getByText('<script>fixture</script>')).toBeDefined();
    expect(document.querySelector('script')).toBeNull();
  });

  it('does not label an empty successful reply as failed', () => {
    render(<AgentMessageItem message={assistant()} />);
    expect(screen.queryByText('Response failed')).toBeNull();
    expect(screen.queryByText('Response status unavailable')).toBeNull();
  });

  it.each(['en-US', 'zh-CN'] as const)(
    'shows honest unavailable and interrupted states in %s',
    (locale) => {
      useAppStore.setState({ resolvedLocale: locale });
      const titles =
        locale === 'zh-CN'
          ? ['暂时无法核实这条回复的状态', '回复已中断']
          : ['Response status unavailable', 'Response interrupted'];
      render(
        <>
          <AgentMessageItem
            message={assistant({
              nativeOutcome: { status: 'unavailable', reason: 'entry-missing' },
            })}
          />
          <AgentMessageItem
            message={assistant({
              id: 'pi@12',
              nativeEntryId: '12',
              nativeOutcome: { status: 'aborted' },
            })}
          />
        </>,
      );
      for (const title of titles) expect(screen.getByText(title)).toBeDefined();
      expect(screen.queryByText('HTTP401 fixture')).toBeNull();
    },
  );
});
