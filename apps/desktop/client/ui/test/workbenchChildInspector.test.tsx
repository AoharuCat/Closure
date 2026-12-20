/**
 * Workbench layout 01 regression: inspecting child records must use a detached,
 * read-only read with exact parent/project ownership. Late reads and preceding
 * native-history pages must not replace another selection or the main chat.
 * All history calls use the preload seam; no real IPC, FS or LLM is involved.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, AgentSessionMeta } from '../src/shared/api/agent';
import type { AgentBgTaskView } from '../src/shared/store/agentEvents';

const bridge = vi.hoisted(() => {
  const mocks = {
    agent: {
      listAgentSessions:
        vi.fn<(path: string, options?: { includeAllRoles?: boolean }) => Promise<unknown>>(),
      getAgentSession: vi.fn<(id: string, path?: string) => Promise<unknown>>(),
      readAgentNativeHistory:
        vi.fn<(id: string, options: { limit: number; cursor?: string }) => Promise<unknown>>(),
    },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: mocks,
    configurable: true,
    writable: true,
  });
  return mocks;
});

import { useAppStore } from '../src/shared/store/appStore';
import { ChildInspector } from '../src/features/agent-panel/ChildInspector';

const PROJECT = '/workbench-inspector-fixture';
const OTHER_PROJECT = '/other-inspector-fixture';
const PARENT = 'leader-1';
const unavailable = 'This subagent record is unavailable. Refresh to try again.';
const initialStore = useAppStore.getState();
const switchSession = vi.fn(async (_id: string) => {});

function message(id: string, content: string, extra: Partial<AgentMessage> = {}): AgentMessage {
  return { id, role: 'assistant', content, createdAt: 1, ...extra };
}

function liveMessage(
  id: string,
  childSessionId: string,
  content: string,
  parentSessionId = PARENT,
): AgentMessage {
  return message(id, `[subagent:researcher] ${content}`, {
    childSource: { childSessionId, parentSessionId, role: 'researcher', depth: 1 },
  });
}

function meta(id: string, title: string, extra: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id,
    title,
    projectPath: PROJECT,
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
    sessionRole: 'child',
    parentId: PARENT,
    agentName: 'researcher',
    ...extra,
  };
}

function snapshot(id: string, content = `${id} transcript`, extra: Record<string, unknown> = {}) {
  return {
    id,
    status: 'completed',
    sessionRole: 'child',
    parentId: PARENT,
    messages: [message(`${id}-message`, content)],
    ...extra,
  };
}

function task(id: string, digest: string, extra: Partial<AgentBgTaskView> = {}): AgentBgTaskView {
  return {
    childSessionId: id,
    taskId: `task-${id}`,
    parentSessionId: PARENT,
    projectPath: PROJECT,
    role: 'researcher',
    status: 'completed',
    notify: 'silent',
    digest,
    startedAt: 1,
    updatedAt: 3,
    ...extra,
  };
}

function nativeEntry(entryId: string, text: string) {
  return { entryId, raw: { model: [{ role: 'assistant', content: [{ type: 'text', text }] }] } };
}

function nativePage(
  id: string,
  entries: ReturnType<typeof nativeEntry>[],
  nextCursor?: string,
  conversationId = `native-${id}`,
) {
  return {
    status: 'ok',
    sessionId: id,
    conversationId,
    entries,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function inspector(
  selectedId: string | null = null,
  projectPath = PROJECT,
  parentSessionId = PARENT,
  onSelect = vi.fn(),
  onClose = vi.fn(),
) {
  return (
    <ChildInspector
      projectPath={projectPath}
      parentSessionId={parentSessionId}
      selectedId={selectedId}
      onSelect={onSelect}
      onClose={onClose}
    />
  );
}

function mainState() {
  const state = useAppStore.getState();
  return {
    sessionId: state.agentSessionId,
    messages: state.agentMessages,
    draft: state.draftPreset,
    attachments: state.pendingAttachments,
    permission: state.agentMode,
    behavior: state.agentBehaviorMode,
    creation: state.agentCreationMode,
    gear: state.agentParticipationGear,
    readonly: state.agentViewReadonly,
    draftSession: state.draftSession,
    pendingQuestions: state.pendingQuestionsBySession,
  };
}

beforeEach(() => {
  bridge.agent.listAgentSessions.mockReset().mockResolvedValue({ sessions: [] });
  bridge.agent.getAgentSession.mockReset().mockImplementation(async (id) => snapshot(id));
  bridge.agent.readAgentNativeHistory
    .mockReset()
    .mockResolvedValue({ status: 'error', error: 'unavailable' });
  switchSession.mockClear();
  useAppStore.setState({ ...initialStore, currentProject: { path: PROJECT } } as Partial<
    typeof initialStore
  >);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: PARENT,
    agentMessages: [message('main-message', 'Main conversation remains here')],
    draftPreset: 'unfinished main draft',
    pendingAttachments: [{ kind: 'file', path: '/draft-fixture.txt', name: 'draft-fixture.txt' }],
    agentMode: 'ask',
    agentBehaviorMode: 'discuss',
    agentViewReadonly: false,
    activeSessionRunning: false,
    bgTasksByChildSession: {},
    switchAgentSession: switchSession,
  } as Partial<typeof initialStore>);
});

afterEach(() => {
  cleanup();
  useAppStore.setState(initialStore, true);
});

describe('detached child inspector ownership', () => {
  it('shows actual grandchildren in the Fluent tree, keeps their ancestor in search and reads against the nearest parent', async () => {
    bridge.agent.listAgentSessions.mockResolvedValue({
      sessions: [
        meta('child-a', 'Parent task'),
        meta('grandchild', 'Nested research', { parentId: 'child-a' }),
      ],
    });
    bridge.agent.getAgentSession.mockResolvedValue(
      snapshot('grandchild', 'Nested original', { parentId: 'child-a' }),
    );
    const onSelect = vi.fn();
    const view = render(inspector(null, PROJECT, PARENT, onSelect));
    await screen.findByText('Parent task');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search subagents or tasks' }), {
      target: { value: 'Nested research' },
    });
    await screen.findByText('Nested research');
    expect(screen.getByText('Parent task')).toBeInTheDocument();
    expect(screen.getAllByRole('treeitem')).toHaveLength(2);
    fireEvent.click(screen.getByText('Nested research').closest('button')!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('grandchild');
    view.rerender(inspector('grandchild', PROJECT, PARENT, onSelect));
    await screen.findByText('Nested original');
    const childReads = () =>
      bridge.agent.getAgentSession.mock.calls.filter((call) => call[0] === 'grandchild');
    expect(childReads()).toEqual([['grandchild', PROJECT]]);
    await waitFor(() =>
      expect(bridge.agent.getAgentSession.mock.calls.map((call) => call[0]).sort()).toEqual([
        'child-a',
        'grandchild',
        PARENT,
      ]),
    );
    expect(useAppStore.getState().agentSessionId).toBe(PARENT);
  });

  it('lists every available matching child, excludes unknown scopes and never guesses identity from a tag', async () => {
    bridge.agent.listAgentSessions.mockResolvedValue({
      sessions: [
        meta('saved-a', 'Saved A'),
        meta('wrong-parent', 'Wrong parent', { parentId: 'leader-2' }),
        meta('wrong-project', 'Wrong project', { projectPath: OTHER_PROJECT }),
        meta('primary', 'Primary session', { sessionRole: 'primary' }),
        meta('orphan', 'Unknown parent', { parentId: undefined }),
      ],
    });
    const tasks = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => {
        const row = task(`bg-${index}`, `Background record ${index}`);
        return [row.childSessionId, row];
      }),
    );
    useAppStore.setState({
      bgTasksByChildSession: {
        ...tasks,
        unscoped: task('unscoped', 'Missing project', { projectPath: undefined }),
        'other-parent': task('other-parent', 'Another parent task', {
          parentSessionId: 'leader-2',
        }),
        'other-project': task('other-project', 'Another project task', {
          projectPath: OTHER_PROJECT,
        }),
        'unknown-parent': task('unknown-parent', 'Unknown parent task', { parentSessionId: null }),
      },
      agentMessages: [
        liveMessage('live-a', 'child-live', 'Live A'),
        liveMessage('foreign-live', 'foreign-child', 'Foreign live', 'leader-2'),
        message('tag-only', '[subagent:researcher] User-written tag', { role: 'user' }),
        message('skill-parent', '[skill:researcher] Skill without registered child identity'),
      ],
    });
    const onSelect = vi.fn();
    render(inspector(null, PROJECT, PARENT, onSelect));
    await screen.findByText('Saved A');
    expect(bridge.agent.listAgentSessions).toHaveBeenCalledWith(PROJECT, { includeAllRoles: true });
    for (let index = 0; index < 10; index++)
      expect(screen.getByText(`Background record ${index}`)).toBeInTheDocument();
    for (const text of [
      'Wrong parent',
      'Wrong project',
      'Primary session',
      'Unknown parent',
      'Missing project',
      'Another parent task',
      'Another project task',
      'Unknown parent task',
      'User-written tag',
      'Foreign live',
    ]) {
      expect(screen.queryByText(text)).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByText('Saved A').closest('button')!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('saved-a');
    expect(switchSession).not.toHaveBeenCalled();
  });

  it('reads a child snapshot as text and leaves the main conversation, draft and author actions intact', async () => {
    bridge.agent.getAgentSession.mockResolvedValue(
      snapshot('child-a', 'Detached child output', {
        messages: [
          message('child-a-message', 'Detached child output'),
          message('child-tool', '', {
            role: 'tool',
            toolResults: [
              {
                toolName: 'outline_update',
                output: 'Read-only tool result',
                metadata: { type: 'field_patch', field: 'outline' },
              },
            ],
          }),
        ],
      }),
    );
    const before = mainState();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(inspector('child-a', PROJECT, PARENT, onSelect, onClose));
    await screen.findByText('Detached child output');
    fireEvent.click(screen.getByRole('button', { name: 'outline_update' }));
    expect(screen.getByText(/Read-only tool result/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /apply|approve|send|retry tool/i }),
    ).not.toBeInTheDocument();
    expect(bridge.agent.getAgentSession.mock.calls.filter((call) => call[0] === 'child-a')).toEqual(
      [['child-a', PROJECT]],
    );
    await waitFor(() =>
      expect(bridge.agent.readAgentNativeHistory).toHaveBeenCalledWith('child-a', { limit: 100 }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Subagents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(null);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mainState()).toEqual(before);
    expect(switchSession).not.toHaveBeenCalled();
  });

  it('collects all interleaved fragments of the selected actual child without including its same-role neighbor', async () => {
    useAppStore.setState({
      agentMessages: [
        liveMessage('a1', 'child-a', 'First selected fragment'),
        liveMessage('b1', 'child-b', 'Other child fragment'),
        message('leader', 'Leader interruption'),
        liveMessage('a2', 'child-a', 'Second selected fragment'),
      ],
    });
    render(inspector('child-a'));
    await waitFor(() =>
      expect(bridge.agent.getAgentSession).toHaveBeenCalledWith('child-a', PROJECT),
    );
    expect(screen.getByText('First selected fragment')).toBeInTheDocument();
    expect(screen.getByText('Second selected fragment')).toBeInTheDocument();
    expect(screen.queryByText('Other child fragment')).not.toBeInTheDocument();
    expect(screen.queryByText('Leader interruption')).not.toBeInTheDocument();
    expect(useAppStore.getState().agentMessages.map((record) => record.id)).toEqual([
      'a1',
      'b1',
      'leader',
      'a2',
    ]);
  });

  it.each([
    ['missing', null],
    ['different ID', snapshot('child-b', 'Untrusted transcript')],
    ['different parent', snapshot('child-a', 'Untrusted transcript', { parentId: 'leader-2' })],
    ['primary role', snapshot('child-a', 'Untrusted transcript', { sessionRole: 'primary' })],
  ])('rejects a %s snapshot without exposing its transcript', async (_label, result) => {
    bridge.agent.getAgentSession.mockResolvedValue(result);
    render(inspector('child-a'));
    await screen.findByText(unavailable);
    expect(screen.queryByText('Untrusted transcript')).not.toBeInTheDocument();
    expect(bridge.agent.readAgentNativeHistory).not.toHaveBeenCalled();
    expect(switchSession).not.toHaveBeenCalled();
  });

  it('ignores a late A snapshot after B has completed', async () => {
    const pendingA = deferred<unknown>();
    bridge.agent.getAgentSession.mockImplementation((id) =>
      id === 'child-a' ? pendingA.promise : Promise.resolve(snapshot(id, 'Current B transcript')),
    );
    const view = render(inspector('child-a'));
    await waitFor(() =>
      expect(bridge.agent.getAgentSession).toHaveBeenCalledWith('child-a', PROJECT),
    );
    view.rerender(inspector('child-b'));
    await screen.findByText('Current B transcript');
    await act(async () => {
      pendingA.resolve(snapshot('child-a', 'Stale A transcript'));
      await pendingA.promise;
    });
    expect(screen.getByText('Current B transcript')).toBeInTheDocument();
    expect(screen.queryByText('Stale A transcript')).not.toBeInTheDocument();
    expect(useAppStore.getState().agentSessionId).toBe(PARENT);
  });

  it('invalidates old reads across project A to B to A, even when the selected child ID matches again', async () => {
    const oldA = deferred<unknown>();
    const pendingB = deferred<unknown>();
    bridge.agent.getAgentSession
      .mockImplementationOnce(() => oldA.promise)
      .mockImplementationOnce(() => pendingB.promise)
      .mockResolvedValueOnce(snapshot('child-a', 'Fresh return to A'));
    const view = render(inspector('child-a'));
    await waitFor(() => expect(bridge.agent.getAgentSession).toHaveBeenCalledTimes(1));
    view.rerender(inspector('child-a', OTHER_PROJECT));
    await waitFor(() => expect(bridge.agent.getAgentSession).toHaveBeenCalledTimes(2));
    view.rerender(inspector('child-a', PROJECT));
    await screen.findByText('Fresh return to A');
    await act(async () => {
      oldA.resolve(snapshot('child-a', 'Obsolete first A'));
      pendingB.resolve(snapshot('child-a', 'Obsolete B'));
      await Promise.all([oldA.promise, pendingB.promise]);
    });
    expect(
      bridge.agent.getAgentSession.mock.calls
        .filter((call) => call[0] === 'child-a')
        .map((call) => call[1]),
    ).toEqual([PROJECT, OTHER_PROJECT, PROJECT]);
    expect(screen.getByText('Fresh return to A')).toBeInTheDocument();
    expect(screen.queryByText(/Obsolete/)).not.toBeInTheDocument();
  });

  it.each([
    ['project', OTHER_PROJECT, PARENT],
    ['parent', PROJECT, 'leader-2'],
  ])(
    'clears prior-%s list rows while the new owner list is still pending',
    async (_scope, nextProject, nextParent) => {
      const pendingB = deferred<unknown>();
      bridge.agent.listAgentSessions
        .mockResolvedValueOnce({ sessions: [meta('old-a', 'Prior project record')] })
        .mockImplementationOnce(() => pendingB.promise);
      const view = render(inspector());
      await screen.findByText('Prior project record');
      view.rerender(inspector(null, nextProject, nextParent));
      await waitFor(() => expect(bridge.agent.listAgentSessions).toHaveBeenCalledTimes(2));
      expect(bridge.agent.listAgentSessions).toHaveBeenLastCalledWith(nextProject, {
        includeAllRoles: true,
      });
      expect(screen.queryByText('Prior project record')).not.toBeInTheDocument();
      await act(async () => {
        pendingB.resolve({ sessions: [] });
        await pendingB.promise;
      });
    },
  );
});

describe('native child history pages', () => {
  beforeEach(() => {
    bridge.agent.getAgentSession.mockImplementation(async (id) =>
      snapshot(id, '', { messages: [] }),
    );
  });

  it('keeps paged native history, JSON-only originals and the live tail together, including visible read failures', async () => {
    bridge.agent.getAgentSession.mockResolvedValue(
      snapshot('child-a', '', {
        messages: [
          message('saved-original', 'Original JSON-only output'),
          message('saved-copy', 'Do not duplicate native copy', { nativeEntryId: 'e2' }),
        ],
      }),
    );
    bridge.agent.readAgentNativeHistory
      .mockResolvedValueOnce(
        nativePage('child-a', [nativeEntry('e2', 'Committed native output')], 'older'),
      )
      .mockRejectedValueOnce(new Error('Earlier history unavailable'));
    useAppStore.setState({ agentMessages: [liveMessage('live', 'child-a', 'Current live tail')] });
    render(inspector('child-a'));
    await screen.findByText('Committed native output');
    expect(screen.getByText('Original JSON-only output')).toBeInTheDocument();
    expect(screen.getByText('Current live tail')).toBeInTheDocument();
    expect(screen.queryByText('Do not duplicate native copy')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier records' }));
    await screen.findByText('Earlier history unavailable');
    expect(screen.getByText('Committed native output')).toBeInTheDocument();
    expect(screen.getByText('Current live tail')).toBeInTheDocument();
  });

  it('retains already loaded pages when live output arrives and excludes envelopes from a different viewed project', async () => {
    bridge.agent.readAgentNativeHistory
      .mockResolvedValueOnce(nativePage('child-a', [nativeEntry('e2', 'Newest saved')], 'older'))
      .mockResolvedValueOnce(nativePage('child-a', [nativeEntry('e1', 'Earlier saved')]));
    render(inspector('child-a'));
    await screen.findByText('Newest saved');
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier records' }));
    await screen.findByText('Earlier saved');
    act(() =>
      useAppStore.setState({
        agentMessages: [liveMessage('new-live', 'child-a', 'New live output')],
      }),
    );
    await screen.findByText('New live output');
    expect(screen.getByText('Earlier saved')).toBeInTheDocument();
    expect(bridge.agent.readAgentNativeHistory).toHaveBeenCalledTimes(2);
    act(() => {
      useAppStore.setState({
        currentProject: { ...useAppStore.getState().currentProject!, path: OTHER_PROJECT },
      });
      useAppStore.setState({
        agentSessionId: PARENT,
        agentMessages: [liveMessage('foreign', 'child-a', 'Foreign project live output')],
      });
    });
    expect(screen.queryByText('Foreign project live output')).not.toBeInTheDocument();
    expect(screen.queryByText('New live output')).not.toBeInTheDocument();
    expect(screen.getByText('Earlier saved')).toBeInTheDocument();
  });

  it('prepends preceding pages in native order, deduplicates exact entry IDs and preserves the main chat', async () => {
    bridge.agent.readAgentNativeHistory
      .mockResolvedValueOnce(
        nativePage(
          'child-a',
          [nativeEntry('e2', 'Middle record'), nativeEntry('e3', 'Newest record')],
          'older-page',
        ),
      )
      .mockResolvedValueOnce(
        nativePage('child-a', [
          nativeEntry('e1', 'Oldest record'),
          nativeEntry('e2', 'Middle record'),
        ]),
      );
    const before = mainState();
    const view = render(inspector('child-a'));
    await screen.findByText('Newest record');
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier records' }));
    await screen.findByText('Oldest record');
    expect(
      [...view.container.querySelectorAll('article')].map(
        (article) => article.querySelector('p')?.textContent,
      ),
    ).toEqual(['Oldest record', 'Middle record', 'Newest record']);
    expect(screen.getAllByText('Middle record')).toHaveLength(1);
    expect(bridge.agent.readAgentNativeHistory.mock.calls).toEqual([
      ['child-a', { limit: 100 }],
      ['child-a', { limit: 100, cursor: 'older-page' }],
    ]);
    expect(screen.queryByRole('button', { name: 'Load earlier records' })).not.toBeInTheDocument();
    expect(mainState()).toEqual(before);
    expect(switchSession).not.toHaveBeenCalled();
  });

  it.each(['session', 'conversation', 'cursor'])(
    'rejects a preceding page with drifting %s identity',
    async (drift) => {
      const badPage = nativePage(
        drift === 'session' ? 'child-b' : 'child-a',
        [nativeEntry('bad', 'Wrong native page')],
        drift === 'cursor' ? 'older-page' : undefined,
        drift === 'conversation' ? 'different-conversation' : 'native-child-a',
      );
      bridge.agent.readAgentNativeHistory
        .mockResolvedValueOnce(
          nativePage('child-a', [nativeEntry('e2', 'Trusted newest record')], 'older-page'),
        )
        .mockResolvedValueOnce(badPage);
      render(inspector('child-a'));
      await screen.findByText('Trusted newest record');
      fireEvent.click(screen.getByRole('button', { name: 'Load earlier records' }));
      await screen.findByText(unavailable);
      expect(screen.getByText('Trusted newest record')).toBeInTheDocument();
      expect(screen.queryByText('Wrong native page')).not.toBeInTheDocument();
      expect(switchSession).not.toHaveBeenCalled();
    },
  );

  it('ignores a native page arriving after selection has changed', async () => {
    const pendingA = deferred<unknown>();
    bridge.agent.readAgentNativeHistory.mockImplementation((id) =>
      id === 'child-a'
        ? pendingA.promise
        : Promise.resolve(nativePage('child-b', [nativeEntry('b1', 'Selected native B')])),
    );
    const view = render(inspector('child-a'));
    await waitFor(() =>
      expect(bridge.agent.readAgentNativeHistory).toHaveBeenCalledWith('child-a', { limit: 100 }),
    );
    view.rerender(inspector('child-b'));
    await screen.findByText('Selected native B');
    await act(async () => {
      pendingA.resolve(nativePage('child-a', [nativeEntry('a1', 'Stale native A')]));
      await pendingA.promise;
    });
    expect(screen.getByText('Selected native B')).toBeInTheDocument();
    expect(screen.queryByText('Stale native A')).not.toBeInTheDocument();
  });
});
