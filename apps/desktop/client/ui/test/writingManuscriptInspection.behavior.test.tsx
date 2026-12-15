/** Regression: a clicked native result must never become the latest run, a file write, or a remounted composer. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const preload = vi.hoisted(() => {
  const bridge = {
    acceptChapterCandidate: vi.fn(),
    agent: {
      getAgentSession: vi.fn(),
      readAgentNativeHistory: vi.fn(),
      streamAgentMessage: vi.fn(),
      abortAgentRun: vi.fn(),
      createAgentSession: vi.fn(),
    },
    fs: { readFile: vi.fn(), writeFile: vi.fn() },
    chapter: {
      resumeChapterChain: vi.fn(),
      runChapterChain: vi.fn(),
      compileRevisionIntent: vi.fn(),
    },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return bridge;
});
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { WritingPage } from '../src/features/writing/WritingPage';
import {
  manuscriptCardTarget,
  openManuscriptInspection,
  readManuscriptInspection,
  returnFromManuscriptInspection,
} from '../src/features/writing/manuscriptInspection';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { ManuscriptInspectionTarget } from '../src/shared/store/writingPageSlice';

const project = { projectId: '00001', path: '/inspection-a', name: 'A', type: 'novel' as const };
const chapter = {
  id: 'chapter-1',
  title: 'First chapter',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'section-1', sortOrder: 0, contentFile: 'chapters/chapter-1.md' }],
};
const target: ManuscriptInspectionTarget = {
  kind: 'native-result',
  projectId: '00001',
  projectPath: project.path,
  sessionId: 'session-1',
  runId: 'run-A',
  chapterId: chapter.id,
  entryId: '12',
  callId: 'call-A',
};
const sourceRef = {
  work: { namespace: 'project', registryId: project.projectId, workId: 'work-a' },
  domain: 'chapter-file',
  sourceId: chapter.id,
  clock: 'chapter-file-sha',
  revision: 'f'.repeat(64),
  locator: { kind: 'chapter-file', key: 'chapters/chapter-1.md' },
};
function metadata(run = 'run-A', chapterId = chapter.id, body = 'Candidate A only') {
  return {
    type: 'workbench-chapter-draft',
    chainRunId: run,
    summary: { runId: run, status: 'completed' },
    candidate: { chapterId, runId: run, candidate: { content: body } },
  };
}
function entry(details: unknown = metadata(), id = '12', call = 'call-A') {
  return {
    entryId: id,
    raw: {
      id: Number(id),
      conversationId: 71,
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolName: 'write_chapter',
          toolCallId: call,
          content: [{ type: 'text', text: 'Actual tool output' }],
          details,
        },
      ],
    },
  };
}
function history(entries = [entry()]) {
  return { status: 'ok', sessionId: 'session-1', conversationId: '71', entries };
}
function session(extra: Record<string, unknown> = {}) {
  return {
    id: 'session-1',
    projectPath: project.path,
    sessionRole: 'primary',
    messages: [],
    ...extra,
  };
}
function paused(extra: Record<string, unknown> = {}) {
  return {
    projectPath: project.path,
    sessionId: 'session-1',
    runId: 'run-A',
    chapterId: chapter.id,
    revision: 3,
    snapshotHash: 'a'.repeat(64),
    at: 11,
    summary: { runId: 'run-A', pausedStage: 'draft', draftContent: 'Paused A only' },
    ...extra,
  };
}
function message(
  run = 'run-A',
  nativeEntryId = '12',
  call = 'call-A',
  body = 'Candidate A only',
): AgentMessage {
  return {
    id: `business-${nativeEntryId}`,
    nativeEntryId,
    role: 'tool',
    content: '',
    createdAt: 1,
    toolResults: [
      {
        toolName: 'write_chapter',
        toolCallId: call,
        output: 'Retained result',
        metadata: metadata(run, chapter.id, body),
      },
    ],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function RetainedWorkbench({ messages }: { messages: AgentMessage[] }) {
  const page = useAppStore((state) => state.activePage);
  return (
    <>
      <section hidden={page === 'writing'} inert={page === 'writing' || undefined}>
        <AgentMessages messages={messages} loading={false} error={null} />
        <AgentInput />
      </section>
      {page === 'writing' && <WritingPage />}
    </>
  );
}
function openFooter(container: HTMLElement) {
  const group = container.querySelector<HTMLElement>(
    '.agent-trace-summary-header, .agent-tool-run-header',
  );
  if (group) fireEvent.click(group);
  fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
}
beforeEach(() => {
  useAppStore.getState().clearManuscriptInspection();
  vi.clearAllMocks();
  Object.defineProperty(window, 'closureDesktop', {
    value: preload,
    configurable: true,
    writable: true,
  });
  preload.agent.getAgentSession.mockResolvedValue(session());
  preload.agent.readAgentNativeHistory.mockResolvedValue(history());
  preload.fs.readFile.mockResolvedValue(null);
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'zh-CN',
    novelChapters: [chapter],
    openFiles: [],
    activePage: 'overview',
    mainView: 'page',
    agentPanelOpen: true,
    agentExpanded: false,
    agentSessionId: 'session-1',
    agentViewReadonly: false,
    sessionSwitching: false,
    activeSessionRunning: false,
    agentMessages: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    draftPreset: null,
    writingChapterId: null,
    manuscriptInspection: null,
    savedManuscriptReturn: null,
    pendingQuestionsBySession: {},
    pendingPassageResolveBySession: {},
    chainRunBySession: {},
    chainTimelineBySession: {},
    chainRunAnchorByProject: {},
    sourceUpdatesMode: 'closed',
  });
});
afterEach(() => {
  cleanup();
  for (const spy of [
    preload.fs.writeFile,
    preload.agent.streamAgentMessage,
    preload.agent.abortAgentRun,
    preload.chapter.resumeChapterChain,
    preload.acceptChapterCandidate,
    preload.chapter.runChapterChain,
    preload.agent.createAgentSession,
    preload.chapter.compileRevisionIntent,
  ])
    expect(spy).not.toHaveBeenCalled();
});

describe('real card, facade, readonly writing page and mounted origin', () => {
  it('stays in chat, reads the exact committed entry, preserves dirty text/input/selection/focus on return', async () => {
    const original = message();
    useAppStore.setState({ agentMessages: [original] });
    useAppStore
      .getState()
      .openFile(`${project.path}/chapters/chapter-1.md`, 'chapter-1.md', 'Saved baseline');
    useAppStore
      .getState()
      .updateFileContent(`${project.path}/chapters/chapter-1.md`, 'Dirty author text');
    const dirty = useAppStore.getState().openFiles;
    const { container } = render(<RetainedWorkbench messages={[original]} />);
    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    fireEvent.change(input, { target: { value: 'Unsent author input' } });
    input.focus();
    input.setSelectionRange(2, 8);
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(preload.agent.readAgentNativeHistory).not.toHaveBeenCalled();
    openFooter(container);
    await screen.findByText('Candidate A only');
    expect(preload.agent.getAgentSession).toHaveBeenCalledWith('session-1', project.path);
    expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledWith('session-1', { limit: 100 });
    expect(container.querySelector('[data-manuscript-inspection] .ProseMirror')).toHaveAttribute(
      'contenteditable',
      'false',
    );
    expect(useAppStore.getState().openFiles).toBe(dirty);
    expect(preload.fs.readFile).not.toHaveBeenCalled();
    expect(useAppStore.getState().hasDirtyFiles()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '返回原对话' }));
    await waitFor(() => expect(input).toHaveFocus());
    expect(container.querySelector('.agent-input-textarea')).toBe(input);
    expect(input).toHaveValue('Unsent author input');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 8]);
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(useAppStore.getState().openFiles).toBe(dirty);
  });
  it('keeps run A pinned when run B arrives in the same session', async () => {
    const a = message();
    useAppStore.setState({ agentMessages: [a] });
    const view = render(<RetainedWorkbench messages={[a]} />);
    openFooter(view.container);
    await screen.findByText('Candidate A only');
    const b = message('run-B', '13', 'call-B', 'Candidate B only');
    act(() => useAppStore.setState({ agentMessages: [a, b] }));
    view.rerender(<RetainedWorkbench messages={[a, b]} />);
    expect(useAppStore.getState().manuscriptInspection?.target.runId).toBe('run-A');
    expect(screen.queryByText('Candidate B only')).toBeNull();
  });
  it('reports changed origin without selecting another conversation or replacing input', async () => {
    const a = message();
    useAppStore.setState({ agentMessages: [a] });
    const view = render(<RetainedWorkbench messages={[a]} />);
    openFooter(view.container);
    await screen.findByText('Candidate A only');
    act(() => useAppStore.setState({ agentSessionId: 'session-2' }));
    act(() => useAppStore.setState({ agentSessionId: 'session-1' }));
    fireEvent.click(screen.getByRole('button', { name: '返回原对话' }));
    await screen.findByText(translate('zh-CN', 'workbench.manuscript.failure.origin-unavailable'));
    expect(useAppStore.getState().agentSessionId).toBe('session-1');
    expect(useAppStore.getState().activePage).toBe('writing');
  });
  it('uses the exact current paused projection with genuine revision/hash and no file route', async () => {
    preload.agent.getAgentSession.mockResolvedValue(session({ currentChapterReview: paused() }));
    const result = {
      toolName: 'write_chapter',
      metadata: { summary: { status: 'paused', runId: 'run-A' } },
    };
    const t = manuscriptCardTarget(
      result,
      { sessionId: 'session-1', entryId: '12', callId: 'call-A' },
      project,
    )!;
    expect(await openManuscriptInspection(t)).toMatchObject({
      status: 'available',
      content: 'Paused A only',
    });
    expect(useAppStore.getState().manuscriptInspection?.target).toMatchObject({
      chapterId: chapter.id,
      revision: 3,
      snapshotHash: 'a'.repeat(64),
      at: 11,
    });
    expect(preload.agent.readAgentNativeHistory).not.toHaveBeenCalled();
    expect(useAppStore.getState().openFiles).toEqual([]);
  });
  it('shows an honest unavailable running-result state without reading or creating a page', () => {
    render(
      <AgentToolCard
        result={{
          toolName: 'write_chapter',
          metadata: { summary: { runId: 'run-A', status: 'running' } },
        }}
        manuscriptContext={{ sessionId: 'session-1', entryId: '12', callId: 'call-A' }}
      />,
    );
    expect(screen.queryByRole('button', { name: '查看稿件' })).toBeNull();
    expect(screen.getByText(translate('zh-CN', 'workbench.manuscript.unavailable'))).toBeVisible();
    expect(preload.agent.getAgentSession).not.toHaveBeenCalled();
    expect(useAppStore.getState().activePage).toBe('overview');
  });
  it.each(['entry', 'call'])(
    'offers no guessed inspection when the native %s anchor is missing',
    (kind) => {
      const original = message();
      if (kind === 'entry') Reflect.deleteProperty(original, 'nativeEntryId');
      else Reflect.deleteProperty(original.toolResults![0]!, 'toolCallId');
      useAppStore.setState({ agentMessages: [original] });
      const view = render(<RetainedWorkbench messages={[original]} />);
      const group = view.container.querySelector<HTMLElement>('.agent-tool-run-header');
      if (group) fireEvent.click(group);
      expect(screen.queryByRole('button', { name: '查看稿件' })).toBeNull();
      expect(preload.agent.getAgentSession).not.toHaveBeenCalled();
    },
  );
  it('retains the displayed text when an exact reread unexpectedly changes its immutable result', async () => {
    const a = message();
    useAppStore.setState({ agentMessages: [a] });
    const view = render(<RetainedWorkbench messages={[a]} />);
    openFooter(view.container);
    await screen.findByText('Candidate A only');
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
      history([entry(metadata('run-A', chapter.id, 'Changed bytes'))]),
    );
    fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
    await screen.findByText(translate('zh-CN', 'workbench.manuscript.failure.identity'));
    expect(screen.getByText('Candidate A only')).toBeVisible();
    expect(screen.queryByText('Changed bytes')).toBeNull();
  });
  it('has complete Chinese and English inspection labels', () => {
    const keys = [
      'openSaved',
      'readonly',
      'back',
      'reread',
      'reading',
      'retained',
      'paused',
      'boundary',
      'provenance',
      'session',
      'chapter',
      'entry',
      'call',
      'operation',
      'revision',
      'snapshot',
      'unavailable',
      ...[
        'unavailable',
        'no-text',
        'paused-unavailable',
        'no-current-projection',
        'identity',
        'malformed',
        'history-window',
        'history-unavailable',
        'read-failed',
        'superseded',
        'origin-unavailable',
      ].map((key) => `failure.${key}`),
    ];
    for (const locale of ['zh-CN', 'en-US'])
      for (const suffix of keys) {
        const key = `workbench.manuscript.${suffix}`;
        expect(translate(locale, key)).not.toBe(key);
      }
  });
});

describe('strict paused projection and bounded native entry parsing', () => {
  it.each([
    ['foreign project', { projectPath: '/foreign' }],
    ['foreign session', { sessionId: 'foreign' }],
    [
      'other run',
      { runId: 'run-B', summary: { runId: 'run-B', pausedStage: 'draft', draftContent: 'B' } },
    ],
    [
      'contradictory summary',
      { summary: { runId: 'other', pausedStage: 'draft', draftContent: 'B' } },
    ],
    ['unknown field', { invented: true }],
    ['invalid revision', { revision: 0 }],
    ['invalid hash', { snapshotHash: 'short' }],
  ])('refuses %s in unknown paused payload', async (_name, over) => {
    preload.agent.getAgentSession.mockResolvedValue(
      session({ currentChapterReview: paused(over) }),
    );
    const read = await readManuscriptInspection({ ...target, kind: 'paused' }, () => true);
    expect(read.status).toBe('unavailable');
    expect(useAppStore.getState().openFiles).toEqual([]);
  });
  it.each([
    [
      'no-text',
      session({
        currentChapterReview: paused({ summary: { runId: 'run-A', pausedStage: 'brief' } }),
      }),
    ],
    [
      'paused-unavailable',
      session({
        currentChapterReviewUnavailable: {
          projectPath: project.path,
          sessionId: 'session-1',
          runId: 'run-A',
        },
      }),
    ],
    ['no-current-projection', session()],
  ])('keeps %s distinct', async (reason, value) => {
    preload.agent.getAgentSession.mockResolvedValue(value);
    expect(await readManuscriptInspection({ ...target, kind: 'paused' }, () => true)).toEqual({
      status: 'unavailable',
      reason,
    });
  });
  it('rejects an exact checkpoint revision/hash mismatch', async () => {
    preload.agent.getAgentSession.mockResolvedValue(session({ currentChapterReview: paused() }));
    expect(
      await readManuscriptInspection(
        { ...target, kind: 'paused', revision: 2, snapshotHash: 'b'.repeat(64) },
        () => true,
      ),
    ).toEqual({ status: 'unavailable', reason: 'identity' });
  });
  it.each([
    ['run', { ...metadata(), chainRunId: 'other' }],
    ['chapter', { ...metadata(), chapterId: 'other' }],
    ['scope', { ...metadata(), projectPath: '/foreign' }],
    ['project identity', { ...metadata(), projectId: '00002' }],
    [
      'bad content',
      {
        ...metadata(),
        candidate: { chapterId: chapter.id, runId: 'run-A', candidate: { content: 12 } },
      },
    ],
  ])('rejects contradictory or malformed native %s', async (_name, details) => {
    preload.agent.readAgentNativeHistory.mockResolvedValue(history([entry(details)]));
    expect((await readManuscriptInspection(target, () => true)).status).toBe('unavailable');
  });
  it.each(['entry', 'conversation', 'call', 'tool', 'kind', 'plaintext'] as const)(
    'rejects wrong native %s',
    async (kind) => {
      const selected = entry();
      if (kind === 'entry') selected.raw.id = 99;
      if (kind === 'conversation') selected.raw.conversationId = 99;
      if (kind === 'call') selected.raw.model[0]!.toolCallId = 'other';
      if (kind === 'tool') selected.raw.model[0]!.toolName = 'write_file';
      if (kind === 'kind') selected.raw.kind = 'pi.assistant';
      if (kind === 'plaintext') Reflect.deleteProperty(selected.raw.model[0]!, 'details');
      preload.agent.readAgentNativeHistory.mockResolvedValue(history([selected]));
      expect((await readManuscriptInspection(target, () => true)).status).toBe('unavailable');
    },
  );
  it.each([
    { id: 'foreign' },
    { sessionRole: 'child' },
    { sessionRole: 'fork' },
    { parentId: 'parent' },
    { projectPath: '/foreign' },
  ])('refuses foreign/inherited session %j', async (over) => {
    preload.agent.getAgentSession.mockResolvedValue(session(over));
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'identity',
    });
    expect(preload.agent.readAgentNativeHistory).not.toHaveBeenCalled();
  });
  it('retains a native error result containing a genuine draft, without inferring saved or complete', async () => {
    const selected = entry({ ...metadata(), summary: { runId: 'run-A', status: 'aborted' } });
    Object.assign(selected.raw.model[0]!, { isError: true });
    preload.agent.readAgentNativeHistory.mockResolvedValue(history([selected]));
    expect(await readManuscriptInspection(target, () => true)).toMatchObject({
      status: 'available',
      content: 'Candidate A only',
      target,
    });
  });
  it('reads preceding pages and stops at an explicit history window', async () => {
    preload.agent.readAgentNativeHistory.mockImplementation(async (_sid, options) => ({
      ...history([]),
      nextCursor: `${options.cursor ?? 'start'}x`,
    }));
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'history-window',
    });
    expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(5);
  });
  it('finds the selected record on a preceding page without replacing its identity', async () => {
    preload.agent.readAgentNativeHistory
      .mockResolvedValueOnce({ ...history([]), nextCursor: 'preceding-page' })
      .mockResolvedValueOnce(history());
    expect(await readManuscriptInspection(target, () => true)).toMatchObject({
      status: 'available',
      target,
      content: 'Candidate A only',
    });
    expect(preload.agent.readAgentNativeHistory).toHaveBeenLastCalledWith('session-1', {
      limit: 100,
      cursor: 'preceding-page',
    });
  });
  it('rejects duplicate entries and a repeated opaque cursor', async () => {
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(history([entry(), entry()]));
    expect((await readManuscriptInspection(target, () => true)).status).toBe('unavailable');
    preload.agent.readAgentNativeHistory.mockResolvedValue({
      ...history([]),
      nextCursor: 'same-cursor',
    });
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'malformed',
    });
  });
  it('retains supplied operation and exact snapshot identity, and rejects a changed native digest', async () => {
    const details = {
      ...metadata(),
      originalRequestId: 'original-A',
      revision: 4,
      snapshotHash: 'c'.repeat(64),
      nativeLeafDisposition: {
        evidence: {
          operation: {
            projectPath: project.path,
            sessionId: 'session-1',
            originalRequestId: 'original-A',
          },
        },
      },
    };
    const picked = manuscriptCardTarget(
      { toolName: 'write_chapter', metadata: details },
      { sessionId: 'session-1', entryId: '12', callId: 'call-A' },
      project,
    )!;
    expect(picked).toMatchObject({
      originalRequestId: 'original-A',
      revision: 4,
      snapshotHash: 'c'.repeat(64),
    });
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(history([entry(details)]));
    expect((await readManuscriptInspection(picked, () => true)).status).toBe('available');
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
      history([entry({ ...details, snapshotHash: 'd'.repeat(64) })]),
    );
    expect(await readManuscriptInspection(picked, () => true)).toEqual({
      status: 'unavailable',
      reason: 'identity',
    });
  });
  it('keeps empty history, native history error, bridge absence and thrown read failure truthful', async () => {
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(history([]));
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'unavailable',
    });
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce({
      status: 'error',
      error: 'actual witness failure',
    });
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'history-unavailable',
    });
    preload.agent.readAgentNativeHistory.mockRejectedValueOnce(new Error('actual failure'));
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'read-failed',
    });
    Reflect.deleteProperty(preload.agent, 'readAgentNativeHistory');
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'history-unavailable',
    });
    ((preload as any).agent = {
      ...((preload as any).agent ?? {}),
      ...{ readAgentNativeHistory: vi.fn().mockResolvedValue(history()) },
    }),
      preload;
  });
  it('pins and presents genuine native snapshot and operation facts absent from the card', async () => {
    const original = message();
    useAppStore.setState({ agentMessages: [original] });
    const details = {
      ...metadata(),
      revision: 7,
      snapshotHash: 'e'.repeat(64),
      originalRequestId: 'native-only-operation',
      sourceObservations: [sourceRef],
      nativeLeafDisposition: {
        evidence: {
          operation: {
            projectPath: project.path,
            sessionId: 'session-1',
            originalRequestId: 'native-only-operation',
          },
        },
      },
    };
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(history([entry(details)]));
    const view = render(<RetainedWorkbench messages={[original]} />);
    openFooter(view.container);
    await screen.findByText('Candidate A only');
    expect(useAppStore.getState().manuscriptInspection?.target).toMatchObject({
      revision: 7,
      snapshotHash: 'e'.repeat(64),
      originalRequestId: 'native-only-operation',
      sourceObservations: [sourceRef],
    });
    fireEvent.click(screen.getByText(translate('zh-CN', 'workbench.manuscript.provenance')));
    expect(screen.getByText('native-only-operation')).toBeVisible();
    expect(screen.getByText('e'.repeat(64))).toBeVisible();
  });
  it.each([{ revision: 7 }, { snapshotHash: 'e'.repeat(64) }])(
    'refuses incomplete native snapshot identity %j',
    async (fields) => {
      preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
        history([entry({ ...metadata(), ...fields })]),
      );
      expect(await readManuscriptInspection(target, () => true)).toEqual({
        status: 'unavailable',
        reason: 'malformed',
      });
    },
  );
  it('refuses a native source observation from a different project registry', async () => {
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
      history([
        entry({
          ...metadata(),
          sourceObservations: [{ ...sourceRef, work: { ...sourceRef.work, registryId: '00002' } }],
        }),
      ]),
    );
    expect(await readManuscriptInspection(target, () => true)).toEqual({
      status: 'unavailable',
      reason: 'identity',
    });
  });
});

describe('request and project epoch races', () => {
  it('lets a later chapter click supersede a pending read', async () => {
    const pending = deferred<unknown>();
    preload.agent.readAgentNativeHistory.mockReturnValueOnce(pending.promise);
    const first = openManuscriptInspection(target);
    await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(1));
    const secondTarget = {
      ...target,
      runId: 'run-B',
      chapterId: 'chapter-2',
      entryId: '13',
      callId: 'call-B',
    };
    preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
      history([entry(metadata('run-B', 'chapter-2', 'B only'), '13', 'call-B')]),
    );
    expect((await openManuscriptInspection(secondTarget)).status).toBe('available');
    pending.resolve(history());
    expect(await first).toEqual({ status: 'unavailable', reason: 'superseded' });
    expect(useAppStore.getState().manuscriptInspection?.target.runId).toBe('run-B');
  });
  it('rejects project A→B→A even when the original path returns', async () => {
    const pending = deferred<unknown>();
    preload.agent.getAgentSession.mockReturnValueOnce(pending.promise);
    const first = openManuscriptInspection(target);
    const epoch = useAppStore.getState().manuscriptInspectionEpoch;
    useAppStore.setState({
      currentProject: { ...project, projectId: '00002', path: '/inspection-b' },
    });
    useAppStore.setState({ currentProject: project });
    useAppStore.setState({ agentSessionId: 'session-1', agentViewReadonly: false });
    expect(useAppStore.getState().manuscriptInspectionEpoch).toBeGreaterThan(epoch);
    pending.resolve(session());
    expect(await first).toEqual({ status: 'unavailable', reason: 'superseded' });
    expect(useAppStore.getState().manuscriptInspection).toBeNull();
    expect(preload.agent.readAgentNativeHistory).not.toHaveBeenCalled();
  });
  it('rejects a conversation switch away and back during the native history await', async () => {
    const pending = deferred<unknown>();
    preload.agent.readAgentNativeHistory.mockReturnValueOnce(pending.promise);
    const first = openManuscriptInspection(target);
    await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(1));
    useAppStore.setState({ agentSessionId: 'session-2' });
    useAppStore.setState({ agentSessionId: 'session-1' });
    pending.resolve(history());
    expect(await first).toEqual({ status: 'unavailable', reason: 'superseded' });
    expect(useAppStore.getState().activePage).toBe('overview');
  });
});

/** Review repairs: user navigation and live component ownership outrank an old asynchronous read. */
describe('review navigation, card ownership and selection regressions', () => {
  beforeEach(() => {
    useAppStore.setState({ activeFilePath: null });
    preload.agent.getAgentSession.mockReset().mockResolvedValue(session());
    preload.agent.readAgentNativeHistory.mockReset().mockResolvedValue(history());
  });
  it.each(['page', 'page-aba', 'view', 'view-aba', 'file', 'file-aba'])(
    'retires a retained read after %s navigation',
    async (action) => {
      const pending = deferred<unknown>();
      preload.agent.readAgentNativeHistory.mockReturnValueOnce(pending.promise);
      const read = openManuscriptInspection(target);
      await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(1));
      act(() => {
        if (action.startsWith('page')) {
          useAppStore.getState().setActivePage('outline');
          if (action.endsWith('aba')) useAppStore.getState().setActivePage('overview');
        }
        if (action.startsWith('view')) {
          useAppStore.getState().setMainView('files');
          if (action.endsWith('aba')) useAppStore.getState().setMainView('page');
        }
        if (action.startsWith('file')) {
          useAppStore.setState({ activeFilePath: '/other.md' });
          if (action.endsWith('aba')) useAppStore.setState({ activeFilePath: null });
        }
      });
      const navigation = {
        page: useAppStore.getState().activePage,
        view: useAppStore.getState().mainView,
        file: useAppStore.getState().activeFilePath,
      };
      pending.resolve(history());
      expect(await read).toEqual({ status: 'unavailable', reason: 'superseded' });
      expect(useAppStore.getState().manuscriptInspection).toBeNull();
      expect({
        page: useAppStore.getState().activePage,
        view: useAppStore.getState().mainView,
        file: useAppStore.getState().activeFilePath,
      }).toEqual(navigation);
    },
  );
  it.each(['unmount', 'replacement', 'context'])(
    'retires a pending card read on %s before navigation',
    async (action) => {
      const pending = deferred<unknown>();
      preload.agent.readAgentNativeHistory.mockReturnValueOnce(pending.promise);
      const result = { toolName: 'write_chapter', metadata: metadata() };
      const context = { sessionId: 'session-1', entryId: '12', callId: 'call-A' };
      const view = render(<AgentToolCard result={result} manuscriptContext={context} />);
      fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
      await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(1));
      if (action === 'unmount') view.unmount();
      else
        view.rerender(
          <AgentToolCard
            result={action === 'replacement' ? { ...result } : result}
            manuscriptContext={action === 'context' ? { ...context, entryId: '13' } : context}
          />,
        );
      await act(async () => {
        pending.resolve(history());
      });
      expect(useAppStore.getState().activePage).toBe('overview');
      expect(useAppStore.getState().manuscriptInspection).toBeNull();
    },
  );
  it('drops card-only operation and sources from the actual paused manuscript provenance', async () => {
    preload.agent.getAgentSession.mockResolvedValue(session({ currentChapterReview: paused() }));
    const result = {
      toolName: 'write_chapter',
      metadata: {
        summary: { runId: 'run-A', status: 'paused' },
        originalRequestId: 'card-only-operation',
        sourceObservations: [sourceRef],
      },
    };
    render(
      <>
        <AgentToolCard
          result={result}
          manuscriptContext={{ sessionId: 'session-1', entryId: '12', callId: 'call-A' }}
        />
        <WritingPage />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
    await screen.findByText('Paused A only');
    expect(useAppStore.getState().manuscriptInspection?.target).not.toHaveProperty(
      'originalRequestId',
    );
    expect(useAppStore.getState().manuscriptInspection?.target).not.toHaveProperty(
      'sourceObservations',
    );
    fireEvent.click(screen.getByText(translate('zh-CN', 'workbench.manuscript.provenance')));
    expect(screen.queryByText('card-only-operation')).toBeNull();
    expect(screen.getByText('a'.repeat(64))).toBeVisible();
  });
  it.each(['loading', 'failure'])(
    'keeps late A reread %s state off the newly selected B page',
    async (phase) => {
      await openManuscriptInspection(target);
      render(<WritingPage />);
      await screen.findByText('Candidate A only');
      const pending = deferred<unknown>();
      preload.agent.readAgentNativeHistory.mockReturnValueOnce(pending.promise);
      fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
      await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(2));
      preload.agent.readAgentNativeHistory.mockResolvedValueOnce(
        history([entry(metadata('run-B', chapter.id, 'Selected B'), '13', 'call-B')]),
      );
      await act(async () => {
        await openManuscriptInspection({
          ...target,
          runId: 'run-B',
          entryId: '13',
          callId: 'call-B',
        });
      });
      await screen.findByText('Selected B');
      if (phase === 'loading')
        expect(screen.getByRole('button', { name: '重新读取' })).toBeEnabled();
      await act(async () => {
        pending.resolve({ status: 'error' });
      });
      expect(screen.getByText('Selected B')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(
        screen.queryByText(translate('zh-CN', 'workbench.manuscript.failure.origin-unavailable')),
      ).toBeNull();
    },
  );
  it.each(['context', 'result', 'project'])(
    'keys card failure by %s while retaining actual read ownership',
    async (change) => {
      const result = { toolName: 'write_chapter', metadata: metadata() };
      const context = { sessionId: 'session-1', entryId: '12', callId: 'call-A' };
      preload.agent.readAgentNativeHistory.mockResolvedValueOnce(history([]));
      const view = render(<AgentToolCard result={result} manuscriptContext={context} />);
      fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
      await screen.findByText(translate('zh-CN', 'workbench.manuscript.failure.unavailable'));
      if (change === 'project')
        act(() => {
          useAppStore.setState({
            currentProject: { ...project, projectId: '00002', path: '/inspection-b' },
          });
        });
      else
        view.rerender(
          <AgentToolCard
            result={change === 'result' ? { ...result } : result}
            manuscriptContext={change === 'context' ? { ...context, entryId: '13' } : context}
          />,
        );
      expect(
        screen.queryByText(translate('zh-CN', 'workbench.manuscript.failure.unavailable')),
      ).toBeNull();
      expect(screen.getByRole('button', { name: '查看稿件' })).toBeEnabled();
    },
  );
  it('an old card finally cannot clear a newer target read busy state', async () => {
    const a = deferred<unknown>(),
      b = deferred<unknown>();
    preload.agent.readAgentNativeHistory
      .mockReturnValueOnce(a.promise)
      .mockReturnValueOnce(b.promise);
    const result = { toolName: 'write_chapter', metadata: metadata() };
    const context = { sessionId: 'session-1', entryId: '12', callId: 'call-A' };
    const view = render(<AgentToolCard result={result} manuscriptContext={context} />);
    fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
    await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(1));
    view.rerender(
      <AgentToolCard result={result} manuscriptContext={{ ...context, entryId: '13' }} />,
    );
    expect(screen.getByRole('button', { name: '查看稿件' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '查看稿件' }));
    await waitFor(() => expect(preload.agent.readAgentNativeHistory).toHaveBeenCalledTimes(2));
    await act(async () => {
      a.resolve(history());
    });
    expect(
      screen.getByRole('button', { name: translate('zh-CN', 'workbench.manuscript.reading') }),
    ).toBeDisabled();
    await act(async () => {
      b.resolve(history([entry(metadata(), '13')]));
    });
    expect(useAppStore.getState().manuscriptInspection?.target).toMatchObject({ entryId: '13' });
  });
  it('returns false and leaves the current selection untouched after supersession', async () => {
    await openManuscriptInspection(target);
    const selection = useAppStore.getState().manuscriptInspection!;
    useAppStore.getState().requestManuscriptInspection();
    expect(returnFromManuscriptInspection(selection)).toBe(false);
    expect(useAppStore.getState().manuscriptInspection).toBe(selection);
    expect(useAppStore.getState().activePage).toBe('writing');
  });
  it.each(['page-aba', 'view-aba', 'file-aba', 'session-aba', 'request', 'focus'])(
    'retires deferred return focus after %s',
    async (action) => {
      const original = message();
      useAppStore.setState({ agentMessages: [original] });
      const view = render(<RetainedWorkbench messages={[original]} />);
      openFooter(view.container);
      await screen.findByText('Candidate A only');
      const input = view.container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
      const back = screen.getByRole('button', { name: '返回原对话' });
      back.focus();
      const frames: FrameRequestCallback[] = [];
      const originalRequest = window.requestAnimationFrame,
        originalCancel = window.cancelAnimationFrame;
      const cancel = vi.fn();
      window.requestAnimationFrame = (callback) => {
        frames.push(callback);
        return frames.length;
      };
      window.cancelAnimationFrame = cancel;
      try {
        fireEvent.click(back);
        expect(useAppStore.getState().activePage).toBe('overview');
        act(() => {
          if (action === 'page-aba') {
            useAppStore.getState().setActivePage('writing');
            useAppStore.getState().setActivePage('overview');
          }
          if (action === 'view-aba') {
            useAppStore.getState().setMainView('files');
            useAppStore.getState().setMainView('page');
          }
          if (action === 'file-aba') {
            useAppStore.setState({ activeFilePath: '/other.md' });
            useAppStore.setState({ activeFilePath: null });
          }
          if (action === 'session-aba') {
            useAppStore.setState({ agentSessionId: 'session-2' });
            useAppStore.setState({ agentSessionId: 'session-1' });
          }
          if (action === 'request') useAppStore.getState().requestManuscriptInspection();
          if (action === 'focus') {
            const other = document.createElement('button');
            other.textContent = 'Other action';
            view.container.append(other);
            other.focus();
          }
        });
        act(() => {
          for (const frame of frames) frame(0);
        });
        expect(input).not.toHaveFocus();
        expect(cancel).toHaveBeenCalled();
      } finally {
        window.requestAnimationFrame = originalRequest;
        window.cancelAnimationFrame = originalCancel;
      }
    },
  );
});
