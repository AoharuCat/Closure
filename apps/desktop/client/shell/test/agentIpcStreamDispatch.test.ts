import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts } from '@closure/shared-contracts';

const { handle, logger, rawGenerate, rawStream, resolveModel, createRuntime, registerCodexLogin } =
  vi.hoisted(() => ({
    handle: vi.fn(),
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    rawGenerate: vi.fn(),
    rawStream: vi.fn(),
    resolveModel: vi.fn(),
    createRuntime: vi.fn(),
    registerCodexLogin: vi.fn(),
  }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('../main/logger', () => ({ getLogger: () => logger }));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: registerCodexLogin }));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  createWorkflowRuntime: createRuntime,
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel,
  resolveDefaultNativeModelRef: () => ({ keyId: 'key-a', modelId: 'model-a' }),
  enrichSlotAssignment: (assignment: unknown) => assignment,
  handleGenerateText: rawGenerate,
  handleGenerateTextStream: rawStream,
}));

import { generate } from '@closure/desktop-agent';
import type { GenerationDelta, SessionMessage } from '@closure/desktop-agent';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import { __getAgentImagePartsCoreForTest } from '../main/ipc/agentImageParts';
import { prepareOriginalVisionImage, prepareVisionImage } from '../main/research/visionAnalysis';
import { __setNativeRoutingPortsForTest } from '../main/runtime/piDurable/nativeOneShotRouting';

const nativeRun = vi.fn();
const supports = vi.fn();
const messages: SessionMessage[] = [
  { id: 'message-1', role: 'user', content: 'hello', createdAt: 1 },
];
let installedPorts: NativeDialoguePorts;

beforeAll(() => {
  vi.stubEnv('ORISON_PI_DIALOGUE', undefined);
  createRuntime.mockReturnValue({
    getSession: (id: string) =>
      id === 'session-1' ? { projectPath: 'qualified-project' } : undefined,
  });
  registerAgentIpc(() => null);
  installedPorts = createRuntime.mock.calls[0][0].nativeDialogue;
});
afterAll(() => vi.unstubAllEnvs());
beforeEach(() => {
  rawGenerate.mockClear();
  rawStream.mockClear();
  resolveModel
    .mockReset()
    .mockReturnValue({ keyId: 'key-a', modelId: 'model-a', protocol: 'anthropic' });
  nativeRun.mockReset().mockResolvedValue({
    content: 'native answer',
    modelRef: { keyId: 'key-a', modelId: 'model-a' },
    nativeEntryId: 'entry-1',
    replayed: false,
    finishReason: 'stop',
  });
  supports.mockReset().mockResolvedValue(true);
  __setNativeRoutingPortsForTest({
    supportsNativeModel: supports,
    runNativeOneShot: nativeRun,
  } as unknown as NativeDialoguePorts);
});
afterEach(() => {
  expect(rawGenerate).not.toHaveBeenCalled();
  expect(rawStream).not.toHaveBeenCalled();
  __setNativeRoutingPortsForTest(undefined);
});

describe('agent native-default installation and generate seam', () => {
  it('keeps image sign-in lazy during registerAgentIpc', () => {
    expect(registerCodexLogin).toHaveBeenCalledOnce();
    // The Electron double has no app.getPath: eagerly resolving the getter
    // would already have failed in the real registerAgentIpc call above.
  });
  it('injects native dialogue for an unset installation selector without opening a host', async () => {
    expect(installedPorts).toBeDefined();
    await expect(installedPorts.isProjectNativeActive('qualified-project')).resolves.toBe(true);
    expect(nativeRun).not.toHaveBeenCalled();
  });
  it.each([undefined, 'dialogue', 'background'] as const)(
    'agent lane %s preserves the interactive default and explicit lane',
    async (lane) => {
      await generate(messages, 'system', [], new AbortController().signal, {
        sessionId: 'session-1',
        ...(lane !== undefined ? { lane } : {}),
      });
      expect(nativeRun).toHaveBeenCalledOnce();
      expect(nativeRun.mock.calls[0][0].origin).toEqual({
        sessionId: 'session-1',
        lane: lane ?? 'dialogue',
      });
    },
  );
  it('streaming uses one native call and preserves the signal, source and delta callback', async () => {
    nativeRun.mockImplementationOnce(async (input) => {
      input.onGenerationDelta({ type: 'text', delta: 'native answer' });
      return {
        content: 'native answer',
        modelRef: { keyId: 'key-a', modelId: 'model-a' },
        nativeEntryId: 'entry-1',
        replayed: false,
        finishReason: 'stop',
      };
    });
    const signal = new AbortController().signal;
    const received: GenerationDelta[] = [];
    const result = await generate(messages, 'system', [], signal, {
      sessionId: 'session-1',
      lane: 'background',
      onDelta: (delta) => received.push(delta),
    });
    expect(nativeRun).toHaveBeenCalledOnce();
    expect(nativeRun.mock.calls[0][0]).toMatchObject({
      projectPath: 'qualified-project',
      systemPrompt: 'system',
      userContent: 'hello',
      abort: signal,
      origin: { sessionId: 'session-1', lane: 'background' },
    });
    expect(received).toEqual([{ type: 'text', delta: 'native answer' }]);
    expect(result).toMatchObject({ content: 'native answer', finishReason: 'stop' });
  });
  it('nonstreaming uses the same native path with the admitted fallback chain', async () => {
    const fallbacks = [{ ref: { keyId: 'key-b', modelId: 'model-b' } }];
    await generate(messages, 'system', [], new AbortController().signal, {
      sessionId: 'session-1',
      fallbacks,
    });
    expect(nativeRun).toHaveBeenCalledOnce();
    expect(nativeRun.mock.calls[0][0].fallbacks).toEqual(fallbacks);
    expect(nativeRun.mock.calls[0][0].onDelta).toBeUndefined();
    expect(nativeRun.mock.calls[0][0].generation.responseMode).toBe('json');
  });
  it.each([undefined, 'missing-session'])(
    'unassociated session %s refuses before native/provider dispatch',
    async (sessionId) => {
      await expect(
        generate(messages, 'system', [], new AbortController().signal, { sessionId }),
      ).rejects.toThrow('session-project-unassociated');
      expect(nativeRun).not.toHaveBeenCalled();
    },
  );
  it('malformed image reference refuses before native/provider dispatch', async () => {
    const withImage: SessionMessage[] = [
      {
        ...messages[0],
        images: [
          {
            path: 'inbox/image.png',
            b64hash: 'sha-1',
            name: 'image.png',
            projectPath: 'qualified-project',
          },
        ],
      },
    ];
    await expect(
      generate(withImage, 'system', [], new AbortController().signal, { sessionId: 'session-1' }),
    ).rejects.toThrow('request-shape-unsupported');
    expect(nativeRun).not.toHaveBeenCalled();
  });
  it('custom thinking is preserved in native canonical generation controls', async () => {
    await generate(messages, 'system', [], new AbortController().signal, {
      sessionId: 'session-1',
      thinking: { level: 'custom', custom: '1024' },
    });
    expect(nativeRun.mock.calls[0][0].generation.thinking).toEqual({
      level: 'custom',
      custom: '1024',
    });
  });
  it('malformed fallback is rejected by the existing schema before dispatch', async () => {
    await expect(
      generate(messages, 'system', [], new AbortController().signal, {
        sessionId: 'session-1',
        fallbacks: [
          { ref: { keyId: 'key-b', modelId: 'model-b' }, thinking: { level: 'bogus' as never } },
        ],
      }),
    ).rejects.toThrow('schema validation');
    expect(nativeRun).not.toHaveBeenCalled();
  });
  it('unsupported production capability throws before the embedded caller can select its fallback', async () => {
    resolveModel.mockReturnValue({
      keyId: 'key-cli',
      modelId: 'model-cli',
      protocol: 'antigravity-cli',
    });
    const modelRef = { keyId: 'key-cli', modelId: 'model-cli' };
    expect(await installedPorts.supportsNativeModel(modelRef)).toBe(false);
    __setNativeRoutingPortsForTest({
      supportsNativeModel: installedPorts.supportsNativeModel,
      supportsExternalModel: async () => false,
      runNativeOneShot: nativeRun,
    } as unknown as NativeDialoguePorts);
    await expect(
      generate(messages, 'system', [], new AbortController().signal, {
        sessionId: 'session-1',
        modelRef,
        fallbacks: [{ ref: { keyId: 'key-b', modelId: 'model-b' } }],
      }),
    ).rejects.toMatchObject({
      name: 'ProtocolNotImplementedError',
      message: expect.stringContaining('model-unsupported'),
    });
    expect(nativeRun).not.toHaveBeenCalled();
  });
  it('production model resolution failure remains visible before dispatch', async () => {
    const error = new Error('ModelResolutionError: no enabled keys');
    resolveModel.mockImplementation(() => {
      throw error;
    });
    await expect(installedPorts.supportsNativeModel(undefined)).rejects.toBe(error);
    expect(nativeRun).not.toHaveBeenCalled();
  });
  it('native execution failure is propagated without paid replay', async () => {
    const error = new Error('native execution refused');
    nativeRun.mockRejectedValue(error);
    await expect(
      generate(messages, 'system', [], new AbortController().signal, { sessionId: 'session-1' }),
    ).rejects.toBe(error);
    expect(nativeRun).toHaveBeenCalledOnce();
  });
  it('keeps the existing image preparation core installed', () => {
    expect(__getAgentImagePartsCoreForTest()?.prepareImage).toBe(prepareVisionImage);
    expect(__getAgentImagePartsCoreForTest()?.prepareOriginalImage).toBe(
      prepareOriginalVisionImage,
    );
  });
});
