import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  association: undefined as any,
  project: process.cwd() + '/.vitest/browser-ipc-project',
  control: vi.fn(),
  list: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (id: string, handler: (...args: any[]) => Promise<any>) =>
      state.handlers.set(id, handler),
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/core/watchedProjectRegistry')>()),
  getSenderWatchedProjectDir: () => state.project,
  getSenderWatchedProjectAssociation: () => state.association,
}));
vi.mock('../main/research/browserHost', () => ({
  browserResearchHost: { list: state.list, control: state.control },
}));
import { registerBrowserResearchIpc } from '../main/ipc/browserResearchIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';
const frame = {},
  sender = { id: 41, mainFrame: frame, isDestroyed: () => false };
const event = { sender, senderFrame: frame };
const sessionId = '2414bd4a-11dc-4990-8d3e-cde966b0bc4c';
beforeAll(() => {
  mkdirSync(state.project, { recursive: true });
  allowPath(state.project);
  registerBrowserResearchIpc();
});
beforeEach(() => {
  state.association = { sender };
  state.control.mockReset();
  state.list.mockReset();
});
afterAll(() => {
  revokePath(state.project);
  rmBestEffort(path.resolve(state.project));
});
it('rejects non-main frames, project mismatches and renderer-provided owner credentials', async () => {
  const handle = state.handlers.get('browser-research:control')!;
  const input = { projectPath: state.project, sessionId, command: 'takeover' };
  await expect(handle({ ...event, senderFrame: {} }, input)).rejects.toThrow('untrusted-frame');
  await expect(
    handle(event, { ...input, projectPath: path.join(state.project, 'other') }),
  ).rejects.toThrow('project-mismatch');
  await expect(handle(event, { ...input, parentId: 'forged' })).rejects.toThrow();
  expect(state.control).not.toHaveBeenCalled();
});
it('dispatches only the frozen UI control payload and rechecks sender association after awaits', async () => {
  state.control.mockImplementation(async (input, assertCurrent) => {
    assertCurrent();
    await Promise.resolve();
    state.association = { sender };
    return { session: { sessionId: input.sessionId } };
  });
  await expect(
    state.handlers.get('browser-research:control')!(event, {
      projectPath: state.project,
      sessionId,
      command: 'resume',
    }),
  ).rejects.toThrow('project-association-changed');
  expect(state.control.mock.calls[0][0]).toEqual({
    projectPath: state.project,
    sessionId,
    command: 'resume',
  });
});
it('lists only the sender-associated project through the existing main authority', async () => {
  state.list.mockReturnValue([{ session: { sessionId } }]);
  const result = await state.handlers.get('browser-research:list')!(event, {
    projectPath: state.project,
  });
  expect(result.sessions[0].session.sessionId).toBe(sessionId);
  expect(state.list).toHaveBeenCalledWith(state.project);
});
