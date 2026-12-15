// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';

const desktopBridge = vi.hoisted(() => {
  const bridge: Record<string, Record<string, unknown>> = {
    fs: {},
    agent: {},
    research: {},
    models: {},
    system: {},
  };
  (window as unknown as { closureDesktop: unknown }).closureDesktop = bridge;
  return bridge;
});

import {
  FindReplaceBar,
  type FindMatch,
  type FindReplaceAdapter,
} from '../src/features/editor/FindReplaceBar';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { chatGPTApi } from '../src/shared/api/chatgpt';
import { translate } from '../src/shared/i18n/useI18n';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { FileTab } from '../src/shared/store/fileTabsSlice';
import { useToastStore } from '../src/shared/store/toastStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTab(id: string, path: string, content: string): FileTab {
  return {
    id,
    path,
    name: path.split('/').pop() ?? path,
    content,
    savedContent: content,
    kind: 'text',
  };
}

function makeMsg(id: string, role: AgentMessage['role'], content: string): AgentMessage {
  return { id, role, content, createdAt: 1700000000 } as AgentMessage;
}

function makeModelConfig(keys: ApiKeyEntry[] = []): ModelConfig {
  return {
    keys,
    defaultModel: null,
    taskModels: {},
  } as unknown as ModelConfig;
}

describe('Round 19 (P1C15) — FindReplaceBar caret safety, native author proposal bridge & UI async race guards', () => {
  const origAppState = useAppStore.getState();
  const tZh = (key: string, vars?: Record<string, string | number>) =>
    translate('zh-CN', key, vars);

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    window.localStorage.clear();
    __clearAgentEventTracks();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(origAppState, true);

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    (window as unknown as { closureDesktop: unknown }).closureDesktop = desktopBridge;
    desktopBridge.fs = {
      readFile: vi.fn(async () => null),
      writeFile: vi.fn(async () => true),
    };
    desktopBridge.agent = {
      onToolEvent: vi.fn(() => () => {}),
      truncateAgentSession: vi.fn(async () => ({ ok: true })),
      getAgentSession: vi.fn(async () => null),
      listAgentSessions: vi.fn(async () => ({ sessions: [] })),
      listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
    };
    desktopBridge.research = {};
    desktopBridge.models = {
      listRemoteModels: vi.fn(async () => []),
      refreshChatGPTModels: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
    };
    desktopBridge.system = {};

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p-r19-a', name: 'Project A', path: '/proj-a', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      findRequest: null,
      spellCheck: false,
      agentRunStates: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState(origAppState, true);
  });

  // ── 1. [Micro P1 #1] FindReplaceBar passive recompute must never steal editor selection/scroll ──

  describe('[Micro P1 #1] FindReplaceBar selection & scroll protection during body edits', () => {
    it('silently updates match count & clamps activeIndex on subscribe/adapter updates without calling highlight, while explicit search/nav/replace calls highlight', () => {
      let text = 'Alpha rain, alpha snow, Alpha wind.';
      const listeners = new Set<() => void>();
      const highlight = vi.fn();

      const makeAdapter = (): FindReplaceAdapter => ({
        getText: () => text,
        highlight,
        replaceOne: (match: FindMatch, replacement: string) => {
          text = text.slice(0, match.start) + replacement + text.slice(match.end);
          listeners.forEach((fn) => fn());
        },
        replaceAll: (matches: FindMatch[], replacement: string) => {
          let next = text;
          for (let i = matches.length - 1; i >= 0; i--) {
            const m = matches[i]!;
            next = next.slice(0, m.start) + replacement + next.slice(m.end);
          }
          text = next;
          listeners.forEach((fn) => fn());
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      });

      const { rerender } = render(
        <FindReplaceBar adapter={makeAdapter()} onClose={vi.fn()} initialMode="replace" />,
      );
      expect(highlight).not.toHaveBeenCalled();

      // 1. Typing query explicitly highlights first match (1/3)
      const findInput = screen.getByPlaceholderText('查找…');
      fireEvent.change(findInput, { target: { value: 'alpha' } });
      expect(screen.getByText('1/3')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(1);
      expect(highlight).toHaveBeenLastCalledWith({ index: 0, start: 0, end: 5 });

      // 2. Explicit Next / Prev / Enter / Shift+Enter calls highlight
      fireEvent.click(screen.getByLabelText('下一个匹配 (Enter)'));
      expect(screen.getByText('2/3')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(2);
      expect(highlight).toHaveBeenLastCalledWith({ index: 1, start: 12, end: 17 });

      fireEvent.keyDown(findInput, { key: 'Enter' });
      expect(screen.getByText('3/3')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(3);

      fireEvent.keyDown(findInput, { key: 'Enter', shiftKey: true });
      expect(screen.getByText('2/3')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(4);

      fireEvent.click(screen.getByLabelText('上一个匹配 (Shift+Enter)'));
      expect(screen.getByText('1/3')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(5);

      // Navigate to 3/3 before testing passive body edits & clamping
      fireEvent.click(screen.getByLabelText('上一个匹配 (Shift+Enter)'));
      expect(screen.getByText('3/3')).toBeInTheDocument();
      highlight.mockClear();

      // 3. Passive document mutation via subscribe (e.g. typing in Tiptap body) MUST NOT call highlight
      act(() => {
        text = 'Alpha rain, alpha snow, Alpha wind, alpha dusk.';
        listeners.forEach((fn) => fn());
      });
      expect(screen.getByText('3/4')).toBeInTheDocument();
      expect(highlight).not.toHaveBeenCalled();

      // 4. Passive adapter reference recreation (e.g. CodeEditor localContent update) MUST NOT call highlight
      text = 'Alpha rain, alpha snow.';
      rerender(<FindReplaceBar adapter={makeAdapter()} onClose={vi.fn()} initialMode="replace" />);
      // activeIndex (2) silently clamped to last valid index (1 -> 2/2) without calling highlight
      expect(screen.getByText('2/2')).toBeInTheDocument();
      expect(highlight).not.toHaveBeenCalled();

      // 5. Passive mutation dropping matches to 0 silently resets to 0/0 without calling highlight
      text = 'Nothing matches here.';
      act(() => {
        listeners.forEach((fn) => fn());
      });
      expect(screen.getByText('0/0')).toBeInTheDocument();
      expect(highlight).not.toHaveBeenCalled();

      // 6. Typing the queried word in the editor body when currently at 0/0 MUST NOT hijack selection
      text = 'Alpha rain, alpha snow, Alpha wind.';
      act(() => {
        listeners.forEach((fn) => fn());
      });
      expect(screen.getByText('1/3')).toBeInTheDocument();
      expect(highlight).not.toHaveBeenCalled();

      // 7. Toggling caseSensitive (Aa) explicitly calls highlight
      fireEvent.click(screen.getByLabelText('区分大小写'));
      expect(screen.getByText('1/1')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(1);
      expect(highlight).toHaveBeenLastCalledWith({ index: 0, start: 12, end: 17 });

      // Toggle back to case-insensitive (3 matches) and verify explicit Replace advances & highlights
      fireEvent.click(screen.getByLabelText('区分大小写'));
      expect(screen.getByText('1/3')).toBeInTheDocument();
      highlight.mockClear();

      fireEvent.change(screen.getByPlaceholderText('替换为…'), { target: { value: 'Beta' } });
      fireEvent.click(screen.getByRole('button', { name: '替换' }));
      expect(screen.getByText('1/2')).toBeInTheDocument();
      expect(highlight).toHaveBeenCalledTimes(1);
      expect(highlight).toHaveBeenLastCalledWith({ index: 0, start: 11, end: 16 });
    });

    it('CodeEditor: typing in textarea while FindReplaceBar is open never steals selection or resets scrollTop', () => {
      const initialText = 'line1 hero alpha\nline2 middle\nline3 hero tail\n';
      const filePath = '/proj-a/script.yaml';
      const file = makeTab('code-r19-1', filePath, initialText);
      useAppStore.setState({ openFiles: [file], activeFilePath: filePath } as never);

      const { container } = render(<CodeEditor file={file} />);
      const ta = container.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
      expect(ta).toBeTruthy();

      // Open FindReplaceBar and search "hero" -> highlights first match
      fireEvent.keyDown(ta, { key: 'f', ctrlKey: true });
      const findInput = screen.getByPlaceholderText('查找…');
      fireEvent.change(findInput, { target: { value: 'hero' } });
      expect(screen.getByText('1/2')).toBeInTheDocument();
      expect(ta.selectionStart).toBe(initialText.indexOf('hero'));
      expect(ta.selectionEnd).toBe(initialText.indexOf('hero') + 4);

      // Author clicks back into textarea body, moves caret to document end, scrolls down, and types
      ta.focus();
      const updatedText = `${initialText}line4 hero appended`;
      ta.scrollTop = 180;
      const setSelSpy = vi.spyOn(ta, 'setSelectionRange');
      fireEvent.change(ta, {
        target: {
          value: updatedText,
          selectionStart: updatedText.length,
          selectionEnd: updatedText.length,
        },
      });
      ta.setSelectionRange(updatedText.length, updatedText.length);
      setSelSpy.mockClear();

      // Another keystroke inside body while FindReplaceBar stays open
      const updatedText2 = `${updatedText}!`;
      fireEvent.change(ta, {
        target: {
          value: updatedText2,
          selectionStart: updatedText2.length,
          selectionEnd: updatedText2.length,
        },
      });

      // Match count silently updates to 1/3, but selection and scrollTop are never hijacked
      expect(screen.getByText('1/3')).toBeInTheDocument();
      expect(setSelSpy).not.toHaveBeenCalled();
      expect(ta.scrollTop).toBe(180);
      expect(ta.value).toBe(updatedText2);

      // Explicit Next in FindReplaceBar still jumps selection to 2nd match
      fireEvent.click(screen.getByLabelText('下一个匹配 (Enter)'));
      expect(screen.getByText('2/3')).toBeInTheDocument();
      expect(setSelSpy).toHaveBeenCalledTimes(1);
    });

    it('TiptapEditor: typing in prose while FindReplaceBar is open updates count silently without hijacking selection or overwriting matched text', async () => {
      const setOptionsSpy = vi.spyOn(Editor.prototype, 'setOptions');
      const { container } = render(
        <TiptapEditor content="雨夜孤灯照影，雨夜长街无声。" format="markdown" editable={true} />,
      );

      await waitFor(() => {
        expect(container.querySelector('.ProseMirror')?.textContent).toContain('雨夜孤灯照影');
      });

      const liveEditor = setOptionsSpy.mock.instances.at(-1) as Editor | undefined;
      expect(liveEditor).toBeTruthy();

      fireEvent.keyDown(container.querySelector('.tiptap-wrapper')!, { key: 'f', ctrlKey: true });
      const findInput = await screen.findByPlaceholderText('查找…');
      fireEvent.change(findInput, { target: { value: '雨夜' } });
      expect(screen.getByText('1/2')).toBeInTheDocument();
      // Initial search explicitly highlighted match #1 ("雨夜" at ProseMirror positions 1..3)
      expect(liveEditor!.state.selection.from).toBe(1);
      expect(liveEditor!.state.selection.to).toBe(3);

      // Author clicks to end of prose and types two consecutive inputs (including the searched word "雨夜")
      const endPos = liveEditor!.state.doc.content.size - 1;
      act(() => {
        liveEditor!.commands.setTextSelection(endPos);
      });
      act(() => {
        liveEditor!.view.dispatch(
          liveEditor!.state.tr.insertText(
            '新添雨夜',
            liveEditor!.state.selection.from,
            liveEditor!.state.selection.to,
          ),
        );
      });
      await waitFor(() => {
        expect(screen.getByText('1/3')).toBeInTheDocument();
      });

      // Selection must stay collapsed at the insertion tail — NEVER hijacked back to [1..3]
      expect(liveEditor!.state.selection.from).toBe(endPos + 4);
      expect(liveEditor!.state.selection.to).toBe(endPos + 4);

      // Next keystroke inserts at the caret tail and does NOT overwrite the first "雨夜"
      act(() => {
        liveEditor!.view.dispatch(
          liveEditor!.state.tr.insertText(
            '！',
            liveEditor!.state.selection.from,
            liveEditor!.state.selection.to,
          ),
        );
      });
      expect(container.querySelector('.ProseMirror')?.textContent).toBe(
        '雨夜孤灯照影，雨夜长街无声。新添雨夜！',
      );
      expect(liveEditor!.state.selection.from).toBe(endPos + 5);
      expect(liveEditor!.state.selection.to).toBe(endPos + 5);

      // Explicit Next navigation still highlights match #2 (2/3)
      fireEvent.click(screen.getByLabelText('下一个匹配 (Enter)'));
      expect(screen.getByText('2/3')).toBeInTheDocument();
      expect(liveEditor!.state.selection.from).toBe(8);
      expect(liveEditor!.state.selection.to).toBe(10);
    });
  });

  // ── 2. [Macro P1-3] agentEvents.ts typed research.authorSessionPending bridge guard ──

  describe('[Macro P1-3] agentEvents worldConstitutionPatch native proposal bridge guard', () => {
    function makeEventStore(overrides: Partial<AgentDispatchState> = {}) {
      let state: AgentDispatchState = {
        currentProject: { path: '/proj-a' },
        agentSessionId: 'sid-world-1',
        agentMessages: [],
        activeSessionRunning: false,
        agentError: null,
        agentRunStates: {},
        chainRunBySession: {},
        chainTimelineBySession: {},
        chainRunAnchorByProject: {},
        pendingDiffsBySession: {},
        pendingToolConfirmBySession: {},
        pendingQuestionBySession: {},
        pendingPassageResolveBySession: {},
        pausedReviewBySession: {},
        escalateFindingsBySession: {},
        reviewResumingBySession: {},
        applyGenreContractToolMetadata: vi.fn(),
        restoreNativeAuthorProposals: vi.fn(async () => true),
        setAgentRunState: vi.fn(),
        ...overrides,
      };
      return {
        getState: () => state,
        setState: (
          partial:
            | Partial<AgentDispatchState>
            | ((s: AgentDispatchState) => Partial<AgentDispatchState>),
        ) => {
          const patch = typeof partial === 'function' ? partial(state) : partial;
          state = { ...state, ...patch };
        },
      };
    }

    function makeToolResultEvent(metadata: Record<string, unknown>): AgentStreamWireEvent {
      return {
        type: 'tool',
        sessionId: 'sid-world-1',
        projectPath: '/proj-a',
        data: {
          id: 'msg-tool-1',
          results: [
            {
              toolCallId: 'tc-1',
              toolName: 'genre_contract_update',
              output: 'staged',
              metadata,
            },
          ],
        },
      } as unknown as AgentStreamWireEvent;
    }

    it('invokes restoreNativeAuthorProposals when unapplied worldConstitutionPatch arrives and window.closureDesktop.research.authorSessionPending exists', () => {
      desktopBridge.research = {
        authorSessionPending: vi.fn(async () => ({ status: 'accepted', candidates: [] })),
      };
      // Ensure legacy dead flat property is absent
      delete (desktopBridge as Record<string, unknown>).readAuthorSessionPending;

      const store = makeEventStore();
      handleAgentStreamEvent(
        store,
        makeToolResultEvent({
          worldConstitutionPatch: { world_constitution: ['法则一：代价等价'] },
        }),
      );

      expect(store.getState().applyGenreContractToolMetadata).toHaveBeenCalledTimes(1);
      expect(store.getState().restoreNativeAuthorProposals).toHaveBeenCalledTimes(1);
      expect(store.getState().restoreNativeAuthorProposals).toHaveBeenCalledWith('sid-world-1');
    });

    it('does not invoke restoreNativeAuthorProposals when applied === true or when research.authorSessionPending is absent (even if dead flat readAuthorSessionPending exists)', () => {
      // Case A: applied === true -> no pending proposal restore needed
      desktopBridge.research = {
        authorSessionPending: vi.fn(async () => ({ status: 'accepted', candidates: [] })),
      };
      const storeApplied = makeEventStore();
      handleAgentStreamEvent(
        storeApplied,
        makeToolResultEvent({
          applied: true,
          worldConstitutionPatch: { world_constitution: ['已直接应用'] },
        }),
      );
      expect(storeApplied.getState().applyGenreContractToolMetadata).toHaveBeenCalledTimes(1);
      expect(storeApplied.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();

      // Case B: only dead flat readAuthorSessionPending exists, research.authorSessionPending missing -> must NOT trigger
      desktopBridge.research = {};
      (desktopBridge as Record<string, unknown>).readAuthorSessionPending = vi.fn();
      const storeDeadFlat = makeEventStore();
      handleAgentStreamEvent(
        storeDeadFlat,
        makeToolResultEvent({
          worldConstitutionPatch: { world_constitution: ['未应用提案'] },
        }),
      );
      expect(storeDeadFlat.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
      delete (desktopBridge as Record<string, unknown>).readAuthorSessionPending;
    });
  });

  // ── 3. [Micro P2 #2] agentSessionSlice.truncateAgentMessages cross-session & cross-project race guard ──

  describe('[Micro P2 #2] agentSessionSlice.truncateAgentMessages race guards', () => {
    it('truncates from latest agentMessages by re-indexing messageId and clears agentError when scope stays intact', async () => {
      const req = deferred<{ ok: boolean }>();
      desktopBridge.agent.truncateAgentSession = vi.fn(() => req.promise);

      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
        agentSessionId: 'sess-1',
        activeSessionRunning: false,
        forkingSessionId: null,
        agentError: 'stale error',
        agentMessages: [
          makeMsg('u1', 'user', '第一条'),
          makeMsg('u2', 'user', '第二条'),
          makeMsg('a2', 'assistant', '失败回复'),
        ],
      } as never);

      const pending = useAppStore.getState().truncateAgentMessages('u2');

      // Concurrent earlier message insert before truncate resolves -> must re-find 'u2' in latest messages
      useAppStore.setState({
        agentMessages: [
          makeMsg('u0', 'user', '前置条'),
          makeMsg('u1', 'user', '第一条'),
          makeMsg('u2', 'user', '第二条'),
          makeMsg('a2', 'assistant', '失败回复'),
        ],
      } as never);

      req.resolve({ ok: true });
      const res = await pending;

      expect(res).toEqual({ ok: true });
      expect(useAppStore.getState().agentMessages.map((m) => m.id)).toEqual(['u0', 'u1']);
      expect(useAppStore.getState().agentError).toBeNull();
    });

    it('drops stale truncate write when user switches session mid-flight (both S1->S2 and S1->S2->S1 round-trip)', async () => {
      const req1 = deferred<{ ok: boolean }>();
      const req2 = deferred<{ ok: boolean }>();
      desktopBridge.agent.truncateAgentSession = vi
        .fn()
        .mockImplementationOnce(() => req1.promise)
        .mockImplementationOnce(() => req2.promise);
      desktopBridge.agent.getAgentSession = vi.fn(async (sid: string) => ({
        id: sid,
        projectPath: '/proj-a',
        status: 'idle',
        messages:
          sid === 'sess-2'
            ? [makeMsg('s2-u1', 'user', '会话2消息1'), makeMsg('s2-a1', 'assistant', '会话2回复')]
            : [
                makeMsg('u1', 'user', '新第一条'),
                makeMsg('u2', 'user', '新第二条'),
                makeMsg('a2', 'assistant', '新回复'),
              ],
        permissionMode: 'suggest',
        behaviorMode: 'normal',
      }));

      // Case A: S1 -> S2
      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
        agentSessionId: 'sess-1',
        activeSessionRunning: false,
        forkingSessionId: null,
        agentError: 's1 error',
        agentMessages: [makeMsg('u1', 'user', '第一条'), makeMsg('u2', 'user', '第二条')],
      } as never);

      const truncS1 = useAppStore.getState().truncateAgentMessages('u2');
      await useAppStore.getState().switchAgentSession('sess-2');
      useAppStore.setState({ agentError: 's2 active error' } as never);

      req1.resolve({ ok: true });
      await truncS1;

      expect(useAppStore.getState().agentSessionId).toBe('sess-2');
      expect(useAppStore.getState().agentMessages.map((m) => m.id)).toEqual(['s2-u1', 's2-a1']);
      expect(useAppStore.getState().agentError).toBe('s2 active error');

      // Case B: S1 -> S2 -> S1 round-trip (sessionId matches again, but sessionSwitchToken advanced)
      await useAppStore.getState().switchAgentSession('sess-1');
      const truncRoundTrip = useAppStore.getState().truncateAgentMessages('u2');
      await useAppStore.getState().switchAgentSession('sess-2');
      await useAppStore.getState().switchAgentSession('sess-1');
      useAppStore.setState({ agentError: 'fresh s1 error' } as never);

      req2.resolve({ ok: true });
      await truncRoundTrip;

      expect(useAppStore.getState().agentSessionId).toBe('sess-1');
      expect(useAppStore.getState().agentMessages.map((m) => m.id)).toEqual(['u1', 'u2', 'a2']);
      expect(useAppStore.getState().agentError).toBe('fresh s1 error');
    });

    it('drops stale truncate write on A -> B -> A project switch via projectEpoch guard', async () => {
      const req = deferred<{ ok: boolean }>();
      desktopBridge.agent.truncateAgentSession = vi.fn(() => req.promise);

      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
        agentSessionId: 'sess-a',
        activeSessionRunning: false,
        forkingSessionId: null,
        agentMessages: [makeMsg('u1', 'user', '旧第一条'), makeMsg('u2', 'user', '旧第二条')],
      } as never);

      const pending = useAppStore.getState().truncateAgentMessages('u2');

      // Switch A -> B -> A so path returns to /proj-a while projectEpoch advances
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.setState({
        agentSessionId: 'sess-a',
        agentError: 'reopened project error',
        agentMessages: [
          makeMsg('u1', 'user', '重开第一条'),
          makeMsg('u2', 'user', '重开第二条'),
          makeMsg('a2', 'assistant', '重开回复'),
        ],
      } as never);

      req.resolve({ ok: true });
      await pending;

      expect(useAppStore.getState().agentMessages.map((m) => m.id)).toEqual(['u1', 'u2', 'a2']);
      expect(useAppStore.getState().agentError).toBe('reopened project error');
    });
  });

  // ── 4. [Micro P2 #3] agentSessionSlice.loadAgentBgTasks A -> B -> A epoch guard ──

  describe('[Micro P2 #3] agentSessionSlice.loadAgentBgTasks projectEpoch guard', () => {
    it('hydrates bgTasks normally within the same project and discards stale A->B->A snapshots', async () => {
      const staleReq = deferred<{ tasks: Array<Record<string, unknown>> }>();
      const freshReq = deferred<{ tasks: Array<Record<string, unknown>> }>();
      desktopBridge.agent.listAgentBgTasks = vi
        .fn()
        .mockImplementationOnce(() => staleReq.promise)
        .mockImplementationOnce(() => freshReq.promise);

      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
        bgTasksByChildSession: {},
      } as never);

      const loadStale = useAppStore.getState().loadAgentBgTasks();

      // Switch A -> B -> A: project path returns to '/proj-a', but projectEpoch incremented
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
      useAppStore.setState({
        currentProject: { projectId: 'p-a', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);

      // Fresh load in reopened Project A succeeds
      const loadFresh = useAppStore.getState().loadAgentBgTasks();
      freshReq.resolve({
        tasks: [
          {
            taskId: 'task-fresh',
            childSessionId: 'child-fresh',
            parentSessionId: 'parent-a',
            role: 'researcher',
            projectPath: '/proj-a',
            status: 'running',
            notify: 'toast',
            startedAt: 2000,
            updatedAt: 2001,
          },
        ],
      });
      await loadFresh;
      expect(Object.keys(useAppStore.getState().bgTasksByChildSession)).toEqual(['child-fresh']);

      // Stale pre-switch Project A response resolves late -> MUST be dropped by captured epoch!
      staleReq.resolve({
        tasks: [
          {
            taskId: 'task-stale',
            childSessionId: 'child-stale',
            parentSessionId: 'parent-a',
            role: 'researcher',
            projectPath: '/proj-a',
            status: 'completed',
            notify: 'toast',
            startedAt: 1000,
            updatedAt: 1001,
          },
        ],
      });
      await loadStale;

      const bgTasks = useAppStore.getState().bgTasksByChildSession;
      expect(Object.keys(bgTasks)).toEqual(['child-fresh']);
      expect(bgTasks['child-stale']).toBeUndefined();
    });
  });

  // ── 5. [Micro P2 #4] useModelLibrary openai-chatgpt catch/finally version & mounted guards ──

  describe('[Micro P2 #4] useModelLibrary openai-chatgpt stale error & finally guards', () => {
    it('sets refreshError and stops refreshing when openai-chatgpt request fails on the active draft', async () => {
      const appendSpy = vi.fn();
      useAppStore.setState({ appendOutputEntry: appendSpy } as never);
      vi.spyOn(chatGPTApi, 'refreshChatGPTModels').mockRejectedValueOnce(new Error('network boom'));

      const { result } = renderHook(() =>
        useModelLibrary({
          modelConfig: makeModelConfig(),
          setModelConfig: vi.fn(async () => undefined),
          t: tZh,
        }),
      );

      act(() => {
        result.current.startNewKey('openai-chatgpt');
      });

      await act(async () => {
        await result.current.refreshModels();
      });

      expect(result.current.refreshing).toBe(false);
      expect(result.current.refreshError).toBe(tZh('settings.chatgpt.errors.operation-failed'));
      expect(appendSpy).toHaveBeenCalledTimes(1);
    });

    it('drops stale openai-chatgpt rejection and does not clear new HTTP draft refreshing state after protocol switch', async () => {
      const appendSpy = vi.fn();
      useAppStore.setState({ appendOutputEntry: appendSpy } as never);

      const chatGptReq = deferred<Awaited<ReturnType<typeof chatGPTApi.refreshChatGPTModels>>>();
      const httpReq = deferred<Array<{ id: string; alias: string; capability: 'text' }>>();
      vi.spyOn(chatGPTApi, 'refreshChatGPTModels').mockReturnValueOnce(chatGptReq.promise);
      desktopBridge.models.listRemoteModels = vi.fn(() => httpReq.promise);

      const { result } = renderHook(() =>
        useModelLibrary({
          modelConfig: makeModelConfig(),
          setModelConfig: vi.fn(async () => undefined),
          t: tZh,
        }),
      );

      act(() => {
        result.current.startNewKey('openai-chatgpt');
      });

      let stalePromise!: Promise<void>;
      act(() => {
        stalePromise = result.current.refreshModels();
      });
      expect(result.current.refreshing).toBe(true);

      // User switches protocol to openai-compatible (clears chatgpt fields), fills URL/key, and kicks off a new HTTP refresh
      act(() => {
        result.current.updateDraft({ protocol: 'openai-compatible' });
      });
      act(() => {
        result.current.updateDraft({
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-fresh',
        });
      });

      let httpPromise!: Promise<void>;
      act(() => {
        httpPromise = result.current.refreshModels();
      });
      expect(result.current.refreshing).toBe(true);

      // Now the stale ChatGPT request rejects -> must NOT pollute refreshError, log error, or reset refreshing!
      await act(async () => {
        chatGptReq.reject(new Error('stale chatgpt timeout'));
        await stalePromise;
      });

      expect(result.current.refreshError).toBeNull();
      expect(result.current.refreshing).toBe(true);
      expect(appendSpy).not.toHaveBeenCalled();

      // Completing the active HTTP request cleanly settles the new draft
      await act(async () => {
        httpReq.resolve([{ id: 'gpt-4o-mini', alias: 'GPT-4o mini', capability: 'text' }]);
        await httpPromise;
      });

      expect(result.current.refreshing).toBe(false);
      expect(result.current.refreshError).toBeNull();
      expect(result.current.remoteModels.map((m) => m.id)).toEqual(['gpt-4o-mini']);
    });

    it('drops stale openai-chatgpt rejection after switching to another saved provider or unmounting', async () => {
      const appendSpy = vi.fn();
      useAppStore.setState({ appendOutputEntry: appendSpy } as never);

      const reqSwitch = deferred<Awaited<ReturnType<typeof chatGPTApi.refreshChatGPTModels>>>();
      const reqUnmount = deferred<Awaited<ReturnType<typeof chatGPTApi.refreshChatGPTModels>>>();
      vi.spyOn(chatGPTApi, 'refreshChatGPTModels')
        .mockReturnValueOnce(reqSwitch.promise)
        .mockReturnValueOnce(reqUnmount.promise);

      const savedHttpKey: ApiKeyEntry = {
        id: 'key-http-1',
        name: 'Saved HTTP',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: '',
        models: [],
      } as unknown as ApiKeyEntry;

      const { result, unmount } = renderHook(() =>
        useModelLibrary({
          modelConfig: makeModelConfig([savedHttpKey]),
          setModelConfig: vi.fn(async () => undefined),
          t: tZh,
        }),
      );

      // Case 1: switch provider via selectKey mid-flight
      act(() => {
        result.current.startNewKey('openai-chatgpt');
      });
      let p1!: Promise<void>;
      act(() => {
        p1 = result.current.refreshModels();
      });
      act(() => {
        result.current.selectKey(savedHttpKey);
      });
      await act(async () => {
        reqSwitch.reject(new Error('stale after selectKey'));
        await p1;
      });
      expect(result.current.refreshError).toBeNull();
      expect(result.current.refreshing).toBe(false);
      expect(appendSpy).not.toHaveBeenCalled();

      // Case 2: unmount mid-flight
      act(() => {
        result.current.startNewKey('openai-chatgpt');
      });
      let p2!: Promise<void>;
      act(() => {
        p2 = result.current.refreshModels();
      });
      unmount();
      await act(async () => {
        reqUnmount.reject(new Error('stale after unmount'));
        await p2;
      });
      expect(appendSpy).not.toHaveBeenCalled();
    });
  });
});
