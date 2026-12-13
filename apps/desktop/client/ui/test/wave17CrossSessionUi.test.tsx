import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  fetchAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(async () => []),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
  getSessionDeletePreview: vi.fn(async () => ({ ok: true, draftCount: 0, draftTitles: [] })),
}));

vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    ...apiMocks,
  };
});

import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

const SESSIONS = [
  { id: 'sess-current', title: 'Current Draft', updatedAt: 1730000300000, messageCount: 4 },
  { id: 'sess-a', title: 'Worldbuilding Session', updatedAt: 1730000200000, messageCount: 12 },
  { id: 'sess-b', title: 'Character Arc Session', updatedAt: 1730000100000, messageCount: 8 },
  {
    id: 'sess-child',
    title: 'Child Subagent',
    updatedAt: 1730000050000,
    messageCount: 2,
    sessionRole: 'child' as const,
    parentId: 'sess-a',
  },
  {
    id: 'sess-stub',
    title: 'Chapter Chain Stub',
    updatedAt: 1730000010000,
    messageCount: 1,
    agentName: 'chapter-chain-dogfood',
  },
];

describe('Wave 17 Cross-Session Quote UI & Settled History Hydration', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    apiMocks.fetchAgentSession.mockReset();
    apiMocks.listAgentSessions.mockResolvedValue([]);
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(origAppState, true);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { abortAgentRun: vi.fn().mockResolvedValue(undefined) },
    };
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
    } as never);
    // Set session state AFTER currentProject so appStore's registerProjectReset subscriber does not wipe it.
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentSessionId: 'sess-current',
      agentMessages: [],
      agentSessions: SESSIONS,
      pendingAttachments: [],
      attachmentUploadStates: {},
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentExpanded: false,
      draftSession: false,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentSessions: vi.fn().mockResolvedValue(undefined),
      switchAgentSession: vi.fn().mockResolvedValue(undefined),
      deleteAgentSession: vi.fn().mockResolvedValue(undefined),
      renameAgentSession: vi.fn().mockResolvedValue(undefined),
    } as never);
  });

  afterEach(() => {
    cleanup();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(origAppState, true);
  });

  it('quotes non-current primary sessions into pendingAttachments, deduplicates by (type, id), and hides quote action for current/child/stub sessions', async () => {
    const onClose = vi.fn();
    render(<AgentHistory onClose={onClose} keepOpenOnQuote />);

    // Current session, child session, and chain stub MUST NOT have a quote button.
    expect(screen.queryByTestId('agent-history-quote-btn-sess-current')).toBeNull();
    expect(screen.queryByTestId('agent-history-quote-btn-sess-child')).toBeNull();
    expect(screen.queryByTestId('agent-history-quote-btn-sess-stub')).toBeNull();

    const quoteA = screen.getByTestId('agent-history-quote-btn-sess-a');
    const quoteB = screen.getByTestId('agent-history-quote-btn-sess-b');
    expect(quoteA).toHaveAttribute('aria-pressed', 'false');

    // Quote Session A
    await userEvent.click(quoteA);
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().pendingAttachments).toEqual([
      {
        type: 'session',
        id: 'sess-a',
        label: 'Worldbuilding Session',
        messageCount: 12,
        updatedAt: 1730000200000,
      },
    ]);
    expect(quoteA).toHaveAttribute('aria-pressed', 'true');
    expect(useToastStore.getState().toasts).toHaveLength(1);

    // Clicking Session A again deduplicates and does not spam toast
    await userEvent.click(quoteA);
    expect(useAppStore.getState().pendingAttachments).toHaveLength(1);
    expect(useToastStore.getState().toasts).toHaveLength(1);

    // Consecutively quote Session B while rail stays open
    await userEvent.click(quoteB);
    expect(useAppStore.getState().pendingAttachments.map((a) => `${a.type}:${a.id}`)).toEqual([
      'session:sess-a',
      'session:sess-b',
    ]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('store addAttachment rejects quoting the active session itself while allowing quotes from a new draft session', () => {
    act(() => {
      useAppStore.getState().addAttachment({
        type: 'session',
        id: 'sess-current',
        label: 'Current Draft',
        messageCount: 4,
        updatedAt: 1730000300000,
      });
    });
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    // Draft session (agentSessionId = null) can quote any historical session.
    useAppStore.setState({ agentSessionId: null, draftSession: true } as never);
    act(() => {
      useAppStore.getState().addAttachment({
        type: 'session',
        id: 'sess-current',
        label: 'Current Draft',
        messageCount: 4,
        updatedAt: 1730000300000,
      });
    });
    expect(useAppStore.getState().pendingAttachments).toHaveLength(1);
    expect(useAppStore.getState().pendingAttachments[0]).toMatchObject({
      type: 'session',
      id: 'sess-current',
    });
  });

  it('docked AgentPanel history view closes back to chat and focuses composer textarea after quoting a session', async () => {
    render(<AgentPanel />);
    await userEvent.click(screen.getByRole('button', { name: '历史记录' }));
    expect(document.querySelector('.agent-history')).not.toBeNull();

    await userEvent.click(screen.getByTestId('agent-history-quote-btn-sess-a'));

    expect(useAppStore.getState().pendingAttachments).toEqual([
      {
        type: 'session',
        id: 'sess-a',
        label: 'Worldbuilding Session',
        messageCount: 12,
        updatedAt: 1730000200000,
      },
    ]);
    // History subview closed back to chat
    expect(document.querySelector('.agent-history')).toBeNull();
    const textarea = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea');
    expect(textarea).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(textarea));
  });

  it('expanded AgentPanel history rail stays open after quoting so author can pick multiple sessions', async () => {
    useAppStore.setState({ agentExpanded: true } as never);
    render(<AgentPanel />);
    await userEvent.click(screen.getByRole('button', { name: '历史记录' }));
    expect(document.querySelector('.agent-history-rail')).not.toBeNull();

    await userEvent.click(screen.getByTestId('agent-history-quote-btn-sess-a'));
    await userEvent.click(screen.getByTestId('agent-history-quote-btn-sess-b'));

    expect(document.querySelector('.agent-history-rail')).not.toBeNull();
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual([
      'sess-a',
      'sess-b',
    ]);
  });

  it('stamps settledHistory: true on all messages hydrated by manual switchAgentSession and cancelAgent rehydration', async () => {
    type SliceHarness = AgentSessionSlice & {
      currentProject: { path?: string } | null;
      activeChapterId: string | null;
      clearSessionPending: ReturnType<typeof vi.fn>;
      clearPausedReviewFor: ReturnType<typeof vi.fn>;
      clearPendingPatchFor: ReturnType<typeof vi.fn>;
      restoreNativeAuthorProposals: ReturnType<typeof vi.fn>;
    };
    const store = create<SliceHarness>()((...args) => ({
      currentProject: { path: 'I:/echo/project' },
      activeChapterId: null,
      clearSessionPending: vi.fn(),
      clearPausedReviewFor: vi.fn(),
      clearPendingPatchFor: vi.fn(),
      restoreNativeAuthorProposals: vi.fn(async () => true),
      ...createAgentSessionSlice(...args),
    }));

    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'sess-a',
      projectPath: 'I:/echo/project',
      messages: [
        { id: 'm1', role: 'user', content: '上一轮问题' },
        { id: 'm2', role: 'assistant', content: '上一轮长回复正文' },
      ],
      permissionMode: 'execution',
      behaviorMode: 'normal',
      status: 'completed',
    });

    await store.getState().switchAgentSession('sess-a');
    expect(store.getState().agentMessages).toHaveLength(2);
    expect(store.getState().agentMessages.every((m) => m.settledHistory === true)).toBe(true);

    // Also verify cancelAgent persisted rehydration stamps settledHistory: true
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'sess-a',
      projectPath: 'I:/echo/project',
      messages: [
        { id: 'm1', role: 'user', content: '继续' },
        { id: 'm2', role: 'assistant', content: '中断前已落盘片段' },
      ],
      status: 'aborted',
    });
    store.setState({ activeSessionRunning: true, agentSessionId: 'sess-a' });
    store.getState().cancelAgent();
    await waitFor(() => {
      const msgs = store.getState().agentMessages;
      expect(msgs).toHaveLength(2);
      expect(msgs[1]?.content).toBe('中断前已落盘片段');
      expect(msgs.every((m) => m.settledHistory === true)).toBe(true);
    });
  });

  it('switchAgentSession isolates per-session attachments and strips self-referencing session attachment when restoring target draft (P2-3)', async () => {
    type SliceHarness = AgentSessionSlice & {
      currentProject: { path?: string } | null;
      activeChapterId: string | null;
      clearSessionPending: ReturnType<typeof vi.fn>;
      clearPausedReviewFor: ReturnType<typeof vi.fn>;
      clearPendingPatchFor: ReturnType<typeof vi.fn>;
      restoreNativeAuthorProposals: ReturnType<typeof vi.fn>;
    };
    const store = create<SliceHarness>()((...args) => ({
      currentProject: { path: 'I:/echo/project' },
      activeChapterId: null,
      clearSessionPending: vi.fn(),
      clearPausedReviewFor: vi.fn(),
      clearPendingPatchFor: vi.fn(),
      restoreNativeAuthorProposals: vi.fn(async () => true),
      ...createAgentSessionSlice(...args),
    }));

    const selfRefA = {
      type: 'session' as const,
      id: 'sess-a',
      label: 'Worldbuilding Session',
      messageCount: 12,
      updatedAt: 1730000200000,
    };
    const quoteB = {
      type: 'session' as const,
      id: 'sess-b',
      label: 'Character Arc Session',
      messageCount: 8,
      updatedAt: 1730000100000,
    };
    const chapter1 = { type: 'chapter' as const, id: 'ch-1', label: '第一章' };

    store.setState({
      agentSessionId: 'sess-current',
      pendingAttachments: [selfRefA, quoteB, chapter1],
      inputDraftsBySessionKey: {
        'i:/echo/project::sess-a': {
          text: 'sess-a draft',
          attachments: [selfRefA, quoteB, chapter1],
        },
      },
    });

    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'sess-a',
      projectPath: 'I:/echo/project',
      messages: [{ id: 'm1', role: 'assistant', content: '旧会话内容' }],
      permissionMode: 'execution',
      behaviorMode: 'normal',
      status: 'completed',
    });

    await store.getState().switchAgentSession('sess-a');

    expect(store.getState().agentSessionId).toBe('sess-a');
    expect(store.getState().pendingAttachments).toEqual([quoteB, chapter1]);

    // Switching back to sess-current restores its own attachments intact without bleed.
    apiMocks.fetchAgentSession.mockResolvedValue({
      id: 'sess-current',
      projectPath: 'I:/echo/project',
      messages: [],
      permissionMode: 'execution',
      behaviorMode: 'normal',
      status: 'completed',
    });
    await store.getState().switchAgentSession('sess-current');
    expect(store.getState().pendingAttachments).toEqual([selfRefA, quoteB, chapter1]);
  });
});
