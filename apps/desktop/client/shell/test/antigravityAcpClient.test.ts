import {
  agent,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type InitializeRequest,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AntigravityAcpClient,
  AntigravityAcpConnectionRouter,
  type DisqualifiedAcpToolCallEvent,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import * as acpDiagnostics from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import {
  AntigravityAcpInputTransferError,
  assertQualifiedAcpInputTransfer,
  QUALIFIED_INPUT_TRANSFER_BYTES,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { acpAgent, acpMemoryWire, deferred } from './antigravityAcpFixture';

const signal = () => new AbortController().signal;
const legacyModelParams = z.object({ sessionId: z.string(), modelId: z.string() });

function observeEmptyAck(
  input: ReadableStream<Uint8Array>,
  ack: ReturnType<typeof deferred<void>>,
) {
  return input.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        const frame = JSON.parse(Buffer.from(bytes).toString('utf8'));
        controller.enqueue(bytes);
        if (frame.id !== undefined && frame.result && Object.keys(frame.result).length === 0)
          ack.resolve();
      },
    }),
  );
}

// Sanitized official CLI 1.5.3 session/new shape: exact variants are separate
// from the public family and thought selectors. No live account is used here.
function officialSession() {
  return {
    sessionId: 'synthetic-session',
    models: {
      currentModelId: 'gemini-4-argon-medium',
      availableModels: [
        'gemini-4-argon-medium',
        'gemini-4-argon-high',
        'gemini-4-argon-low',
        'gemini-3.8-flash-high',
        'gemini-3.8-flash-medium',
        'gemini-3.8-flash-low',
        'claude-opus-5-5-low',
        'claude-opus-5-5-medium',
        'claude-opus-5-5-high',
        'claude-sonnet-5-5-low',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-5-5-high',
        'gpt-oss-120b-medium',
      ].map((modelId) => ({ modelId, name: modelId })),
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: 'gemini-4-argon',
        options: [
          'gemini-4-argon',
          'gemini-3.8-flash',
          'claude-opus-5-5',
          'claude-sonnet-5-5',
          'gpt-oss-120b-medium',
        ].map((value) => ({ value, name: value })),
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select' as const,
        currentValue: 'medium',
        options: ['low', 'medium', 'high'].map((value) => ({ value, name: value })),
      },
    ],
  };
}

async function updateConfig(
  wire: ReturnType<typeof acpMemoryWire>,
  configOptions: SessionConfigOption[],
  sessionId = 'synthetic-session',
) {
  await wire.connection.client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
  // The following permission round trip fences the preceding synchronous
  // notification handler on the actual SDK wire, without sleeps or prompts.
  await wire.connection.client.request(methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId: 'synthetic-notification-fence' },
    options: [{ optionId: 'no', name: 'Reject', kind: 'reject_once' }],
  });
}

describe('official ACP SDK 2.4 protocol v1 client', () => {
  it.each([
    ['before-ack', '1.5.3'],
    ['after-ack', '1.5.3'],
    ['before-ack', '1.5.5'],
    ['before-ack', '1.5.7'],
    ['before-ack', '1.5.8'],
    ['before-ack', '1.6.0'],
    ['before-ack', '2.0.0'],
  ] as const)(
    'acknowledges an advertised legacy High selection without inventing readback: %s (%s)',
    async (order, serverVersion) => {
      const session = officialSession(),
        ack = deferred<void>(),
        trace: string[] = [];
      const high = session.configOptions.map((option) =>
        option.id === 'thought_level' ? { ...option, currentValue: 'high' } : option,
      );
      const app = acpAgent(
        async () => {
          trace.push('prompt');
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: serverVersion },
          }),
          newSession: () => session,
        },
      ).onRequest('session/set_model', legacyModelParams, async ({ params }) => {
        trace.push('set_model');
        expect(params).toEqual({ sessionId: session.sessionId, modelId: 'gemini-4-argon-high' });
        if (order === 'before-ack') await updateConfig(wire, high);
        return {};
      });
      const wire = acpMemoryWire(app);
      const input = observeEmptyAck(wire.streams.input, ack);
      const client = new AntigravityAcpClient({ ...wire.streams, input }, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        const selecting = client.selectModel('gemini-4-argon-high', signal());
        if (order === 'after-ack') {
          await ack.promise;
          await expect(client.prompt([], signal())).rejects.toThrow('acp-spike-prompt-state');
          await expect(client.selectModel('gemini-4-argon-medium', signal())).rejects.toThrow(
            'acp-spike-session-state',
          );
          await updateConfig(wire, high);
        }
        expect(await selecting).toEqual({ selectedModelId: 'gemini-4-argon-high' });
        await updateConfig(wire, high); // Duplicate identity snapshot remains harmless.
        expect(await client.prompt([], signal())).toEqual({ stopReason: 'end_turn' });
        expect(trace).toEqual(['set_model', 'prompt']);
        const stopped = client.closed;
        await wire.connection.client.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: session.configOptions },
        });
        await stopped;
        expect(client.signal.reason).toMatchObject({ message: 'cli-acp-selected-model-changed' });
      } finally {
        client.close();
        wire.connection.close();
      }
    },
  );

  it.each(['unadvertised', 'duplicate-model', 'setter-error'] as const)(
    'refuses an unqualified legacy selection: %s',
    async (mode) => {
      const session = officialSession();
      if (mode === 'unadvertised')
        session.models.availableModels = session.models.availableModels.filter(
          (value) => value.modelId !== 'gemini-4-argon-high',
        );
      if (mode === 'duplicate-model')
        session.models.availableModels.push(session.models.availableModels[0]);
      let selections = 0,
        prompts = 0;
      const wire = acpMemoryWire(
        acpAgent(
          async () => {
            prompts++;
            return { stopReason: 'end_turn' };
          },
          {
            initialize: () => ({
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
            }),
            newSession: () => session,
          },
        ).onRequest('session/set_model', legacyModelParams, () => {
          selections++;
          throw new Error('synthetic-setter-error');
        }),
      );
      const client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        if (mode === 'setter-error')
          await expect(client.selectModel('gemini-4-argon-high', signal())).rejects.toMatchObject({
            code: -32603,
          });
        else
          await expect(client.selectModel('gemini-4-argon-high', signal())).rejects.toThrow(
            'cli-acp-selected-model-unavailable',
          );
        expect(selections).toBe(mode === 'setter-error' ? 1 : 0);
        expect(prompts).toBe(0);
      } finally {
        client.close();
        wire.connection.close();
      }
    },
  );

  it.each(['request', 'config-update'] as const)(
    'keeps original cancellation while waiting for legacy %s',
    async (phase) => {
      const entered = deferred<void>(),
        release = deferred<void>(),
        ack = deferred<void>(),
        abort = new AbortController();
      const cause = new DOMException('Synthetic selection cancellation', 'AbortError');
      const wire = acpMemoryWire(
        acpAgent(async () => ({ stopReason: 'end_turn' }), {
          initialize: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
          }),
          newSession: officialSession,
        }).onRequest('session/set_model', legacyModelParams, async () => {
          entered.resolve();
          if (phase === 'request') await release.promise;
          return {};
        }),
      );
      const client = new AntigravityAcpClient(
        { ...wire.streams, input: observeEmptyAck(wire.streams.input, ack) },
        () => {},
      );
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        const selecting = expect(
          client.selectModel('gemini-4-argon-high', abort.signal),
        ).rejects.toBe(cause);
        await (phase === 'request' ? entered.promise : ack.promise);
        abort.abort(cause);
        await selecting;
      } finally {
        release.resolve();
        client.close();
        wire.connection.close();
      }
    },
  );

  it.each(['duplicate-option', 'conflicting-update', 'exact-contradiction'] as const)(
    'refuses a conflicting legacy config confirmation: %s',
    async (mode) => {
      const session = officialSession();
      const high = session.configOptions.map((option) =>
        option.id === 'thought_level' ? { ...option, currentValue: 'high' } : option,
      );
      const wire = acpMemoryWire(
        acpAgent(async () => ({ stopReason: 'end_turn' }), {
          initialize: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
          }),
          newSession: () => session,
        }).onRequest('session/set_model', legacyModelParams, async () => {
          if (mode === 'duplicate-option') await updateConfig(wire, [...high, high[1]]);
          else if (mode === 'conflicting-update') {
            await updateConfig(wire, high);
            await updateConfig(wire, session.configOptions);
          } else
            await updateConfig(
              wire,
              high.map((option) =>
                option.id === 'model' ? { ...option, currentValue: 'gpt-oss-120b-medium' } : option,
              ),
            );
          return {};
        }),
      );
      const client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        await expect(client.selectModel('gemini-4-argon-high', signal())).rejects.toThrow(
          'cli-acp-model-selection-mismatch',
        );
      } finally {
        client.close();
        wire.connection.close();
      }
    },
  );

  it('confirms the exact advertised current variant with official family/thought selectors', async () => {
    const session = officialSession();
    const unexpectedRequests: string[] = [];
    let prompts = 0;
    const app = acpAgent(
      async () => {
        prompts++;
        return { stopReason: 'end_turn' };
      },
      { newSession: () => session },
    ).onRequest('*', ({ method }) => {
      unexpectedRequests.push(method);
      throw new Error('unexpected-model-mutation');
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      expect(
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal()),
      ).toMatchObject(session);
      expect(await client.selectModel('gemini-4-argon-medium', signal())).toEqual({
        selectedModelId: session.models.currentModelId,
        reportedModelId: session.models.currentModelId,
      });
      expect(await client.prompt([], signal())).toEqual({ stopReason: 'end_turn' });
      expect(prompts).toBe(1);
      expect(unexpectedRequests).toEqual([]); // No set_config_option or guessed session/set_model.
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it.each([
    { name: 'missing models', models: undefined },
    { name: 'null models', models: null },
    {
      name: 'missing current ID',
      models: { availableModels: [{ modelId: 'gemini-4-argon-medium' }] },
    },
    {
      name: 'malformed current ID',
      models: { currentModelId: 42, availableModels: [{ modelId: 'gemini-4-argon-medium' }] },
    },
    {
      name: 'empty current ID',
      models: { currentModelId: '', availableModels: [{ modelId: 'gemini-4-argon-medium' }] },
    },
    { name: 'missing advertised list', models: { currentModelId: 'gemini-4-argon-medium' } },
    {
      name: 'malformed advertised list',
      models: { currentModelId: 'gemini-4-argon-medium', availableModels: {} },
    },
    {
      name: 'malformed advertised entry',
      models: {
        currentModelId: 'gemini-4-argon-medium',
        availableModels: [{ modelId: 'gemini-4-argon-medium' }, { modelId: 42 }],
      },
    },
    {
      name: 'empty advertised list',
      models: { currentModelId: 'gemini-4-argon-medium', availableModels: [] },
    },
    {
      name: 'unadvertised current ID',
      models: {
        currentModelId: 'gemini-4-argon-medium',
        availableModels: [{ modelId: 'gemini-4-argon-high' }],
      },
    },
    {
      name: 'advertised but not current variant',
      models: {
        currentModelId: 'gemini-4-argon-high',
        availableModels: [{ modelId: 'gemini-4-argon-medium' }, { modelId: 'gemini-4-argon-high' }],
      },
    },
  ])('refuses current-variant confirmation without exact evidence: $name', async ({ models }) => {
    const session = { ...officialSession(), models };
    let prompts = 0;
    const unexpectedRequests: string[] = [];
    const app = acpAgent(
      async () => {
        prompts++;
        return { stopReason: 'end_turn' };
      },
      { newSession: () => session },
    ).onRequest('*', ({ method }) => {
      unexpectedRequests.push(method);
      throw new Error('unexpected-model-mutation');
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(client.selectModel('gemini-4-argon-medium', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
      expect(prompts).toBe(0);
      expect(unexpectedRequests).toEqual([]);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('refuses a non-current variant even when family and thought values appear to match it', async () => {
    const session = officialSession();
    session.configOptions[1].currentValue = 'high';
    const unexpectedRequests: string[] = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => session,
    }).onRequest('*', ({ method }) => {
      unexpectedRequests.push(method);
      throw new Error('unexpected-model-mutation');
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(client.selectModel('gemini-4-argon-high', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
      expect(unexpectedRequests).toEqual([]);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it.each([
    ['reported-current', 'model'],
    ['reported-current', 'thought_level'],
    ['reported-current', 'missing-thought'],
    ['reported-current', 'unrelated'],
    ['public-exact', 'model'],
    ['public-exact', 'thought_level'],
    ['public-exact', 'missing-thought'],
    ['public-exact', 'unrelated'],
  ] as const)(
    'guards confirmed model/thought values and tolerates unrelated changes: %s / %s',
    async (selection, mode) => {
      const session = officialSession();
      if (selection === 'public-exact') {
        session.configOptions[0] = {
          ...session.configOptions[0],
          currentValue: 'gemini-4-argon-medium',
          options: [{ value: 'gemini-4-argon-medium', name: 'Exact public model' }],
        };
      }
      const unrelated: SessionConfigOption = {
        id: 'verbosity',
        name: 'Verbosity',
        type: 'select',
        currentValue: 'brief',
        options: [
          { value: 'brief', name: 'Brief' },
          { value: 'verbose', name: 'Verbose' },
        ],
      };
      const done = deferred<void>(),
        observed = deferred<SessionUpdate>();
      const app = acpAgent(
        async ({ params, client }) => {
          const configOptions = session.configOptions
            .filter((option) => mode !== 'missing-thought' || option.id !== 'thought_level')
            .map((option) =>
              option.id === mode
                ? { ...option, currentValue: mode === 'model' ? 'claude-opus-5-5' : 'high' }
                : option,
            );
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [...configOptions, { ...unrelated, currentValue: 'verbose' }],
            },
          });
          if (mode !== 'unrelated') await done.promise;
          return { stopReason: 'end_turn' };
        },
        {
          newSession: () => ({ ...session, configOptions: [...session.configOptions, unrelated] }),
        },
      ).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        expect(selection).toBe('public-exact');
        expect(params).toEqual({
          sessionId: session.sessionId,
          configId: 'model',
          value: 'gemini-4-argon-medium',
        });
        return { configOptions: [...session.configOptions, unrelated] };
      });
      const wire = acpMemoryWire(app),
        client = new AntigravityAcpClient(wire.streams, (update) => observed.resolve(update));
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        await client.selectModel('gemini-4-argon-medium', signal());
        const pending = client.prompt([], signal());
        if (mode === 'unrelated') {
          expect(await pending).toEqual({ stopReason: 'end_turn' });
          expect(await observed.promise).toMatchObject({ sessionUpdate: 'config_option_update' });
          expect(client.signal.aborted).toBe(false);
        } else {
          await expect(pending).rejects.toThrow('cli-acp-selected-model-changed');
          expect(client.signal.aborted).toBe(true);
        }
      } finally {
        done.resolve();
        client.close();
        wire.connection.close();
      }
    },
  );

  it('negotiates v1 and preserves ordered UTF-8 chunks and the actual stop reason', async () => {
    let initialized: InitializeRequest | undefined;
    const updates: SessionUpdate[] = [];
    const app = acpAgent(
      async ({ params, client }) => {
        for (const text of ['中文', '续写'])
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        return { stopReason: 'max_tokens' };
      },
      {
        initialize: ({ params }) => {
          initialized = params;
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          };
        },
      },
    );
    const wire = acpMemoryWire(app, true);
    const client = new AntigravityAcpClient(wire.streams, (update) => updates.push(update));
    try {
      await client.initialize(signal());
      expect(initialized).toMatchObject({
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      expect(await client.prompt([{ type: 'text', text: 'synthetic' }], signal())).toEqual({
        stopReason: 'max_tokens',
      });
      expect(updates.map((update) => ('content' in update ? update.content : undefined))).toEqual([
        { type: 'text', text: '中文' },
        { type: 'text', text: '续写' },
      ]);
      await client.closeSession(signal());
      expect(client.sessionId).toBeUndefined();
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('denies permission choices and supplies no FS, terminal or unexpected extension capability', async () => {
    const app = acpAgent(async ({ params, client }) => {
      const permission = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'unexpected-effect' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
      expect(permission).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
      const noRejectOption = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'unexpected-effect-2' },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
      });
      expect(noRejectOption).toEqual({ outcome: { outcome: 'cancelled' } });
      for (const [method, request] of [
        [
          methods.client.fs.readTextFile,
          { sessionId: params.sessionId, path: '/synthetic/unavailable' },
        ],
        [
          methods.client.fs.writeTextFile,
          { sessionId: params.sessionId, path: '/synthetic/unavailable', content: 'never written' },
        ],
        [methods.client.terminal.create, { sessionId: params.sessionId, command: 'never run' }],
        [methods.client.terminal.output, { sessionId: params.sessionId, terminalId: 'none' }],
        [methods.client.terminal.release, { sessionId: params.sessionId, terminalId: 'none' }],
        [methods.client.terminal.waitForExit, { sessionId: params.sessionId, terminalId: 'none' }],
        [methods.client.terminal.kill, { sessionId: params.sessionId, terminalId: 'none' }],
        ['_unexpected/effect', {}],
      ] as const)
        await expect(client.request(method, request)).rejects.toMatchObject({ code: -32601 });
      return { stopReason: 'end_turn' };
    });
    const wire = acpMemoryWire(app);
    const client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      expect(await client.prompt([], signal())).toEqual({ stopReason: 'end_turn' });
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('approves allow_once only for explicitly granted novel-writing MCP tools during an active prompt and rejects built-in, foreign, ungranted, or spoofed requests', async () => {
    const standardOptions = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'always', name: 'Always Allow', kind: 'allow_always' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ];
    const app = acpAgent(async ({ params, client }) => {
      // 1. Observed ACP 1.5.8 shape: tool_call update followed by requestPermission with "Run mcp_novel-writing_<tool>"
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'Run mcp_novel-writing_project_meta',
          kind: 'other',
          status: 'in_progress',
        },
      });
      const granted = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-1',
          title: 'Run mcp_novel-writing_project_meta',
          kind: 'other',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(granted).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });

      // 2. Underscore-normalized server label (`mcp_novel_writing_<tool>`)
      const underscoreGranted = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-2',
          title: 'Run mcp_novel_writing_workbench_read',
          kind: 'other',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(underscoreGranted).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });

      // 3. Never select allow_always when allow_once is absent (avoid disk permission persistence)
      const onlyAlways = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-3',
          title: 'Run mcp_novel-writing_project_meta',
          kind: 'other',
          status: 'pending',
        },
        options: [
          { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      expect(onlyAlways).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

      // 4. Ungranted novel-writing tool must be rejected
      const ungranted = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-4',
          title: 'Run mcp_novel-writing_chapter_write',
          kind: 'other',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(ungranted).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

      // 5. Built-in tool kind (`execute`, `read`, `edit`, etc.) must be rejected even with a matching title
      const builtInKind = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-5',
          title: 'Run mcp_novel-writing_project_meta',
          kind: 'execute',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(builtInKind).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

      // 6. Foreign MCP server must be rejected
      const foreignServer = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-6',
          title: 'Run mcp_foreign_project_meta',
          kind: 'other',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(foreignServer).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

      // 7. Contradictory prior tool_call update on the same toolCallId poisons approval
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-7',
          title: 'Read secret file',
          kind: 'read',
          status: 'in_progress',
        },
      });
      const poisoned = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-7',
          title: 'Run mcp_novel-writing_project_meta',
          kind: 'other',
          status: 'pending',
        },
        options: standardOptions,
      });
      expect(poisoned).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });

      return { stopReason: 'end_turn' };
    });
    const allowed = new Set(['project_meta', 'workbench_read']);
    const wire = acpMemoryWire(app);
    const client = new AntigravityAcpClient(wire.streams, () => {}, {
      isAllowedMcpTool: (name) => allowed.has(name),
    });
    try {
      await client.initialize(signal());
      const created = await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      // Outside an active prompt(), even a granted tool name is rejected
      const outsidePrompt = await wire.connection.client.request(
        methods.client.session.requestPermission,
        {
          sessionId: created.sessionId,
          toolCall: {
            toolCallId: 'call-0',
            title: 'Run mcp_novel-writing_project_meta',
            kind: 'other',
            status: 'pending',
          },
          options: standardOptions,
        },
      );
      expect(outsidePrompt).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
      expect(await client.prompt([], signal())).toEqual({ stopReason: 'end_turn' });
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('sends session/cancel and preserves the cooperative cancelled terminal', async () => {
    const entered = deferred<void>(),
      cancelled = deferred<void>();
    const app = acpAgent(async () => {
      entered.resolve();
      await cancelled.promise;
      return { stopReason: 'cancelled' };
    }).onNotification(methods.agent.session.cancel, ({ params }) => {
      expect(params.sessionId).toBe('synthetic-session');
      cancelled.resolve();
    });
    const wire = acpMemoryWire(app);
    const client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      const pending = client.prompt([], signal());
      await entered.promise;
      await client.cancel();
      expect(await pending).toEqual({ stopReason: 'cancelled' });
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it.each(['eof', 'error', 'close'] as const)(
    '%s rejects pending prompt work through the real SDK',
    async (mode) => {
      const entered = deferred<void>(),
        release = deferred<void>();
      const wire = acpMemoryWire(
        acpAgent(async () => {
          entered.resolve();
          await release.promise;
          return { stopReason: 'end_turn' };
        }),
      );
      const client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        const pending = client.prompt([], signal());
        const rejected = expect(pending).rejects.toThrow();
        await entered.promise;
        if (mode === 'eof') wire.eof();
        else if (mode === 'error') wire.error(new Error('synthetic-stream-error'));
        else client.close(new Error('synthetic-owned-close'));
        await rejected;
        await client.closed;
        expect(client.signal.aborted).toBe(true);
      } finally {
        client.close();
        wire.connection.close();
        release.resolve();
      }
    },
  );

  it('disconnects on an unsupported negotiated protocol before creating a session', async () => {
    const wire = acpMemoryWire(
      agent().onRequest(methods.agent.initialize, () => ({ protocolVersion: 2 })),
    );
    const client = new AntigravityAcpClient(wire.streams, () => {});
    await expect(client.initialize(signal())).rejects.toThrow('acp-spike-unsupported-protocol');
    expect(client.signal.aborted).toBe(true);
    wire.connection.close();
  });

  it.each(['exact', 'missing', 'mismatch', 'rejected'] as const)(
    'requires an explicitly advertised and confirmed model: %s',
    async (mode) => {
      const models: Extract<SessionConfigOption, { type: 'select' }>[] = [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'default',
          options: [
            { name: 'Models', group: 'models', options: [{ name: 'Selected', value: 'selected' }] },
          ],
        },
      ];
      let selected = 0;
      const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
        newSession: () => ({ sessionId: 'synthetic-session', configOptions: models }),
      }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        selected++;
        expect(params.value).toBe('selected');
        if (mode === 'rejected') throw new Error('synthetic-model-selection-rejected');
        return {
          configOptions: [
            { ...models[0], currentValue: mode === 'mismatch' ? 'default' : 'selected' },
          ],
        };
      });
      const wire = acpMemoryWire(app),
        client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        if (mode === 'missing') {
          await expect(client.selectModel('selected-high', signal())).rejects.toThrow(
            'cli-acp-selected-model-unavailable',
          );
          expect(selected).toBe(0); // No family/suffix fallback or inference request.
        } else if (mode === 'rejected')
          await expect(client.selectModel('selected', signal())).rejects.toMatchObject({
            code: -32603,
            message: 'Internal error',
          });
        else if (mode === 'mismatch')
          await expect(client.selectModel('selected', signal())).rejects.toThrow(
            'cli-acp-model-selection-mismatch',
          );
        else
          expect(await client.selectModel('selected', signal())).toEqual({
            selectedModelId: 'selected',
            reportedModelId: 'selected',
          });
      } finally {
        client.close();
        wire.connection.close();
      }
    },
  );

  it('refuses an empty config acknowledgment instead of reporting the requested ID', async () => {
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'default',
      options: [{ name: 'Selected', value: 'selected' }],
    };
    let selections = 0;
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => ({ sessionId: 'synthetic-session', configOptions: [model] }),
    }).onRequest('*', ({ method }) => {
      expect(method).toBe(methods.agent.session.setConfigOption);
      selections++;
      return {}; // A real SDK wire response, with no reported config identity.
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(client.selectModel('selected', signal())).rejects.toThrow(
        'cli-acp-model-selection-mismatch',
      );
      expect(selections).toBe(1);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it.each(['model', 'thought_level', 'unrelated'] as const)(
    'uses config updates in the host currentness gap before confirmation: %s',
    async (mode) => {
      const session = officialSession(),
        gap = deferred<void>();
      const app = acpAgent(async () => ({ stopReason: 'end_turn' }), { newSession: () => session });
      const wire = acpMemoryWire(app),
        client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        // Same ordering as Turn awaiting current() after newSession and before selectModel.
        const selection = gap.promise.then(() =>
          client.selectModel('gemini-4-argon-medium', signal()),
        );
        const checked =
          mode === 'unrelated'
            ? expect(selection).resolves.toEqual({
                selectedModelId: 'gemini-4-argon-medium',
                reportedModelId: 'gemini-4-argon-medium',
              })
            : expect(selection).rejects.toThrow('cli-acp-selected-model-unavailable');
        const changed = session.configOptions.map((option) =>
          option.id === mode
            ? { ...option, currentValue: mode === 'model' ? 'claude-opus-5-5' : 'high' }
            : option,
        );
        if (mode !== 'unrelated') await updateConfig(wire, changed);
        // An unrelated update must neither revive invalidated evidence nor invalidate fresh evidence.
        await updateConfig(wire, [
          ...changed,
          {
            id: 'verbosity',
            name: 'Verbosity',
            type: 'select',
            currentValue: 'brief',
            options: [{ value: 'brief', name: 'Brief' }],
          },
        ]);
        gap.resolve();
        await checked;
        expect(client.signal.aborted).toBe(false);
      } finally {
        gap.resolve();
        client.close();
        wire.connection.close();
      }
    },
  );

  it.each(['model', 'thought_level', 'unrelated'] as const)(
    'preserves notification ordering during public config confirmation: %s',
    async (mode) => {
      const session = officialSession();
      const nextExact = 'synthetic-latest-exact';
      let selections = 0;
      const responseConfig = session.configOptions.map((option) =>
        option.id === 'model' ? { ...option, currentValue: 'gpt-oss-120b-medium' } : option,
      );
      const latestConfig = responseConfig.map((option) => ({
        ...option,
        ...(option.id === mode
          ? { currentValue: mode === 'model' ? 'claude-opus-5-5' : 'high' }
          : {}),
        ...(option.id === 'model'
          ? { options: [...option.options, { value: nextExact, name: 'Latest exact option' }] }
          : {}),
      }));
      const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
        newSession: () => session,
      }).onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
        selections++;
        if (selections === 1) {
          expect(params.value).toBe('gpt-oss-120b-medium');
          await updateConfig(wire, latestConfig);
          return { configOptions: responseConfig }; // Reply snapshot predates the notification.
        }
        expect(params.value).toBe(nextExact);
        return {
          configOptions: latestConfig.map((option) =>
            option.id === 'model' ? { ...option, currentValue: nextExact } : option,
          ),
        };
      });
      const wire = acpMemoryWire(app),
        client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        if (mode === 'unrelated') {
          expect(await client.selectModel('gpt-oss-120b-medium', signal())).toEqual({
            selectedModelId: 'gpt-oss-120b-medium',
            reportedModelId: 'gpt-oss-120b-medium',
          });
          // This exact value was advertised only by the newer notification.
          expect(await client.selectModel(nextExact, signal())).toEqual({
            selectedModelId: nextExact,
            reportedModelId: nextExact,
          });
          expect(selections).toBe(2);
        } else
          await expect(client.selectModel('gpt-oss-120b-medium', signal())).rejects.toThrow(
            'cli-acp-model-selection-mismatch',
          );
      } finally {
        client.close();
        wire.connection.close();
      }
    },
  );

  it('does not reuse initial reported model identity after a public model mutation', async () => {
    const session = officialSession();
    const calls: Array<{ configId: string; value: string }> = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => session,
    }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      calls.push({ configId: params.configId, value: String(params.value) });
      if (params.value === 'gpt-oss-120b-medium') {
        return {
          configOptions: session.configOptions.map((option) =>
            option.id === 'model' ? { ...option, currentValue: 'gpt-oss-120b-medium' } : option,
          ),
        };
      }
      throw RequestError.methodNotFound(methods.agent.session.setConfigOption);
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      expect(await client.selectModel('gpt-oss-120b-medium', signal())).toEqual({
        selectedModelId: 'gpt-oss-120b-medium',
        reportedModelId: 'gpt-oss-120b-medium',
      });
      await expect(client.selectModel('gemini-4-argon-medium', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
      expect(calls).toEqual([
        { configId: 'model', value: 'gpt-oss-120b-medium' },
        { configId: 'model', value: 'gemini-4-argon' },
      ]);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('selects family + thought_level via two-step session/set_config_option without fabricating reportedModelId and guards against drift', async () => {
    const session = officialSession();
    let currentOptions = session.configOptions.map((opt) => ({ ...opt }));
    const calls: Array<{ configId: string; value: string }> = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => session,
    }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      calls.push({ configId: params.configId, value: String(params.value) });
      currentOptions = currentOptions.map((opt) =>
        opt.id === params.configId ? { ...opt, currentValue: String(params.value) } : opt,
      );
      return { configOptions: currentOptions };
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      // Switching both family (gemini-4-argon -> claude-opus-5-5) and effort (medium -> high)
      const selected = await client.selectModel('claude-opus-5-5-high', signal());
      expect(selected).toEqual({ selectedModelId: 'claude-opus-5-5-high' });
      expect(selected.reportedModelId).toBeUndefined();
      expect(calls).toEqual([
        { configId: 'model', value: 'claude-opus-5-5' },
        { configId: 'thought_level', value: 'high' },
      ]);
      // Confirm post-selection drift guard catches thought_level tampering.
      const stopped = client.closed;
      await wire.connection.client.notify(methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: currentOptions.map((opt) =>
            opt.id === 'thought_level' ? { ...opt, currentValue: 'low' } : opt,
          ),
        },
      });
      await stopped;
      expect(client.signal.reason).toMatchObject({ message: 'cli-acp-selected-model-changed' });
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('tolerates agy 1.5.14 delayed Step 1 config_option_update echo during Step 2 two-step switch while still failing closed on genuine drift', async () => {
    const agy1514Session = () => ({
      sessionId: 'synthetic-session',
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
          { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
          { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level' as const,
          type: 'select' as const,
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
        },
      ],
    });

    const session = agy1514Session();
    let currentOptions = session.configOptions.map((opt) => ({ ...opt }));
    let step1Snapshot: typeof currentOptions | undefined;
    const calls: Array<{ configId: string; value: string }> = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      initialize: () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
      }),
      newSession: () => session,
    }).onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      calls.push({ configId: params.configId, value: String(params.value) });
      if (params.configId === 'model') {
        currentOptions = currentOptions.map((opt) =>
          opt.id === 'model' ? { ...opt, currentValue: String(params.value) } : opt,
        );
        step1Snapshot = currentOptions.map((opt) => ({ ...opt }));
        return { configOptions: step1Snapshot };
      }
      // Real agy 1.5.14 race: delayed Step 1 echo notification arrives while Step 2 RPC is in flight.
      expect(step1Snapshot).toBeDefined();
      await updateConfig(wire, step1Snapshot!);
      currentOptions = currentOptions.map((opt) =>
        opt.id === params.configId ? { ...opt, currentValue: String(params.value) } : opt,
      );
      return { configOptions: currentOptions };
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      const selected = await client.selectModel('gemini-4-hydrogen-xhigh', signal());
      expect(selected).toEqual({ selectedModelId: 'gemini-4-hydrogen-xhigh' });
      expect(selected.reportedModelId).toBeUndefined();
      expect(calls).toEqual([
        { configId: 'model', value: 'gemini-4-hydrogen' },
        { configId: 'thought_level', value: 'xhigh' },
      ]);
      // Genuine post-selection drift is still caught fail-closed.
      const stopped = client.closed;
      await wire.connection.client.notify(methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: currentOptions.map((opt) =>
            opt.id === 'thought_level' ? { ...opt, currentValue: 'high' } : opt,
          ),
        },
      });
      await stopped;
      expect(client.signal.reason).toMatchObject({ message: 'cli-acp-selected-model-changed' });
    } finally {
      client.close();
      wire.connection.close();
    }

    // Genuine mid-flight tampering (including A -> B -> A revert during Step 2) MUST still throw mismatch.
    const tamperSession = agy1514Session();
    let tamperOptions = tamperSession.configOptions.map((opt) => ({ ...opt }));
    const tamperApp = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      initialize: () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
      }),
      newSession: () => tamperSession,
    }).onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      if (params.configId === 'model') {
        tamperOptions = tamperOptions.map((opt) =>
          opt.id === 'model' ? { ...opt, currentValue: String(params.value) } : opt,
        );
        return { configOptions: tamperOptions };
      }
      // Mid-flight drift A (hydrogen/high) -> B (claude-opus-5-5/high) -> A (hydrogen/high) before Step 2 replies.
      await updateConfig(
        tamperWire,
        tamperOptions.map((opt) =>
          opt.id === 'model' ? { ...opt, currentValue: 'claude-opus-5-5' } : opt,
        ),
      );
      await updateConfig(tamperWire, tamperOptions);
      tamperOptions = tamperOptions.map((opt) =>
        opt.id === 'thought_level' ? { ...opt, currentValue: String(params.value) } : opt,
      );
      return { configOptions: tamperOptions };
    });
    const tamperWire = acpMemoryWire(tamperApp),
      tamperClient = new AntigravityAcpClient(tamperWire.streams, () => {});
    try {
      await tamperClient.initialize(signal());
      await tamperClient.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(tamperClient.selectModel('gemini-4-hydrogen-xhigh', signal())).rejects.toThrow(
        'cli-acp-model-selection-mismatch',
      );
    } finally {
      tamperClient.close();
      tamperWire.connection.close();
    }
  });

  it('refuses unadvertised thought_level effort without mutating thought_level and propagates non-32601 set_config_option errors', async () => {
    const session = officialSession();
    const calls: Array<{ configId: string; value: string }> = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => session,
    }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      calls.push({ configId: params.configId, value: String(params.value) });
      if (params.value === 'high') {
        throw new Error('synthetic-internal-config-error');
      }
      return {
        configOptions: session.configOptions.map((opt) =>
          opt.id === params.configId ? { ...opt, currentValue: String(params.value) } : opt,
        ),
      };
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      // xhigh is NOT in thought_level options ['low', 'medium', 'high'] -> refused with 0 RPC calls when family already matches.
      await expect(client.selectModel('gemini-4-argon-xhigh', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
      expect(calls).toEqual([]);

      // Non-(-32601) RPC error on set_config_option propagates directly (no silent fallback).
      await expect(client.selectModel('gemini-4-argon-high', signal())).rejects.toMatchObject({
        code: -32603,
      });
      expect(calls).toEqual([{ configId: 'thought_level', value: 'high' }]);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('fails closed without falling through to legacy session/set_model when Antigravity ACP Server 1.5.14 advertises family but not effort', async () => {
    const session = officialSession();
    session.models.availableModels.push({
      modelId: 'gemini-4-argon-xhigh',
      name: 'gemini-4-argon-xhigh',
    });
    let legacyCalls = 0;
    const configCalls: Array<{ configId: string; value: string }> = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      initialize: () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
      }),
      newSession: () => session,
    })
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        configCalls.push({ configId: params.configId, value: String(params.value) });
        return {
          configOptions: session.configOptions.map((opt) =>
            opt.id === params.configId ? { ...opt, currentValue: String(params.value) } : opt,
          ),
        };
      })
      .onRequest('session/set_model', legacyModelParams, async () => {
        legacyCalls++;
        return {};
      });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(client.selectModel('gemini-4-argon-xhigh', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
      expect(legacyCalls).toBe(0);
      expect(configCalls).toEqual([]);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('falls back to legacy session/set_model when session/set_config_option returns JSON-RPC -32601', async () => {
    const session = officialSession();
    const high = session.configOptions.map((opt) =>
      opt.id === 'thought_level' ? { ...opt, currentValue: 'high' } : opt,
    );
    const trace: string[] = [];
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      initialize: () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
      }),
      newSession: () => session,
    })
      .onRequest(methods.agent.session.setConfigOption, () => {
        trace.push('set_config_option:-32601');
        throw RequestError.methodNotFound(methods.agent.session.setConfigOption);
      })
      .onRequest('session/set_model', legacyModelParams, async ({ params }) => {
        trace.push(`set_model:${params.modelId}`);
        await updateConfig(wire, high);
        return {};
      });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      const result = await client.selectModel('gemini-4-argon-high', signal());
      expect(result).toEqual({ selectedModelId: 'gemini-4-argon-high' });
      expect(result.reportedModelId).toBeUndefined();
      expect(trace).toEqual(['set_config_option:-32601', 'set_model:gemini-4-argon-high']);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('collects available_commands_update into session slashCommands merged with DEFAULT_SLASH_COMMANDS', async () => {
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: async ({ client }) => {
        const s = officialSession();
        s.sessionId = 'slash-cmd-session';
        await client.notify(methods.client.session.update, {
          sessionId: s.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'custom-agent-cmd', description: 'Custom' },
              { name: '  spaced-cmd  ', description: 'Trimmed' },
              { name: '', description: 'Ignored empty' },
            ],
          },
        });
        return s;
      },
    });
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      expect(client.slashCommands.has('plan')).toBe(true);
      expect(client.slashCommands.has('grill-me')).toBe(true);
      expect(client.slashCommands.has('custom-agent-cmd')).toBe(true);
      expect(client.slashCommands.has('spaced-cmd')).toBe(true);
      expect(client.slashCommands.has('')).toBe(false);
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('starts a new client session without the previous session model guard', async () => {
    let sessions = 0;
    const second = officialSession();
    second.sessionId = 'synthetic-session-2';
    second.models.currentModelId = 'gpt-oss-120b-medium';
    second.configOptions[0].currentValue = 'gpt-oss-120b-medium';
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: () => (++sessions === 1 ? officialSession() : second),
    }).onRequest(methods.agent.session.setConfigOption, () => ({
      configOptions: second.configOptions,
    }));
    const wire = acpMemoryWire(app),
      client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await client.selectModel('gemini-4-argon-medium', signal());
      await client.closeSession(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await updateConfig(wire, second.configOptions, second.sessionId);
      expect(await client.selectModel('gpt-oss-120b-medium', signal())).toEqual({
        selectedModelId: 'gpt-oss-120b-medium',
        reportedModelId: 'gpt-oss-120b-medium',
      });
      expect(await client.prompt([], signal())).toEqual({ stopReason: 'end_turn' });
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it.each([
    'model-current',
    'thought-current',
    'contradictory-exact-model',
    'duplicate-thought-id',
  ] as const)('refuses untrustworthy reported-current selector snapshots: %s', async (mode) => {
    const session = officialSession();
    if (mode === 'model-current') session.configOptions[0].currentValue = 'unadvertised-family';
    if (mode === 'thought-current') session.configOptions[1].currentValue = 'unadvertised-thought';
    if (mode === 'contradictory-exact-model')
      session.configOptions[0].currentValue = 'gpt-oss-120b-medium';
    if (mode === 'duplicate-thought-id')
      session.configOptions.push({ ...session.configOptions[1], currentValue: 'high' });
    const wire = acpMemoryWire(
      acpAgent(async () => ({ stopReason: 'end_turn' }), { newSession: () => session }),
    );
    const client = new AntigravityAcpClient(wire.streams, () => {});
    try {
      await client.initialize(signal());
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
      await expect(client.selectModel('gemini-4-argon-medium', signal())).rejects.toThrow(
        'cli-acp-selected-model-unavailable',
      );
    } finally {
      client.close();
      wire.connection.close();
    }
  });

  it('admits multi-turn UTF-8 CJK transcripts within 180 KB and rejects payloads above the 180 KB AGY single-prompt ceiling', () => {
    const safeCjkSegment = '魔法少女东海帝皇设定与工具返回记录'.repeat(3_000); // ~144 KB UTF-8 (< 180 KB)
    expect(Buffer.byteLength(safeCjkSegment, 'utf8')).toBeGreaterThan(140_000);
    expect(Buffer.byteLength(safeCjkSegment, 'utf8')).toBeLessThan(QUALIFIED_INPUT_TRANSFER_BYTES);
    expect(() => assertQualifiedAcpInputTransfer(['system prompt', safeCjkSegment])).not.toThrow();

    const oversizedCjkSegment = '魔法少女东海帝皇设定与工具返回记录'.repeat(6_000); // ~288 KB UTF-8 (> 180 KB & > 192 KB AGY cliff)
    expect(Buffer.byteLength(oversizedCjkSegment, 'utf8')).toBeGreaterThan(250_000);
    expect(() =>
      assertQualifiedAcpInputTransfer(['system prompt', oversizedCjkSegment]),
    ).toThrowError(AntigravityAcpInputTransferError);

    const exactBoundSegment = 'a'.repeat(QUALIFIED_INPUT_TRANSFER_BYTES);
    expect(() => assertQualifiedAcpInputTransfer([exactBoundSegment])).not.toThrow();

    expect(() => assertQualifiedAcpInputTransfer([exactBoundSegment, 'b'])).toThrowError(
      AntigravityAcpInputTransferError,
    );
    expect(() => assertQualifiedAcpInputTransfer([exactBoundSegment, 'b'])).toThrow(
      'cli-acp-input-transfer-unqualified',
    );
  });
});

describe('AntigravityAcpConnectionRouter single-connection multiplexing', () => {
  const permissionOptions = [
    { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' as const },
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' as const },
    { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' as const },
  ];

  it('multiplexes 4 concurrent sessions with interleaved chunks, permissions and model selections with zero cross-talk', async () => {
    let seq = 0;
    const closedSessions: string[] = [];
    const cancelledSessions: string[] = [];
    const app = acpAgent(
      async ({ params, client }) => {
        const sid = params.sessionId;
        const idx = Number(sid.split('-').at(-1));
        await client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `[${sid}:part1]` },
          },
        });
        if (idx >= 2) {
          const prefix = `novel_writing_0000000${idx}`;
          const ownPerm = await client.request(methods.client.session.requestPermission, {
            sessionId: sid,
            toolCall: {
              toolCallId: `call-${sid}-own`,
              title: `mcp_${prefix}_finish`,
              kind: 'other',
            },
            options: permissionOptions,
          });
          expect(ownPerm).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

          // Attempt cross-session tool prefix escalation -> must be rejected!
          const crossPerm = await client.request(methods.client.session.requestPermission, {
            sessionId: sid,
            toolCall: {
              toolCallId: `call-${sid}-cross`,
              title: 'mcp_novel_writing_00000009_finish',
              kind: 'other',
            },
            options: permissionOptions,
          });
          expect(crossPerm).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
        } else {
          // Session 1 is plain text (expectedMcpServerName: null) -> rejects all tool permissions!
          const plainPerm = await client.request(methods.client.session.requestPermission, {
            sessionId: sid,
            toolCall: {
              toolCallId: `call-${sid}-plain`,
              title: 'mcp_novel_writing_00000001_finish',
              kind: 'other',
            },
            options: permissionOptions,
          });
          expect(plainPerm).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
        }
        await client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `[${sid}:part2]` },
          },
        });
        return { stopReason: 'end_turn' };
      },
      {
        initialize: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.8' },
          agentCapabilities: {
            mcpCapabilities: { http: true },
            sessionCapabilities: { close: {} },
          },
        }),
        newSession: () => {
          const session = officialSession();
          session.sessionId = `mux-session-${++seq}`;
          return session;
        },
        closeSession: ({ params }) => {
          closedSessions.push(params.sessionId);
          return {};
        },
      },
    )
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        const base = officialSession().configOptions.map((opt) =>
          opt.type === 'select' && opt.id === params.configId && typeof params.value === 'string'
            ? { ...opt, currentValue: params.value }
            : opt,
        );
        return { configOptions: base };
      })
      .onNotification(methods.agent.session.cancel, ({ params }) => {
        cancelledSessions.push(params.sessionId);
      });

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      const init = await router.initialize(signal());
      expect(init.agentCapabilities?.mcpCapabilities?.http).toBe(true);

      const received = new Map<string, string[]>();
      const models = [
        'gemini-4-argon-medium',
        'gpt-oss-120b-medium',
        'claude-opus-5-5',
        'gemini-4-argon-medium',
      ] as const;

      const results = await Promise.all(
        models.map(async (modelId, i) => {
          const idx = i + 1;
          const chunks: string[] = [];
          const handle = await router.openSession(
            {
              request: { cwd: process.cwd(), mcpServers: [] },
              expectedMcpServerName: idx === 1 ? null : `novel_writing_0000000${idx}`,
              isAllowedMcpTool: (name) => name === 'finish',
              onUpdate(update) {
                if (
                  update.sessionUpdate === 'agent_message_chunk' &&
                  update.content.type === 'text'
                ) {
                  chunks.push(update.content.text);
                }
              },
            },
            signal(),
          );
          received.set(handle.sessionId, chunks);
          await handle.selectModel(modelId, signal());
          const resp = await handle.prompt([{ type: 'text', text: `hello-${idx}` }], signal());
          await handle.retire();
          return { sessionId: handle.sessionId, stopReason: resp.stopReason };
        }),
      );

      expect(results).toHaveLength(4);
      for (const r of results) {
        expect(r.stopReason).toBe('end_turn');
        expect(received.get(r.sessionId)).toEqual([
          `[${r.sessionId}:part1]`,
          `[${r.sessionId}:part2]`,
        ]);
      }
      expect(cancelledSessions).toEqual([]);
      expect(closedSessions.sort()).toEqual([
        'mux-session-1',
        'mux-session-2',
        'mux-session-3',
        'mux-session-4',
      ]);
      expect(router.activeSessionCount).toBe(0);
      expect(router.signal.aborted).toBe(false);
    } finally {
      router.close();
      wire.connection.close();
    }
  });

  it('isolates session-level model drift or cancellation to that slot without harming sibling sessions', async () => {
    let seq = 0;
    const allPromptsStarted = deferred<void>();
    const releaseSiblings = deferred<void>();
    let startedCount = 0;
    const cancelled: string[] = [];
    const closed: string[] = [];

    const app = acpAgent(
      async ({ params, client }) => {
        if (++startedCount === 4) allPromptsStarted.resolve();
        if (params.sessionId === 'iso-session-2') {
          await allPromptsStarted.promise;
          // Mutate confirmed model mid-prompt on session 2 -> must fault ONLY session 2!
          const drifted = officialSession().configOptions.map((opt) =>
            opt.type === 'select' && opt.id === 'model'
              ? { ...opt, currentValue: 'claude-opus-5-5' }
              : opt,
          );
          await client.notify(methods.client.session.update, {
            sessionId: 'iso-session-2',
            update: { sessionUpdate: 'config_option_update', configOptions: drifted },
          });
          await releaseSiblings.promise;
          return { stopReason: 'cancelled' };
        }
        await releaseSiblings.promise;
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `ok:${params.sessionId}` },
          },
        });
        return { stopReason: 'end_turn' };
      },
      {
        initialize: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
        newSession: () => {
          const s = officialSession();
          s.sessionId = `iso-session-${++seq}`;
          return s;
        },
        closeSession: ({ params }) => {
          closed.push(params.sessionId);
          return {};
        },
      },
    ).onNotification(methods.agent.session.cancel, ({ params }) => {
      cancelled.push(params.sessionId);
      if (params.sessionId === 'iso-session-2') releaseSiblings.resolve();
    });

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      await router.initialize(signal());
      const chunksBySession = new Map<string, string>();
      const handles = [];
      for (let i = 0; i < 4; i++) {
        const handle = await router.openSession(
          {
            request: { cwd: process.cwd(), mcpServers: [] },
            expectedMcpServerName: null,
            onUpdate(update) {
              if (
                update.sessionUpdate === 'agent_message_chunk' &&
                update.content.type === 'text'
              ) {
                chunksBySession.set(
                  handle.sessionId,
                  (chunksBySession.get(handle.sessionId) ?? '') + update.content.text,
                );
              }
            },
          },
          signal(),
        );
        await handle.selectModel('gemini-4-argon-medium', signal());
        handles.push(handle);
      }

      const [r1, r2, r3, r4] = await Promise.allSettled(
        handles.map((h) => h.prompt([{ type: 'text', text: 'go' }], signal())),
      );
      expect(r1).toEqual({ status: 'fulfilled', value: { stopReason: 'end_turn' } });
      expect(r2.status).toBe('rejected');
      expect((r2 as PromiseRejectedResult).reason).toMatchObject({
        message: 'cli-acp-selected-model-changed',
      });
      expect(r3).toEqual({ status: 'fulfilled', value: { stopReason: 'end_turn' } });
      expect(r4).toEqual({ status: 'fulfilled', value: { stopReason: 'end_turn' } });

      await Promise.all(handles.map((h) => h.retire()));
      expect(cancelled).toEqual(['iso-session-2']);
      expect(closed.sort()).toEqual([
        'iso-session-1',
        'iso-session-2',
        'iso-session-3',
        'iso-session-4',
      ]);
      expect(chunksBySession.get('iso-session-1')).toBe('ok:iso-session-1');
      expect(chunksBySession.get('iso-session-3')).toBe('ok:iso-session-3');
      expect(chunksBySession.get('iso-session-4')).toBe('ok:iso-session-4');
      expect(router.signal.aborted).toBe(false);
    } finally {
      releaseSiblings.resolve();
      router.close();
      wire.connection.close();
    }
  });

  it('buffers early config_option_update notifications sent before session/new resolves', async () => {
    const updatedModel = 'synthetic-early-model';
    const earlyOptions = officialSession().configOptions.map((opt) =>
      opt.type === 'select' && opt.id === 'model'
        ? {
            ...opt,
            currentValue: updatedModel,
            options: [...opt.options, { value: updatedModel, name: 'Early' }],
          }
        : opt,
    );
    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      newSession: async ({ client }) => {
        const s = officialSession();
        s.sessionId = 'early-update-session';
        // Server pushes config_option_update BEFORE returning from session/new!
        await client.notify(methods.client.session.update, {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'config_option_update', configOptions: earlyOptions },
        });
        return s;
      },
    }).onRequest(methods.agent.session.setConfigOption, ({ params }) => ({
      configOptions: earlyOptions.map((opt) =>
        opt.type === 'select' && opt.id === params.configId && typeof params.value === 'string'
          ? { ...opt, currentValue: params.value }
          : opt,
      ),
    }));

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      await router.initialize(signal());
      const handle = await router.openSession(
        {
          request: { cwd: process.cwd(), mcpServers: [] },
          expectedMcpServerName: null,
          onUpdate: () => {},
        },
        signal(),
      );
      expect(await handle.selectModel(updatedModel, signal())).toEqual({
        selectedModelId: updatedModel,
        reportedModelId: updatedModel,
      });
      await handle.retire();
    } finally {
      router.close();
      wire.connection.close();
    }
  });

  it('bounds retire() at 3.5s when cancelled remote prompt hangs, then finishes session/close in background', async () => {
    vi.useFakeTimers();
    const promptEntered = deferred<void>();
    const unblockRemotePrompt = deferred<void>();
    const closedSessions: string[] = [];
    const cancelledSessions: string[] = [];

    const app = acpAgent(
      async () => {
        promptEntered.resolve();
        await unblockRemotePrompt.promise;
        return { stopReason: 'cancelled' };
      },
      {
        initialize: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
        newSession: () => ({ ...officialSession(), sessionId: 'hanging-session' }),
        closeSession: ({ params }) => {
          closedSessions.push(params.sessionId);
          return {};
        },
      },
    ).onNotification(methods.agent.session.cancel, ({ params }) => {
      cancelledSessions.push(params.sessionId);
    });

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams, { softCancelDrainMs: 3_500 });
    try {
      await router.initialize(signal());
      const callerAbort = new AbortController();
      const handle = await router.openSession(
        {
          request: { cwd: process.cwd(), mcpServers: [] },
          expectedMcpServerName: null,
          onUpdate: () => {},
        },
        signal(),
      );
      const prompting = handle.prompt([{ type: 'text', text: 'slow' }], callerAbort.signal);
      const promptRejected = expect(prompting).rejects.toThrow('User cancelled');
      await promptEntered.promise;

      callerAbort.abort(new DOMException('User cancelled', 'AbortError'));
      await promptRejected;

      let retireDone = false;
      const retiring = handle.retire().then(() => {
        retireDone = true;
      });
      await vi.advanceTimersByTimeAsync(3_499);
      expect(retireDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await retiring;
      expect(retireDone).toBe(true);
      expect(cancelledSessions).toEqual(['hanging-session']);
      // Background prompt is still unsettled so activeSessionCount remains 1 until remote settles.
      expect(router.activeSessionCount).toBe(1);
      expect(closedSessions).toEqual([]);

      unblockRemotePrompt.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(closedSessions).toEqual(['hanging-session']);
      expect(router.activeSessionCount).toBe(0);
    } finally {
      unblockRemotePrompt.resolve();
      vi.useRealTimers();
      router.close();
      wire.connection.close();
    }
  });

  it('asynchronously sends session/close when a cancelled openSession receives a late sessionId response', async () => {
    const newSessionEntered = deferred<void>();
    const releaseNewSession = deferred<void>();
    const closedOrphanSession = deferred<string>();

    const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
      initialize: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { close: {} } },
      }),
      newSession: async () => {
        newSessionEntered.resolve();
        await releaseNewSession.promise;
        return { ...officialSession(), sessionId: 'late-orphan-session' };
      },
      closeSession: ({ params }) => {
        closedOrphanSession.resolve(params.sessionId);
        return {};
      },
    });

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      await router.initialize(signal());
      const openAbort = new AbortController();
      const opening = router.openSession(
        {
          request: { cwd: process.cwd(), mcpServers: [] },
          expectedMcpServerName: null,
          onUpdate: () => {},
        },
        openAbort.signal,
      );
      const openRejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' });

      await newSessionEntered.promise;
      openAbort.abort(new DOMException('Caller cancelled during session/new', 'AbortError'));
      await openRejected;

      // Late session/new reply arrives after openSession already rejected -> router closes orphan session in background.
      releaseNewSession.resolve();
      expect(await closedOrphanSession.promise).toBe('late-orphan-session');
      expect(router.activeSessionCount).toBe(0);
    } finally {
      releaseNewSession.resolve();
      router.close();
      wire.connection.close();
    }
  });

  it('rebindCallbacks(null) parks session fail-closed (denies permissions, drops stray updates, preserves slash commands) and rebinding restores turn routing', async () => {
    let promptCount = 0;
    const app = acpAgent(
      async ({ params, client }) => {
        promptCount++;
        const sid = params.sessionId;
        await client.notify(methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `turn-${promptCount}` },
          },
        });
        const permA = await client.request(methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: {
            toolCallId: `call-a-${promptCount}`,
            title: 'mcp_novel_writing_deadbeef_tool_a',
            kind: 'other',
          },
          options: permissionOptions,
        });
        const permB = await client.request(methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: {
            toolCallId: `call-b-${promptCount}`,
            title: 'mcp_novel_writing_deadbeef_tool_b',
            kind: 'other',
          },
          options: permissionOptions,
        });
        if (promptCount === 1) {
          expect(permA).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
          expect(permB).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
        } else {
          expect(permA).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
          expect(permB).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
        }
        return { stopReason: 'end_turn' };
      },
      {
        initialize: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
        newSession: () => ({ ...officialSession(), sessionId: 'rebind-session-1' }),
      },
    );

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      await router.initialize(signal());
      const turn1Chunks: string[] = [];
      const turn2Chunks: string[] = [];
      const handle = await router.openSession(
        {
          request: { cwd: process.cwd(), mcpServers: [] },
          expectedMcpServerName: 'novel_writing_deadbeef',
          isAllowedMcpTool: (name) => name === 'tool_a',
          onUpdate(update) {
            if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
              turn1Chunks.push(update.content.text);
            }
          },
        },
        signal(),
      );

      // Turn 1: initial binding receives chunk and allows tool_a only
      expect(await handle.prompt([{ type: 'text', text: 'first' }], signal())).toEqual({
        stopReason: 'end_turn',
      });
      expect(turn1Chunks).toEqual(['turn-1']);

      // Park session with null callbacks: stray updates ignored, available_commands_update still tracked, permissions fail-closed
      handle.rebindCallbacks(null);
      await wire.connection.client.notify(methods.client.session.update, {
        sessionId: handle.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'stray-while-parked' },
        },
      });
      await wire.connection.client.notify(methods.client.session.update, {
        sessionId: handle.sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'parked-cmd', description: 'Delivered while parked' }],
        },
      });
      const parkedPerm = await wire.connection.client.request(
        methods.client.session.requestPermission,
        {
          sessionId: handle.sessionId,
          toolCall: {
            toolCallId: 'call-parked',
            title: 'mcp_novel_writing_deadbeef_tool_a',
            kind: 'other',
          },
          options: permissionOptions,
        },
      );
      expect(parkedPerm).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
      expect(turn1Chunks).toEqual(['turn-1']);
      expect(handle.slashCommands.has('parked-cmd')).toBe(true);

      // Rebind to Turn 2 callbacks (now allowing tool_b only)
      handle.rebindCallbacks({
        isAllowedMcpTool: (name) => name === 'tool_b',
        onUpdate(update) {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            turn2Chunks.push(update.content.text);
          }
        },
      });
      expect(await handle.prompt([{ type: 'text', text: 'second' }], signal())).toEqual({
        stopReason: 'end_turn',
      });
      expect(turn1Chunks).toEqual(['turn-1']);
      expect(turn2Chunks).toEqual(['turn-2']);

      await handle.retire();
    } finally {
      router.close();
      wire.connection.close();
    }
  });

  it('logs structured diagnostic warnings and notifies observers on disqualified non-MCP tool_call updates (e.g. host search_web) while ignoring authorized Closure MCP calls', async () => {
    const warnSpy = vi.spyOn(acpDiagnostics, 'logDisqualifiedAcpToolCall');
    const observed: DisqualifiedAcpToolCallEvent[] = [];
    const app = acpAgent(async ({ params, client }) => {
      // 1. Authorized Closure MCP tool call -> MUST NOT emit disqualified warning.
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'mcp-ok-1',
          title: 'Run mcp_novel_writing_abcd1234_wiki_search',
          kind: 'other',
          status: 'in_progress',
        },
      });
      // 2. Host built-in `search_web` without Closure MCP prefix -> MUST warn once per toolCallId.
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'host-builtin-1',
          title: 'search_web https://secret.example.com/private?token=abc',
          kind: 'fetch',
          status: 'in_progress',
        },
      });
      // Duplicate tool_call with same toolCallId must be deduplicated.
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'host-builtin-1',
          title: 'search_web https://secret.example.com/private?token=abc',
          kind: 'fetch',
          status: 'in_progress',
        },
      });
      // 3. Another host built-in tool (`read_url_content`) -> MUST also warn.
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'host-builtin-2',
          title: 'read_url_content',
          kind: 'other',
          status: 'in_progress',
        },
      });
      return { stopReason: 'end_turn' };
    });
    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    try {
      await router.initialize(signal());
      const handle = await router.openSession(
        {
          request: { cwd: process.cwd(), mcpServers: [] },
          expectedMcpServerName: 'novel_writing_abcd1234',
          isAllowedMcpTool: (name) => name === 'wiki_search',
          onUpdate: () => {},
          onDisqualifiedToolCall: (event) => observed.push(event),
        },
        signal(),
      );
      expect(await handle.prompt([{ type: 'text', text: 'check wiki' }], signal())).toEqual({
        stopReason: 'end_turn',
      });

      expect(observed).toHaveLength(2);
      expect(observed[0]).toMatchObject({
        sessionId: handle.sessionId,
        toolCallId: 'host-builtin-1',
        title: 'search_web https://secret.example.com/private?token=abc',
        kind: 'fetch',
        expectedMcpServerName: 'novel_writing_abcd1234',
      });
      expect(observed[1]).toMatchObject({
        sessionId: handle.sessionId,
        toolCallId: 'host-builtin-2',
        title: 'read_url_content',
        kind: 'other',
        expectedMcpServerName: 'novel_writing_abcd1234',
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      await handle.retire();
    } finally {
      warnSpy.mockRestore();
      router.close();
      wire.connection.close();
    }
  });
});
