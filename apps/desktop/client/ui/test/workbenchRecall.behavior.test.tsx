/** UI6B: exact native reply, host-qualified projections and stale async isolation. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const port = vi.hoisted(() => ({
  read: vi.fn(),
  query: vi.fn(),
  cancel: vi.fn(),
  evidence: vi.fn(),
  stream: vi.fn(),
  fetch: vi.fn(),
  create: vi.fn(),
}));
vi.mock('../src/shared/api/agent', async (original) => ({
  ...(await original<typeof import('../src/shared/api/agent')>()),
  streamAgentMessage: port.stream,
  fetchAgentSession: port.fetch,
  createAgentSession: port.create,
  listAgentSessions: async () => [],
}));
vi.mock('../src/shared/api/workbench', async (original) => ({
  ...(await original<typeof import('../src/shared/api/workbench')>()),
  readWorkbench: async () => undefined,
  readWorkbenchTarget: async () => undefined,
  listWorkbenchMessages: async () => ({ messages: [] }),
  browseWorkbenchDrafts: async () => ({ drafts: [] }),
}));
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { WorkbenchRecallPanel } from '../src/features/agent-panel/WorkbenchRecallPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { translate } from '../src/shared/i18n/useI18n';
import {
  basis,
  projectPath,
  prepared,
  handle,
  readResult,
  queryResult,
  evidenceResult,
} from './workbenchRecallFixtures';
const initial = useAppStore.getState();
const chapter = { type: 'chapter' as const, id: 'chapter-attached', label: 'Existing attachment' };
const contexts = [
  { entryId: '71', label: 'First response' },
  { entryId: '72', label: 'Second response' },
];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function mountPane(mode: 'context' | 'query' = 'context') {
  return render(
    <WorkbenchRecallPanel
      projectPath={projectPath}
      sessionId={basis.sessionId}
      locale="en-US"
      contexts={contexts}
      initialEntryId="71"
      initialMode={mode}
      requestId={1}
      onContext={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}
function composer() {
  return document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
}
function queryNow(question = 'Who read the letter?') {
  fireEvent.change(screen.getByRole('textbox', { name: 'What would you like to find?' }), {
    target: { value: question },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
}
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState(initial, true);
  useAppStore.setState({
    currentProject: { projectId: 'project-ui', name: 'Recall', path: projectPath, type: 'novel' },
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: basis.sessionId,
    agentMessages: [
      {
        id: 'ui-first',
        nativeEntryId: '71',
        role: 'assistant',
        content: 'First committed answer',
        settledHistory: true,
        createdAt: 100,
      },
      {
        id: 'pi@do-not-parse',
        nativeEntryId: '72',
        role: 'assistant',
        content: 'Second committed answer',
        settledHistory: true,
        createdAt: 100,
      },
      {
        id: 'pi@999',
        role: 'assistant',
        content: 'A legacy message without native identity',
        settledHistory: true,
        createdAt: 100,
      },
    ],
    agentSessions: [],
    agentRunStates: {},
    agentError: null,
    agentViewReadonly: false,
    activeSessionRunning: false,
    sessionSwitching: false,
    pendingQuestionsBySession: {},
    pendingAttachments: [chapter],
    attachmentUploadStates: {},
    loadAgentSkills: vi.fn(async () => {}),
    loadAgentBgTasks: vi.fn(async () => {}),
    dcLoadActivities: vi.fn(async () => {}),
    loadSkillPackages: vi.fn(async () => {}),
    skillPackages: [],
    bgTasksByChildSession: {},
    agentExpanded: true,
  });
  port.read.mockImplementation(async (input) => readResult(input));
  port.query.mockImplementation(async (input) => queryResult(input));
  port.stream.mockReset();
  port.stream.mockResolvedValue({ status: 'completed' });
  port.cancel.mockResolvedValue({ cancelled: true });
  port.evidence.mockImplementation(async (input) => evidenceResult(input));
  port.fetch.mockImplementation(async (id: string) => ({ id, messages: [], status: 'idle' }));
  window.closureDesktop = {
    ...window.closureDesktop,
    agent: {
      ...(window.closureDesktop?.agent ?? {}),
      readWorkbenchRecall: port.read,
      queryWorkbenchRecall: port.query,
      cancelWorkbenchRecall: port.cancel,
      readWorkbenchRecallEvidence: port.evidence,
    },
  } as never;
});
afterEach(cleanup);

describe('approved recall evidence auxiliary pane', () => {
  it('review repair: opens a fresh query lead through current evidence without a historical locator', async () => {
    port.query.mockImplementation(async (input) => ({
      ...queryResult(input),
      rows: [{ ...prepared, state: 'lead', nativeToolEntryId: undefined }],
    }));
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await screen.findByText('Partial or degraded results');
    fireEvent.click(screen.getByRole('button', { name: /The letter/ }));
    await waitFor(() => expect(port.evidence).toHaveBeenCalledOnce());
    expect(port.evidence).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'current', handle }),
    );
  });
  it('review repair: removing a staged chip restores the next-input action', async () => {
    mountPane();
    fireEvent.click(await screen.findByRole('button', { name: /The letter/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to next input' }));
    await screen.findByText('Added to next input · not sent');
    const attachment = useAppStore
      .getState()
      .pendingAttachments.find((item) => item.type === 'selection');
    expect(attachment).toBeDefined();
    act(() => useAppStore.getState().removeAttachment(attachment!.id));
    expect(screen.getByRole('button', { name: 'Add to next input' })).toBeEnabled();
    expect(screen.queryByText('Added to next input · not sent')).not.toBeInTheDocument();
  });
  it('review repair: shows the available owned chapter-input scope', async () => {
    port.read.mockImplementation(async (input) => {
      const report = readResult(input);
      return {
        ...report,
        reports: report.reports.map((item) => ({
          ...item,
          association: 'owned-write-chapter-input',
        })),
      };
    });
    mountPane();
    await screen.findByText('Delivery awaiting confirmation');
    expect(screen.getByText('before chapter 20')).toBeInTheDocument();
    expect(screen.getByText('reader')).toBeInTheDocument();
  });
  it.each(['question', 'ordinal', 'time', 'subject', 'attrs'])(
    'review repair: editing %s discards results for the previous operands',
    async (field) => {
      mountPane('query');
      await screen.findByText('Delivery awaiting confirmation');
      queryNow();
      await screen.findByText('Partial or degraded results');
      if (field === 'question')
        fireEvent.change(screen.getByRole('textbox', { name: 'What would you like to find?' }), {
          target: { value: 'A different question' },
        });
      else if (field === 'ordinal' || field === 'time') {
        fireEvent.click(screen.getByText('Narrow this query'));
        fireEvent.change(
          screen.getByRole('spinbutton', {
            name: field === 'ordinal' ? 'Before chapter ordinal' : 'Story-time ceiling',
          }),
          { target: { value: '3' } },
        );
      } else {
        fireEvent.click(screen.getByText('World fields (optional)'));
        fireEvent.change(
          screen.getByRole('textbox', {
            name:
              field === 'subject'
                ? 'Exact subject identifier'
                : 'Exact fields, separated by commas',
          }),
          { target: { value: field === 'subject' ? 'another-person' : '/location' } },
        );
      }
      expect(screen.queryByText('A keyword lead requires checking.')).not.toBeInTheDocument();
      expect(screen.queryByText('Partial or degraded results')).not.toBeInTheDocument();
    },
  );
  it('review repair: waits for a cancelled host query to settle before its replacement', async () => {
    const pending = deferred<ReturnType<typeof queryResult>>();
    port.query.mockReturnValueOnce(pending.promise);
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await waitFor(() => expect(port.query).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Stop search' }));
    await screen.findByText('Search cancelled. No result was added.');
    queryNow('The replacement question');
    await act(async () => {
      await Promise.resolve();
    });
    expect(port.query).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(queryResult(port.query.mock.calls[0][0])));
    await waitFor(() => expect(port.query).toHaveBeenCalledTimes(2));
    expect(port.query.mock.calls[1][0].question).toBe('The replacement question');
    await screen.findByText('Partial or degraded results');
  });
  it('review repair: stopping a queued replacement prevents its dispatch', async () => {
    const pending = deferred<ReturnType<typeof queryResult>>();
    port.query.mockReturnValueOnce(pending.promise);
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await waitFor(() => expect(port.query).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Stop search' }));
    await screen.findByText('Search cancelled. No result was added.');
    queryNow('Do not dispatch this replacement');
    fireEvent.click(screen.getByRole('button', { name: 'Stop search' }));
    await screen.findByText('Search cancelled. No result was added.');
    await act(async () => pending.resolve(queryResult(port.query.mock.calls[0][0])));
    expect(port.query).toHaveBeenCalledOnce();
    expect(screen.queryByText('A keyword lead requires checking.')).not.toBeInTheDocument();
  });
  it('review repair: waits across a same-session context change before querying its new basis', async () => {
    const pending = deferred<ReturnType<typeof queryResult>>();
    port.query.mockReturnValueOnce(pending.promise);
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await waitFor(() => expect(port.query).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByRole('combobox', { name: 'Context for this query' }), {
      target: { value: '72' },
    });
    await waitFor(() => expect(port.read).toHaveBeenCalledWith({ ...basis, entryId: '72' }));
    queryNow('Use the second response');
    await act(async () => {
      await Promise.resolve();
    });
    expect(port.query).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(queryResult(port.query.mock.calls[0][0])));
    await waitFor(() => expect(port.query).toHaveBeenCalledTimes(2));
    expect(port.query.mock.calls[1][0]).toMatchObject({
      basis: { ...basis, entryId: '72' },
      question: 'Use the second response',
    });
    await screen.findByText('Partial or degraded results');
  });

  it('binds A to the clicked native reply, keeps unconfirmed delivery honest and preserves the main composer', async () => {
    render(<AgentPanel />);
    const input = composer();
    fireEvent.change(input, { target: { value: 'Unsent work' } });
    const buttons = screen.getAllByRole('button', { name: 'This response’s evidence' });
    expect(buttons).toHaveLength(2);
    buttons[1].focus();
    fireEvent.click(buttons[1]);
    await screen.findByText('Delivery awaiting confirmation');
    expect(port.read).toHaveBeenCalledWith({ ...basis, entryId: '72' });
    expect(screen.queryByText('Sent to model · 0')).not.toBeInTheDocument();
    expect(screen.getByText('Prepared · delivery unconfirmed')).toBeInTheDocument();
    expect(composer()).toBe(input);
    expect(input).toHaveValue('Unsent work');
    fireEvent.click(
      within(screen.getByRole('complementary', { name: 'This response’s evidence' })).getByRole(
        'button',
        { name: 'Close' },
      ),
    );
    await waitFor(() => expect(buttons[1]).toHaveFocus());
    expect(useAppStore.getState().pendingAttachments).toEqual([chapter]);
    expect(port.stream).not.toHaveBeenCalled();
  });
  it('opens B without guessing a latest context, preserves question when selecting another exact response', async () => {
    render(<AgentPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Search related' }));
    expect(screen.getByText('Choose a response context')).toBeInTheDocument();
    expect(port.read).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: 'Context for this query' }), {
      target: { value: '71' },
    });
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await screen.findByText('Partial or degraded results');
    expect(screen.getByText('Unknown — no latest-time assumption')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Counterevidence has not been evaluated. These results do not establish a fact.',
      ),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Context for this query' }), {
      target: { value: '72' },
    });
    expect(screen.getByRole('textbox', { name: 'What would you like to find?' })).toHaveValue(
      'Who read the letter?',
    );
    expect(screen.queryByText('A keyword lead requires checking.')).not.toBeInTheDocument();
    expect(port.query.mock.calls[0][0].basis.entryId).toBe('71');
  });
  it('keeps historical and current excerpts separate, stages an unsent verified locator, and changes no old delivery count', async () => {
    mountPane();
    fireEvent.click(await screen.findByRole('button', { name: /The letter/ }));
    await screen.findByText('The retained historical wording.');
    fireEvent.click(screen.getByRole('button', { name: 'Check current version' }));
    await screen.findByText('The host-qualified current wording.');
    expect(screen.getByText('The retained historical wording.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add to next input' }));
    await screen.findByText('Added to next input · not sent');
    const staged = useAppStore.getState().pendingAttachments[1];
    expect(staged).toMatchObject({ type: 'selection', recallEvidence: { basis, handle } });
    expect(useAppStore.getState().pendingAttachments[0]).toEqual(chapter);
    expect(screen.getByText('Delivery awaiting confirmation')).toBeInTheDocument();
    expect(port.stream).not.toHaveBeenCalled();
  });
  it('retains history but refuses a stale current reference without dropping existing attachments', async () => {
    port.evidence.mockImplementation(async (input) =>
      input.mode === 'historical'
        ? evidenceResult(input)
        : { status: 'refused', reason: 'source-revision-changed' },
    );
    mountPane();
    fireEvent.click(await screen.findByRole('button', { name: /The letter/ }));
    await screen.findByText('The retained historical wording.');
    fireEvent.click(screen.getByRole('button', { name: 'Add to next input' }));
    await screen.findByText(
      'This reference could not be added. Your unsent message and attachments are retained.',
    );
    expect(screen.getByText('The retained historical wording.')).toBeInTheDocument();
    expect(useAppStore.getState().pendingAttachments).toEqual([chapter]);
  });
  it('cancels an in-flight request on Stop and ignores its later result', async () => {
    const pending = deferred<ReturnType<typeof queryResult>>();
    port.query.mockReturnValue(pending.promise);
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await waitFor(() => expect(port.query).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Stop search' }));
    await screen.findByText('Search cancelled. No result was added.');
    await act(async () => pending.resolve(queryResult(port.query.mock.calls[0][0])));
    expect(screen.queryByText('A keyword lead requires checking.')).not.toBeInTheDocument();
    expect(port.cancel).toHaveBeenCalledWith({
      basis,
      requestId: port.query.mock.calls[0][0].requestId,
    });
  });
  it('retains query text and narrowing on failure, then retries the same question and limits', async () => {
    port.query.mockRejectedValueOnce(new Error('offline'));
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    fireEvent.click(screen.getByText('Narrow this query'));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Before chapter ordinal' }), {
      target: { value: '10' },
    });
    queryNow();
    await screen.findByText('Search failed. Your question and limits are retained.');
    expect(screen.getByRole('spinbutton', { name: 'Before chapter ordinal' })).toHaveValue(10);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Partial or degraded results');
    expect(port.query.mock.calls[1][0]).toMatchObject({
      basis,
      question: 'Who read the letter?',
      narrow: { beforeOrdinal: 10 },
    });
    expect(port.query.mock.calls[1][0].requestId).not.toBe(port.query.mock.calls[0][0].requestId);
  });
  it.each([false, true])(
    'retains the same composer through navigation, blank history=%s',
    async (blank) => {
      if (blank) useAppStore.setState({ agentMessages: [] });
      render(<AgentPanel />);
      const input = composer();
      fireEvent.change(input, { target: { value: 'Keep this draft' } });
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Web research' }));
      for (const label of ['Drafts', 'Methods', 'Deep Creative', 'Chat']) {
        fireEvent.click(screen.getByRole('tab', { name: label }));
        expect(composer(), label).toBe(input);
        expect(input).toHaveValue('Keep this draft');
      }
    },
  );
  it.each(['context', 'history', 'project', 'new'] as const)(
    'cancels and discards a late query after %s change',
    async (change) => {
      const pending = deferred<ReturnType<typeof queryResult>>();
      port.query.mockReturnValue(pending.promise);
      render(<AgentPanel />);
      fireEvent.click(screen.getAllByRole('button', { name: 'This response’s evidence' })[0]);
      await screen.findByText('Delivery awaiting confirmation');
      fireEvent.click(
        within(screen.getByRole('complementary', { name: 'This response’s evidence' })).getByRole(
          'button',
          { name: 'Search related' },
        ),
      );
      queryNow('Keep this question');
      await waitFor(() => expect(port.query).toHaveBeenCalledOnce());
      if (change === 'context')
        fireEvent.change(screen.getByRole('combobox', { name: 'Context for this query' }), {
          target: { value: '72' },
        });
      if (change === 'history') fireEvent.click(screen.getByRole('button', { name: 'History' }));
      if (change === 'new')
        fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
      if (change === 'project')
        act(() =>
          useAppStore.setState({
            currentProject: { projectId: 'other', name: 'Other', path: 'I:/other', type: 'novel' },
          }),
        );
      await waitFor(() =>
        expect(port.cancel).toHaveBeenCalledWith({
          basis,
          requestId: port.query.mock.calls[0][0].requestId,
        }),
      );
      await act(async () => pending.resolve(queryResult(port.query.mock.calls[0][0])));
      expect(screen.queryByText('A keyword lead requires checking.')).not.toBeInTheDocument();
      expect(port.stream).not.toHaveBeenCalled();
      if (change === 'context')
        expect(screen.getByRole('textbox', { name: 'What would you like to find?' })).toHaveValue(
          'Keep this question',
        );
    },
  );

  it('discards a late detail and cannot stage it after changing the chosen context', async () => {
    const pending = deferred<ReturnType<typeof evidenceResult>>();
    port.evidence.mockReturnValue(pending.promise);
    mountPane();
    fireEvent.click(await screen.findByRole('button', { name: /The letter/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to next input' }));
    // Switch to query/context selector before the qualified expansion returns.
    fireEvent.click(screen.getByRole('button', { name: 'Search related' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Context for this query' }), {
      target: { value: '72' },
    });
    await act(async () => pending.resolve(evidenceResult({ basis, mode: 'current' })));
    expect(useAppStore.getState().pendingAttachments).toEqual([chapter]);
    expect(screen.queryByText('Added to next input · not sent')).not.toBeInTheDocument();
  });

  it.each(['empty', 'ambiguous'] as const)(
    'shows honest %s results, distinct from an error or a proven fact',
    async (status) => {
      port.query.mockImplementation(async (input) => ({
        ...queryResult(input),
        status,
        rows: [],
        text: '',
      }));
      mountPane('query');
      await screen.findByText('Delivery awaiting confirmation');
      queryNow();
      await screen.findByText(
        status === 'empty' ? 'No qualified matches' : 'The subject needs clarification',
      );
      expect(
        screen.getByText('No result does not establish that an event never happened.'),
      ).toBeInTheDocument();
      expect(
        screen.queryByText('Search failed. Your question and limits are retained.'),
      ).not.toBeInTheDocument();
    },
  );

  it('does not claim successful cancellation when the host cannot confirm it', async () => {
    port.query.mockReturnValue(new Promise(() => {}));
    port.cancel.mockResolvedValue({ cancelled: false });
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    fireEvent.click(screen.getByRole('button', { name: 'Stop search' }));
    await screen.findByText('The result was discarded. Cancellation is not yet confirmed.');
    expect(screen.queryByText('Search cancelled. No result was added.')).not.toBeInTheDocument();
  });

  it('shows an honest unavailable state in a fresh conversation and creates nothing by viewing it', () => {
    useAppStore.setState({ agentMessages: [], agentSessionId: null });
    render(<AgentPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Search related' }));
    expect(screen.getByText('Choose a response context')).toBeInTheDocument();
    expect(port.read).not.toHaveBeenCalled();
    expect(port.create).not.toHaveBeenCalled();
    expect(port.stream).not.toHaveBeenCalled();
  });

  it('requests exact manual world fields and preserves ordered supported, removed and unknown evidence', async () => {
    const witness = {
      episodeId: 'chapter-4',
      generation: 7,
      sourceRef: {
        work: { namespace: 'project', workId: 'work-ui', registryId: '12345' },
        domain: 'world-generation',
        sourceId: 'chapter-4',
        clock: 'source-generation',
        revision: '7',
      },
      basis: { sourceRefs: [] },
    };
    const claim = {
      patch: {
        id: 'patch-a',
        sliceId: 'slice-4',
        subjectId: 'person-1',
        path: '/location',
        op: 'replace',
        value: 'station',
        axis: 'physical',
        source: 'derived',
        storyTime: 8,
      },
      generationWitness: witness,
      outcome: 'applied',
      relation: 'initial',
      issues: [],
      semanticVerification: 'unverified',
    };
    port.query.mockImplementation(async (input) => ({
      ...queryResult(input),
      worldFieldEvidence: {
        version: 1,
        semanticVerification: 'unverified',
        counterevidenceStatus: 'not-evaluated',
        truncated: true,
        fields: [
          {
            field: '/location',
            status: 'supported',
            reasons: ['qualified-producer'],
            claims: [
              claim,
              {
                ...claim,
                patch: { ...claim.patch, id: 'patch-b', value: 'harbor' },
                relation: 'same-time-candidate',
              },
            ],
          },
          {
            field: '/weapon',
            status: 'absent',
            reasons: ['explicit-remove'],
            claims: [
              {
                ...claim,
                patch: {
                  ...claim.patch,
                  id: 'patch-c',
                  path: '/weapon',
                  op: 'remove',
                  value: undefined,
                },
                outcome: 'removed',
              },
            ],
          },
          {
            field: '/knowledge',
            status: 'unknown',
            reasons: ['no-qualified-generation'],
            claims: [],
          },
        ],
      },
    }));
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    fireEvent.click(screen.getByRole('button', { name: 'World fields (optional)' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Exact subject identifier' }), {
      target: { value: 'person-1' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Exact fields, separated by commas' }), {
      target: { value: '/location, /weapon, /knowledge' },
    });
    queryNow();
    await screen.findByText('/location · Supported by derived claims');
    expect(port.query.mock.calls[0][0].world).toEqual({
      subjectId: 'person-1',
      attrs: ['/location', '/weapon', '/knowledge'],
    });
    expect(screen.getByText('/weapon · Explicitly removed')).toBeInTheDocument();
    expect(screen.getByText('/knowledge · Unknown')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: '/location · Supported by derived claims' }),
    );
    expect(screen.getByText('Competing candidate at the same time')).toBeInTheDocument();
    expect(
      screen.getByText('Some field evidence was omitted to fit the query budget.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/station/)).toBeInTheDocument();
    expect(screen.getByText(/harbor/)).toBeInTheDocument();
  });

  it('keeps absent structured field evidence unknown and exposes host omission gaps', async () => {
    port.query.mockImplementation(async (input) => ({
      ...queryResult(input),
      gaps: ['world-field-evidence-wire-budget-omission'],
    }));
    mountPane('query');
    await screen.findByText('Delivery awaiting confirmation');
    queryNow();
    await screen.findByText(
      'Structured field evidence unavailable or not requested; field status remains unknown.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Gaps and query notes' }));
    expect(screen.getByText('world-field-evidence-wire-budget-omission')).toBeInTheDocument();
    expect(screen.queryByText(/Explicitly removed/)).not.toBeInTheDocument();
  });

  it('localizes every recall label in both product languages without fallback gaps', () => {
    const locales = import.meta.glob<string>('../src/shared/i18n/*/workbench.yaml', {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as unknown as Record<string, string>;
    const keys = (value: unknown, prefix = 'workbench.recall'): string[] =>
      typeof value === 'string'
        ? [prefix]
        : Object.entries(value as Record<string, unknown>).flatMap(([name, child]) =>
            keys(child, `${prefix}.${name}`),
          );
    const keySets: string[][] = [];
    for (const locale of ['en-US', 'zh-CN']) {
      const document = loadYamlDocument(
        locales[`../src/shared/i18n/${locale}/workbench.yaml`] as string,
      ) as { workbench: { recall: Record<string, unknown> } };
      const names = keys(document.workbench.recall).sort();
      keySets.push(names);
      for (const name of names) {
        expect(translate(locale, name)).not.toBe(name);
        expect(translate(locale, name).trim()).not.toBe('');
      }
    }
    expect(keySets[0]).toEqual(keySets[1]);
  });
});
