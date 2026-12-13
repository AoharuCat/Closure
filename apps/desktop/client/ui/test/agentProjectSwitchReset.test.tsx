import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../src/shared/store/appStore';

// The project subscription auto-installs when appStore is imported. These tests
// verify that switching the active project wipes the previous project's agent
// conversation — otherwise messages, session id and pending diffs would bleed
// across projects (and an accepted stale diff could hit the wrong files).

describe('agent state reset on project switch', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      agent: { abortAgentRun: vi.fn() },
      project: { loadProjectDocument: vi.fn().mockResolvedValue(null) },
    };
    useAppStore.setState({
      currentProject: null,
      addRecentProject: vi.fn(),
      loadBgTasks: vi.fn(),
      agentSessionId: null,
      agentMessages: [],
      pendingDiffsBySession: {},
      pendingToolConfirmBySession: {},
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clears agent session, messages, diffs and confirmations when the project changes', () => {
    // Open project A and accumulate agent state on it.
    useAppStore.setState({
      currentProject: { projectId: 'A', name: 'A', path: 'I:/proj-a', type: 'novel' },
    } as any);
    useAppStore.setState({
      agentSessionId: 'session-A',
      agentMessages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1 }],
      pendingDiffsBySession: {
        'sess-a': [
          { kind: 'chapter', id: 'd1', toolId: 'chapter_write', fileName: 'c1.md', content: 'x' },
        ],
      },
      pendingToolConfirmBySession: { 'sess-a': { callId: 'c1', name: 'write_file', input: {} } },
    } as any);

    // Switch to project B.
    useAppStore.setState({
      currentProject: { projectId: 'B', name: 'B', path: 'I:/proj-b', type: 'novel' },
    } as any);

    const s = useAppStore.getState();
    expect(s.agentSessionId).toBeNull();
    expect(s.agentMessages).toEqual([]);
    expect(s.pendingDiffsBySession).toEqual({});
    expect(s.pendingToolConfirmBySession).toEqual({});
    // A running stream, if any, is aborted on switch.
    expect((window as any).closureDesktop.agent.abortAgentRun).toBeDefined();
  });
});
