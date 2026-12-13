// Audited session module with every persistence/transcript effect mocked; no profile/files.
import { expect, it, vi } from 'vitest';
const fixtures = vi.hoisted(() => ({ mode: 'auto', persist: vi.fn() }));
vi.mock('../../../../agent/src/agent/persistence', () => ({
  persistSession: fixtures.persist,
  appendMessageToFile: vi.fn(),
  loadMessagesFromFile: () => [{ id: 'u', role: 'user', content: '原始历史', createdAt: 1 }],
  deletePersistedSession: vi.fn(),
  loadSessionMeta: () => ({ agentName: 'leader', permissionMode: fixtures.mode }),
  overwriteMessagesFile: vi.fn(),
}));
vi.mock('../../../../agent/src/agent/sessionTranscriptSink', () => ({
  getSessionTranscriptSink: vi.fn(),
  resetTranscriptSink: vi.fn(),
}));
import { createSession, loadSession, evictSession } from '../../../../agent/src/agent/session';
it.each(['readonly', 'suggest', 'auto', 'execution'] as const)(
  'never recovers execution from a %s metadata label',
  (mode) => {
    fixtures.mode = mode;
    const id = `legacy-${mode}`;
    evictSession(id);
    expect(loadSession(id, 'p')).toMatchObject({
      permissionMode: 'discussion',
      messages: [{ content: '原始历史' }],
    });
    evictSession(id);
  },
);
it('new sessions do not accept an execution label as authority', () => {
  const state = createSession({
    agentName: 'leader',
    projectPath: 'p',
    permissionMode: 'execution',
  });
  expect(state.permissionMode).toBe('discussion');
  expect(fixtures.persist).toHaveBeenCalled();
  evictSession(state.id);
});
