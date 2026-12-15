import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { methods } from '@agentclientprotocol/sdk';
import {
  WORKSPACE_DIRECTORY_NAME,
  type CliTurnCallbacks,
  type PiNativeBridgeTurnInput,
} from '@closure/shared-contracts';
import { coerceToolArgumentsByJsonSchema } from '@closure/shared-contracts/agent-tools';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openManagedSqliteDatabase } from '../main/db';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import {
  clearAcpMcpSchemaCacheForTest,
  createAntigravityAcpMcpHttp,
  prepareAcpMcpWireTools,
  type AcpMcpValidationFailureEvent,
  type AntigravityAcpMcpToolSpec,
} from '../main/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  AntigravityAcpStreamIdleTimeoutError,
  createAntigravityAcpTurn,
  type AcpStreamIdleTimeoutEvent,
} from '../main/runtime/cliBridge/antigravityAcpTurn';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';
import { finiteHttpModelResolver } from './piDurable/finiteModelResolver';

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: warnMock, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: async (): Promise<never> => {
    throw new Error('unexpected gateway dispatch');
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error('unexpected gateway dispatch');
  },
  resolveModel: () => ({
    keyId: 'w11-key',
    modelId: 'w11-model',
    protocol: 'openai-compatible',
    capability: 'text',
  }),
  resolveSummaryModel: () => ({
    keyId: 'w11-key',
    modelId: 'w11-model',
    protocol: 'openai-compatible',
    capability: 'text',
  }),
}));

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const endpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];
const openedHosts: ClosureDialogueHost[] = [];
const tempDirs: string[] = [];

const modelConfigDir = mkdtempSync(join(tmpdir(), 'w11-abort-modelcfg-'));
tempDirs.push(modelConfigDir);
_setModelConfigDirForTest(modelConfigDir);

afterEach(async () => {
  warnMock.mockClear();
  clearAcpMcpSchemaCacheForTest();
  while (endpoints.length) await endpoints.pop()!.close();
});

afterAll(async () => {
  while (openedHosts.length) {
    try {
      await openedHosts.pop()!.close();
    } catch {
      // best effort cleanup
    }
  }
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
});

const PRESENT_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    awaiting_intent_confirmation: {
      type: 'boolean',
      description:
        'true when awaiting user confirmation of understanding or a proposal; false when the turn is complete.',
    },
    summary: {
      type: 'string',
      description: 'Optional one-sentence summary of what was presented.',
    },
  },
  required: ['awaiting_intent_confirmation'],
  additionalProperties: false,
};

const ASK_AUTHOR_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    question: {
      type: 'string',
      description: 'Concise question for the author stating what is being decided.',
    },
    candidates: {
      type: 'array',
      description:
        '2-5 genuinely distinct creative options; omit for open-ended clarification questions.',
      items: {
        type: 'object',
        properties: {
          headline: { type: 'string', description: 'Single-line plain-text option headline.' },
          detail: { type: 'string', description: 'Optional 1-2 sentence explanation.' },
        },
        required: ['headline'],
      },
    },
    readContextChoices: {
      type: 'array',
      description: 'Reading scope choices for verification or chapter writing.',
      items: {
        type: 'object',
        properties: { episodeId: { type: 'string' } },
        required: ['episodeId'],
      },
    },
  },
  required: ['question'],
  additionalProperties: false,
};

async function createMcpFixture(
  tools: readonly AntigravityAcpMcpToolSpec[],
  overrides: Partial<Parameters<typeof createAntigravityAcpMcpHttp>[0]> = {},
) {
  const dispatch = vi.fn(async () => ({ ok: true as const, output: 'OK' }));
  const onError = vi.fn();
  const onValidationFailure = vi.fn<(event: AcpMcpValidationFailureEvent) => void>();
  const endpoint = await createAntigravityAcpMcpHttp({
    tools,
    token: randomUUID(),
    assertCurrent: async () => {},
    dispatch,
    onError,
    onValidationFailure,
    ...overrides,
  });
  endpoints.push(endpoint);
  let seq = 0;
  const rpc = async (method: string, params: unknown = {}) => {
    const res = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    return JSON.parse(
      body.startsWith('{')
        ? body
        : body
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .at(-1)!
            .slice(5),
    );
  };
  return { endpoint, dispatch, onError, onValidationFailure, rpc };
}

function makeTurnCallbacks(
  overrides: Partial<CliTurnCallbacks & { onAttemptDiscarded?: () => void }> = {},
) {
  return {
    onDelta: vi.fn(),
    onUsage: vi.fn(),
    onVisibleRound: vi.fn(),
    onAssistant: vi.fn(async () => [{ id: 'noop', output: 'ok', isError: false }]),
    ...overrides,
  } as CliTurnCallbacks & { onAttemptDiscarded?: () => void };
}

describe('Wave 11 Track 1: ACP Schema Coercion, Idle Watchdog, Attempt Reset & Abort errorMessage', () => {
  describe('1. coerceToolArgumentsByJsonSchema boolean & optional null hardening', () => {
    it('coerces stringified booleans and strips optional non-nullable nulls while preserving required/nullable/string fields', () => {
      const schema = {
        type: 'object',
        properties: {
          awaiting_intent_confirmation: { type: 'boolean' },
          summary: { type: 'string' },
          nullableNote: { type: ['string', 'null'] },
          nullableFlag: { type: 'boolean', nullable: true },
          stringOrBool: { type: ['string', 'boolean'] },
          requiredTitle: { type: 'string' },
        },
        required: ['awaiting_intent_confirmation', 'requiredTitle'],
        additionalProperties: false,
      };

      const coerced = coerceToolArgumentsByJsonSchema(
        {
          awaiting_intent_confirmation: 'true',
          summary: null,
          nullableNote: null,
          nullableFlag: null,
          stringOrBool: 'false',
          requiredTitle: 'ok',
        },
        schema,
      );

      expect(coerced).toEqual({
        awaiting_intent_confirmation: true,
        nullableNote: null,
        nullableFlag: null,
        stringOrBool: 'false',
        requiredTitle: 'ok',
      });
      expect('summary' in coerced).toBe(false);

      // Required field receiving null is NEVER stripped (must fail validation downstream)
      const requiredNull = coerceToolArgumentsByJsonSchema(
        { awaiting_intent_confirmation: 'false', requiredTitle: null },
        schema,
      );
      expect(requiredNull).toEqual({ awaiting_intent_confirmation: false, requiredTitle: null });

      // Invalid boolean strings are untouched
      const invalidBool = coerceToolArgumentsByJsonSchema(
        { awaiting_intent_confirmation: 'yes', requiredTitle: 'x' },
        schema,
      );
      expect(invalidBool.awaiting_intent_confirmation).toBe('yes');
    });
  });

  describe('2. antigravityAcpMcpHttp pre-validate sanitization, validation telemetry & core control descriptions', () => {
    it('accepts present_result with stringified boolean + summary: null and dispatches normalized args', async () => {
      const fx = await createMcpFixture([
        {
          name: 'present_result',
          description:
            'Declare turn completion in the same message with awaiting_intent_confirmation (boolean); summary is optional.',
          inputSchema: PRESENT_RESULT_SCHEMA,
        },
      ]);

      const reply = await fx.rpc('tools/call', {
        name: 'present_result',
        arguments: { awaiting_intent_confirmation: 'true', summary: null },
      });

      expect(reply.result?.isError).not.toBe(true);
      expect(fx.dispatch).toHaveBeenCalledTimes(1);
      expect(fx.dispatch).toHaveBeenCalledWith('1', 'present_result', {
        awaiting_intent_confirmation: true,
      });
      expect(fx.onValidationFailure).not.toHaveBeenCalled();
    });

    it('emits structured warning log and invokes onValidationFailure when MCP input validation still fails', async () => {
      const fx = await createMcpFixture([
        {
          name: 'present_result',
          description: 'Declare turn completion.',
          inputSchema: PRESENT_RESULT_SCHEMA,
        },
      ]);

      const reply = await fx.rpc('tools/call', {
        name: 'present_result',
        arguments: { summary: 'missing required boolean' },
      });

      expect(reply.result?.isError).toBe(true);
      expect(fx.dispatch).not.toHaveBeenCalled();
      expect(fx.onValidationFailure).toHaveBeenCalledTimes(1);
      const failureEvent = fx.onValidationFailure.mock.calls[0]![0];
      expect(failureEvent.toolName).toBe('present_result');
      expect(failureEvent.argKeys).toEqual(['summary']);
      expect(failureEvent.issueCount).toBeGreaterThanOrEqual(1);
      expect(failureEvent.summary.length).toBeGreaterThan(0);

      expect(warnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'present_result',
          argKeys: ['summary'],
        }),
        'ACP MCP tool input validation failed',
      );
    });

    it('preserves complete concise tool & parameter descriptions for present_result and ask_author under aggressive tier', () => {
      const fillerTools: AntigravityAcpMcpToolSpec[] = Array.from({ length: 34 }, (_, idx) => ({
        name: `filler_tool_${idx}`,
        description: `Verbose filler tool #${idx} description `.repeat(6),
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Filler query description '.repeat(8) },
            filter: { type: 'string', description: 'Filler filter description '.repeat(8) },
            limit: { type: 'integer', description: 'Filler limit description '.repeat(8) },
          },
          required: ['query'],
        },
      }));

      const catalog: AntigravityAcpMcpToolSpec[] = [
        {
          name: 'present_result',
          description:
            'Declare turn completion in the same message with awaiting_intent_confirmation (boolean); summary is optional.',
          inputSchema: PRESENT_RESULT_SCHEMA,
        },
        {
          name: 'ask_author',
          description:
            'Ask the author a structured question (optional candidates or readContextChoices) and wait for their reply.',
          inputSchema: ASK_AUTHOR_SCHEMA,
        },
        ...fillerTools,
      ];

      // Raw catalog exceeds 32KB aggressive threshold while compacted catalog stays well below 42KB ultra threshold
      const rawBytes = Buffer.byteLength(JSON.stringify(catalog), 'utf8');
      expect(rawBytes).toBeGreaterThan(32_000);

      const prepared = prepareAcpMcpWireTools(catalog);
      const present = prepared.find((t) => t.name === 'present_result')!;
      const ask = prepared.find((t) => t.name === 'ask_author')!;
      const filler = prepared.find((t) => t.name === 'filler_tool_0')!;

      // Core control-flow tools keep complete descriptions (never chopped mid-clause at 48 chars)
      expect(present.description).toBe(
        'Declare turn completion in the same message with awaiting_intent_confirmation (boolean); summary is optional.',
      );
      expect(ask.description).toBe(
        'Ask the author a structured question (optional candidates or readContextChoices) and wait for their reply.',
      );

      // Core control-flow tools preserve both required and optional parameter descriptions
      const presentProps = present.wireSchema.properties as Record<
        string,
        { description?: string }
      >;
      expect(presentProps.awaiting_intent_confirmation?.description).toContain(
        'awaiting user confirmation',
      );
      expect(presentProps.summary?.description).toContain('Optional one-sentence summary');

      const askProps = ask.wireSchema.properties as Record<string, { description?: string }>;
      expect(askProps.question?.description).toContain('Concise question');
      expect(askProps.candidates?.description).toContain('2-5 genuinely distinct');
      expect(askProps.readContextChoices?.description).toContain('Reading scope choices');

      // Non-control filler tools still strip parameter descriptions to protect wire budget
      const fillerProps = filler.wireSchema.properties as Record<string, { description?: string }>;
      expect(fillerProps.query?.description).toBeUndefined();
    });
  });

  describe('3. antigravityAcpTurn stream idle watchdog & onAttemptDiscarded forwarding', () => {
    it('aborts stalled post-text stream with AntigravityAcpStreamIdleTimeoutError and records consecutive validation failures', async () => {
      const hungPrompt = deferred<{ stopReason: 'end_turn' }>();
      const app = acpAgent(async ({ client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'First full draft body.' },
          },
        });
        return hungPrompt.promise;
      });
      const wire = acpMemoryWire(app);
      const cb = makeTurnCallbacks();
      const timeoutEvents: AcpStreamIdleTimeoutEvent[] = [];
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: cb,
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 500,
        postTextIdleTimeoutMs: 80,
        onStreamIdleTimeout: (event) => timeoutEvents.push(event),
      });

      const runPromise = turn.run();
      await new Promise((resolve) => setTimeout(resolve, 25));
      turn.recordMcpValidationFailure({
        toolName: 'present_result',
        summary: 'awaiting_intent_confirmation: expected boolean',
        argKeys: ['summary'],
        issueCount: 1,
      });
      expect(turn.getMcpValidationFailureStats().consecutiveCount).toBe(1);

      try {
        await expect(runPromise).rejects.toSatisfy((err: unknown) => {
          return (
            err instanceof AntigravityAcpStreamIdleTimeoutError &&
            err.code === 'cli-acp-stream-idle-timeout' &&
            err.phase === 'post-text' &&
            err.consecutiveMcpValidationFailures === 1 &&
            err.lastValidationFailureTool === 'present_result'
          );
        });
        expect(timeoutEvents).toHaveLength(1);
        expect(timeoutEvents[0]).toMatchObject({
          phase: 'post-text',
          hadText: true,
          consecutiveMcpValidationFailures: 1,
          lastValidationFailureTool: 'present_result',
        });
      } finally {
        hungPrompt.resolve({ stopReason: 'end_turn' });
        turn.close();
        wire.connection.close();
      }
    });

    it('refreshes idle timer on thinking chunks and disarms watchdog while a Closure tool is in flight', async () => {
      const toolStarted = deferred<void>();
      const releaseTool = deferred<void>();
      const app = acpAgent(async ({ client }) => {
        // Send 4 thinking chunks 45ms apart (> 100ms total, but each gap < 90ms pre-text timeout)
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          await client.notify(methods.client.session.update, {
            sessionId: 'synthetic-session',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: `thinking step ${i}` },
            },
          });
        }
        // Emit text, let chunk deliver, then run a Closure tool that takes 140ms (> 70ms postTextIdleTimeoutMs)
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Calling tool...' },
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const toolPromise = turn.nativeDispatch('1', 'echo_tool', { marker: 'ok' });
        await toolStarted.promise;
        await new Promise((resolve) => setTimeout(resolve, 140));
        releaseTool.resolve();
        await toolPromise;
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done after tool.' },
          },
        });
        return { stopReason: 'end_turn' as const };
      });
      const wire = acpMemoryWire(app);
      const cb = makeTurnCallbacks({
        onAssistant: vi.fn(async (batch) => {
          toolStarted.resolve();
          await releaseTool.promise;
          return [{ id: batch.toolCalls[0]!.id, output: 'tool-ok', isError: false }];
        }),
      });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput({
          mode: 'closure-tools',
          tools: [
            {
              id: 'echo_tool',
              description: 'echo',
              parametersJson: { type: 'object', properties: { marker: { type: 'string' } } },
            },
          ],
        }),
        callbacks: cb,
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 110,
        postTextIdleTimeoutMs: 70,
      });

      try {
        const completion = await turn.run([
          { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
        ]);
        expect(completion.text).toBe('Done after tool.');
      } finally {
        turn.close();
        wire.connection.close();
      }
    });

    it('forwards onAttemptDiscarded to both turn options and callbacks when AGY discards a partial attempt', async () => {
      const app = acpAgent(async ({ client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: 'synthetic-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'First discarded draft.\nA response attempt was discarded due to an error. Retrying...\nClean retry final text.',
            },
          },
        });
        return { stopReason: 'end_turn' as const };
      });
      const wire = acpMemoryWire(app);
      const optionDiscard = vi.fn();
      const callbackDiscard = vi.fn();
      const cb = makeTurnCallbacks({ onAttemptDiscarded: callbackDiscard });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: cb,
        assertCurrent: async () => {},
        onAttemptDiscarded: optionDiscard,
      });

      try {
        const result = await turn.run();
        expect(optionDiscard).toHaveBeenCalledTimes(1);
        expect(callbackDiscard).toHaveBeenCalledTimes(1);
        expect(result.text).toBe('Clean retry final text.');
      } finally {
        turn.close();
        wire.connection.close();
      }
    });
  });

  describe('4. PiDurable abort errorMessage isolation (never dumps 8KB body into errorMessage)', () => {
    it('records explicit reason or turn-aborted into entry.errorMessage instead of 8.2KB streamed content', async () => {
      const projectPath = mkdtempSync(join(tmpdir(), 'w11-abort-host-'));
      tempDirs.push(projectPath);

      const host = await openClosureDialogueHost({
        projectPath,
        resolveExternalModel: finiteHttpModelResolver([{ keyId: 'w11-key', modelId: 'w11-model' }]),
        gateway: createGatewayModels({
          gatewayDispatch: async () => {
            throw new Error('unused in recordExternalTurn test');
          },
        }),
      });
      openedHosts.push(host);

      const hugeBody = '这是一段长达八千字的流式生成正文内容。'.repeat(500);
      expect(hugeBody.length).toBeGreaterThan(8_000);

      const explicitInput: PiNativeBridgeTurnInput & { readonly errorMessage?: string } = {
        projectPath,
        sessionId: 'sess-abort-1',
        role: 'assistant',
        content: hugeBody,
        isError: true,
        stopReason: 'aborted',
        errorMessage: 'AbortError: user-stop',
      };
      const entryExplicit = await host.ports.recordExternalTurn(explicitInput);

      const fallbackAborted = await host.ports.recordExternalTurn({
        projectPath,
        sessionId: 'sess-abort-1',
        role: 'assistant',
        content: hugeBody,
        isError: true,
        stopReason: 'aborted',
      });

      const fallbackError = await host.ports.recordExternalTurn({
        projectPath,
        sessionId: 'sess-abort-1',
        role: 'assistant',
        content: hugeBody,
        isError: true,
        stopReason: 'error',
      });

      const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
      const db = openManagedSqliteDatabase(dbPath, { readonly: true });
      try {
        const readErrorMessage = (entryId: string): { errorMessage?: string; text?: string } => {
          const row = db
            .prepare('SELECT record FROM entries WHERE id = ?')
            .get(Number(entryId)) as { record: string };
          const parsed = JSON.parse(row.record) as {
            model?: Array<{
              errorMessage?: string;
              content?: Array<{ type: string; text?: string }>;
            }>;
          };
          const msg = parsed.model?.[0];
          return {
            errorMessage: msg?.errorMessage,
            text: msg?.content?.find((c) => c.type === 'text')?.text,
          };
        };

        const r1 = readErrorMessage(entryExplicit.nativeEntryId);
        expect(r1.errorMessage).toBe('AbortError: user-stop');
        expect(r1.text).toBe(hugeBody);

        const r2 = readErrorMessage(fallbackAborted.nativeEntryId);
        expect(r2.errorMessage).toBe('turn-aborted');
        expect(r2.text).toBe(hugeBody);

        const r3 = readErrorMessage(fallbackError.nativeEntryId);
        expect(r3.errorMessage?.length).toBe(240);
        expect(r3.errorMessage).toBe(hugeBody.slice(0, 240));
      } finally {
        db.close();
      }
    });

    it('hostTurnEngine onInterrupt forwards abort reason instead of discarding _reason', () => {
      const source = readFileSync(
        resolve(__dirname, '../main/runtime/piDurable/dialogueHost/hostTurnEngine.ts'),
        'utf-8',
      );
      expect(source).not.toContain('async (_reason, partial)');
      expect(source).toMatch(
        /const errorMessage =\s*\(typeof reason === 'string' \? reason\.trim\(\) : ''\) \|\| 'turn-aborted';/,
      );
    });
  });
});
