import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
const f = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>(),
  stream: vi.fn(),
  validate: vi.fn(),
  send: vi.fn(),
  abort: vi.fn(),
  session: undefined as undefined | { id: string; projectPath: string; agentName: string },
  plan: vi.fn(),
  assertCurrent: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, handler: (event: unknown, raw: unknown) => Promise<unknown>) =>
      f.handlers.set(name, handler),
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  createWorkflowRuntime: () => ({
    getSession: () => f.session,
    listSessions: () => ({ sessions: [] }),
    streamMessage: f.stream,
    abortRun: f.abort,
  }),
}));
vi.mock('../main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  listProjects: () => [],
  getProject: () => undefined,
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected model');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected model');
  },
  resolveModel: vi.fn(),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: () => undefined,
  readModelConfigFromDisk: () => ({ keys: [] }),
  readUserPreferencesFromDisk: () => ({}),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  nativeDialoguePorts: {},
  prepareOrdinaryAuthorRunPlan: f.plan,
  readSessionPresentationHistory: vi.fn(),
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: () => ({ assertCurrent: f.assertCurrent }),
}));
vi.mock('../main/ipc/workbenchRecallService', () => ({
  workbenchRecallService: { attachments: f.validate },
}));
import { registerAgentIpc, getProjectActiveRuns } from '../main/ipc/agentIpc';
import { allowPath } from '../main/core/pathGuard';
registerAgentIpc(() => ({ webContents: { send: f.send } }) as unknown as BrowserWindow);
beforeEach(() => {
  vi.clearAllMocks();
  const projectPath = mkdtempSync(path.join(tmpdir(), 'recall-ipc-admission-'));
  allowPath(projectPath);
  f.session = { id: 'actual-session', projectPath, agentName: 'writer' };
  f.stream.mockResolvedValue(undefined);
  f.abort.mockResolvedValue(true);
  f.plan.mockReturnValue(undefined);
});
const operand = { type: 'selection', id: 'chip', recallEvidence: { invalid: true } };
const mainFrame = { isDestroyed: () => false },
  mainEvent = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
it.each(['evidence-source-changed', 'recall-attachment-foreign-session'])(
  'returns an exact no-admission rejection for %s, releases gate/controller, and performs zero runtime/model work',
  async (reason) => {
    let signal: AbortSignal | undefined;
    f.validate.mockImplementation(async (_p, _s, _a, abort) => {
      signal = abort;
      throw new Error(reason);
    });
    const result = await f.handlers.get('agent:stream-message')!(mainEvent, {
      sessionId: f.session!.id,
      content: 'Unsent words',
      attachments: [operand],
    });
    expect(result).toEqual({
      status: 'rejected',
      code: 'recall_evidence_rejected',
      admission: 'not-started',
      reason,
      projectPath: f.session!.projectPath,
    });
    expect(f.stream).not.toHaveBeenCalled();
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(getProjectActiveRuns().size).toBe(0);
    await f.handlers.get('agent:abort-run')!(mainEvent, f.session!.id);
    expect(signal?.aborted).toBe(false);
  },
);
it('only passes host-replaced attachments to runtime and retains ordinary post-admission errors', async () => {
  const validated = [{ type: 'selection', id: 'chip', text: 'host quote' }];
  f.validate.mockResolvedValue(validated);
  f.stream.mockRejectedValue(new Error('runtime-after-admission'));
  const result = await f.handlers.get('agent:stream-message')!(mainEvent, {
    sessionId: f.session!.id,
    content: 'User wording unchanged',
    attachments: [operand],
  });
  expect(f.stream).toHaveBeenCalledWith(
    expect.objectContaining({ content: 'User wording unchanged', attachments: validated }),
  );
  expect(result).toEqual({ status: 'error', message: 'runtime-after-admission' });
  expect(result).not.toHaveProperty('admission');
  expect(f.send).toHaveBeenCalledWith(
    'agent:stream-event',
    expect.objectContaining({ type: 'error' }),
  );
  expect(getProjectActiveRuns().size).toBe(0);
});
