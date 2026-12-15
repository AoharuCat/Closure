import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts, TextGenerationRequest } from '@closure/shared-contracts';

const { handle, ensureHost, oauthListener, senderProject, resolveModel } = vi.hoisted(() => ({
  handle: vi.fn(),
  ensureHost: vi.fn(),
  oauthListener: vi.fn(),
  senderProject: vi.fn(),
  resolveModel: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle }, BrowserWindow: { getAllWindows: vi.fn() } }));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  ensureDialogueHost: ensureHost,
  setMcpOAuthRedirectListener: oauthListener,
  nativeDialoguePorts: {},
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: senderProject }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({ resolveModel }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));

import { registerMcpEntryIpc } from '../main/ipc/mcpEntryIpc';
import { registerResearchAuthorIpc } from '../main/ipc/researchAuthorIpc';
import { isProjectNativeActive } from '../main/runtime/piDurable/nativeActivation';
import {
  __setNativeRoutingPortsForTest,
  runRoutedHostContextOneShot,
} from '../main/runtime/piDurable/nativeOneShotRouting';

const CHANNELS = [
  'mcp:servers',
  'mcp:discover-external-configs',
  'research-author:detail',
  'research-author:stage',
  'research-author:decide',
  'research-author:apply',
  'research-author:session-pending',
  'research-author:revise-choices',
  'research-author:repair-index',
  'research-author:latest-producer-proposals',
];
const request = (): TextGenerationRequest => ({
  model: 'model-a',
  messages: [{ role: 'user', content: 'hello' }],
});
const nativeRun = vi.fn();
const supports = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ORISON_PI_DIALOGUE', undefined);
  senderProject.mockImplementation((id: number) => (id === 17 ? 'qualified-project' : undefined));
  resolveModel.mockReturnValue({ keyId: 'key-a', modelId: 'model-a', protocol: 'anthropic' });
  supports.mockResolvedValue(true);
  nativeRun.mockResolvedValue({
    content: 'native answer',
    modelRef: { keyId: 'key-a', modelId: 'model-a' },
    nativeEntryId: 'entry-a',
    replayed: false,
  });
  __setNativeRoutingPortsForTest({
    supportsNativeModel: supports,
    runNativeOneShot: nativeRun,
  } as unknown as NativeDialoguePorts);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('provider I/O is forbidden');
    }),
  );
});
afterEach(() => {
  __setNativeRoutingPortsForTest(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('normal native entry', () => {
  it.each([undefined, 'legacy', 'off', 'native'])(
    'registers all current MCP/research channels with selector %s and zero effects',
    async (selector) => {
      vi.stubEnv('ORISON_PI_DIALOGUE', selector);
      registerMcpEntryIpc();
      registerResearchAuthorIpc();
      expect(handle.mock.calls.map(([name]) => name).sort()).toEqual([...CHANNELS].sort());
      expect(new Set(handle.mock.calls.map(([name]) => name)).size).toBe(CHANNELS.length);
      expect(ensureHost).not.toHaveBeenCalled();
      expect(nativeRun).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      await expect(isProjectNativeActive('qualified-project')).resolves.toBe(true);
    },
  );

  it('routes only the registered sender project without an activation marker', async () => {
    const result = await runRoutedHostContextOneShot(
      { ref: { keyId: 'key-a', modelId: 'model-a' }, request: request() },
      17,
    );
    expect(result).toMatchObject({ model: 'model-a', text: 'native answer' });
    expect(nativeRun).toHaveBeenCalledOnce();
    expect(nativeRun.mock.calls[0][0]).toMatchObject({
      projectPath: 'qualified-project',
      source: 'renderer-generate',
    });
    expect(senderProject).toHaveBeenCalledWith(17);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, 99])(
    'unassociated sender %s refuses before model/native/provider dispatch',
    async (sender) => {
      await expect(
        runRoutedHostContextOneShot(
          { ref: { keyId: 'key-a', modelId: 'model-a' }, request: request() },
          sender,
        ),
      ).rejects.toThrow('no trusted sender/project host context');
      expect(resolveModel).not.toHaveBeenCalled();
      expect(nativeRun).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    { messages: [{ role: 'assistant', content: 'no current user' }] },
    { messages: [{ role: 'user', content: [{ type: 'audio', data: 'unsupported shape' }] }] },
    { tools: [{ type: 'function', function: { name: 'tool', parameters: {} } }] },
  ])(
    'unsupported request shape refuses before model/native/provider dispatch: %j',
    async (override) => {
      const input = { ...request(), ...override } as TextGenerationRequest;
      await expect(
        runRoutedHostContextOneShot(
          { ref: { keyId: 'key-a', modelId: 'model-a' }, request: input },
          17,
        ),
      ).rejects.toMatchObject({
        name: 'ProtocolNotImplementedError',
        message: 'pi one-shot: request-shape-unsupported',
      });
      expect(resolveModel).not.toHaveBeenCalled();
      expect(nativeRun).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('supported HTTP custom thinking reaches the native carrier unchanged, with no raw provider dispatch', async () => {
    const input = {
      ...request(),
      thinking: { level: 'custom', custom: '1024' },
    } as TextGenerationRequest;
    await expect(
      runRoutedHostContextOneShot(
        { ref: { keyId: 'key-a', modelId: 'model-a' }, request: input },
        17,
      ),
    ).resolves.toMatchObject({ text: 'native answer' });
    expect(resolveModel).toHaveBeenCalledOnce();
    expect(nativeRun).toHaveBeenCalledOnce();
    expect(nativeRun.mock.calls[0][0].generation.thinking).toEqual(input.thinking);
    expect(fetch).not.toHaveBeenCalled();
  });
});
