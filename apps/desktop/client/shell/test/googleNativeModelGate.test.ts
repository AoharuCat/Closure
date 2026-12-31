import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STUDIO_COMMUNITY_COMMIT,
  type GoogleConnection,
  type ModelCapability,
  type ModelProtocol,
  type ModelRef,
  type PiNativeTurnInput,
  type PiNativeTurnResult,
  type ResolvedModel,
} from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  resolved: new Map<string, ResolvedModel>(),
  fetch: vi.fn(),
}));

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')
    >();
  return {
    ...actual,
    resolveModel: (ref: ModelRef): ResolvedModel => {
      const resolved = state.resolved.get(`${ref.keyId}:${ref.modelId}`);
      if (!resolved)
        throw new actual.ModelResolutionError(`unscripted model ${ref.keyId}:${ref.modelId}`);
      return resolved;
    },
  };
});

vi.mock('@closure/pi-runtime-host/runtime/piDurable/googleCredentials', () => ({
  resolveSelectedGoogleAuth: () => ({
    accessToken: 'synthetic-vertex-adc-token',
    assertDispatchCurrent: () => undefined,
    assertCurrent: () => undefined,
  }),
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerHostElectronNetApis } from '@closure/shell-core/core/hostNetPort';
import { setGenerationUsageSink } from '@closure/model-protocols';

const root = mkdtempSync(join(tmpdir(), 'google-native-model-gate-'));
allowPath(root);
_setModelConfigDirForTest(join(root, 'model-config'));
const hosts: ClosureDialogueHost[] = [];

const developerConnection: GoogleConnection = {
  channel: 'gemini-developer',
  identity: 'synthetic-developer@example.invalid',
};
const vertexConnection: GoogleConnection = {
  channel: 'vertex',
  identity: 'synthetic-vertex@example.invalid',
  project: 'synthetic-project',
  location: 'global',
  credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
};
const studioConnection: GoogleConnection = {
  channel: 'studio-web',
  identity: 'synthetic-studio@example.invalid',
};
const STUDIO_BASE_URL = 'http://127.0.0.1:9187/v1beta';
const qualifiedStudioConnection: GoogleConnection = {
  channel: 'studio-web',
  identity: 'synthetic-studio@example.invalid',
  qualification: {
    implementation: 'CLIProxyAPI-aistudio',
    commit: STUDIO_COMMUNITY_COMMIT,
    endpoint: STUDIO_BASE_URL,
    identity: 'synthetic-studio@example.invalid',
    evidenceId: 'synthetic-native-wire-contract',
    verifiedAt: '2026-10-31T00:00:00Z',
    nativeTools: true,
    thoughtSignatures: true,
    finalUsage: true,
    finishReasons: true,
    safetyTransmission: true,
    fullCompressedHistory: true,
    statelessNewSession: true,
    cancel: true,
    noAutomaticRetry: true,
    noAccountOrBillingSwitch: true,
    outputLimit: true,
    jsonResponse: true,
  },
};

const DEVELOPER_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_BASE_URL =
  'https://aiplatform.googleapis.com/v1/projects/synthetic-project/locations/global/publishers/google';

function googleDeveloper(modelId: string): ResolvedModel {
  return {
    keyId: 'google-dev',
    modelId,
    protocol: 'google-generative-ai',
    google: developerConnection,
    baseUrl: DEVELOPER_BASE_URL,
    apiKey: 'synthetic-google-key',
    capability: 'text',
  };
}

function googleVertex(modelId: string): ResolvedModel {
  return {
    keyId: 'google-vertex',
    modelId,
    protocol: 'google-vertex',
    google: vertexConnection,
    baseUrl: VERTEX_BASE_URL,
    apiKey: '',
    capability: 'text',
  };
}

function googleStudio(modelId: string, qualified: boolean): ResolvedModel {
  return {
    keyId: qualified ? 'google-studio-qualified' : 'google-studio-unqualified',
    modelId,
    protocol: 'google-studio',
    google: qualified ? qualifiedStudioConnection : studioConnection,
    baseUrl: STUDIO_BASE_URL,
    apiKey: 'synthetic-studio-key',
    capability: 'text',
  };
}

function genericModel(
  keyId: string,
  modelId: string,
  protocol: ModelProtocol,
  google?: GoogleConnection,
  capability: ModelCapability = 'text',
): ResolvedModel {
  return {
    keyId,
    modelId,
    protocol,
    ...(google ? { google } : {}),
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'synthetic-key',
    capability,
  };
}

function register(resolved: ResolvedModel): ModelRef {
  const ref = { keyId: resolved.keyId, modelId: resolved.modelId };
  state.resolved.set(`${ref.keyId}:${ref.modelId}`, resolved);
  return ref;
}

function lookup(ref: ModelRef): ResolvedModel {
  const resolved = state.resolved.get(`${ref.keyId}:${ref.modelId}`);
  if (!resolved) throw new Error(`unscripted model ${ref.keyId}:${ref.modelId}`);
  return resolved;
}

const developerModelIds = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'GEMINI-4-NEON',
  'gemini-4-Hydrogen-Pro',
  'gemini-4-neon-pro',
  'gemini-4-carbon-flash',
];

beforeAll(() => {
  registerHostElectronNetApis({
    net: {
      fetch: (input, init) => state.fetch(input, init) as Promise<Response>,
    },
  });
});

afterEach(async () => {
  state.fetch.mockReset();
  state.resolved.clear();
  setGenerationUsageSink(undefined);
  while (hosts.length) await hosts.pop()!.close();
});

afterAll(() => {
  registerHostElectronNetApis(null);
  _setModelConfigDirForTest(null);
  revokePath(root);
  rmSync(root, { recursive: true, force: true });
});

describe('Google Gemini Developer native admission through both host gates', () => {
  it.each(developerModelIds)(
    'registry gate admits google-generative-ai on Gemini Developer for %s without registry entries',
    async (modelId) => {
      const ref = register(googleDeveloper(modelId));
      expect(await nativeDialoguePorts.supportsNativeModel(ref)).toBe(true);
    },
  );

  it('host gate admits google-generative-ai on Gemini Developer for all Gemini 4 ids and case/variant forms', async () => {
    const projectPath = join(root, 'gate-admits-developer');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);
    for (const modelId of developerModelIds) {
      const ref = register(googleDeveloper(modelId));
      expect(await host.ports.supportsNativeModel(ref), modelId).toBe(true);
    }
  });

  it('both gates admit Vertex and Studio native text models when protocol matches channel', async () => {
    const projectPath = join(root, 'gate-admits-vertex-studio');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const vertexRef = register(googleVertex('gemini-4-neon'));
    const studioRef = register(googleStudio('gemini-4-carbon', true));
    expect(await nativeDialoguePorts.supportsNativeModel(vertexRef)).toBe(true);
    expect(await host.ports.supportsNativeModel(vertexRef)).toBe(true);
    expect(await nativeDialoguePorts.supportsNativeModel(studioRef)).toBe(true);
    expect(await host.ports.supportsNativeModel(studioRef)).toBe(true);
  });

  it('both gates reject mismatched channel, missing channel, non-text Google capability, and CLI protocols', async () => {
    const projectPath = join(root, 'gate-refusals');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const refusals: Array<{ label: string; resolved: ResolvedModel }> = [
      {
        label: 'google-generative-ai paired with vertex channel',
        resolved: genericModel(
          'google-dev',
          'gemini-4-neon',
          'google-generative-ai',
          vertexConnection,
        ),
      },
      {
        label: 'google-generative-ai paired with studio-web channel',
        resolved: genericModel(
          'google-dev',
          'gemini-4-hydrogen',
          'google-generative-ai',
          studioConnection,
        ),
      },
      {
        label: 'google-generative-ai without google connection',
        resolved: genericModel('google-dev', 'gemini-4-carbon', 'google-generative-ai'),
      },
      {
        label: 'google-vertex paired with developer channel',
        resolved: genericModel(
          'google-vertex',
          'gemini-4-neon',
          'google-vertex',
          developerConnection,
        ),
      },
      {
        label: 'google-studio paired with vertex channel',
        resolved: genericModel(
          'google-studio',
          'gemini-4-carbon',
          'google-studio',
          vertexConnection,
        ),
      },
      {
        label: 'google-generative-ai embedding capability',
        resolved: genericModel(
          'google-embed',
          'gemini-embedding-001',
          'google-generative-ai',
          developerConnection,
          'embedding',
        ),
      },
      {
        label: 'google-vertex image capability',
        resolved: genericModel(
          'google-img',
          'imagen-4',
          'google-vertex',
          vertexConnection,
          'image',
        ),
      },
      {
        label: 'antigravity CLI',
        resolved: genericModel('agy', 'gemini-4-neon', 'antigravity-cli'),
      },
      {
        label: 'claude-code CLI',
        resolved: genericModel('claude', 'gemini-4-neon', 'claude-code-cli'),
      },
      {
        label: 'unknown protocol',
        resolved: genericModel(
          'unknown',
          'gemini-4-neon',
          'future-protocol' as ModelProtocol,
          developerConnection,
        ),
      },
    ];

    for (const { label, resolved } of refusals) {
      const ref = register(resolved);
      expect(await nativeDialoguePorts.supportsNativeModel(ref), `registry ${label}`).toBe(false);
      expect(await host.ports.supportsNativeModel(ref), `host ${label}`).toBe(false);
    }

    const recorded = state.fetch;
    expect(recorded).not.toHaveBeenCalled();
  });

  it('preserves existing openai-compatible, anthropic-compatible and openai-chatgpt behavior', async () => {
    const projectPath = join(root, 'gate-existing');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const openai = register(genericModel('openai', 'gpt-x', 'openai-compatible'));
    const anthropic = register(genericModel('anthropic', 'claude-x', 'anthropic-compatible'));
    const unregisteredPlan = register({
      ...genericModel('plan', 'gpt-6.1-sol', 'openai-chatgpt'),
      baseUrl: '',
      apiKey: '',
    });
    const malformedPlan = register(genericModel('plan-bad', 'gpt-6.1-sol', 'openai-chatgpt'));

    expect(await nativeDialoguePorts.supportsNativeModel(openai)).toBe(true);
    expect(await nativeDialoguePorts.supportsNativeModel(anthropic)).toBe(true);
    expect(await nativeDialoguePorts.supportsNativeModel(unregisteredPlan)).toBe(true);
    expect(await nativeDialoguePorts.supportsNativeModel(malformedPlan)).toBe(false);
    // A fresh gateway without prepareChatgptPlan keeps its stricter host gate.
    expect(await host.ports.supportsNativeModel(unregisteredPlan)).toBe(false);
    expect(await host.ports.supportsNativeModel(malformedPlan)).toBe(false);
    expect(await host.ports.supportsNativeModel(openai)).toBe(true);
    expect(await host.ports.supportsNativeModel(anthropic)).toBe(true);
    expect(await host.ports.supportsExternalModel?.(openai)).toBe(false);
  });

  it('keeps Google Developer models outside the external CLI gate', async () => {
    const ref = register(googleDeveloper('gemini-4-neon'));
    expect(await nativeDialoguePorts.supportsExternalModel?.(ref)).toBe(false);
  });

  it('runs an actual Google Developer native tool call → execute → result → final answer loop', async () => {
    const ref = register(googleDeveloper('gemini-4-neon'));
    const projectPath = join(root, 'google-native-tool-loop');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const toolSignature = Buffer.from('synthetic-tool-signature').toString('base64');
    const usage = {
      promptTokenCount: 11,
      candidatesTokenCount: 7,
      totalTokenCount: 18,
    };
    const chunk = (parts: Record<string, unknown>[], finishReason: string) => ({
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }],
      usageMetadata: usage,
    });
    const sse = (rows: unknown[]) =>
      new Response(rows.map((row) => `data: ${JSON.stringify(row)}\n\n`).join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });

    const bodies: Record<string, unknown>[] = [];
    state.fetch.mockImplementation(async (input: unknown, init?: { body?: unknown }) => {
      const raw =
        input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
      expect(raw).toBe(`${DEVELOPER_BASE_URL}/models/gemini-4-neon:streamGenerateContent?alt=sse`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return sse([
          chunk(
            [
              {
                functionCall: {
                  id: 'google-call-1',
                  name: 'lookup',
                  args: { value: '中文' },
                },
                thoughtSignature: toolSignature,
              },
            ],
            'STOP',
          ),
        ]);
      }
      return sse([chunk([{ text: 'Google 原生工具闭环完成。' }], 'STOP')]);
    });

    const executed: unknown[] = [];
    const events: unknown[] = [];
    const input: PiNativeTurnInput = {
      projectPath,
      sessionId: 'google-tool-loop',
      requestId: 'google-tool-loop-1',
      modelRef: ref,
      userContent: '请调用工具后回答',
      thinkingLevel: 'medium',
      permissionMode: 'default',
      tools: [
        {
          id: 'lookup',
          description: 'Read admitted data',
          parametersJson: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
            additionalProperties: false,
          },
        },
      ],
      abort: new AbortController().signal,
      onEvent: (event) => {
        events.push(event);
      },
    };

    const result: PiNativeTurnResult = await host.ports.runNativeTurn(input, async (call) => {
      executed.push(call);
      return { output: '本地工具结果: 42', isError: false };
    });

    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({ toolName: 'lookup' });
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[0])).toContain('lookup');
    expect(JSON.stringify(bodies[1])).toContain('本地工具结果: 42');
    expect(JSON.stringify(bodies[1])).toContain(toolSignature);
    expect(JSON.stringify(events)).toContain('Google 原生工具闭环完成');
  });

  it.each([
    {
      name: 'Google Vertex (ADC)',
      model: () => googleVertex('gemini-4-neon'),
      expectedUrl: `${VERTEX_BASE_URL}/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      answer: 'Vertex 原生工具闭环完成。',
    },
    {
      name: 'qualified Google Studio',
      model: () => googleStudio('gemini-4-hydrogen', true),
      expectedUrl: `${STUDIO_BASE_URL}/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`,
      answer: 'Studio 原生工具闭环完成。',
    },
  ])('runs a full native tool-call loop on $name', async ({ model, expectedUrl, answer }) => {
    const resolvedModel = model();
    const ref = register(resolvedModel);
    const projectPath = join(root, `loop-${resolvedModel.keyId}`);
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const toolSignature = Buffer.from(`sig-${resolvedModel.keyId}`).toString('base64');
    const usage = { promptTokenCount: 10, candidatesTokenCount: 6, totalTokenCount: 16 };
    const chunk = (parts: Record<string, unknown>[], finishReason: string) => ({
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }],
      usageMetadata: usage,
    });
    const sse = (rows: unknown[]) =>
      new Response(rows.map((row) => `data: ${JSON.stringify(row)}\n\n`).join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });

    const bodies: Record<string, unknown>[] = [];
    state.fetch.mockImplementation(async (input: unknown, init?: { body?: unknown }) => {
      const raw =
        input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
      expect(raw).toBe(expectedUrl);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return sse([
          chunk(
            [
              {
                functionCall: { id: 'call-1', name: 'lookup', args: { value: '测试' } },
                thoughtSignature: toolSignature,
              },
            ],
            'STOP',
          ),
        ]);
      }
      return sse([chunk([{ text: answer }], 'STOP')]);
    });

    const executed: unknown[] = [];
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: `session-${resolvedModel.keyId}`,
        requestId: `req-${resolvedModel.keyId}`,
        modelRef: ref,
        userContent: '请调用工具后回答',
        thinkingLevel: 'medium',
        permissionMode: 'default',
        tools: [
          {
            id: 'lookup',
            description: 'Read admitted data',
            parametersJson: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value'],
              additionalProperties: false,
            },
          },
        ],
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        executed.push(call);
        return { output: '工具结果: OK', isError: false };
      },
    );

    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(executed).toHaveLength(1);
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1])).toContain('工具结果: OK');
    expect(JSON.stringify(bodies[1])).toContain(toolSignature);
  });

  it('fails closed for unqualified google-studio with google-studio-native-capabilities-unverified', async () => {
    const ref = register(googleStudio('gemini-4-carbon', false));
    const projectPath = join(root, 'studio-unqualified-fail-closed');
    const host = await openClosureDialogueHost({ projectPath, resolveExternalModel: lookup });
    hosts.push(host);

    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'studio-unqualified',
        requestId: 'studio-unqualified-1',
        modelRef: ref,
        userContent: 'hello',
        thinkingLevel: 'medium',
        permissionMode: 'default',
        tools: [],
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => ({ output: '', isError: false }),
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error).toContain('google-studio-native-capabilities-unverified');
    }
    expect(state.fetch).not.toHaveBeenCalled();
  });
});
