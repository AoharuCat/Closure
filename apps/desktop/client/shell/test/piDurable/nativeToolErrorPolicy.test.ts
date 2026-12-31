import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { defineExtension, type HookApi } from '@earendil-works/pi-durable';
import { TOOL_ERROR_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import type {
  PiNativeToolCall,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

const captured = vi.hoisted(() => ({
  runtime: undefined as ClosurePiDurableRuntime | undefined,
  configure: undefined as ((runtime: ClosurePiDurableRuntime) => void) | undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      captured.runtime = runtime;
      captured.configure?.(runtime);
      return runtime;
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('offline fixture gateway required');
    },
  })),
);
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

const MODEL = { keyId: 'native-metrics-stop-fixture', modelId: 'scripted' };
const TOOL = {
  id: 'lookup',
  description: 'Offline fixture lookup',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};
const POLICY = 'three-consecutive-all-error-rounds' as const;
const CAUSE = 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds';
const hosts: ClosureDialogueHost[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  captured.configure = undefined;
  while (hosts.length) await hosts.pop()!.close();
});

function runtime(): ClosurePiDurableRuntime {
  if (captured.runtime === undefined) throw new Error('native runtime not captured');
  return captured.runtime;
}

async function fixture(errors: boolean[][]) {
  const projectPath = mkdtempSync(join(tmpdir(), 'native-metrics-stop-'));
  const calls: GatewayDispatchCall[] = [];
  const effects: PiNativeToolCall[] = [];
  const events: PiNativeTurnEvent[] = [];
  let dispatched = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      const round = errors[dispatched++];
      return {
        model: MODEL.modelId,
        text: round === undefined ? 'done' : '',
        finishReason: round === undefined ? 'stop' : 'tool_use',
        usage: { promptTokens: 50000, completionTokens: 10, totalTokens: 50010 },
        ...(round === undefined
          ? {}
          : {
              toolCalls: round.map((_, index) => ({
                id: `call-${dispatched}-${index}`,
                name: TOOL.id,
                arguments: '{}',
              })),
            }),
      };
    },
  });
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([MODEL]),
    projectPath,
    gateway,
  });
  hosts.push(host);
  const turn = (overrides: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    sessionId: 'writer',
    projectPath,
    userContent: 'current native request',
    systemPrompt: 'offline system',
    modelRef: MODEL,
    permissionMode: 'edit',
    tools: [TOOL],
    requestId: 'request-1',
    maxRounds: 10,
    toolErrorPolicy: POLICY,
    abort: new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
    ...overrides,
  });
  const execute = async (call: PiNativeToolCall) => {
    effects.push(call);
    const match = /^call-(\d+)-(\d+)$/.exec(call.callId);
    if (match === null) throw new Error('fixture call identity mismatch');
    const isError = errors[Number(match[1]) - 1][Number(match[2])];
    return { output: isError ? 'lookup failed' : 'lookup succeeded', isError };
  };
  return { host, calls, effects, events, turn, execute, projectPath, gateway };
}

describe('native tool round policy and prepared context producer', () => {
  it('stops at three whole committed all-error rounds and publishes genuine messages/results', async () => {
    const f = await fixture([
      [true, true],
      [true, true],
      [true, true],
    ]);
    const result = await f.host.ports.runNativeTurn(f.turn(), f.execute);
    expect(result).toEqual({ status: 'error', error: CAUSE });
    expect(f.calls).toHaveLength(3);
    expect(f.effects).toHaveLength(6);
    expect(f.events.filter((event) => event.kind === 'assistant')).toHaveLength(3);
    expect(f.events.filter((event) => event.kind === 'tool')).toHaveLength(6);
    const submissions = await runtime().storage.scanSubmissions(
      {},
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    expect(submissions.items).toContainEqual(
      expect.objectContaining({
        status: 'unanswered',
        reason: 'domain-wait',
        detail: 'writer-tool-errors:three-consecutive-rounds',
      }),
    );
  });

  it('uses final authorized request content as an estimate, with unknown actual window', async () => {
    const f = await fixture([[false]]);
    f.gateway.setModelHardLimits(MODEL.keyId, MODEL.modelId, {
      contextWindow: 100000,
      maxOutputTokens: 1000,
      version: 1,
      provenance: 'ordinary-responder:input-bound-only',
    });
    expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
    const usage = f.events.filter((event) => event.kind === 'context_usage');
    expect(usage).toHaveLength(2);
    for (const event of usage) {
      expect(event).toMatchObject({ windowTokens: 100000, provenance: 'native-prepared-estimate' });
      expect(event.usedTokens).toBeGreaterThan(0);
      expect(event.usedTokens).toBeLessThan(50000);
    }
    expect(usage[1].usedTokens).toBeGreaterThan(usage[0].usedTokens);
  });

  it('a mixed round resets the suffix, while many errors in one round count once', async () => {
    const f = await fixture([[true, true, true], [true, false], [true], [true], [true]]);
    expect(await f.host.ports.runNativeTurn(f.turn(), f.execute)).toEqual({
      status: 'error',
      error: CAUSE,
    });
    expect(f.calls).toHaveLength(5);
    expect(f.effects).toHaveLength(8);
  });

  it('an intentional new turn clears its local observation and a policy change conflicts with the frozen original', async () => {
    const f = await fixture([[true], [true], [true]]);
    expect(await f.host.ports.runNativeTurn(f.turn(), f.execute)).toEqual({
      status: 'error',
      error: CAUSE,
    });
    expect(
      (await f.host.ports.runNativeTurn(f.turn({ requestId: 'request-2' }), f.execute)).status,
    ).toBe('completed');
    const conflict = await f.host.ports.runNativeTurn(
      f.turn({ toolErrorPolicy: undefined }),
      f.execute,
    );
    expect(conflict).toMatchObject({
      status: 'error',
      error: expect.stringContaining('turn-assignment-conflict'),
    });
    expect(f.calls).toHaveLength(4);
  });

  it('ordinary afterTools hook failure cannot fail open into another physical request', async () => {
    const f = await fixture([[true, true]]);
    captured.configure = (native) => {
      const original = native.storage.scanEntries.bind(native.storage);
      vi.spyOn(native.storage, 'scanEntries').mockImplementation(
        async (query, limit, cursor, context) => {
          if (query.minEntryId !== undefined && f.effects.length > 0)
            throw new Error('tool-error-rounds:fixture-observer-read-failed');
          return original(query, limit, cursor, context);
        },
      );
    };
    const result = await f.host.ports.runNativeTurn(f.turn(), f.execute);
    expect(result).toEqual({
      status: 'error',
      error: 'unanswered: domain-wait: tool-error-rounds:fixture-observer-read-failed',
    });
    expect(f.calls).toHaveLength(1);
    expect(f.effects).toHaveLength(2);
    expect(f.events.filter((event) => event.kind === 'tool')).toHaveLength(2);
  });

  it('beforeRequest evidence failure is refused by physical admission even when native hooks swallow it', async () => {
    const f = await fixture([[true]]);
    let evidenceFailures = 0;
    captured.configure = (native) => {
      let armed = false;
      native.registry.install(
        defineExtension({
          name: 'fixture-prepared-read-stage',
          hooks: [
            {
              task: 'pi.generation',
              handlers: {
                beforeRequest: () => {
                  armed = true;
                },
              },
            },
          ],
        }),
      );
      const original = native.storage.submission.bind(native.storage);
      vi.spyOn(native.storage, 'submission').mockImplementation(async (id, context) => {
        if (armed) {
          armed = false;
          evidenceFailures++;
          throw new Error('tool-error-rounds:fixture-prepared-evidence-failed');
        }
        return original(id, context);
      });
    };
    const result = await f.host.ports.runNativeTurn(f.turn(), f.execute);
    // Stock hooks deliberately swallow this read error. The physical admission
    // guard must then refuse the missing evidence, rather than dispatching.
    expect(evidenceFailures).toBe(1);
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringMatching(
        /tool-error-rounds:(required-request-evidence-missing|fixture-prepared-evidence-failed)/,
      ),
    });
    expect(f.calls).toHaveLength(0);
    expect(f.effects).toHaveLength(0);
  });

  it('unrelated direct native callers do not inherit a former-loop policy', async () => {
    const f = await fixture([[true], [true], [true], [true]]);
    expect(
      (await f.host.ports.runNativeTurn(f.turn({ toolErrorPolicy: undefined }), f.execute)).status,
    ).toBe('completed');
    expect(f.calls).toHaveLength(5);
    expect(f.effects).toHaveLength(4);
  });

  it('a first-writer foreign task origin memo refuses before any physical request', async () => {
    const f = await fixture([[true]]);
    captured.configure = (native) =>
      native.registry.install(
        defineExtension({
          name: 'fixture-origin-conflict',
          hooks: [
            {
              task: 'pi.generation',
              handlers: {
                beforeRequest: async (_request: unknown, api: HookApi, context: Context) => {
                  await api.memo(
                    TOOL_ERROR_ORIGIN_MEMO,
                    {
                      version: 1,
                      conversationId: Number(api.conversationId),
                      submissionId: 99999,
                      requestId: 'foreign-request',
                      inputEntryId: 99999,
                      taskId: Number(api.taskId),
                    },
                    context,
                  );
                },
              },
            },
          ],
        }),
      );
    const result = await f.host.ports.runNativeTurn(f.turn(), f.execute);
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining('tool-error-rounds:task-origin-memo-mismatch'),
    });
    expect(f.calls).toHaveLength(0);
    expect(f.effects).toHaveLength(0);
  });
});
