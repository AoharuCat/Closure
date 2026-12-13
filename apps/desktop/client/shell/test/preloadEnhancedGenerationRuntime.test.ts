import { beforeEach, expect, it, vi } from 'vitest';
import { ENHANCED_GENERATION_RUNTIME_CHANNELS as channels } from '@closure/shared-contracts/contracts/channels';
const ipcRenderer = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  send: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer,
  webUtils: { getPathForFile: vi.fn() },
}));
import { exposedDesktopApi } from '../preload/index';
beforeEach(() => {
  vi.resetAllMocks();
});
it('exposes exactly six purpose-specific invokes, transports no native authority and returns native results unchanged', async () => {
  const operation = { projectPath: '/work', sessionId: 'native', originalRequestId: 'request' },
    ref = { operation, goalKey: 'host-issued' };
  const control = { ref, actionId: 'author-action', expectedRevision: 1 };
  const calls = [
    ['resolveGoals', { projectPath: '/work', sessionId: 'business' }],
    ['listGoals', { operation }],
    ['readGoal', { ref }],
    ['readContentRatings', { ref }],
    ['continueGoal', { ...control, additionalBudget: { decisions: 2 } }],
    ['cancelGoal', control],
  ] as const;
  const result = { status: 'unavailable', reason: 'mapping-unavailable' };
  ipcRenderer.invoke.mockResolvedValue(result);
  for (const key of Object.keys(channels) as Array<keyof typeof channels>) {
    expect(typeof exposedDesktopApi.chapter[key]).toBe('function');
  }
  for (const [key, input] of calls) {
    expect(await exposedDesktopApi.chapter[key](input as never)).toBe(result);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(channels[key], input);
    expect(input).not.toHaveProperty('authorAction');
  }
  expect(ipcRenderer.invoke).toHaveBeenCalledTimes(6);
});
