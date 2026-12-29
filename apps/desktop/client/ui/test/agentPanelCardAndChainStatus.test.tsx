import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { ModelSelectionNotice } from '../src/shared/store/agentEvents';

const wbMocks = vi.hoisted(() => ({
  discover: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  discussion: vi.fn(),
  checkpoint: vi.fn(),
}));

vi.mock('../src/shared/api/workbench', () => ({
  browseWorkbenchDrafts: wbMocks.discover,
  readWorkbenchDraft: wbMocks.read,
  writeWorkbenchDraft: wbMocks.write,
  readWorkbenchDiscussion: wbMocks.discussion,
  readWorkbenchCheckpointHistory: wbMocks.checkpoint,
}));

vi.mock('../src/features/agent-panel/useWorkbenchMessages', () => ({
  useWorkbenchMessages: () => ({
    items: [],
    targetUnavailable: false,
    dismissTargetUnavailable: vi.fn(),
    clearTransientError: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
  }),
}));

import {
  WorkbenchDraftPanel,
  type WorkbenchDraftBuffer,
} from '../src/features/agent-panel/WorkbenchDraftPanel';
import { ChildExecutionGroup } from '../src/features/agent-panel/ChildExecutionGroup';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { useAppStore } from '../src/shared/store/appStore';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';

const PROJECT = '/fixture-card-status';
const SESSION = 'sess-card-status';
const initialState = useAppStore.getState();

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

function makeMsg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

describe('Agent panel cards, notices, drafts, and chain running status', () => {
  beforeEach(async () => {
    await loadLocale('zh-CN');
    await loadLocale('en-US');
    vi.clearAllMocks();
    Object.defineProperty(window, 'closureDesktop', {
      value: { git: { isRepo: vi.fn(async () => false) } },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({
      ...initialState,
      currentProject: {
        path: PROJECT,
        projectId: 'p-cs',
        name: 'CardStatus',
        type: 'novel',
      } as never,
    } as never);
    // Apply session state after project switch so projectSubscription resets do not clear it.
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentSessionId: SESSION,
      activeSessionRunning: false,
      sessionSwitching: false,
      agentViewReadonly: false,
      agentError: null,
      agentRunStates: {},
      chainRunBySession: {},
      modelSelectionNotices: {},
      pendingQuestionsBySession: {},
      pendingToolConfirmBySession: {},
      pendingPassageResolveBySession: {},
      agentMessages: [],
      agentSessions: [],
      openFiles: [],
      novelChapters: [],
      creativeFields: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
  });

  it('localizes legacy-story-sync and long non-legacy session IDs and cleans legacy UUID draft titles', async () => {
    wbMocks.discover.mockResolvedValue({
      drafts: [
        {
          workId: 'work-1',
          sessionId: 'legacy-story-sync:abc123def456',
          id: 'draft-1',
          version: 1,
          updatedAtMs: Date.now(),
          title: 'story-sync · entry 550e8400-e29b-41d4-a716-446655440000',
          status: 'unverified',
          discussionRefs: [],
          sourceRefs: [],
          checkpointRefs: [],
          excluded: false,
          deleted: false,
        },
        {
          workId: 'work-1',
          sessionId: 'legacy-story-sync:xyz789',
          id: 'draft-2',
          version: 2,
          updatedAtMs: Date.now(),
          title: '第三章冲突 · 550e8400-e29b-41d4-a716-446655440000',
          status: 'candidate',
          discussionRefs: [],
          sourceRefs: [],
          checkpointRefs: [],
          excluded: false,
          deleted: false,
        },
        {
          workId: 'work-1',
          sessionId: 'abcdef1234567890xyz',
          id: 'draft-3',
          version: 1,
          updatedAtMs: Date.now(),
          title: '长会话草案',
          status: 'unverified',
          discussionRefs: [],
          sourceRefs: [],
          checkpointRefs: [],
          excluded: false,
          deleted: false,
        },
      ],
    });
    const { container } = render(
      <WorkbenchDraftPanel
        projectPath={PROJECT}
        sessionId={SESSION}
        locale="zh-CN"
        hidden={false}
        buffers={new Map<string, WorkbenchDraftBuffer>()}
        onClose={vi.fn()}
      />,
      { wrapper },
    );
    await waitFor(() => expect(wbMocks.discover).toHaveBeenCalled());
    const text = container.textContent ?? '';
    expect(text).not.toContain('legacy-s');
    expect(text).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(text).toContain(translate('zh-CN', 'workbench.drafts.legacySession'));
    expect(text).toContain('第三章冲突');
    const sessionPrefixLabel = translate('zh-CN', 'workbench.drafts.sessionPrefix', {
      id: 'abcdef12',
    });
    expect(sessionPrefixLabel).not.toBe('workbench.drafts.sessionPrefix');
    expect(text).toContain(sessionPrefixLabel);
    expect(text).not.toContain('workbench.drafts.sessionPrefix');
  });

  it('strips raw model IDs from ChildExecutionGroup sr-only, aria-label, and non-council labels', () => {
    const councilRole = 'council-member-agent·gemini-4-neon-high·逻辑自洽与时间线线索';
    const council = render(
      <ChildExecutionGroup
        source="subagent"
        role={councilRole}
        depth={1}
        messages={[
          makeMsg({ id: 'c1', role: 'assistant', content: `[subagent:${councilRole}] ok` }),
        ]}
      />,
      { wrapper },
    );
    const srLabel = council.container.querySelector('.agent-child-group-label.sr-only');
    expect(srLabel?.textContent).not.toContain('gemini-4-neon-high');
    expect(srLabel?.textContent).toContain('议会成员');
    expect(srLabel?.textContent).toContain('逻辑自洽与时间线线索');
    const tree = council.container.querySelector('.agent-child-group-tree');
    expect(tree?.getAttribute('aria-label')).not.toContain('gemini-4-neon-high');
    council.unmount();

    const subRole = 'reviewer·claude-sonnet-4-6·逻辑复核';
    const sub = render(
      <ChildExecutionGroup
        source="subagent"
        role={subRole}
        depth={1}
        messages={[makeMsg({ id: 's1', role: 'assistant', content: `[subagent:${subRole}] done` })]}
      />,
      { wrapper },
    );
    expect(sub.container.querySelector('.agent-child-group-label')?.textContent).not.toContain(
      'claude-sonnet-4-6',
    );
    expect(sub.container.querySelector('.agent-child-group-label')?.textContent).toContain(
      '逻辑复核',
    );
  });

  it('places live thinking row below settled notices and collapses failed/aborted/partial council notices', () => {
    const notices: Array<ModelSelectionNotice & { childSessionId?: string }> = [
      {
        id: 'n1',
        keyId: 'k',
        modelId: 'm1',
        scopeLabel: 'council-member-agent·m1·视角A',
        sceneTag: 'council',
        at: 1,
        childSessionId: 'c1',
      },
      {
        id: 'n2',
        keyId: 'k',
        modelId: 'm2',
        scopeLabel: 'council-member-agent·m2·视角B',
        sceneTag: 'council',
        at: 2,
        childSessionId: 'c2',
      },
      {
        id: 'n3',
        keyId: 'k',
        modelId: 'm3',
        scopeLabel: 'council-member-agent·m3·视角C',
        sceneTag: 'council',
        at: 3,
        childSessionId: 'c3',
      },
    ];
    const messages: AgentMessage[] = [
      makeMsg({ id: 'u1', role: 'user', content: '开启议会' }),
      makeMsg({
        id: 't1',
        role: 'tool',
        toolResults: [
          {
            toolName: 'dispatch_council_member',
            output: 'err',
            metadata: {
              plan: { entryId: '1', id: 'p1' },
              memberId: 'a',
              childSessionId: 'c1',
              perspective: '视角A',
              terminal: { status: 'error', content: '', error: 'timeout' },
            },
          },
          {
            toolName: 'dispatch_council_member',
            output: 'abort',
            metadata: {
              plan: { entryId: '1', id: 'p1' },
              memberId: 'b',
              childSessionId: 'c2',
              perspective: '视角B',
              terminal: { status: 'aborted', content: '' },
            },
          },
          {
            toolName: 'dispatch_council_member',
            output: 'part',
            metadata: {
              plan: { entryId: '1', id: 'p1' },
              memberId: 'c',
              childSessionId: 'c3',
              perspective: '视角C',
              terminal: { status: 'error', content: '部分意见', error: 'cut' },
            },
          },
        ] as never,
      }),
      makeMsg({ id: 'u2', role: 'user', content: '继续下一轮' }),
    ];
    useAppStore.setState({ modelSelectionNotices: { [SESSION]: notices } } as never);
    const { container } = render(
      <AgentMessages messages={messages} loading={true} error={null} />,
      { wrapper },
    );
    const disclosure = container.querySelector(
      '.agent-fallback-notices .closure-disclosure__trigger',
    );
    expect(disclosure).not.toBeNull();
    expect(disclosure?.getAttribute('aria-expanded')).toBe('false');
    const noticeWrap = container.querySelector('.agent-fallback-notices');
    const thinkingRow = container.querySelector('.agent-turn-thinking-row');
    expect(noticeWrap).not.toBeNull();
    expect(thinkingRow).not.toBeNull();
    expect(
      Boolean(noticeWrap!.compareDocumentPosition(thinkingRow!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it('keeps StatusBar running and AgentInput busy placeholder synced while chapter chain runs, clearing on pause', () => {
    useAppStore.setState({
      activeSessionRunning: false,
      chainRunBySession: {
        [SESSION]: {
          sessionId: SESSION,
          status: 'running',
          completedNodes: [],
          completedNodeCount: 0,
          currentNodeId: 'draft-writer-agent',
          errorNodeId: null,
          streamNodeId: null,
          streamRole: null,
          streamPhase: null,
          streamText: '',
          streaming: true,
          updatedAt: Date.now(),
        },
      },
    } as never);
    const { rerender } = render(
      <>
        <StatusBar />
        <AgentInput />
      </>,
      { wrapper },
    );
    expect(screen.getByText(translate('zh-CN', 'statusBar.agentRunning'))).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(translate('zh-CN', 'workbench.messages.placeholder')),
    ).toBeInTheDocument();

    useAppStore.setState({
      chainRunBySession: {
        [SESSION]: {
          ...(useAppStore.getState().chainRunBySession[SESSION] as object),
          status: 'paused',
          streaming: false,
        },
      },
    } as never);
    rerender(
      <>
        <StatusBar />
        <AgentInput />
      </>,
    );
    expect(screen.queryByText(translate('zh-CN', 'statusBar.agentRunning'))).toBeNull();
    expect(
      screen.getByPlaceholderText(translate('zh-CN', 'agent.placeholder')),
    ).toBeInTheDocument();
  });

  it('clears stuck agentRunStates phase to idle when submitQuestionAnswer falls back without active chain', async () => {
    const resolveAgentQuestion = vi.fn(async () => ({ fallback: true }));
    Object.defineProperty(window, 'closureDesktop', {
      value: {
        git: { isRepo: vi.fn(async () => false) },
        agent: { resolveAgentQuestion },
      },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({
      activeSessionRunning: true,
      agentRunStates: {
        [SESSION]: {
          sessionId: SESSION,
          phase: 'running',
          activity: 'thinking',
          updatedAt: Date.now(),
        },
      },
      pendingQuestionsBySession: {
        [SESSION]: [{ questionId: 'q-fallback', question: '选择走向', createdAt: 1 }],
      },
      chainRunBySession: {},
    } as never);
    const { container } = render(
      <>
        <StatusBar />
        <AgentInput />
      </>,
      { wrapper },
    );
    expect(container.querySelector('.status-bar-agent.is-awaiting')).not.toBeNull();

    useAppStore
      .getState()
      .submitQuestionAnswer(SESSION, 'q-fallback', { kind: 'write', text: '继续' });

    await waitFor(() => {
      expect(useAppStore.getState().agentRunStates[SESSION]?.phase).toBe('idle');
    });
    expect(useAppStore.getState().agentRunStates[SESSION]?.activity).toBeUndefined();
    expect(useAppStore.getState().activeSessionRunning).toBe(false);
    expect(useAppStore.getState().pendingQuestionsBySession[SESSION]).toBeUndefined();
    expect(resolveAgentQuestion).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByText(translate('zh-CN', 'statusBar.agentRunning'))).toBeNull();
      expect(container.querySelector('.status-bar-agent')).toBeNull();
      expect(
        screen.getByPlaceholderText(translate('zh-CN', 'agent.placeholder')),
      ).toBeInTheDocument();
    });
  });
});
