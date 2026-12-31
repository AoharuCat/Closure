import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { ResearchPicker } from '../src/features/agent-panel/ResearchPicker';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentSkillInfo } from '../src/shared/api/agent';
import * as agentApi from '../src/shared/api/agent';

const originalActions = {
  sendAgentMessage: useAppStore.getState().sendAgentMessage,
  loadAgentSkills: useAppStore.getState().loadAgentSkills,
  loadAgentBgTasks: useAppStore.getState().loadAgentBgTasks,
  dcLoadActivities: useAppStore.getState().dcLoadActivities,
};
const showToast = useToastStore.getState().showToast;
function skill(name: string, source: AgentSkillInfo['source'] = 'bundled'): AgentSkillInfo {
  return { name, source, location: `/skills/${name}`, format: 'directory', capabilities: [] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const project = { projectId: 'p1', name: 'Research', path: 'I:/research', type: 'novel' as const };

describe('SearchBoost research picker', () => {
  let send: ReturnType<typeof vi.fn>;
  let load: ReturnType<typeof vi.fn>;
  let close: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    send = vi.fn().mockResolvedValue(true);
    load = vi.fn().mockResolvedValue(undefined);
    close = vi.fn();
    useAppStore.setState({ currentProject: project });
    useAppStore.setState({
      resolvedLocale: 'en-US',
      agentSessionId: 's1',
      activeSessionRunning: false,
      agentViewReadonly: false,
      sessionSwitching: false,
      forkingSessionId: null,
      agentRunStates: {},
      agentError: null,
      agentMessages: [],
      agentSkills: [
        skill('search-boost-fast', 'project'),
        skill('search-boost-complex', 'external'),
        skill('other'),
      ],
      agentSkillError: null,
      agentSkillsLoading: false,
      attachmentUploadStates: {},
      sendAgentMessage: send,
      loadAgentSkills: load,
      loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
      dcLoadActivities: vi.fn().mockResolvedValue(undefined),
    });
    useToastStore.setState({ showToast: vi.fn() });
  });
  afterEach(() => {
    cleanup();
    useAppStore.setState(originalActions);
    useToastStore.setState({ showToast });
    vi.restoreAllMocks();
  });
  async function question(value = '  What evidence disagrees?  ') {
    const input = screen.getByRole('textbox', { name: 'Research question' });
    await userEvent.type(input, value);
    return input;
  }
  async function ready() {
    const loading = translate(useAppStore.getState().resolvedLocale, 'searchBoostResearch.loading');
    await waitFor(() => expect(screen.queryByText(loading)).not.toBeInTheDocument());
  }

  it('uses actual catalog modes/source badges and sends a trimmed Fast question through the normal message action', async () => {
    render(<ResearchPicker onClose={close} />);
    await ready();
    expect(screen.getByRole('button', { name: 'Fast' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Complex' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByText('Project skill')).toBeVisible();
    expect(screen.getByText('External skill')).toBeVisible();
    expect(screen.queryByText('other')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Research modes' })).toBeVisible();
    await question();
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '@skill search-boost-fast\nWhat evidence disagrees?',
    );
    expect(close).toHaveBeenCalledOnce();
  });
  it('requires an explicit Complex choice when Fast is unavailable', async () => {
    useAppStore.setState({ agentSkills: [skill('search-boost-complex')] });
    render(<ResearchPicker onClose={close} />);
    await ready();
    await question('A question');
    expect(
      screen.getByText('The selected mode is unavailable. Choose an available mode to continue.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Complex' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    expect(send).toHaveBeenCalledExactlyOnceWith('@skill search-boost-complex\nA question');
    expect(screen.getByText(/May make more model and network calls/)).toBeVisible();
  });
  it('does not silently upgrade when the selected Fast mode disappears from the current catalog', async () => {
    render(<ResearchPicker onClose={close} />);
    await ready();
    await question();
    act(() => useAppStore.setState({ agentSkills: [skill('search-boost-complex')] }));
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Complex' }));
    expect(screen.getByRole('button', { name: 'Start research' })).toBeEnabled();
  });
  it('shows true missing-catalog state without inventing an available mode', async () => {
    useAppStore.setState({ agentSkills: [skill('unrelated')] });
    render(<ResearchPicker onClose={close} />);
    await ready();
    expect(screen.getByText('No research modes available.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Start research' })).not.toBeInTheDocument();
  });
  it('keeps stale catalog starts disabled until refresh resolves, then rejects an empty question', async () => {
    const pending = deferred<void>();
    load.mockReturnValue(pending.promise);
    render(<ResearchPicker onClose={close} />);
    await question('   ');
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    await act(async () => pending.resolve());
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
  });
  it('handles arbitrary loader rejection and a successful retry without an unhandled promise', async () => {
    load.mockRejectedValueOnce(new Error('Catalog unavailable')).mockResolvedValue(undefined);
    render(<ResearchPicker onClose={close} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalog unavailable');
    expect(screen.queryByText('No research modes available.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
    expect(screen.getByRole('button', { name: 'Fast' })).toBeVisible();
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('does not enable stale skills when its superseded real load settles before a newer request', async () => {
    const first = deferred<AgentSkillInfo[]>();
    const second = deferred<AgentSkillInfo[]>();
    vi.spyOn(agentApi, 'listAgentSkills')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    useAppStore.setState({ loadAgentSkills: originalActions.loadAgentSkills });
    render(<ResearchPicker onClose={close} />);
    await question('Do not use stale catalog');
    let later!: Promise<void>;
    act(() => {
      later = useAppStore.getState().loadAgentSkills();
    });
    await act(async () => first.resolve([skill('search-boost-fast')]));
    expect(useAppStore.getState().agentSkillsLoading).toBe(true);
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    await act(async () => {
      second.resolve([skill('search-boost-complex')]);
      await later;
    });
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);
    expect(screen.queryByRole('button', { name: 'Fast' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['rejected', 'stored'] as const)(
    'treats an empty %s error as a failure with retry',
    async (route) => {
      if (route === 'rejected') load.mockRejectedValueOnce(new Error());
      else useAppStore.setState({ agentSkillError: '' });
      render(<ResearchPicker onClose={close} />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load research modes.');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Start research' })).not.toBeInTheDocument();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(['uploading', 'parsing'] as const)(
    'protects the hidden conversation attachment while %s',
    async (state) => {
      const uploads = { file: { state, label: 'Evidence.pdf', path: 'I:/Evidence.pdf' } };
      useAppStore.setState({ attachmentUploadStates: uploads });
      render(<ResearchPicker onClose={close} />);
      await ready();
      await question('Keep the attachment');
      expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
      expect(screen.getByText(/Attachments are still uploading or being parsed/)).toBeVisible();
      expect(useAppStore.getState().attachmentUploadStates).toEqual(uploads);
      expect(send).not.toHaveBeenCalled();
      act(() => useAppStore.setState({ attachmentUploadStates: {} }));
      expect(screen.getByRole('button', { name: 'Start research' })).toBeEnabled();
    },
  );
  it.each(['false', 'throw'] as const)(
    'retains question and mode when send returns %s',
    async (result) => {
      if (result === 'false') send.mockResolvedValue(false);
      else send.mockRejectedValue(new Error('Busy'));
      render(<ResearchPicker onClose={close} />);
      await ready();
      const input = await question('Keep this question');
      await userEvent.click(screen.getByRole('button', { name: 'Complex' }));
      await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
      await waitFor(() => expect(useToastStore.getState().showToast).toHaveBeenCalled());
      expect(input).toHaveValue('Keep this question');
      expect(screen.getByRole('button', { name: 'Complex' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(close).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Start research' })).toBeEnabled();
    },
  );
  it('synchronously suppresses duplicate clicks and disables draft changes while sending', async () => {
    const pending = deferred<boolean>();
    send.mockReturnValue(pending.promise);
    render(<ResearchPicker onClose={close} />);
    await ready();
    const input = await question('One request');
    const start = screen.getByRole('button', { name: 'Start research' });
    fireEvent.click(start);
    fireEvent.click(start);
    expect(send).toHaveBeenCalledTimes(1);
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Complex' })).toBeDisabled();
    await act(async () => pending.resolve(true));
    expect(close).toHaveBeenCalledOnce();
  });
  it.each([
    { activeSessionRunning: true },
    { agentViewReadonly: true },
    { sessionSwitching: true },
    { forkingSessionId: 'forking' },
    { agentRunStates: { another: { phase: 'running' as const, projectPath: project.path } } },
  ])('disables starting while normal conversation policy is busy: %j', async (state) => {
    useAppStore.setState(state);
    render(<ResearchPicker onClose={close} />);
    await ready();
    await question();
    expect(screen.getByRole('button', { name: 'Start research' })).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
  });
  it('shows project absence separately', async () => {
    useAppStore.setState({ currentProject: null });
    render(<ResearchPicker onClose={close} />);
    expect(screen.getByText('Open a project to start research.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Start research' })).not.toBeInTheDocument();
  });
  it('accepts the real first-send state sequence null session -> running -> newly created session -> true', async () => {
    const pending = deferred<boolean>();
    useAppStore.setState({ agentSessionId: null });
    send.mockImplementation(() => {
      useAppStore.setState({ activeSessionRunning: true });
      return pending.promise;
    });
    render(<ResearchPicker onClose={close} />);
    await ready();
    const input = await question('First research');
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    act(() => useAppStore.setState({ agentSessionId: 'created-by-send' }));
    expect(input).toHaveValue('First research');
    await act(async () => pending.resolve(true));
    expect(close).toHaveBeenCalledOnce();
  });
  it('ignores an old accepted send after a real session switch away and back', async () => {
    const pending = deferred<boolean>();
    send.mockReturnValue(pending.promise);
    render(<ResearchPicker onClose={close} />);
    await ready();
    const input = await question('Old context');
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    act(() => {
      useAppStore.setState({ sessionSwitching: true });
      useAppStore.setState({ agentSessionId: 's2', sessionSwitching: false });
      useAppStore.setState({ agentSessionId: 's1' });
    });
    expect(input).toHaveValue('');
    await act(async () => pending.resolve(true));
    expect(close).not.toHaveBeenCalled();
  });
  it('keeps the draft on a failed session switch while invalidating its earlier send callback', async () => {
    const pending = deferred<boolean>();
    send.mockReturnValue(pending.promise);
    render(<ResearchPicker onClose={close} />);
    await ready();
    const input = await question('Keep after failed navigation');
    await userEvent.click(screen.getByRole('button', { name: 'Complex' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    act(() => {
      useAppStore.setState({ sessionSwitching: true });
      useAppStore.setState({ sessionSwitching: false });
    });
    expect(input).toHaveValue('Keep after failed navigation');
    expect(screen.getByRole('button', { name: 'Complex' })).toHaveAttribute('aria-pressed', 'true');
    await act(async () => pending.resolve(true));
    expect(close).not.toHaveBeenCalled();
  });
  it('does not let an unmounted old send close the replacement project picker', async () => {
    const pending = deferred<boolean>();
    send.mockReturnValue(pending.promise);
    const mounted = render(<ResearchPicker key="old" onClose={close} />);
    await ready();
    await question('Old question');
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    act(() => {
      useAppStore.setState({ currentProject: { ...project, path: 'I:/other' } });
      useAppStore.setState({
        agentSkills: [
          skill('search-boost-fast', 'project'),
          skill('search-boost-complex', 'external'),
        ],
      });
    });
    mounted.rerender(<ResearchPicker key="other" onClose={close} />);
    await ready();
    expect(screen.getByRole('textbox', { name: 'Research question' })).toHaveValue('');
    await act(async () => pending.resolve(true));
    expect(close).not.toHaveBeenCalled();
  });
  it('uses the live send action and live catalog at the last submission boundary', async () => {
    render(<ResearchPicker onClose={close} />);
    await ready();
    await question('Current action');
    const latest = vi.fn().mockResolvedValue(true);
    act(() => useAppStore.setState({ sendAgentMessage: latest }));
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    expect(latest).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });
  it('opens through the actual AgentPanel more menu while keeping the chat mounted and existing workbench tabs', async () => {
    render(<AgentPanel />);
    const chat = document.querySelector('.agent-panel-main');
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Web research' }));
    expect(await screen.findByRole('textbox', { name: 'Research question' })).toBeVisible();
    await ready();
    expect(chat).toBe(document.querySelector('.agent-panel-main'));
    expect(chat).not.toBeVisible();
    expect(screen.getByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    await question('Panel question');
    await userEvent.click(screen.getByRole('button', { name: 'Start research' }));
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: 'Research question' })).not.toBeInTheDocument(),
    );
    expect(chat).toBeVisible();
    expect(send).toHaveBeenCalledExactlyOnceWith('@skill search-boost-fast\nPanel question');
  });
  it.each(['zh-CN', 'en-US'] as const)(
    'renders translated accessible controls and all research copy in %s',
    async (locale) => {
      useAppStore.setState({ resolvedLocale: locale });
      render(<ResearchPicker onClose={close} />);
      await ready();
      for (const key of [
        'title',
        'hint',
        'modes',
        'fast',
        'fastHint',
        'complex',
        'complexHint',
        'question',
        'start',
        'sendFailed',
        'noProject',
        'loading',
        'loadFailed',
        'retry',
        'empty',
        'emptyHint',
        'selectMode',
        'attachmentsPending',
      ]) {
        const fullKey = `searchBoostResearch.${key}`;
        expect(translate(locale, fullKey)).not.toBe(fullKey);
        expect(translate(locale, fullKey).trim()).not.toBe('');
      }
      expect(
        screen.getByRole('textbox', { name: translate(locale, 'searchBoostResearch.question') }),
      ).toBeVisible();
      expect(
        screen.getByRole('button', { name: translate(locale, 'searchBoostResearch.start') }),
      ).toBeVisible();
    },
  );
});
