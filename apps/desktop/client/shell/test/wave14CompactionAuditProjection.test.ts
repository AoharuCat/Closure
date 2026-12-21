vi.mock('virtual:closure-i18n/manifest', () => ({
  availableLocales: ['zh-CN'],
  localeLoaders: {},
}));
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  CliPreparedTurn,
  CliTurnCallbacks,
  CliTurnInput,
  PiNativeSessionHistoryResult,
} from '@closure/shared-contracts';
import type { BridgeSessionRecord } from '../main/ipc/agyBridge';
import type { prepareAgyAcpLaunch } from '../main/runtime/cliBridge/antigravityAcpLaunch';

const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-w14-audit-bootstrap`,
  vector: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
  loggerError: vi.fn(),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => {
    if (!isolated.home) throw new Error('ACP test home unavailable');
    return isolated.home;
  };
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('../main/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: isolated.vector },
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('unexpected legacy executor');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected HTTP');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected HTTP');
  },
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: isolated.loggerError, debug: vi.fn() }),
}));

import { enrichNativeSessionPresentation } from '../main/ipc/nativeSessionPresentation';
import { isNativeOverflowCompactionAuditMessage } from '../main/runtime/piDurable/dialogueHost/hostToolsAndProjection';
import { createAntigravityAcpAdapter } from '../main/runtime/cliBridge/antigravityAcpAdapter';
import { disposeAntigravityAcpHostPool } from '../main/runtime/cliBridge/antigravityAcpHostPool';
import { resetAcpSchedulersForTest } from '../main/runtime/cliBridge/antigravityAcpScheduler';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '../main/runtime/cliBridge/nativeReleaseGuard';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

function makePage(
  entries: Array<{ entryId: string; raw: Record<string, unknown> }>,
  conversationId = '845',
): PiNativeSessionHistoryResult {
  return { status: 'ok', sessionId: 'ba992b0f', conversationId, entries };
}

describe('Wave 14: nativeSessionPresentation superseded compaction audit filtering', () => {
  it('heals historical ba992b0f-style recovered compaction audit entries when pi.generation completed on a later result.entryId', async () => {
    const source = {
      id: 'ba992b0f',
      projectPath: 'fixture-project',
      messages: [
        {
          id: 'pi@1097',
          nativeEntryId: '1097',
          role: 'assistant',
          content: '',
          reasoning: 'Checking inbox/code_artifact.md',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'parse_document',
              arguments: '{"filePath":"inbox/code_artifact.md"}',
            },
          ],
        },
        {
          id: '1099',
          nativeEntryId: '1099',
          role: 'tool',
          content: 'parsed document text',
          toolResults: [{ toolCallId: 'tc-1', toolName: 'parse_document', isError: false }],
        },
        {
          id: 'pi@1101',
          nativeEntryId: '1101',
          role: 'assistant',
          content: '',
        },
        {
          id: 'pi@1105',
          nativeEntryId: '1105',
          role: 'assistant',
          content: 'Final 6,019-char recovered reply.',
        },
      ],
    };

    const history = makePage([
      {
        entryId: '1097',
        raw: {
          id: 1097,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1096,
          model: [
            {
              role: 'assistant',
              stopReason: 'toolUse',
              provider: 'antigravity-cli',
              model: 'gemini-4-hydrogen-high',
              content: [
                { type: 'thinking', thinking: 'Checking inbox/code_artifact.md' },
                {
                  type: 'toolCall',
                  id: 'tc-1',
                  name: 'parse_document',
                  arguments: { filePath: 'inbox/code_artifact.md' },
                },
              ],
            },
          ],
        },
      },
      {
        entryId: '1101',
        raw: {
          id: 1101,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1100,
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              provider: 'antigravity-cli',
              model: 'gemini-4-hydrogen-high',
              content: [],
              errorMessage:
                'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
            },
          ],
          presentationTask: {
            id: 1100,
            conversationId: 845,
            kind: 'pi.generation',
            abortRequested: false,
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1105 } },
            },
          },
        },
      },
      {
        entryId: '1103',
        raw: {
          id: 1103,
          conversationId: 845,
          kind: 'pi.compaction',
          byTaskId: 1102,
          model: [{ role: 'user', content: 'Compaction summary' }],
        },
      },
      {
        entryId: '1105',
        raw: {
          id: 1105,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1100,
          model: [
            {
              role: 'assistant',
              stopReason: 'stop',
              provider: 'antigravity-cli',
              model: 'gemini-4-hydrogen-high',
              content: [{ type: 'text', text: 'Final 6,019-char recovered reply.' }],
            },
          ],
          presentationTask: {
            id: 1100,
            conversationId: 845,
            kind: 'pi.generation',
            abortRequested: false,
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1105 } },
            },
          },
        },
      },
    ]);

    const view = await enrichNativeSessionPresentation(source, async () => history);
    expect(view.messages.map((m) => m.nativeEntryId)).toEqual(['1097', '1099', '1105']);
    expect(view.messages.every((m) => m.nativeOutcome === undefined)).toBe(true);
    // Original source remains untouched
    expect(source.messages.map((m) => m.nativeEntryId)).toEqual(['1097', '1099', '1101', '1105']);
  });

  it.each([
    'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
    'request_too_large: cli-acp-context-reset; native compaction required',
    'cli-acp-input-transfer-unqualified',
    'cli-acp-context-reset',
    'native compaction required',
    'request_too_large',
  ])(
    'filters superseded empty overflow audit entry when followed by pi.compaction in the same conversation: %s',
    async (errorMessage) => {
      const source = {
        id: 'ba992b0f',
        projectPath: 'fixture-project',
        messages: [
          { id: 'pi@1052', nativeEntryId: '1052', role: 'assistant', content: '' },
          {
            id: 'pi@1056',
            nativeEntryId: '1056',
            role: 'assistant',
            content: 'Continued cleanly.',
          },
        ],
      };

      const history = makePage([
        {
          entryId: '1052',
          raw: {
            id: 1052,
            conversationId: 845,
            kind: 'pi.assistant',
            model: [{ role: 'assistant', stopReason: 'error', content: [], errorMessage }],
          },
        },
        {
          entryId: '1054',
          raw: {
            id: 1054,
            conversationId: 845,
            kind: 'pi.compaction',
            model: [{ role: 'user', content: 'Compacted summary' }],
          },
        },
        {
          entryId: '1056',
          raw: {
            id: 1056,
            conversationId: 845,
            kind: 'pi.assistant',
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Continued cleanly.' }],
              },
            ],
          },
        },
      ]);

      const view = await enrichNativeSessionPresentation(source, async () => history);
      expect(view.messages.map((m) => m.nativeEntryId)).toEqual(['1056']);
      expect(view.messages[0].nativeOutcome).toBeUndefined();
    },
  );

  it('strictly preserves nativeOutcome: failed for genuine unrecovered terminal failures', async () => {
    const source = {
      id: 'ba992b0f',
      projectPath: 'fixture-project',
      messages: [
        // Case A: overflow error with failed presentationTask and NO subsequent pi.compaction
        { id: 'pi@1215', nativeEntryId: '1215', role: 'assistant', content: '' },
        // Case B: unrelated HTTP error BEFORE a later pi.compaction
        { id: 'pi@1040', nativeEntryId: '1040', role: 'assistant', content: '' },
        // Case C: overflow error AFTER an earlier pi.compaction (no newer compaction)
        { id: 'pi@1220', nativeEntryId: '1220', role: 'assistant', content: '' },
        // Case D: partial error with non-empty text even when presentationTask completed later
        {
          id: 'pi@1050',
          nativeEntryId: '1050',
          role: 'assistant',
          content: 'Partial prose before crash',
        },
      ],
    };

    const history = makePage([
      {
        entryId: '1040',
        raw: {
          id: 1040,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1039,
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              content: [],
              errorMessage: 'HTTP 401 Unauthorized',
            },
          ],
          presentationTask: {
            id: 1039,
            conversationId: 845,
            kind: 'pi.generation',
            abortRequested: false,
            state: {
              status: 'terminal',
              outcome: { status: 'failed', error: { message: 'HTTP 401 Unauthorized' } },
            },
          },
        },
      },
      {
        entryId: '1050',
        raw: {
          id: 1050,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1049,
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              content: [{ type: 'text', text: 'Partial prose before crash' }],
              errorMessage:
                'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
            },
          ],
          presentationTask: {
            id: 1049,
            conversationId: 845,
            kind: 'pi.generation',
            abortRequested: false,
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: 1055 } },
            },
          },
        },
      },
      {
        entryId: '1054',
        raw: {
          id: 1054,
          conversationId: 845,
          kind: 'pi.compaction',
          model: [{ role: 'user', content: 'Earlier compaction' }],
        },
      },
      {
        entryId: '1215',
        raw: {
          id: 1215,
          conversationId: 845,
          kind: 'pi.assistant',
          byTaskId: 1214,
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              content: [],
              errorMessage:
                'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
            },
          ],
          presentationTask: {
            id: 1214,
            conversationId: 845,
            kind: 'pi.generation',
            abortRequested: false,
            state: {
              status: 'terminal',
              outcome: { status: 'failed', error: { message: 'compaction failed' } },
            },
          },
        },
      },
      {
        entryId: '1220',
        raw: {
          id: 1220,
          conversationId: 845,
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              content: [],
              errorMessage: 'request_too_large: cli-acp-context-reset; native compaction required',
            },
          ],
        },
      },
    ]);

    const view = await enrichNativeSessionPresentation(source, async () => history);
    expect(view.messages.map((m) => m.nativeEntryId)).toEqual(['1215', '1040', '1220', '1050']);
    expect(view.messages[0].nativeOutcome).toEqual({
      status: 'failed',
      errorMessage:
        'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
    });
    expect(view.messages[1].nativeOutcome).toEqual({
      status: 'failed',
      errorMessage: 'HTTP 401 Unauthorized',
    });
    expect(view.messages[2].nativeOutcome).toEqual({
      status: 'failed',
      errorMessage: 'request_too_large: cli-acp-context-reset; native compaction required',
    });
    expect(view.messages[3].nativeOutcome).toEqual({
      status: 'failed',
      errorMessage:
        'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
    });
  });

  it('does not cross-match pi.compaction from a different conversationId or failed compaction task', async () => {
    const source = {
      id: 'ba992b0f',
      projectPath: 'fixture-project',
      messages: [{ id: 'pi@1101', nativeEntryId: '1101', role: 'assistant', content: '' }],
    };
    const history = makePage([
      {
        entryId: '1101',
        raw: {
          id: 1101,
          conversationId: 800,
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              content: [],
              errorMessage:
                'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
            },
          ],
        },
      },
      {
        entryId: '1103',
        raw: {
          id: 1103,
          conversationId: 845,
          kind: 'pi.compaction',
          model: [{ role: 'user', content: 'Compaction in child conversation' }],
        },
      },
      {
        entryId: '1104',
        raw: {
          id: 1104,
          conversationId: 800,
          kind: 'pi.compaction',
          presentationTask: {
            id: 1102,
            conversationId: 800,
            kind: 'pi.compaction',
            state: { status: 'terminal', outcome: { status: 'failed' } },
          },
        },
      },
    ]);

    const view = await enrichNativeSessionPresentation(source, async () => history);
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0].nativeOutcome?.status).toBe('failed');
  });
});

describe('Wave 14: live projection filter (isNativeOverflowCompactionAuditMessage)', () => {
  it('matches empty synthetic assistant error entries carrying native overflow compaction signals', () => {
    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage:
          'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
      }),
    ).toBe(true);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage: 'request_too_large: cli-acp-context-reset; native compaction required',
      }),
    ).toBe(true);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage: 'request_too_large: provider window exceeded; native compaction required',
      }),
    ).toBe(true);
  });

  it('rejects genuine terminal errors, non-empty content, and non-error stopReasons', () => {
    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage: 'HTTP 401 Unauthorized',
      }),
    ).toBe(false);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage: 'request_too_large: model rejected payload directly',
      }),
    ).toBe(false);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [{ type: 'text', text: 'partial output' }],
        errorMessage:
          'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
      }),
    ).toBe(false);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'aborted',
        content: [],
        errorMessage:
          'request_too_large: cli-acp-input-transfer-unqualified; native compaction required',
      }),
    ).toBe(false);

    expect(
      isNativeOverflowCompactionAuditMessage({
        role: 'assistant',
        stopReason: 'error',
        content: [],
        errorMessage: '',
      }),
    ).toBe(false);
  });
});

describe('Wave 14: antigravityAcpAdapter single-source prepareAcpPromptPayload in observed.onAssistant', () => {
  const modelOptions: SessionConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'synthetic-model',
      options: [{ name: 'Synthetic', value: 'synthetic-model' }],
    },
  ];
  const tool = {
    id: 'parse_document',
    description: 'Parse doc',
    parametersJson: { type: 'object', properties: {} },
  };
  let root: string;
  const leases: CliPreparedTurn[] = [];
  const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-w14-acp-adapter-'));
    isolated.home = path.join(root, 'home');
    await fs.mkdir(isolated.home);
    isolated.loggerError.mockReset();
  });

  afterEach(async () => {
    try {
      while (leases.length) await leases.pop()!.close();
      await disposeAntigravityAcpHostPool();
      resetAcpSchedulersForTest();
      while (registries.length) registries.pop()!.disposeAll();
      expect(isolated.vector).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 8 });
      isolated.home = '';
    }
  });

  async function runSingleToolTurn(
    reply: { output: string; metadata?: Record<string, unknown> },
    opts?: {
      system?: string;
      messages?: CliTurnInput['messages'];
      triggerToolRefresh?: boolean;
    },
  ) {
    const executable = path.join(root, 'synthetic-never-executed.exe');
    await fs.writeFile(executable, 'ACP_UNIT_SOURCE', { mode: 0o755 });
    const source = path.join(root, 'selected/.gemini');
    await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
    await fs.writeFile(path.join(source, 'oauth_creds.json'), 'SYNTHETIC_AUTH');
    await fs.writeFile(
      path.join(source, 'antigravity-cli/antigravity-oauth-token'),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: 'SYNTHETIC_OLD',
          token_type: 'Bearer',
          refresh_token: 'SYNTHETIC_CAPTURED_GRANT',
          expiry: '2099-01-01T00:00:00Z',
        },
      }),
    );
    await fs.writeFile(path.join(source, 'antigravity-cli/settings.json'), '{}');

    const registry = createAgyBridgeRegistry({ warn: () => {} });
    registries.push(registry);
    const records: BridgeSessionRecord[] = [];
    const wires: ReturnType<typeof acpMemoryWire>[] = [];
    let currentSignal = new AbortController().signal;
    let assertNative: () => Promise<void> = async () => {};

    const launch: Awaited<ReturnType<typeof prepareAgyAcpLaunch>> = {
      executable,
      sourceDigest: 'a'.repeat(64),
      async assertCurrent(signal) {
        signal?.throwIfAborted();
      },
      configure(signal, _deadline, check) {
        currentSignal = signal;
        assertNative = check;
      },
      async start(homeOrOpts) {
        await assertNative();
        const baseRoot =
          typeof homeOrOpts === 'string'
            ? homeOrOpts
            : (homeOrOpts?.rootDir ?? path.join(root, 'profiles'));
        const home = path.join(baseRoot, `ephemeral-run-${wires.length}`);
        await fs.mkdir(home, { recursive: true });
        const record = records.at(-1)!;
        const app = acpAgent(
          async ({ params, client }) => {
            try {
              const toolRes = await record.nativeDispatch!('call-1', tool.id, {});
              expect(toolRes).toMatchObject({ ok: true });
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'DONE_WITH_TRIMMED_META' },
                },
              });
              return { stopReason: 'end_turn' };
            } catch (error) {
              if (currentSignal.aborted) return { stopReason: 'cancelled' };
              throw error;
            }
          },
          {
            newSession: () => ({ sessionId: 'synthetic-0', configOptions: modelOptions }),
          },
        ).onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: modelOptions }));
        const wire = acpMemoryWire(app);
        wires.push(wire);
        return {
          streams: wire.streams,
          workspace: {
            runId: `unit-${wires.length}`,
            rootDir: baseRoot,
            runDir: home,
            geminiDir: path.join(home, 'gemini'),
            cwdDir: home,
            logFile: path.join(home, 'acp.log'),
            markerFile: path.join(home, '.closure-agy-ephemeral'),
            async cleanup() {
              await fs.rm(home, { recursive: true, force: true });
            },
          },
          async close() {
            wire.connection.close();
            await fs.rm(home, { recursive: true, force: true });
          },
        };
      },
      async finishProcesses() {},
      async close() {
        for (const wire of wires) wire.connection.close();
      },
    };

    const adapter = createAntigravityAcpAdapter({
      registry: () => registry,
      prepareLaunch: async () => launch,
      qualify: async () => ({
        toolIsolation: 'verified' as const,
        executableVersion: 'synthetic-test-only',
      }),
      homeRoot: path.join(root, 'profiles'),
      observeBridge: (record) => {
        if (!records.includes(record)) records.push(record);
      },
    });
    const open = registry.openSession.bind(registry);
    registry.openSession = (input) => {
      const result = open(input);
      records.push(registry.getSession(input.sessionId)!);
      return result;
    };

    const input = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      mode: 'closure-tools',
      tools: [tool],
      ...(opts?.system !== undefined ? { system: opts.system } : {}),
      ...(opts?.messages !== undefined ? { messages: opts.messages } : {}),
    });
    const prepared = await adapter.prepareTurn!({
      protocol: input.protocol,
      executable,
      configRef: source,
      modelId: input.modelId,
    });
    leases.push(prepared);

    const callbacks: CliTurnCallbacks = {
      onAssistant: vi.fn(async (batch) => {
        if (opts?.triggerToolRefresh) {
          adapter.refreshTools?.(input.sessionId, [
            tool,
            {
              id: 'newly_expanded_tool',
              description: 'Expanded tool forcing epoch rebuild',
              parametersJson: { type: 'object', properties: {} },
            },
          ]);
        }
        return [
          {
            id: batch.toolCalls[0].id,
            output: reply.output,
            isError: false,
            ...(reply.metadata ? { metadata: reply.metadata } : {}),
          },
        ];
      }),
      onDelta: vi.fn(),
      onVisibleRound: vi.fn(),
      onUsage: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
    };

    const retire = registerNativeReleaseValidation(prepared, input, callbacks, async () => {
      input.signal.throwIfAborted();
      await launch.assertCurrent(input.signal);
    });
    const unbind = bindPreparedReleaseValidation(prepared, prepared, input, callbacks);
    return prepared.run(input, callbacks).finally(() => {
      unbind();
      retire();
    });
  }

  it('compacts bulky host-only tool metadata via prepareAcpPromptPayload instead of falsely tripping 180 KB transfer ceiling', async () => {
    // Previously, calling raw nativeAgySegments without compactAcpToolMetadataForHistory
    // serialized >200 KB of host-only metadata blobs (hits/entries/data/sourceEvidence)
    // and tripped AntigravityAcpInputTransferError even when actual output was small.
    const completion = await runSingleToolTurn({
      output: 'Parsed excerpt from inbox/code_artifact.md',
      metadata: {
        ok: true,
        sourceEvidence: 'E'.repeat(120_000),
        entries: Array.from({ length: 40 }, (_, i) => ({ id: i, blob: 'B'.repeat(3_000) })),
      },
    });
    expect(completion.text).toBe('DONE_WITH_TRIMMED_META');
  });

  it('still fails closed with AntigravityAcpInputTransferError when actual protected tool output exceeds 180 KB', async () => {
    await expect(
      runSingleToolTurn({
        output: 'L'.repeat(190_000),
      }),
    ).rejects.toThrow('cli-acp-input-transfer-unqualified');
  });

  it('does not kill an active non-rebuild session mid-tool-callback when combined history+reply crosses 180 KB, but still fails closed on a real refreshTools rebuild', async () => {
    const nearCeilingSystem = 'S'.repeat(85_000);
    const nearCeilingMessages: CliTurnInput['messages'] = [
      { role: 'user', content: 'H'.repeat(88_000) },
    ];
    // Active in-flight session without tool-face rebuild: 8.5 KB tool reply returns over MCP HTTP cleanly
    const completed = await runSingleToolTurn(
      { output: 'R'.repeat(8_500) },
      { system: nearCeilingSystem, messages: nearCeilingMessages },
    );
    expect(completed.text).toBe('DONE_WITH_TRIMMED_META');

    // Real rebuild triggered by refreshTools: full rebuild payload > 180 KB MUST still fail closed
    await expect(
      runSingleToolTurn(
        { output: 'R'.repeat(8_500) },
        { system: nearCeilingSystem, messages: nearCeilingMessages, triggerToolRefresh: true },
      ),
    ).rejects.toThrow('cli-acp-input-transfer-unqualified');
  });
});
