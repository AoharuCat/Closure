import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({
  handler: undefined as undefined | ((event: unknown, input: unknown) => Promise<unknown>),
  current: vi.fn(),
  capture: vi.fn(),
  ensure: vi.fn(),
  get: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (_name: string, handler: typeof f.handler) => {
      f.handler = handler;
    },
  },
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: f.capture,
}));
vi.mock('@closure/shell-core/core/pathGuard', () => ({ normalizeProjectKey: (p: string) => p }));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  ensureWorkbenchLocalSessionConversation: f.ensure,
}));
import { registerWorkbenchLocalSessionIpc } from '../main/ipc/workbenchLocalSessionIpc';
const input = { projectPath: 'owned-project', sessionId: 'owned-session' };
const mainFrame = { isDestroyed: () => false };
const trustedEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
beforeEach(() => {
  vi.resetAllMocks();
  f.capture.mockReturnValue({ projectPath: input.projectPath, assertCurrent: f.current });
  f.get.mockReturnValue({
    id: input.sessionId,
    projectPath: input.projectPath,
    agentName: 'writer',
  });
  f.ensure.mockImplementation(async (value, validate) => {
    validate();
    return { ...value, conversationId: '1' };
  });
  registerWorkbenchLocalSessionIpc({ runtime: () => ({ getSession: f.get }) });
});
it('returns a strictly typed local native identity through the explicit endpoint', async () => {
  await expect(f.handler!(trustedEvent, input)).resolves.toEqual({ ...input, conversationId: '1' });
  expect(f.ensure).toHaveBeenCalledTimes(1);
});
it.each([
  undefined,
  { id: 'foreign', projectPath: input.projectPath, agentName: 'writer' },
  { id: input.sessionId, projectPath: 'foreign', agentName: 'writer' },
  {
    id: input.sessionId,
    projectPath: input.projectPath,
    agentName: 'writer',
    sessionRole: 'child',
  },
  { id: input.sessionId, projectPath: input.projectPath, agentName: 'writer', parentId: 'parent' },
  { id: input.sessionId, projectPath: input.projectPath, agentName: 'other' },
])('refuses an absent or foreign/derived business session %#', async (session) => {
  f.get.mockReturnValue(session);
  await expect(f.handler!(trustedEvent, input)).rejects.toThrow('workbench-local-session-invalid');
  expect(f.ensure).not.toHaveBeenCalled();
});
it('revalidates sender association after asynchronous initialization', async () => {
  f.ensure.mockImplementation(async (value) => {
    f.current.mockImplementation(() => {
      throw new Error('association-changed');
    });
    return { ...value, conversationId: '1' };
  });
  await expect(f.handler!(trustedEvent, input)).rejects.toThrow('association-changed');
});
it('rejects invalid input and invalid host output at the typed boundary', async () => {
  await expect(f.handler!(trustedEvent, { ...input, unexpected: true })).rejects.toThrow();
  expect(f.capture).not.toHaveBeenCalled();
  f.ensure.mockResolvedValue({ ...input, conversationId: 'not-native' });
  await expect(f.handler!(trustedEvent, input)).rejects.toThrow();
});
